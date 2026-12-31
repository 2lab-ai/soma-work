/**
 * Giving a task its order, once. It is written down before it is sent, and the number it has then goes along into the
 * task (`ProjectTask.orderId`, a turn's `clientRef`, a message that waits in a line). A bot that died in between looks
 * for that number when it is back: the order arrived, or it is sent now. The model is not asked to give it again.
 *
 * Whoever gives it — the model, a person's press on a suggestion, a bot that finishes what the last one began — the
 * same two things are asked here before it goes: whether all who read the task's conversation may read what the order
 * was made of, and whether the task waits for something else than this.
 *
 * An order may carry a person's approval (`ChatApproval`). One for a merge that comes after another task's is held here
 * and sent once that one is merged (`release`); a permission a task asks later for the very merge that was approved is
 * given here as well (`permitMerges`). Both are asked again, then, whether the person still may.
 */

import { createHash } from 'node:crypto';
import { type DisplayLang, runWithDisplayLang, translateText, trIn } from '@soma/common/i18n';
import { Logger } from '../../logger';
import { byNumber, type ProjectTaskView } from '../board';
import { type Project, projectVault } from '../vault';
import { isPrivate, type Room, readersSee } from './access';
import { APPROVAL_LASTS_MS, leaveToMerge, prKey } from './approvals';
import { type ChatFileData, type ChatHost, fitsWait, type OrderSent } from './port';
import { type ChatApproval, type ChatOrder, type ChatStore, isOrderOf } from './store';
import { answerText, decidedText, earlierTaskText, orderText, sameWords, takenBackText } from './words';

const logger = new Logger('ProjectChatOrders');

/** An order nobody has found in its task for this long did not arrive. */
export const ORDER_LOST_MS = 10 * 60_000;
/** A starting point, not a measurement (.prd/50 O14). */
export const NEW_TASKS_PER_TURN = 8;

export interface OrderInput {
  /** `<turn>#<try>`, or a press. */
  runId: string;
  rootPostId: string;
  words: string;
  /** Only a person's own words go: `some` of their message, and another part is another order, or `all` of it. */
  part?: 'some' | 'all';
  /** What whoever gives those words has read all the same. */
  read?: string[];
  /** The messages the words are of, when there are several. */
  posts?: string[];
  userId: string;
  /** The language of the page a suggestion was pressed on, or of the order it follows from. */
  lang?: DisplayLang;
  letInBy?: string;
  title: string;
  context?: string;
  files?: string[];
  /** The private tasks whose content whoever gives it has read. */
  about: Iterable<string>;
  /** The task it goes on in; none: a new one. */
  task?: ProjectTaskView;
  /** The question it answers: then the person's words go, and nothing the project adds. */
  answers?: string;
  /** The person's words by which they allow what the question asks, as the host found them. */
  leave?: string;
  /** `words` are the project's own answer. */
  decided?: true;
  /** What the person approved with their words, already looked up. */
  approval?: ChatApproval;
  /** What of earlier approvals does not stand any more, for a task that was told of them. */
  takenBack?: { things: readonly string[]; after: readonly string[] };
  /** Whether whoever gives it still does: asked right before it is written down. */
  stands?: () => boolean;
  /** Of an approval: whether nothing has been written since it was read. Otherwise that comes first, and it waits. */
  fresh?: () => boolean;
  own?: true;
}

export type OrderGiven =
  /** `about`: the task's name, when not everyone may know of the task. */
  | { state: 'sent' | 'unknown' | 'held'; order: ChatOrder; again: boolean; note?: string; about?: string }
  | { state: 'refused'; message: string; limited?: true; about?: string };

const OTHERS_READ =
  '비공개 작업에서 읽은 내용이 들어 있어, 다른 사람도 읽는 대화에는 보내지 않았습니다. 필요한 말은 그 작업에 직접 써 주세요';
