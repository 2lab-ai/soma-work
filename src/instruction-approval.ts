/**
 * #767 — an instruction sent into someone else's work thread waits for the
 * thread owner's approval.
 *
 * "Someone else" is anyone who is not the session's owner. Their instruction
 * (a Slack thread reply, a dashboard instruction, a drained queue item) is
 * HELD here instead of running. The
 * owner is asked once per person and session — by Slack DM and on the
 * dashboard card — and answers one of four ways:
 *
 *   - approve         — run the held instructions, this time only;
 *   - approve_session — run them, and never ask again in this session
 *                       (`session.approvedInstructors`, saved with the sessions);
 *   - approve_always  — run them, and never ask again in any of the owner's
 *                       sessions (the owner's trusted list in personal settings,
 *                       removable on the dashboard settings page);
 *   - deny            — drop them, and tell the thread.
 *
 * A project's task (ADR 0005) is asked of its PROJECT's owner, whoever's session it is, and so is a new task someone
 * wants to start in it. What they allow is the project's to keep (`ProjectVault.allow`), not a session's or a trust
 * list's: this one task (`approve`), or the whole project (`approve_project`), until it is taken back.
 *
 * Exactly once: the Slack buttons and the dashboard route run in this one
 * daemon process, so {@link InstructionApprovals.answer} checks and decides
 * synchronously and writes the decision to disk before any side effect. A
 * decision that cannot be written decides nothing.
 *
 * A one-time approval is not a grant: the released instruction carries the
 * request id (`routeContext.instructionApprovalId`) and every gate re-checks it
 * here — the request was approved, by this session's owner, for this sender,
 * and it held this very message. A made-up id releases nothing.
 */

import { randomUUID } from 'node:crypto';
import { atomicWriteJson, readJsonWithBackup } from '@soma/common/atomic-json';
import { getAdminUsers } from './admin-utils';
import { isEnvironmentUser } from './env-users';
import { Logger } from './logger';
import { mayInstructProjectTask } from './projects/turn';
import { projectVault } from './projects/vault';
import {
  buildInstructionApprovalDm,
  buildInstructionApprovalEndedDm,
  buildInstructionApprovalResolvedDm,
  type InstructionApprovalDecision,
  type InstructionApprovalSurface,
  type InstructionApprovalView,
  instructionDecidedNotice,
  instructionHeldNotice,
  isInstructionApprovalDecision,
  PROJECT_DECISIONS,
  SESSION_DECISIONS,
  type SlackMessage,
} from './slack/instruction-approval-blocks';

export type { InstructionApprovalDecision, InstructionApprovalSurface } from './slack/instruction-approval-blocks';
export { INSTRUCTION_APPROVAL_DECISIONS, isInstructionApprovalDecision } from './slack/instruction-approval-blocks';

const logger = new Logger('InstructionApprovals');

/** How long a request waits for the owner. */
export const INSTRUCTION_APPROVAL_TTL_MS = 24 * 60 * 60 * 1000;
/** How long an ended request is kept (a late click reads "already answered", not "not found"). */
const ENDED_KEEP_MS = 7 * 24 * 60 * 60 * 1000;
/** The most instructions one request holds; more are refused with a notice. */
export const MAX_HELD_INSTRUCTIONS = 20;
const PREVIEW_CHARS = 300;

/**
 * Z 2026-11-27 — the route context the host puts on a message a signed-in admin sent from the dashboard with
 * 관리자 모드 on: {@link InstructionApprovals.allows} lets it run without the owner's approval (sender still checked
 * against ADMIN_USERS). Only host code builds it; a Slack event never carries a route context.
 */
export const ADMIN_MODE_ROUTE = { adminModeInstruction: true } as const;

/** Does this message carry {@link ADMIN_MODE_ROUTE}? */
export function isAdminModeRoute(event: { routeContext?: unknown } | undefined): boolean {
  const route = event?.routeContext as { adminModeInstruction?: unknown } | undefined;
  return route?.adminModeInstruction === true;
}

/**
 * One held instruction, as it will run once approved: a Slack-thread message (a reply, a
 * dashboard instruction echoed to the thread). `event` is the original MessageEvent. (The
 * dashboard task's own kinds were removed in #855; a stored request holding one is dropped on load.)
 */
export type HeldInstruction = { kind: 'message'; ts: string; text: string; at: number; event: Record<string, unknown> };

export type InstructionApprovalStatus = 'pending' | 'approved' | 'denied' | 'expired';

