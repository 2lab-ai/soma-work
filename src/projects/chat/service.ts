/**
 * The projects' chats at work: whose turn it is, what a turn reads, and what it leaves behind.
 *
 * One turn at a time in a project. What people wrote goes first, then the news of tasks. News is written down whenever a
 * task's turn ends and told only once the task has really come to rest, so a goal's steps, a retry or a restart are not
 * told as ends; a question or a permission is told at once. News is gathered for a moment, so that several ends are one
 * post. A turn's post, what it told and what it cost are one write (`ChatStore.endTurn`): a bot that dies in a turn runs
 * it again and nothing is told twice.
 *
 * Nothing starts in a chat before `boot` has found out what became of what the last process left on its way in it.
 */

import { currentDisplayLang } from '@soma/common/i18n';
import type { HostTurnBlock } from '../../agent-runtime/host-tool-turn';
import { DATA_DIR } from '../../env-paths';
import { Logger } from '../../logger';
import { byNumber, type ProjectTaskView } from '../board';
import { projectPromptOf } from '../prompt';
import { type Project, projectVault, type TaskCut } from '../vault';
import { isAtHome, isPrivate, seesPost, seesTask } from './access';
import { actArgsOf, doAct } from './act-desk';
import { ACT_NAMES, type ActName } from './acts';
import { APPROVAL_LASTS_MS } from './approvals';
import { fileBlock, keepChatFile, readChatFile } from './files';
import { OrderDesk, type OrderGiven } from './orders';
import { type ChatFileData, type ChatHost, REMIND_AFTER_MS, type Reminder, type TaskWait } from './port';
import { decidedSince } from './requests';
import {
  type ChatAct,
  type ChatEvent,
  type ChatFile,
  type ChatOrder,
  type ChatPost,
  type ChatState,
  ChatStore,
  type ChatSuggestion,
  type ChatTurn,
  isOrderOf,
  isSaid,
  isWait,
  newChatId,
  type TurnEnd,
  waitId,
} from './store';
import { namesTask, TurnTools } from './tools';
import { CHAT_PROMPT, messageText, NOTHING_NEW, postsText, reportText, splitNext, withTaskLinks } from './words';

const logger = new Logger('ProjectChat');

/** Starting points, not measurements (.prd/51 §3). */
export const NEWS_QUIET_MS = 8_000;
export const NEWS_WAIT_MAX_MS = 30_000;
/** A task stands still until its request is answered: that is looked at sooner, and without the ends of others. */
export const WAIT_QUIET_MS = 1_500;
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
const NOT_TOLD = '작업 소식을 정리하지 못했습니다. 아래 작업에서 직접 확인해 주세요.';
const NOT_UP = '봇이 다시 시작하는 중입니다. 잠시 뒤에 눌러 주세요';
const NO_ACT = '이 제안은 더는 할 수 없습니다. 채팅에 말하면 합니다';
const DONE_ACT = '이미 답한 제안입니다';
const NOT_YOURS = '이 프로젝트에 지시할 수 있는 사람만 답할 수 있습니다';
const OTHER_ACT =
  '그사이 이 작업이 닫히고 같은 스레드에서 다른 작업이 이어지고 있어 하지 않았습니다. 채팅에 말하면 다시 봅니다';
const CUT_ACT = '봇이 도중에 다시 시작했습니다. 됐는지 확인한 뒤 필요하면 다시 눌러 주세요';
const NO_IDEA = '이 제안은 여기서 시작할 수 없습니다. 채팅에 말하면 시작합니다';

/** The end of a task's turn, by the turn: the same end has the same number however often it is told. */
export const endId = (taskId: string, turnAt: number): string => `${taskId}:${turnAt}`;

/** A wait's number (`waitId`) for the DM: a turn may ask twice, and is asked for each; a form is one, however many parts of it are open. */
const reminderId = ({ taskId }: { taskId: string }, { kind, id, form = id, at }: TaskWait): string =>
  [taskId, form, ...(kind === 'question' && at ? [at] : [])].join(':');
/** The turn of a task the bot went down in. */
const cutEvent = (taskId: string, { since, at, request }: TaskCut): Omit<ChatEvent, 'state' | 'postId'> => ({
  id: endId(taskId, since),
  taskId,
  kind: 'interrupted',
  at,
  detail: `the bot went down in the middle of it${request ? `; no answer came to: ${request}` : ''}`,
});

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
  /** After a report that failed, and how many did, one after the other. */
  notBefore?: number;
  failures: number;
  /** What the last process left in it is settled. */
  settled: boolean;
  /** Its approvals are being looked at. */
  approving?: true;
}

