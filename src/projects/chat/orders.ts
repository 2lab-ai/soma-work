/**
 * Giving a task its order, once. It is written down before it is sent, and the number it has then goes along into the
 * task (`ProjectTask.orderId`, a turn's `clientRef`, a message that waits in a line). A bot that died in between looks
 * for that number when it is back: the order arrived, or it is sent now. The model is not asked to give it again.
 */

import { createHash } from 'node:crypto';
import { Logger } from '../../logger';
import type { ProjectTaskView } from '../board';
import type { Project } from '../vault';
import type { ChatFileData, ChatHost, OrderSent } from './port';
import type { ChatOrder, ChatStore } from './store';
import { answerText, earlierTaskText, orderText, sameWords } from './words';

const logger = new Logger('ProjectChatOrders');

/** An order nobody has found in its task for this long did not arrive. */
export const ORDER_LOST_MS = 10 * 60_000;

export interface OrderInput {
  runId: string;
  rootPostId: string;
  words: string;
  userId: string;
  letInBy?: string;
  title: string;
  context?: string;
  files?: string[];
  /** The task it goes on in; none: a new one. */
  task?: ProjectTaskView;
  /** The question it answers: then the person's words go, and nothing the project adds. */
  answers?: string;
  own?: true;
}

export type OrderGiven =
  | { state: 'sent' | 'unknown'; order: ChatOrder; again: boolean; note?: string }
  | { state: 'refused'; message: string };

export class OrderDesk {
  constructor(
    private readonly host: ChatHost,
    private readonly chat: ChatStore,
    private readonly filesOf: (ids: readonly string[]) => ChatFileData[],
  ) {}

  async give(project: Project, input: OrderInput): Promise<OrderGiven> {
    const { task, answers, context } = input;
    if (!task || (task.sessionKey && task.group !== 'done')) return this.once(project, input);
    // A closed one comes back with its conversation; when it cannot, a new task gets what is on record of it.
    const back = await this.host.reopen(project, task.taskId, input.userId);
    if (back.ok) return this.once(project, { ...input, task: { ...task, taskId: back.taskId } });
    if (answers) return { state: 'refused', message: back.message };
    const { task: _closed, ...rest } = input;
    const given = await this.once(project, {
      ...rest,
      context: [earlierTaskText(task), context].filter(Boolean).join('\n\n'),
    });
    return given.state === 'refused'
      ? given
      : { ...given, note: `The closed task could not be opened again: ${back.message}` };
  }

  private async once(project: Project, input: OrderInput): Promise<OrderGiven> {
    const { task, context, answers, ...given } = input;
    const target = task ? task.taskId : `new:${sameWords(input.title)}`;
    const key = createHash('sha256')
      .update(JSON.stringify([input.rootPostId, target, answers ?? sameWords(context ?? '')]))
      .digest('hex');
    const { order, made } = this.chat.beginOrder({
      ...given,
      key,
      how: task ? 'again' : 'new',
      text: answers ? answerText(input.words) : orderText(input.words, context),
      ...(task ? { taskId: task.taskId } : {}),
    });
    if (!made) return { state: order.state === 'sent' ? 'sent' : 'unknown', order, again: true };
    return this.send(project, order);
  }

  private async send(project: Project, order: ChatOrder): Promise<OrderGiven> {
    let sent: OrderSent;
    try {
      const files = this.filesOf(order.files ?? []);
      sent = await (order.how === 'new'
        ? this.host.startTask(project, order, files)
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
    if (sent.state === 'refused') {
      this.chat.settleOrder(order.id, 'refused');
      return { state: 'refused', message: sent.message };
    }
    if (sent.state === 'unknown') return { state: 'unknown', order, again: false };
    return { state: 'sent', order: this.chat.settleOrder(order.id, 'sent', sent) ?? order, again: false };
  }

  /**
   * The orders whose end is not known. `boot`: nothing of the last process is on its way any more, so one that is
   * nowhere is sent now. Otherwise it may still arrive; one that did not for long is given up. Returns those.
   */
  async finish(project: Project, boot: boolean): Promise<ChatOrder[]> {
    const lost: ChatOrder[] = [];
    for (const order of this.chat.unsettledOrders()) {
      const found = await this.host.findOrder(project, order);
      if (found) this.chat.settleOrder(order.id, 'sent', found);
      else if (boot) {
        const given = await this.send(project, order);
        if (given.state === 'refused') lost.push(order);
      } else if (this.chat.now() - order.at > ORDER_LOST_MS) {
        this.chat.settleOrder(order.id, 'refused');
        lost.push(order);
      }
    }
    return lost;
  }
}