const SHUT = '프로젝트를 보관해서 보내지 않았습니다';
const UNSURE = '닿았는지 확인하지 못했습니다';
const NOT_ASKED = '이 작업은 지금 다른 것에 대한 답을 기다립니다. 작업에서 먼저 답해 주세요';
const LAPSED = '승인한 지 하루가 지났습니다';
const STOPPED = '보내기 전에 멈췄습니다';
const NOT_MERGED = '먼저 병합할 PR이 병합되지 않고 닫혔습니다';
const MAY_NOT = '승인한 사람이 이제 이 작업에 지시할 수 없습니다';
const NO_TASK_LEFT = '작업을 찾을 수 없습니다';

/** How the pull requests stand on the cards of a project's tasks. */
export function pullRequestStates(tasks: readonly Pick<ProjectTaskView, 'links'>[]): ReadonlyMap<string, string> {
  const states = new Map<string, string>();
  for (const { kind, url, state = '' } of tasks.flatMap(({ links }) => links)) {
    const key = kind === 'pr' ? prKey(url) : undefined;
    // One that several tasks have: a merge that one of them knows of has happened.
    if (key && states.get(key) !== 'merged') states.set(key, state);
  }
  return states;
}

/** Asked of the project as it is now, whatever a turn began with. */
export function mayNow(projectId: string, userId: string, taskId?: string): boolean {
  const project = projectVault().get(projectId);
  return project?.status === 'active' && projectVault().mayInstruct(project, userId, taskId);
}

export class OrderDesk {
  /** The orders that are being sent now: what becomes of them is not to be guessed at. */
  private readonly flying = new Set<string>();

  constructor(
    private readonly host: ChatHost,
    private readonly chat: ChatStore,
    private readonly filesOf: (ids: readonly string[]) => ChatFileData[],
  ) {}

  async give(project: Project, input: OrderInput): Promise<OrderGiven> {
    const { task, answers, context, approval } = input;
    if (!task) return this.once(project, input);
    const about = [...input.about];
    // What is held is held against what the task waits for when it goes.
    if (approval?.after) {
      const readable = this.mayRead(project, about, task);
      return readable ? this.once(project, input) : { state: 'refused', message: OTHERS_READ };
    }
    const no = this.refusal(project, { about, answers }, task) ?? this.letIn(project, input, task);
    if (no) return { state: 'refused', message: no };
    if (task.sessionKey && !task.over) return this.once(project, input);
    // A closed one comes back with its conversation; when it cannot, a new task gets what is on record of it.
    const { shuts } = this.chat;
    const back = await this.host.reopen(project, task.taskId, input.userId);
    if (this.chat.shuts !== shuts) return { state: 'refused', message: SHUT };
    if (input.stands && !input.stands()) return { state: 'refused', message: STOPPED };
    if (back.ok) return this.once(project, { ...input, task: { ...task, taskId: back.taskId } });
    // Neither an answer nor an approval is for another task. And a new one would get what is on record of the old one,
    // and be somewhere else: that is not these words alone.
    if (answers || approval || input.part) return { state: 'refused', message: back.message };
    const { task: _closed, ...rest } = input;
    const told = (lang: DisplayLang) => [earlierTaskText(task, lang), context].filter(Boolean).join('\n\n');
    const given = await this.once(
      project,
      { ...rest, context: told(this.langFor(input)), about: isPrivate(task) ? [...about, task.taskId] : about },
      // The same order whatever language it is written in: one that was given before a restart is found again.
      told('ko'),
    );
    return given.state === 'refused'
      ? given
      : { ...given, note: `The closed task could not be opened again: ${back.message}` };
  }

  /** Why an order may not go into this task now. */
  private refusal(
    project: Project,
    order: Pick<ChatOrder, 'about' | 'answers'>,
    task: ProjectTaskView,
  ): string | undefined {
    if (!this.mayRead(project, order.about, task)) return OTHERS_READ;
    return fitsWait(order, this.host.waitsFor(task.taskId)) ? undefined : NOT_ASKED;
  }

