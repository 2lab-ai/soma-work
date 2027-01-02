/**
 * The tools a project's chat has in one turn, and nothing else has it. Who speaks and which project it is come from the
 * turn, never from an argument; a task's number is looked up in this project's board at every call, as the person who
 * speaks sees it. What the host will not do it says, with what can be done instead. What may go into which task is asked
 * where every order goes through (`OrderDesk.give`).
 */

import { parseProjectMemoryParams, runProjectMemoryCommand } from 'somalib/model-commands/project-memory-command';
import { z } from 'zod';
import type { HostTool } from '../../agent-runtime/host-tool-turn';
import { Logger } from '../../logger';
import { byNumber, type ProjectTaskView, type TaskGroup, type TaskNote } from '../board';
import type { Project } from '../vault';
import { projectVault } from '../vault';
import { isAtHome, isPrivate, seesPost, seesTask } from './access';
import { actArgsOf, doAct, planAct, readPart } from './act-desk';
import {
  ACT_NAMES,
  type ActArgs,
  type ActName,
  type Aim,
  actOf,
  actReads,
  actsText,
  isAct,
  isListAct,
  PART_NAMES,
  PARTS,
  type PartName,
  taskActOf,
} from './acts';
import {
  APPROVAL_LASTS_MS,
  leaveToMerge,
  mayMerge,
  mergedIn,
  ownWords,
  POST_ASKS_MS,
  saysWord,
  sentencesOf,
} from './approvals';
import { cannotBeUndone } from './grades';
import { earlierGround, type Ground, isGround } from './ground';
import { mayNow, NEW_TASKS_PER_TURN, type OrderDesk, type OrderInput, pullRequestStates } from './orders';
import { type ChatHost, REMIND_AFTER_MS, type TaskWait, waitName } from './port';
import { prKey, prUrl } from './pull-requests';
import { type Decision, dated, type Exchange, type Operation, Readings } from './reader';
import { AGAINST, answerRequest, type Grounded, questionReads, requestText } from './requests';
import {
  approvedThings,
  type ChatAct,
  type ChatApproval,
  type ChatAsked,
  type ChatOrder,
  type ChatPost,
  type ChatResult,
  type ChatStore,
  type ChatSuggestion,
  type ChatTaskRef,
  isFromPosts,
  isOrderOf,
  isSaid,
  isWait,
  newChatId,
  permissionsAsked,
  type Retraction,
  saidAt,
  waitId,
} from './store';
import { partOf, saidPrivate, sameWords, severalSentences, withoutTaskIds } from './words';

const logger = new Logger('ProjectChatTools');

/** A starting point, not a measurement (.prd/50 O14). */
export const OWN_ORDERS_MAX = 10;
const TITLE_MAX = 80;
const CONTEXT_MAX = 6_000;
const ANSWER_MAX = 8_000;
const LISTED_MAX = 60;
const RESULTS_MAX = 8;
const OUTSIDE_MAX = 100;
const BECAUSE_MAX = 300;
/** The most tasks of one act. */
const ACT_TASKS_MAX = 100;
const ASKED_MAX = 300;
/** How far before a person's message what it means can be: up to this many of their own posts, and posts. */
const LOOKED_BACK_OWN = 3;
const LOOKED_BACK_POSTS = 12;
const READ_BACK_MAX = 4_000;
/** The other things that are open, as the second reading gets them. */
const OPEN_MAX = 60;

export interface TurnScope {
  project: Project;
  chat: ChatStore;
  host: ChatHost;
  desk: OrderDesk;
  /** `<turn>#<try>`. */
  runId: string;
  turnId: string;
  /** Whose eyes the tools have. */
  userId: string;
  letInBy?: string;
  /** What the person said in this turn, and when; none in a report. */
  said?: { postIds: string[]; at: number; words: string; files: string[]; posts: { at: number; text: string }[] };
  /** The tasks a report is about. */
  reported: readonly string[];
  signal: AbortSignal;
  /** Told of every tool the turn uses, for whoever waits for its answer. */
  using?(tool: string): void;
  /** It was stopped, or its project was put away: it gives nothing any more. */
  over?(): boolean;
  /** The private tasks it has read so far: kept before it has their words, for the try after one that is cut off. */
  reads?(about: readonly string[]): void;
}

type Answer = { text: string; isError?: true };
const reply = (value: unknown): Answer => ({ text: JSON.stringify(value) });
const refuse = (why: string): Answer => ({ text: JSON.stringify({ ok: false, why }), isError: true });

const STATES: Record<TaskNote | TaskGroup, string> = {
  question: 'waits for a person’s answer to its question',
  permission: 'waits for a person’s permission',
  failed: 'stopped with an error',
  interrupted: 'cut off: the bot went down in the middle of its work, and nobody took it up again',
  queued: 'waits for its turn in its person’s line',
  answer: 'waits for a person',
  review: 'finished working, its pull request is open',
  running: 'running',
  resting: 'resting: finished what it was asked, can take more',
  done: 'over: closed or merged, can be taken up again',
};

const sameResult = (a: ChatResult, b: ChatResult): boolean =>
  a.taskId === b.taskId && a.url === b.url && a.artifact?.id === b.artifact?.id;

const sameAct = (a: Pick<ChatAct, 'act' | 'value' | 'ref'>, b: Pick<ChatAct, 'act' | 'value' | 'ref'>): boolean =>
  a.act === b.act && (a.value?.trim() || '') === (b.value?.trim() || '') && a.ref === b.ref;
interface ActCall {
  act: ActName;
  tasks: string[];
  value?: string;
  id?: string;
  because: string;
  their_words?: string;
}

/** What a person says of one thing, apart from the rest of their message. */
interface OwnSentences {
  text: string;
  saysPrivate: boolean;
}

/** The sentences these answers go by, in the order they were written. */
const saying = <Sentence>(read: readonly Decision[], sentences: readonly Sentence[]): Sentence[] =>
  [...new Set(read.flatMap(({ says }) => says))].sort((a, b) => a - b).map((n) => sentences[n]);

/** Where the words of an order come from, and on whose account it runs. */
type Root = Pick<OrderInput, 'rootPostId' | 'words' | 'userId' | 'lang' | 'letInBy' | 'files' | 'own' | 'posts'>;

export class TurnTools {
  /** The private tasks whose content the turn has read: who may not see one does not see what comes of the turn. */
  readonly about = new Set<string>();
  /**
   * New tasks in a private conversation that nobody can look up: not made after all, or not on the board yet. The post is
   * not for everyone either, and into a task elsewhere go only the person's words that are for it.
   */
  readonly unnamed = new Set<string>();
  /** … and those this turn tried in vain: the words may be there all the same. */
  readonly unmade = new Set<string>();
  /** The tasks it met: only these become links. */
  readonly met = new Set<string>();
  readonly refs: ChatTaskRef[] = [];
  private kept = 0;
  private giving: Promise<unknown> = Promise.resolve();
  readonly suggestions: ChatSuggestion[] = [];
  /** The requests it answered, by their waits (`ChatEvent.id`). */
  readonly decided = new Set<string>();
  readonly results: ChatResult[] = [];
  /** What it did with tasks, and what it offers. An earlier try of the turn is in it. */
  readonly acts: ChatAct[];
  /** What was done for the same words by a turn that failed, or was cut short: sent again, they do none of it twice. */
  private readonly doneBefore: ChatAct[];
  /** What is under way now: when the turn is stopped, its post says so. */
  underWay?: ChatAct;
  /** The tasks outside, read once: that goes through the files of months. */
  private outside?: ReturnType<ChatHost['outside']>;
  /** What the tasks it met wait for: whoever reads its post is told of that of the tasks it names. */
  readonly asked: ChatAsked[] = [];
  /** It ran into a limit of the host's. */
  limited = false;
  /** What a person approved, or took back, could not be written down: their words are not answered. */
  unwritten = false;
  /** Tasks for which they may have changed what they had approved, and that was not taken: they are to say it anew. */
  readonly unsettled = new Set<string>();
  /** What the person's words were read as, by someone who knows only them. */
  readonly readings: Readings;
  private readonly newReadings: (usages?: Readings['usages']) => Readings;
  /** Approvals go one after the other: of two at once each would see the other's as not given. */
  private passing: Promise<unknown> = Promise.resolve();
  private acting: Promise<unknown> = Promise.resolve();

  constructor(private readonly scope: TurnScope) {
    this.acts = [...(scope.chat.read().turn?.acts ?? [])];
    const words = scope.said?.postIds ?? [];
    this.doneBefore = scope.chat
      .read()
      .posts.filter(({ answers = [] }) => answers.some((id) => words.includes(id)))
      .flatMap((post) => post.acts ?? [])
      // What was pressed is a word of its own.
      .filter(({ state, by }) => state === 'done' && !by);
    const { host, project, userId, signal } = scope;
    this.newReadings = (usages) =>
      new Readings((question) => host.ask(project, userId, { ...question, signal }), usages);
    this.readings = this.newReadings();
  }

  private tasks(): ProjectTaskView[] {
    const { host, project, userId } = this.scope;
    return host.board(project).tasks.filter((task) => seesTask({ userId }, project, task));
  }

  private task(taskId: string): ProjectTaskView | undefined {
    return byNumber({ tasks: this.tasks() }).get(taskId);
  }

  /** All that is private and that the turn has read, or may have. */
  private known(): string[] {
    return [...this.about, ...this.unnamed, ...this.unmade];
  }

  /** What whoever gave it had read; and where it went or was to go itself, when that is private. */
  private readBy({ about = [], read = [], hidden, taskId, threadKey, id }: ChatOrder): string[] {
    return [...about, ...read, ...(hidden ? [taskId ?? threadKey ?? id] : [])];
  }

  /** What an earlier run of this turn gave, or of the same words: the turn is told of it, and its post shows it. */
  recall(order: ChatOrder): void {
    for (const name of this.readBy(order)) this.about.add(name);
    if (order.state === 'refused') return;
    const task = this.scope.host.board(this.scope.project).tasks.find((each) => isOrderOf(order, each));
    if (task) this.meet(task);
    else if (order.hidden) this.unnamed.add(order.threadKey ?? order.id);
    if (order.runId.startsWith(`${this.scope.turnId}#`)) this.show(order);
  }

  /** The task an order went to is under the turn's post, once. */
  private show({ how: went, state, approval, taskId, threadKey }: ChatOrder): void {
    const waits = approval?.after ? 'held' : 'waiting';
    const gone = state === 'sent' ? 'approved' : 'passing';
    this.showTask({ how: state === 'held' ? waits : approval ? gone : went, taskId, threadKey });
  }

  private showTask({ how, taskId, threadKey }: ChatTaskRef): void {
    const same = (known: ChatTaskRef) => known.how === how && known.taskId === taskId && known.threadKey === threadKey;
    if (this.refs.some(same)) return;
    this.refs.push({ how, ...(taskId ? { taskId } : {}), ...(threadKey ? { threadKey } : {}) });
  }

  /** From here on the turn knows something of the task. */
  meet(task: ProjectTaskView): void {
    this.met.add(task.taskId);
    // One that waits in a line gets another number when it starts; its thread stays.
    if (isPrivate(task)) this.about.add(task.taskId.startsWith('line:') ? (task.thread ?? task.taskId) : task.taskId);
  }

  /** What it waits for is told with the task. */
  waits({ taskId }: Pick<ProjectTaskView, 'taskId'>) {
    const waits = this.scope.host.waitsOf(taskId);
    for (const { id, text, kind, card } of waits) {
      if (this.asked.some((each) => each.id === id && each.taskId === taskId)) continue;
      this.asked.push({ id, taskId, kind, text: text.slice(0, ASKED_MAX), ...(card ? { card } : {}) });
    }
    return waits[0] as (typeof waits)[number] | undefined;
  }

  private short(task: ProjectTaskView) {
    const { chat, host, project } = this.scope;
    this.meet(task);
    this.waits(task);
    const permissions = host.waitsOf(task.taskId).filter(({ kind }) => kind === 'permission');
    const held = chat.heldOrders().find((order) => order.approval?.after && isOrderOf(order, task));
    return {
      id: task.taskId,
      title: task.title || task.request,
      state: STATES[task.note ?? task.group],
      asked: task.request,
      ...(task.result ? { result: task.result } : {}),
      ...(task.error ? { error: task.error } : {}),
      ...(task.lost ? { noAnswerTo: task.lost } : {}),
      ...(permissions.length ? { permissions: permissions.map(({ id, text }) => ({ id, for: text })) } : {}),
      ...(held?.approval?.after
        ? { approvedOnce: `merged: ${held.approval.after.join(', ')}; the host then passes it on` }
        : {}),
      ...(task.links.length ? { links: task.links.map(({ url, state }) => (state ? `${url} (${state})` : url)) } : {}),
      lastActive: new Date(task.lastActivityAt).toISOString(),
      ...(task.ownerId && task.ownerId !== project.ownerId ? { of: host.nameOf(task.ownerId) } : {}),
      ...(task.damaged ? { unreadable: 'its record cannot be read: only that it exists is known' } : {}),
    };
  }

  // ── Reading ──

  /**
   * A private task in another conversation is not on the list unless it is asked for: a turn that has met one may speak
   * to few, and most turns have nothing to do with it.
   */
  private listTasks(words: string, others: boolean): Answer {
    const { project } = this.scope;
    const wanted = words.toLowerCase().split(/\s+/).filter(Boolean);
    const all = this.tasks().filter((task) => {
      const text = [task.title, task.request, task.result, ...task.links.map((link) => link.url)]
        .join(' ')
        .toLowerCase();
      return wanted.every((word) => text.includes(word));
    });
    const found = others ? all : all.filter((task) => !isPrivate(task) || isAtHome(project, task));
    return reply({
      ok: true,
      tasks: found.slice(0, LISTED_MAX).map((task) => this.short(task)),
      ...(found.length > LISTED_MAX ? { more: found.length - LISTED_MAX } : {}),
      ...(found.length < all.length ? { leftOut: LEFT_OUT } : {}),
    });
  }

