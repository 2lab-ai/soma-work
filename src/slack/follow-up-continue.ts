/**
 * A task that stops unfinished goes on by itself.
 *
 * SSOT (Z, 2026-12-31), on the card that asked "멈춘 작업을 어떻게 할까요": "이 조건은 그냥 자동으로 막힌 부분을 직접
 * 해결해서 끝까지 진행하도록 항상 해줘 물어보지 말고".
 *
 * The last Executive Summary left a ⚠️ line (`session.followUp`, the verdict): the agent stopped with its own work
 * unfinished. The host used to ask what to do next (#917); now it starts the next turn itself, with what that card
 * recommended: resolve the blocker and finish.
 *
 * - **It approves nothing.** The turn is the host's (`hostTurn`, no `saidBy`, no approval id): every gate stands as
 *   before it, and its text tells the model so. A merge, a deploy or a deletion still needs its own approval.
 * - **It is for the owner's own work.** The turn runs as the session's owner, so it goes on only with what the owner
 *   asked: when someone else wrote last, nobody did (another agent's mail opened the thread), or the turn that left the
 *   work was not the owner's, the thread is told that work is left — no question, and no run with rights its author does
 *   not have. So is an environment user's: an admin approves one run of it, not the next. An epic's child is not for the
 *   host either: its epic hears that it left work, and decides.
 * - **A person's part is asked for itself**, not "how should I go on": the text sends a decision to ASK_USER_QUESTION
 *   and a step only they can take to instruct_user. While one of these is open, the host waits for the person.
 * - **It ends.** {@link FOLLOW_UP_SAME_REASON_RUNS} runs in a row that come back with the same reason, or
 *   {@link FOLLOW_UP_MAX_RUNS} runs in all, since the person's last word: then the thread is told, not asked. Every run
 *   counts as it is sent, also one that never begins (it is tried again within the limits). One that fails ends as any
 *   failed turn: it has its own retry, or its person. Only a person's word (or their cron job's next fire) starts the
 *   count again ({@link isWord}) — never a summary, which the model writes, nor what another agent tells this one.
 * - **A person's stop holds it** (a stopped turn, a goal set aside) until they write again.
 *
 * A verdict is open until something handles it (`handledAt`): a turn of the model starts ({@link takeVerdict} — it judges
 * the work anew), the turn that wrote it did not end well, or a person stopped it. Nothing else is kept about a run that
 * has to wait: after a clean restart an open verdict is simply still open; after any other end of the bot none is.
 * This module decides; `SlackHandler.goOnUnfinished` starts the turn.
 */

import { type DisplayLang, trIn } from '@soma/common/i18n';
import { DEFAULT_GOAL_MAX_CONTINUATIONS } from '@soma/slack/goal/model';
import { phaseOf } from '@soma/slack/goal/read';
import { neutralizeSlackMentions } from '@soma/slack/slack-mentions';
import type { AutoContinue } from '../types';
import { inertSkillRefs } from './env-skill-handoff-host';
import { voidFollowUp } from './summary-service';

/** Automatic runs in a row that may come back with the same reason — the goal loop's "same failure twice". */
export const FOLLOW_UP_SAME_REASON_RUNS = 2;

/** Automatic runs since the person's last word, whatever their reasons — the goal loop's default number of turns. */
export const FOLLOW_UP_MAX_RUNS = DEFAULT_GOAL_MAX_CONTINUATIONS;

/** The most reasons remembered as told ({@link AutoContinue.told}). */
const TOLD_MAX = 20;

/** How the turn's text starts: the dashboard draws it as one line of the host's (`sysTurnInfo`). */
export const FOLLOW_UP_TURN_TEXT_PREFIX = '[unfinished-work';

/**
 * What the turn is to every gate: the host's own, with nobody's word in it. `cardWake: 'turn'` — the card's work goes
 * on, so a cron job's own turn hands its channels on, and any other turn's does not (`cronJobOfTurn`).
 */
export const FOLLOW_UP_TURN_ROUTE = { skipAutoBotThread: true, hostTurn: true, cardWake: 'turn' } as const;

/** The session fields read here (a `ConversationSession`, or a test double). */
export interface UnfinishedSession {
  ownerId?: string;
  parentTaskId?: string;
  sessionId?: string;
  activityState?: string;
  state?: string;
  terminated?: boolean;
  safeguardHalt?: unknown;
  incidentRequest?: unknown;
  followUp?: { reason?: string; at?: number; by?: string; handledAt?: number };
  autoContinue?: AutoContinue;
  actionPanel?: { pendingQuestion?: unknown; pendingChoice?: unknown; waitingForChoice?: boolean };
  taskPlan?: { state?: string };
  goal?: UnfinishedGoal;
  goalPaused?: UnfinishedGoal[];
  userActions?: Array<{ title?: string; status?: string; optional?: boolean; createdAt?: number }>;
  lastPersonStopAtMs?: number;
  pendingRetryAt?: number;
  pendingRetrySessionId?: string;
}