  /** Whether others read this task who may not know of all that was read: only a person's own words go there. */
  readByOthers(project: Project, about: Iterable<string>, task: ProjectTaskView): boolean {
    return !this.mayRead(project, [...about], task);
  }

  private mayRead(project: Project, about: readonly string[] | undefined, room: Room): boolean {
    if (!about?.length) return true;
    const tasks = byNumber(this.host.board(project));
    return about.every((name) => {
      const order = tasks.has(name) ? undefined : this.chat.read().orders.find((each) => hiddenName(each) === name);
      const { userId: ownerId, channelId } = order ?? {};
      const other = tasks.get(name) ?? (ownerId && channelId ? { taskId: name, ownerId, channelId } : undefined);
      // One nothing is known of any more goes nowhere.
      return !!other && readersSee(project, room, other);
    });
  }

  /** Their own choice, else that of the page the words came from or the press was made on. */
  private langFor({ userId, rootPostId, lang }: Pick<OrderInput, 'userId' | 'rootPostId' | 'lang'>): DisplayLang {
    const post = this.chat.read().posts.find(({ id }) => id === rootPostId);
    return this.host.langOf(userId) ?? lang ?? post?.lang ?? 'ko';
  }

  private async once(project: Project, input: OrderInput, known = input.context): Promise<OrderGiven> {
    const {
      task,
      context: _context,
      answers,
      about: read,
      part,
      leave,
      stands: _stands,
      fresh,
      takenBack,
      ...given
    } = input;
    const lang = this.langFor(input);
    const context = takenBack ? takenBackText(takenBack.things, takenBack.after, lang) : input.context;
    const target = task ? task.taskId : `new:${sameWords(input.title)}`;
    const { approval } = input;
    const ofPart = part === 'some' && !answers ? [input.words.replace(/\s+/g, ' ')] : [];
    // An approval is the same one by what it is for, however the words for it are cut.
    const { merge, deploy, other, after } = approval ?? {};
    const keys = (urls: readonly string[] = []) => urls.map((url) => prKey(url) ?? url).sort();
    const same = approval
      ? [input.rootPostId, target, answers, 'approved', keys(merge), deploy, other, keys(after)]
      : takenBack
        ? [input.rootPostId, target, 'taken back', keys(takenBack.things)]
        : [input.rootPostId, target, answers ?? sameWords(known ?? ''), ...ofPart];
    const key = createHash('sha256').update(JSON.stringify(same)).digest('hex');
    if (!task && this.startedIn(input.runId) >= NEW_TASKS_PER_TURN) {
      const message = `${NEW_TASKS_PER_TURN} new tasks are the most for one turn. Say what is left.`;
      return { state: 'refused', message, limited: true };
    }
    const about = [...read];
    const { order, made } = this.chat.beginOrder(
      {
        ...given,
        lang,
        key,
        how: task ? 'again' : 'new',
        text:
          !answers || approval
            ? orderText(input.words, context, lang, approval)
            : input.decided
              ? decidedText(input.words, lang, leave)
              : answerText(input.words, lang),
        ...(task ? { taskId: task.taskId } : {}),
        ...(answers ? { answers } : {}),
        ...(approval && context ? { context } : {}),
        ...(about.length ? { about } : {}),
      },
      approval?.after || fresh?.() === false ? 'held' : 'begun',
    );
    const { state } = order;
    let said: OrderGiven =
      made && state !== 'held'
        ? await this.send(project, order, fresh)
        : { state: state === 'sent' || state === 'held' ? state : 'unknown', order, again: !made };
    if (said.state === 'refused' && fresh?.() === false && this.chat.stands(order.id)) {
      this.chat.putBack(order.id);
      said = { state: 'held', order: this.current(order), again: false };
    }
    if (said.state === 'refused') this.chat.settleOrder(order.id, 'refused');
    if (said.state === 'refused' || said.about) return said;
    const room = byNumber(this.host.board(project)).get(said.order.taskId ?? said.order.threadKey ?? '');
    return room && isPrivate(room) ? { ...said, about: room.taskId } : said;
  }

