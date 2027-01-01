/**
 * A task in its project: how it gets in, how it stays in when its thread or its id changes, and what the project keeps
 * of it. The host alone decides the project — from the launcher's choice or from the thread the task goes on in —
 * and never the model.
 */

import { randomUUID } from 'node:crypto';
import { redactMemoryText } from '@soma/common/logger';
import { getSandboxOffAllowed } from '../config';
import { type CardLink, cardLinksOf } from '../conversation/card-links';
import { displayTitle, isPlaceholderSessionTitle } from '../format/display-title';
import { Logger } from '../logger';
import type { ArchivedSession } from '../session-archive';
import { sessionCostUsd, sessionTokens } from '../task-turn/epic-cost';
import type { ConversationSession } from '../types';
import type { UnstartedRequest } from '../user-task-queue/user-task-queue';
import { saidIn } from './chat/words';
import {
  type ProjectTurnRefusal,
  projectMembershipOf,
  projectRefusal,
  projectSandboxRefusal,
  projectTurnOf,
} from './turn';
import { taskWorkOf } from './usage';
import {
  ARCHIVED_TEXT,
  type Project,
  type ProjectGuest,
  type ProjectTask,
  type ProjectTaskLink,
  projectVault,
  type RecordedTurn,
} from './vault';

const logger = new Logger('ProjectTask');

const REQUEST_MAX = 300;
const RESULT_MAX = 300;

