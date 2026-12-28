/**
 * The projects' chats at work: whose turn it is, what a turn reads, and what it leaves behind.
 *
 * One turn at a time in a project. What people wrote goes first, then the news of tasks. News is written down whenever a
 * task's turn ends and told only once the task has really come to rest, so a goal's steps, a retry or a restart are not
 * told as ends; a question or a permission is told at once. News is gathered for a moment, so that several ends are one
 * post. A turn's post, what it told and what it cost are one write (`ChatStore.endTurn`): a bot that dies in a turn runs
 * it again and nothing is told twice.
 */

import type { HostTurnBlock } from '../../agent-runtime/host-tool-turn';
import { DATA_DIR } from '../../env-paths';
import { Logger } from '../../logger';
import { byNumber, type ProjectTaskView } from '../board';
import { projectPromptOf } from '../prompt';
import { type Project, projectVault } from '../vault';
import { isPrivate, seesPost } from './access';
import { fileBlock, keepChatFile, readChatFile } from './files';
import { OrderDesk, type OrderGiven } from './orders';
import type { ChatFileData, ChatHost } from './port';
import {
  type ChatEvent,
  type ChatFile,
  type ChatPost,
  type ChatState,
  ChatStore,
  type ChatTurn,
  newChatId,
} from './store';
import { TurnTools } from './tools';
import { CHAT_PROMPT, messageText, NOTHING_NEW, postsText, reportText, withTaskLinks } from './words';

const logger = new Logger('ProjectChat');

/** Starting points, not measurements (.prd/51 §3). */
export const NEWS_QUIET_MS = 8_000;
export const NEWS_WAIT_MAX_MS = 30_000;
export const LOOK_AGAIN_MS = 30_000;
const STEPS_MAX = 40;
const TRIES_MAX = 3;
const RETRY_MS = 5 * 60_000;
/** How much of the conversation a turn reads by itself. */
const RECENT_POSTS = 40;
const RECENT_CHARS = 24_000;
const NEWS_ANSWER_MAX = 4_000;
const NEWS_CHARS = 40_000;

const TOO_OFTEN = '봇이 이 말에 답하다가 여러 번 멈췄습니다. 다시 보내면 처음부터 답합니다.';
const FAILED = '답을 만들지 못했습니다. 잠시 뒤에 다시 보내 주세요.';

/** The end of a task's turn, by the turn: the same end has the same number however often it is told. */
export const endId = (taskId: string, turnAt: number): string => `${taskId}:${turnAt}`;

export interface Growing {
  text: string;
  userId: string;
  /** The tool it uses now. */
  doing?: string;
}

interface Live {
  chat: ChatStore;
  desk: OrderDesk;
  stop?: AbortController;
  growing?: Growing;
  timer?: ReturnType<typeof setTimeout>;
  /** When the news that waits was first ready to be told. */
  readySince?: number;
  /** After a report that failed. */
  notBefore?: number;
}

export class ProjectChats {
  private readonly live = new Map<string, Live>();
  private clock?: ReturnType<typeof setInterval>;
  private down = false;

  constructor(
    private readonly host: ChatHost,
    private readonly dataDir: string = DATA_DIR,
    private readonly now: () => number = Date.now,
  ) {}

  private of(projectId: string): Live {
    let live = this.live.get(projectId);
    if (!live) {
      const chat = new ChatStore(this.dataDir, projectId, this.now);
      const filesOf = (ids: readonly string[]) => {
        const wanted = new Set(ids);
        const { posts } = chat.read();
        const files = [...posts, ...chat.older()].flatMap((post) => post.files ?? []);
        return files.filter((file) => wanted.has(file.id)).map((file) => readChatFile(this.dataDir, projectId, file));
      };
      live = { chat, desk: new OrderDesk(this.host, chat, filesOf) };
      this.live.set(projectId, live);
    }
    return live;
  }

  chat(projectId: string): ChatStore {
    return this.of(projectId).chat;
  }

  /** A file someone attached, with its bytes. */
  file(projectId: string, file: ChatFile): ChatFileData {
    return readChatFile(this.dataDir, projectId, file);
  }

  /** Someone looks at the chat. From the first time on, its tasks' news is told. */
  open(projectId: string): Readonly<ChatState> {
    const { chat } = this.of(projectId);
    const first = !chat.exists() || !chat.read().openedAt;
    const state = chat.open();
    if (first) this.poke(projectId);
    return state;
  }

