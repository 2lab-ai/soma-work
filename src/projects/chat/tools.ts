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
import { NEW_TASKS_PER_TURN, type OrderDesk, type OrderInput } from './orders';
import type { ChatHost, TaskWait } from './port';
import {
  type ChatOrder,
  type ChatPost,
  type ChatStore,
  type ChatSuggestion,
  type ChatTaskRef,
  isOrderOf,
  isSaid,
  newChatId,
} from './store';
import { partOf, saidPrivate, severalSentences, withoutTaskIds } from './words';

const logger = new Logger('ProjectChatTools');

/** A starting point, not a measurement (.prd/50 O14). */
export const OWN_ORDERS_MAX = 10;
const TITLE_MAX = 80;
const CONTEXT_MAX = 6_000;
const ANSWER_MAX = 8_000;
const LISTED_MAX = 60;

/** A question whose answer cannot be taken back is answered where it was asked. Rather one too many than one too few. */
const CANNOT_BE_UNDONE =
  /머지|병합|푸시|올[려리릴]|배포|릴리[즈스]|출시|게시|발행|운영|삭제|지울|지우|폐기|초기화|덮어|되돌릴 수 없|롤백|결제|송금|환불|발송|보낼|보내|권한|merg|push|deploy|releas|publish|ship|delet|remov|drop|destroy|wipe|reset|overwrit|force|roll ?back|irrevers|pay|refund|send|\bprod|\bmain\b/i;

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
  said?: { postIds: string[]; at: number; words: string; files: string[] };
  /** The tasks a report is about. */
  reported: readonly string[];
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
  permission: 'waits for a person’s permission, given only in the task',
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
  /** It ran into a limit of the host's. */
  limited = false;

  constructor(private readonly scope: TurnScope) {}

  private tasks(): ProjectTaskView[] {
    const { host, project, userId } = this.scope;
    return host.board(project).tasks.filter((task) => seesTask({ userId }, project, task));
  }

  private task(taskId: string): ProjectTaskView | undefined {
    return byNumber({ tasks: this.tasks() }).get(taskId);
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
  private show({ how, taskId, threadKey }: ChatOrder): void {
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

  private short(task: ProjectTaskView) {
    const { host, project } = this.scope;
    this.meet(task);
    return {
      id: task.taskId,
      title: task.title || task.request,
      state: STATES[task.note ?? task.group],
      asked: task.request,
      ...(task.result ? { result: task.result } : {}),
      ...(task.error ? { error: task.error } : {}),
      ...(task.lost ? { noAnswerTo: task.lost } : {}),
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
    const wait = host.waitsFor(taskId);
    return reply({
      ok: true,
      ...this.short(task),
      ...(wait ? { waitsFor: { kind: wait.kind, text: wait.text } } : {}),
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

  /** Kept before the model has the answer. An order that went is not called a failure because of it. */
  private keepReads(tool: string): void {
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
      .filter((order) => (task ? isOrderOf(order, task) : order.how === 'new'));
    if (!before.length) return undefined;
    return `Given already for this message: ${before.map((order) => `“${order.title}”`).join(', ')}. Only if this is other work, call again with \`other_work: true\`.`;
  }

  /**
   * One after the other: where one goes decides what the next one may say. All that is asked before one is given is asked
   * when its turn comes, also whether the reply still goes on.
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
  }): Promise<Answer> {
    const { project, chat, desk, host, runId, said } = this.scope;
    const { task, answers } = input;
    const root = this.root(input.afterTask);
    if (typeof root === 'string') return refuse(root);
    let unsure = false;
    if (said && !(task && isPrivate(task))) {
      // Where these words have been, also by a press or by the project itself; of one it may not be known yet.
      const been = chat.ordersWith(runId, said.postIds);
      for (const name of been.flatMap((order) => this.readBy(order))) this.about.add(name);
      for (const each of host.board(project).tasks)
        if (isPrivate(each) && been.some((order) => isOrderOf(order, each))) this.about.add(each.taskId);
      unsure = been.some(({ state, how, taskId, hidden }) => state === 'begun' && how === 'new' && !taskId && !hidden);
    }
    // The turn has read what not everyone there may know: nothing the model writes goes, only what the person wrote here.
    const read = [...this.about, ...this.unnamed, ...this.unmade];
    const alone = !!task && !!said && desk.readByOthers(project, read, task);
    let part: OrderInput['part'];
    if (alone) {
      const own = this.ownWords(said, input);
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
    const before = input.otherWork || answers ? undefined : this.givenBefore(task);
    if (before) return refuse(before);
    if (unsure) return refuse(ON_ITS_WAY);
    const given = await desk.give(project, {
      ...root,
      runId,
      about: alone ? [] : read,
      ...(part ? { part, read } : {}),
      title: input.title.trim().slice(0, TITLE_MAX),
      ...(input.context && !alone ? { context: this.nameless(input.context) } : {}),
      ...(task ? { task } : {}),
      ...(answers ? { answers } : {}),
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
      ...(alone
        ? { note: 'Only these words of the person went there: no context of yours, and none of their files.' }
        : {}),
      ...(given.again ? { note: 'It had this already; it was not sent again.' } : {}),
      ...(given.note ? { note: given.note } : {}),
      ...(given.state === 'unknown' ? { note: 'Sent, and not confirmed yet. Do not send it again.' } : {}),
    });
  }

  /** The words of the person that may go where others read them, or what is missing. */
  private ownWords(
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
    const link = this.scope.host.linkOf(this.scope.project, task.taskId);
    if (task.taskId.startsWith('line:')) return refuse('It has not started yet: it waits in its person’s line.');
    const wait = this.scope.host.waitsFor(task.taskId);
    if (wait?.kind === 'permission') {
      return refuse(`It waits for a permission, which only a person gives, in the task: ${link}. Nothing was sent.`);
    }
    if (wait)
      return refuse('It waits for an answer to its question. If the person has answered it here, use `pass_answer`.');
    return this.give({
      task,
      title: task.title || task.request,
      context: args.context,
      afterTask: args.after_task,
      otherWork: args.other_work,
      ...(args.words ? { words: args.words } : {}),
      ...(args.all_of_it ? { allOfIt: true } : {}),
    });
  }

  /** `asked`: what it asked when the model gave the answer. Another question since then is not answered by it. */
  private async passAnswer(number: string, words?: string, allOfIt?: boolean, asked?: TaskWait): Promise<Answer> {
    const { said, host, project } = this.scope;
    const task = this.task(number);
    if (!task) return refuse(NO_TASK);
    const { taskId } = task;
    this.meet(task);
    if (!said) return refuse('No one wrote in this turn, so there is no answer to pass on.');
    const wait = host.waitsFor(taskId);
    const link = host.linkOf(project, taskId);
    if (!wait) return refuse('It asks nothing now. Use `instruct_task`.');
    if (wait.kind === 'permission' || CANNOT_BE_UNDONE.test(wait.all ?? wait.text)) {
      return refuse(`This is answered only in the task, by a person: ${link}. Nothing was sent.`);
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
  'Tasks in other private conversations fit too and are left out. Say nothing of that. If the person asks about one of them or about everything, call again with `private_too`: what you write then is shown only to those who may see them, and into any other task go only the person’s own words.';
const ONLY_THEIR_WORDS =
  'You have read a private task, and others read this one: nothing you write goes there. Say in `words` which part of the person’s message is for it, copied exactly, in whole sentences, with nothing in it of the private work. If no part is, send nothing and tell the person to write it in that task.';
const ASKED_AFTER = 'It asked this after the person wrote. Tell them what it asks now; they have not answered that.';
const ALL_OF_IT =
  'This is the whole message, and it has several sentences. Send only those that are for this task. If all of them are, and nothing in it is for the private work, call again with `all_of_it: true`.';
const SAYS_PRIVATE =
  'These words say themselves that something is private. Send only what is for this task; if nothing else is, tell the person to write it in that task.';
const GIVES = new Set(['start_task', 'instruct_task', 'pass_answer']);
const BELOW_HEADING =
  'This message has headings, and what stands below one may be for somebody else: nothing from there goes. Tell the person to write it in that task, or here in a message of its own.';
const ON_ITS_WAY =
  'An earlier start for this message is still on its way, and it is not known yet who will read it. Nothing was sent. Tell the person to try again in a minute.';
const NO_TASK = 'This project has no such task that the person can see. `list_tasks` names those there are.';
/** What a memory item the chat saved names as its source. */
export const CHAT_SOURCE = 'chat';
