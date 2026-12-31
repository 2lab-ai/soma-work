/**
 * A task's request for an answer or a permission, seen by its project first (.prd/50 O13). The project answers what is
 * ordinary by itself, and the rest only on words by which its person has said it already; what is left is shown to that
 * person, with the buttons the task itself has. Which of them a request is, and whether the words are there, the host
 * finds out (`leave.ts`): the model says what it would answer and why, and copies the words.
 *
 * An answer is written down before it goes, with its ground, and the post of the turn shows it.
 */

import type { ProjectTaskView } from '../board';
import { type Project, projectVault } from '../vault';
import { doAct } from './act-desk';
import { type Deed, deedsOfQuestion, gradeOfCall, leaveIn, saysAll } from './leave';
import type { OrderDesk } from './orders';
import type { ChatHost, TaskWait } from './port';
import { type ChatDecision, type ChatStore, isSaid, isWait, waitId } from './store';
import { partOf, saidPrivate } from './words';

/** A starting point, not a measurement: how many it answers by itself until a person writes again. */
export const OWN_DECISIONS_MAX = 40;
const WHAT_MAX = 160;
const ANSWER_MAX = 2_000;
const BECAUSE_MAX = 300;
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
}

/**
 * Whose it is to answer. `project`: ordinary · `words`: only with words of its person that say it · `press`: only the
 * person themselves.
 */
type Whose = 'project' | 'words' | 'press';

/** What yes and no to a wait that is no call of a tool are done with. */
const YES_TO = {
  goal: { deed: 'go-on', yes: 'goal_continue', no: 'goal_give_up' },
  plan: { deed: 'start', yes: 'plan_start', no: 'plan_cancel' },
} as const;

interface Request {
  wait: TaskWait;
  /** Who is asked. */
  asked: string;
  whose: Whose;
  deeds: Deed[];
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
  const press = { wait, asked, whose: 'press' as const, deeds: ['other' as const] };
  if (wait.card) {
    return speaksFor(scope, task, asked) ? { wait, asked, whose: 'words', deeds: [YES_TO[wait.card].deed] } : press;
  }
  if (wait.kind === 'question') {
    if (!speaksFor(scope, task, asked)) return press;
    const deeds = deedsOfQuestion(wait.text, wait.reversible);
    return { wait, asked, deeds, whose: deeds.length ? 'words' : 'project' };
  }
  // What it would run is told to nobody else, and it runs on their account.
  const call = asked === userId ? await host.callOf(task.taskId, wait.id, userId) : undefined;
  if (!call) return press;
  const { deeds, never } = gradeOfCall(call);
  return { wait, asked, deeds, call, whose: never ? 'press' : deeds.length ? 'words' : 'project' };
}

const WHOSE: Record<Whose, string> = {
  project: 'yours to answer: use answer_request',
  words: 'its person’s: answer_request only with words of theirs that say it already, else leave it',
  press: 'its person’s alone: leave it',
};

/** What the model reads of it. */
export async function requestText(scope: RequestScope, task: ProjectTaskView) {
  const request = await requestOf(scope, task);
  if (!request) return undefined;
  const { wait, whose, call, asked } = request;
  const theirs = scope.chat.saidTo(task, asked).slice(0, SAID_SHOWN);
  return {
    kind: wait.kind,
    text: wait.text,
    whose: WHOSE[whose],
    ...(call ? { tool: call.tool, wouldRun: call.input.slice(0, CALL_SHOWN), advice: call.advice ?? 'none' } : {}),
    ...(whose === 'press' || !theirs.length
      ? {}
      : { itsPersonSaidToThisTask: theirs.map(({ words }) => words.slice(0, SAID_CHARS)) }),
  };
}

/** How many requests wait for this person in the project: a plain "yes" is for the one there is. */
function waitingFor({ host, project }: RequestScope, userId: string): number {
  return host.board(project).tasks.filter((task) => {
    const wait = host.waitsFor(task.taskId);
    return !!wait && (wait.by ?? task.ownerId ?? project.ownerId) === userId;
  }).length;
}

/** Where the words stand when they are in the project's instructions, not in a post. */
export const INSTRUCTIONS = 'instructions';

/** What holds for every task: what the owner wrote in the instructions, and what a person said of all there is. */
function standingWords({ project, chat }: RequestScope, speaker: string, copied: string) {
  const rules = speaker === project.ownerId && project.instructions.trim();
  const said = saysAll(copied)
    ? chat.read().posts.filter((post) => post.by === 'person' && post.userId === speaker && isSaid(post))
    : [];
  return [
    ...[...said].reverse().map(({ id, text, at }) => ({ postId: id, words: text, at, toThis: false })),
    ...(rules ? [{ postId: INSTRUCTIONS, words: rules, at: project.updatedAt, toThis: false }] : []),
  ];
}

/** Whether what is said now can be a short yes to the request: it was there before, and it is the only one. */
export function isAnswerTo(scope: RequestScope, task: ProjectTaskView, wait: TaskWait, asked: string): boolean {
  const { chat, said } = scope;
  const askedAt = wait.at ?? chat.read().events.find((event) => event.id === waitId(task.taskId, wait))?.at;
  return !!said && askedAt !== undefined && askedAt < said.at && waitingFor(scope, asked) === 1;
}