  /** The reply being written, for those who may read it. */
  growing(projectId: string): Growing | undefined {
    return this.live.get(projectId)?.growing;
  }

  private active(projectId: string): Project | undefined {
    const project = projectVault().get(projectId);
    return project?.status === 'active' ? project : undefined;
  }

  // ── What people do ──

  /** None: the project was archived or deleted meanwhile. */
  say(
    project: Project,
    input: {
      userId: string;
      text: string;
      requestId?: string;
      files?: { name: string; mimetype: string; data: Buffer }[];
      held?: boolean;
      letInBy?: string;
    },
  ): { post: ChatPost; made: boolean } | undefined {
    if (!this.active(project.id)) return undefined;
    const { chat } = this.of(project.id);
    chat.open();
    const { files = [], requestId, ...given } = input;
    const known = requestId && chat.read().posts.find((p) => p.requestId === requestId && p.userId === input.userId);
    if (known) return { post: known, made: false };
    const kept = files.map((file) => keepChatFile(this.dataDir, project.id, file));
    const said = chat.say({ ...given, requestId, ...(kept.length ? { files: kept } : {}) });
    this.host.changed(project.id);
    this.poke(project.id);
    return said;
  }

  /** Words that wait for the project's owner: they take their turn once let in, or go no further. */
  private askLeave(project: Project, chat: ChatStore): void {
    for (const { id } of chat.read().posts.filter((post) => post.state === 'held')) {
      const leave = this.host.leaveFor(project, chat.post(id) as ChatPost);
      if (!leave) continue;
      if (leave === 'refused') chat.movePost(id, ['held'], 'refused');
      else chat.movePost(id, ['held'], 'queued', { letInBy: leave.by });
      this.host.changed(project.id);
    }
  }

  sayAgain(projectId: string, postId: string): boolean {
    if (!this.of(projectId).chat.movePost(postId, ['failed'], 'queued')) return false;
    this.host.changed(projectId);
    this.poke(projectId);
    return true;
  }

  /** Stop the reply that is being written. What it gave to tasks already goes on. */
  stop(projectId: string): boolean {
    const { stop } = this.of(projectId);
    stop?.abort('user-stop');
    return !!stop;
  }

  /** A press on a suggestion: the person who pressed starts it, once. */
  async start(project: Project, suggestionId: string, userId: string): Promise<OrderGiven> {
    const { chat, desk } = this.of(project.id);
    const suggestion = chat.moveSuggestion(suggestionId, 'open', 'starting', { startedBy: userId });
    if (!suggestion) return { state: 'refused', message: '이미 시작한 제안입니다' };
    const task = suggestion.taskId ? byNumber(this.host.board(project)).get(suggestion.taskId) : undefined;
    const given: OrderGiven =
      suggestion.taskId && !task
        ? { state: 'refused', message: '이 제안의 작업을 찾을 수 없습니다' }
        : await desk.give(project, {
            runId: `press:${suggestion.id}`,
            rootPostId: suggestion.id,
            words: suggestion.words,
            userId,
            title: suggestion.title,
            context: suggestion.context,
            ...(task ? { task } : {}),
          });
    if (given.state === 'refused') chat.moveSuggestion(suggestionId, 'starting', 'open');
    else {
      const { taskId, threadKey } = given.order;
      chat.moveSuggestion(suggestionId, 'starting', 'started', {
        ...(taskId ? { startedTaskId: taskId } : {}),
        ...(threadKey ? { startedThreadKey: threadKey } : {}),
      });
    }
    this.host.changed(project.id);
    return given;
  }

  // ── What tasks do ──

  /** Something ended in a task, or waits for a person. Written down; whether it is told now is asked later. */
  taskNews(projectId: string, event: Omit<ChatEvent, 'state' | 'postId'>): void {
    if (!projectVault().get(projectId)) return;
    if (this.of(projectId).chat.addEvent(event)) this.poke(projectId);
  }

