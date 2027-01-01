/**
 * Giving a task its order, once. It is written down before it is sent, and the number it has then goes along into the
 * task (`ProjectTask.orderId`, a turn's `clientRef`, a message that waits in a line). A bot that died in between looks
 * for that number when it is back: the order arrived, or it is sent now. The model is not asked to give it again.
 *
 * Whoever gives it — the model, a person's press on a suggestion, a bot that finishes what the last one began — the
 * same two things are asked here before it goes: whether all who read the task's conversation may read what the order
 * was made of, and whether the task waits for something else than this.
 */

import { createHash } from 'node:crypto';
import { type DisplayLang, runWithDisplayLang, translateText, trIn } from '@soma/common/i18n';
import { Logger } from '../../logger';
import { byNumber, type ProjectTaskView } from '../board';
import { type Project, projectVault } from '../vault';
import { isPrivate, type Room, readersSee } from './access';
import { type ChatFileData, type ChatHost, fitsWait, type OrderSent } from './port';
import { type ChatOrder, type ChatStore, isOrderOf } from './store';
import { answerText, earlierTaskText, orderText, sameWords } from './words';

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
  own?: true;
}

export type OrderGiven =
  /** `about`: the task's name, when not everyone may know of the task. */
  | { state: 'sent' | 'unknown'; order: ChatOrder; again: boolean; note?: string; about?: string }
  | { state: 'refused'; message: string; limited?: true; about?: string };

const OTHERS_READ =
  '비공개 작업에서 읽은 내용이 들어 있어, 다른 사람도 읽는 대화에는 보내지 않았습니다. 필요한 말은 그 작업에 직접 써 주세요';
const SHUT = '프로젝트를 보관해서 보내지 않았습니다';
const UNSURE = '닿았는지 확인하지 못했습니다';
const NOT_ASKED = '이 작업은 지금 다른 것에 대한 답을 기다립니다. 작업에서 먼저 답해 주세요';

/** What an order takes along, and from which messages. */
type Sent = Pick<ChatOrder, 'rootPostId' | 'posts' | 'words' | 'read' | 'files'> & { id?: string };

export class OrderDesk {
  /** The orders that are being sent now: what becomes of them is not to be guessed at. */
  private readonly flying = new Set<string>();

  constructor(
    private readonly host: ChatHost,
    private readonly chat: ChatStore,
    private readonly filesOf: (ids: readonly string[]) => ChatFileData[],
  ) {}

  async give(project: Project, input: OrderInput): Promise<OrderGiven> {
    const { task, answers, context } = input;
    if (!task) return this.once(project, input);
    const about = [...input.about];
    const no = this.refusal(project, { ...input, about, answers }, task) ?? this.letIn(project, input, task);
    if (no) return { state: 'refused', message: no };
    if (task.sessionKey && !task.over) return this.once(project, input);
    // A closed one comes back with its conversation; when it cannot, a new task gets what is on record of it.
    const { shuts } = this.chat;
    const back = await this.host.reopen(project, task.taskId, input.userId);
    if (this.chat.shuts !== shuts) return { state: 'refused', message: SHUT };
    if (back.ok) return this.once(project, { ...input, task: { ...task, taskId: back.taskId } });
    // A new task would get what is on record of the old one, and be somewhere else: that is not these words alone.
    if (answers || input.part) return { state: 'refused', message: back.message };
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
    order: Sent & Pick<ChatOrder, 'about' | 'answers'>,
    task: ProjectTaskView,
  ): string | undefined {
    if (!this.mayRead(project, order.about, task) || this.wentPrivate(project, order, task)) return OTHERS_READ;
    return fitsWait(order, this.host.waitsFor(task.taskId)) ? undefined : NOT_ASKED;
  }

  /**
   * Whether all of a message would go where others read it, though it went to a private task. Asked of every order, for
   * also a press, what the project goes on with and what is sent again after a restart take the words of a message along.
   */
  private wentPrivate(project: Project, order: Sent, room: Room): boolean {
    // What a report suggests by itself comes from no message.
    const from = (order.posts ?? [order.rootPostId]).filter(Boolean);
    if (!from.length) return false;
    // The part that is for there has been looked at; that it is one is seen in its message.
    const isPart = from.every((id) => {
      const post = this.chat.post(id);
      return !!post && post.text.trim() !== order.words.trim();
    });
    if (order.read && isPart) return false;
    const { tasks } = this.host.board(project);
    const others = this.chat
      .read()
      .orders.filter(
        (each) => each.id !== order.id && (each.posts ?? [each.rootPostId]).some((id) => from.includes(id)),
      )
      .map((each) => ({ each, task: tasks.find((task) => isOrderOf(each, task)) }));
    // Of a damaged record it is not known where the task is.
    const isOpen = (task: ProjectTaskView | undefined) => !!task?.channelId && !isPrivate(task);
    const known = others.some(
      ({ each, task }) =>
        each.state === 'sent' &&
        !each.hidden &&
        isOpen(task) &&
        each.words === order.words &&
        (order.files ?? []).every((file) => each.files?.includes(file)),
    );
    if (known) return false;
    const quiet = others.filter(({ each, task }) => each.hidden || (!!task?.channelId && isPrivate(task)));
    return !this.mayRead(
      project,
      quiet.map(({ each, task }) => task?.taskId ?? hiddenName(each)),
      room,
    );
  }

