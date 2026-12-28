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
  userId: string;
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
  | { state: 'refused'; message: string; limited?: true };

const OTHERS_READ =
  '비공개 작업에서 읽은 내용이 들어 있어, 다른 사람도 읽는 대화에는 보내지 않았습니다. 필요한 말은 그 작업에 직접 써 주세요';
const NOT_ASKED = '이 작업은 지금 다른 것에 대한 답을 기다립니다. 작업에서 먼저 답해 주세요';

export class OrderDesk {
  constructor(
    private readonly host: ChatHost,
    private readonly chat: ChatStore,
    private readonly filesOf: (ids: readonly string[]) => ChatFileData[],
  ) {}

  async give(project: Project, input: OrderInput): Promise<OrderGiven> {
    const { task, answers, context } = input;
    if (!task) return this.once(project, input);
    const about = [...input.about];
    const no = this.refusal(project, { about, answers }, task) ?? this.letIn(project, input, task);
    if (no) return { state: 'refused', message: no };
    if (task.sessionKey && !task.over) return this.once(project, input);
    // A closed one comes back with its conversation; when it cannot, a new task gets what is on record of it.
    const back = await this.host.reopen(project, task.taskId, input.userId);
    if (back.ok) return this.once(project, { ...input, task: { ...task, taskId: back.taskId } });
    if (answers) return { state: 'refused', message: back.message };
    const { task: _closed, ...rest } = input;
    const given = await this.once(project, {
      ...rest,
      context: [earlierTaskText(task), context].filter(Boolean).join('\n\n'),
      about: isPrivate(task) ? [...about, task.taskId] : about,
    });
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

  private mayRead(project: Project, about: readonly string[] | undefined, room: Room): boolean {
    if (!about?.length) return true;
    const tasks = byNumber(this.host.board(project));
    return about.every((name) => {
      const other = tasks.get(name);
      // One nothing is known of any more goes nowhere.
      return !!other && readersSee(project, room, other);
    });
  }

  private async once(project: Project, input: OrderInput): Promise<OrderGiven> {
    const { task, context, answers, about: read, ...given } = input;
    const target = task ? task.taskId : `new:${sameWords(input.title)}`;
    const key = createHash('sha256')
      .update(JSON.stringify([input.rootPostId, target, answers ?? sameWords(context ?? '')]))
      .digest('hex');
    if (!task && this.startedIn(input.runId) >= NEW_TASKS_PER_TURN) {
      const message = `${NEW_TASKS_PER_TURN} new tasks are the most for one turn. Say what is left.`;
      return { state: 'refused', message, limited: true };
    }
    const about = [...read];
    const { order, made } = this.chat.beginOrder({
      ...given,
      key,
      how: task ? 'again' : 'new',
      text: answers ? answerText(input.words) : orderText(input.words, context),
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
    let hidden = false;
    try {
      const files = this.filesOf(order.files ?? []);
      sent = await (order.how === 'new'
        ? this.host.startTask(project, order, files, (channelId) => {
            const room = { channelId, ownerId: order.userId };
            hidden = isPrivate(room);
            return this.mayRead(project, order.about, room) ? undefined : OTHERS_READ;
          })
        : this.host.sendToTask(project, order, files));
    } catch (error) {
      // It may have arrived all the same: it stays open, and `finish` looks for it.
      logger.error('An order of a project’s chat failed on its way', {
        projectId: project.id,
        orderId: order.id,
        error,
      });
      sent = { state: 'unknown' };
    }
    if (sent.state === 'refused') return { state: 'refused', message: sent.message };
    const now = this.chat.settleOrder(order.id, sent.state === 'sent' ? 'sent' : 'begun', sent) ?? order;
    // Not on the board yet, or nobody knows where: its order's number names it, and only its people see that.
    const about = hidden ? { about: now.taskId ?? now.threadKey ?? order.id } : {};
    return { state: sent.state, order: now, again: false, ...about };
  }

  /**
   * The orders whose end is not known. `boot`: nothing of the last process is on its way any more, so one that is
   * nowhere is sent now. Otherwise it may still arrive; one that did not for long is given up. One that goes nowhere is
   * said in the chat: the turn that gave it is over. True: something was.
   */
  async finish(project: Project, boot: boolean): Promise<boolean> {
    let said = false;
    for (const order of this.chat.unsettledOrders()) {
      try {
        const found = await this.host.findOrder(project, order);
        if (found) this.chat.settleOrder(order.id, 'sent', found);
        else if (boot) said = (await this.sendNow(project, order)) || said;
        else if (this.chat.now() - order.at > ORDER_LOST_MS) said = this.lose(project, order);
      } catch (error) {
        logger.warn('An open order of a project’s chat was not looked for', {
          projectId: project.id,
          orderId: order.id,
          error,
        });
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
    const what = how === 'new' ? `“${title}” 작업을 시작하지 못했습니다` : `“${title}” 작업에 지시가 닿지 않았습니다`;
    const task = this.host.board(project).tasks.find((each) => isOrderOf(order, each));
    const hidden = task && isPrivate(task) ? [...new Set([...about, task.taskId])] : about;
    this.chat.loseOrder(id, {
      text: `${what}${why ? `: ${why}` : ''}. 다시 시키려면 말해 주세요.`,
      ...(taskId ? { tasks: [{ taskId, how }] } : {}),
      ...(hidden.length ? { about: hidden } : {}),
    });
    return true;
  }
}