interface UnfinishedGoal {
  goalId?: string;
  signedBy?: string;
  status?: string;
  updatedAt?: number;
  pendingEval?: unknown;
  evalBackoffUntil?: number;
  stall?: unknown;
  capDecisionId?: string;
  capDmPendingAt?: number;
}

/**
 * The turn's text. The reason is the model's own ⚠️ line: escaped, so it cannot end its block and speak as the host,
 * and with its skill references made inert, so naming one does not run it.
 */
export function followUpTurnText(input: { reason: string; run: number; same: number }): string {
  const reason = inertSkillRefs(input.reason)
    .replace(/\$/g, '＄')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
  return [
    `${FOLLOW_UP_TURN_TEXT_PREFIX} ${input.run}] This comes from the host, not the user. Your last summary left work of this session unfinished:`,
    '<unfinished>',
    reason,
    '</unfinished>',
    'Resolve the blocker yourself and carry the work through to the end. Never ask whether or how to go on: the answer is always this.',
    ...(input.same > 0
      ? [
          'The automatic run before this one came back with the same reason. Do not repeat what it tried: take another way, or hand over exactly the part that needs a person, as below.',
        ]
      : []),
    '',
    '- This message approves nothing. A merge, a deploy, a deletion, a payment, a message to others or a change of permissions needs the same approval as before it. Do not work around a refusal.',
    '- First finish everything that does not wait on a person.',
    '- Then, for a decision or an approval only a person can give, ask for exactly that with ASK_USER_QUESTION: name the decision, or the action to approve. For a step or an access only a person can give, hand it over with instruct_user. Once: what is already asked, handed over or declined is not asked again.',
    '- What waits only on a person keeps its ⚠️ line in your summary; when nothing is left unfinished, there is none.',
  ].join('\n');
}

const oneLine = (reason: string): string => reason.trim().replace(/\s+/g, ' ');

/** The names in a mirror of the model's words are broken, so the notice pings no one. */
const quoted = (text: string): string => neutralizeSlackMentions(text.trim());

/** A template in `lang` with its values as they are: the reason is someone's own words, never translated. */
const inLang =
  (lang: DisplayLang) =>
  (strings: TemplateStringsArray, ...values: unknown[]): string =>
    trIn(lang, strings, ...values);

/** What the thread reads as a run starts. Not a question. */
export function runNotice(lang: DisplayLang, step: RunStep): string {
  return inLang(lang)`▶️ 끝나지 않은 작업을 자동으로 이어서 진행합니다 (${step.run}번째).\n이유: ${quoted(step.reason)}`;
}

/** … as the runs end, with the required task the person has open, if any. */
export function stopNotice(lang: DisplayLang, step: StopStep): string {
  const reason = quoted(step.reason);
  return step.openTask
    ? inLang(
        lang,
      )`⏹️ 자동으로 ${step.runs}번 이어서 진행했지만 끝나지 않아 멈췄습니다. 이 스레드에 글을 쓰면 다시 진행합니다.\n이유: ${reason}\n기다리는 사용자 작업: ${quoted(step.openTask)}`
    : inLang(
        lang,
      )`⏹️ 자동으로 ${step.runs}번 이어서 진행했지만 끝나지 않아 멈췄습니다. 이 스레드에 글을 쓰면 다시 진행합니다.\n이유: ${reason}`;
}

/** … when work is left and the host does not go on with it: someone else's, or nothing can start there any more. */
export function leftNotice(lang: DisplayLang, reason: string): string {
  return inLang(
    lang,
  )`ℹ️ 끝나지 않은 작업이 남아 있습니다. 이 스레드에 글을 쓰면 이어서 진행합니다.\n이유: ${quoted(reason)}`;
}

/** … when its thread cannot go on with it at all: the card runs on a node that is gone. */
export function stuckNotice(lang: DisplayLang, reason: string): string {
  return inLang(
    lang,
  )`ℹ️ 끝나지 않은 작업이 남아 있습니다. 이 카드의 노드가 삭제되어 이 스레드에서는 이어갈 수 없으니 새 작업으로 시작해 주세요.\n이유: ${quoted(reason)}`;
}

/** A required task the person has not done yet. */
const isOpenTask = (a: { status?: string; optional?: boolean }): boolean => a.status === 'pending' && !a.optional;

/**
 * The person has the word, or took the work out of the agent's hands since they last wrote: something is asked of
 * them (by the goal loop at its limits too), a required task was handed to them, they stopped the work, or they set its
 * goal aside.
 */