  private async readTask(number: string): Promise<Answer> {
    const task = this.task(number);
    if (!task) return refuse(NO_TASK);
    const { host, project } = this.scope;
    const { taskId } = task;
    const part = async (what: string, read: () => Promise<unknown>) => {
      try {
        return await read();
      } catch (error) {
        logger.warn('A project’s chat could not read a task', { projectId: project.id, taskId, what, error });
        return `could not be read. Tell the person so; do not guess.`;
      }
    };
    const wait = await this.request(task);
    this.waits(task);
    return reply({
      ok: true,
      ...this.short(task),
      ...(wait ? { waitsFor: wait } : {}),
      results: this.resultsOf(task),
      lastAnswer: await part('answer', async () => {
        const answer = await host.lastAnswer(taskId);
        return answer ? answer.text.slice(0, ANSWER_MAX) : 'none yet';
      }),
      lastSaidToIt: await part('said', async () =>
        (await host.lastSaid(taskId)).map((said) => ({ ...said, at: new Date(said.at).toISOString() })),
      ),
      link: host.linkOf(project, taskId),
    });
  }

  // ── What tasks made, and what they ask ──

  /** What the task asks now, whose it is to answer, and with what it could be. */
  request(task: ProjectTaskView): ReturnType<typeof requestText> {
    return requestText(this.scope, task);
  }

  /** Whether that stood on the person's page, with its buttons, when they wrote what is answered now. */
  stood({ taskId }: ProjectTaskView): boolean {
    const { said } = this.scope;
    return !!said && this.cardsShown(said.at).some(({ task }) => task.taskId === taskId);
  }

  private madeBy(task: ProjectTaskView): ChatResult[] {
    const { taskId } = task;
    const links = task.links.map(({ kind, url, label }): ChatResult => ({ taskId, kind, title: label || url, url }));
    return [...links, ...this.scope.host.madeBy(taskId)];
  }

  /** The names by which `show_results` takes them. */
  resultsOf(task: ProjectTaskView): object[] {
    return this.madeBy(task).map(({ kind, title, url, artifact }) => ({ id: artifact?.id ?? url, kind, title }));
  }

  private showResults(items: readonly { task: string; id: string; title?: string }[]): Answer {
    const { chat } = this.scope;
    const unknown: string[] = [];
    for (const { task: number, id, title } of items) {
      const task = this.task(number);
      if (!task) return refuse(NO_TASK);
      this.meet(task);
      const made = this.madeBy(task).find(({ artifact, url }) => (artifact?.id ?? url) === id);
      if (!made) {
        unknown.push(id);
        continue;
      }
      const result = title?.trim() ? { ...made, title: title.trim().slice(0, TITLE_MAX) } : made;
      if (!this.results.some((known) => sameResult(known, made))) this.results.push(result);
    }
    const before = chat.read().posts.flatMap((post) => post.results ?? []);
    const again = this.results
      .filter((each) => before.some((known) => sameResult(known, each)))
      .map(({ title }) => title);
    return reply({
      ok: true,
      shown: this.results.length,
      ...(unknown.length ? { notFound: unknown, note: '`read_task` names what the task has made.' } : {}),
      ...(again.length ? { shownEarlierToo: again } : {}),
    });
  }

  private async answerRequest(args: {
    task: string;
    request?: string;
    answer: string;
    because: string;
    their_words?: string;
  }): Promise<Answer> {
    const task = this.task(args.task);
    if (!task) return refuse(NO_TASK);
    this.meet(task);
    if (!args.request) return refuse(WHICH);
    const { ok, unsure, why, limited, eventId } = await answerRequest(
      this.scope,
      task,
      this.known(),
      {
        request: args.request,
        answer: args.answer,
        because: args.because,
        ...(args.their_words ? { theirWords: args.their_words } : {}),
      },
      async (asked, copied, operation) => {
        const speaker = this.scope.said ? this.scope.userId : asked;
        const id = `${task.taskId} answer ${JSON.stringify(operation)}`;
        const read = await this.personSaid(
          speaker,
          copied,
          [{ ...operation, id, task: called(task), ...this.datedFrom(task, operation) }],
          task,
        );
        return { found: read.found[0], stands: read.stands };
      },
    );
    this.limited ||= limited === true;
    if (ok && eventId) this.decided.add(eventId);
    return ok
      ? reply({ ok: true, ...(unsure ? { unconfirmed: true } : {}), note: unsure ? ANSWER_UNSURE : ANSWERED })
      : refuse(why ?? '');
  }

  // ── What a person can do with tasks ──

  private async readTaskPart(number: string, part: PartName, before?: string): Promise<Answer> {
    const { host, project, userId } = this.scope;
    const task = this.task(number);
    if (!task) return refuse(NO_TASK);
    this.meet(task);
    const read = await readPart(host, project, userId, part, task, before);
    return read.ok ? reply({ ok: true, ...read.body }) : refuse(read.message);
  }

  private outsideTasks(): ReturnType<ChatHost['outside']> {
    this.outside ??= this.scope.host.outside(this.scope.userId);
    return this.outside;
  }

  /** The tasks of the one who speaks that are in no project. */
  private async findOutside(words: string, others: boolean): Promise<Answer> {
    const { host, project, userId } = this.scope;
    const wanted = words.toLowerCase().split(/\s+/).filter(Boolean);
    const all = (await this.outsideTasks()).filter(({ title, request, result, links }) => {
      const text = [title, request, result, ...links.map(({ url }) => url)].join(' ').toLowerCase();
      return wanted.every((word) => text.includes(word));
    });
    const found = others ? all : all.filter(({ isPrivate: hidden }) => !hidden);
    const shown = found.slice(0, OUTSIDE_MAX);
    for (const { taskId, isPrivate: hidden } of shown) if (hidden) this.about.add(taskId);
    return reply({
      ok: true,
      tasks: shown.map(({ taskId, title, request, result, links, lastActivityAt, closed }) => ({
        id: taskId,
        title,
        asked: request,
        ...(result ? { result } : {}),
        ...(links.length ? { links: links.map(({ url, state }) => (state ? `${url} (${state})` : url)) } : {}),
        lastActive: new Date(lastActivityAt).toISOString(),
        ...(closed ? { closed: true } : {}),
      })),
      ...(found.length > shown.length
        ? { more: found.length - shown.length, note: 'Look again with other words.' }
        : {}),
      ...(found.length < all.length ? { leftOut: OUTSIDE_LEFT_OUT } : {}),
      of: host.nameOf(userId),
      project: project.name,
    });
  }

  /** What was offered and is done now on their word: its yes and no go. */
  private takeUp(done: Pick<ChatAct, 'act' | 'value' | 'ref'>, taskIds: ReadonlySet<string>): void {
    const { chat, turnId } = this.scope;
    for (const each of this.acts.filter((known) => known.state === 'open' && sameAct(known, done))) {
      const left = each.tasks.filter(({ taskId }) => !taskIds.has(taskId));
      const rest = left.length ? { ...each, tasks: left } : undefined;
      this.acts.splice(this.acts.indexOf(each), 1, ...(rest ? [rest] : []));
      chat.noteAct(turnId, each.id, rest);
    }
  }

  /** What stands offered of this under earlier posts, for these tasks. */
  private offered(act: Pick<ChatAct, 'act' | 'value' | 'ref'>, taskIds: readonly string[]): ChatAct[] {
    return this.scope.chat
      .read()
      .posts.flatMap((post) => post.acts ?? [])
      .filter((each) => sameAct(each, act) && each.tasks.some(({ taskId }) => taskIds.includes(taskId)));
  }

  /**
   * Whether a person told to do each of these: in the message that is answered now, or, in the words that are named,
   * before it or in the project's instructions. What they mean the second reading says.
   */
  private async personSaid(
    speaker: string,
    copied: string | undefined,
    operations: readonly Operation[],
    task?: ProjectTaskView,
  ): Promise<{ found: Ground[]; stands: Grounded['stands'] }> {
    const { chat, project } = this.scope;
    // What counts: their last words, and the project's instructions.
    const now = () =>
      JSON.stringify([
        chat.read().posts.reduce((id, post) => (wrote(post, speaker) ? post.id : id), ''),
        // Written anew with the same words they begin anew: what was said before does not go with them (`earlierGround`).
        ...[projectVault().get(project.id)].map((each) => [each?.instructions, each?.instructionsAt]),
      ]);
    for (;;) {
      const last = now();
      const found = await this.groundsIn(speaker, copied, operations, task);
      // They wrote while their words were read: it is all read once more, with that.
      if (now() === last) return { found, stands: () => now() === last && !chat.isAwaiting(speaker) };
    }
  }

  private async groundsIn(
    speaker: string,
    copied: string | undefined,
    operations: readonly Operation[],
    task: ProjectTaskView | undefined,
  ): Promise<Ground[]> {
    const { said, userId, chat, project } = this.scope;
    const none = (why: string) => operations.map(() => ({ why }));
    const own = said?.posts.map(({ text }) => ownWords(text)) ?? [];
    const now = !copied || own.some(({ text }) => sameWords(text).includes(sameWords(copied)));
    try {
      if (said && speaker === userId && now) {
        if (own.some(({ open }) => open) || !own.some(({ text }) => text)) return none(NOT_THEIR_WORDS);
        if (this.overtaken(said)) return none(OVERTAKEN);
        const { read, sentences } = await this.meaning(said, this.exchange(said), operations);
        return read.map((one, n): Ground => {
          if (!one.yes) return { why: one.why };
          if (one.onlyIf && operations[n].kind !== 'answer') return { why: `${ONLY_IF}: ${one.onlyIf}.` };
          // It may have lost the heading that it stood under.
          if (one.onlyIf && said.posts.some(({ text }) => saidPrivate(text))) return { why: SAYS_PRIVATE };
          if (one.onlyIf && task && this.toldPrivately(said, task)) return { why: SAYS_PRIVATE };
          const says = one.says.map((number) => sentences[number]);
          // A turn the bot died in is run again, however long it was down.
          if (says.some(({ at }) => chat.now() - at > APPROVAL_LASTS_MS)) return { why: LONG_AGO };
          return {
            ...{ postId: said.postIds[0], at: says[0].at, words: says.map(({ text }) => text).join(' ') },
            ...(one.onlyIf ? { onlyIf: one.onlyIf } : {}),
          };
        });
      }
      if (!copied) return none(NO_WORDS);
      return await earlierGround(
        {
          project,
          chat,
          speaker,
          copied,
          // Who names a sentence has read it: one about a private task only `read_post` shows.
          // And it is quoted in the task: everybody who reads that may have to know of the other one.
          mayUse: ({ about = [] }) =>
            about.every((name) => this.about.has(name) || name === task?.taskId) &&
            !(task && this.scope.desk.readByOthers(project, about, task)),
          before: (postId) => this.exchange({ postIds: [postId] }),
          mayUseBefore: (postId) => !task || !this.toldPrivately({ postIds: [postId] }, task),
          open: (text) => this.open(text),
          readings: () => this.newReadings(this.readings.usages),
        },
        operations,
      );
    } catch (error) {
      logger.warn('What a person told to do could not be read', { projectId: project.id, error });
      return none(NOT_READ);
    }
  }

  /** One after the other: of two calls at once for the same thing neither would see what the other does. */
  private act(args: ActCall): Promise<Answer> {
    // What was given before it may have gone where not everyone reads (`inLine`). It only waits for that, and holds up
    // nothing there: it takes its own turn among the approvals, and those take theirs first.
    const before = this.giving;
    const run = () => before.then(() => this.doAct(args));
    const answer = this.acting.then(run, run);
    this.acting = answer.catch(() => {});
    return answer;
  }

