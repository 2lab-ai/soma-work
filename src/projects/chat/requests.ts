/**
 * A task's request for an answer or a permission, seen by its project first (.prd/50 O13). The project answers what is
 * ordinary by itself, and the rest only on words by which its person has said it already, to this task or in the
 * project's instructions; words of the message that is answered now go another way (`pass_approval`). What is left is
 * shown to that person, with the buttons the task itself has. Which of them a request is the host finds out
 * (`grades.ts`), and whether the words say it a second reading does (`reader.ts`): the chat's model only names them.
 *
 * An answer is written down before it goes, with its ground, and the post of the turn shows it.
 */

import { createHash } from 'node:crypto';
import type { ProjectTaskView } from '../board';
import { type Project, projectVault } from '../vault';
import { doAct } from './act-desk';
import { sentencesOf } from './approvals';
import { cannotBeUndone, isOrdinaryCall } from './grades';
import { type Ground, INSTRUCTIONS, type Said } from './ground';
import type { OrderDesk } from './orders';
import { type ChatHost, type TaskWait, waitName } from './port';
import type { Operation } from './reader';
import { type ChatDecision, type ChatStore, isOrderOf, isWait, waitId } from './store';
import { belowPrivate, saidPrivate } from './words';

/** A starting point, not a measurement: how many it answers by itself until a person writes again. */
export const OWN_DECISIONS_MAX = 40;
const WHAT_MAX = 160;
const ANSWER_MAX = 2_000;
const BECAUSE_MAX = 300;
/** Of a call, for the model and for whoever reads what the person meant. */
const CALL_SHOWN = 4_000;
/** Of what the person has said to the task, for the model to find their words in. */
const SAID_SHOWN = 5;
const SAID_CHARS = 1_000;

export interface RequestScope {
  project: Project;
  chat: ChatStore;
  host: ChatHost;
  desk: OrderDesk;
  runId: string;
  /** Whose eyes the turn has. */
  userId: string;
  said?: { postIds: string[]; at: number; words: string };
  signal: AbortSignal;
}

/**
 * Whose it is to answer. `project`: ordinary · `words`: only with words of its person that say it · `press`: only the
 * person themselves.
 */
type Whose = 'project' | 'words' | 'press';

/** What yes and no to a wait that is no call of a tool are done with. */
const YES_TO = {
  goal: { yes: 'goal_continue', no: 'goal_give_up' },
  plan: { yes: 'plan_start', no: 'plan_cancel' },
} as const;

interface Request {
  wait: TaskWait;
  /** Who is asked. */
  asked: string;
  whose: Whose;
  call?: NonNullable<Awaited<ReturnType<ChatHost['callOf']>>>;
}

const oneLine = (text: string, max: number): string => {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};

/** Whether what waits in the task may be answered for `asked` in this turn: theirs, or of work they gave here. */
function speaksFor({ project, chat, userId, said }: RequestScope, task: ProjectTaskView, asked: string): boolean {
  if (asked === userId) return true;
  if (userId !== project.ownerId) return false;
  // The owner speaks: any question in their project is theirs to answer. Nobody speaks: only what was asked for here.
  return !!said || chat.workOrderOf(task)?.userId === asked;
}

export async function requestOf(scope: RequestScope, task: ProjectTaskView): Promise<Request | undefined> {
  const { host, project, userId } = scope;
  const wait = host.waitsFor(task.taskId);
  if (!wait) return undefined;
  const asked = wait.by ?? task.ownerId ?? project.ownerId;
  const press = { wait, asked, whose: 'press' as const };
  if (wait.card) return speaksFor(scope, task, asked) ? { wait, asked, whose: 'words' } : press;
  if (wait.kind === 'question') {
    if (!speaksFor(scope, task, asked)) return press;
    return { wait, asked, whose: cannotBeUndone(wait.all ?? wait.text, wait) ? 'words' : 'project' };
  }
  // What it would run is told to nobody else, and it runs on their account.
  const call = asked === userId ? await host.callOf(task.taskId, wait.id, userId) : undefined;
  // Of one that was not read whole nobody here can say what it does.
  if (!call || call.truncated) return press;
  return { wait, asked, call, whose: isOrdinaryCall(call) ? 'project' : 'words' };
}

const WHOSE: Record<Whose, string> = {
  project: 'yours to answer: use answer_request',
  words:
    'its person’s: pass_approval when this message says it, answer_request when they said it before or the instructions do, else leave it',
  press: 'its person’s alone: leave it',
};

/** What names a request as the model read it: of a form that was answered in part meanwhile, the rest is another one. */
export const requestNumber = ({ id, text }: Pick<TaskWait, 'id' | 'text'>): string =>
  createHash('sha256')
    .update(JSON.stringify([id, text]))
    .digest('hex')
    .slice(0, 8);