function personHolds(session: UnfinishedSession): boolean {
  const panel = session.actionPanel;
  if (panel?.pendingQuestion || panel?.pendingChoice || panel?.waitingForChoice === true) return true;
  // No turn holds the session any more ({@link somethingActs}): a question stands, one of the goal loop's too.
  if (session.activityState === 'waiting') return true;
  if (session.taskPlan?.state === 'awaiting') return true;
  const since = session.autoContinue?.since ?? 0;
  if ((session.lastPersonStopAtMs ?? -1) >= since) return true;
  const phase = phaseOf(session.goal)?.kind;
  if (phase === 'asking' || phase === 'stopped') return true;
  if (session.userActions?.some((a) => isOpenTask(a) && (a.createdAt ?? 0) >= since)) return true;
  return goalSetAsideSince(session, since);
}

/** They set a goal of the session aside at `since` or later. */
export function goalSetAsideSince(session: object, since: number): boolean {
  const { goal: current, goalPaused = [] } = session as UnfinishedSession;
  return [current, ...goalPaused].some((goal) => goal?.status === 'paused' && (goal.updatedAt ?? 0) >= since);
}

/** The work is out of play: nothing of the host's may start it again. An incident's thread is between two bots. */
function outOfPlay(session: UnfinishedSession): boolean {
  return (
    session.terminated === true || session.state === 'SLEEPING' || !!session.safeguardHalt || !!session.incidentRequest
  );
}

/** A turn runs, or something is about to act: the goal loop, an armed error retry. */
function somethingActs(session: UnfinishedSession, input: { hostActs: boolean; now: number }): boolean {
  if (input.hostActs || session.activityState === 'working') return true;
  const phase = phaseOf(session.goal);
  if (phase) {
    if (session.goal?.pendingEval) return true;
    if (phase.kind === 'retrying' && phase.until > input.now) return true;
  }
  const retryAt = Number(session.pendingRetryAt);
  return (
    Number.isFinite(retryAt) &&
    retryAt > input.now &&
    session.pendingRetrySessionId !== undefined &&
    session.pendingRetrySessionId === session.sessionId
  );
}

/** The next automatic run: its number, and how many runs before it came back with this very reason. */
export interface RunStep {
  run: number;
  same: number;
  reason: string;
}

/** The runs are over: after how many, and the required task the person still has open. */
export interface StopStep {
  stop: true;
  runs: number;
  reason: string;
  openTask?: string;
}

/** Work the host does not go on with: the person has the word, its epic decides, or it is not the owner's own. */
export interface LeaveStep {
  leave: 'person' | 'epic' | 'other';
  reason: string;
}

/** Something acts already: a turn, or the host is about to start one. That takes the work, and tells its end. */
export interface WaitStep {
  wait: true;
}

/** An environment user (`src/env-users.ts`): each run of it needs an admin's approval. No Slack id has this shape. */
const isEnvironment = (ownerId: string | undefined): boolean => ownerId?.startsWith('env:') === true;

/** An open verdict that names whose turn left it. */
export function hasOpenVerdict(session: Pick<UnfinishedSession, 'followUp'> | undefined): boolean {
  const f = session?.followUp;
  return !!f?.by && f.handledAt === undefined && typeof f.reason === 'string' && !!f.reason.trim();
}

/**
 * What comes after a stop that left work unfinished: the next run, the end of the runs, work that is not the host's to
 * go on with, something else that acts first, or nothing — no open verdict, or work that is out of play. `hostActs`: a
 * turn runs, or the host is about to act. `held`: what the person sent next cannot run until they lift what stopped it.
 */
export function nextStep(
  session: UnfinishedSession | undefined,
  input: { hostActs: boolean; held?: boolean; now: number },
): RunStep | StopStep | LeaveStep | WaitStep | undefined {
  if (!session || !hasOpenVerdict(session)) return undefined;
  if (outOfPlay(session)) return undefined;
  if (somethingActs(session, input)) return { wait: true };
  const { ownerId } = session;
  const { reason = '', by } = session.followUp ?? {};
  const { runs = 0, reasons = [], by: wroteLast } = session.autoContinue ?? {};
  if (input.held || personHolds(session)) return { leave: 'person', reason };
  if (session.parentTaskId) return { leave: 'epic', reason };
  if (by !== ownerId || wroteLast !== ownerId || isEnvironment(ownerId)) return { leave: 'other', reason };
  // How many automatic runs in a row were given this very reason and came back with it.
  const tried = oneLine(reason);
  let same = 0;
  while (reasons[reasons.length - 1 - same] === tried) same++;
  // A required task the person had before their last word is still open: likely what this waits for. One try for a reason
  // is enough, also when another one came in between.
  const open = session.userActions?.find(isOpenTask);
  const again = open ? reasons.includes(tried) : same >= FOLLOW_UP_SAME_REASON_RUNS;
  if (again || runs >= FOLLOW_UP_MAX_RUNS) {
    return { stop: true, runs, reason, ...(open ? { openTask: open.title || '?' } : {}) };
  }
  return { run: runs + 1, same, reason };
}