  private async doAct(args: ActCall): Promise<Answer> {
    const { host, project, userId, said, chat, turnId, desk, signal } = this.scope;
    const act = actOf(args.act);
    const outside =
      args.act === 'take_in'
        ? new Map((await this.outsideTasks()).map((each) => [each.taskId, each] as const))
        : undefined;
    const found: { taskId: string; title: string; task?: ProjectTaskView; aim?: Aim }[] = [];
    for (const number of new Set(args.tasks)) {
      const other = outside?.get(number);
      const task = outside ? undefined : this.task(number);
      if (other) {
        if (other.isPrivate) this.about.add(number);
        found.push({ taskId: number, title: other.title });
      } else if (task) {
        this.meet(task);
        // Two numbers may name one task: its thread's earlier card, too.
        if (!found.some(({ taskId }) => taskId === task.taskId))
          found.push({ taskId: task.taskId, title: task.title || task.request, task });
      } else return refuse(outside ? NO_OUTSIDE : NO_TASK);
    }
    const base = {
      act: args.act,
      ...(args.value?.trim() ? { value: args.value.trim() } : {}),
      ...(args.id ? { ref: args.id } : {}),
      because: args.because.replace(/\s+/g, ' ').trim().slice(0, BECAUSE_MAX),
    };
    let own = false;
    if (act.tells && args.value) {
      const part = said && this.theirPart(said, { words: args.value, allOfIt: true });
      // What they quote, or show as an example, is no order of theirs.
      const wrote = said?.posts.map(({ text }) => sameWords(ownWords(text).text)) ?? [];
      own = !!part && 'text' in part && wrote.some((text) => text.includes(sameWords(args.value ?? '')));
      // What it says is read in the task, and the turn has read what not everyone there may know. A title may be a few
      // words of theirs; what the task is to do is whole sentences, as a piece of one can say the opposite.
      const quoted = act.tells === 'name' ? said?.words.includes(args.value.trim()) && !saidPrivate(said.words) : own;
      const open = found.some(({ task }) => task && desk.readByOthers(project, this.known(), task));
      if (open && !quoted) return refuse(ONLY_QUOTED);
    }
    const given = actArgsOf({ ...base, ...(own ? { own: true } : {}) }, host.langOf(userId));
    const of = (each: ChatAct, taskId: string) =>
      sameAct(each, base) && each.tasks.some((task) => task.taskId === taskId);

    // What they can press for the same: one that is pressed while their words are read is theirs, and not done twice.
    const stood = new Set(
      this.offered(
        base,
        found.map(({ taskId }) => taskId),
      ).flatMap(({ id, state }) => (state === 'open' ? [id] : [])),
    );
    const failed: { task: string; why: string }[] = [];
    const left: typeof found = [];
    for (const each of found) {
      const known = [...this.acts, ...this.doneBefore].find((one) => one.state !== 'open' && of(one, each.taskId));
      if (known?.state === 'doing') failed.push({ task: each.title, why: BEGUN });
      if (known) continue;
      // Also of one that needs no word but is about one thing among others: they may have been offered another one.
      const aims = !isListAct(args.act) && !!taskActOf(args.act).aim;
      const plan =
        each.task && (act.needsWord || aims || !said) ? await this.plan(args.act, each.task, given) : undefined;
      // Nobody is asked about what cannot be done.
      if (plan && !plan.ok) failed.push({ task: each.title, why: plan.message });
      else left.push(plan?.aim ? { ...each, aim: plan.aim } : each);
    }
    const grounds = new Map<string, Ground>();
    let stands = () => true;
    if ((act.needsWord || !said) && left.length) {
      const operation = (items: typeof found): Operation => ({
        id: JSON.stringify([args.act, given, items.map(({ taskId, aim }) => [taskId, aim?.pin])]),
        kind: 'other',
        task: items.map(({ task, title }) => (task ? called(task) : `“${title}”`)).join(', '),
        what: `${actReads(args.act, given, items[0].aim?.shown)}${isListAct(args.act) ? PICKED : ''}`,
        ...(items[0].aim?.at ? { at: items[0].aim.at } : {}),
      });
      // Which tasks belong to what they named is the project's to find: all of them are one thing.
      const sets = isListAct(args.act) ? [left] : left.map((each) => [each]);
      const [only] = left.length === 1 ? left : [];
      const read = await this.oneByOne(() =>
        this.personSaid(userId, args.their_words?.trim() || undefined, sets.map(operation), only?.task),
      );
      stands = read.stands;
      sets.forEach((items, n) => {
        for (const { taskId } of items) grounds.set(taskId, read.found[n]);
      });
      if (signal.aborted) return refuse(STOPPED_ACT);
    }
    const groups = new Map<string, { said?: ChatAct['said']; items: typeof found }>();
    const unasked: typeof found = [];
    // Offered as something else than it is now: that yes is none to this.
    const anew: typeof found = [];
    let why = '';
    for (const each of left) {
      const ground = grounds.get(each.taskId);
      if (ground && !isGround(ground)) {
        why = ground.why;
        unasked.push(each);
        continue;
      }
      const offers = this.offered(base, [each.taskId]);
      if (offers.some(({ id, state }) => state === 'doing' || (state === 'done' && stood.has(id)))) {
        failed.push({ task: each.title, why: PRESSED });
        continue;
      }
      const old = offers.filter(({ state, tasks }) => {
        const pin = tasks.find(({ taskId }) => taskId === each.taskId)?.pin;
        return state === 'open' && pin !== undefined && pin !== each.aim?.pin;
      });
      if (old.length) {
        for (const { id } of old) chat.moveAct(id, 'open', 'declined', { by: userId, error: ASKED_ANEW });
        anew.push(each);
        continue;
      }
      const key = ground ? `${ground.postId} ${ground.words}` : '';
      const group = groups.get(key) ?? { ...(ground ? { said: ground } : {}), items: [] };
      group.items.push(each);
      groups.set(key, group);
    }
    if (unasked.length && args.their_words) return refuse(`${why} Nothing was done. ${LEAVE_OUT}`);

    const named = (items: typeof found) =>
      items.map(({ taskId, title, aim }) => ({
        taskId,
        title,
        ...(aim?.shown ? { shown: aim.shown.replace(/\s+/g, ' ').trim().slice(0, BECAUSE_MAX) } : {}),
        ...(aim ? { pin: aim.pin } : {}),
      }));
    const done: string[] = [];
    const went = new Set<string>();
    let last: Record<string, unknown> = {};
    for (const { said: ground, items } of groups.values()) {
      const note: ChatAct = {
        ...base,
        id: newChatId('x'),
        tasks: named(items),
        ...(ground
          ? {
              said: {
                ...{ postId: ground.postId, at: ground.at },
                words: ground.words.replace(/\s+/g, ' ').trim().slice(0, BECAUSE_MAX),
              },
            }
          : {}),
        at: chat.now(),
        state: 'doing',
      };
      this.underWay = note;
      chat.noteAct(turnId, note.id, note);
      // Nobody can press for the same meanwhile.
      const taken = this.offered(
        base,
        items.map(({ taskId }) => taskId),
      ).filter(({ id }) => chat.moveAct(id, 'open', 'doing', { by: userId }));
      const did: typeof found = [];
      let unsure = false;
      for (const item of items) {
        if (signal.aborted) break;
        const result = await this.doOne(args.act, item, given, () => !signal.aborted && stands());
        if (result.ok) {
          did.push(item);
          went.add(item.taskId);
          last = result.body;
          unsure ||= result.body.unsure === true;
          if (args.act === 'fork') this.showFork(result.body);
        } else failed.push({ task: item.title, why: result.message });
      }
      done.push(...did.map(({ title }) => title));
      for (const { id, tasks } of taken) {
        // What is left of it can still be pressed, and nothing that is done by now.
        const rest = tasks.filter(({ taskId }) => !went.has(taskId));
        chat.moveAct(id, 'doing', rest.length ? 'open' : 'done', rest.length ? { tasks: rest } : { by: userId });
      }
      const kept = did.length
        ? { ...note, tasks: named(did), state: 'done' as const, ...(unsure ? { error: NOT_SEEN } : {}) }
        : undefined;
      this.underWay = undefined;
      chat.noteAct(turnId, note.id, kept);
      if (kept) this.acts.push(kept);
    }
    if (went.size) this.takeUp(base, went);
    const open = [...unasked, ...anew];
    const fresh = open.filter(({ taskId }) => !this.acts.some((known) => known.state === 'open' && of(known, taskId)));
    if (fresh.length) this.offer({ ...base, ...(own ? { own: true } : {}), tasks: named(fresh) });
    return {
      ...reply({
        ok: !failed.length,
        ...(done.length ? { done, ...(threadOf(last) ? { newTask: threadOf(last) } : {}) } : {}),
        ...(last.unsure === true ? { unconfirmed: NOT_SEEN } : {}),
        ...(open.length
          ? { offered: open.map(({ title }) => title), note: unasked.length ? OFFERED : OFFERED_ANEW }
          : {}),
        ...(failed.length ? { failed } : {}),
        ...(!done.length && !open.length && !failed.length ? { note: 'That was done in this turn already.' } : {}),
      }),
      ...(failed.length && !done.length && !open.length ? { isError: true as const } : {}),
    };
  }

  /** The new task is under the post, as one that was started is. */
  private showFork({ taskId, threadKey }: Record<string, unknown>): void {
    if (typeof threadKey !== 'string') return;
    this.refs.push({ how: 'new', threadKey, ...(typeof taskId === 'string' ? { taskId } : {}) });
    if (typeof taskId === 'string') this.met.add(taskId);
  }

  private async plan(act: ActName, task: ProjectTaskView, args: ActArgs) {
    const { host, project, userId } = this.scope;
    if (isListAct(act)) return undefined;
    try {
      return await planAct(host, project, userId, act, task, args);
    } catch (error) {
      logger.warn('An act of a project’s chat could not be prepared', { projectId: project.id, act, error });
      return { ok: false as const, message: 'It could not be looked up. Try it again.' };
    }
  }

  private async doOne(
    act: ActName,
    { taskId, task, aim }: { taskId: string; task?: ProjectTaskView; aim?: Aim },
    args: ActArgs,
    stands: () => boolean,
  ) {
    const { host, project, userId } = this.scope;
    try {
      return await doAct(host, project, userId, act, task ?? { taskId }, args, {
        ...(aim ? { pin: aim.pin } : {}),
        stands,
      });
    } catch (error) {
      logger.error('An act of a project’s chat failed', { projectId: project.id, act, taskId, error });
      return { ok: false as const, message: 'It is not known whether it worked. Say so.' };
    }
  }

  private offer(act: Pick<ChatAct, 'act' | 'tasks' | 'value' | 'ref' | 'own' | 'because'>): void {
    const { chat, turnId } = this.scope;
    const offer: ChatAct = { ...act, id: newChatId('x'), at: chat.now(), state: 'open' };
    chat.noteAct(turnId, offer.id, offer);
    this.acts.push(offer);
  }

  private showPost(post: ChatPost) {
    for (const taskId of post.about ?? []) this.about.add(taskId);
    return {
      id: post.id,
      at: new Date(post.at).toISOString(),
      from: post.by === 'project' ? 'you' : this.scope.host.nameOf(post.userId),
      text: post.text,
      ...(post.tasks?.length ? { tasks: post.tasks.flatMap((ref) => ref.taskId ?? []) } : {}),
    };
  }

  private visiblePosts(posts: readonly ChatPost[]): ChatPost[] {
    const { host, project, userId } = this.scope;
    const tasks = byNumber(host.board(project));
    return posts.filter((post) => isSaid(post) && seesPost({ userId }, project, post, tasks));
  }

  private findPosts(words: string): Answer {
    const { chat } = this.scope;
    const wanted = words.toLowerCase().split(/\s+/).filter(Boolean);
    if (!wanted.length) return refuse('Say which words to look for.');
    const all = [...[...chat.read().posts].reverse(), ...chat.older()];
    const found = this.visiblePosts(
      all.filter((post) => wanted.every((word) => post.text.toLowerCase().includes(word))),
    );
    return reply({ ok: true, posts: found.slice(0, 10).map((post) => this.showPost(post)) });
  }

  private readPost(id: string): Answer {
    const post = this.scope.chat.post(id);
    const [seen] = post ? this.visiblePosts([post]) : [];
    return seen ? reply({ ok: true, post: this.showPost(seen) }) : refuse('There is no such post here.');
  }

  /** Kept before the model has the answer. An order that went is not called a failure because of it. */
  keepReads(tool = ''): void {
    const read = [...this.about, ...this.unnamed, ...this.unmade];
    if (read.length <= this.kept) return;
    try {
      this.scope.reads?.(read);
      this.kept = read.length;
    } catch (error) {
      if (!GIVES.has(tool)) throw error;
      logger.error('What a turn has read was not kept', { projectId: this.scope.project.id, tool, error });
    }
  }

  private nameless(context: string): string {
    return withoutTaskIds(context, byNumber(this.scope.host.board(this.scope.project)).keys());
  }

  // ── Orders ──

  /** Why the turn may not give this now, or whose words it gives. */
  private root(afterTask: string | undefined): Root | string {
    const { said, chat, userId, letInBy, reported } = this.scope;
    if (said) {
      return {
        rootPostId: said.postIds[0],
        words: said.words,
        userId,
        files: said.files,
        ...(said.postIds.length > 1 ? { posts: said.postIds } : {}),
        ...(letInBy ? { letInBy } : {}),
      };
    }
    if (!afterTask || !reported.includes(afterTask))
      return 'Say in `after_task` which of the reported tasks this follows from.';
    const task = this.task(afterTask);
    const order = task && chat.workOrderOf(task);
    if (!order) return 'No one asked for that task here, so nothing follows from it. Use `suggest_tasks`.';
    if (order.state === 'begun')
      return 'It is not known yet whether the last instruction arrived there, and so whose work this is. Use `suggest_tasks`.';
    if (chat.ownOrders() >= OWN_ORDERS_MAX) {
      this.limited = true;
      return `You have given ${OWN_ORDERS_MAX} instructions by yourself since a person last wrote. Stop, and tell the people what is open.`;
    }
    const { rootPostId, words, files, lang, posts } = order;
    return {
      rootPostId,
      words,
      userId: order.userId,
      files,
      own: true,
      ...(lang ? { lang } : {}),
      ...(posts ? { posts } : {}),
    };
  }

  /** What was given for the same words by a run of this turn that did not come to its end. */
  private givenBefore(task: ProjectTaskView | undefined): string | undefined {
    const { chat, runId, turnId, said } = this.scope;
    const before = chat
      .ordersFor(turnId, runId, said?.postIds ?? [])
      .filter((order) => !order.takenBack && (task ? isOrderOf(order, task) : order.how === 'new'));
    if (!before.length) return undefined;
    return `Given already for this message: ${before.map((order) => `“${order.title}”`).join(', ')}. Only if this is other work, call again with \`other_work: true\`.`;
  }

  /**
   * One after the other: where one goes decides what the next one may say. All that is asked before one is given is asked
   * when its turn comes, also whether the reply still goes on. An approval takes its turn among the approvals first.
   */
  private inLine(give: () => Promise<Answer>): Promise<Answer> {
    const given = this.giving.then(() =>
      this.scope.over?.() ? refuse('This reply was stopped. Nothing was sent.') : give(),
    );
    this.giving = given.catch(() => undefined);
    return given;
  }