export class ProjectChats {
  private readonly live = new Map<string, Live>();
  private clock?: ReturnType<typeof setInterval>;
  private up = false;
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
      // One that is new to a bot that is up has nothing behind it.
      live = { chat, desk: new OrderDesk(this.host, chat, filesOf), failures: 0, settled: this.up };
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

  /** Whether a task waits to be permitted this now: a post that told of it stays, and its yes would go nowhere. */
  stillWaits(taskId: string, id: string): boolean {
    return this.host.waitsOf(taskId).some((each) => each.id === id);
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
    const known = this.said(project.id, input.userId, requestId);
    if (known) return { post: known, made: false };
    const kept = files.map((file) => keepChatFile(this.dataDir, project.id, file));
    const lang = currentDisplayLang();
    const said = chat.say({
      ...given,
      requestId,
      ...(kept.length ? { files: kept } : {}),
      ...(lang === 'ko' ? {} : { lang }),
    });
    this.changed(project.id);
    this.poke(project.id);
    return said;
  }

  /** The post a request of this person has made already. */
  said(projectId: string, userId: string, requestId: string | undefined): ChatPost | undefined {
    const { chat } = this.of(projectId);
    if (!requestId || !chat.exists()) return undefined;
    return chat.read().posts.find((post) => post.requestId === requestId && post.userId === userId);
  }

  /** Words that wait for the project's owner: they take their turn once let in, or go no further. */
  private askLeave(project: Project, chat: ChatStore): void {
    for (const { id } of chat.read().posts.filter((post) => post.state === 'held')) {
      const leave = this.host.leaveFor(project, chat.post(id) as ChatPost);
      if (!leave) continue;
      if (leave === 'refused') chat.movePost(id, ['held'], 'refused');
      else chat.movePost(id, ['held'], 'queued', { letInBy: leave.by });
      this.changed(project.id);
    }
  }

  /** One that failed, or whose reply was cut before it came to what it changes (`ChatPost.holdsUp`). */
  sayAgain(projectId: string, postId: string): boolean {
    if (!this.active(projectId)) return false;
    const { chat } = this.of(projectId);
    const cut = chat.read().posts.some(({ id, holdsUp }) => id === postId && holdsUp);
    if (!chat.movePost(postId, cut ? ['failed', 'answered'] : ['failed'], 'queued', { again: true })) return false;
    this.changed(projectId);
    this.poke(projectId);
    return true;
  }

  /** Stop this reply while it is being written, and no later one. What it gave to tasks already goes on. */
  stop(projectId: string, turnId: string): boolean {
    const { stop, chat } = this.of(projectId);
    if (!stop || chat.read().turn?.id !== turnId) return false;
    stop.abort('user-stop');
    return true;
  }

  /** A press on a suggestion: the person who pressed starts it, once. */
  async start(project: Project, suggestionId: string, userId: string): Promise<OrderGiven> {
    const refused = (message: string): OrderGiven => ({ state: 'refused', message });
    const live = this.of(project.id);
    const { chat, desk } = live;
    if (!live.settled) return refused(NOT_UP);
    const tasks = byNumber(this.host.board(project));
    const known = chat.suggestion(suggestionId);
    // One in the older files is over, and whoever may not see its post does not hear of it.
    if (!known || !seesPost({ userId }, project, known.post, tasks)) return refused(NO_IDEA);
    const suggestion = chat.moveSuggestion(suggestionId, 'open', 'starting', { startedBy: userId });
    if (!suggestion) return refused('이미 시작한 제안입니다');
    let given: OrderGiven;
    try {
      const task = suggestion.taskId ? tasks.get(suggestion.taskId) : undefined;
      given =
        suggestion.taskId && !task
          ? refused('이 제안의 작업을 찾을 수 없습니다')
          : await desk.give(project, {
              runId: `press:${suggestion.id}`,
              rootPostId: suggestion.id,
              // The messages it has the words of are known to have gone there.
              posts: suggestion.posts ?? [suggestion.rootPostId],
              words: suggestion.words,
              userId,
              lang: currentDisplayLang(),
              title: suggestion.title,
              context: suggestion.context,
              about: known.post.about ?? [],
              ...(suggestion.files ? { files: suggestion.files } : {}),
              ...(task ? { task } : {}),
            });
    } finally {
      if (this.live.get(project.id) === live) {
        this.settleSuggestion(chat, suggestion);
        this.changed(project.id);
      }
    }
    return given;
  }

  /** What came of a press is what came of its order; without one it can be pressed again. */
  private settleSuggestion(chat: ChatStore, { id }: ChatSuggestion): void {
    const order = chat.read().orders.find((each) => each.rootPostId === id && each.state !== 'refused');
    if (!order) return void chat.moveSuggestion(id, 'starting', 'open');
    const { taskId, threadKey } = order;
    chat.moveSuggestion(id, 'starting', 'started', {
      ...(taskId ? { startedTaskId: taskId } : {}),
      ...(threadKey ? { startedThreadKey: threadKey } : {}),
    });
  }