/** What the model reads of it. */
export async function requestText(scope: RequestScope, task: ProjectTaskView) {
  const request = await requestOf(scope, task);
  if (!request) return undefined;
  const { wait, whose, call, asked } = request;
  const theirs = scope.chat.saidTo(task, asked).slice(0, SAID_SHOWN);
  return {
    request: requestNumber(wait),
    kind: wait.kind,
    text: wait.text,
    ...(wait.about ? { about: wait.about } : {}),
    ...(wait.weighs ? { hangsOnIt: wait.weighs } : {}),
    whose: WHOSE[whose],
    ...(call ? { tool: call.tool, wouldRun: call.input.slice(0, CALL_SHOWN), advice: call.advice ?? 'none' } : {}),
    ...(whose === 'press' || !theirs.length
      ? {}
      : { itsPersonSaidToThisTask: theirs.map(({ words }) => words.slice(0, SAID_CHARS)) }),
  };
}

export interface Answered {
  ok: boolean;
  /** It went, and it is not known yet whether it arrived. */
  unsure?: true;
  why?: string;
  /** It ran into the host's limit. */
  limited?: true;
  /** The wait that was answered (`ChatEvent.id`). */
  eventId?: string;
}

/** Words of a person, or why there are none, and whether nothing was written since that may change it. */
export interface Grounded {
  found: Ground;
  stands(): boolean;
}

const MOVED_ON =
  'It asks something else now than what you read. Look with `read_task`, and answer that if it is yours.';
const ON_ITS_WAY = 'Your answer is on its way, and it is not known yet whether it arrived. Do not answer again.';
const THEY_WRITE =
  'Its person has just written here, and that is not answered yet: it may be their answer. Leave it to the turn that answers them.';
const STOPPED = 'Meanwhile this was stopped, or the person wrote something new: nothing was answered.';
const LEFT = 'It stays with its person: the page shows it to them with its buttons, so you need not describe it.';

/** Of a call the bot's own check advises against, for whoever reads what the person meant. */
export const AGAINST =
  '(The bot’s own check advises against this call. The person did not see that: only words that name this very thing tell to do it, and no general leave.)';

export type AskedOf = Pick<Operation, 'kind' | 'what' | 'at'>;

/** A question for the second reading. Of a form that is answered in part, which part is left: the answer is for that. */
export const questionReads = ({ text, all, weighs }: Pick<TaskWait, 'text' | 'all' | 'weighs'>, answer: string) =>
  [
    all ?? text,
    weighs,
    ...(all !== undefined && all !== text ? [`(The rest is answered already. What is answered now: ${text})`] : []),
    `→ ${answer}`,
  ]
    .filter(Boolean)
    .join('\n');

/** When the words an answer rests on were written; none: they stand in the instructions alone. */
const writtenOf = ({ postId, at, since }: Said): number | undefined => (postId === INSTRUCTIONS ? since : at);

/** What the second reading is asked: whether the person told to do this. */
function operationOf({ wait, call }: Request, answer: string): AskedOf {
  const at = wait.at === undefined ? {} : { at: wait.at };
  if (wait.kind === 'question') {
    return { ...at, kind: 'answer', what: questionReads(wait, answer) };
  }
  if (answer === 'approve') {
    // They wrote before they could see it: so it is read with all of what it would run.
    const against = call?.advice === 'deny' ? `\n${AGAINST}` : '';
    return { ...at, kind: 'permission', what: call ? `${wait.text}: ${call.input}${against}` : waitName(wait) };
  }
  const what = wait.card === 'plan' ? 'turn its plan down' : 'give up its goal';
  return { ...at, kind: 'other', what: wait.about ? `${what}: “${wait.about}”` : what };
}