  private async give(input: {
    task?: ProjectTaskView;
    title: string;
    context?: string;
    afterTask?: string;
    otherWork?: boolean;
    answers?: string;
    /** The person's own words that are for this task, for one that others read too. */
    words?: string;
    /** … which is the whole message, and nothing in it is for a private task. */
    allOfIt?: boolean;
    /** When the question it answers was asked. */
    askedAt?: number;
    approval?: ChatApproval;
    /** The sentences that approve it. */
    own?: OwnSentences;
    replacing?: Retraction;
    stands?: () => boolean;
  }): Promise<Answer> {
    const { project, chat, desk, host, runId, said } = this.scope;
    const { task, answers, approval, own: approving } = input;
    const root = this.root(input.afterTask);
    if (typeof root === 'string') return refuse(root);
    let unsure = false;
    if (said && !(task && isPrivate(task))) {
      // Where these words have been, also by a press or by the project itself; of one it may not be known yet.
      // That something does not stand any more may have been told in a task they do not know: it is not for them to hear.
      const been = chat
        .ordersWith(runId, said.postIds)
        .filter((order) => !order.takenBack || this.tasks().some((each) => isOrderOf(order, each)));
      for (const name of been.flatMap((order) => this.readBy(order))) this.about.add(name);
      for (const each of host.board(project).tasks)
        if (isPrivate(each) && been.some((order) => isOrderOf(order, each))) this.about.add(each.taskId);
      unsure = been.some(({ state, how, taskId, hidden }) => state === 'begun' && how === 'new' && !taskId && !hidden);
    }
    // The turn has read what not everyone there may know: nothing the model writes goes, only what the person wrote here.
    const read = this.known();
    const alone = !!task && !!said && desk.readByOthers(project, read, task);
    let part: OrderInput['part'];
    if (alone && approval) {
      if (approving?.saysPrivate) return refuse(SAYS_PRIVATE);
      if (approving && this.isTheirsAlone(approval, input.context)) {
        root.words = approving.text;
        part = 'some';
      }
    } else if (alone) {
      const own = this.theirPart(said, input);
      if ('why' in own) return refuse(own.why);
      root.words = own.text;
      root.rootPostId = own.postId;
      part = own.whole ? 'all' : 'some';
      delete root.files;
      delete root.posts;
    }
    const vault = projectVault();
    if (!vault.mayInstruct(project, root.userId, task?.taskId) && !root.letInBy) {
      return refuse(
        `${host.nameOf(root.userId)}, whose words this comes from, may not instruct ${task ? 'this task' : 'the project'} now. Use \`suggest_tasks\`.`,
      );
    }
    const before = input.otherWork || answers || approval ? undefined : this.givenBefore(task);
    if (before) return refuse(before);
    if (unsure) return refuse(ON_ITS_WAY);
    const given = await desk.give(project, {
      ...root,
      runId,
      about: part ? [] : read,
      ...(part ? { part, read } : {}),
      title: input.title.trim().slice(0, TITLE_MAX),
      ...(input.context && !part ? { context: this.nameless(input.context) } : {}),
      ...(task ? { task } : {}),
      ...(answers ? { answers } : {}),
      ...(approval ? { approval } : {}),
      ...(input.replacing ? { replacing: input.replacing } : {}),
      ...(input.stands ? { stands: input.stands } : {}),
    });
    if (given.about) {
      const known = byNumber(host.board(project)).has(given.about);
      const made = given.state === 'refused' ? this.unmade : this.unnamed;
      (known ? this.about : made).add(given.about);
    }
    if (given.state === 'refused') {
      this.limited ||= given.limited === true;
      return refuse(given.message);
    }
    const { order } = given;
    this.show(order);
    if (order.taskId) this.met.add(order.taskId);
    return reply({
      ok: true,
      task: { ...(order.taskId ? { id: order.taskId } : {}), title: order.title, new: order.how === 'new' },
      ...(part
        ? { note: 'Only these words of the person went there: no context of yours, and none of their files.' }
        : {}),
      ...(given.again ? { note: 'It had this already; it was not sent again.' } : {}),
      ...(given.note ? { note: given.note } : {}),
      ...(given.state === 'unknown'
        ? { unconfirmed: true, note: 'Sent, and not confirmed yet. Do not send it again.' }
        : {}),
      ...(given.state === 'held'
        ? order.approval?.after
          ? { held: order.approval.after, note: 'The host passes it on by itself once these are merged. Say so.' }
          : {
              note: 'They have written something new. The host passes this on once that is answered, if it still stands.',
            }
        : {}),
    });
  }

  /**
   * An approval that holds the person's words, addresses that were looked up, and nothing a model wrote or had from
   * another task: what the turn has read elsewhere is not in it.
   */
  private isTheirsAlone(
    {
      after,
      other,
      onlyIf,
      deploy = [],
    }: Pick<ChatApproval, 'other' | 'onlyIf' | 'deploy'> & { after?: readonly string[] },
    context: string | undefined,
  ): boolean {
    const { posts = [], files = [] } = this.scope.said ?? {};
    if (context || after?.length || other || onlyIf || files.length || posts.length !== 1) return false;
    return deploy.every((place) => saysWord(ownWords(posts[0].text).text, place));
  }

  /** The words of the person that may go where others read them, or what is missing. */
  private theirPart(
    { postIds }: NonNullable<TurnScope['said']>,
    { words, allOfIt, askedAt = 0 }: { words?: string; allOfIt?: boolean; askedAt?: number },
  ): { text: string; postId: string; whole: boolean } | { why: string } {
    if (!words?.trim()) return { why: ONLY_THEIR_WORDS };
    const { chat } = this.scope;
    // Several messages may be answered together: each is looked at by itself.
    const posts = postIds.flatMap((id) => chat.post(id) ?? []);
    const parts = posts.map((post) => ({ post, part: partOf(post.text, words) }));
    const theirs = parts.filter((each) => typeof each.part === 'object');
    const { post, part } = theirs.find((each) => each.post.at >= askedAt) ?? {};
    if (theirs.length && !post) return { why: ASKED_AFTER };
    if (!post || typeof part !== 'object') {
      return parts.some((each) => each.part === 'cut')
        ? { why: 'Copy whole sentences or lines of their message, not a piece of one.' }
        : { why: 'These are not the person’s words. Copy them exactly from one message of theirs.' };
    }
    const own = { text: part.text, postId: post.id, whole: part.whole };
    if (part.below) return { why: BELOW_HEADING };
    if (saidPrivate(part.text)) return { why: SAYS_PRIVATE };
    if (!part.whole) return own;
    // A private task was given of the same message, in this turn or an earlier one: a part of it is for that one.
    const tasks = this.scope.host.board(this.scope.project).tasks;
    const told = chat.read().orders.some((order) => {
      // Also one that was refused: its words may stand in the thread all the same.
      if (!(order.posts ?? [order.rootPostId]).includes(post.id)) return false;
      const task = tasks.find((each) => isOrderOf(order, each));
      return order.hidden === true || (!!task && isPrivate(task));
    });
    if (told) return { why: 'This message is for a private task too. Send only the part that is for this one.' };
    return allOfIt || !severalSentences(post.text) ? own : { why: ALL_OF_IT };
  }

  private async instruct(args: {
    task: string;
    words?: string;
    all_of_it?: boolean;
    context: string;
    after_task?: string;
    other_work?: boolean;
  }): Promise<Answer> {
    const task = this.task(args.task);
    if (!task) return refuse(NO_TASK);
    this.meet(task);
    if (task.taskId.startsWith('line:')) return refuse(NOT_STARTED);
    const wait = this.waits(task);
    if (wait?.kind === 'question') return refuse(ASKS);
    if (wait?.card) {
      return refuse(
        `It waits for a yes to ${wait.text}. Use \`pass_approval\` if this message gives it, \`answer_request\` if they said it before.`,
      );
    }
    const given = await this.give({
      task,
      title: task.title || task.request,
      context: args.context,
      afterTask: args.after_task,
      otherWork: args.other_work,
      ...(args.words ? { words: args.words } : {}),
      ...(args.all_of_it ? { allOfIt: true } : {}),
    });
    if (!wait || given.isError) return given;
    const { note, unconfirmed, ...said } = JSON.parse(given.text);
    const waits = `It still waits to be permitted “${wait.text}”. Ask the person for that.`;
    const has = unconfirmed ? note : 'It has the words and reads them once it goes on.';
    return reply({ ...said, ...(unconfirmed ? { unconfirmed } : {}), note: `${has} ${waits}` });
  }

  // ── Approvals ──

  private oneByOne<T>(run: () => Promise<T>): Promise<T> {
    const answer = this.passing.then(run, run).catch((error) => {
      this.unwritten = true;
      throw error;
    });
    this.passing = answer;
    return answer;
  }

  /** Whether the one who speaks may approve in a task by themself: being let in for one message is no such right. */
  private mayApprove(taskId: string): boolean {
    const { project, userId, letInBy } = this.scope;
    return mayNow(project.id, userId, letInBy ? undefined : taskId);
  }

  /** The posts of the last day that this person has seen before the message of this turn, the oldest first. */
  private seenBefore({ postIds }: Pick<Spoken, 'postIds'>): ChatPost[] {
    const { chat } = this.scope;
    const { posts } = chat.read();
    const now = posts.findIndex((post) => post.id === postIds[0]);
    return this.visiblePosts(posts.slice(0, Math.max(now, 0))).filter(({ at }) => chat.now() - at <= POST_ASKS_MS);
  }

  /** What of it is read with the message. */
  private lookedBack(said: Pick<Spoken, 'postIds'>): ChatPost[] {
    const { userId } = this.scope;
    const seen = this.seenBefore(said);
    const own = seen.flatMap((post, at) => (post.by === 'person' && post.userId === userId ? [at] : []));
    return seen.slice(own[Math.max(own.length - LOOKED_BACK_OWN, 0)] ?? 0).slice(-LOOKED_BACK_POSTS);
  }

  /** Whether something of that is not for everyone who reads this task: a condition may come from there. */
  private toldPrivately(said: Pick<Spoken, 'postIds'>, task: ProjectTaskView): boolean {
    const { desk, project } = this.scope;
    return this.lookedBack(said).some(
      ({ about = [], by, text }) =>
        (by === 'person' && saidPrivate(text)) || (about.length > 0 && desk.readByOthers(project, about, task)),
    );
  }

  /** What was said here before the message of this turn, as far as it can tell what the message means. */
  private exchange(said: Pick<Spoken, 'postIds' | 'at'> | { postIds: string[]; at?: undefined }): Exchange['earlier'] {
    const { userId } = this.scope;
    const titles = byNumber({ tasks: this.tasks() });
    const posts = this.lookedBack(said).map((post) => {
      const by = post.by === 'project' ? 'assistant' : post.userId === userId ? 'person' : 'someone else';
      // What the second reading says comes back to this turn, and it is not to hear of a private task that way.
      if (post.about?.some((name) => !this.about.has(name))) return { by, text: '(about a private task)' } as const;
      // What the post told of, by its name.
      const asked = permissionsAsked(post).flatMap(({ taskId, name }) => {
        const task = titles.get(taskId);
        return task ? [`[${called(task)} waits to be permitted: ${name}]`] : [];
      });
      const offered = (post.acts ?? []).flatMap((each) =>
        each.state === 'open' ? [`[asks whether to do this: ${offerText(each)}]`] : [],
      );
      // One that has started waits for no word any more.
      const ideas = (post.suggestions ?? []).map(({ title, state }) =>
        state === 'open'
          ? `[suggests “${title}”, shown with a button to start it]`
          : `[suggested “${title}”, which has started already]`,
      );
      const text = post.by === 'project' ? post.text : ownWords(post.text).text;
      return { by, text: [text.trim().slice(0, READ_BACK_MAX), ...ideas, ...asked, ...offered].join('\n') } as const;
    });
    const cards = said.at === undefined ? [] : this.cardsShown(said.at);
    const shown = cards.map(({ task, wait }) =>
      wait.kind === 'question'
        ? `[${called(task)} asks a question, shown with its answers to press]`
        : `[${called(task)} waits to be permitted, shown with a yes and a no: ${waitName(wait)}]`,
    );
    return [...posts, ...(shown.length ? [{ by: 'assistant' as const, text: shown.join('\n') }] : [])];
  }

  /** The requests of tasks that stood under the conversation, with their buttons, when the person wrote. */
  private cardsShown(at: number): { task: ProjectTaskView; wait: TaskWait; from: number }[] {
    const { chat, host } = this.scope;
    const tasks = byNumber({ tasks: this.tasks() });
    return chat.read().events.flatMap((event) => {
      const task = isWait(event) ? tasks.get(event.taskId) : undefined;
      const wait = task && host.waitsFor(task.taskId);
      if (!wait || event.id !== waitId(event.taskId, wait)) return [];
      if (isPrivate(task) && !this.about.has(task.taskId)) return [];
      // From when the project had left it to them, or had not come to it for so long.
      const from = Math.min((wait.at ?? event.at) + REMIND_AFTER_MS, event.toldAt ?? Number.POSITIVE_INFINITY);
      return from < at ? [{ task, wait, from }] : [];
    });
  }

  /**
   * From when they can have meant a request by a bare “go on”: since it is shown, when that was before their last words.
   * Whoever reads them hears which were written before (`cameAfter`).
   */
  private knownFrom({ taskId }: ProjectTaskView, id: string, at?: number): number | undefined {
    const { said } = this.scope;
    const shown = said && this.cardsShown(said.at).find(({ task, wait }) => task.taskId === taskId && wait.id === id);
    return shown ? Math.max(shown.from, at ?? shown.from) : at;
  }

  private datedFrom(task: ProjectTaskView, { at }: { at?: number }): { at?: number } {
    const id = this.scope.host.waitsFor(task.taskId)?.id;
    const from = id === undefined ? at : this.knownFrom(task, id, at);
    return from === undefined ? {} : { at: from };
  }

  /** What else the message could be about, and how that stands: of the tasks everyone reads, or this turn has met. */
  private open(said: string): string[] {
    const { host } = this.scope;
    return this.tasks()
      .filter((task) => !isPrivate(task) || this.met.has(task.taskId))
      .flatMap((task) => {
        const pulls = [...pullRequestStates([task])].flatMap(([key, state]) => {
          const [, number] = key.split('#');
          const over = state === 'merged' || state === 'closed';
          return over && !saysWord(said, number)
            ? []
            : [`${key} (${state === 'merged' ? 'merged already' : state || 'open'})`];
        });
        // A question is in a task's own words, and those are not for the second reading.
        const wait = host.waitsFor(task.taskId);
        const waits = wait
          ? [wait.kind === 'question' ? 'asks a question' : `waits to be permitted: ${waitName(wait)}`]
          : [];
        const all = [...pulls, ...waits];
        return all.length ? [`${called(task)}: ${all.join(', ')}`] : [];
      })
      .slice(0, OPEN_MAX);
  }

