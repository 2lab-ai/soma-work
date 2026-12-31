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
import {
  APPROVAL_LASTS_MS,
  leaveToMerge,
  mayMerge,
  mergedIn,
  ownWords,
  prKey,
  prUrl,
  saysWord,
  sentencesOf,
} from './approvals';
import { mayNow, NEW_TASKS_PER_TURN, type OrderDesk, type OrderInput, pullRequestStates } from './orders';
import type { ChatHost } from './port';
import { type Decision, type Exchange, type Operation, Readings } from './reader';
import {
  approvedThings,
  type ChatApproval,
  type ChatAsked,
  type ChatOrder,
  type ChatPost,
  type ChatStore,
  type ChatSuggestion,
  type ChatTaskRef,
  isOrderOf,
  isSaid,
  newChatId,
  permissionsAsked,
} from './store';
import { withoutTaskIds } from './words';

const logger = new Logger('ProjectChatTools');

/** A starting point, not a measurement (.prd/50 O14). */
export const OWN_ORDERS_MAX = 10;
const TITLE_MAX = 80;
const CONTEXT_MAX = 6_000;
const ANSWER_MAX = 8_000;
const LISTED_MAX = 60;
const ASKED_MAX = 300;
/** How far before a person's message what it means can be: this long, up to this many of their own posts, and posts. */
const LOOKED_BACK_MS = 24 * 60 * 60_000;
const LOOKED_BACK_OWN = 3;
const LOOKED_BACK_POSTS = 12;
const READ_BACK_MAX = 4_000;
/** The other things that are open, as the second reading gets them. */
const OPEN_MAX = 60;

/** A question whose answer cannot be taken back takes an approval. Rather one too many than one too few. */
const CANNOT_BE_UNDONE =
  /머지|병합|푸시|올[려리릴]|배포|릴리[즈스]|출시|게시|발행|운영|삭제|지울|지우|지워|폐기|초기화|덮어|되돌릴 수 없|롤백|결제|송금|환불|발송|보낼|보내|권한|merg|push|deploy|releas|publish|ship|delet|remov|drop|destroy|wipe|reset|overwrit|force|roll ?back|irrevers|pay|refund|send|\bprod|\bmain\b/i;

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

/** Where the words of an order come from, and on whose account it runs. */
type Root = Pick<OrderInput, 'rootPostId' | 'words' | 'userId' | 'lang' | 'letInBy' | 'files' | 'own'>;

export class TurnTools {
  /** The private tasks whose content the turn has read: who may not see one does not see what comes of the turn. */
  readonly about = new Set<string>();
  /**
   * New tasks in a private conversation that nobody can look up: not made after all, or not on the board yet. The post is
   * not for everyone either, but nothing was read of them that an order could carry elsewhere.
   */
  readonly unnamed = new Set<string>();
  /** The tasks it met: only these become links. */
  readonly met = new Set<string>();
  readonly refs: ChatTaskRef[] = [];
  readonly suggestions: ChatSuggestion[] = [];
  /** What the tasks it met wait for: whoever reads its post is told of that of the tasks it names. */
  readonly asked: ChatAsked[] = [];
  /** It ran into a limit of the host's. */
  limited = false;
  /** What the person's words were read as, by someone who knows only them. */
  readonly readings: Readings;
  /** Approvals go one after the other: of two at once each would see the other's as not given. */
  private passing: Promise<unknown> = Promise.resolve();

  constructor(private readonly scope: TurnScope) {
    const { host, project, userId, signal } = scope;
    this.readings = new Readings((question) => host.ask(project, userId, { ...question, signal }));
  }

  private tasks(): ProjectTaskView[] {
    const { host, project, userId } = this.scope;
    return host.board(project).tasks.filter((task) => seesTask({ userId }, project, task));
  }

  private task(taskId: string): ProjectTaskView | undefined {
    return byNumber({ tasks: this.tasks() }).get(taskId);
  }

