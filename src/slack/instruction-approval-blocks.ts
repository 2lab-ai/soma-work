import { userMention } from './user-mention';
/**
 * #767 — the owner's Slack DM for an instruction someone else sent into their
 * work thread, and the lines the thread and the DM read once it is answered.
 *
 * Each button carries ONLY `{ requestId, decision }`. Who asked, which session
 * and which words are read back from the request store
 * (`instruction-approval.ts`) — a forged or replayed payload cannot name
 * another request's instructions or another owner.
 */

/** action_id prefix — the Bolt router (`/^instr_approval_/`) dispatches here. */
export const INSTRUCTION_APPROVAL_ACTION_PREFIX = 'instr_approval_';

export const INSTRUCTION_APPROVAL_DECISIONS = [
  'approve',
  'approve_session',
  'approve_always',
  'approve_project',
  'deny',
] as const;
export type InstructionApprovalDecision = (typeof INSTRUCTION_APPROVAL_DECISIONS)[number];
export type InstructionApprovalSurface = 'slack' | 'dashboard';

export function isInstructionApprovalDecision(value: unknown): value is InstructionApprovalDecision {
  return typeof value === 'string' && (INSTRUCTION_APPROVAL_DECISIONS as readonly string[]).includes(value);
}

/** What the owner of an ordinary session is offered, and what a project's owner is: a project keeps its own list. */
export const SESSION_DECISIONS = ['approve', 'approve_session', 'approve_always', 'deny'] as const;
export const PROJECT_DECISIONS = ['approve', 'approve_project', 'deny'] as const;

/** The answers, as the DM and the dashboard card label them (a project's `approve`: {@link PROJECT_APPROVE_LABEL}). */
export const INSTRUCTION_APPROVAL_LABELS: Record<InstructionApprovalDecision, string> = {
  approve: '✅ 승인',
  approve_session: '🔁 이 세션에서 항상 승인',
  approve_always: '⭐ 이 사람의 지시 항상 승인',
  approve_project: '🔁 이 프로젝트에서 계속 허용',
  deny: '🚫 거절',
};

export const PROJECT_APPROVE_LABEL = '✅ 이 작업만 허용';

/** What the DM and the thread need to know about one request. */
export interface InstructionApprovalView {
  requestId: string;
  ownerId: string;
  requesterId: string;
  requesterName?: string;
  sessionTitle?: string;
  /** The held instructions' words, oldest first. */
  texts: string[];
  threadUrl?: string;
  dashboardUrl?: string;
  decision?: InstructionApprovalDecision;
  decidedVia?: InstructionApprovalSurface;
  /** Who answered — the owner, or an admin deciding for them (an environment user's admins, 관리자 모드). */
  decidedBy?: string;
  /** It is for a project: `ownerId` is the project's. The DM alone names it; the thread is read by others. */
  project?: { name: string; newTask: boolean };
}

export interface SlackMessage {
  text: string;
  blocks?: any[];
}

const PREVIEW_ITEMS = 3;
const PREVIEW_CHARS = 300;

/** One instruction's words for a Slack quote: capped, one quote line per line. */
function quote(text: string): string {
  const trimmed = text.trim();
  // The bot's placeholder, not the requester's words: unquoted, so it reads in the owner's language.
  if (!trimmed) return '_(첨부만 있는 메시지)_';
  const capped = trimmed.length > PREVIEW_CHARS ? `${trimmed.slice(0, PREVIEW_CHARS)}…` : trimmed;
  return capped
    .split('\n')
    .map((line) => `> ${line}`)
    .join('\n');
}

function previewText(texts: string[]): string {
  const shown = texts.slice(0, PREVIEW_ITEMS).map(quote).join('\n');
  // The newline outside the template: the catalog matches line by line.
  const more = texts.length > PREVIEW_ITEMS ? '\n' + `_외 ${texts.length - PREVIEW_ITEMS}건_` : '';
  return shown + more;
}