  /** A press on what the project offered to do: it is done as whoever pressed, once, or it is over with a no. */
  async answerAct(
    project: Project,
    actId: string,
    userId: string,
    yes: boolean,
  ): Promise<{ ok: true; act: ChatAct } | { ok: false; message: string }> {
    const refused = (message: string) => ({ ok: false as const, message });
    const live = this.of(project.id);
    const { chat } = live;
    if (!live.settled) return refused(NOT_UP);
    const known = chat.act(actId);
    const seen = known && seesPost({ userId }, project, known.post, byNumber(this.host.board(project)));
    if (!seen || !(ACT_NAMES as readonly string[]).includes(known.act.act)) return refused(NO_ACT);
    if (!projectVault().mayInstruct(project, userId)) return refused(NOT_YOURS);
    const act = chat.moveAct(actId, 'open', yes ? 'doing' : 'declined', { by: userId });
    if (!act) return refused(DONE_ACT);
    this.changed(project.id);
    if (!yes) return { ok: true, act };
    const name = act.act as ActName;
    const failed: string[] = [];
    const did: string[] = [];
    const what = actArgsOf(act, this.host.langOf(userId));
    // Archived over it, also for a moment: what is left of it is asked for by nobody any more.
    const { shuts } = chat;
    const stands = () => chat.shuts === shuts && !!this.active(project.id);
    for (const { taskId, title, pin } of act.tasks) {
      const task = byNumber(this.host.board(project)).get(taskId);
      // Another task goes on in its thread now: nobody was asked about that one.
      if (task && task.taskId !== taskId && !taskId.startsWith('line:')) {
        failed.push(act.tasks.length > 1 ? `${title}: ${OTHER_ACT}` : OTHER_ACT);
        continue;
      }
      try {
        const done = await doAct(this.host, project, userId, name, task ?? { taskId }, what, { pin, stands });
        if (!done.ok) failed.push(act.tasks.length > 1 ? `${title}: ${done.message}` : done.message);
        else {
          did.push(taskId);
          // One after the other on record: what is done is not offered again when the bot dies over the next.
          try {
            if (this.live.get(project.id) === live) chat.moveAct(actId, 'doing', 'doing', { by: userId, did });
          } catch (error) {
            // It is done all the same, and not to be offered again.
            logger.warn('What was done of an offer was not written down', { projectId: project.id, taskId, error });
          }
        }
      } catch (error) {
        logger.error('An offer of a project’s chat was not done', { projectId: project.id, act: name, taskId, error });
        failed.push(act.tasks.length > 1 ? `${title}: ${CUT_ACT}` : CUT_ACT);
      }
    }
    if (this.live.get(project.id) !== live) return refused(NO_ACT);
    const error = failed.join('\n');
    const none = failed.length === act.tasks.length;
    const now = chat.moveAct(actId, 'doing', none ? 'open' : 'done', {
      ...(none ? {} : { by: userId }),
      ...(error ? { error } : {}),
    });
    this.changed(project.id);
    return none || !now ? refused(error) : { ok: true, act: now };
  }

  // ── What tasks do ──

  /**
   * Something ended in a task, or waits for a person. Written down; whether it is told now is asked later. `since`: when
   * the turn that ended had started. That a task stops because its project is archived is no news, then or when the
   * project is brought back.
   */
  taskNews(projectId: string, event: Omit<ChatEvent, 'state' | 'postId'>, since = event.at): void {
    if (!this.active(projectId)) return;
    const { chat } = this.of(projectId);
    if (since < (chat.read().shutAt ?? 0)) return;
    if (chat.addEvent(event)) this.poke(projectId);
  }

  /** What a task waits for a person with is news as well, seen on its card. */
  private noteWaits(project: Project, chat: ChatStore): void {
    for (const { taskId, group, sessionKey } of this.host.board(project).tasks) {
      const waits = group === 'answer' && sessionKey ? this.host.waitsOf(taskId) : [];
      for (const wait of waits) {
        chat.addEvent({ id: waitId(taskId, wait), taskId, kind: wait.kind, at: this.now(), detail: wait.text });
      }
    }
  }

  // ── The project itself ──

  /** The project was archived: what runs stops, and what waited is over. Bringing it back starts nothing. */
  close(projectId: string): void {
    const live = this.of(projectId);
    live.stop?.abort('project-archived');
    clearTimeout(live.timer);
    live.chat.shut();
  }