  /** What an earlier run of this turn gave, or of the same words: the turn is told of it, and its post shows it. */
  recall(order: ChatOrder): void {
    for (const name of order.about ?? []) this.about.add(name);
    const task = this.scope.host.board(this.scope.project).tasks.find((each) => isOrderOf(order, each));
    if (task) this.meet(task);
    else if (order.hidden) this.unnamed.add(order.threadKey ?? order.id);
    if (order.runId.startsWith(`${this.scope.turnId}#`)) this.show(order);
  }

  /** The task an order went to is under the turn's post, once. */
  private show({ how: went, state, approval, taskId, threadKey }: ChatOrder): void {
    this.showTask({ how: state === 'held' ? 'held' : approval ? 'approved' : went, taskId, threadKey });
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
    const wait = this.scope.host.waitsFor(taskId);
    for (const { id, text } of wait ? [wait, ...(wait.more ?? [])] : []) {
      const known = this.asked.some((each) => each.id === id && each.taskId === taskId);
      if (!wait || known) continue;
      const { kind, card } = wait;
      this.asked.push({ id, taskId, kind, text: text.slice(0, ASKED_MAX), ...(card ? { card } : {}) });
    }
    return wait;
  }

  private short(task: ProjectTaskView) {
    const { chat, host, project } = this.scope;
    this.meet(task);
    const wait = this.waits(task);
    const permissions = wait?.kind === 'permission' ? [wait, ...(wait.more ?? [])] : [];
    const held = chat.heldOrders().find((order) => isOrderOf(order, task));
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
    const wait = this.waits(task);
    return reply({
      ok: true,
      ...this.short(task),
      ...(wait?.kind === 'question' ? { waitsFor: { kind: wait.kind, text: wait.text } } : {}),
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
    const { rootPostId, words, files, lang } = order;
    return { rootPostId, words, userId: order.userId, files, own: true, ...(lang ? { lang } : {}) };
  }

  /** What was given for the same words by a run of this turn that did not come to its end. */
  private givenBefore(task: ProjectTaskView | undefined): string | undefined {
    const { chat, runId, turnId, said } = this.scope;
    const before = chat
      .ordersFor(turnId, runId, said?.postIds ?? [])
      .filter((order) => (task ? isOrderOf(order, task) : order.how === 'new'));
    if (!before.length) return undefined;
    return `Given already for this message: ${before.map((order) => `“${order.title}”`).join(', ')}. Only if this is other work, call again with \`other_work: true\`.`;
  }

  private async give(input: {
    task?: ProjectTaskView;
    title: string;
    context?: string;
    afterTask?: string;
    otherWork?: boolean;
    answers?: string;
    approval?: ChatApproval;
    takenBack?: OrderInput['takenBack'];
    stands?: () => boolean;
    fresh?: () => boolean;
  }): Promise<Answer> {
    const { project, desk, host, runId } = this.scope;
    const { task, answers, approval, takenBack } = input;
    const root = this.root(input.afterTask);
    if (typeof root === 'string') return refuse(root);
    const vault = projectVault();
    if (!vault.mayInstruct(project, root.userId, task?.taskId) && !root.letInBy) {
      return refuse(
        `${host.nameOf(root.userId)}, whose words this comes from, may not instruct ${task ? 'this task' : 'the project'} now. Use \`suggest_tasks\`.`,
      );
    }
    const before = input.otherWork || answers || approval || takenBack ? undefined : this.givenBefore(task);
    if (before) return refuse(before);
    const alone = approval ?? takenBack;
    const given = await desk.give(project, {
      ...root,
      runId,
      about: alone && this.isTheirsAlone(alone, input.context) ? [] : this.about,
      title: input.title.trim().slice(0, TITLE_MAX),
      ...(input.context ? { context: this.nameless(input.context) } : {}),
      ...(task ? { task } : {}),
      ...(answers ? { answers } : {}),
      ...(approval ? { approval } : {}),
      ...(takenBack ? { takenBack } : {}),
      ...(input.stands ? { stands: input.stands } : {}),
      ...(input.fresh ? { fresh: input.fresh } : {}),
    });
    if (given.about) {
      const known = byNumber(host.board(project)).has(given.about);
      (known ? this.about : this.unnamed).add(given.about);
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

  private async instruct(args: {
    task: string;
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
        `It waits for a yes to ${wait.text}. If the person gives it, use \`pass_approval\`; else ask them.`,
      );
    }
    const given = await this.give({
      task,
      title: task.title || task.request,
      context: args.context,
      afterTask: args.after_task,
      otherWork: args.other_work,
    });
    if (!wait || given.isError) return given;
    const note = `It has the words and reads them once it goes on: it still waits to be permitted “${wait.text}”. Ask the person for that.`;
    return reply({ ...JSON.parse(given.text), note });
  }

  // ── Approvals ──

  private oneByOne(run: () => Promise<Answer>): Promise<Answer> {
    const answer = this.passing.then(run, run);
    this.passing = answer;
    return answer;
  }

  /** Whether the one who speaks may approve in a task by themself: being let in for one message is no such right. */
  private mayApprove(taskId: string): boolean {
    const { project, userId, letInBy } = this.scope;
    return mayNow(project.id, userId, letInBy ? undefined : taskId);
  }

  /** The posts of the last day that this person has seen before the message of this turn, the oldest first. */
  private seenBefore({ postIds }: Spoken): ChatPost[] {
    const { chat } = this.scope;
    const { posts } = chat.read();
    const now = posts.findIndex((post) => post.id === postIds[0]);
    return this.visiblePosts(posts.slice(0, Math.max(now, 0))).filter(({ at }) => chat.now() - at <= LOOKED_BACK_MS);
  }

  /** What was said here before the message of this turn, as far as it can tell what the message means. */
  private exchange(said: Spoken): Exchange['earlier'] {
    const { userId } = this.scope;
    const seen = this.seenBefore(said);
    const own = seen.flatMap((post, at) => (post.by === 'person' && post.userId === userId ? [at] : []));
    const titles = byNumber({ tasks: this.tasks() });
    return seen
      .slice(own[Math.max(own.length - LOOKED_BACK_OWN, 0)] ?? 0)
      .slice(-LOOKED_BACK_POSTS)
      .map((post) => {
        const by = post.by === 'project' ? 'assistant' : post.userId === userId ? 'person' : 'someone else';
        // What the second reading says comes back to this turn, and it is not to hear of a private task that way.
        if (post.about?.some((name) => !this.about.has(name))) return { by, text: '(about a private task)' };
        // The page shows these under the post.
        const asked = permissionsAsked(post).flatMap(({ taskId, name }) => {
          const task = titles.get(taskId);
          return task ? [`[${called(task)} waits to be permitted: ${name}]`] : [];
        });
        const text = post.by === 'project' ? post.text : ownWords(post.text).text;
        return { by, text: [text.trim().slice(0, READ_BACK_MAX), ...asked].join('\n') };
      });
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
          ? [wait.kind === 'question' ? 'asks a question' : `waits to be permitted: ${wait.text}`]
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
  private sentences({ posts }: Spoken): { text: string; at: number; next?: true }[] {
    const since = this.scope.chat
      .read()
      .posts.filter(({ state, userId }) => state === 'queued' && userId === this.scope.userId)
      .map(({ text, at }) => ({ text, at, next: true as const }));
    return [...posts, ...since].flatMap(({ text, ...each }) =>
      sentencesOf(ownWords(text).text).map((sentence) => ({ ...each, text: sentence })),
    );
  }

  /**
   * Whether the person told to do each of these, as another turn reads their words that knows nothing of what tasks
   * wrote (`reader.ts`). Throws when that cannot be had: then nothing is approved.
   */
  private async read(said: Spoken, earlier: Exchange['earlier'], operations: readonly Operation[]) {
    let sentences: ReturnType<TurnTools['sentences']>;
    let decisions: Decision[] = [];
    do {
      sentences = this.sentences(said);
      const message = sentences.map(({ text }) => text);
      const open = this.open([...message, ...earlier.map(({ text }) => text)].join('\n'));
      if (operations.length) decisions = await this.readings.of({ message, earlier, open }, operations);
    } while (this.sentences(said).length !== sentences.length);
    // What only their next message says is for the turn that answers it.
    const read = decisions.map(
      (one): Decision =>
        one.yes && one.says.every((n) => sentences[n].next) ? { ...one, yes: false, why: SAID_NEXT } : one,
    );
    return { read, sentences };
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

  /** The pull requests that come before: those that are still to be merged, and those that are; or why it cannot wait. */
  private before(task: ProjectTaskView, urls: readonly string[]): { open: string[]; merged: string[] } | string {
    const before = { open: new Map<string, string>(), merged: new Map<string, string>() };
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
      if (state === 'closed')
        return `${url} was closed without a merge, so nothing can come after it. Tell the person.`;
      before[state === 'merged' ? 'merged' : 'open'].set(key, prUrl(its(tasks[0])?.url ?? '') ?? url);
    }
    const inOrder = (some: Map<string, string>) => [...some.keys()].sort().map((key) => some.get(key) as string);
    return { open: inOrder(before.open), merged: inOrder(before.merged) };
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
    // As the last post that told of it had it.
    const told = this.seenBefore(said)
      .flatMap(permissionsAsked)
      .filter(({ taskId }) => taskId === task.taskId)
      .reverse();
    return [...new Set(ids)].map((id) => {
      const permit = permits.find((each) => each.id === id);
      if (!permit) return { id, name: id, no: GONE };
      const { by, at, text, call, advisedAgainst } = permit;
      const shown = told.find((each) => each.id === id);
      // Of the call itself, which may hold a secret, only which pull requests it merges.
      const merged = call && mergedIn(call);
      const does = merged
        ? ` (it merges ${merged.join(', ')})`
        : call && mayMerge(call)
          ? ' (it may merge something)'
          : '';
      const name = `${shown?.name ?? text}${does}`;
      const no = (why: string): NamedPermission => ({ id, name, no: why });
      if (by && by !== userId) return no(`only ${host.nameOf(by)} may give it`);
      if (advisedAgainst) return no('the bot’s own look at it says no, so it is read and answered in the task');
      // One and the same thing: it is given with the merge, or not.
      if (merged?.every((key) => approved.has(key))) return { id, name, ofMerge: true };
      if (at !== undefined && at > said.at) return no('it came after the person wrote');
      return shown ? { id, name } : no('the person has not been told of it here before they wrote');
    });
  }

  private async passApproval(args: ApprovalArgs): Promise<Answer> {
    const { said, host, project, chat, userId, signal } = this.scope;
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
    const wait = this.waits(task);
    const question = wait?.kind === 'question' ? wait : undefined;
    const { choice, context, deploy: places = [], other = [] } = args;
    if (choice && !question?.choices?.includes(choice)) {
      return refuse(
        question?.choices?.length ? `\`choice\` is one of: ${question.choices.join(' | ')}` : 'It offers no answers.',
      );
    }
    const merges = this.merges(task, words, args.merge ?? []);
    if (typeof merges === 'string') return refuse(merges);
    const earlier = this.exchange(said);
    const spoken = [words, ...earlier.map(({ text }) => text)].join('\n');
    const unsaid = places.find((place) => !saysWord(spoken, place));
    if (unsaid !== undefined) return refuse(`Nobody has spoken of “${unsaid}” here. Ask the person where.`);
    const before = this.before(task, args.after ?? []);
    if (typeof before === 'string') return refuse(before);

    // What an earlier run of this turn, or an earlier call, has passed on of the same words is not given again.
    const given = chat
      .read()
      .orders.filter(
        ({ approval, state, rootPostId, ...order }) =>
          approval &&
          !approval.over &&
          state !== 'refused' &&
          said.postIds.includes(rootPostId) &&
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
    const onceMerged = [...before.open, ...before.merged.map((url) => `${url} (merged already)`)];
    const order = JSON.stringify([before.open.map(prKey), before.merged.map(prKey)]);
    const operation = (kind: Operation['kind'], what: string, id = what): Operation => ({
      id: `${taskId} ${kind} ${id} ${kind === 'permission' ? '' : order}`,
      kind,
      task: called(task),
      what,
      ...(onceMerged.length && kind !== 'permission' ? { onceMerged } : {}),
    });
    const wanted = [
      ...merge.map((url) => operation('merge', url, prKey(url))),
      ...deploy.map((place) => operation('deploy', place)),
      ...others.map((what) => operation('other', what)),
      ...(question && answers
        ? [
            operation(
              'answer',
              `${question.text}\n→ ${choice ?? '(the message itself, word for word)'}`,
              JSON.stringify([answers, choice]),
            ),
          ]
        : []),
    ];
    const asks = permissions.filter(({ no, ofMerge }) => !no && !ofMerge);
    const { shuts } = chat;
    let read: Decision[];
    let sentences: ReturnType<TurnTools['sentences']>;
    try {
      const all = [...wanted, ...asks.map(({ id, name }) => operation('permission', name, id))];
      ({ read, sentences } = await this.read(said, earlier, all));
    } catch (error) {
      logger.warn('What a person approves could not be read', { projectId: project.id, taskId, error });
      return refuse(`${UNREAD} ${host.linkOf(project, taskId)}`);
    }
    const yeses = read.slice(0, wanted.length);
    const wrong = wanted.flatMap(({ kind, what }, n) => (yeses[n].yes ? [] : [`${kind} ${what}: ${yeses[n].why}`]));
    if (wrong.length) return refuse(`${NOT_SAID}\n${wrong.join('\n')}`);
    const stands = () => !signal.aborted && chat.shuts === shuts && this.mayApprove(taskId);
    const upToDate = () => this.sentences(said).length === sentences.length;
    // The sentences that go on record are those the reading went by, and an approval is as old as they are.
    const inOrder = (some: readonly Decision[]) =>
      [...new Set(some.flatMap(({ says }) => says))].sort((a, b) => a - b).map((n) => sentences[n]);
    const quote = (some: readonly Decision[]) =>
      inOrder(some)
        .map(({ text }) => text)
        .join(' ');
    const at = Math.min(...inOrder(yeses).map((sentence) => sentence.at));
    if (answers && question?.at !== undefined && question.at > at) return refuse(ASKED_LATER);
    // A turn the bot died in is run again, however long it was down.
    if (inOrder(read).some((sentence) => chat.now() - sentence.at > APPROVAL_LASTS_MS)) return refuse(LONG_AGO);

    // Both found it. From here on it is what was read, and no more, whatever else was in the call.
    const names = [...merge, ...deploy, ...others, ...(question ? [asked(question.text, choice)] : [])];
    const conditions = yeses.flatMap(({ onlyIf }, n) => (onlyIf ? [[names[n], onlyIf]] : []));
    const approval: ChatApproval = {
      quote: quote(yeses),
      at,
      ...(answers && question ? { answer: asked(question.text, choice) } : {}),
      ...(merge.length ? { merge } : {}),
      ...(deploy.length ? { deploy } : {}),
      ...(others.length ? { other: others } : {}),
      ...(choice ? { choice } : {}),
      ...(conditions.length ? { onlyIf: Object.fromEntries(conditions) } : {}),
      ...(before.open.length ? { after: before.open } : {}),
    };
    asks.forEach((ask, n) => {
      const one = read[wanted.length + n];
      if (!one.yes) ask.no = one.why;
      else if (one.onlyIf) ask.no = `they allow it only on a condition: ${one.onlyIf}`;
      else ask.quote = quote([one]);
    });
    if (!stands()) return refuse(STOPPED);
    // What they say now takes the place of what they said before, whatever becomes of it on its way.
    const keys = new Set(merge.map(prKey));
    const replaced = chat.retract((order, thing) => {
      if (keys.has(prKey(thing)) && prKey(thing)) return true;
      if (!isOrderOf(order, task)) return false;
      if (thing === order.approval?.answer) return !!answers && order.answers === answers;
      return [...deploy, ...others].includes(thing);
    });
    const sent = wanted.length
      ? await this.give({
          task,
          title: task.title || task.request,
          approval,
          stands,
          fresh: upToDate,
          ...(context ? { context } : {}),
          ...(answers ? { answers } : {}),
        })
      : undefined;
    // It goes by what it was told before until it hears that this has to wait now, or that nothing of it stands.
    const told =
      replaced.length && (sent?.isError || before.open.length)
        ? await this.tellTakenBack(task, replaced, sent?.isError ? [] : before.open)
        : {};
    if (sent?.isError) return refuse([JSON.parse(sent.text).why, ...Object.values(told)].join(' '));
    const { permitted, stillWaits } =
      wait?.kind === 'permission' || permissions.length
        ? await this.permit(task, permissions, merges, () => stands() && upToDate())
        : { permitted: [], stillWaits: [] };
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
    const { host, chat, userId } = this.scope;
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
      let why = `if they mean this too, call again with \`permissions: ["${id}"]\``;
      if (one?.no) why = one.no;
      else if (now === 'held') why = 'it is for a merge that waits for another one first';
      else if (byName) quote = one.quote;
      else if (now === 'condition') why = ON_A_CONDITION;
      else if (now && !(call && mergedIn(call)?.every((key) => approved.has(key)))) why = APPROVED_BEFORE;
      else if (now && now.userId === userId && by === userId && !advisedAgainst) quote = now.quote;
      if (quote !== undefined) {
        const due = () => (byName ? leave() !== 'held' : typeof leave() === 'object');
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

  /** A task that was told of an approval hears that it does not stand any more. What the chat's model is to know of that. */
  private async tellTakenBack(task: ProjectTaskView, things: readonly string[], after: readonly string[] = []) {
    if (task.over || !task.sessionKey) return {};
    const told = await this.give({ task, title: task.title || task.request, takenBack: { things, after } });
    const { why, unconfirmed } = JSON.parse(told.text);
    if (told.isError) return { notTold: `The task has the earlier approval and could not be told: ${why} Say so.` };
    if (unconfirmed) {
      return {
        notTold:
          'The task has the earlier approval. It is not sure yet that it heard that this does not stand. Say so.',
      };
    }
    return { told: 'The task was told that the earlier approval does not stand. Do not tell it again.' };
  }

  /**
   * What is taken back is taken back when in doubt: a yes too few costs a question. So only what the second reading finds
   * they did not take back still stands.
   */
  private async withdrawApproval(number: string): Promise<Answer> {
    const { said, chat, project } = this.scope;
    const task = this.task(number);
    if (!task) return refuse(NO_TASK);
    this.meet(task);
    if (!said) return refuse('No one wrote in this turn, so no one took anything back.');
    if (!this.mayApprove(task.taskId)) return refuse('They may not decide for this task.');
    const states = pullRequestStates([task]);
    const young = chat
      .read()
      .orders.flatMap(({ approval, state, ...order }) =>
        approval && !approval.over && state !== 'refused' && isOrderOf(order, task) ? [approval] : [],
      );
    const open = [
      ...new Set(young.filter(({ at }) => chat.now() - at <= APPROVAL_LASTS_MS).flatMap(approvedThings)),
    ].filter((thing) => states.get(prKey(thing) ?? '') !== 'merged');
    if (!open.length) return refuse('No approval from here is open for it. Tell the task with `instruct_task`.');
    const operations = open.map(
      (thing): Operation => ({
        id: `${task.taskId} withdraw ${prKey(thing) ?? thing}`,
        kind: 'withdraw',
        task: called(task),
        what: `take back what they approved: ${thing}`,
      }),
    );
    const reading = await this.read(said, this.exchange(said), operations).catch((error): undefined => {
      logger.warn('Whether an approval was taken back could not be read', { projectId: project.id, error });
      return undefined;
    });
    const read = reading?.read;
    const taken = open.filter((_thing, n) => !read || read[n].yes);
    if (!taken.length) return refuse(`Nothing was taken back: ${read?.[0].why} Ask the person if you are not sure.`);
    const told = chat.retract((order, thing) => isOrderOf(order, task) && taken.includes(thing));
    return reply({
      ok: true,
      tookBack: taken,
      ...(taken.length < open.length ? { stillApproved: open.filter((thing) => !taken.includes(thing)) } : {}),
      ...(told.length ? await this.tellTakenBack(task, told) : {}),
      note: 'Say what was taken back.',
    });
  }

  private async passAnswer(number: string): Promise<Answer> {
    const { said } = this.scope;
    const task = this.task(number);
    if (!task) return refuse(NO_TASK);
    this.meet(task);
    if (!said) return refuse('No one wrote in this turn, so there is no answer to pass on.');
    const wait = this.waits(task);
    if (!wait) return refuse('It asks nothing now. Use `instruct_task`.');
    if (wait.kind === 'permission' || CANNOT_BE_UNDONE.test(wait.text)) return refuse(TAKES_APPROVAL);
    if (wait.at !== undefined && wait.at > said.at) return refuse(ASKED_LATER);
    return this.give({ task, title: task.title || task.request, answers: wait.id });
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
          return await run(args as z.infer<z.ZodObject<T>>);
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
        'One task: its state, its last whole answer, what was last said to it and by whom, what it waits for.',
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
          this.give({
            title: args.title,
            context: args.context,
            afterTask: args.after_task,
            otherWork: args.other_work,
          }),
      ),
      define(
        'instruct_task',
        'Go on in a task that is there, running, resting or over. One that is over is opened again.',
        { task: z.string(), context, after_task: afterTask, other_work: otherWork },
        (args) => this.instruct(args),
      ),
      define(
        'pass_answer',
        'Send what the person wrote here, word for word, as the answer to the question a task asks now.',
        { task: z.string() },
        ({ task }) => this.passAnswer(task),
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
            .describe('Pull requests of other tasks that are to be merged first, by address. The host waits for them.'),
          context: z
            .string()
            .max(CONTEXT_MAX)
            .optional()
            .describe('Only what the task cannot know. The words and the approval go along by themselves.'),
        },
        (args) => this.oneByOne(() => this.passApproval(args)),
      ),
      define(
        'withdraw_approval',
        'The person takes back what they approved here for a task, all or some of it: what is held does not go, no later permission is given on it, and a task that has it is told.',
        { task: z.string() },
        ({ task }) => this.oneByOne(() => this.withdrawApproval(task)),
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

const LEFT_OUT =
  'Tasks in other private conversations fit too and are left out. Say nothing of that. If the person asks about one of them or about everything, call again with `private_too`: what you write then is shown only to those who may see them, and you can instruct only there.';
const NO_TASK = 'This project has no such task that the person can see. `list_tasks` names those there are.';
const NOT_STARTED = 'It has not started yet: it waits in its person’s line.';
const ASKS =
  'It waits for an answer to its question. If the person has answered it here, use `pass_answer`, or `pass_approval` for one about a merge, a deployment or the like.';
const TAKES_APPROVAL =
  'This takes an approval. If the person gives it in this message, use `pass_approval`; else tell them what it asks.';
const ASKED_LATER = 'It asked this after the person wrote. Tell them what it asks now; they have not answered that.';
const LONG_AGO = 'They wrote this more than a day ago, and much may have changed: ask whether it still holds.';
const NOT_THEIR_WORDS =
  'It cannot be told which words of this message are the person’s own: it only quotes, or has a block of code without an end. Ask them; one word is enough.';
const GONE = 'it waits for no such permission any more';
const SAID_NEXT = 'it is said only in the message they have written since, which is answered next';
const STOPPED = 'This was stopped meanwhile.';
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

type Spoken = NonNullable<TurnScope['said']>;
/** A permission the words are said to give. `no`: why they do not. `ofMerge`: it is for a merge that is approved with it. */
type NamedPermission = { id: string; name: string; no?: string; ofMerge?: true; quote?: string };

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