  /**
   * The person's own words, sentence by sentence, with when each was written. What they have written since this turn began
   * is read with them (`next`): it may take back what this turn is about to pass on.
   */
  private sentences({ posts }: Spoken, since: readonly ChatPost[]): { text: string; at: number; next?: true }[] {
    const next = since.map(({ text, at }) => ({ text, at, next: true as const }));
    return [...posts, ...next].flatMap(({ text, ...each }) => {
      const own = ownWords(text);
      // Where nobody can tell what of a newer one is pasted all of it is read: it may be a no, and it allows nothing.
      return sentencesOf('next' in each && own.open ? text : own.text).map((sentence) => ({ ...each, text: sentence }));
    });
  }

  private since(): ChatPost[] {
    const { chat, userId: me } = this.scope;
    return chat.read().posts.filter(({ state, userId }) => state === 'queued' && userId === me);
  }

  /**
   * Whether the person told to do each of these, as another turn reads their words that knows nothing of what tasks
   * wrote (`reader.ts`). Throws when that cannot be had: then nothing is approved.
   */
  private async meaning(said: Spoken, earlier: Exchange['earlier'], operations: readonly Operation[]) {
    let sentences: ReturnType<TurnTools['sentences']>;
    let decisions: Decision[] = [];
    let since: ChatPost[];
    do {
      since = this.since();
      sentences = this.sentences(said, since);
      const message = sentences.map(({ text }) => text);
      const open = this.open([...message, ...earlier.map(({ text }) => text)].join('\n'));
      if (operations.length)
        decisions = await this.readings.of({ message, earlier, open }, dated(operations, sentences));
    } while (this.since().length !== since.length);
    // What their next message has a part in is for the turn that answers it: it would pass the same on once more.
    const isNext = (one: Decision) => one.yes && one.says.some((n) => sentences[n].next);
    // Nobody has looked yet whom their next message concerns: what the reader says of it is not repeated. A condition may
    // be of either, or of both, so it waits for that answer; to take something back needs none, and that is done at once.
    const read = decisions.map((one, n): Decision => {
      // Nor is it quoted: what is turned down names no sentence.
      if (isNext(one)) return { yes: false, why: SAID_NEXT, says: [] };
      if (!since.length) return one;
      if (!one.yes) return { yes: false, why: NOT_BY_THEIR_NEXT, says: [] };
      if (!one.onlyIf) return one;
      const { onlyIf: _unsaid, ...rest } = one;
      return operations[n].kind === 'withdraw' ? rest : { yes: false, why: SAID_NEXT, says: [] };
    });
    const ids = [...said.postIds, ...since.map(({ id }) => id)];
    const asOf = this.scope.chat.read().posts.reduce((last, { id }) => (ids.includes(id) ? id : last), ids[0]);
    return { read, sentences, asOf };
  }

  /** The pull requests as they may be passed on, or what is wrong with one. */
  private merges(task: ProjectTaskView, words: string, urls: readonly string[]): string[] | string {
    const has = (each: ProjectTaskView, key: string) => each.links.some(({ url }) => prKey(url) === key);
    const states = pullRequestStates([task]);
    const merge = new Map<string, string>();
    for (const given of urls) {
      const url = prUrl(given);
      const key = url && prKey(url);
      if (!url || !key) return `“${given}” is no address of a pull request.`;
      const link = task.links.find((each) => prKey(each.url) === key);
      const others = this.tasks().filter((each) => has(each, key));
      if (!link && others.length) {
        for (const other of others) this.meet(other);
        return `${url} belongs to ${others.map((other) => `“${other.title}”`).join(', ')}: approve it there.`;
      }
      const state = states.get(key);
      if (state === 'closed') return `${url} is closed. Tell the person.`;
      if (state === 'merged') continue;
      // One that is on no card is what they wrote themself, or of a repository this task works in.
      const [repo, number] = key.split('#');
      const near = [...states.keys()].some((each) => each.startsWith(`${repo}#`));
      if (!link && !words.includes(url) && !(near && saysWord(words, number))) {
        return `${url} is on no task here, and the person did not name it.`;
      }
      merge.set(key, (link && prUrl(link.url)) ?? url);
    }
    return urls.length && !merge.size ? 'These are merged already.' : [...merge.values()];
  }

  /** The pull requests that come before: still to be merged, merged, or closed without that; or why it cannot wait. */
  private before(
    task: ProjectTaskView,
    urls: readonly string[],
  ): Record<'open' | 'merged' | 'closed', string[]> | string {
    const before = { open: new Map<string, string>(), merged: new Map<string, string>(), closed: new Map() };
    for (const given of urls) {
      const url = prUrl(given);
      const key = url && prKey(url);
      const its = (each: ProjectTaskView) => each.links.find((link) => prKey(link.url) === key);
      const tasks = this.tasks().filter((each) => each.taskId !== task.taskId && its(each));
      if (!key || !tasks.length) {
        return `The host cannot see ${given} merged: no other task here has it. Leave it out of \`after\`, and say the order in \`context\`.`;
      }
      for (const each of tasks) this.meet(each);
      const state = pullRequestStates(tasks).get(key);
      const kind = state === 'merged' || state === 'closed' ? state : 'open';
      before[kind].set(key, prUrl(its(tasks[0])?.url ?? '') ?? url);
    }
    const inOrder = (some: Map<string, string>) => [...some.keys()].sort().map((key) => some.get(key) as string);
    return { open: inOrder(before.open), merged: inOrder(before.merged), closed: inOrder(before.closed) };
  }

  /**
   * The permissions somebody wants to give on these words: what each is called, and why it is not theirs to give.
   * `merging`: the merges that are approved with them.
   */
  private async permissions(
    task: ProjectTaskView,
    said: Spoken,
    ids: readonly string[],
    merging: readonly string[],
  ): Promise<NamedPermission[]> {
    const { host, userId } = this.scope;
    const permits = ids.length ? await host.permitsOf(task.taskId) : [];
    const approved = new Set(merging.map(prKey));
    // Of one that was not on their page, and the bot advises against, they have seen its tool at most.
    const unseen = new Map<string, string>();
    const onPage = new Set(this.cardsShown(said.at).map(({ task: { taskId }, wait: { id } }) => `${taskId} ${id}`));
    const notWhole = new Set<string>();
    for (const { id, advisedAgainst, card } of permits) {
      if (card || !ids.includes(id)) continue;
      const call = await host.callOf(task.taskId, id, userId);
      if (call?.truncated) notWhole.add(id);
      if (!advisedAgainst || onPage.has(`${task.taskId} ${id}`)) continue;
      if (call && !call.truncated) unseen.set(id, `: ${call.input}\n${AGAINST}`);
      else unseen.set(id, `\n${AGAINST}`);
    }
    // As the last post that told of it had it.
    const cards = this.cardsShown(said.at).map(({ task: { taskId }, wait, from }) => ({
      ...wait,
      ...{ taskId, name: wait.text, from },
    }));
    const posts = this.seenBefore(said).flatMap((post) =>
      permissionsAsked(post).map((each) => ({ ...each, from: post.at })),
    );
    const told = [...cards, ...posts].filter(({ taskId }) => taskId === task.taskId).reverse();
    return [...new Set(ids)].map((id) => {
      const permit = permits.find((each) => each.id === id);
      if (!permit) return { id, name: id, no: GONE };
      const { by, at, text, about, call } = permit;
      const shown = told.find((each) => each.id === id);
      const from = Math.min(...told.filter((each) => each.id === id).map((each) => each.from));
      // Of the call itself, which may hold a secret, only which pull requests it merges.
      const merged = call && mergedIn(call);
      const does = merged
        ? ` (it merges ${merged.join(', ')})`
        : call && mayMerge(call)
          ? ' (it may merge something)'
          : '';
      const name = waitName({ text: `${shown?.name ?? text}${does}`, about });
      const no = (why: string): NamedPermission => ({ id, name, no: why });
      if (by && by !== userId) return no(`only ${host.nameOf(by)} may give it`);
      // One and the same thing: it is given with the merge, or not.
      if (merged?.every((key) => approved.has(key))) return { id, name, ofMerge: true };
      // Nor has anybody read it whole: its card takes only a press in the task (`requestOf`).
      if (notWhole.has(id)) return no(NOT_WHOLE);
      if (at !== undefined && at > said.at) return no(CAME_AFTER);
      const reads = unseen.get(id);
      return shown
        ? { id, name, from, ...(at === undefined ? {} : { at }), ...(reads ? { reads: `${name}${reads}` } : {}) }
        : no(NOT_TOLD);
    });
  }

