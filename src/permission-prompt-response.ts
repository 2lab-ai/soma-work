/**
 * The one way a user's answer to a permission prompt is recorded.
 *
 * The permission MCP server (`packages/mcp-servers/permission`) writes a
 * pending approval and waits for a response file. Two surfaces answer it:
 * the Slack buttons (`slack/actions/permission-action-handler.ts`) and the
 * dashboard (`POST /api/dashboard/session/:key/permission`). Both call
 * {@link answerPermissionPrompt}, which only enforces the user's decision
 * (rules/permission.md — enforcement, not a policy decision):
 *
 * - only records the permission MCP server wrote (`kind`) — the pending
 *   directory also holds admin-approved MCP tool grant requests, which their
 *   requester must never answer;
 * - only the user the prompt was raised for (`PendingApproval.user`) — or an
 *   admin in 관리자 모드 on the dashboard (Z 2026-11-27, `adminMode`, re-checked
 *   against ADMIN_USERS here); the answer is recorded as the admin's;
 * - when the caller names a session thread, only a prompt of that thread;
 * - at most once, across surfaces and processes: the store claim is taken
 *   before any side effect, and outlives the MCP server's cleanup;
 * - twice when the AI advised against the call (SSOT 2026-11-02 T4): a plain
 *   approve is refused with `confirm_required` and stores nothing; only the
 *   explicit second answer, `approve_confirmed`, runs it. Both surfaces ask
 *   the second question; this check makes neither able to skip it.
 *
 * Every stored answer is recorded in the session's work log as a `permission`
 * entry (SSOT 2026-11-02 T1) — the Slack card is deleted once answered, so the
 * log is where the decision stays visible.
 */

import { recordConversationWorkLog } from '@soma/slack/pipeline/stream-executor';
import { WORK_LOG_PERMISSION_DECISIONS } from '@soma/slack/work-log';
import {
  PERMISSION_PROMPT_KIND,
  type PendingApproval,
  type PermissionAdvice,
  type PermissionResponse,
  sharedStore,
} from 'somalib/permission/shared-store';
import { getAdminUsers } from './admin-utils';

/** The answers a permission prompt takes — one list, shared with the work log entry that records them. */
export type PermissionPromptDecision = (typeof WORK_LOG_PERMISSION_DECISIONS)[number];

export const PERMISSION_PROMPT_DECISIONS: readonly PermissionPromptDecision[] = WORK_LOG_PERMISSION_DECISIONS;

export function isPermissionPromptDecision(value: unknown): value is PermissionPromptDecision {
  return typeof value === 'string' && (PERMISSION_PROMPT_DECISIONS as readonly string[]).includes(value);
}

export const PERMISSION_EXPLAIN_MESSAGE =
  'User requested explanation: Before retrying this tool, explain in the conversation why you need to use this tool, what it will do, and what the expected outcome is. Then request permission again.';

/** The part of `SessionRegistry` an answer needs: the disable-rule answer, and the work log entry. */
export interface DangerousRuleSessions {
  getSessionKey(channel: string, threadTs?: string): string;
  disableDangerousRules(sessionKey: string, ruleIds: string[]): void;
  /** A Slack session's record — its conversation, where the answer is recorded. */
  getSession?(channel: string, threadTs?: string): { conversationId?: string } | undefined;
}

export interface AnswerPermissionPromptArgs {
  approvalId: string;
  /** Slack user id of whoever answers; undefined is never the requester. */
  actor: string | undefined;
  decision: PermissionPromptDecision;
  /** Needed for `approve_disable_rule`; without it that decision is a plain approve. */
  sessions?: DangerousRuleSessions;
  /** When set, the prompt must belong to this session thread. */
  thread?: PermissionPromptTarget;
  /**
   * Z 2026-11-27 — the dashboard route saw a signed-in admin with 관리자 모드 on: they answer a prompt raised for
   * someone else. Re-checked: `actor` must be in ADMIN_USERS.
   */
  adminMode?: boolean;
  /**
   * The project's chat answers for the requester by itself (.prd/50 O13), what its grades leave to it. The task and the
   * work log are told so. Never for a call the AI advised against.
   */
  byProject?: true;
  /** The words of `actor` in the project's chat that gave it, when it was no press on a card: they go on record. */
  said?: string;
  /** Whether that yes still holds, asked last, with nothing between it and the answer. */
  stands?: () => boolean;
}