/** Quote, list, heading and table marks at the start of a line. `#12` is not a heading. */
const LINE_MARKS = /^(?:[\s>|]|#{1,6}\s|[-*+]\s)+/;
/** Emphasis and code marks; a `_` or `*` inside a name (`user_id`, `a__b`, `src/*.ts`) is part of it. */
const TEXT_MARKS =
  /`+|~~|\*{2,}|(?<=[\p{L}\p{N}])\*|\*(?=[\p{L}\p{N}])|(?<![\p{L}\p{N}_])_+|(?<!_)_+(?![\p{L}\p{N}_])/gu;

/** The first line that says something, without its markdown marks. */
export function firstLineOf(text: string | undefined, max: number): string {
  // Secrets go first: a token cut short, or without its marks, no longer looks like one.
  for (const raw of redactMemoryText(text ?? '').split('\n')) {
    if (/^\s*(?:```|~~~)[\w+-]*\s*$/.test(raw)) continue;
    const line = raw.replace(LINE_MARKS, '').replace(TEXT_MARKS, '').replace(/\s+/g, ' ').trim();
    if (!/[^\s=*_~`|>#+-]/.test(line)) continue;
    // Not in the middle of an emoji.
    return line.length > max ? `${line.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, '')}…` : line;
  }
  return '';
}

/** What the person asked for, on one line. */
export const requestLine = (text: string | undefined): string => firstLineOf(saidIn(text ?? ''), REQUEST_MAX);

const NO_TITLE = displayTitle({});

/** The title, or nothing when it is one of the host's stand-ins, which say nothing of the work. */
export function ownTitle(title: string | undefined): string {
  return !title || title === NO_TITLE || isPlaceholderSessionTitle(title) ? '' : title;
}

const LINK_KIND = { pr: 'pr', issue: 'issue', wiki: 'doc' } as const;

/** A card's links as the project keeps and shows them. */
export function projectLinksOf(links: readonly CardLink[]): ProjectTaskLink[] {
  return links.map(({ kind, url, text, state }) => ({
    kind: LINK_KIND[kind],
    url,
    label: text,
    ...(state ? { state } : {}),
  }));
}

/** What the project keeps of the task, as the session stands now; `kept` is what it knew of it before. */
export function taskRecordOf(
  session: ConversationSession,
  sessionKey: string,
  kept?: ProjectTask,
): Omit<ProjectTask, 'joinedAt' | 'taskId' | 'joinedLate'> {
  const instructed = session.initialInstruction || session.instructions?.[0]?.text;
  return {
    sessionKey,
    channelId: session.channelId,
    ...(session.threadTs ? { threadTs: session.threadTs } : {}),
    ...(session.conversationId ? { conversationId: session.conversationId } : {}),
    ...(session.ownerId ? { ownerId: session.ownerId } : {}),
    title: ownTitle(displayTitle(session)),
    request: requestLine(instructed),
    result: firstLineOf(session.executiveSummary?.tldr?.[0], RESULT_MAX),
    lastActivityAt: session.lastActivity instanceof Date ? session.lastActivity.getTime() : Date.now(),
    costUsd: sessionCostUsd(session),
    tokens: sessionTokens(session),
    work: taskWorkOf(session, kept?.work),
    links: projectLinksOf(cardLinksOf(session)),
  };
}

/** Bring the project's record of the task up to date; an ordinary task has none. Never throws into a turn. */
export function recordProjectTask(
  session: ConversationSession | undefined,
  sessionKey: string,
  extra: { result?: string; ended?: boolean } = {},
): void {
  if (!session?.taskId || !projectMembershipOf(session.taskId)) return;
  try {
    const record = taskRecordOf(session, sessionKey, projectVault().recordOf(session.taskId));
    projectVault().record(session.taskId, {
      ...record,
      result: record.result || firstLineOf(extra.result, RESULT_MAX),
      // A turn that was still running when its session was closed reports once more: the task stays ended.
      ...(session.terminated && !extra.ended ? {} : { endedAt: extra.ended ? Date.now() : undefined }),
    });
  } catch (error) {
    logger.warn('A project task’s record was not saved', { sessionKey, error });
  }
}

export interface NewCard {
  /** The launcher's project (`event.projectId`, host-only). */
  projectId?: unknown;
  /** Who sent the first message. */
  speaker: string;
  /** Its words. */
  request?: string;
  /** An epic, an epic's child or an incident: none of them is a project's task. */
  special?: boolean;
  /** The turn its first message opened (`startedTurn`): on record from the first write. */
  turn?: RecordedTurn;
  /**
   * Who let this one task start, when its speaker may not instruct the project: the person who answered the ask, or
   * the admin themselves. The host's word (`SlackHandler`), never the event's.
   */
  letInBy?: string;
}

/**
 * A start its own project does not take now stays there as a task that is over, with the reason: its owner can read it
 * on the project's page, and its thread is the project's. What they write there next asks the project again; as an
 * ordinary task it would mix the project's work with their personal memory.
 */
function keepRefusedStart(
  project: Project,
  session: ConversationSession,
  sessionKey: string,
  request: string | undefined,
  refusal: ProjectTurnRefusal,
): void {
  try {
    if (!session.taskId) throw new Error('the card has no task id');
    const kept = projectVault().join(project.id, {
      ...taskRecordOf(session, sessionKey),
      taskId: session.taskId,
      request: requestLine(request),
      result: firstLineOf(refusal.text, RESULT_MAX),
      endedAt: Date.now(),
    });
    if (!kept.ok) throw new Error(kept.message);
  } catch (error) {
    logger.error('A refused start was not kept in its project', { sessionKey, projectId: project.id, error });
  }
}

const ARCHIVED_WAITING = '차례를 기다리는 동안 프로젝트가 보관되어서 시작하지 않았습니다.';
const UNSTARTED: Record<UnstartedRequest['why'], string> = {
  person: '차례를 기다리다 대기를 취소해서 시작하지 않았습니다.',
  closed: '차례를 기다리는 동안 대기열에서 빠져서 시작하지 않았습니다.',
  'same-work': '같은 작업이 이미 진행 중이거나 차례를 기다리고 있어서 시작하지 않았습니다.',
};

/** The same for a new task that did not get as far as a card: it never left its owner's line, or never got into it. */
export function keepUnstartedTask({ why, message, ...at }: UnstartedRequest): void {
  if (typeof message?.projectId !== 'string') return;
  try {
    const project = projectVault().get(message.projectId);
    if (!project || projectVault().projectOfThread(at.sessionKey)?.id === project.id) return;
    const kept = projectVault().join(project.id, {
      taskId: randomUUID(),
      sessionKey: at.sessionKey,
      channelId: at.channel,
      threadTs: at.threadTs,
      ownerId: at.userId,
      title: typeof message.taskTitle === 'string' ? message.taskTitle : '',
      request: requestLine(typeof message.text === 'string' ? message.text : ''),
      result: why === 'closed' && project.status === 'archived' ? ARCHIVED_WAITING : UNSTARTED[why],
      lastActivityAt: Date.now(),
      endedAt: Date.now(),
      costUsd: 0,
      links: [],
    });
    if (!kept.ok) throw new Error(kept.message);
  } catch (error) {
    logger.error('A task that did not start was not kept in its project', { sessionKey: at.sessionKey, error });
  }
}

/**
 * A new card's project, before anything of it runs: the launcher's, or the one whose task ran in this thread before,
 * when someone who may instruct that task writes there again. Undefined: it is an ordinary card, or it is in its
 * project now and may start.
 */
export function joinNewCard(
  session: ConversationSession,
  sessionKey: string,
  card: NewCard,
): ProjectTurnRefusal | undefined {
  const chosen = card.projectId !== undefined;
  let project: Project | undefined;
  let allowed: ProjectGuest[] | undefined;
  try {
    if (chosen) {
      project = typeof card.projectId === 'string' ? projectVault().get(card.projectId) : undefined;
    } else if (!card.special) {
      const last = projectVault().lastOfThread(sessionKey);
      if (
        last &&
        session.ownerId === card.speaker &&
        projectVault().mayInstruct(last.project, card.speaker, last.record.taskId)
      ) {
        project = last.project;
        allowed = last.record.allowed;
      }
    }
  } catch (error) {
    logger.error('The project vault cannot be read — the card does not start', error);
    return projectRefusal('unreadable');
  }
  if (!project) return chosen ? projectRefusal('deleted') : undefined;
  if (session.ownerId !== card.speaker) return projectRefusal('not-allowed');
  if (chosen && !projectVault().mayInstruct(project, card.speaker)) {
    if (!card.letInBy) return projectRefusal('not-allowed');
    allowed = [{ userId: card.speaker, by: card.letInBy, at: Date.now() }];
  }
  const archived = project.status === 'archived' ? projectRefusal('archived') : undefined;
  if (card.special) return archived ?? projectRefusal('special');
  const held = archived ?? projectSandboxRefusal(card.speaker);
  if (held) {
    // A card in a thread of the project needs no record of its own: the thread is the project's already.
    if (chosen) keepRefusedStart(project, session, sessionKey, card.request, held);
    return held;
  }
  if (!session.taskId) return projectRefusal('unreadable');
  try {
    const joined = projectVault().join(project.id, {
      ...taskRecordOf(session, sessionKey),
      taskId: session.taskId,
      request: requestLine(card.request),
      ...(allowed ? { allowed } : {}),
      ...(card.turn ? { turn: card.turn } : {}),
    });
    if (!joined.ok) {
      logger.warn('A new card was not put into its project', {
        sessionKey,
        projectId: project.id,
        reason: joined.reason,
      });
      return projectRefusal(joined.reason === 'archived' ? 'archived' : 'unreadable');
    }
  } catch (error) {
    logger.error('A new card’s project record was not saved — the card does not start', { sessionKey, error });
    return projectRefusal('unreadable');
  }
  logger.info('A new card is a project’s task', { sessionKey, projectId: project.id });
  return undefined;
}

/**
 * The same task under another session: its thread moved, or it came back from disk. Under a new task id the new one is
 * in the same project. False: that could not be saved, and the session must not run (as an ordinary task it would mix
 * the project's conversation with its owner's personal memory).
 */
export function carryProjectTask(
  fromTaskId: string | undefined,
  session: ConversationSession,
  sessionKey: string,
): boolean {
  if (!fromTaskId || !projectMembershipOf(fromTaskId)) return true;
  if (!session.taskId) return false;
  try {
    if (session.taskId !== fromTaskId) {
      const kept = projectVault().recordOf(fromTaskId);
      projectVault().carry(fromTaskId, { ...taskRecordOf(session, sessionKey, kept), taskId: session.taskId });
    }
  } catch (error) {
    logger.error('A moved project task was not kept in its project', { sessionKey, error });
    return false;
  }
  recordProjectTask(session, sessionKey);
  return true;
}

interface TakenIn {
  /** Nothing of it runs now or is on its way (`nothingLeftOf`). */
  atRest?: boolean;
  /** Whether whoever told to take it in still does, asked last. */
  stands?(): boolean;
}
const NO_MORE = '그사이 멈췄거나 새로 하신 말이 있어 프로젝트에 넣지 않았습니다';

/**
 * 프로젝트에 넣기 — an ordinary task that runs already: from its next turn on it reads and saves the project's memory. What
 * it had read before stays in its conversation.
 */
export function putIntoProject(
  session: ConversationSession,
  sessionKey: string,
  projectId: string,
  by: string,
  { atRest, stands }: TakenIn = {},
): { ok: true } | { ok: false; status: 404 | 409; message: string } {
  const refuse = (status: 404 | 409, message: string) => ({ ok: false as const, status, message });
  const project = projectVault().get(projectId);
  if (!project || !projectVault().mayInstruct(project, by) || session.ownerId !== by)
    return refuse(404, '프로젝트를 찾을 수 없습니다');
  if (project.status === 'archived') return refuse(409, ARCHIVED_TEXT);
  if (projectMembershipOf(session.taskId)) return refuse(409, '이미 프로젝트에 속한 작업입니다');
  if (session.incidentRequest || session.kind === 'epic' || session.parentTaskId) {
    return refuse(409, '에픽과 장애 대응 작업은 아직 프로젝트에 넣을 수 없습니다');
  }
  if (session.nodePlacement !== undefined) {
    return refuse(
      409,
      '원격 노드에 배치된 작업은 프로젝트에 넣을 수 없습니다. 프로젝트 작업은 봇 서버에서만 실행합니다',
    );
  }
  if (!session.taskId) return refuse(409, '작업 번호가 없는 오래된 작업이라 넣을 수 없습니다');
  if (getSandboxOffAllowed() && !atRest) return refuse(409, NOT_AT_REST);
  // It could not go on in there.
  const held = projectSandboxRefusal(by);
  if (held) return refuse(409, held.text);
  if (stands?.() === false) return refuse(409, NO_MORE);
  const joined = projectVault().join(projectId, {
    ...taskRecordOf(session, sessionKey),
    taskId: session.taskId,
    joinedLate: true,
  });
  return joined.ok ? { ok: true } : refuse(409, joined.message);
}

/**
 * It may have been started outside the sandbox, by anyone who instructs it, and a turn, a process or words on their way may
 * be left of that, of a closed one too: it goes in only when there is none (ADR 0005 §6).
 */
const NOT_AT_REST =
  '이 서버에서는 멈춰 있는 작업만 프로젝트에 넣을 수 있습니다. 샌드박스 밖에서 실행하던 일이나 남은 프로세스가 있을 수 있습니다. 작업이 끝난 뒤 다시 넣거나, 프로젝트에서 새 작업으로 시작해 주세요';

/** A closed task, as the archive has it: it is over in the project too, and is opened again from there. */
export function putArchivedIntoProject(
  archived: ArchivedSession,
  projectId: string,
  by: string,
  { atRest, stands }: TakenIn = {},
): ReturnType<typeof putIntoProject> {
  const refuse = (status: 404 | 409, message: string) => ({ ok: false as const, status, message });
  const project = projectVault().get(projectId);
  if (!project || !projectVault().mayInstruct(project, by) || archived.ownerId !== by)
    return refuse(404, '프로젝트를 찾을 수 없습니다');
  if (project.status === 'archived') return refuse(409, ARCHIVED_TEXT);
  if (!archived.taskId || projectMembershipOf(archived.taskId)) return refuse(409, '이미 프로젝트에 속한 작업입니다');
  if (archived.incidentRequest || archived.kind === 'epic' || archived.parentTaskId || archived.nodePlacement) {
    return refuse(409, '에픽, 장애 대응, 원격 노드의 작업은 프로젝트에 넣을 수 없습니다');
  }
  if (getSandboxOffAllowed() && !atRest) return refuse(409, NOT_AT_REST);
  if (stands?.() === false) return refuse(409, NO_MORE);
  const joined = projectVault().join(projectId, {
    // What is asked of a session here the archive has under the same names.
    ...taskRecordOf(archived as unknown as ConversationSession, archived.sessionKey),
    taskId: archived.taskId,
    lastActivityAt: Date.parse(archived.lastActivity) || archived.archivedAt,
    endedAt: archived.archivedAt,
    joinedLate: true,
  });
  return joined.ok ? { ok: true } : refuse(409, joined.message);
}

/**
 * 프로젝트에서 빼기 — the task goes on as an ordinary one of its owner: from its next turn on with their memory, and the
 * project hears no more of it. What it knows of the project stays in its conversation. The project's owner does it, or
 * the task's.
 */
export function takeOutOfProject(
  projectId: string,
  taskId: string,
  by: string,
  sessionOf: (taskId: string) => ConversationSession | undefined,
): { ok: true; taskIds: string[] } | { ok: false; status: 404 | 409; message: string } {
  const project = projectVault().get(projectId);
  const record = projectVault().recordOf(taskId);
  if (!project || !record || (by !== project.ownerId && by !== (record.ownerId ?? project.ownerId))) {
    return { ok: false, status: 404, message: '작업을 찾을 수 없습니다' };
  }
  const left = projectVault().leave(projectId, taskId, by);
  if (!left.ok) return { ok: false, status: left.reason === 'missing' ? 404 : 409, message: left.message };
  for (const id of left.taskIds) {
    const session = sessionOf(id);
    if (!session) continue;
    // The prompt it runs with has the project's words in it.
    session.projectPrompt = undefined;
    session.systemPrompt = undefined;
  }
  logger.info('A task was taken out of its project', { projectId, taskId, by });
  return left;
}

/**
 * The project a card's work goes on in when the host starts it anew in another thread: its task's, or, when its session
 * is gone, the thread's. A refusal: it has one nothing can be told of, so the work may not go on as an ordinary task.
 */
export function projectOfCard(
  session: ConversationSession | undefined,
  sessionKey: string,
): Project | ProjectTurnRefusal | undefined {
  if (session) {
    const membership = projectMembershipOf(session.taskId);
    if (!membership) return undefined;
    return membership.kind === 'project' ? membership.project : projectRefusal(membership.kind);
  }
  try {
    return projectVault().projectOfThread(sessionKey);
  } catch (error) {
    logger.error('The project vault cannot be read — the card does not go on elsewhere', error);
    return projectRefusal('unreadable');
  }
}

/**
 * What a turn that ends leaves: in its project the task's own record, else what its person's memory is told (`capture`).
 * Of a task that was taken out while the turn ran neither has it: it was the project's turn, and that hears no more.
 */
export function leaveOfTurn(
  session: ConversationSession,
  sessionKey: string,
  result: string | undefined,
  capture: () => void,
): void {
  const now = projectMembershipOf(session.taskId);
  const { turnOfProject: its } = session;
  // Of another project's turn this one's record is not told either, when the task was moved meanwhile.
  if (now) {
    if (!its || now.kind !== 'project' || now.project.id === its) recordProjectTask(session, sessionKey, { result });
  } else if (!its) capture();
}

/** The refusal of a turn that may not run, or undefined (an ordinary task too). */
export function projectTurnRefusalOf(
  session: ConversationSession | undefined,
  speaker: string | undefined,
): ProjectTurnRefusal | undefined {
  const turn = projectTurnOf(session, speaker);
  return turn && 'refused' in turn ? turn : undefined;
}