  /** The project was deleted: its folder is empty, and nothing here may write it again. */
  forget(projectId: string): void {
    const live = this.live.get(projectId);
    live?.stop?.abort('project-deleted');
    live?.chat.retire();
    clearTimeout(live?.timer);
    this.live.delete(projectId);
  }

  // ── The loop ──

  /** After the bot's sessions are back: what the last process left of orders on their way, a turn it died in, and news. */
  async boot(): Promise<void> {
    this.clock ??= setInterval(() => this.lookAgain(), LOOK_AGAIN_MS);
    this.clock.unref?.();
    const left = projectVault()
      .all()
      .map((project) => ({ project, live: this.of(project.id) }));
    this.up = true;
    // Side by side: a task that takes its time holds up the chat of no other project.
    await Promise.all(left.map(({ project, live }) => this.settle(project, live)));
  }

  private async settle(project: Project, live: Live): Promise<void> {
    const { chat, desk } = live;
    try {
      // Archived by a process that did not live to close it.
      if (project.status !== 'active') chat.shut();
      else {
        this.hearMissed(project);
        if (chat.exists()) {
          await desk.finish(project, true);
          for (const post of chat.read().posts) {
            for (const each of post.suggestions ?? []) if (each.state === 'starting') this.settleSuggestion(chat, each);
            for (const each of post.acts ?? []) {
              if (each.state !== 'doing') continue;
              const { did = [] } = each;
              const left = each.tasks.filter(({ taskId }) => !did.includes(taskId));
              if (left.length) chat.moveAct(each.id, 'doing', 'open', { error: CUT_ACT, tasks: left });
              else chat.moveAct(each.id, 'doing', 'done', { by: each.by });
            }
          }
        }
      }
    } catch (error) {
      // An order that is still open is not given again: it is looked for every now and then (`lookAgain`).
      logger.error('A project’s chat did not come back whole', { projectId: project.id, error });
    }
    live.settled = true;
    this.poke(project.id);
    await this.honour(project.id, live);
  }