  /** How many new tasks a turn started, over all of its runs. */
  private startedIn(runId: string): number {
    const turn = runId.split('#')[0];
    return this.chat
      .read()
      .orders.filter((each) => each.how === 'new' && each.state !== 'refused' && each.runId.split('#')[0] === turn)
      .length;
  }

  /** Why an approval that was given a while ago is none any more. */
  private lapsed(project: Project, { approval, userId }: ChatOrder, taskId: string): string | undefined {
    if (!approval) return undefined;
    if (!mayNow(project.id, userId, taskId)) return MAY_NOT;
    return this.chat.now() - approval.at > APPROVAL_LASTS_MS ? LAPSED : undefined;
  }

  /** Someone let in for one message: into the task it goes to, and no other. */
  private letIn(project: Project, input: OrderInput, { taskId }: ProjectTaskView): string | undefined {
    const { userId, letInBy } = input;
    const vault = projectVault();
    if (!letInBy || vault.mayInstruct(project, userId, taskId)) return undefined;
    const done = vault.allow(project.id, { userId, name: this.host.nameOf(userId), by: letInBy }, taskId);
    return done.ok ? undefined : done.message;
  }

  /** `refused` is not written down here: whoever sent it says it somewhere, in the same write where it can be. */
  private async send(project: Project, order: ChatOrder, mayGo = () => true): Promise<OrderGiven> {
    let sent: OrderSent;
    const { shuts } = this.chat;
    const goes = (channelId: string): string | undefined => {
      if (this.chat.shuts !== shuts) return SHUT;
      const room = { channelId, ownerId: order.userId };
      if (!this.mayRead(project, order.about, room)) return OTHERS_READ;
      // Before a word of it is there: whatever becomes of it, what is said of it here is not for everyone.
      if (isPrivate(room)) this.chat.settleOrder(order.id, 'begun', { hidden: true, channelId });
      return undefined;
    };
    const approved = JSON.stringify(order.approval);
    const stands = () =>
      mayGo() &&
      this.chat.shuts === shuts &&
      this.chat.stands(order.id) &&
      JSON.stringify(this.current(order).approval) === approved &&
      !(order.taskId && this.lapsed(project, order, order.taskId));
    this.flying.add(order.id);
    try {
      const files = this.filesOf(order.files ?? []);
      // What the thread is told on the way is for the person who asked, also when the bot sends it by itself.
      sent = await runWithDisplayLang(this.langFor(order), () =>
        order.how === 'new'
          ? this.host.startTask(project, order, files, goes)
          : this.host.sendToTask(project, order, files, stands),
      );
    } catch (error) {
      // It may have arrived all the same: it stays open, and `finish` looks for it.
      logger.error('An order of a project’s chat failed on its way', {
        projectId: project.id,
        orderId: order.id,
        error,
      });
      sent = { state: 'unknown' };
    } finally {
      this.flying.delete(order.id);
    }
    const went = sent.state === 'refused' ? {} : sent;
    const now = this.chat.settleOrder(order.id, sent.state === 'sent' ? 'sent' : 'begun', went) ?? order;
    const about = now.hidden ? { about: hiddenName(now) } : {};
    if (sent.state === 'refused') return { state: 'refused', message: sent.message, ...about };
    return { state: sent.state, order: now, again: false, ...about };
  }

