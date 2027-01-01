/**
 * A task that stops unfinished goes on by itself.
 *
 * SSOT (Z, 2026-12-31), on the card that asked "멈춘 작업을 어떻게 할까요": "이 조건은 그냥 자동으로 막힌 부분을 직접
 * 해결해서 끝까지 진행하도록 항상 해줘 물어보지 말고".
 *
 * The last Executive Summary left a ⚠️ line (`session.followUp`): the agent stopped with its own work unfinished. The
 * host used to ask what to do next (#917); now it starts the next turn itself, with what that card recommended: resolve
 * the blocker and finish. Once per verdict (`followUp.handledAt`), and only when nothing else acts or asks.
 *
 * - **It approves nothing.** The turn is the host's (`hostTurn`, no `saidBy`, no approval id): every gate stands as
 *   before it, and its text tells the model so. A merge, a deploy or a deletion still needs its own approval.
 * - **A person's part is asked for itself**, not "how should I go on": the text sends a decision to ASK_USER_QUESTION
 *   and a step only they can take to instruct_user. While one of these is open, the host waits for the person.
 * - **It ends.** {@link FOLLOW_UP_SAME_REASON_RUNS} runs in a row that come back with the same reason, or
 *   {@link FOLLOW_UP_MAX_RUNS} runs in all, since the person's last word: then the thread is told, not asked. Only a
 *   person's word (or their cron job's next fire) starts the count again — never a summary, which the model writes.
 * - **A person's stop holds it** (a stopped turn, a goal set aside) until they write again.
 * - **It takes no more rights than the turn that left the work**: it runs as that turn's speaker (`followUp.by`).
 *
 * Leaf module: the text, the guard and the step. The host wires the triggers (`SlackHandler`) and the delivery
 * (`index.ts`).
 */

import { DEFAULT_GOAL_MAX_CONTINUATIONS } from '@soma/slack/goal/model';
import { phaseOf } from '@soma/slack/goal/read';
import { neutralizeSlackMentions } from '@soma/slack/slack-mentions';
import type { AutoContinue } from '../types';

/** Automatic runs in a row that may come back with the same reason — the goal loop's "same failure twice". */
export const FOLLOW_UP_SAME_REASON_RUNS = 2;

/** Automatic runs since the person's last word, whatever their reasons — the goal loop's default number of turns. */
export const FOLLOW_UP_MAX_RUNS = DEFAULT_GOAL_MAX_CONTINUATIONS;

/** How the turn's text starts: the dashboard draws it as one line of the host's (`sysTurnInfo`). */
export const FOLLOW_UP_TURN_TEXT_PREFIX = '[unfinished-work';

/**
 * What the turn is to every gate: the host's own, with nobody's word in it. `cardWake: 'turn'` — the card's work goes
 * on, so a cron job's own turn hands its channels on, and any other turn's does not (`cronJobOfTurn`).
 */
export const FOLLOW_UP_TURN_ROUTE = { hostTurn: true, cardWake: 'turn', verbatimPrompt: true } as const;

/** The session fields read here (a `ConversationSession`, or a test double). */
export interface UnfinishedSession {
  sessionId?: string;
  activityState?: string;
  state?: string;
  terminated?: boolean;
  safeguardHalt?: unknown;
  followUp?: { reason?: string; at?: number; by?: string; handledAt?: number; waits?: true };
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
  status?: string;
  updatedAt?: number;
  pendingEval?: unknown;
  evalBackoffUntil?: number;
  stall?: unknown;
  capDecisionId?: string;
  capDmPendingAt?: number;
}

/** The turn's text. The reason is the model's own ⚠️ line: escaped, so it cannot end its block and speak as the host. */
export function followUpTurnText(input: { reason: string; run: number; same: number }): string {
  const reason = input.reason.replace(/</g, '&lt;').replace(/>/g, '&gt;');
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
    '- When nothing is left unfinished, your summary has no ⚠️ line.',
  ].join('\n');
}

const oneLine = (reason: string): string => reason.trim().replace(/\s+/g, ' ');

/** What the thread reads. The reason mirrors the model's words: the names in it are broken, so the notice pings no one. */
function runNotice(reason: string, run: number): string {
  return `▶️ 끝나지 않은 작업을 자동으로 이어서 진행합니다 (${run}번째).\n이유: ${neutralizeSlackMentions(reason)}`;
}

function stopNotice(reason: string, runs: number, openTask: string | undefined): string {
  const why = neutralizeSlackMentions(reason);
  return openTask
    ? `⏹️ 자동으로 ${runs}번 이어서 진행했지만 끝나지 않아 멈췄습니다. 이 스레드에 글을 쓰면 다시 진행합니다.\n이유: ${why}\n기다리는 사용자 작업: ${neutralizeSlackMentions(openTask)}`
    : `⏹️ 자동으로 ${runs}번 이어서 진행했지만 끝나지 않아 멈췄습니다. 이 스레드에 글을 쓰면 다시 진행합니다.\n이유: ${why}`;
}

/** A required task the person has not done yet. */
const isOpenTask = (a: { status?: string; optional?: boolean }): boolean => a.status === 'pending' && !a.optional;

/**
 * The person has the word, or took the work out of the agent's hands since they last wrote: something is asked of
 * them, a required task was handed to them, they stopped the work, or they set its goal aside.
 */
function personHolds(session: UnfinishedSession): boolean {
  const panel = session.actionPanel;
  if (panel?.pendingQuestion || panel?.pendingChoice || panel?.waitingForChoice === true) return true;
  if (session.taskPlan?.state === 'awaiting') return true;
  const since = session.autoContinue?.since ?? 0;
  if ((session.lastPersonStopAtMs ?? -1) >= since) return true;
  if (session.userActions?.some((a) => isOpenTask(a) && (a.createdAt ?? 0) >= since)) return true;
  return [session.goal, ...(session.goalPaused ?? [])].some(
    (goal) => goal?.status === 'paused' && (goal.updatedAt ?? 0) >= since,
  );
}