/** Answer what a task waits for, for its person. `ground`: looks whether these words of theirs say it. */
export async function answerRequest(
  scope: RequestScope,
  task: ProjectTaskView,
  about: readonly string[],
  /** `request`: the one that was read (`requestNumber`). */
  given: { request: string; answer: string; because: string; theirWords?: string },
  ground: (speaker: string, copied: string, operation: AskedOf) => Promise<Grounded>,
): Promise<Answered> {
  const { project, chat, host, desk, runId, said, signal } = scope;
  const no = (why: string): Answered => ({ ok: false, why });
  const request = await requestOf(scope, task);
  if (!request) return no('It asks nothing now.');
  const { wait, asked, whose, call } = request;
  if (requestNumber(wait) !== given.request) return no(MOVED_ON);
  const going = chat
    .unsettledOrders()
    .some((order) => order.decided && order.answers === wait.id && isOrderOf(order, task));
  if (going) return no(ON_ITS_WAY);
  if (whose === 'press') return no(LEFT);
  const answer = given.answer.trim().slice(0, ANSWER_MAX);
  // To a question these are answers like any other.
  const decision = wait.kind === 'permission' && (answer === 'approve' || answer === 'deny') ? answer : undefined;
  if (wait.kind === 'permission' && !decision) return no('Answer a permission with `approve` or `deny`.');
  if (!answer) return no('Say what the answer is.');
  if (decision === 'approve' && call && call.input.length > CALL_SHOWN) return no(LEFT);
  // To say no to a call undoes nothing; a goal or a plan is given up with it.
  const free = whose === 'project' || (decision === 'deny' && !wait.card);
  const copied = given.theirWords?.trim();
  if (!free && !copied) return no(`Copy in \`their_words\` where they said it. ${LEFT}`);
  const words = !free && copied ? await ground(asked, copied, operationOf(request, answer)) : undefined;
  const found = words?.found;
  if (found && 'why' in found) return no(`${found.why} ${LEFT}`);
  // They are quoted in the task, where others may read them.
  const texts = () => [project.instructions, ...chat.read().posts.map(({ text }) => text)];
  if (
    found &&
    (saidPrivate(`${found.words}\n${found.onlyIf ?? ''}`) || belowPrivate(sentencesOf(found.words), texts()))
  )
    return no(`These words say themselves that something is private. ${LEFT}`);
  if (!found && chat.ownDecisions() >= OWN_DECISIONS_MAX) {
    return {
      ...no(`You have answered ${OWN_DECISIONS_MAX} requests by yourself since a person last wrote. ${LEFT}`),
      limited: true,
    };
  }
  // Their words of now are theirs alone to act on; what was said before, or nobody had to say, is done for who is asked.
  const actor = said && found ? scope.userId : asked;
  if (wait.kind === 'question' && !projectVault().mayInstruct(project, actor, task.taskId)) return no(LEFT);
  // The reading took a moment: somebody may have answered, or stopped this, or written more.
  const same = () => {
    const now = host.waitsFor(task.taskId);
    return !!now && requestNumber(now) === given.request;
  };
  if (!same()) return no('It does not wait for this any more.');
  // What they are writing may be their own answer: nobody gives another one in between.
  const theyWrite = () => !words && chat.hasQueued(asked);
  const wanted = () => !signal.aborted && words?.stands() !== false && !theyWrite();
  if (!wanted()) return no(theyWrite() ? THEY_WRITE : STOPPED);

  const give = async (eventId: string): Promise<Answered> => {
    const now = chat.now();
    const decided: ChatDecision = {
      taskId: task.taskId,
      kind: wait.kind,
      what: oneLine(call?.tool ?? wait.text, WHAT_MAX),
      answer: oneLine(answer, WHAT_MAX),
      because: oneLine(given.because, BECAUSE_MAX),
      ...(wait.kind === 'permission' ? { asked } : {}),
      ...(found
        ? {
            said: {
              ...{ postId: found.postId, at: found.at, words: oneLine(found.words, BECAUSE_MAX) },
              ...(found.onlyIf ? { onlyIf: found.onlyIf } : {}),
            },
          }
        : {}),
      at: now,
      state: 'begun',
    };
    const event = { id: eventId, taskId: task.taskId, kind: wait.kind, at: now, detail: wait.text };
    chat.decide(event, decided);
    const settle = (state: 'done' | 'lost', why?: string): Answered => {
      chat.decide(event, { ...decided, state });
      return state === 'done' ? { ok: true, eventId } : { ok: false, why, eventId };
    };
    if (decision && wait.card) {
      const done = await doAct(
        host,
        project,
        actor,
        YES_TO[wait.card][decision === 'approve' ? 'yes' : 'no'],
        task,
        {},
        {
          stands: () => wanted() && same(),
          wanted,
        },
      );
      return done.ok ? settle('done') : settle('lost', done.message);
    }
    if (decision) {
      const done = await host.answerCall(task.taskId, wait.id, asked, decision, {
        ...(found ? { said: found.words } : {}),
        stands: wanted,
      });
      return done.ok ? settle('done') : settle('lost', done.message);
    }
    const sent = await desk.give(project, {
      runId,
      rootPostId: (found?.postId !== INSTRUCTIONS && found?.postId) || chat.workOrderOf(task)?.rootPostId || '',
      words: answer,
      userId: actor,
      title: task.title || task.request,
      about,
      task,
      answers: wait.id,
      decided: true,
      stands: () => wanted() && same(),
      ...(found
        ? {
            leave: found.words,
            ...(writtenOf(found) === undefined ? {} : { leaveAt: writtenOf(found) }),
            ...(found.postId === INSTRUCTIONS ? { byRules: true as const } : {}),
            ...(found.onlyIf ? { onlyIf: found.onlyIf } : {}),
          }
        : {}),
    });
    if (sent.state === 'refused') return settle('lost', sent.message);
    // What becomes of it is written down with its order (`ChatStore.settleOrder`).
    return sent.state === 'sent' ? settle('done') : { ok: true, unsure: true, eventId };
  };

  const eventId = waitId(task.taskId, wait);
  // Two calls for the same one at once: the one that came second would write over what came of the first.
  if (chat.answering.has(eventId)) return no(ON_ITS_WAY);
  chat.answering.add(eventId);
  try {
    return await give(eventId);
  } finally {
    chat.answering.delete(eventId);
  }
}

/** The answers a run of this turn that did not come to its end gave already, by their waits. */
export const decidedSince = (chat: ChatStore, at: number): string[] =>
  chat
    .read()
    .events.filter((event) => isWait(event) && (event.decided?.at ?? 0) >= at)
    .map(({ id }) => id);