  /**
   * The orders whose end is not known. `boot`: nothing of the last process is on its way any more, so one that is
   * nowhere is sent now. Otherwise it may still arrive; one that did not for long is given up. One that goes nowhere is
   * said in the chat: the turn that gave it is over. True: something was.
   */
  async finish(project: Project, boot: boolean): Promise<boolean> {
    let said = false;
    const { shuts } = this.chat;
    for (const order of this.chat.unsettledOrders()) {
      if (this.flying.has(order.id)) continue;
      const late = this.chat.now() - (order.freedAt ?? order.at) > ORDER_LOST_MS;
      try {
        const found = await this.host.findOrder(project, order);
        // Archived while it was looked for: that has closed them all.
        if (this.chat.shuts !== shuts) return said;
        if (found) this.chat.settleOrder(order.id, 'sent', found);
        else if (!this.chat.stands(order.id)) this.chat.settleOrder(order.id, 'refused');
        else if (boot) said = (await this.sendNow(project, order)) || said;
        else if (late) said = this.lose(project, order);
      } catch (error) {
        const { id: orderId } = order;
        logger.warn('An open order of a project’s chat was not looked for', { projectId: project.id, orderId, error });
        if (late && !boot) said = this.lose(project, order, UNSURE);
      }
    }
    return said;
  }

  /** Approvals whose turn has come go into their tasks; one that will not come is said in the chat. True: one moved. */
  async release(project: Project): Promise<boolean> {
    let moved = false;
    for (const order of this.chat.heldOrders()) {
      const { tasks } = this.host.board(project);
      const task = tasks.find((each) => isOrderOf(order, each));
      const states = pullRequestStates(tasks);
      const before = (order.approval?.after ?? []).map((url) => states.get(prKey(url) ?? ''));
      const why = task
        ? (this.lapsed(project, order, task.taskId) ?? (before.includes('closed') ? NOT_MERGED : undefined))
        : NO_TASK_LEFT;
      if (why) moved = this.lose(project, order, why);
      if (why || !task || !before.every((state) => state === 'merged')) continue;
      const wait = this.host.waitsFor(task.taskId);
      const answers = wait?.kind === 'question' && wait.id === order.answers ? order.answers : undefined;
      // It asks something else now: that is answered first.
      if (!fitsWait({ answers }, wait)) continue;
      // Its question was answered by someone meanwhile. What else was approved is work now.
      if (!answers) this.chat.retract(({ id, approval }, thing) => id === order.id && thing === approval?.answer);
      const free = this.chat.letGo(order.id, answers);
      if (!free) continue;
      moved = true;
      await this.sendNow(project, free);
    }
    return moved;
  }

  /** The permissions tasks have come to ask for merges a person approved here, and for nothing besides. */
  async permitMerges(project: Project): Promise<void> {
    const orders = () => this.chat.read().orders;
    const approved = orders().filter(({ approval }) => approval?.merge);
    const tasks = this.host.board(project).tasks.filter((task) => approved.some((order) => isOrderOf(order, task)));
    for (const task of tasks) {
      const wait = this.host.waitsFor(task.taskId);
      if (wait?.kind !== 'permission' || wait.card) continue;
      for (const permit of await this.host.permitsOf(task.taskId)) {
        const leave = () => {
          const now = leaveToMerge(permit.call, task, orders(), this.chat.now());
          return typeof now === 'object' && now.userId === permit.by && !permit.advisedAgainst ? now : undefined;
        };
        const yes = leave();
        if (!yes) continue;
        // Asked again right before it counts: taken back, or the project archived, while it was on its way.
        const stands = () => !!leave() && !this.chat.hasNewWords() && mayNow(project.id, yes.userId, task.taskId);
        const no = await this.host.permit(task.taskId, permit, { ...yes, stands });
        if (no) logger.warn('An approved merge was not permitted', { projectId: project.id, taskId: task.taskId, no });
      }
    }
  }