export type PermissionPromptAnswer =
  | { ok: true; pending: PendingApproval; disabledRuleIds: string[] }
  | { ok: false; reason: 'not_found' | 'already_answered' | 'taken_back' }
  | { ok: false; reason: 'not_requester'; requester?: string }
  /** The project's chat may not say this one: its person answers. */
  | { ok: false; reason: 'needs_person' }
  /** The AI advised against the call: ask the requester again, then answer `approve_confirmed`. */
  | { ok: false; reason: 'confirm_required'; advice: PermissionAdvice };

/**
 * The first asks this process made (approval id → who was asked, when). The second confirmation of a prompt the
 * AI advised against is honoured only after the server itself answered `confirm_required` to that requester
 * (review R1, astra P1): an `approve_confirmed` sent straight away is only the first answer. The Slack buttons
 * and the dashboard both answer in this process; a restart drops the record and the requester is asked again.
 */
const firstAsks = new Map<string, { actor: string; at: number }>();
/**
 * One first ask per (prompt, actor): since 관리자 모드 (Z 2026-11-27) the requester and an admin may both answer one
 * prompt, and one's first ask must not erase the other's (review R1).
 */
function firstAskKey(approvalId: string, actor: string): string {
  return `${approvalId}\u0000${actor}`;
}
/** A prompt was claimed: every first ask of it is spent. */
function forgetFirstAsks(approvalId: string): void {
  const prefix = `${approvalId}\u0000`;
  for (const key of firstAsks.keys()) if (key.startsWith(prefix)) firstAsks.delete(key);
}
/** A first ask older than the prompt's own lifetime has no prompt left to confirm. */
const FIRST_ASK_TTL_MS = 10 * 60 * 1000;

function pruneFirstAsks(now: number): void {
  for (const [id, ask] of firstAsks) if (now - ask.at > FIRST_ASK_TTL_MS) firstAsks.delete(id);
}

/**
 * An approve of a prompt the AI advised against must be confirmed a second time: a plain approve always asks;
 * an `approve_confirmed` asks too unless this requester was already asked.
 */
function needsSecondConfirmation(
  pending: PendingApproval,
  decision: PermissionPromptDecision,
  approvalId: string,
  actor: string,
): boolean {
  if (pending.advice?.recommendation !== 'deny') return false;
  if (decision === 'approve' || decision === 'approve_disable_rule') return true;
  if (decision !== 'approve_confirmed') return false;
  const ask = firstAsks.get(firstAskKey(approvalId, actor));
  return !ask || ask.actor !== actor || Date.now() - ask.at > FIRST_ASK_TTL_MS;
}

/** A permission prompt record that is still pending, or null. */
export async function loadPermissionPrompt(approvalId: string): Promise<PendingApproval | null> {
  const pending = await sharedStore.getPendingApproval(approvalId);
  return pending && pending.kind === PERMISSION_PROMPT_KIND ? pending : null;
}

/** Where a prompt is answered: a Slack session's thread. */
export type PermissionPromptTarget = { channel: string; threadTs?: string };

/** True when `pending` was raised in the given session thread. */
export function promptBelongsToThread(
  pending: Pick<PendingApproval, 'channel' | 'thread_ts'>,
  thread: PermissionPromptTarget,
): boolean {
  return pending.channel === thread.channel && (pending.thread_ts ?? '') === (thread.threadTs ?? '');
}

/** The session whose dangerous rules an approve-and-disable silences, if any. */
function ruleScopeKey(pending: PendingApproval, sessions: DangerousRuleSessions): string | undefined {
  return pending.channel ? sessions.getSessionKey(pending.channel, pending.thread_ts) : undefined;
}

/** Answers under way that may still let go of their claim (`stands`), by their prompt. */
const provisional = new Map<string, Set<Promise<unknown>>>();

export async function answerPermissionPrompt(args: AnswerPermissionPromptArgs): Promise<PermissionPromptAnswer> {
  if (!args.stands) return answer(args);
  const run = answer(args);
  // All of them: one that came second and lost must not hide the one that has the prompt.
  const under = provisional.get(args.approvalId) ?? new Set();
  provisional.set(args.approvalId, under.add(run));
  try {
    return await run;
  } finally {
    under.delete(run);
    if (!under.size) provisional.delete(args.approvalId);
  }
}