/** The work is out of play: nothing of the host's may start it again. */
function outOfPlay(session: UnfinishedSession): boolean {
  return session.terminated === true || session.state === 'SLEEPING' || !!session.safeguardHalt;
}

/**
 * A turn runs, or something is about to act: the goal loop (or its own question and limits), an armed error retry.
 * Asked to go on now, and again right before the turn starts: either may begin while it waits for a free slot.
 */
export function somethingActs(session: UnfinishedSession, input: { requestActive: boolean; now: number }): boolean {
  if (input.requestActive || (session.activityState || 'idle') !== 'idle') return true;
  const phase = phaseOf(session.goal);
  if (phase) {
    if (session.goal?.pendingEval || phase.kind === 'asking' || phase.kind === 'stopped') return true;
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

/** Go on now? Only for a verdict not handled and not waiting yet, on an idle session nobody holds, with nothing about to act. */
export function mayContinue(
  session: UnfinishedSession | undefined,
  input: { requestActive: boolean; now: number },
): boolean {
  const f = session?.followUp;
  if (!session || typeof f?.reason !== 'string' || !f.reason.trim()) return false;
  if (f.handledAt !== undefined || f.waits) return false;
  return !outOfPlay(session) && !personHolds(session) && !somethingActs(session, input);
}

/**
 * The person spoke (or let their goal act again, or their cron job fired): the verdict the last summary left is this
 * turn's to act on, and the automatic runs count from here.
 */
export function noteUserWord(session: object | undefined, now: number): void {
  noteSteeredWord(session, now);
  takeVerdict(session, now);
}

/**
 * The person's message went into the running turn: the automatic runs count from here. The verdict stays: this turn may
 * have written it already, and what it leaves unfinished still goes on.
 */
export function noteSteeredWord(session: object | undefined, now: number): void {
  if (session) (session as UnfinishedSession).autoContinue = { since: now, runs: 0 };
}

/**
 * A turn starts, whoever's: it may finish what the last summary left, and its own summary judges the work anew. The old
 * verdict starts nothing after it — a deploy that waited in a lane was done by the wake, not left over.
 */
export function takeVerdict(session: object | undefined, now: number): void {
  const followUp = (session as UnfinishedSession | undefined)?.followUp;
  if (!followUp || followUp.handledAt !== undefined) return;
  followUp.handledAt = now;
  delete followUp.waits;
}

export interface UnfinishedWorkDeps {
  getSession(sessionKey: string): UnfinishedSession | undefined;
  isRequestActive(sessionKey: string): boolean;
  /**
   * Start `text` as a host turn once the session is settled and its owner has a free slot. `started` is called as it
   * starts; `dropped`, when it never will: `current` turned false meanwhile, or the session is gone.
   */
  deliver(
    sessionKey: string,
    text: string,
    opts: { current: () => boolean; started: () => void; dropped: () => void },
  ): void;
  /** Tell the thread (and the card's conversation). Not a question: nobody has to answer. */
  notify(sessionKey: string, text: string): void;
  save(): void;
  now(): number;
}

/**
 * The step after a stop that left work unfinished: the next automatic run, or — at the limit — the end of them, told
 * once for each reason. A run that has to wait for its slot is marked so on the verdict (`waits`, saved): a second
 * trigger does not line up another, and a restart starts it again.
 */
export function continueUnfinishedWork(sessionKey: string, deps: UnfinishedWorkDeps): void {
  const session = deps.getSession(sessionKey);
  if (!session || !mayContinue(session, { requestActive: deps.isRequestActive(sessionKey), now: deps.now() })) return;
  const followUp = session.followUp as NonNullable<UnfinishedSession['followUp']>;
  const reason = String(followUp.reason).trim();
  const { since = 0, runs = 0, reason: lastReason, same: lastSame = 0, told } = session.autoContinue ?? {};
  // How many automatic runs in a row were given this very reason and came back with it.
  const same = lastReason === oneLine(reason) ? lastSame + 1 : 0;
  // A required task the person had before their last word is still open: likely what this waits for. One try is enough.
  const openTask = session.userActions?.find(isOpenTask);

  if (same >= (openTask ? 1 : FOLLOW_UP_SAME_REASON_RUNS) || runs >= FOLLOW_UP_MAX_RUNS) {
    followUp.handledAt = deps.now();
    if (told !== oneLine(reason)) {
      session.autoContinue = { ...session.autoContinue, since, runs, told: oneLine(reason) };
      deps.notify(sessionKey, stopNotice(reason, runs, openTask && (openTask.title || '?')));
    }
    deps.save();
    return;
  }

  const run = runs + 1;
  followUp.waits = true;
  // The delivery waits for the session to settle: only what takes the work away drops it, not a turn that runs.
  const current = () => {
    const live = deps.getSession(sessionKey);
    return (
      !!live && live.followUp === followUp && followUp.handledAt === undefined && !outOfPlay(live) && !personHolds(live)
    );
  };
  const started = () => {
    delete followUp.waits;
    followUp.handledAt = deps.now();
    session.autoContinue = { since, runs: run, reason: oneLine(reason), same };
    deps.save();
    deps.notify(sessionKey, runNotice(reason, run));
  };
  const dropped = () => void delete followUp.waits;
  deps.deliver(sessionKey, followUpTurnText({ reason, run, same }), { current, started, dropped });
  if (followUp.waits) deps.save();
}