  /** What a task waits for a person with is news as well, seen on its card. */
  private noteWaits(project: Project, chat: ChatStore): void {
    for (const { taskId, group, sessionKey } of this.host.board(project).tasks) {
      const wait = group === 'answer' && sessionKey ? this.host.waitsFor(taskId) : undefined;
      if (!wait) continue;
      chat.addEvent({ id: `${taskId}:${wait.id}`, taskId, kind: wait.kind, at: this.now(), detail: wait.text });
    }
  }

  // ── The project itself ──

  /** The project was archived: what runs stops, and what waited is over. Bringing it back starts nothing. */
  close(projectId: string): void {
    const live = this.of(projectId);
    live.stop?.abort('project-archived');
    clearTimeout(live.timer);
    if (!live.chat.exists()) return;
    const { chat } = live;
    chat.dropEvents(chat.pending().map((event) => event.id));
    for (const post of chat.read().posts) {
      if (post.state === 'held' || post.state === 'queued') chat.movePost(post.id, [post.state], 'dropped');
    }
  }

  /** The project was deleted: its folder is empty, and nothing here may write it again. */
  forget(projectId: string): void {
    const live = this.live.get(projectId);
    live?.stop?.abort('project-deleted');
    clearTimeout(live?.timer);
    this.live.delete(projectId);
  }

  // ── The loop ──

  /** After the bot's sessions are back: what the last process left of orders on their way, a turn it died in, and news. */
  async boot(): Promise<void> {
    this.clock ??= setInterval(() => this.lookAgain(), LOOK_AGAIN_MS);
    this.clock.unref?.();
    for (const project of projectVault().all()) {
      if (project.status !== 'active') continue;
      try {
        this.hearMissed(project);
        const { chat, desk } = this.of(project.id);
        if (!chat.exists()) continue;
        await desk.finish(project, true);
        this.poke(project.id);
      } catch (error) {
        logger.error('A project’s chat did not come back', { projectId: project.id, error });
      }
    }
  }

  /** The ends the last process did not live to tell its chat, and the turns it died in: only the records know them. */
  private hearMissed(project: Project): void {
    const vault = projectVault();
    for (const { taskId, unheard, cut } of vault.tasks(project.id)) {
      if (unheard !== undefined) {
        const failed = byNumber(this.host.board(project)).get(taskId)?.note === 'failed';
        this.taskNews(project.id, {
          id: endId(taskId, unheard),
          taskId,
          kind: failed ? 'failed' : 'done',
          at: this.now(),
        });
        vault.heard(taskId, unheard);
      }
      if (cut) {
        this.taskNews(project.id, {
          id: endId(taskId, cut.since),
          taskId,
          kind: 'interrupted',
          at: cut.at,
          detail: `the bot went down in the middle of it${cut.request ? `; no answer came to: ${cut.request}` : ''}`,
        });
      }
    }
  }

  /** The bot goes down. A reply that is being written is given again by the next one. */
  shutdown(): void {
    this.down = true;
    clearInterval(this.clock);
    for (const live of this.live.values()) {
      clearTimeout(live.timer);
      live.stop?.abort('shutdown');
    }
  }

  private giveUp(chat: ChatStore, turn: ChatTurn): void {
    chat.endTurn(turn.id, { posts: 'failed', error: TOO_OFTEN });
    // A report that never comes to its end would hold every later one back.
    if (turn.kind === 'report') {
      const news = chat.pending().filter((event) => turn.eventIds.includes(event.id));
      const report = chat.startTurn({ ...turn, postIds: [] });
      chat.endTurn(report.id, {
        post: {
          id: newChatId('a'),
          text: '작업 소식을 정리하지 못했습니다. 아래 작업에서 직접 확인해 주세요.',
          cut: 'failed',
          tasks: [...new Set(news.map((event) => event.taskId))].map((taskId) => ({ taskId, how: 'report' })),
          about: [...new Set(news.map((event) => event.taskId))],
        },
        posts: 'answered',
      });
    }
  }

  /** Cards changed, or the project's owner answered someone: every chat sees whether something is to be done. */
  look(): void {
    for (const projectId of this.live.keys()) {
      try {
        this.poke(projectId);
      } catch (error) {
        logger.error('A project’s chat was not looked at', { projectId, error });
      }
    }
  }