/** One answer has the prompt. Whoever meets one that may still be taken back waits for what becomes of it. */
async function claim({ approvalId, stands }: AnswerPermissionPromptArgs): Promise<boolean> {
  if (await sharedStore.claimPermissionResponse(approvalId)) return true;
  const other = stands ? undefined : provisional.get(approvalId);
  if (!other) return false;
  await Promise.allSettled(other);
  return sharedStore.claimPermissionResponse(approvalId);
}

/** How long an answer given for a person waits until the prompt's card is up. */
const POSTED_WAIT_MS = 20_000;
const POSTED_LOOK_MS = 250;

/** The prompt, once its server takes an answer to it (`PendingApproval.posted`). */
async function postedPrompt(approvalId: string): Promise<PendingApproval | null> {
  const until = Date.now() + POSTED_WAIT_MS;
  for (;;) {
    const pending = await loadPermissionPrompt(approvalId);
    if (pending?.posted !== false) return pending;
    if (Date.now() >= until) return null;
    await new Promise((resolve) => setTimeout(resolve, POSTED_LOOK_MS));
  }
}

async function answer(args: AnswerPermissionPromptArgs): Promise<PermissionPromptAnswer> {
  const { approvalId, actor, decision, sessions, thread } = args;

  // Nobody saw it yet when the project answers, or words from the chat do: they may be faster than the card.
  const pending = await (args.byProject || args.said ? postedPrompt(approvalId) : loadPermissionPrompt(approvalId));
  if (!pending) return { ok: false, reason: 'not_found' };
  if (thread && !promptBelongsToThread(pending, thread)) return { ok: false, reason: 'not_found' };
  const requester = !!actor && !!pending.user && actor === pending.user;
  const adminForRequester = args.adminMode === true && !!actor && getAdminUsers().has(actor);
  if (!actor || (!requester && !adminForRequester)) {
    return { ok: false, reason: 'not_requester', requester: pending.user };
  }
  // By itself the project may turn a call down, and allow what the bot's own look at it finds right.
  const itsOwn = decision === 'deny' || (decision === 'approve' && pending.advice?.recommendation === 'approve');
  if (args.byProject && !itsOwn) {
    return { ok: false, reason: 'needs_person' };
  }
  // Before the claim: the prompt stays open for the confirmed answer.
  // Of a yes said in the project's chat it was looked whether the words are about this very call, which was shown there.
  if (!args.said && pending.advice && needsSecondConfirmation(pending, decision, approvalId, actor)) {
    const now = Date.now();
    pruneFirstAsks(now);
    firstAsks.set(firstAskKey(approvalId, actor), { actor, at: now });
    return { ok: false, reason: 'confirm_required', advice: pending.advice };
  }

  if (!(await claim(args))) return { ok: false, reason: 'already_answered' };
  // Claimed: this prompt gets no further answer, so its first ask is spent.
  forgetFirstAsks(approvalId);
  // The MCP server may have timed out between the load and the claim. The
  // claim stays, so nobody else answers it either.
  if (!(await sharedStore.getPendingApproval(approvalId))) return { ok: false, reason: 'not_found' };

  // Taken back meanwhile: the prompt stays open for a person.
  if (args.stands && !args.stands()) {
    await sharedStore.releasePermissionClaim(approvalId);
    return { ok: false, reason: 'taken_back' };
  }

  const { response, disabledRuleIds } = responseFor(decision, pending, sessions);
  if (args.byProject) {
    response.message = `${decision === 'approve' ? 'Approved' : 'Denied'} by the project for the user`;
  }
  try {
    await sharedStore.storePermissionResponse(approvalId, response);
  } catch (error) {
    // Nothing reached the MCP server and nothing was changed: give the claim
    // back so the prompt can still be answered before it expires.
    await sharedStore.releasePermissionClaim(approvalId);
    throw error;
  }
  // The stored answer goes into the session's work log (SSOT 2026-11-02 T1). An
  // approve-and-disable that silences nothing reads as the plain approve it was.
  recordAnswer(
    pending,
    decision === 'approve_disable_rule' && disabledRuleIds.length === 0 ? 'approve' : decision,
    actor,
    sessions,
    args.said,
    args.byProject,
  );
  // Only the winner, and only once its answer is stored: silence the rules.
  if (sessions && disabledRuleIds.length > 0) {
    const scope = ruleScopeKey(pending, sessions);
    if (scope) sessions.disableDangerousRules(scope, disabledRuleIds);
  }
  return { ok: true, pending, disabledRuleIds };
}