  /** What the last process did not live to send, into the task as it is now. True: it went nowhere, and that is said. */
  private async sendNow(project: Project, order: ChatOrder): Promise<boolean> {
    const task = this.host.board(project).tasks.find((each) => isOrderOf(order, each));
    if (!task && order.approval) return this.lose(project, order, NO_TASK_LEFT);
    const no = task && (this.lapsed(project, order, task.taskId) ?? this.refusal(project, order, task));
    if (no) return this.lose(project, order, no);
    const closed = !!task && !!order.approval && (!task.sessionKey || task.over);
    const goes = closed ? await this.opened(project, order, task) : this.addressed(order, task);
    if (typeof goes === 'string') return this.lose(project, order, goes);
    if (!order.approval) {
      const given = await this.send(project, goes);
      return given.state === 'refused' ? this.lose(project, goes, given.message) : false;
    }
    // As it stands now, and not ahead of what someone has just written: then it waits once more, and is written anew.
    const mayGo = () => !this.chat.hasNewWords();
    const now = this.written(goes);
    const given = mayGo() && this.chat.stands(order.id) ? await this.send(project, now, mayGo) : undefined;
    if (given && given.state !== 'refused') return false;
    const { approval } = this.current(order);
    // Taken back on its way it goes nowhere: whoever did so knows.
    if (!this.chat.stands(order.id)) this.chat.settleOrder(order.id, 'refused');
    else if (given && mayGo() && JSON.stringify(approval) === JSON.stringify(now.approval)) {
      return this.lose(project, goes, given.message);
    } else this.chat.putBack(order.id);
    return false;
  }

  private current(order: ChatOrder): ChatOrder {
    return this.chat.read().orders.find(({ id }) => id === order.id) ?? order;
  }

  /** An approval that goes later than it was given is written by what of it still stands. */
  private written(order: ChatOrder): ChatOrder {
    const { words, context, approval } = this.current(order);
    if (!approval) return order;
    const text = orderText(words, context, this.langFor(order), approval);
    return this.chat.settleOrder(order.id, 'begun', { text }) ?? order;
  }

  /** The order to its task by the number that has now: it has another one since it was closed and opened again. */
  private addressed(order: ChatOrder, task: ProjectTaskView | undefined): ChatOrder {
    if (!task || !order.taskId || order.taskId === task.taskId) return order;
    return this.chat.settleOrder(order.id, 'begun', { taskId: task.taskId }) ?? order;
  }

  /** An approval may find its task closed by the time it goes. The order as it is then, or why it cannot. */
  private async opened(project: Project, order: ChatOrder, { taskId }: ProjectTaskView): Promise<ChatOrder | string> {
    this.flying.add(order.id);
    try {
      const back = await this.host.reopen(project, taskId, order.userId);
      if (!back.ok) return back.message;
      return this.chat.settleOrder(order.id, 'begun', { taskId: back.taskId }) ?? order;
    } finally {
      this.flying.delete(order.id);
    }
  }

  private lose(project: Project, order: ChatOrder, why?: string): true {
    const { id, title, how, taskId, about = [] } = order;
    // It stays in the chat as it is written now, so in the language of the one who asked.
    const lang = this.langFor(order);
    const inLang = (strings: TemplateStringsArray, ...values: unknown[]) => trIn(lang, strings, ...values);
    const what =
      how === 'new' ? inLang`“${title}” 작업을 시작하지 못했습니다` : inLang`“${title}” 작업에 지시가 닿지 않았습니다`;
    const because = why ? `: ${translateText(why, lang)}` : '';
    const task = this.host.board(project).tasks.find((each) => isOrderOf(order, each));
    const now = [...this.chat.unsettledOrders(), ...this.chat.heldOrders()].find((each) => each.id === id);
    const hidden = new Set(about);
    if (task && isPrivate(task)) hidden.add(task.taskId);
    else if (now?.hidden) hidden.add(hiddenName(now));
    this.chat.loseOrder(id, {
      text: inLang`${what}${because}. 다시 시키려면 말해 주세요.`,
      ...(taskId ? { tasks: [{ taskId, how }] } : {}),
      ...(hidden.size ? { about: [...hidden] } : {}),
    });
    return true;
  }
}

/** What names a task not everyone may know of, as well as it is known. By an order's number alone only its people see it. */
const hiddenName = ({ id, taskId, threadKey }: ChatOrder): string => taskId ?? threadKey ?? id;