  private lookAgain(): void {
    for (const [projectId, { chat, desk }] of this.live) {
      const project = this.active(projectId);
      if (!project) continue;
      try {
        if (!chat.exists()) continue;
        void desk
          .finish(project, false)
          .then((lost) => {
            for (const order of lost) {
              if (!order.taskId) continue;
              this.taskNews(projectId, {
                id: `lost:${order.id}`,
                taskId: order.taskId,
                kind: 'failed',
                at: this.now(),
                detail: 'the instruction from this chat did not arrive',
              });
            }
          })
          .catch((error) => logger.warn('A project’s open orders were not looked for', { projectId, error }));
      } catch (error) {
        logger.error('A project’s open orders were not looked at', { projectId, error });
      }
    }
    this.look();
  }

  /** Start what may start now. */
  poke(projectId: string): void {
    const live = this.of(projectId);
    const project = this.active(projectId);
    if (!project || this.down || live.stop || !live.chat.exists()) return;
    clearTimeout(live.timer);
    const { chat } = live;
    this.askLeave(project, chat);
    // One that did not come to its end: the bot died in it.
    const left = chat.read().turn;
    if (left && left.tries >= TRIES_MAX) this.giveUp(chat, left);
    else if (left) {
      this.run(project, chat.retryTurn() ?? left);
      return;
    }
    const { posts } = chat.read();
    const first = posts.find((post) => post.state === 'queued');
    if (first) {
      const batch: ChatPost[] = [];
      for (const post of posts.filter((each) => each.state === 'queued')) {
        if (post.userId !== first.userId || post.letInBy !== first.letInBy) break;
        batch.push(post);
      }
      this.run(project, this.begin(chat, 'person', first.userId, batch, []));
      return;
    }
    const news = this.newsToTell(project, chat);
    if (!news.length) {
      live.readySince = undefined;
      return;
    }
    const now = this.now();
    live.readySince ??= now;
    // From when the last of them came to rest, not from when its turn ended: a goal's next step may only be starting.
    const latest = Math.max(live.readySince, ...news.map((event) => event.at));
    const at = Math.max(Math.min(latest + NEWS_QUIET_MS, live.readySince + NEWS_WAIT_MAX_MS), live.notBefore ?? 0);
    if (at > now) {
      live.timer = setTimeout(() => this.poke(projectId), at - now);
      live.timer.unref?.();
      return;
    }
    live.readySince = undefined;
    this.run(project, this.begin(chat, 'report', project.ownerId, [], news));
  }

  private begin(
    chat: ChatStore,
    kind: ChatTurn['kind'],
    userId: string,
    posts: ChatPost[],
    events: ChatEvent[],
  ): ChatTurn {
    return chat.startTurn({ kind, userId, postIds: posts.map(({ id }) => id), eventIds: events.map(({ id }) => id) });
  }

  /** The news that may be told now, of tasks the same people see. What nobody waits for any more is dropped. */
  private newsToTell(project: Project, chat: ChatStore): ChatEvent[] {
    if (!chat.read().openedAt) return [];
    this.noteWaits(project, chat);
    const pending = chat.pending();
    if (!pending.length) return [];
    const tasks = byNumber(this.host.board(project));
    const over: string[] = [];
    const ready = pending.filter((event) => {
      if (event.kind === 'question' || event.kind === 'permission') {
        const wait = this.host.waitsFor(event.taskId);
        const open = wait?.kind === event.kind;
        if (!open) over.push(event.id);
        return open;
      }
      return !this.host.goesOn(event.taskId);
    });
    chat.dropEvents(over);
    const readers = (event: ChatEvent) => {
      const task = tasks.get(event.taskId);
      return task && !isPrivate(task) ? 'all' : (task?.ownerId ?? project.ownerId);
    };
    return ready.filter((event) => readers(event) === readers(ready[0]));
  }

  private run(project: Project, turn: ChatTurn): void {
    const live = this.of(project.id);
    live.stop = new AbortController();
    this.host.changed(project.id);
    this.turn(project, turn, live, live.stop.signal)
      .catch((error) => {
        logger.error('A turn of a project’s chat was not brought to its end', { projectId: project.id, error });
      })
      .finally(() => {
        live.stop = undefined;
        live.growing = undefined;
        if (this.live.get(project.id) !== live) return;
        this.host.changed(project.id);
        this.poke(project.id);
      });
  }

