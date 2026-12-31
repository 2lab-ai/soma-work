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
import { doAct, readPart } from './act-desk';
import { ACT_NAMES, type ActArgs, type ActName, actOf, actsText, PART_NAMES, PARTS, type PartName } from './acts';
import { deedsOfQuestion } from './leave';
import { NEW_TASKS_PER_TURN, type OrderDesk, type OrderInput } from './orders';
import type { ChatHost } from './port';
import { answerRequest, groundOf, isAnswerTo, requestText } from './requests';
import {
  type ChatAct,
  type ChatOrder,
  type ChatPost,
  type ChatResult,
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
const RESULTS_MAX = 8;
const OUTSIDE_MAX = 100;
const BECAUSE_MAX = 300;
/** The most tasks of one act. */
const ACT_TASKS_MAX = 100;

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
}

type Answer = { text: string; isError?: true };
const reply = (value: unknown): Answer => ({ text: JSON.stringify(value) });
const refuse = (why: string): Answer => ({ text: JSON.stringify({ ok: false, why }), isError: true });

const STATES: Record<TaskNote | TaskGroup, string> = {
  question: 'waits for an answer to its question',
  permission: 'waits for a permission',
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

/** Where the words of an order come from, and on whose account it runs. */
type Root = Pick<OrderInput, 'rootPostId' | 'words' | 'userId' | 'lang' | 'letInBy' | 'files' | 'own'>;

export class TurnTools {
  /** The private tasks whose content the turn has read: who may not see one does not see what comes of the turn. */
  readonly about = new Set<string>();
  /**
   * New tasks in a private conversation that nobody can look up: not made after all, or not on the board yet. The post is
   * not for everyone either, and into a task elsewhere go only the person's words that are for it.
   */
  readonly unnamed = new Set<string>();
  /** … and those this turn tried in vain: its post is not for everyone, but nothing of the message is there. */
  readonly unmade = new Set<string>();
  /** The tasks it met: only these become links. */
  readonly met = new Set<string>();
  readonly refs: ChatTaskRef[] = [];
  readonly suggestions: ChatSuggestion[] = [];
  /** The requests it answered, by their waits (`ChatEvent.id`). */
  readonly decided = new Set<string>();
  readonly results: ChatResult[] = [];
  /** What it did with tasks, and what it offers. An earlier try of the turn is in it. */
  readonly acts: ChatAct[];
  /** It ran into a limit of the host's. */
  limited = false;

  constructor(private readonly scope: TurnScope) {
    this.acts = [...(scope.chat.read().turn?.acts ?? [])];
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
    for (const name of [...(order.about ?? []), ...(order.read ?? [])]) this.about.add(name);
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
    const wait = await this.request(task);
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
    answer: string;
    because: string;
    their_words?: string;
  }): Promise<Answer> {
    const task = this.task(args.task);
    if (!task) return refuse(NO_TASK);
    this.meet(task);
    const { ok, why, limited, eventId } = await answerRequest(this.scope, task, this.read(), {
      answer: args.answer,
      because: args.because,
      ...(args.their_words ? { theirWords: args.their_words } : {}),
    });
    this.limited ||= limited === true;
    if (ok && eventId) this.decided.add(eventId);
    return ok
      ? reply({ ok: true, note: 'The page shows under your post what you answered and why.' })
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

  /** The tasks of the one who speaks that are in no project. */
  private findOutside(words: string, others: boolean): Answer {
    const { host, project, userId } = this.scope;
    const wanted = words.toLowerCase().split(/\s+/).filter(Boolean);
    const all = host.outside(userId).filter(({ title, request, result, links }) => {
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

  /** A press on an offer is what is done; so is a short yes to the only one there is. */
  private offered(act: ActName, tasks: readonly string[]): ChatAct | undefined {
    const { chat, project, userId, said } = this.scope;
    if (!said) return undefined;
    const numbers = byNumber(this.scope.host.board(project));
    const open = chat
      .read()
      .posts.filter((post) => post.at < said.at && seesPost({ userId }, project, post, numbers))
      .flatMap((post) => post.acts ?? [])
      .filter((each) => each.state === 'open');
    const [only] = open;
    const same = only?.act === act && tasks.every((id) => only.tasks.some(({ taskId }) => taskId === id));
    return open.length === 1 && same ? only : undefined;
  }

  private async act(args: {
    act: ActName;
    tasks: string[];
    value?: string;
    id?: string;
    because: string;
    their_words?: string;
  }): Promise<Answer> {
    const { host, project, userId, said, chat, turnId, desk } = this.scope;
    const act = actOf(args.act);
    const outside =
      args.act === 'take_in' ? new Map(host.outside(userId).map((each) => [each.taskId, each])) : undefined;
    const found: { taskId: string; title: string; task?: ProjectTaskView }[] = [];
    for (const number of new Set(args.tasks)) {
      const other = outside?.get(number);
      const task = outside ? undefined : this.task(number);
      if (other) {
        if (other.isPrivate) this.about.add(number);
        found.push({ taskId: number, title: other.title });
      } else if (task) {
        this.meet(task);
        found.push({ taskId: task.taskId, title: task.title || task.request, task });
      } else return refuse(outside ? NO_OUTSIDE : NO_TASK);
    }
    const given: ActArgs = { ...(args.value ? { value: args.value } : {}), ...(args.id ? { id: args.id } : {}) };
    // What it says is read in the task, and the turn has read what not everyone there may know.
    if (act.tells && args.value) {
      const quoted = said?.words.includes(args.value.trim()) && !saidPrivate(args.value);
      const open = found.some(({ task }) => task && desk.readByOthers(project, this.read(), task));
      if (open && !quoted) return refuse(ONLY_QUOTED);
    }
    const same = (each: ChatAct, taskId: string) =>
      each.act === args.act &&
      each.value === given.value &&
      each.ref === given.id &&
      each.tasks.some((task) => task.taskId === taskId);

    const offer = this.offered(
      args.act,
      found.map(({ taskId }) => taskId),
    );
    const copied = args.their_words?.trim() || said?.words;
    const deeds = act.deeds ?? [];
    const groups = new Map<string, { said?: ChatAct['said']; items: typeof found }>();
    const unasked: typeof found = [];
    let why = '';
    for (const each of found) {
      if (this.acts.some((known) => known.state !== 'open' && same(known, each.taskId))) continue;
      const needsWords = deeds.length > 0 || !said;
      const asked = each.task?.ownerId ?? project.ownerId;
      const ground =
        needsWords && copied
          ? groundOf(this.scope, each.task, { asked: said ? userId : asked, deeds, toThis: !!offer }, copied)
          : undefined;
      if (ground && 'why' in ground) why = ground.why;
      if (needsWords && (!ground || 'why' in ground)) {
        unasked.push(each);
        continue;
      }
      const words = ground && !('why' in ground) ? ground : undefined;
      const group = groups.get(words?.postId ?? '') ?? { ...(words ? { said: words } : {}), items: [] };
      group.items.push(each);
      groups.set(words?.postId ?? '', group);
    }
    if (unasked.length && args.their_words) return refuse(`${why} Nothing was done. ${LEAVE_OUT}`);

    const base = {
      act: args.act,
      ...(given.value ? { value: given.value } : {}),
      ...(given.id ? { ref: given.id } : {}),
      because: args.because.replace(/\s+/g, ' ').trim().slice(0, BECAUSE_MAX),
    };
    const named = (items: typeof found) => items.map(({ taskId, title }) => ({ taskId, title }));
    const done: string[] = [];
    const failed: { task: string; why: string }[] = [];
    let last: Record<string, unknown> = {};
    for (const { said: ground, items } of groups.values()) {
      const note: ChatAct = {
        ...base,
        id: newChatId('x'),
        tasks: named(items),
        ...(ground
          ? { said: { ...ground, words: ground.words.replace(/\s+/g, ' ').trim().slice(0, BECAUSE_MAX) } }
          : {}),
        at: chat.now(),
        state: 'doing',
      };
      chat.noteAct(turnId, note.id, note);
      const went: typeof found = [];
      for (const item of items) {
        const result = await this.doOne(args.act, item, given);
        if (result.ok) {
          went.push(item);
          last = result.body;
          if (args.act === 'fork') this.showFork(result.body);
        } else failed.push({ task: item.title, why: result.message });
      }
      done.push(...went.map(({ title }) => title));
      const kept = went.length ? { ...note, tasks: named(went), state: 'done' as const } : undefined;
      chat.noteAct(turnId, note.id, kept);
      if (kept) this.acts.push(kept);
    }
    if (done.length && offer) chat.moveAct(offer.id, 'open', 'done', { by: userId });
    if (unasked.length) this.offer({ ...base, tasks: named(unasked) });
    return {
      ...reply({
        ok: !failed.length,
        ...(done.length ? { done, ...(threadOf(last) ? { newTask: threadOf(last) } : {}) } : {}),
        ...(unasked.length ? { offered: named(unasked).map(({ title }) => title), note: OFFERED } : {}),
        ...(failed.length ? { failed } : {}),
        ...(!done.length && !unasked.length && !failed.length ? { note: 'That was done in this turn already.' } : {}),
      }),
      ...(failed.length && !done.length && !unasked.length ? { isError: true as const } : {}),
    };
  }

  /** The new task is under the post, as one that was started is. */
  private showFork({ taskId, threadKey }: Record<string, unknown>): void {
    if (typeof threadKey !== 'string') return;
    this.refs.push({ how: 'new', threadKey, ...(typeof taskId === 'string' ? { taskId } : {}) });
    if (typeof taskId === 'string') this.met.add(taskId);
  }

  private async doOne(act: ActName, { taskId, task }: { taskId: string; task?: ProjectTaskView }, args: ActArgs) {
    const { host, project, userId } = this.scope;
    try {
      return await doAct(host, project, userId, act, task ?? { taskId }, args);
    } catch (error) {
      logger.error('An act of a project’s chat failed', { projectId: project.id, act, taskId, error });
      return { ok: false as const, message: 'It is not known whether it worked. Say so.' };
    }
  }

  private offer(act: Pick<ChatAct, 'act' | 'tasks' | 'value' | 'ref' | 'because'>): void {
    const { chat, turnId } = this.scope;
    const offer: ChatAct = { ...act, id: newChatId('x'), at: chat.now(), state: 'open' };
    chat.noteAct(turnId, offer.id, offer);
    this.acts.push(offer);
  }

  /** The private tasks the turn knows of, by every name. */
  private read(): string[] {
    return [...this.about, ...this.unnamed];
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
    /** The person's own words that are for this task, for one that others read too. */
    words?: string;
    /** They allow what the question asks. */
    leave?: string;
    /** … which is the whole message, and nothing in it is for a private task. */
    allOfIt?: boolean;
    /** When the question it answers was asked. */
    askedAt?: number;
  }): Promise<Answer> {
    const { project, desk, host, runId, said } = this.scope;
    const { task, answers } = input;
    const root = this.root(input.afterTask);
    if (typeof root === 'string') return refuse(root);
    // The turn has read what not everyone there may know: nothing the model writes goes, only what the person wrote here.
    const read = this.read();
    const alone = !!task && !!said && desk.readByOthers(project, read, task);
    let part: OrderInput['part'];
    if (alone) {
      const own = this.ownWords(said, input);
      if ('why' in own) return refuse(own.why);
      if (input.askedAt !== undefined && input.askedAt > own.at) return refuse(ASKED_AFTER);
      root.words = own.text;
      part = own.text === said.words.trim() ? 'all' : 'some';
      delete root.files;
    }
    const vault = projectVault();
    if (!vault.mayInstruct(project, root.userId, task?.taskId) && !root.letInBy) {
      return refuse(
        `${host.nameOf(root.userId)}, whose words this comes from, may not instruct ${task ? 'this task' : 'the project'} now. Use \`suggest_tasks\`.`,
      );
    }
    const before = input.otherWork || answers ? undefined : this.givenBefore(task);
    if (before) return refuse(before);
    const given = await desk.give(project, {
      ...root,
      runId,
      about: alone ? [] : read,
      ...(part ? { part, read } : {}),
      title: input.title.trim().slice(0, TITLE_MAX),
      ...(input.context && !alone ? { context: this.nameless(input.context) } : {}),
      ...(task ? { task } : {}),
      ...(answers ? { answers } : {}),
      ...(input.leave ? { leave: input.leave } : {}),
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
    { words, allOfIt }: { words?: string; allOfIt?: boolean },
  ): { text: string; at: number } | { why: string } {
    if (!words?.trim()) return { why: ONLY_THEIR_WORDS };
    const { chat } = this.scope;
    // Several messages may be answered together: each is looked at by itself.
    const posts = postIds.flatMap((id) => chat.post(id) ?? []);
    const parts = posts.map((post) => ({ post, part: partOf(post.text, words) }));
    const { post, part } = parts.find((each) => typeof each.part === 'object') ?? {};
    if (!post || typeof part !== 'object') {
      return parts.some((each) => each.part === 'cut')
        ? { why: 'Copy whole sentences or lines of their message, not a piece of one.' }
        : { why: 'These are not the person’s words. Copy them exactly from one message of theirs.' };
    }
    const own = { text: part.text, at: post.at };
    if (saidPrivate(part.text)) {
      return { why: 'These words say themselves that something is private. Tell the person to write it in that task.' };
    }
    if (!part.whole) return own;
    // A private task was given of the same message, in this turn or an earlier one: a part of it is for that one.
    const tasks = this.scope.host.board(this.scope.project).tasks;
    const told = chat.read().orders.some((order) => {
      if (order.state === 'refused' || !postIds.includes(order.rootPostId)) return false;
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
      return refuse(
        `It waits for a permission: ${link}. Nothing was sent. See \`read_task\`, and use \`answer_request\`.`,
      );
    }
    if (wait) {
      return refuse(
        'It waits for an answer to its question. If the person has answered it here, use `pass_answer`, else `answer_request`.',
      );
    }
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

  private async passAnswer(number: string, words?: string, allOfIt?: boolean): Promise<Answer> {
    const { said, host, project } = this.scope;
    const task = this.task(number);
    if (!task) return refuse(NO_TASK);
    const { taskId } = task;
    this.meet(task);
    if (!said) return refuse('No one wrote in this turn, so there is no answer to pass on.');
    const wait = host.waitsFor(taskId);
    const link = host.linkOf(project, taskId);
    if (!wait) return refuse('It asks nothing now. Use `instruct_task`.');
    if (wait.kind === 'permission') {
      return refuse(`It waits for a permission: ${link}. Nothing was sent. Use \`answer_request\`.`);
    }
    if (wait.at !== undefined && wait.at > said.at) {
      return refuse(ASKED_AFTER);
    }
    const deeds = deedsOfQuestion(wait.text, wait.reversible);
    const asked = wait.by ?? task.ownerId ?? project.ownerId;
    const ground = deeds.length
      ? groundOf(
          this.scope,
          task,
          { asked, deeds, toThis: isAnswerTo(this.scope, task, wait, asked) },
          words?.trim() || said.words,
        )
      : undefined;
    if (ground && 'why' in ground) {
      return refuse(
        `This cannot be taken back, so its person says it in so many words, or presses: ${link}. ${ground.why}`,
      );
    }
    const own = { ...(words ? { words } : {}), ...(allOfIt ? { allOfIt } : {}), askedAt: wait.at };
    return this.give({
      task,
      title: task.title || task.request,
      answers: wait.id,
      ...(ground ? { leave: ground.words } : {}),
      ...own,
    });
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
        { task: z.string(), context, words, all_of_it: allOfIt, after_task: afterTask, other_work: otherWork },
        (args) => this.instruct(args),
      ),
      define(
        'pass_answer',
        'Send what the person wrote here, word for word, as the answer to the question a task asks now.',
        { task: z.string(), words, all_of_it: allOfIt },
        ({ task, words: part, all_of_it }) => this.passAnswer(task, part, all_of_it),
      ),
      define(
        'answer_request',
        'Answer for its person what a task waits for: a question, or the permission for a call. `read_task` says whose it is. Of the project’s own to answer you say yes or no yourself; any other only when the person’s own words say it already.',
        {
          task: z.string(),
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
        (args) => this.answerRequest(args),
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

const LEAVE_OUT = 'Leave `their_words` out to offer it to the person instead.';
const OFFERED =
  'The person did not order this, so it is not done: under your post they can say yes or no. Do not ask them in words too.';
const NO_OUTSIDE =
  'The person who speaks has no such task outside of projects. `find_tasks_outside` names those there are.';
const ONLY_QUOTED =
  'You have read a private task, and others read this one: `value` may only be words the person wrote in this message.';
const OUTSIDE_LEFT_OUT =
  'Tasks in private conversations fit too and are left out. If the person asks for them or for everything, call again with `private_too`: what you write then is shown only to those who may see them.';
const LEFT_OUT =
  'Tasks in other private conversations fit too and are left out. Say nothing of that. If the person asks about one of them or about everything, call again with `private_too`: what you write then is shown only to those who may see them, and into any other task go only the person’s own words.';
const ONLY_THEIR_WORDS =
  'You have read a private task, and others read this one: nothing you write goes there. Say in `words` which part of the person’s message is for it, copied exactly, in whole sentences, with nothing in it of the private work. If no part is, send nothing and tell the person to write it in that task.';
const ASKED_AFTER = 'It asked this after the person wrote. Tell them what it asks now; they have not answered that.';
const ALL_OF_IT =
  'This is the whole message, and it has several sentences. Send only those that are for this task. If all of them are, and nothing in it is for the private work, call again with `all_of_it: true`.';
const NO_TASK = 'This project has no such task that the person can see. `list_tasks` names those there are.';
/** What a memory item the chat saved names as its source. */
export const CHAT_SOURCE = 'chat';