  /** The ends the last process did not live to tell its chat, and the turns it died in: only the records know them. */
  private hearMissed(project: Project): void {
    const vault = projectVault();
    for (const { taskId, unheard, cut } of vault.tasks(project.id)) {
      if (unheard !== undefined) {
        const failed = byNumber(this.host.board(project)).get(taskId)?.note === 'failed';
        const kind = failed ? 'failed' : 'done';
        this.taskNews(project.id, { id: endId(taskId, unheard), taskId, kind, at: this.now() }, unheard);
        vault.heard(taskId, unheard);
      }
      if (cut) this.taskNews(project.id, cutEvent(taskId, cut), cut.since);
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

  private giveUp(project: Project, { chat, desk }: Live, turn: ChatTurn): void {
    const holdsUp = desk.suspended(project, turn.userId, turn.postIds).length > 0;
    const end = { posts: 'failed', error: TOO_OFTEN, told: true, holdsUp } as const;
    chat.endTurn(turn.id, turn.kind === 'report' ? { ...end, post: this.bareReport(project, chat, turn) } : end);
  }

  /** A report that never comes to its end would hold every later one back: it names its tasks, and no more. */
  private bareReport(project: Project, chat: ChatStore, turn: ChatTurn): TurnEnd['post'] {
    const tasks = byNumber(this.host.board(project));
    const events = chat.read().events.filter((event) => turn.eventIds.includes(event.id));
    const told = [...new Set(events.map(({ taskId }) => tasks.get(taskId)?.taskId ?? taskId))];
    const about = told.filter((taskId) => {
      const task = tasks.get(taskId);
      return !task || isPrivate(task);
    });
    return {
      id: newChatId('a'),
      text: NOT_TOLD,
      cut: 'failed',
      tasks: told.map((taskId) => ({ taskId, how: 'report' })),
      ...(about.length ? { about } : {}),
    };
  }

  /** Cards changed, or the project's owner answered someone: every chat sees whether something is to be done. */
  look(): void {
    for (const [projectId, live] of this.live) {
      // Also while it answers someone: a request it does not come to is shown to its person all the same.
      if (live.stop) this.noteOpen(projectId, live);
      this.poke(projectId);
      void this.honour(projectId, live);
    }
  }

  private noteOpen(projectId: string, { chat }: Live): void {
    try {
      const project = this.active(projectId);
      if (project && chat.exists() && chat.read().openedAt) this.noteWaits(project, chat);
    } catch (error) {
      logger.error('What tasks ask was not noted', { projectId, error });
    }
  }

  /** What a person approved here goes on by itself: the next one once the one before is merged, and its permission. */
  private async honour(projectId: string, live: Live): Promise<void> {
    if (live.approving || !live.settled || this.down) return;
    live.approving = true;
    try {
      const project = this.active(projectId);
      // What someone has just written may change it: that is read first.
      if (!project || !live.chat.exists() || live.chat.hasNewWords()) return;
      if (await live.desk.release(project)) this.changed(projectId);
      await live.desk.permitMerges(project);
    } catch (error) {
      logger.error('What was approved in a project’s chat did not go on', { projectId, error });
    } finally {
      live.approving = undefined;
    }
  }

  private lookAgain(): void {
    for (const [projectId, live] of this.live) {
      void this.findOrders(projectId, live);
      this.remind(projectId, live);
    }
    this.look();
  }

  /** Whether an approval of its writer waits because of this post now: not once they approved anew, or a day went by. */
  holds(project: Project, { id, userId }: ChatPost): boolean {
    const { chat, desk } = this.of(project.id);
    return desk.suspended(project, userId).some((order) => chat.unreadSince(order).some((post) => post.id === id));
  }

  /** Whether this order is of that project's chat. */
  gave(projectId: string, orderId: string): boolean {
    const { chat } = this.of(projectId);
    return chat.exists() && chat.read().orders.some(({ id }) => id === orderId);
  }

  /** Why an order of a project's chat that waited in a task's line is not to start a turn there (`OrderDesk.passed`). */
  passed(projectId: string, orderId: string, ask = false): string | undefined {
    const project = this.active(projectId);
    const { chat, desk } = this.of(projectId);
    const no = project && chat.exists() ? desk.passed(project, orderId, ask) : undefined;
    if (no && !ask) this.changed(projectId);
    return no;
  }

  private async findOrders(projectId: string, { chat, desk, settled }: Live): Promise<void> {
    try {
      const project = this.active(projectId);
      if (project && settled && chat.exists() && (await desk.finish(project, false))) this.changed(projectId);
    } catch (error) {
      logger.error('A project’s open orders were not looked for', { projectId, error });
    }
  }

  /**
   * What has waited for a person for a while is told them in Slack, once: a question, a permission. All other news stays
   * in the chat. Also while the chat answers someone: the task waits all the same.
   */
  private remind(projectId: string, { chat, settled }: Live): void {
    try {
      const project = this.active(projectId);
      if (!project || !settled || this.down || !chat.exists() || !chat.read().openedAt) return;
      const open = this.host
        .board(project)
        .tasks.filter(({ group, sessionKey }) => group === 'answer' && sessionKey)
        .flatMap((task) => this.host.waitsOf(task.taskId).map((wait) => ({ task, wait, id: reminderId(task, wait) })))
        .filter(({ wait }) => !wait.told);
      const seen = chat.seeWaits(open.map(({ id, wait: { by } }) => ({ id, by })));
      const people = new Map<string, Reminder[]>();
      const due: string[] = [];
      for (const { task, wait, id } of open) {
        const { at = 0, by, remindedAt } = seen.get(id) ?? {};
        // It may have asked before the chat was there to see it.
        const since = wait.at ?? at;
        if (remindedAt !== undefined || this.now() - since < REMIND_AFTER_MS) continue;
        // The project was put away with it: bringing it back asks nobody.
        if (since <= (chat.read().shutAt ?? 0)) continue;
        due.push(id);
        const asked = [by ?? wait.by, task.ownerId, project.ownerId];
        const userId = asked.find((each) => !!each && this.host.reads(project, each, task));
        if (!userId) continue;
        const title = task.title || task.request;
        const said = {
          ...(wait.kind === 'question' ? { text: wait.text } : {}),
          ...(wait.at === undefined ? {} : { at: wait.at }),
        };
        people.set(userId, [
          ...(people.get(userId) ?? []),
          { taskId: task.taskId, wait: wait.form ?? wait.id, title, kind: wait.kind, ...said },
        ]);
      }
      if (!due.length) return;
      chat.reminded(due);
      // The page shows them by now, whatever the project is busy with.
      this.changed(projectId);
      const { shuts } = chat;
      const still = () => chat.shuts === shuts && !!this.active(projectId);
      for (const [userId, waits] of people) {
        this.host
          .remind(project, userId, waits, still)
          .catch((error) => logger.warn('A person was not told what waits for them', { projectId, userId, error }));
      }
    } catch (error) {
      logger.error('What waits in a project was not looked for', { projectId, error });
    }
  }

  /** What the event tells of is still open, and the project has not answered it a moment ago. */
  private openWait(event: ChatEvent): TaskWait | undefined {
    const wait = isWait(event) ? this.host.waitsFor(event.taskId) : undefined;
    if (!wait || event.id !== waitId(event.taskId, wait)) return undefined;
    const { decided } = event;
    // An answer that went out and changed nothing for so long is none.
    return decided && decided.state !== 'lost' && this.now() - decided.at < REMIND_AFTER_MS ? undefined : wait;
  }

  /**
   * The requests that are for people to answer now, by task: the project has looked at them and left them, or it has not
   * come to it for so long that they are shown all the same.
   */
  requests(projectId: string): Map<string, TaskWait> {
    const open = new Map<string, TaskWait>();
    const { chat } = this.of(projectId);
    if (!chat.exists()) return open;
    const { events, turn } = chat.read();
    for (const event of events) {
      const wait = this.openWait(event);
      if (!wait) continue;
      // Also while it is being looked at: a model that hangs holds nobody up.
      const late = this.now() - (wait.at ?? event.at) >= REMIND_AFTER_MS;
      const looked = event.state !== 'pending' && !turn?.eventIds.includes(event.id);
      if (looked || late) open.set(event.taskId, wait);
    }
    return open;
  }

  /** The pages hear that something changed. What a listener throws is not the chat's end. */
  private changed(projectId: string): void {
    try {
      this.host.changed(projectId);
    } catch (error) {
      logger.error('The pages of a project’s chat were not told', { projectId, error });
    }
  }

  /** Start what may start now. It never throws, whoever calls: what could not be written is tried again (`lookAgain`). */
  private poke(projectId: string): void {
    try {
      this.next(projectId);
    } catch (error) {
      logger.error('A project’s chat did not go on', { projectId, error });
    }
  }

  private next(projectId: string): void {
    const live = this.of(projectId);
    const project = this.active(projectId);
    if (!project || this.down || live.stop || !live.settled || !live.chat.exists()) return;
    clearTimeout(live.timer);
    const { chat } = live;
    this.askLeave(project, chat);
    // One that did not come to its end: the bot died in it.
    const left = chat.read().turn;
    if (left && left.tries >= TRIES_MAX) this.giveUp(project, live, left);
    else if (left) {
      void this.run(project, chat.retryTurn() ?? left);
      return;
    }
    const { posts } = chat.read();
    const first = posts.find((post) => post.state === 'queued');
    if (first) {
      const batch: ChatPost[] = [];
      for (const post of posts.filter((each) => each.state === 'queued')) {
        if (post.userId !== first.userId || post.letInBy !== first.letInBy) break;
        // Words that were sent again are older than they look: what was said since is not one message with them.
        if (batch.length && (post.again || first.again)) break;
        batch.push(post);
      }
      void this.run(project, this.begin(chat, 'person', first.userId, batch, []));
      return;
    }
    const all = this.newsToTell(project, chat);
    const waits = all.filter(isWait);
    const news = waits.length ? waits : all;
    if (!news.length) {
      live.readySince = undefined;
      return;
    }
    const now = this.now();
    live.readySince ??= now;
    // From when the last of them came to rest, not from when its turn ended: a goal's next step may only be starting.
    const latest = Math.max(live.readySince, ...news.map((event) => event.at));
    const at = Math.max(
      Math.min(latest + (waits.length ? WAIT_QUIET_MS : NEWS_QUIET_MS), live.readySince + NEWS_WAIT_MAX_MS),
      live.notBefore ?? 0,
    );
    if (at > now) {
      live.timer = setTimeout(() => this.poke(projectId), at - now);
      live.timer.unref?.();
      return;
    }
    live.readySince = undefined;
    void this.run(project, this.begin(chat, 'report', project.ownerId, [], news));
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
      if (isWait(event)) {
        const open = this.stillWaits(event.taskId, event.id.slice(event.taskId.length + 1));
        const answered = !!event.decided && event.decided.state !== 'lost';
        if (!open || answered) over.push(event.id);
        return open && !answered;
      }
      return !this.host.goesOn(event.taskId);
    });
    chat.dropEvents(over);
    // Those of one private conversation together: what follows from them can be given there.
    const readers = (event: ChatEvent) => {
      const task = tasks.get(event.taskId);
      return task && !isPrivate(task) ? 'all' : `${task?.channelId} ${task?.ownerId}`;
    };
    return ready.filter((event) => readers(event) === readers(ready[0]));
  }