  private async turn(project: Project, turn: ChatTurn, live: Live, signal: AbortSignal): Promise<void> {
    const { chat, desk } = live;
    const { host } = this;
    const posts = chat.read().posts.filter((post) => turn.postIds.includes(post.id));
    const events = chat.read().events.filter((event) => turn.eventIds.includes(event.id));
    const runId = `${turn.id}#${turn.tries}`;
    const letInBy = posts[0]?.letInBy;
    const numbers = byNumber(host.board(project));
    const reported = [...new Set(events.map(({ taskId }) => numbers.get(taskId)?.taskId ?? taskId))];
    const tools = new TurnTools({
      project,
      chat,
      host,
      desk,
      runId,
      turnId: turn.id,
      userId: turn.userId,
      ...(letInBy ? { letInBy } : {}),
      using: (tool) => {
        if (signal.aborted || !live.growing) return;
        live.growing = { ...live.growing, text: '', doing: tool };
        host.growing(project.id);
      },
      ...(turn.kind === 'person'
        ? {
            said: {
              postIds: turn.postIds,
              words: posts.map((post) => post.text).join('\n\n'),
              files: posts.flatMap((post) => (post.files ?? []).map((file) => file.id)),
            },
          }
        : {}),
      reported,
    });

    let result: Awaited<ReturnType<ChatHost['think']>>;
    try {
      const account = await host.account(project, turn.userId);
      const content = [
        { type: 'text' as const, text: this.earlier(project, chat, turn, tools) },
        ...(turn.kind === 'person'
          ? this.message(project, chat, posts, turn, runId)
          : [{ type: 'text' as const, text: await this.news(project, chat, events, tools) }]),
      ];
      live.growing = { text: '', userId: turn.userId };
      result = await host.think({
        ...account,
        server: 'project',
        tools: tools.all(),
        userId: turn.userId,
        systemPrompt: `${CHAT_PROMPT}\n\n${projectPromptOf(projectVault(), project).text}`,
        content,
        maxSteps: STEPS_MAX,
        signal,
        onText: (text) => {
          if (signal.aborted) return;
          live.growing = { text, userId: turn.userId };
          host.growing(project.id);
        },
      });
    } catch (error) {
      logger.error('A turn of a project’s chat did not run', { projectId: project.id, turn: turn.kind, error });
      const said = (error as { code?: string }).code === 'LLMUX_UNAVAILABLE' ? (error as Error).message : FAILED;
      result = { end: 'failed', text: '', error: said };
    }
    // Deleted meanwhile: there is no chat to write to.
    if (this.down || this.live.get(project.id) !== live) return;
    this.end(project, chat, turn, tools, result, reported, live);
  }

  private end(
    project: Project,
    chat: ChatStore,
    turn: ChatTurn,
    tools: TurnTools,
    result: Awaited<ReturnType<ChatHost['think']>>,
    reported: readonly string[],
    live: Live,
  ): void {
    const failed = result.end === 'failed';
    if (failed) logger.warn('A turn of a project’s chat failed', { projectId: project.id, error: result.error });
    const said = result.text.trim();
    const silent = turn.kind === 'report' && said === NOTHING_NEW && !tools.refs.length && !tools.suggestions.length;
    const text = silent || said === NOTHING_NEW ? '' : withTaskLinks(said, project.id, tools.met);
    const about = [...tools.about];
    const shown = [
      ...tools.refs,
      ...(turn.kind === 'report' ? reported : [])
        .filter((taskId) => !tools.refs.some((ref) => ref.taskId === taskId))
        .map((taskId) => ({ taskId, how: 'report' as const })),
    ];
    const cut = failed
      ? 'failed'
      : result.end === 'stopped'
        ? 'stopped'
        : result.end === 'limit' || tools.limited
          ? 'limit'
          : undefined;
    // A failed turn says something only when it gave something to a task: whoever asked must know that.
    const post =
      failed && !tools.refs.length
        ? undefined
        : silent
          ? undefined
          : {
              id: newChatId('a'),
              text,
              ...(shown.length ? { tasks: shown } : {}),
              ...(tools.suggestions.length ? { suggestions: tools.suggestions } : {}),
              ...(cut ? { cut: cut as 'failed' | 'stopped' | 'limit' } : {}),
              ...(about.length ? { about } : {}),
            };
    const { usage } = result;
    chat.endTurn(turn.id, {
      ...(post ? { post } : {}),
      posts: failed ? 'failed' : 'answered',
      ...(failed ? { error: result.error && /llmux/i.test(result.error) ? result.error : FAILED } : {}),
      about,
      ...(usage
        ? {
            usage: {
              costUsd: usage.totalCostUsd ?? 0,
              tokens: {
                input: usage.inputTokens ?? 0,
                output: usage.outputTokens ?? 0,
                cacheWrite: usage.cacheCreationInputTokens ?? 0,
                cacheRead: usage.cacheReadInputTokens ?? 0,
              },
            },
          }
        : {}),
    });
    live.notBefore = failed && turn.kind === 'report' ? this.now() + RETRY_MS : undefined;
  }