  /** Whether others read this task who may not know of all that was read: only a person's own words go there. */
  readByOthers(project: Project, about: Iterable<string>, task: ProjectTaskView): boolean {
    return !this.mayRead(project, [...about], task);
  }

  private mayRead(project: Project, about: readonly string[] | undefined, room: Room): boolean {
    if (!about?.length) return true;
    const tasks = byNumber(this.host.board(project));
    return about.every((name) => {
      // By its own number too: it may have got another name since.
      const order = tasks.has(name)
        ? undefined
        : this.chat.read().orders.find((each) => hiddenName(each) === name || each.id === name);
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
    const { task, context, answers, about: read, part, ...given } = input;
    const target = task ? task.taskId : `new:${sameWords(input.title)}`;
    const ofPart = part === 'some' && !answers ? [input.words.replace(/\s+/g, ' ')] : [];
    const key = createHash('sha256')
      .update(JSON.stringify([input.rootPostId, target, answers ?? sameWords(known ?? ''), ...ofPart]))
      .digest('hex');
    if (!task && this.startedIn(input.runId) >= NEW_TASKS_PER_TURN) {
      const message = `${NEW_TASKS_PER_TURN} new tasks are the most for one turn. Say what is left.`;
      return { state: 'refused', message, limited: true };
    }
    const about = [...read];
    const lang = this.langFor(input);
    const { order, made } = this.chat.beginOrder({
      ...given,
      lang,
      key,
      how: task ? 'again' : 'new',
      text: answers ? answerText(input.words, lang) : orderText(input.words, context, lang),
      ...(task ? { taskId: task.taskId } : {}),
      ...(answers ? { answers } : {}),
      ...(about.length ? { about } : {}),
    });
    const said: OrderGiven = made
      ? await this.send(project, order)
      : { state: order.state === 'sent' ? 'sent' : 'unknown', order, again: true };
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

  /** Someone let in for one message: into the task it goes to, and no other. */
  private letIn(project: Project, input: OrderInput, { taskId }: ProjectTaskView): string | undefined {
    const { userId, letInBy } = input;
    const vault = projectVault();
    if (!letInBy || vault.mayInstruct(project, userId, taskId)) return undefined;
    const done = vault.allow(project.id, { userId, name: this.host.nameOf(userId), by: letInBy }, taskId);
    return done.ok ? undefined : done.message;
  }

  /** `refused` is not written down here: whoever sent it says it somewhere, in the same write where it can be. */
  private async send(project: Project, order: ChatOrder): Promise<OrderGiven> {
    let sent: OrderSent;
    const { shuts } = this.chat;
    const goes = (channelId: string): string | undefined => {
      if (this.chat.shuts !== shuts) return SHUT;
      const room = { channelId, ownerId: order.userId };
      // One that was on its way to a private channel before a restart goes nowhere else.
      if (order.hidden && order.channelId && order.channelId !== channelId) return OTHERS_READ;
      // Before a word of it is there: whatever becomes of it, what is said of it here is not for everyone.
      if (isPrivate(room)) this.chat.settleOrder(order.id, 'begun', { hidden: true, channelId });
      return this.mayRead(project, order.about, room) && !this.wentPrivate(project, order, room)
        ? undefined
        : OTHERS_READ;
    };
    this.flying.add(order.id);
    try {
      const files = this.filesOf(order.files ?? []);
      // What the thread is told on the way is for the person who asked, also when the bot sends it by itself.
      sent = await runWithDisplayLang(this.langFor(order), () =>
        order.how === 'new'
          ? this.host.startTask(project, order, files, goes)
          : this.host.sendToTask(project, order, files),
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
      const late = this.chat.now() - order.at > ORDER_LOST_MS;
      try {
        const found = await this.host.findOrder(project, order);
        // Archived while it was looked for: that has closed them all.
        if (this.chat.shuts !== shuts) return said;
        if (found) this.chat.settleOrder(order.id, 'sent', found);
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

  /** What the last process did not live to send, into the task as it is now. True: it went nowhere, and that is said. */
  private async sendNow(project: Project, order: ChatOrder): Promise<boolean> {
    const task = this.host.board(project).tasks.find((each) => isOrderOf(order, each));
    const no = task && this.refusal(project, order, task);
    if (no) return this.lose(project, order, no);
    const given = await this.send(project, order);
    return given.state === 'refused' && this.lose(project, order, given.message);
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
    const now = this.chat.unsettledOrders().find((each) => each.id === id);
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