/** The words of a person that want the deeds, or why there are none. `toThis`: a short yes will do. */
export function groundOf(
  scope: RequestScope,
  /** None: it is of no task the project has. */
  task: ProjectTaskView | undefined,
  { asked, deeds, toThis }: { asked: string; deeds: readonly Deed[]; toThis: boolean },
  copied: string,
): NonNullable<ChatDecision['said']> | { why: string } {
  const { chat, said, userId } = scope;
  // Who speaks now answers with their own words; a report has only what the one who is asked wrote before.
  const speaker = said ? userId : asked;
  const sources = [
    ...(said ? [{ postId: said.postIds[0], words: said.words, at: said.at, toThis }] : []),
    ...(task ? chat.saidTo(task, speaker) : []).map((each) => ({ ...each, toThis: false })),
    ...standingWords(scope, speaker, copied),
  ];
  let why = 'The person has written nothing here that went to this task, or was said of all of them.';
  for (const { postId, words, at, toThis: now } of sources) {
    if (!deeds.length) {
      const part = partOf(words, copied);
      if (part && part !== 'cut') return { postId, words: part.text, at };
      why = 'Nothing they said to this task has these words. Leave `their_words` out if it is your own judgment.';
      continue;
    }
    // The rules of the project change as a whole: what was said since is in them.
    const since = postId === INSTRUCTIONS ? [] : chat.saidSince(speaker, at);
    const found = leaveIn({ words, toThis: now, since }, copied, deeds);
    if ('text' in found) return { postId, words: found.text, at };
    why = found.why;
  }
  return { why };
}

export interface Answered {
  ok: boolean;
  why?: string;
  /** It ran into the host's limit. */
  limited?: true;
  /** The wait that was answered (`ChatEvent.id`). */
  eventId?: string;
}

const LEFT = 'It stays with its person: the page shows it to them with its buttons, so you need not describe it.';

/** Answer what a task waits for, for its person. */
export async function answerRequest(
  scope: RequestScope,
  task: ProjectTaskView,
  about: readonly string[],
  given: { answer: string; because: string; theirWords?: string },
): Promise<Answered> {
  const { project, chat, host, desk, runId } = scope;
  const no = (why: string): Answered => ({ ok: false, why });
  const request = await requestOf(scope, task);
  if (!request) return no('It asks nothing now.');
  const { wait, asked, deeds, whose, call } = request;
  if (whose === 'press') return no(LEFT);
  const answer = given.answer.trim().slice(0, ANSWER_MAX);
  const decision = answer === 'approve' || answer === 'deny' ? answer : undefined;
  if (wait.kind === 'permission' && !decision) return no('Answer a permission with `approve` or `deny`.');
  if (!answer) return no('Say what the answer is.');
  // To say no to a call undoes nothing; a goal or a plan is given up with it.
  const free = whose === 'project' || (wait.kind === 'permission' && decision === 'deny' && !wait.card);
  const wanted = wait.card && decision === 'deny' ? (['cancel'] as const) : deeds;
  const copied = given.theirWords?.trim();
  if (!free && !copied) return no(`Copy in \`their_words\` where they said it. ${LEFT}`);
  const found = copied
    ? groundOf(scope, task, { asked, deeds: free ? [] : wanted, toThis: isAnswerTo(scope, task, wait, asked) }, copied)
    : undefined;
  if (found && 'why' in found) return no(free ? found.why : `${found.why} ${LEFT}`);
  // They are quoted in the task, where others may read them.
  if (found && saidPrivate(found.words)) return no(`These words say themselves that something is private. ${LEFT}`);
  if (!found && chat.ownDecisions() >= OWN_DECISIONS_MAX) {
    return {
      ...no(`You have answered ${OWN_DECISIONS_MAX} requests by yourself since a person last wrote. ${LEFT}`),
      limited: true,
    };
  }
  if (wait.kind === 'question' && !projectVault().mayInstruct(project, asked, task.taskId)) return no(LEFT);

  const eventId = waitId(task.taskId, wait);
  const now = chat.now();
  const decided: ChatDecision = {
    taskId: task.taskId,
    kind: wait.kind,
    what: oneLine(call?.tool ?? wait.text, WHAT_MAX),
    answer: oneLine(answer, WHAT_MAX),
    because: oneLine(given.because, BECAUSE_MAX),
    ...(found ? { said: { ...found, words: oneLine(found.words, BECAUSE_MAX) } } : {}),
    at: now,
    state: 'begun',
  };
  const event = { id: eventId, taskId: task.taskId, kind: wait.kind, at: now, detail: wait.text, by: asked };
  chat.decide(event, decided);
  const settle = (state: 'done' | 'lost', why?: string): Answered => {
    chat.decide(event, { ...decided, state });
    return state === 'done' ? { ok: true, eventId } : { ok: false, why, eventId };
  };
  if (decision && wait.card) {
    const done = await doAct(host, project, asked, YES_TO[wait.card][decision === 'approve' ? 'yes' : 'no'], task);
    return done.ok ? settle('done') : settle('lost', done.message);
  }
  if (decision && wait.kind === 'permission') {
    const done = await host.answerCall(task.taskId, wait.id, asked, decision, found?.words);
    return done.ok ? settle('done') : settle('lost', done.message);
  }
  const sent = await desk.give(project, {
    runId,
    rootPostId: (found?.postId !== INSTRUCTIONS && found?.postId) || chat.workOrderOf(task)?.rootPostId || '',
    words: answer,
    userId: asked,
    title: task.title || task.request,
    about,
    task,
    answers: wait.id,
    decided: true,
    ...(found && deeds.length ? { leave: found.words } : {}),
  });
  return sent.state === 'refused' ? settle('lost', sent.message) : settle('done');
}

/** The answers a run of this turn that did not come to its end gave already, by their waits. */
export const decidedSince = (chat: ChatStore, at: number): string[] =>
  chat
    .read()
    .events.filter((event) => isWait(event) && (event.decided?.at ?? 0) >= at)
    .map(({ id }) => id);