export interface InstructionApprovalRequest {
  requestId: string;
  sessionKey: string;
  /** The session's owner when asked (a project's request: the project's) — the only one who may answer. */
  ownerId: string;
  /** The project whose owner is asked. */
  projectId?: string;
  /** The project's task the words are for; not there: they are a new task's. */
  taskId?: string;
  requesterId: string;
  requesterName?: string;
  /** The session's Slack thread. */
  channel?: string;
  threadTs?: string;
  sessionTitle?: string;
  held: HeldInstruction[];
  createdAt: number;
  expiresAt: number;
  status: InstructionApprovalStatus;
  decision?: InstructionApprovalDecision;
  decidedBy?: string;
  decidedVia?: InstructionApprovalSurface;
  decidedAt?: number;
  /** Where the owner's DM landed (rewritten when the request ends). */
  dmRef?: { channel: string; ts: string };
  /** The other admins' DMs: an environment user's session asks every admin, and each DM is kept current. */
  extraDmRefs?: Array<{ channel: string; ts: string }>;
}

/** The pending request as the dashboard card shows it — no instruction beyond a short preview. */
export interface DashboardInstructionApproval {
  requestId: string;
  ownerId: string;
  requesterId: string;
  requesterName?: string;
  /** How many instructions wait. */
  count: number;
  /** It is for a project: other answers are offered (`PROJECT_DECISIONS`). */
  project?: true;
  /** The first instruction's words, capped. */
  preview: string;
  createdAt: number;
  expiresAt: number;
}

/** The session fields the gate reads. */
export interface InstructionGateSession {
  taskId?: string;
  ownerId?: string;
  approvedInstructors?: string[];
  channelId?: string;
  threadTs?: string;
  title?: string;
  summaryTitle?: string;
}

export interface InstructionApprovalDeps {
  /** `DATA_DIR/instruction-approvals.json` in production. */
  storeFile: string;
  now?: () => number;
  ttlMs?: number;
  /** The live session by key (none once it was closed). */
  getSession(sessionKey: string): InstructionGateSession | undefined;
  /** Persist the sessions after a session approval. */
  saveSessions(): void;
  /** Is `userId` on `ownerId`'s always-approve list? */
  isTrusted(ownerId: string, userId: string): boolean;
  /** Put `entry` on `ownerId`'s always-approve list; `false` when it could not be added (the list is full). */
  trust(ownerId: string, entry: { userId: string; name?: string }): boolean | void;
  /** DM the owner; resolves where the DM landed. */
  postOwnerDm?(ownerId: string, message: SlackMessage): Promise<{ channel: string; ts: string } | undefined>;
  updateDm?(ref: { channel: string; ts: string }, message: SlackMessage): Promise<unknown>;
  postThreadNotice?(target: { channel: string; threadTs: string }, text: string): Promise<unknown>;
  /** Add (or with `remove`, take off) a reaction on a held Slack message. */
  react?(target: { channel: string; ts: string }, name: string, remove?: boolean): Promise<unknown>;
  /**
   * Run one held instruction now (an approved request). A `{ ok: false }`
   * result (the task was busy, the question changed) is reported on the DM.
   */
  release(request: InstructionApprovalRequest, held: HeldInstruction): Promise<void | { ok: false; reason: string }>;
  /** Push the dashboard board. */
  broadcast?(): void;
  /** The thread permalink and dashboard link the DM shows. */
  links?(request: InstructionApprovalRequest): { threadUrl?: string; dashboardUrl?: string };
}

export type InstructionApprovalAnswer =
  | {
      ok: true;
      decision: InstructionApprovalDecision;
      request: InstructionApprovalRequest;
      /** The side effects (DM, thread, the released instructions' dispatch) — tests await it. */
      done: Promise<void>;
    }
  | {
      ok: false;
      /** `changed`: more words joined the request after the version the owner answered — asked again with them. */
      reason:
        | 'invalid'
        | 'not_found'
        | 'not_owner'
        | 'already_answered'
        | 'expired'
        | 'session_gone'
        | 'unavailable'
        | 'changed';
      request?: InstructionApprovalRequest;
    };

export interface HoldResult {
  requestId: string;
  /** A new request (the owner was asked) — false when the words joined a pending one. */
  created: boolean;
  /**
   * `full`: the request already holds {@link MAX_HELD_INSTRUCTIONS}; this one was not kept.
   */
  refused?: 'full';
}

interface StoreDoc {
  version: 1;
  requests: Record<string, InstructionApprovalRequest>;
}