  private async run(project: Project, turn: ChatTurn): Promise<void> {
    const live = this.of(project.id);
    live.stop = new AbortController();
    this.changed(project.id);
    try {
      await this.turn(project, turn, live, live.stop.signal);
    } catch (error) {
      logger.error('A turn of a project’s chat was not brought to its end', { projectId: project.id, error });
    }
    live.stop = undefined;
    live.growing = undefined;
    if (this.live.get(project.id) !== live) return;
    this.changed(project.id);
    this.poke(project.id);
    void this.honour(project.id, live);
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
    let gone = false;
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
      over: () => gone || signal.aborted || this.live.get(project.id) !== live,
      reads: (about) => chat.noteReads(turn.id, about),
      ...(turn.kind === 'person'
        ? {
            said: {
              postIds: turn.postIds,
              at: Math.max(...posts.map((post) => post.at)),
              words: posts.map((post) => post.text).join('\n\n'),
              files: posts.flatMap((post) => (post.files ?? []).map((file) => file.id)),
              posts,
            },
          }
        : {}),
      reported,
      signal,
    });

    // What an earlier try had read holds for this one, whatever it gave.
    if (turn.kind === 'person') for (const name of posts.flatMap((post) => post.about ?? [])) tools.about.add(name);
    // Their word may have ended an approval in a task they do not know of.
    const known = (order: ChatOrder) => {
      const task = order.takenBack && host.board(project).tasks.find((each) => isOrderOf(order, each));
      return !order.takenBack || (!!task && seesTask({ userId: turn.userId }, project, task));
    };
    const given = chat.ordersFor(turn.id, runId, turn.postIds).filter(known);
    for (const order of chat.triedFor(turn.id, runId, turn.postIds).filter(known)) tools.recall(order);
    if (turn.tries > 1) for (const id of decidedSince(chat, turn.at)) tools.decided.add(id);

    let result: Awaited<ReturnType<ChatHost['think']>>;
    try {
      const account = await host.account(project, turn.userId);
      const content = [
        { type: 'text' as const, text: this.earlier(project, chat, turn, tools) },
        ...(turn.kind === 'person'
          ? this.message(project, posts, given, live, await this.asksOf(project, turn.userId, tools))
          : [{ type: 'text' as const, text: await this.news(project, chat, events, given, tools) }]),
      ];
      // What it starts with may be of private tasks, too.
      tools.keepReads();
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
          live.growing = { text: splitNext(text).text, userId: turn.userId };
          host.growing(project.id);
        },
      });
    } catch (error) {
      logger.error('A turn of a project’s chat did not run', { projectId: project.id, turn: turn.kind, error });
      const said = (error as { code?: string }).code === 'LLMUX_UNAVAILABLE' ? (error as Error).message : FAILED;
      result = { end: 'failed', text: '', error: said };
    }
    gone = true;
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
    const { text: words, next } = splitNext(result.text);
    const said = words.trim();
    // Nothing said and nothing given or shown is no answer to a person: they can ask again.
    const empty = turn.kind === 'person' && result.end === 'done' && !said;
    const { events } = chat.read();
    const decided = events.flatMap((event) => (tools.decided.has(event.id) && event.decided ? [event.decided] : []));
    const acts: ChatAct[] = [
      // One that the bot died over may be done or not: it can be asked for again.
      ...tools.acts.map((act) => (act.state === 'doing' ? { ...act, state: 'open' as const, error: CUT_ACT } : act)),
      // One that a stop came upon ends by itself, and says so there (`ChatStore.noteAct`).
      ...(tools.underWay ? [tools.underWay] : []),
    ];
    const did = tools.refs.length + tools.suggestions.length + tools.results.length + acts.length + decided.length > 0;
    const failed = result.end === 'failed' || tools.unwritten || (empty && !did);
    if (failed) logger.warn('A turn of a project’s chat failed', { projectId: project.id, error: result.error });
    // A failed turn says something only when it gave something to a task: whoever asked must know that.
    const mute = failed && !tools.refs.length && !decided.length && !acts.length;
    const failures = turn.kind === 'report' ? (mute ? live.failures + 1 : 0) : live.failures;
    const bare = failures >= TRIES_MAX;
    live.failures = bare ? 0 : failures;
    const silent = turn.kind === 'report' && said === NOTHING_NEW && !did;
    const text = silent || said === NOTHING_NEW ? '' : withTaskLinks(said, project.id, tools.met);
    const about = [...tools.about, ...tools.unnamed, ...tools.unmade];
    // Only what the page showed them with it: a task's card has the first thing it waits for, the post names any other.
    const asked = tools.asked.filter(
      ({ taskId, id, text: what }) =>
        namesTask(text, taskId) &&
        (tools.asked.find((each) => each.taskId === taskId)?.id === id || text.includes(what)),
    );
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
    const whole: TurnEnd['post'] = {
      id: newChatId('a'),
      text,
      ...(next && !failed ? { next } : {}),
      ...(shown.length ? { tasks: shown } : {}),
      ...(tools.suggestions.length ? { suggestions: tools.suggestions } : {}),
      ...(decided.length ? { decided } : {}),
      ...(tools.results.length ? { results: tools.results } : {}),
      ...(acts.length ? { acts } : {}),
      ...(cut ? { cut } : {}),
      ...(about.length ? { about } : {}),
      ...(asked.length ? { asked } : {}),
    };
    const post = bare ? this.bareReport(project, chat, turn) : mute || silent ? undefined : whole;
    const spent = [...(result.usage ? [result.usage] : []), ...tools.readings.usages];
    const sum = (count: (usage: (typeof spent)[number]) => number | undefined) =>
      spent.reduce((total, usage) => total + (count(usage) ?? 0), 0);
    chat.endTurn(turn.id, {
      ...(post ? { post } : {}),
      posts: failed ? 'failed' : 'answered',
      told: !mute || bare,
      ...(failed ? { error: result.error && /llmux/i.test(result.error) ? result.error : FAILED } : {}),
      // Cut short, it may not have come to what changes an approval.
      ...(cut || tools.unsettled.size
        ? { holdsUp: live.desk.suspended(project, turn.userId, turn.postIds).length > 0 }
        : {}),
      about,
      ...(spent.length
        ? {
            usage: {
              costUsd: sum((usage) => usage.totalCostUsd),
              tokens: {
                input: sum((usage) => usage.inputTokens),
                output: sum((usage) => usage.outputTokens),
                cacheWrite: sum((usage) => usage.cacheCreationInputTokens),
                cacheRead: sum((usage) => usage.cacheReadInputTokens),
              },
            },
          }
        : {}),
    });
    if (turn.kind === 'report') live.notBefore = live.failures ? this.now() + RETRY_MS : undefined;
  }

  // ── What a turn reads ──

  /**
   * The conversation so far. A post about a private task is left out but for the fact that there was one, unless it is
   * one in the project's own channel: what comes of this turn is mostly read there too.
   */
  private earlier(project: Project, chat: ChatStore, turn: ChatTurn, tools: TurnTools): string {
    const tasks = byNumber(this.host.board(project));
    const posts: Parameters<typeof postsText>[0][number][] = [];
    let chars = 0;
    for (const post of [...chat.read().posts].reverse()) {
      if (turn.postIds.includes(post.id) || !isSaid(post)) continue;
      if (!seesPost({ userId: turn.userId }, project, post, tasks)) continue;
      const seen = (post.about ?? []).every((name) => isAtHome(project, tasks.get(name)));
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

  /** What tasks that others see too ask this person now. A private one is met only when they speak of it. */
  private async asksOf(project: Project, userId: string, tools: TurnTools): Promise<object[]> {
    const asks = this.host.board(project).tasks.filter((task) => {
      const wait = !isPrivate(task) || isAtHome(project, task) ? this.host.waitsFor(task.taskId) : undefined;
      return !!wait && (wait.by ?? task.ownerId ?? project.ownerId) === userId;
    });
    return Promise.all(
      asks.map(async (task) => {
        tools.meet(task);
        const shown = tools.stood(task) ? { shownToThem: true } : {};
        return { task: task.taskId, title: task.title || task.request, ...shown, ...(await tools.request(task)) };
      }),
    );
  }

  private message(
    project: Project,
    posts: readonly ChatPost[],
    given: readonly ChatOrder[],
    { desk }: Live,
    requests: readonly object[],
  ): HostTurnBlock[] {
    const tasks = byNumber(this.host.board(project));
    // Read by whoever reads the answer: of a private task only that there is one.
    const suspended = (posts[0] ? desk.suspended(project, posts[0].userId) : []).map((order) => {
      const task = tasks.get(order.taskId ?? '');
      return !task || isPrivate(task) || order.about?.length ? undefined : order;
    });
    const named = posts.map((post) => ({ post, name: this.host.nameOf(post.userId) }));
    const files = posts
      .flatMap((post) => post.files ?? [])
      .map((file) => fileBlock(readChatFile(this.dataDir, project.id, file)));
    return [...files, { type: 'text', text: messageText(named, given, this.now(), requests, suspended) }];
  }

  private async news(
    project: Project,
    chat: ChatStore,
    events: readonly ChatEvent[],
    given: readonly ChatOrder[],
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
        const order = task && chat.workOrderOf(task);
        const wait = task ? tools.waits(task) : this.host.waitsFor(event.taskId);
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
          ...(task && isWait(event) ? { request: await tools.request(task) } : {}),
          ...(task ? { results: tools.resultsOf(task) } : {}),
          answer,
          ...(order?.state === 'sent' ? { askedFor: order.words } : {}),
        };
      }),
    );
    const late = this.now() - APPROVAL_LASTS_MS;
    const held = chat.read().orders.filter((order) => {
      const { approval, state, about = [] } = order;
      // Of a private task only what the report is about anyway may be in it.
      return !!approval?.after && !approval.over && state !== 'refused' && approval.at > late && !about.length;
    });
    return reportText(items, given, held);
  }
}