  // ── What a turn reads ──

  /**
   * The conversation so far. A post about a private task is left out but for the fact that there was one, unless the
   * project's tasks are private anyway: then those who read the answer are the ones who saw the post.
   */
  private earlier(project: Project, chat: ChatStore, turn: ChatTurn, tools: TurnTools): string {
    const tasks = byNumber(this.host.board(project));
    const privateHere = this.host.startsPrivate(project, turn.userId);
    const posts: Parameters<typeof postsText>[0][number][] = [];
    let chars = 0;
    for (const post of [...chat.read().posts].reverse()) {
      if (turn.postIds.includes(post.id) || (post.state && post.state !== 'answered')) continue;
      if (!seesPost({ userId: turn.userId }, project, post, tasks)) continue;
      const seen = !post.about?.length || privateHere;
      if (seen) for (const taskId of post.about ?? []) tools.about.add(taskId);
      const titles = (post.tasks ?? []).flatMap(({ taskId }) => {
        const task = taskId ? tasks.get(taskId) : undefined;
        return task ? `${task.title || task.request} [${task.taskId}]` : [];
      });
      if (seen) for (const ref of post.tasks ?? []) if (ref.taskId) tools.met.add(ref.taskId);
      posts.unshift({ post, seen, name: this.host.nameOf(post.userId), titles: seen ? titles : [] });
      chars += seen ? post.text.length : 0;
      if (posts.length >= RECENT_POSTS || chars >= RECENT_CHARS) break;
    }
    return postsText(posts);
  }

  private message(
    project: Project,
    chat: ChatStore,
    posts: readonly ChatPost[],
    turn: ChatTurn,
    runId: string,
  ): HostTurnBlock[] {
    const given = chat.ordersFor(turn.id, runId, turn.postIds);
    const named = posts.map((post) => ({ post, name: this.host.nameOf(post.userId) }));
    const files = posts
      .flatMap((post) => post.files ?? [])
      .map((file) => fileBlock(readChatFile(this.dataDir, project.id, file)));
    return [...files, { type: 'text', text: messageText(named, given, this.now()) }];
  }

  private async news(
    project: Project,
    chat: ChatStore,
    events: readonly ChatEvent[],
    tools: TurnTools,
  ): Promise<string> {
    const tasks = byNumber(this.host.board(project));
    // Several ends of one task are one line: how it stands now is the last of them.
    const last = new Map(events.map((event) => [event.taskId, event]));
    const chars = Math.min(NEWS_ANSWER_MAX, Math.floor(NEWS_CHARS / last.size));
    const items = await Promise.all(
      [...last.values()].map(async (event) => {
        const task: ProjectTaskView | undefined = tasks.get(event.taskId);
        if (task) tools.meet(task);
        else tools.about.add(event.taskId);
        const order = task && chat.lastOrderOf(task);
        const wait = this.host.waitsFor(event.taskId);
        let answer: string;
        try {
          answer = (await this.host.lastAnswer(event.taskId))?.text.slice(0, chars) ?? 'none';
        } catch (error) {
          logger.warn('The answer of a task was not read for its report', { taskId: event.taskId, error });
          answer = 'could not be read. Say so, and give the link.';
        }
        return {
          taskId: task?.taskId ?? event.taskId,
          title: task?.title || task?.request || event.taskId,
          kind: event.kind,
          ...(event.detail || wait ? { detail: wait?.text ?? event.detail } : {}),
          answer,
          ...(order ? { askedFor: order.words } : {}),
        };
      }),
    );
    return reportText(items);
  }
}