  /**
   * What they have approved with other words than these, that still stands, and that these may be about: a merge by its
   * number, wherever that was; anything else of this task, as another name for it is no other thing.
   */
  private stillApproved(
    task: ProjectTaskView,
    { merge, rest, answering }: About,
    postIds: readonly string[],
  ): { thing: string; key: string }[] {
    const { chat, userId, host, project } = this.scope;
    const given = chat
      .read()
      .orders.filter(
        ({ approval, state, userId: by, ...order }) =>
          approval && !approval.over && state !== 'refused' && by === userId && !isFromPosts(order, postIds),
      );
    // The call may have it by its number alone, which is no address to approve by, and enough to doubt an older word.
    const isNamed = (thing: string) =>
      merge.some((url) => sameThing(url, thing) || url.replace(/^#/, '') === prKey(thing)?.split('#')[1]);
    const things = given.flatMap((order) => {
      const { approval = {} as ChatApproval } = order;
      const { deploy = [], other = [], answer } = approval;
      const here = isOrderOf(order, task);
      return [
        ...approvedThings(approval).filter((thing) => prKey(thing) && isNamed(thing)),
        ...(rest && here ? [...deploy, ...other] : []),
      ]
        .map((thing) => ({ thing, key: openKey(task, thing) }))
        .concat(
          // The task asks it no more once it has the answer in its line, and nobody has read that there.
          answer && here && (order.answers === answering || host.isUnread(project, order as ChatOrder))
            ? [{ thing: answer, key: `${task.taskId} answer` }]
            : [],
        );
    });
    return [...new Map(things.map((each) => [each.key, each])).values()];
  }

  /**
   * What could not be passed on as it was put may change something they had approved all the same. Until that is clear the
   * older word does not do.
   */
  private async holdChanged(
    task: ProjectTaskView,
    said: Spoken,
    earlier: Exchange['earlier'],
    about: About,
  ): Promise<void> {
    const { surely, maybe } = await this.changedBy(task, said, earlier, about);
    for (const { key } of [...surely, ...maybe]) this.unsettled.add(key);
  }

  /** Which of the older approvals these words change. `maybe`: it could not be read, or only their next message does. */
  private async changedBy(
    task: ProjectTaskView,
    said: Spoken,
    earlier: Exchange['earlier'],
    about: About,
    isNew = (_thing: string) => false,
  ): Promise<Record<'surely' | 'maybe', { thing: string; key: string }[]>> {
    const older = this.stillApproved(task, about, said.postIds).filter(({ thing }) => !isNew(thing));
    if (!older.length) return { surely: [], maybe: [] };
    const changes = older.map(
      ({ thing, key }): Operation => ({
        id: `${task.taskId} withdraw change ${key}`,
        kind: 'withdraw',
        task: called(task),
        what: `${CHANGED}: ${thing}`,
      }),
    );
    const now = await this.meaning(said, earlier, changes).catch(() => undefined);
    return {
      surely: older.filter((_each, n) => now?.read[n].yes),
      maybe: older.filter((_each, n) => !now || (!now.read[n].yes && now.read[n].why === SAID_NEXT)),
    };
  }

  private async passApproval(args: ApprovalArgs): Promise<Answer> {
    const { said, host, project, chat, desk, userId, signal } = this.scope;
    const task = this.task(args.task);
    if (!task) return refuse(NO_TASK);
    const { taskId } = task;
    this.meet(task);
    if (!said) {
      return refuse('No one wrote in this turn, and only what a person writes now approves. Say what waits for a yes.');
    }
    if (taskId.startsWith('line:')) return refuse(NOT_STARTED);
    if (!this.mayApprove(taskId)) {
      return refuse(
        `${host.nameOf(userId)} may not approve in this task with these words. Their words can go as work.`,
      );
    }

    // What can be looked up.
    const own = said.posts.map(({ text }) => ownWords(text));
    const words = own.map(({ text }) => text).join('\n');
    if (!words.trim() || own.some(({ open }) => open)) return refuse(NOT_THEIR_WORDS);
    // Each thing is open until it is read: another one of the same task that was read does not settle it.
    const open = [
      ...[...(args.merge ?? []), ...(args.deploy ?? []), ...(args.other ?? [])].map((thing) => openKey(task, thing)),
      ...(args.permissions ?? []).map((id) => `${taskId} permission ${id}`),
      ...(args.choice ? [`${taskId} answer`] : []),
    ];
    const leaveOpen = () => {
      for (const each of open.length ? open : [taskId]) this.unsettled.add(each);
    };
    if (this.overtaken(said)) {
      leaveOpen();
      return refuse(OVERTAKEN);
    }
    const wait = this.waits(task);
    const question = wait?.kind === 'question' ? wait : undefined;
    const { choice, context, deploy: places = [], other = [] } = args;
    const earlier = this.exchange(said);
    // Whatever is wrong with the call, the words may be a change of what they approved before.
    const about: About = {
      merge: args.merge ?? [],
      rest: places.length + other.length > 0,
      answering: question?.id,
    };
    if (choice && !question?.choices?.includes(choice)) {
      await this.holdChanged(task, said, earlier, about);
      return refuse(
        question?.choices?.length ? `\`choice\` is one of: ${question.choices.join(' | ')}` : 'It offers no answers.',
      );
    }
    const merges = this.merges(task, words, args.merge ?? []);
    if (typeof merges === 'string') {
      await this.holdChanged(task, said, earlier, about);
      return refuse(merges);
    }
    const spoken = [words, ...earlier.map(({ text }) => text)].join('\n');
    const unsaid = places.find((place) => !saysWord(spoken, place));
    if (unsaid !== undefined) {
      await this.holdChanged(task, said, earlier, about);
      return refuse(`Nobody has spoken of “${unsaid}” here. Ask the person where.`);
    }
    const before = this.before(task, args.after ?? []);
    if (typeof before === 'string') {
      leaveOpen();
      return refuse(before);
    }

    // What an earlier run of this turn, or an earlier call, has passed on of the same words is not given again.
    const given = chat
      .read()
      .orders.filter(
        ({ approval, state, ...order }) =>
          approval &&
          !approval.over &&
          state !== 'refused' &&
          isFromPosts(order, said.postIds) &&
          isOrderOf(order, task),
      );
    const fresh = (kind: 'merge' | 'deploy' | 'other', list: readonly string[]) => {
      const same = (one: string) => prKey(one) ?? one;
      const had = new Set(given.flatMap(({ approval }) => approval?.[kind] ?? []).map(same));
      return [...new Set(list)].filter((one) => !had.has(same(one)));
    };
    const [merge, deploy, others] = [fresh('merge', merges), fresh('deploy', places), fresh('other', other)];
    const answers = question && !given.some((order) => order.answers === question.id) ? question.id : undefined;
    const permissions = await this.permissions(task, said, args.permissions ?? [], merges);
    for (const order of given) this.show(order);
    if (!merge.length && !deploy.length && !others.length && !answers && !permissions.length) {
      return given.length
        ? reply({ ok: true, note: 'It had this approval already; it was not sent again.' })
        : refuse(NOTHING_NAMED);
    }

    // What the words mean, read once more by someone who knows only them.
    const onceMerged = [...before.open, ...before.closed, ...before.merged.map((url) => `${url} (merged already)`)];
    const order = JSON.stringify([before.open, before.closed, before.merged].map((urls) => urls.map(prKey)));
    const operation = (kind: Operation['kind'], what: string, id = what, at?: number): Operation => ({
      id: `${taskId} ${kind} ${id} ${kind === 'permission' ? '' : order}`,
      kind,
      task: called(task),
      what,
      ...(onceMerged.length && kind !== 'permission' ? { onceMerged } : {}),
      ...(at === undefined ? {} : { at }),
    });
    const wanted = [
      ...merge.map((url) => operation('merge', url, prKey(url))),
      ...deploy.map((place) => operation('deploy', place)),
      ...others.map((what) => operation('other', what)),
      ...(question && answers
        ? [
            operation(
              'answer',
              questionReads(question, choice ?? '(the message itself, word for word)'),
              JSON.stringify([answers, choice]),
              this.knownFrom(task, answers, question.at),
            ),
          ]
        : []),
    ];
    const asks = permissions.filter(({ no, ofMerge }) => !no && !ofMerge);
    const { shuts } = chat;
    let read: Decision[];
    let sentences: ReturnType<TurnTools['sentences']>;
    let asOf: string;
    try {
      const all = [
        ...wanted,
        ...asks.map(({ id, name, reads, at, from = at }) =>
          operation('permission', reads ?? name, id, from === undefined ? at : Math.max(from, at ?? from)),
        ),
      ];
      ({ read, sentences, asOf } = await this.meaning(said, earlier, all));
    } catch (error) {
      logger.warn('What a person approves could not be read', { projectId: project.id, taskId, error });
      leaveOpen();
      // What the person has to do about llmux is in its own words.
      const down = (error as { code?: string }).code === 'LLMUX_UNAVAILABLE' ? `${(error as Error).message} ` : '';
      return refuse(`${down}${UNREAD} ${host.linkOf(project, taskId)}`);
    }
    const yeses = read.slice(0, wanted.length);
    const wrong = wanted.flatMap(({ kind, what }, n) => (yeses[n].yes ? [] : [`${kind} ${what}: ${yeses[n].why}`]));
    if (wrong.length) {
      await this.holdChanged(task, said, earlier, about);
      return refuse(`${NOT_SAID}\n${wrong.join('\n')}`);
    }
    // What they approve now may be what they approved before under another name.
    const named = [...deploy, ...others];
    const renamed = named.length
      ? await this.changedBy(task, said, earlier, { merge: [], rest: true, answering: undefined }, (thing) =>
          named.some((each) => sameThing(each, thing)),
        )
      : { surely: [], maybe: [] };
    // What is not known to be changed is held up, and not taken back.
    const unsure = renamed.maybe.map(({ key }) => key);
    const stands = () => !signal.aborted && chat.shuts === shuts && this.mayApprove(taskId);
    const { postIds } = said;
    const upToDate = () =>
      !chat.isAwaiting(userId) && !chat.unanswered({ userId, rootPostId: postIds[0], posts: postIds, asOf }).length;
    // The sentences that go on record are those the reading went by, and an approval is as old as they are.
    const inOrder = (some: readonly Decision[]) => saying(some, sentences);
    const quote = (some: readonly Decision[]) =>
      inOrder(some)
        .map(({ text }) => text)
        .join(' ');
    const since = (some: readonly Decision[]) => Math.min(...inOrder(some).map((sentence) => sentence.at));
    // The answer is the last of them (`wanted`). What else was said, and when, is not about the question.
    const asksFrom = answers && question ? this.knownFrom(task, answers, question.at) : undefined;
    if (asksFrom !== undefined && asksFrom > since(yeses.slice(-1))) return refuse(ASKED_AFTER);
    // A turn the bot died in is run again, however long it was down.
    if (inOrder(read).some((sentence) => chat.now() - sentence.at > APPROVAL_LASTS_MS)) return refuse(LONG_AGO);

    // Both found it. From here on it is what was read, and no more, whatever else was in the call.
    const names = [...merge, ...deploy, ...others, ...(question ? [asked(question.text, choice)] : [])];
    const conditions = yeses.flatMap(({ onlyIf }, n) => (onlyIf ? [[names[n], onlyIf]] : []));
    // A condition may be from what was said before, and it goes into the task with the approval.
    if (conditions.length && this.toldPrivately(said, task)) {
      await this.holdChanged(task, said, earlier, about);
      return refuse(SAYS_PRIVATE);
    }
    const later = yeses.flatMap((one, n) => {
      const at = Math.max(...inOrder([one]).map((sentence) => sentence.at));
      return at > since(yeses) ? [[names[n], at] as const] : [];
    });
    const approval: ChatApproval = {
      quote: quote(yeses),
      at: since(yeses),
      asOf,
      ...(answers && question ? { answer: asked(question.text, choice) } : {}),
      ...(merge.length ? { merge } : {}),
      ...(deploy.length ? { deploy } : {}),
      ...(others.length ? { other: others } : {}),
      ...(choice ? { choice } : {}),
      ...(conditions.length ? { onlyIf: Object.fromEntries(conditions) } : {}),
      ...(before.open.length ? { after: before.open } : {}),
      ...(later.length ? { said: Object.fromEntries(later) } : {}),
    };
    // The words go on record in the task, where others read them who may not know of all that was read here.
    const overheard = desk.readByOthers(project, this.known(), task);
    asks.forEach((ask, n) => {
      const one = read[wanted.length + n];
      const said = Math.max(...inOrder([one]).map((sentence) => sentence.at));
      if (!one.yes) ask.no = one.why;
      // Of several messages that are answered together one may be from before it came up.
      else if (ask.at !== undefined && ask.at > said) ask.no = CAME_AFTER;
      // All of the words that give it: what they only added once it was shown is no yes to it.
      else if (ask.from !== undefined && ask.from > since([one])) ask.no = NOT_TOLD;
      else if (before.open.length) ask.no = AFTER_OTHERS;
      else if (overheard && this.own(inOrder([one])).saysPrivate) ask.no = SAYS_PRIVATE;
      else if (one.onlyIf) ask.no = `they allow it only on a condition: ${one.onlyIf}`;
      else ask.quote = quote([one]);
    });
    if (!stands()) return refuse(STOPPED);
    for (const each of open.length ? open : [taskId]) this.unsettled.delete(each);
    // Nor does an earlier call that had them wrong hold up what is put right now.
    for (const { key } of renamed.surely) this.unsettled.delete(key);
    for (const key of unsure) this.unsettled.add(key);
    // What they say now takes the place of what they said before, whatever becomes of it on its way.
    const keys = new Set(merge.map(prKey));
    const approving = this.own(inOrder(yeses));
    const replacing = this.retraction(
      (order, thing) => {
        if (keys.has(prKey(thing)) && prKey(thing)) return true;
        if (!isOrderOf(order, task)) return false;
        if (thing === order.approval?.answer) return !!answers && order.answers === answers;
        return [...named, ...renamed.surely.map((each) => each.thing)].some((each) => sameThing(each, thing));
      },
      task,
      before.open,
      approving,
    );
    if (before.closed.length) {
      if (!(await desk.takeBack(project, { ...replacing, after: undefined }, stands))) return refuse(STOPPED);
      const told = Object.values(await this.tellTakenBack());
      return refuse(
        [`${before.closed.join(', ')} was closed without a merge, so nothing can come after it.`, ...told, TELL].join(
          ' ',
        ),
      );
    }
    const permit = () => this.permit(task, permissions, merges, () => stands() && upToDate());
    // A plan or a goal that waits lets no work in: their yes to it comes first.
    const first = wait?.card && asks.some(({ id, no }) => id === wait.id && !no) ? await permit() : undefined;
    const sent = wanted.length
      ? await this.give({
          task,
          title: task.title || task.request,
          approval,
          own: approving,
          replacing,
          stands,
          ...(context ? { context } : {}),
          ...(answers ? { answers } : {}),
        })
      : undefined;
    // It cannot go, and what they said before is over all the same; unless nobody waits for this any more.
    if (sent?.isError && stands()) await desk.takeBack(project, { ...replacing, after: undefined }, stands);
    const told = await this.tellTakenBack();
    if (sent?.isError && !first?.permitted.length)
      return refuse([JSON.parse(sent.text).why, ...Object.values(told)].join(' '));
    const { permitted, stillWaits } =
      first ?? (wait?.kind === 'permission' || permissions.length ? await permit() : { permitted: [], stillWaits: [] });
    if (permitted.length) this.showTask({ how: 'approved', taskId });
    const ask = `Say what it waits for; a yes here gives it, else it is answered in the task: ${host.linkOf(project, taskId)}`;
    if (!sent && !permitted.length) return refuse(`${stillWaits.join('; ')}. ${ask}`);
    return reply({
      ...(sent ? JSON.parse(sent.text) : { ok: true }),
      ...told,
      ...(permitted.length ? { permitted } : {}),
      ...(stillWaits.length ? { stillWaits, ask } : {}),
    });
  }

  /**
   * Give what a task waits to be permitted: what was named and read as allowed, and the merges these words approve
   * (`merging`), as that is written down by now. What was approved before is given after this turn, by the host: the rest
   * of the message may take it back.
   */
  private async permit(
    task: ProjectTaskView,
    named: readonly NamedPermission[],
    merging: readonly string[],
    stands: () => boolean,
  ): Promise<{ permitted: string[]; stillWaits: string[] }> {
    const { host, project, chat, desk, userId } = this.scope;
    const permitted: string[] = [];
    const permits = await host.permitsOf(task.taskId);
    const approved = new Set(merging.map(prKey));
    const gone = named.filter(({ id }) => !permits.some((each) => each.id === id));
    const stillWaits = gone.map(({ name, no }) => `${name}: ${no ?? GONE}`);
    for (const permit of permits) {
      const { id, text, by, call, advisedAgainst } = permit;
      const one = named.find((each) => each.id === id);
      const byName = !!one && !one.ofMerge;
      const leave = () => leaveToMerge(call, task, chat.read().orders, chat.now());
      const now = leave();
      let quote: string | undefined;
      let there: (() => boolean) | undefined;
      let why = `if they mean this too, call again with \`permissions: ["${id}"]\``;
      if (one?.no) why = one.no;
      else if (now === 'held') why = 'it is for a merge that waits for another one first';
      else if (now === 'unsure') why = NOT_KNOWN_YET;
      else if (byName) quote = one.quote;
      else if (now === 'condition') why = ON_A_CONDITION;
      else if (now && !(call && mergedIn(call)?.every((key) => approved.has(key)))) why = APPROVED_BEFORE;
      else if (now && now.userId === userId && by === userId && !advisedAgainst) {
        there = await desk.has(project, now.orders);
        if (there) quote = now.quote;
        else why = NOT_KNOWN_YET;
      }
      if (quote !== undefined) {
        const due = () =>
          byName ? !['held', 'unsure'].includes(String(leave())) : typeof leave() === 'object' && there?.() !== false;
        const no = await host.permit(task.taskId, permit, { userId, quote, stands: () => stands() && due() });
        if (!no) {
          permitted.push(text);
          continue;
        }
        why = no;
      }
      stillWaits.push(`${one?.name ?? text}: ${why}`);
    }
    return { permitted, stillWaits };
  }

  /** These sentences of the person, and whether one of them says itself that it is private, or stands below a heading. */
  private own(sentences: readonly { text: string }[]): OwnSentences {
    const { posts = [] } = this.scope.said ?? {};
    const texts = sentences.map(({ text }) => text);
    const apart = (text: string) =>
      posts.some((post) => {
        const part = partOf(post.text, text);
        // One that does not stand apart from what is around it: then all of that counts.
        return part === 'cut' ? saidPrivate(post.text) : part?.below;
      });
    return { text: texts.join(' '), saysPrivate: texts.some((text) => saidPrivate(text) || apart(text)) };
  }

  /**
   * What is approved no more, by these words. `task`: the one it is about; `after`: what comes before it there now. The
   * tasks that hear of it may be read by others: when the turn has read something private they get the sentences that
   * say so (`own`), and nothing where those cannot be told from the rest.
   */
  private retraction(
    which: Retraction['which'],
    task: ProjectTaskView,
    after: readonly string[] = [],
    own?: OwnSentences,
  ): Retraction {
    const { said, userId, letInBy, runId } = this.scope;
    const known = this.known();
    const alone = !!known.length && !!own && !own.saysPrivate && this.isTheirsAlone({ after }, undefined);
    const about = alone ? [] : known;
    const by = {
      runId,
      rootPostId: said?.postIds[0] ?? '',
      ...(said && said.postIds.length > 1 ? { posts: said.postIds } : {}),
      words: (alone ? own?.text : said?.words) ?? '',
      userId,
      ...(letInBy ? { letInBy } : {}),
      ...(about.length ? { about } : {}),
    };
    // The sentence that approves it in this task may name what another one's readers do not know of. What stands there no
    // more the host says by itself.
    const { about: _about, ...bare } = by;
    return {
      which,
      task,
      ...(after.length ? { after } : {}),
      by,
      ...(known.length ? { elsewhere: { ...bare, words: '' } } : {}),
    };
  }

  /**
   * The tasks that go by an approval that stands no more hear so now, or once they can. What the chat's model is to know
   * of that.
   */
  private async tellTakenBack(): Promise<{ told?: string; notTold?: string }> {
    const { desk, project, runId } = this.scope;
    const ends = await desk.tell(project, runId);
    if (!ends.length) return {};
    const open = ends.find(({ state }) => state !== 'sent');
    if (!open) return { told: 'The task was told that the earlier approval does not stand. Do not tell it again.' };
    if (open.state === 'refused') {
      return {
        notTold: `A task has the earlier approval and could not be told: ${open.message}. The host has written that here.`,
      };
    }
    const why =
      open.state === 'held'
        ? 'cannot take a message now. The host tells it as soon as it can'
        : 'was told, and it is not sure yet that it heard';
    return { notTold: `A task has the earlier approval and ${why}. Say so.` };
  }

  /** They have written more here since, and had an answer to it: these words were sent again and are not their last. */
  private overtaken({ postIds }: Spoken): boolean {
    const { posts } = this.scope.chat.read();
    const last = posts.findIndex(({ id }) => id === postIds[postIds.length - 1]);
    return posts.slice(last + 1).some(({ state }) => state === 'answered' || state === 'failed');
  }

  /**
   * What is taken back is taken back when in doubt: a yes too few costs a question. So only what the second reading finds
   * they did not take back still stands.
   */
  private async withdrawApproval(number: string): Promise<Answer> {
    const { said, chat, desk, project, signal, host } = this.scope;
    const { shuts } = chat;
    const task = this.task(number);
    if (!task) return refuse(NO_TASK);
    this.meet(task);
    if (!said) return refuse('No one wrote in this turn, so no one took anything back.');
    if (!this.mayApprove(task.taskId)) return refuse('They may not decide for this task.');
    const states = pullRequestStates([task]);
    // What they approved after these words is no part of them: they were sent again.
    const before = (approval: ChatApproval, thing: string) => saidAt(approval, thing) <= said.at;
    const young = chat
      .read()
      .orders.flatMap(({ approval, state, ...order }) =>
        approval && !approval.over && state !== 'refused' && isOrderOf(order, task) ? [approval] : [],
      );
    // What the project answered on words of theirs, and that waits there unread.
    const answers = new Map<string, ChatOrder>(
      chat
        .read()
        .orders.filter((order) => order.grounded && order.state !== 'refused' && order.userId === this.scope.userId)
        .filter((order) => isOrderOf(order, task) && host.isUnread(project, order))
        .map((order) => [`the answer “${order.words}” to its question`, order] as const),
    );
    const open = [
      ...new Set(
        young
          .filter(({ at }) => chat.now() - at <= APPROVAL_LASTS_MS)
          .flatMap((approval) => approvedThings(approval).filter((thing) => before(approval, thing))),
      ),
    ].filter((thing) => states.get(prKey(thing) ?? '') !== 'merged');
    open.push(...answers.keys());
    if (!open.length) return refuse('No approval from here is open for it. Tell the task with `instruct_task`.');
    const operations = open.map(
      (thing): Operation => ({
        id: `${task.taskId} withdraw ${prKey(thing) ?? thing}`,
        kind: 'withdraw',
        task: called(task),
        what: `take back what they approved: ${thing}`,
      }),
    );
    const reading = await this.meaning(said, this.exchange(said), operations).catch((error): undefined => {
      logger.warn('Whether an approval was taken back could not be read', { projectId: project.id, error });
      return undefined;
    });
    const stands = () => !signal.aborted && chat.shuts === shuts && this.mayApprove(task.taskId);
    if (!stands()) return refuse(STOPPED);
    const read = reading?.read;
    const taken = open.filter((_thing, n) => !read || read[n].yes);
    const onlyIf = open.flatMap((thing, n) => (read?.[n].yes && read[n].onlyIf ? [`${thing}: ${read[n].onlyIf}`] : []));
    if (!taken.length) return refuse(`Nothing was taken back: ${read?.[0].why} Ask the person if you are not sure.`);
    const went = await desk.takeBack(
      project,
      this.retraction(
        (order, thing) =>
          (!order.approval || before(order.approval, thing)) && isOrderOf(order, task) && taken.includes(thing),
        task,
        [],
        reading && this.own(saying(reading.read, reading.sentences)),
      ),
      stands,
    );
    if (!went) return refuse(STOPPED);
    let unread = false;
    for (const thing of taken) {
      const order = answers.get(thing);
      if (order && !(await desk.takeOut(project, order)))
        return refuse(`The task has read ${thing} by now. ${TELL_IT}`);
      unread ||= !!order;
    }
    return reply({
      ok: true,
      tookBack: taken,
      ...(unread ? { question: `The task does not ask it any more. ${TELL_IT}` } : {}),
      // The host cannot see whether it is so: it is taken back at once, and who wanted it only then is to hear that.
      ...(onlyIf.length ? { onlyIf, note: TAKEN_AT_ONCE } : { note: 'Say what was taken back.' }),
      ...(taken.length < open.length ? { stillApproved: open.filter((thing) => !taken.includes(thing)) } : {}),
      ...(await this.tellTakenBack()),
    });
  }

  /** `asked`: what it asked when the model gave the answer. Another question since then is not answered by it. */
  private async passAnswer(number: string, words?: string, allOfIt?: boolean, asked?: TaskWait): Promise<Answer> {
    const { said } = this.scope;
    const task = this.task(number);
    if (!task) return refuse(NO_TASK);
    this.meet(task);
    if (!said) return refuse('No one wrote in this turn, so there is no answer to pass on.');
    const wait = this.waits(task);
    if (!wait) return refuse('It asks nothing now. Use `instruct_task`.');
    if (wait.kind === 'permission' || cannotBeUndone(wait.all ?? wait.text, wait)) {
      return refuse(TAKES_APPROVAL);
    }
    const other = asked && (asked.id !== wait.id || asked.at !== wait.at || asked.text !== wait.text);
    if (other || (wait.at !== undefined && wait.at > said.at)) {
      return refuse(ASKED_AFTER);
    }
    const own = { ...(words ? { words } : {}), ...(allOfIt ? { allOfIt } : {}), askedAt: wait.at };
    return this.give({ task, title: task.title || task.request, answers: wait.id, ...own });
  }

  private suggest(items: { title: string; context: string; task?: string; after_task?: string }[]): Answer {
    const { said, chat, reported } = this.scope;
    for (const item of items) {
      const task = item.task ? this.task(item.task) : undefined;
      if (item.task && !task) return refuse(NO_TASK);
      if (task) this.meet(task);
      // Its words and files come along: only those of a task this turn is about, and as private as they were.
      const after = item.after_task && reported.includes(item.after_task) ? this.task(item.after_task) : undefined;
      const order = said ? undefined : after && chat.workOrderOf(after);
      for (const name of order?.about ?? []) this.about.add(name);
      const files = said?.files ?? order?.files;
      this.suggestions.push({
        id: newChatId('s'),
        title: item.title.trim().slice(0, TITLE_MAX),
        context: this.nameless(item.context).slice(0, CONTEXT_MAX),
        ...(task ? { taskId: task.taskId } : {}),
        rootPostId: said?.postIds[0] ?? order?.rootPostId ?? '',
        ...(said || order ? { posts: said?.postIds ?? order?.posts ?? [order?.rootPostId ?? ''] } : {}),
        words: said?.words ?? order?.words ?? '',
        ...(files?.length ? { files } : {}),
        state: 'open',
      });
    }
    return reply({ ok: true, shown: 'Under your post, each with a button. Nothing starts until a person presses it.' });
  }

  private memory(args: Record<string, unknown>): Answer {
    const { project, userId } = this.scope;
    const params = parseProjectMemoryParams(args);
    if (typeof params === 'string') return refuse(params);
    // Every task reads the memory. What a private task said goes there with the owner's word only, but for the owner's
    // own in the project's channel: such a task saves what it finds by itself, too.
    const tasks = byNumber(this.scope.host.board(project));
    const heard = [...this.about].some((name) => {
      const task = tasks.get(name);
      return !isAtHome(project, task) || task?.ownerId !== project.ownerId;
    });
    const suggests = userId === project.ownerId && !heard ? {} : { suggests: true as const };
    const saved = runProjectMemoryCommand(
      params,
      { id: project.id, taskId: CHAT_SOURCE, ...suggests },
      projectVault().memory(project.id),
    );
    return 'code' in saved ? refuse(saved.message) : reply(saved);
  }

  all(): HostTool[] {
    const context = z
      .string()
      .max(CONTEXT_MAX)
      .describe(
        'What you add for the task: which part is for it, what it cannot know. The person’s words go along by themselves.',
      );
    const otherWork = z
      .boolean()
      .optional()
      .describe('Only when told that something was given already and this is other work.');
    const afterTask = z.string().optional().describe('In a report: the reported task this follows from.');
    const title = z.string().min(1).max(200).describe('One line that names the work.');
    const words = z
      .string()
      .optional()
      .describe(
        'Only when told that nothing but the person’s own words may go there: the part that is for it, copied exactly.',
      );
    const allOfIt = z
      .boolean()
      .optional()
      .describe('Only when told so: `words` is the whole message, and nothing in it is for a private task.');
    const define = <T extends z.ZodRawShape>(
      name: string,
      description: string,
      params: T,
      run: (args: z.infer<z.ZodObject<T>>) => Answer | Promise<Answer>,
    ): HostTool => ({
      name,
      description,
      params,
      run: async (args) => {
        this.scope.using?.(name);
        try {
          const answer = await run(args as z.infer<z.ZodObject<T>>);
          this.keepReads(name);
          return answer;
        } catch (error) {
          logger.error('A tool of a project’s chat failed', { projectId: this.scope.project.id, tool: name, error });
          return refuse('This did not work now. Tell the person so.');
        }
      },
    });
    return [
      define(
        'list_tasks',
        'The project’s tasks as they are now: id, title, state, what each was asked, its result and links. The last active first.',
        {
          words: z
            .string()
            .optional()
            .describe('Only tasks with all of these words in title, request, result or links.'),
          private_too: z
            .boolean()
            .optional()
            .describe(
              'With those in other private conversations: only when the person asks about one of them, or about everything there is.',
            ),
        },
        ({ words, private_too }) => this.listTasks(words ?? '', private_too === true),
      ),
      define(
        'read_task',
        'One task: its state, its last whole answer, what was last said to it and by whom, what it waits for and whose that is to answer, and what it made.',
        { task: z.string() },
        ({ task }) => this.readTask(task),
      ),
      define(
        'find_posts',
        'Older posts of this conversation that have all of these words.',
        { words: z.string() },
        ({ words }) => this.findPosts(words),
      ),
      define('read_post', 'One earlier post, by its id.', { post: z.string() }, ({ post }) => this.readPost(post)),
      define(
        'start_task',
        'Start a new task for work no task has. Look with list_tasks first. Call it once for each piece of work.',
        { title, context, after_task: afterTask, other_work: otherWork },
        (args) =>
          this.inLine(() =>
            this.give({
              title: args.title,
              context: args.context,
              afterTask: args.after_task,
              otherWork: args.other_work,
            }),
          ),
      ),
      define(
        'instruct_task',
        'Go on in a task that is there, running, resting or over. One that is over is opened again.',
        { task: z.string(), context, words, all_of_it: allOfIt, after_task: afterTask, other_work: otherWork },
        (args) => this.inLine(() => this.instruct(args)),
      ),
      define(
        'pass_answer',
        'Send what the person wrote here, word for word, as the answer to the question a task asks now.',
        { task: z.string(), words, all_of_it: allOfIt },
        ({ task, words: part, all_of_it }) => {
          const asked = this.scope.host.waitsFor(task);
          return this.inLine(() => this.passAnswer(task, part, all_of_it, asked));
        },
      ),
      define(
        'answer_request',
        'Answer for its person what a task waits for: a question, or the permission for a call. `read_task` says whose it is. Of the project’s own to answer you say yes or no yourself; any other only when the person’s own words say it already.',
        {
          task: z.string(),
          request: z
            .string()
            .optional()
            .describe('The `request` of what you answer, as the news, the open requests or `read_task` gave it.'),
          answer: z
            .string()
            .max(2_000)
            .describe(
              'A question: the answer, one of its choices word for word where one fits. A permission: `approve` or `deny`.',
            ),
          because: z.string().min(1).max(300).describe('Why, one line in the language of the person, who reads it.'),
          their_words: z
            .string()
            .optional()
            .describe(
              'The person’s sentence that says it, copied exactly. Leave it out when the answer is your own judgment.',
            ),
        },
        // What was given before it may have gone where not everyone reads (`inLine`).
        (args) => this.giving.then(() => this.answerRequest(args)),
      ),
      define(
        'show_results',
        'Show under your post what tasks made: a pull request, a page, a picture, a file. Only what the person would want to open now, the thing itself and not its by-products; most posts need none, few need more than three.',
        {
          items: z
            .array(
              z.object({
                task: z.string(),
                id: z.string().describe('As `read_task` or the news names it.'),
                title: z
                  .string()
                  .optional()
                  .describe('What it is, in a few words, where its own name does not say it.'),
              }),
            )
            .min(1)
            .max(RESULTS_MAX),
        },
        ({ items }) => this.showResults(items),
      ),
      define(
        'read_task_part',
        `More of one task than \`read_task\` has. ${PART_NAMES.map((name) => `${name}: ${PARTS[name]}`).join(' · ')}.`,
        {
          task: z.string(),
          part: z.enum(PART_NAMES),
          before: z.string().optional().describe('For the page before: what the last one gave as `before`.'),
        },
        ({ task, part, before }) => this.readTaskPart(task, part, before),
      ),
      define(
        'find_tasks_outside',
        'The tasks of the person who speaks that are in no project, running and closed: to take them in. Look several times, with other words for the same thing, the names of repositories, issues and pull requests; without words it lists all, the last active first.',
        {
          words: z
            .string()
            .optional()
            .describe('Only tasks with all of these words in title, request, result or links.'),
          private_too: z
            .boolean()
            .optional()
            .describe(
              'With those in private conversations: only when the person asks for one of them or for everything there is.',
            ),
        },
        ({ words, private_too }) => this.findOutside(words ?? '', private_too === true),
      ),
      define(
        'act_on_tasks',
        `Do with tasks what their person can do on the page, with that person’s rights. What the person ordered, now or before, is done at once; what they did not is offered to them under your post with a yes and a no, and nothing happens until they press. The acts:\n${actsText()}`,
        {
          act: z.enum(ACT_NAMES),
          tasks: z.array(z.string()).min(1).max(ACT_TASKS_MAX),
          value: z.string().max(CONTEXT_MAX).optional(),
          id: z.string().max(200).optional(),
          because: z.string().min(1).max(300).describe('Why, one line in the language of the person, who reads it.'),
          their_words: z
            .string()
            .optional()
            .describe(
              'The person’s sentence that orders it, copied exactly, when it is not the whole of this message.',
            ),
        },
        (args) => this.act(args),
      ),
      define(
        'pass_approval',
        'Pass on that the person approves something in a task: a merge, a deployment, a deletion, a permission it waits for, or its question about one. The host checks who said it and has their words read once more against each thing you name; then it gives the permission or answers the question, and writes the approval into the task.',
        {
          task: z.string(),
          merge: z
            .array(z.string())
            .max(30)
            .optional()
            .describe('The pull requests of this task they approve, by address.'),
          deploy: z
            .array(z.string().min(1).max(100))
            .max(10)
            .optional()
            .describe('Where to deploy, as they or you named it. When nobody has named a place, put it into `other`.'),
          permissions: z
            .array(z.string())
            .max(10)
            .optional()
            .describe(
              'The ids of the permissions they allow, of those the task waits for now (`list_tasks` has them).',
            ),
          other: z
            .array(z.string().min(1).max(200))
            .max(10)
            .optional()
            .describe(
              'Anything else they approve, such as a deletion: exactly what, in a few words, in their language.',
            ),
          choice: z
            .string()
            .optional()
            .describe('The answer their words pick, of those its question offers, copied exactly.'),
          after: z
            .array(z.string())
            .max(30)
            .optional()
            .describe(
              'Pull requests of other tasks that are to be merged first, by address. The host holds all of this call until all of them are merged: what waits for fewer of them, or for others, goes in a call of its own.',
            ),
          context: z
            .string()
            .max(CONTEXT_MAX)
            .optional()
            .describe('Only what the task cannot know. The words and the approval go along by themselves.'),
        },
        (args) => this.oneByOne(() => this.inLine(() => this.passApproval(args))),
      ),
      define(
        'withdraw_approval',
        'The person takes back what they approved here for a task, all or some of it: what is held does not go, no later permission is given on it, and a task that has it is told.',
        { task: z.string() },
        ({ task }) => this.oneByOne(() => this.inLine(() => this.withdrawApproval(task))),
      ),
      define(
        'suggest_tasks',
        'Show pieces of work a person can start with one press. Nothing starts by itself.',
        {
          items: z
            .array(
              z.object({
                title,
                context,
                task: z.string().optional().describe('The task it would go on in; none: a new one.'),
                after_task: afterTask,
              }),
            )
            .min(1)
            .max(NEW_TASKS_PER_TURN),
        },
        ({ items }) => this.suggest(items),
      ),
      define(
        'project_memory',
        'The project’s memory, which every task reads: list, get, add, update, remove, or propose a change of the goal or the instructions. Its fields are those of PROJECT_MEMORY.',
        {
          op: z.enum(['list', 'get', 'add', 'update', 'remove', 'propose']),
          id: z.string().optional(),
          rev: z.number().optional(),
          kind: z.enum(['decision', 'fact']).optional(),
          title: z.string().optional(),
          body: z.string().optional(),
          target: z.enum(['goal', 'instructions']).optional(),
          mode: z.enum(['append', 'replace']).optional(),
          text: z.string().optional(),
          reason: z.string().optional(),
        },
        (args) => this.memory(args),
      ),
    ];
  }
}

/** The thread of the task an act has made. */
const threadOf = ({ threadKey, taskId }: Record<string, unknown>): string | undefined =>
  [taskId, threadKey].find((each): each is string => typeof each === 'string');

const WHICH = 'Say in `request` which one you answer: `read_task` gives it in `waitsFor`.';
const ANSWERED = 'The page shows under your post what you answered and why.';
const ANSWER_UNSURE =
  'Sent, and it is not known yet whether it arrived. Do not answer again, and do not say that it is done: the page tells them.';
const NO_WORDS = 'Copy in `their_words` where they said it.';
const NOT_READ = 'Whether their words tell to do this could not be checked just now. Try once more.';
const ONLY_IF = 'They want it only when something is so that the host cannot see';
/** For the second reading, of a list of tasks: whether each belongs to what was named is not in the words. */
const PICKED = '. The assistant has looked for the tasks the message means: that each of them is one is settled';
const offerText = ({ act, tasks, value }: ChatAct): string => {
  const titles = tasks.map(({ title }) => `“${title}”`).join(', ');
  return isAct(act) ? `${actReads(act, { value })}: ${titles}` : titles;
};

const LEAVE_OUT = 'Leave `their_words` out to offer it to the person instead.';
const OFFERED =
  'The person did not order this, so it is not done: under your post they can say yes or no. Do not ask them in words too.';
const OFFERED_ANEW =
  'It is not what they were asked about any more, so it is not done: under your post they are asked about what it is now. Say so.';
const NOT_SEEN = '시작했는지 아직 확인하지 못했습니다. 새 작업의 스레드에서 확인해 주세요';
const PRESSED = 'They have pressed yes to it: it is done by that, or being done now.';
const BEGUN =
  'The bot went down while it did this, and it is not known whether it worked. Look first, and say so; do not do it twice.';
const ASKED_ANEW = '그사이 달라져서 다시 물었습니다';
const NO_OUTSIDE =
  'The person who speaks has no such task outside of projects. `find_tasks_outside` names those there are.';
const ONLY_QUOTED =
  'You have read a private task, and others read this one: `value` may only be what the person wrote in this message, in whole sentences.';
const STOPPED_ACT = 'The person has stopped this answer. Nothing more is done.';
const OUTSIDE_LEFT_OUT =
  'Tasks in private conversations fit too and are left out. If the person asks for them or for everything, call again with `private_too`: what you write then is shown only to those who may see them.';
const LEFT_OUT =
  'Tasks in other private conversations fit too and are left out. Say nothing of that. If the person asks about one of them or about everything, call again with `private_too`: what you write then is shown only to those who may see them, and into any other task go only the person’s own words.';
const ONLY_THEIR_WORDS =
  'You have read a private task, and others read this one: nothing you write goes there. Say in `words` which part of the person’s message is for it, copied exactly, in whole sentences, with nothing in it of the private work. If no part is, send nothing and tell the person to write it in that task.';
const ALL_OF_IT =
  'This is the whole message, and it has several sentences. Send only those that are for this task. If all of them are, and nothing in it is for the private work, call again with `all_of_it: true`.';
const SAYS_PRIVATE =
  'These words say themselves that something is private. Send only what is for this task; if nothing else is, tell the person to write it in that task.';
const GIVES = new Set([
  'start_task',
  'instruct_task',
  'pass_answer',
  'pass_approval',
  'withdraw_approval',
  'answer_request',
  'act_on_tasks',
]);
const BELOW_HEADING =
  'This message has headings, and what stands below one may be for somebody else: nothing from there goes. Tell the person to write it in that task, or here in a message of its own.';
const ON_ITS_WAY =
  'An earlier start for this message is still on its way, and it is not known yet who will read it. Nothing was sent. Tell the person to try again in a minute.';
const NO_TASK = 'This project has no such task that the person can see. `list_tasks` names those there are.';
const NOT_STARTED = 'It has not started yet: it waits in its person’s line.';
const ASKS =
  'It waits for an answer to its question. If the person has answered it here, use `pass_answer`, or `pass_approval` for one about a merge, a deployment or the like.';
const TAKES_APPROVAL =
  'This takes an approval. If the person gives it in this message, use `pass_approval`; if they said it before, `answer_request`; else leave it: the page shows it to them with its buttons.';
const OVERTAKEN =
  'They wrote this before other messages here that count more, and it was sent again since. Ask them to say now what they approve.';
const TELL = 'Tell the person.';
const TELL_IT = 'What they want instead goes there with `instruct_task`.';
const NOT_KNOWN_YET = 'it is not known yet whether the task has the approval; the host gives it as soon as it does';
const ASKED_AFTER = 'It asked this after the person wrote. Tell them what it asks now; they have not answered that.';
const thingKey = (thing: string): string => prKey(thing) ?? sameWords(thing);
/** A pull request by its number, anything else by its words however they are spelled. */
const sameThing = (one: string, other: string): boolean => thingKey(one) === thingKey(other);
/** What a call leaves open until it is put right: a merge is one thing, whichever task it was put to. */
const openKey = ({ taskId }: ProjectTaskView, thing: string): string => prKey(thing) ?? `${taskId} ${thingKey(thing)}`;
/** Asked of a newer word that could not be passed on as the chat put it. */
export const CHANGED =
  'take back what they approved before, or allow it now only later, after something else or on another condition';
const NOT_WHOLE = 'its command is too long to be shown whole: only a press of its person in the task gives it';
const NOT_TOLD = 'the person has not been told of it here before they wrote';
const CAME_AFTER = 'it came after the person wrote';
const LONG_AGO = 'They wrote this more than a day ago, and much may have changed: ask whether it still holds.';
const NOT_THEIR_WORDS =
  'It cannot be told which words of this message are the person’s own: it only quotes, or has a block of code without an end. Ask them; one word is enough.';
const GONE = 'it waits for no such permission any more';
const NOT_BY_THEIR_NEXT =
  'their words do not say it, or what they have written since speaks against it: that is answered next';
const SAID_NEXT = 'it is said only in the message they have written since, which is answered next';
const STOPPED = 'This was stopped meanwhile.';
const AFTER_OTHERS =
  'they allow it only once other pull requests are merged, and the host cannot hold a permission. It stays open: tell them to allow it then, on its card or here';
const TAKEN_AT_ONCE =
  'They take it back only when something is so that the host cannot see. To be safe it is taken back now. Say that, and that a yes gives it again.';
const APPROVED_BEFORE =
  'it is for a merge they approved before: the host gives it after this answer, if that still stands';
const ON_A_CONDITION =
  'it is for a merge they approve only on a condition, and the host cannot see whether that is so. Tell them; a yes here then gives it';
const NOTHING_NAMED =
  'Name what they approve: `merge`, `deploy`, `permissions`, or `other` for anything else, such as a deletion.';
const NOT_SAID =
  'Nothing was passed on: read by themselves, the person’s words do not say all of this. Call again with only what they do say, or with what was left out, such as `after`. Where it is not clear, ask the person; one word is then enough.';
const UNREAD =
  'Nothing was passed on: whether the person’s words approve this could not be checked just now. Try once more; if it fails again, tell the person so, and that they can answer in the task:';

/** Whether this post has words of that person: what they write may change what they said before. */
const wrote = ({ by, userId }: ChatPost, speaker: string): boolean => by === 'person' && userId === speaker;

type Spoken = NonNullable<TurnScope['said']>;
/** What a call was about: pull requests, something else of its task, and the question it was to answer. */
type About = { merge: readonly string[]; rest: boolean; answering: string | undefined };

/** A permission the words are said to give. `no`: why they do not. `ofMerge`: it is for a merge that is approved with it. */
type NamedPermission = {
  id: string;
  name: string;
  /** What the second reading gets of one they have not seen whole. */
  reads?: string;
  no?: string;
  /** When it came up. */
  at?: number;
  /** From when they could know of it here. */
  from?: number;
  ofMerge?: true;
  quote?: string;
};

interface ApprovalArgs {
  task: string;
  merge?: string[];
  deploy?: string[];
  permissions?: string[];
  other?: string[];
  choice?: string;
  after?: string[];
  context?: string;
}

/** A task as the second reading knows it: by its title and the number that links to it in a post have. */
const called = ({ taskId, title, request }: ProjectTaskView): string =>
  `“${title || request}” (#task=${encodeURIComponent(taskId)})`;
/** A question in short, with the answer that was picked. */
const asked = (question: string, choice: string | undefined): string =>
  [question.split('\n')[0].slice(0, ASKED_MAX), choice].filter(Boolean).join(' → ');
/** A post names a task by its link (`withTaskLinks`). */
export const namesTask = (text: string, taskId: string): boolean =>
  text.includes(`#task=${encodeURIComponent(taskId)})`);
/** What a memory item the chat saved names as its source. */
export const CHAT_SOURCE = 'chat';