function placeLine(view: InstructionApprovalView): string {
  const title = (view.sessionTitle || '').replace(/[<>|]/g, '');
  // A session's title is its own words; the default is the bot's — written whole so the catalog knows it.
  const head = title
    ? view.threadUrl
      ? `<${view.threadUrl}|${title}>`
      : `*${title}*`
    : view.threadUrl
      ? `<${view.threadUrl}|작업 스레드>`
      : '*작업 스레드*';
  const parts = [head];
  if (view.dashboardUrl) parts.push(`<${view.dashboardUrl}|대시보드에서 보기>`);
  return parts.join('  ·  ');
}

function button(view: InstructionApprovalView, decision: InstructionApprovalDecision): any {
  const label =
    decision === 'approve_always' && view.requesterName
      ? `⭐ ${view.requesterName}님 지시 항상 승인`
      : decision === 'approve' && view.project
        ? PROJECT_APPROVE_LABEL
        : INSTRUCTION_APPROVAL_LABELS[decision];
  const el: any = {
    type: 'button',
    text: { type: 'plain_text', text: label.slice(0, 75), emoji: true },
    action_id: `${INSTRUCTION_APPROVAL_ACTION_PREFIX}${decision}`,
    // `rev`: how many instructions this DM shows — an answer covers only those (astra R3).
    value: JSON.stringify({ requestId: view.requestId, decision, rev: view.texts.length }),
  };
  if (decision === 'approve') el.style = 'primary';
  if (decision === 'deny') el.style = 'danger';
  return el;
}

/** Who asks for what: whole sentences, each one catalog template for the reader's language. */
function askLine(view: InstructionApprovalView): string {
  const count = view.texts.length;
  if (view.project) {
    // The name is its owner's own words; markup in it would make a link of them.
    const name = view.project.name.replace(/[<>|*]/g, '');
    return view.project.newTask
      ? `🙋 <@${view.requesterId}>님이 프로젝트 *${name}*에서 새 작업을 시작하려고 합니다. 허용할까요?`
      : `🙋 <@${view.requesterId}>님이 프로젝트 *${name}*의 작업에 지시를 보냈습니다. 허용할까요?`;
  }
  return count > 1
    ? `🙋 <@${view.requesterId}>님이 회원님의 작업에 지시 ${count}건을 보냈습니다. 실행할까요?`
    : `🙋 <@${view.requesterId}>님이 회원님의 작업에 지시를 보냈습니다. 실행할까요?`;
}

/** The owner's DM while the request waits: who, where, the words, the answers. */
export function buildInstructionApprovalDm(view: InstructionApprovalView): SlackMessage {
  const head = askLine(view);
  const terms = view.project
    ? `허용하면 <@${view.requesterId}>님의 권한으로 실행됩니다. 작업은 프로젝트의 지침과 메모리를 읽고, 메모리를 바꾸는 일은 회원님에게 제안으로만 남깁니다. 허락은 대시보드의 프로젝트 화면에서 거둘 수 있습니다. 24시간 안에 답하지 않으면 요청이 끝납니다.`
    : `승인하면 <@${view.requesterId}>님의 권한으로 실행됩니다. 대시보드에서도 응답할 수 있고, 24시간 안에 답하지 않으면 요청이 끝납니다.`;
  return {
    text: head,
    blocks: [
      { type: 'section', text: { type: 'mrkdwn', text: `${head}\n${placeLine(view)}` } },
      { type: 'section', text: { type: 'mrkdwn', text: previewText(view.texts) } },
      {
        type: 'context',
        elements: [{ type: 'mrkdwn', text: terms }],
      },
      {
        type: 'actions',
        block_id: `instr_approval_${view.requestId}`,
        elements: (view.project ? PROJECT_DECISIONS : SESSION_DECISIONS).map((decision) => button(view, decision)),
      },
    ],
  };
}

/** What one answer means, in a sentence about the requester. */
function decisionSentence(view: InstructionApprovalView): string {
  const who = `<@${view.requesterId}>`;
  switch (view.decision) {
    case 'approve':
      return view.project
        ? `✅ ${who}님에게 이 작업의 지시를 허용했습니다.`
        : `✅ ${who}님의 지시를 승인했습니다 (이번만).`;
    case 'approve_project':
      return `🔁 ${who}님에게 이 프로젝트의 지시를 계속 허용했습니다 (프로젝트 화면에서 거둘 수 있습니다).`;
    case 'approve_session':
      return `🔁 ${who}님의 지시를 승인했습니다 — 이 세션에서는 앞으로 묻지 않습니다.`;
    case 'approve_always':
      return `⭐ ${who}님의 지시를 승인했습니다 — 앞으로 회원님의 모든 작업에서 묻지 않습니다 (대시보드 설정에서 뺄 수 있습니다).`;
    case 'deny':
      return `🚫 ${who}님의 지시를 거절했습니다 — 실행하지 않았습니다.`;
    default:
      return '';
  }
}