/** How each answer reads in the work log: the line's head and whether the call runs. */
const ANSWER_LINES: Record<PermissionPromptDecision, { head: string; ok: boolean }> = {
  approve: { head: '✅ 권한 승인', ok: true },
  approve_disable_rule: { head: '🔓 권한 승인 · 규칙 끔', ok: true },
  approve_confirmed: { head: '⚠️ 권한 승인 (2차 확인)', ok: true },
  deny: { head: '❌ 권한 거부', ok: false },
  explain: { head: '💡 설명 요청 (실행 안 함)', ok: false },
};
const ADVICE_WORDS = { approve: 'AI 🟢 승인 추천', deny: 'AI 🔴 실행 말 것' } as const;
/** Longest call summary in the work log line (the full input is the tool entry's raw). */
const CALL_SUMMARY_MAX = 200;

/** One line for the call a prompt was about: a Bash command, a file path, else the input as JSON. */
function callSummary(input: unknown): string {
  const o = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const pick = [o.command, o.file_path, o.path, o.url].find((v) => typeof v === 'string' && v.trim());
  let text: string;
  if (typeof pick === 'string') text = pick;
  else {
    try {
      text = JSON.stringify(input ?? {}) ?? '';
    } catch {
      text = '';
    }
  }
  text = text.replace(/\s+/g, ' ').trim();
  return text.length > CALL_SUMMARY_MAX ? `${text.slice(0, CALL_SUMMARY_MAX - 1)}…` : text;
}

/**
 * Record a stored answer in the session's work log (SSOT 2026-11-02 T1): a
 * `permission` entry — the decision, the tool and call, the AI's advice, who
 * answered. A prompt's answer is conversation-level. Never throws: the answer is already stored.
 */
function recordAnswer(
  pending: PendingApproval,
  decision: PermissionPromptDecision,
  actor: string,
  sessions: DangerousRuleSessions | undefined,
  said: string | undefined,
  byProject: true | undefined,
): void {
  try {
    const session = pending.channel ? sessions?.getSession?.(pending.channel, pending.thread_ts) : undefined;
    const conversationId = session?.conversationId;
    if (!conversationId) return;
    const line = ANSWER_LINES[decision];
    const tool = String(pending.tool_name ?? '');
    const ai = pending.advice?.recommendation;
    const call = callSummary(pending.input);
    const chat = !said && byProject ? '프로젝트가 대신 답함' : '';
    const text = [line.head, tool, call, ai ? ADVICE_WORDS[ai] : '', chat].filter(Boolean).join(' · ');
    recordConversationWorkLog(
      conversationId,
      {
        kind: 'permission',
        text,
        tool,
        ok: line.ok,
        permission: { decision, by: actor, ...(ai ? { ai } : {}) },
        ...(said ? { chatQuote: said } : {}),
      },
      { sessionKey: sessions?.getSessionKey(pending.channel ?? '', pending.thread_ts) },
    );
  } catch {
    // The work log is a record, never a reason to lose an answer that is stored.
  }
}

/** The response the decision stores, and the rules it silences (pure). */
function responseFor(
  decision: PermissionPromptDecision,
  pending: PendingApproval,
  sessions: DangerousRuleSessions | undefined,
): { response: PermissionResponse; disabledRuleIds: string[] } {
  switch (decision) {
    case 'approve':
      return { response: { behavior: 'allow', message: 'Approved by user' }, disabledRuleIds: [] };
    case 'approve_confirmed':
      return {
        response: {
          behavior: 'allow',
          message:
            pending.advice?.recommendation === 'deny'
              ? 'Approved by user after a second confirmation (the AI advised against it)'
              : 'Approved by user',
        },
        disabledRuleIds: [],
      };
    case 'deny':
      return { response: { behavior: 'deny', message: 'Denied by user' }, disabledRuleIds: [] };
    case 'explain':
      return { response: { behavior: 'deny', message: PERMISSION_EXPLAIN_MESSAGE }, disabledRuleIds: [] };
    case 'approve_disable_rule': {
      const ruleIds = pending.rule_ids ?? [];
      if (!sessions || ruleIds.length === 0 || !pending.channel) {
        return { response: { behavior: 'allow', message: 'Approved by user' }, disabledRuleIds: [] };
      }
      return {
        response: {
          behavior: 'allow',
          message: `Approved by user; rule(s) disabled for this session: ${ruleIds.join(', ')}`,
        },
        disabledRuleIds: ruleIds,
      };
    }
  }
}