function validateDoc(raw: unknown): StoreDoc {
  const doc = raw as Partial<StoreDoc> | null;
  if (!doc || typeof doc !== 'object' || !doc.requests || typeof doc.requests !== 'object') {
    throw new Error('instruction approvals: not a store document');
  }
  const requests: Record<string, InstructionApprovalRequest> = {};
  let dashboardTaskRequests = 0;
  for (const [id, r] of Object.entries(doc.requests)) {
    if (
      r &&
      typeof r === 'object' &&
      r.requestId === id &&
      typeof r.sessionKey === 'string' &&
      typeof r.ownerId === 'string' &&
      typeof r.requesterId === 'string' &&
      Array.isArray(r.held) &&
      typeof r.status === 'string'
    ) {
      // #855 — a dashboard task's instruction or answer (its stack was removed, its task archived):
      // nothing is left to run it, so its request is dropped.
      if ((r.held as Array<{ kind?: unknown }>).some((h) => h?.kind !== 'message')) {
        dashboardTaskRequests++;
        continue;
      }
      requests[id] = r;
    }
  }
  if (dashboardTaskRequests > 0) {
    logger.warn(
      `Dropped ${dashboardTaskRequests} held dashboard-task instruction request(s) on load — dashboard tasks were removed (#855)`,
    );
  }
  return { version: 1, requests };
}

/** The project whose owner is asked, and the task the words are for (a new one: none). */
export interface AskedProject {
  id: string;
  taskId?: string;
}

/** What the owner reads of one held instruction. */
function textOf(held: HeldInstruction): string {
  return held.text;
}

/** A thread line with ⚠️ lines appended. */
function withNoteLines(text: string, notes: string[]): string {
  return notes.length ? `${text}\n${notes.map((n) => `⚠️ ${n}`).join('\n')}` : text;
}

/** A DM message with ⚠️ lines appended (text and a block of its own). */
function withNotes(message: SlackMessage, notes: string[]): SlackMessage {
  if (!notes.length) return message;
  const lines = notes.map((n) => `⚠️ ${n}`).join('\n');
  return {
    text: `${message.text}\n${lines}`,
    blocks: [...(message.blocks ?? []), { type: 'context', elements: [{ type: 'mrkdwn', text: lines }] }],
  };
}

function heldKey(held: HeldInstruction): string | undefined {
  return held.kind === 'message' ? `m:${held.ts}` : undefined;
}

/** How long an approved message waits for Slack to show the answer to the request. */
const SHOWN_WAIT_MS = 5_000;

export class InstructionApprovals {
  private readonly requests: Map<string, InstructionApprovalRequest>;
  /** Said yes to, and not handed over yet: the thread and the owner's message are told first. */
  private readonly releasing = new Set<string>();
  private readonly now: () => number;
  private readonly ttlMs: number;

  constructor(private readonly deps: InstructionApprovalDeps) {
    this.now = deps.now ?? Date.now;
    this.ttlMs = deps.ttlMs ?? INSTRUCTION_APPROVAL_TTL_MS;
    this.requests = new Map(Object.entries(this.load().requests));
  }

  private load(): StoreDoc {
    try {
      return readJsonWithBackup(this.deps.storeFile, validateDoc) ?? { version: 1, requests: {} };
    } catch (error) {
      // Unreadable: start empty (held instructions are lost, nothing runs unasked) and keep the file for inspection.
      logger.error('Instruction approval store unreadable — starting empty', {
        error: error instanceof Error ? error.message : String(error),
      });
      return { version: 1, requests: {} };
    }
  }

  /** Write every request (pruning long-ended ones). Throws when the write fails. */
  private save(): void {
    const t = this.now();
    for (const [id, r] of this.requests) {
      const endedAt = r.status === 'pending' ? r.expiresAt : (r.decidedAt ?? r.expiresAt);
      if (t - endedAt > ENDED_KEEP_MS) this.requests.delete(id);
    }
    atomicWriteJson(this.deps.storeFile, { version: 1, requests: Object.fromEntries(this.requests) });
  }