/** The owner's DM once answered (no buttons). */
export function buildInstructionApprovalResolvedDm(view: InstructionApprovalView): SlackMessage {
  const via = view.decidedVia === 'dashboard' ? ' — 대시보드에서 응답했습니다.' : '';
  const text = `${decisionSentence(view)}${via}`;
  return {
    text,
    blocks: [
      { type: 'section', text: { type: 'mrkdwn', text: `${text}\n${placeLine(view)}` } },
      { type: 'section', text: { type: 'mrkdwn', text: previewText(view.texts) } },
    ],
  };
}

/** The owner's DM once the request ended unanswered (expired, or its session closed). */
export function buildInstructionApprovalEndedDm(view: InstructionApprovalView, reason: string): SlackMessage {
  const text = `⌛ <@${view.requesterId}>님의 지시 승인 요청이 끝났습니다 — ${reason}. 실행하지 않았습니다.`;
  return { text, blocks: [{ type: 'section', text: { type: 'mrkdwn', text: `${text}\n${placeLine(view)}` } }] };
}

/** The thread's line when an instruction is held. */
export function instructionHeldNotice(
  view: Pick<InstructionApprovalView, 'requesterId' | 'ownerId'> & { projectId?: string },
): string {
  if (view.projectId) {
    return (
      `⏳ <@${view.requesterId}>님의 지시는 프로젝트를 만든 ${userMention(view.ownerId)}님이 허용해야 실행됩니다. ` +
      'DM과 대시보드로 물어보았습니다.'
    );
  }
  return (
    `⏳ <@${view.requesterId}>님의 지시는 이 작업의 소유자 ${userMention(view.ownerId)}님이 승인해야 실행됩니다. ` +
    '소유자에게 DM과 대시보드로 승인을 요청했습니다.'
  );
}

/** The thread's line once the owner answered. */
export function instructionDecidedNotice(view: InstructionApprovalView): string {
  const by = userMention(view.decidedBy ?? view.ownerId);
  const who = `<@${view.requesterId}>`;
  switch (view.decision) {
    case 'approve':
      return `✅ ${by}님이 ${who}님의 지시를 승인했습니다 — 실행합니다.`;
    case 'approve_session':
      return `🔁 ${by}님이 ${who}님의 지시를 승인했습니다 — 이 세션에서는 앞으로 바로 실행합니다.`;
    case 'approve_always':
      return `⭐ ${by}님이 ${who}님의 지시를 항상 승인하기로 했습니다 — 실행합니다.`;
    case 'approve_project':
      return `🔁 ${by}님이 ${who}님의 지시를 앞으로도 허용하기로 했습니다. 실행합니다.`;
    case 'deny':
      return `🚫 ${by}님이 ${who}님의 지시를 거절했습니다 — 실행하지 않았습니다.`;
    default:
      return '';
  }
}

/** A Slack click's `{ requestId, decision }`, or null when the payload is not ours. */
export function parseInstructionApprovalAction(
  body: any,
): { requestId: string; decision: InstructionApprovalDecision; revision?: number } | null {
  const raw: unknown = body?.actions?.[0]?.value;
  if (typeof raw !== 'string') return null;
  let parsed: { requestId?: unknown; decision?: unknown; rev?: unknown };
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed.requestId !== 'string' || !parsed.requestId) return null;
  if (!isInstructionApprovalDecision(parsed.decision)) return null;
  const revision = typeof parsed.rev === 'number' && Number.isInteger(parsed.rev) ? parsed.rev : undefined;
  return { requestId: parsed.requestId, decision: parsed.decision, ...(revision !== undefined ? { revision } : {}) };
}