/** The run is sent: it counts. Its verdict stays open until its turn starts. */
export function noteRunStarted(session: object, step: RunStep): void {
  const s = session as UnfinishedSession;
  const reasons = [...(s.autoContinue?.reasons ?? []), oneLine(step.reason)].slice(-FOLLOW_UP_MAX_RUNS);
  s.autoContinue = { since: 0, ...s.autoContinue, runs: step.run, reasons };
}

/** The runs are over for this verdict. True: the thread has not been told for this reason since the person wrote. */
export function noteRunsEnded(session: object, step: StopStep): boolean {
  const s = session as UnfinishedSession;
  takeVerdict(s);
  const { since = 0, runs = 0, told = [], ...rest } = s.autoContinue ?? {};
  const reason = oneLine(step.reason);
  if (told.includes(reason)) return false;
  s.autoContinue = { ...rest, since, runs, told: [...told, reason].slice(-TOLD_MAX) };
  return true;
}

/**
 * Whether a message is a person's word, so that the automatic runs count from it: their own (`saidBy`), one the project's
 * chat passes on for them (`personsOrder`), or their cron job's fire, unless somebody else worded it (`othersWords`).
 * Everything else is not, also when it runs as a person: a host turn, an epic's instruction to its child, one the
 * project's chat gave by itself. These would start the count again for ever. A sender that forgets its mark is not
 * counted as a person: the runs end.
 */
export function isWord(event: TurnEvent): boolean {
  const { cronFire, hostTurn, personsOrder, othersWords } = event.routeContext ?? {};
  if (othersWords) return false;
  return cronFire === true || (!event.synthetic && !hostTurn && !!(event.saidBy || personsOrder));
}

interface TurnEvent {
  user?: string;
  saidBy?: string;
  synthetic?: boolean;
  routeContext?: {
    hostTurn?: boolean;
    cronFire?: boolean;
    personsOrder?: boolean;
    othersWords?: boolean;
    goalOpeningId?: string;
    goalContinuation?: boolean;
  };
}

/**
 * A turn is about to start for this message: whose work the session's is from here (the one who wrote it; a host turn
 * carries on what was there, unless it brings another agent's words), and, for a person's word, the automatic runs count
 * anew. What comes unsigned in the owner's name does not take the work back from someone else: a compaction may replay
 * a guest's words so.
 */
export function noteTurnFor(session: object, event: TurnEvent, now: number): void {
  const s = session as UnfinishedSession;
  const { cronFire, hostTurn, personsOrder, othersWords, goalOpeningId, goalContinuation } = event.routeContext ?? {};
  const before = s.autoContinue;
  // A goal's turns carry no signature: the goal has it (`noteGoalSigner`). They are its signer's work, whoever let it
  // start, and its start is their word, once — the loop opens the next goal with a turn like any other of its.
  const goal = goalContinuation || (goalOpeningId && goalOpeningId === s.goal?.goalId) ? s.goal : undefined;
  const signer = goal?.signedBy;
  const wrote = cronFire || (!event.synthetic && !hostTurn) ? (event.saidBy ?? event.user) : undefined;
  const signed = !!event.saidBy || cronFire || personsOrder;
  const by = othersWords ? 'other' : (signer ?? (signed || wrote !== s.ownerId || !before?.by ? wrote : undefined));
  // A word that opened the goal itself counted its start.
  const started = signer ? goal?.goalId : isWord(event) ? s.goal?.goalId : undefined;
  if (isWord(event) || (signer && goal?.goalId !== before?.goal)) noteUserWord(s, now);
  if (by) s.autoContinue = { since: 0, runs: 0, ...s.autoContinue, by, ...(started ? { goal: started } : {}) };
}

/** A person spoke (or let their goal act again): the automatic runs count from here. */
export function noteUserWord(session: object | undefined, now: number): void {
  const s = session as UnfinishedSession | undefined;
  const { by, goal } = s?.autoContinue ?? {};
  // After the stop that came with it (`!` and the words), also in the same millisecond.
  const since = Math.max(now, (s?.lastPersonStopAtMs ?? 0) + 1);
  if (s) s.autoContinue = { since, runs: 0, ...(by ? { by } : {}), ...(goal ? { goal } : {}) };
}

/** The verdict is handled ({@link voidFollowUp}). True when it was open. */
export const takeVerdict = (session: object | undefined): boolean => !!session && voidFollowUp(session);