  private saveQuietly(context: string): void {
    try {
      this.save();
    } catch (error) {
      logger.error(`Instruction approval store write failed (${context})`, {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private isLive(r: InstructionApprovalRequest): boolean {
    return r.status === 'pending' && r.expiresAt > this.now();
  }

  /** One request by id (any status). */
  get(requestId: string): InstructionApprovalRequest | undefined {
    return this.requests.get(requestId);
  }

  /**
   * Does `senderId`'s instruction run in this session without asking? Yes for
   * the owner, a person approved for this session, a person on the owner's
   * trusted list, an admin acting in 관리자 모드, and a message a one-time
   * approval released.
   */
  allows(input: {
    sessionKey: string;
    session: InstructionGateSession | undefined;
    senderId: string | undefined;
    approvalId?: string;
    ts?: string;
    /** The message's words now: a one-time approval covers only the words the owner was shown. */
    text?: string;
    /**
     * Z 2026-11-27 — sent from the dashboard by a signed-in admin with 관리자 모드 on (the route checked the verified
     * JWT and the header; {@link isAdminModeRoute} carries it on a message). Re-checked here: only a person in
     * ADMIN_USERS passes on it.
     */
    adminMode?: boolean;
  }): boolean {
    const { session, senderId } = input;
    // A project's task goes by its project's list alone, its session's owner too: their permission may be taken back. An
    // admin in 관리자 모드 is on that list by the time this is asked (`letAdminIn` in the dashboard).
    const inProject = mayInstructProjectTask(session?.taskId, senderId);
    if (inProject !== undefined) return inProject;
    const ownerId = session?.ownerId;
    // No owner on record (or no sender): nobody to ask, nobody to protect from.
    if (!ownerId || !senderId) return true;
    if (senderId === ownerId) return true;
    // An environment user's session belongs to its admins: they speak in it without asking.
    if (isEnvironmentUser(ownerId) && getAdminUsers().has(senderId)) return true;
    // Z 2026-11-27 ("관리자 모드 키면 … 권한 물어볼필요 없이 다른 사람의 세션에 직접 지시"): an admin in 관리자 모드
    // instructs and answers anyone's session without the owner's approval. The turn still runs as the admin.
    if (input.adminMode === true && getAdminUsers().has(senderId)) return true;
    if (session.approvedInstructors?.includes(senderId)) return true;
    if (this.deps.isTrusted(ownerId, senderId)) return true;
    if (input.approvalId) {
      const r = this.requests.get(input.approvalId);
      if (
        r &&
        r.status === 'approved' &&
        r.sessionKey === input.sessionKey &&
        r.ownerId === ownerId &&
        r.requesterId === senderId &&
        input.ts !== undefined &&
        // The very message, with the very words approved — an edit after the approval (a queued
        // note's Edit) is new words, asked again (astra R3).
        r.held.some((h) => h.kind === 'message' && h.ts === input.ts && h.text === (input.text ?? ''))
      ) {
        return true;
      }
    }
    return false;
  }

  /** The project a new task waits to start in, in this thread: what is written there meanwhile waits with it. */
  newTaskWaiting(sessionKey: string): { projectId: string } | undefined {
    for (const r of this.requests.values()) {
      if (r.sessionKey === sessionKey && r.projectId && !r.taskId && this.isLive(r)) return { projectId: r.projectId };
    }
    return undefined;
  }

  /** What this person sent to the session from a page and was held, by the page's number for it, and what became of it. */
  sendsOf(
    sessionKey: string,
    requesterId: string,
  ): { ref: string; state: 'asked' | 'approved' | 'refused'; decidedAt?: number }[] {
    return [...this.requests.values()]
      .filter((r) => r.sessionKey === sessionKey && r.requesterId === requesterId)
      .flatMap((r) => {
        const state = r.status === 'approved' ? 'approved' : this.isLive(r) ? 'asked' : 'refused';
        const refs = r.held.map((held) => held.event.dashboardClientRef);
        // On its way as long as Slack takes to be told of the yes: that is not lost, and not to be sent again.
        const decidedAt = this.releasing.has(r.requestId) ? this.now() : r.decidedAt;
        return refs
          .filter((ref) => typeof ref === 'string')
          .map((ref) => ({ ref, state, ...(decidedAt ? { decidedAt } : {}) }) as const);
      });
  }

  /**
   * What the project's owner said to words that were held under `ts`: who let them in, no, or nothing yet. An ask that
   * ran out is a no. Undefined: nobody was asked.
   */
  wordOn(projectId: string, ts: string): { by: string } | 'refused' | 'asked' | undefined {
    const asked = [...this.requests.values()].filter(
      (r) => r.projectId === projectId && r.held.some((held) => held.ts === ts),
    );
    const r = asked[asked.length - 1];
    if (!r) return undefined;
    if (r.status === 'approved') return { by: r.decidedBy ?? r.ownerId };
    return this.isLive(r) ? 'asked' : 'refused';
  }

  /** Who let this new task of a project start, when an answered request held these very words. */
  letNewTaskIn(input: {
    approvalId: string | undefined;
    projectId: unknown;
    senderId: string;
    ts: string;
    text: string;
  }): string | undefined {
    const r = input.approvalId ? this.requests.get(input.approvalId) : undefined;
    if (r?.status !== 'approved' || !r.projectId || r.taskId) return undefined;
    if (r.projectId !== input.projectId || r.requesterId !== input.senderId) return undefined;
    return r.held.some((h) => h.ts === input.ts && h.text === input.text) ? r.decidedBy : undefined;
  }

  /** The request the person is waiting on in this session, if one is live. */
  private livePendingFor(sessionKey: string, requesterId: string): InstructionApprovalRequest | undefined {
    for (const r of this.requests.values()) {
      if (r.sessionKey === sessionKey && r.requesterId === requesterId && this.isLive(r)) return r;
    }
    return undefined;
  }

  private viewOf(r: InstructionApprovalRequest): InstructionApprovalView {
    const links = this.deps.links?.(r) ?? {};
    return {
      requestId: r.requestId,
      ownerId: r.ownerId,
      requesterId: r.requesterId,
      ...(r.requesterName ? { requesterName: r.requesterName } : {}),
      ...(r.sessionTitle ? { sessionTitle: r.sessionTitle } : {}),
      texts: r.held.map(textOf),
      ...links,
      ...(r.decision ? { decision: r.decision } : {}),
      ...(r.decidedVia ? { decidedVia: r.decidedVia } : {}),
      ...(r.decidedBy ? { decidedBy: r.decidedBy } : {}),
      ...(r.projectId
        ? { project: { name: projectVault().get(r.projectId)?.name ?? '', newTask: r.taskId === undefined } }
        : {}),
    };
  }

  private threadOf(r: InstructionApprovalRequest): { channel: string; threadTs: string } | undefined {
    return r.channel && r.threadTs ? { channel: r.channel, threadTs: r.threadTs } : undefined;
  }

  /**
   * Hold `instruction` until the owner answers. The first held instruction of
   * a person in a session asks the owner (DM) and tells the thread; later ones
   * join the same request and refresh the DM. Never runs anything.
   */
  async hold(input: {
    sessionKey: string;
    /** None for a project's new task. */
    session?: InstructionGateSession;
    /** Asked of its owner instead of the session's. */
    project?: AskedProject;
    /** The thread, when there is no session to tell it. */
    thread?: { channel: string; threadTs: string };
    senderId: string;
    senderName?: string;
    instruction: HeldInstruction;
  }): Promise<HoldResult> {
    const { sessionKey, session, project, senderId, instruction } = input;
    const thread =
      session?.channelId && session.threadTs
        ? { channel: session.channelId, threadTs: session.threadTs }
        : input.thread;
    const title = session?.summaryTitle || session?.title;
    const ownerId = project ? projectVault().get(project.id)?.ownerId : session?.ownerId;
    if (!ownerId) throw new Error('instruction approvals: there is nobody to ask');
    const t = this.now();
    this.endExpired(sessionKey, senderId);
    let request = this.livePendingFor(sessionKey, senderId);
    const created = !request;
    if (!request) {
      request = {
        requestId: `iap_${randomUUID().replace(/-/g, '')}`,
        sessionKey,
        ownerId,
        ...(project ? { projectId: project.id, ...(project.taskId ? { taskId: project.taskId } : {}) } : {}),
        requesterId: senderId,
        ...(input.senderName ? { requesterName: input.senderName } : {}),
        ...(thread ?? {}),
        ...(title ? { sessionTitle: title } : {}),
        held: [],
        createdAt: t,
        expiresAt: t + this.ttlMs,
        status: 'pending',
      };
      this.requests.set(request.requestId, request);
    }
    const key = heldKey(instruction);
    if (key && request.held.some((h) => heldKey(h) === key)) {
      // A redelivery of a message already held.
      return { requestId: request.requestId, created: false };
    }
    if (request.held.length >= MAX_HELD_INSTRUCTIONS) {
      return { requestId: request.requestId, created: false, refused: 'full' };
    }
    request.held.push(instruction);
    // Held in memory either way: an unsaved hold is lost on a restart, never run.
    this.saveQuietly('hold');

    // What was written in a project's chat is no Slack message.
    const channel = String(instruction.event.channel ?? request.channel ?? '');
    if (channel) {
      void this.bestEffort('react', () => this.deps.react?.({ channel, ts: instruction.ts }, 'hourglass_flowing_sand'));
    }
    if (created) {
      const asksIn = this.threadOf(request);
      if (asksIn) {
        await this.bestEffort('thread notice', () =>
          this.deps.postThreadNotice?.(asksIn, instructionHeldNotice(request)),
        );
      }
      await this.askOwner(request);
    } else {
      for (const ref of this.dmRefsOf(request)) {
        await this.bestEffort('DM refresh', () =>
          this.deps.updateDm?.(ref, buildInstructionApprovalDm(this.viewOf(request))),
        );
      }
    }
    this.deps.broadcast?.();
    return { requestId: request.requestId, created };
  }

  private async askOwner(request: InstructionApprovalRequest): Promise<void> {
    if (!this.deps.postOwnerDm) return;
    const shown = request.held.length;
    const refs: Array<{ channel: string; ts: string }> = [];
    // An environment user is never a person: its admins are asked. One DM that fails does not stop the others.
    const recipients = isEnvironmentUser(request.ownerId) ? [...getAdminUsers()] : [request.ownerId];
    for (const recipient of recipients) {
      try {
        const posted = await this.deps.postOwnerDm(recipient, buildInstructionApprovalDm(this.viewOf(request)));
        if (posted) refs.push(posted);
      } catch (error) {
        logger.warn('Instruction approval DM failed — the dashboard card still asks', {
          requestId: request.requestId,
          recipient,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    if (refs.length === 0) return;
    if (request.status !== 'pending') {
      // Answered on the dashboard while the DMs were on their way: each DM says how at once.
      for (const ref of refs) {
        void this.bestEffort('late DM rewrite', () => this.deps.updateDm?.(ref, this.endedDm(request)));
      }
      return;
    }
    request.dmRef = refs[0];
    if (refs.length > 1) request.extraDmRefs = refs.slice(1);
    this.saveQuietly('DM ref');
    // Words that joined while the DMs were on their way: the DMs show them now (their buttons name the new version).
    if (request.held.length !== shown) {
      for (const posted of refs) {
        await this.bestEffort('DM refresh', () =>
          this.deps.updateDm?.(posted, buildInstructionApprovalDm(this.viewOf(request))),
        );
      }
    }
  }

  /** Every DM that asked about `request`: the owner's, or each admin's for an environment user's session. */
  private dmRefsOf(request: InstructionApprovalRequest): Array<{ channel: string; ts: string }> {
    return [...(request.dmRef ? [request.dmRef] : []), ...(request.extraDmRefs ?? [])];
  }

  private endedDm(r: InstructionApprovalRequest): SlackMessage {
    if (r.status === 'expired')
      return buildInstructionApprovalEndedDm(this.viewOf(r), '응답 시간이 지났거나 세션이 끝났습니다');
    return buildInstructionApprovalResolvedDm(this.viewOf(r));
  }

  /** Mark this person's expired requests in this session ended, and rewrite their DMs. */
  private endExpired(sessionKey: string, requesterId: string): void {
    const t = this.now();
    let changed = false;
    for (const r of this.requests.values()) {
      if (r.sessionKey !== sessionKey || r.requesterId !== requesterId) continue;
      if (r.status !== 'pending' || r.expiresAt > t) continue;
      r.status = 'expired';
      r.decidedAt = t;
      changed = true;
      for (const ref of this.dmRefsOf(r)) {
        void this.bestEffort('expired DM rewrite', () => this.deps.updateDm?.(ref, this.endedDm(r)));
      }
    }
    if (changed) this.saveQuietly('expire');
  }

  /**
   * The owner's answer, from the DM or the dashboard. Decided and written
   * before it returns; the DM rewrite, the thread line and the released
   * instructions follow in `done`.
   */
  answer(input: {
    requestId: string;
    decision: InstructionApprovalDecision;
    actor: string | undefined;
    surface: InstructionApprovalSurface;
    /**
     * The version the owner answered: how many held instructions the DM or the
     * card showed. One answer never covers words the owner was not shown (astra R3).
     */
    revision?: number;
    /** Z 2026-11-27 — the dashboard answer of a signed-in admin with 관리자 모드 on: they decide for the owner. */
    adminMode?: boolean;
  }): InstructionApprovalAnswer {
    const { requestId, decision, actor, surface } = input;
    if (!actor || !isInstructionApprovalDecision(decision)) return { ok: false, reason: 'invalid' };
    const request = this.requests.get(requestId);
    if (!request) return { ok: false, reason: 'not_found' };
    const offered: readonly InstructionApprovalDecision[] = request.projectId ? PROJECT_DECISIONS : SESSION_DECISIONS;
    if (!offered.includes(decision)) return { ok: false, reason: 'invalid' };
    const decidesForEnvironment = isEnvironmentUser(request.ownerId) && getAdminUsers().has(actor);
    // Z 2026-11-27 — an admin in 관리자 모드 (the dashboard route checked it) decides this request for any owner — but
    // "항상 승인" rewrites the owner's own trust list for every later session: that stays the owner's (review R1).
    const decidesAsAdmin = input.adminMode === true && getAdminUsers().has(actor) && decision !== 'approve_always';
    if (request.ownerId !== actor && !decidesForEnvironment && !decidesAsAdmin) {
      return { ok: false, reason: 'not_owner', request };
    }
    if (request.status !== 'pending') {
      return { ok: false, reason: request.status === 'expired' ? 'expired' : 'already_answered', request };
    }
    if (request.expiresAt <= this.now()) return { ok: false, reason: 'expired', request };
    if (input.revision !== undefined && input.revision !== request.held.length) {
      for (const ref of this.dmRefsOf(request)) {
        void this.bestEffort('DM refresh', () =>
          this.deps.updateDm?.(ref, buildInstructionApprovalDm(this.viewOf(request))),
        );
      }
      return { ok: false, reason: 'changed', request };
    }
    const session = this.deps.getSession(request.sessionKey);
    if (decision !== 'deny' && !this.stillThere(request, session)) {
      // Closed (or handed to someone else) since: there is nothing to run the words in.
      request.status = 'expired';
      request.decidedAt = this.now();
      this.saveQuietly('session gone');
      for (const ref of this.dmRefsOf(request)) {
        void this.bestEffort('ended DM rewrite', () => this.deps.updateDm?.(ref, this.endedDm(request)));
      }
      this.deps.broadcast?.();
      return { ok: false, reason: 'session_gone', request };
    }

    // Synchronous from here to the save: no other answer can interleave.
    request.status = decision === 'deny' ? 'denied' : 'approved';
    request.decision = decision;
    request.decidedBy = actor;
    request.decidedVia = surface;
    request.decidedAt = this.now();
    try {
      this.save();
      if (request.projectId) this.letIntoProject(request);
    } catch (error) {
      // Not on disk: undo it in memory, so neither surface reports an answer a restart would forget.
      request.status = 'pending';
      delete request.decision;
      delete request.decidedBy;
      delete request.decidedVia;
      delete request.decidedAt;
      this.saveQuietly('undo');
      logger.error('Instruction approval refused — the decision could not be saved', {
        requestId,
        error: error instanceof Error ? error.message : String(error),
      });
      return { ok: false, reason: 'unavailable' };
    }

    if (decision === 'approve_session' && session) this.approveForSession(request, session);
    const notes: string[] = [];
    if (decision === 'approve_always') {
      let trusted: boolean | void = false;
      try {
        trusted = this.deps.trust(request.ownerId, {
          userId: request.requesterId,
          ...(request.requesterName ? { name: request.requesterName } : {}),
        });
      } catch (error) {
        logger.error('Could not save the always-approve entry — this request is still approved', {
          requestId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      // Already on the list counts as on it; a full list or a failed save does not — the DM says so.
      if (trusted === false && !this.deps.isTrusted(request.ownerId, request.requesterId)) {
        notes.push(
          '항상 승인 목록에 넣지 못했습니다(목록이 가득 찼거나 저장에 실패했습니다) — 이번 지시만 승인했습니다. 대시보드 설정에서 목록을 정리한 뒤 다시 승인하세요.',
        );
      }
    }
    this.deps.broadcast?.();
    logger.info('Instruction approval answered', { requestId, decision, surface, held: request.held.length });
    if (request.status === 'approved') this.letIn.add(requestId);
    const done = this.afterAnswer(request, notes).finally(() => this.letIn.delete(requestId));
    return { ok: true, decision, request, done };
  }

  /** The requests let in whose words are on their way back into their thread (`afterAnswer`). */
  private readonly letIn = new Set<string>();

  /**
   * Whether this thread is that of a project's new task whose owner is asked, or has said yes and its words are on
   * their way back. Not when the project is gone by now: then nothing comes of it.
   */
  newTaskOnItsWay(sessionKey: string): boolean {
    for (const r of this.requests.values()) {
      if (r.sessionKey !== sessionKey || !r.projectId || r.taskId) continue;
      if (this.letIn.has(r.requestId) || (this.isLive(r) && this.stillThere(r, undefined))) return true;
    }
    return false;
  }

  /** Is there still something to run the words in: the owner's session, or a project of theirs that takes work? */
  private stillThere(request: InstructionApprovalRequest, session: InstructionGateSession | undefined): boolean {
    if (!request.projectId) return !!session && session.ownerId === request.ownerId;
    const project = projectVault().get(request.projectId);
    if (project?.status !== 'active' || project.ownerId !== request.ownerId) return false;
    return !request.taskId || session?.taskId === request.taskId;
  }

  /** The project keeps the permission. A new task's own is kept with its record, once it has one (`letNewTaskIn`). */
  private letIntoProject(request: InstructionApprovalRequest): void {
    if (!request.projectId || request.decision === 'deny') return;
    const wholeProject = request.decision === 'approve_project';
    if (!wholeProject && !request.taskId) return;
    const allowed = projectVault().allow(
      request.projectId,
      {
        userId: request.requesterId,
        ...(request.requesterName ? { name: request.requesterName } : {}),
        by: request.decidedBy ?? request.ownerId,
      },
      wholeProject ? undefined : request.taskId,
    );
    if (!allowed.ok) throw new Error(allowed.message);
  }

  private approveForSession(request: InstructionApprovalRequest, session: InstructionGateSession): void {
    const list = session.approvedInstructors ?? [];
    if (!list.includes(request.requesterId)) session.approvedInstructors = [...list, request.requesterId];
    try {
      this.deps.saveSessions();
    } catch (error) {
      logger.error('Session approval not saved — it holds until the restart', {
        requestId: request.requestId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private async afterAnswer(request: InstructionApprovalRequest, notes: string[] = []): Promise<void> {
    if (request.status === 'approved') this.releasing.add(request.requestId);
    const view = this.viewOf(request);
    const thread = this.threadOf(request);
    const resolvedDm = withNotes(buildInstructionApprovalResolvedDm(view), notes);
    const shown = Promise.all([
      ...this.dmRefsOf(request).map((ref) =>
        this.bestEffort('DM rewrite', () => this.deps.updateDm?.(ref, resolvedDm)),
      ),
      thread
        ? this.bestEffort('thread notice', () =>
            this.deps.postThreadNotice?.(thread, withNoteLines(instructionDecidedNotice(view), notes)),
          )
        : undefined,
    ]);
    // The words do not wait for a Slack that takes its time.
    await Promise.race([shown, new Promise((resolve) => setTimeout(resolve, SHOWN_WAIT_MS).unref?.())]);
    for (const held of request.held) {
      if (held.kind === 'message') {
        const target = { channel: String(held.event.channel ?? request.channel ?? ''), ts: held.ts };
        if (!target.channel) continue;
        void this.bestEffort('react', () => this.deps.react?.(target, 'hourglass_flowing_sand', true));
        if (request.status === 'denied')
          void this.bestEffort('react', () => this.deps.react?.(target, 'no_entry_sign'));
      }
    }
    if (request.status !== 'approved') return;
    // Said yes to for one task: while the thread was told, another one may have taken its place there.
    if (request.taskId && !this.stillThere(request, this.deps.getSession(request.sessionKey))) {
      this.releasing.delete(request.requestId);
      const gone = withNotes(resolvedDm, ['그사이 이 스레드에서 다른 작업이 시작되어 전달하지 않았습니다']);
      for (const ref of this.dmRefsOf(request)) {
        await this.bestEffort('DM failure note', () => this.deps.updateDm?.(ref, gone));
      }
      return;
    }
    // Started in order without waiting for each turn to finish: the first takes
    // the session, the rest queue behind it as ordinary follow-ups.
    const runs = request.held.map((held) =>
      this.deps.release(request, held).then(
        (result) => (result && result.ok === false ? result.reason : undefined),
        (error: unknown) => (error instanceof Error ? error.message : String(error)),
      ),
    );
    const failures = (await Promise.all(runs)).filter((r): r is string => typeof r === 'string');
    this.releasing.delete(request.requestId);
    if (failures.length) {
      const failed = withNotes(resolvedDm, [`실행하지 못한 지시가 있습니다: ${failures.join(' · ').slice(0, 500)}`]);
      for (const ref of this.dmRefsOf(request)) {
        await this.bestEffort('DM failure note', () => this.deps.updateDm?.(ref, failed));
      }
    }
  }

  private async bestEffort(what: string, fn: () => unknown): Promise<void> {
    try {
      await fn();
    } catch (error) {
      logger.warn(`Instruction approval ${what} failed`, {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** The live requests of one session, for its dashboard card (oldest first). */
  pendingFor(sessionKey: string): DashboardInstructionApproval[] {
    return this.pending((r) => r.sessionKey === sessionKey);
  }

  /** The live requests of one project, its new tasks' too, with the thread of each. */
  pendingForProject(
    projectId: string,
  ): (DashboardInstructionApproval & { sessionKey: string; newTask: boolean; held: string[] })[] {
    return this.pending((r) => r.projectId === projectId).flatMap((asked) => {
      const r = this.requests.get(asked.requestId);
      if (!r) return [];
      const held = r.held.map(({ ts }) => ts);
      return [{ ...asked, sessionKey: r.sessionKey, newTask: r.taskId === undefined, held }];
    });
  }

  private pending(which: (request: InstructionApprovalRequest) => boolean): DashboardInstructionApproval[] {
    const out: DashboardInstructionApproval[] = [];
    for (const r of this.requests.values()) {
      if (!this.isLive(r) || !which(r)) continue;
      const first = r.held[0] ? textOf(r.held[0]).trim() : '';
      out.push({
        requestId: r.requestId,
        ownerId: r.ownerId,
        requesterId: r.requesterId,
        ...(r.requesterName ? { requesterName: r.requesterName } : {}),
        count: r.held.length,
        ...(r.projectId ? { project: true as const } : {}),
        preview: first.length > PREVIEW_CHARS ? `${first.slice(0, PREVIEW_CHARS)}…` : first,
        createdAt: r.createdAt,
        expiresAt: r.expiresAt,
      });
    }
    return out.sort((a, b) => a.createdAt - b.createdAt || a.requestId.localeCompare(b.requestId));
  }
}

// ── The process-wide instance (wired in index.ts) ──

let active: InstructionApprovals | undefined;

export function setInstructionApprovals(instance: InstructionApprovals | undefined): void {
  active = instance;
}

export function getInstructionApprovals(): InstructionApprovals | undefined {
  return active;
}
