/** Asked by the thread's queue, which knows nothing else of the projects' chats. */

import { Logger } from '../../logger';
import { projectMembershipOf } from '../turn';
import { getProjectChats } from './active';
import { isOrderRef } from './order-route';

const logger = new Logger('ProjectOrderPassed');

/**
 * Why a message with this number is not to start a turn in the task: it waited there, and the approval it brings does not
 * count any more. In doubt it starts: the host gives no permission on it all the same.
 */
export function orderPassed(
  taskId: string | undefined,
  ref: string | undefined,
  /** `ask`: only asked, and it stays where it is. */
  { ask = false }: { ask?: boolean } = {},
): string | undefined {
  if (!ref || !isOrderRef(ref)) return undefined;
  const membership = projectMembershipOf(taskId);
  if (membership?.kind !== 'project') return undefined;
  try {
    return getProjectChats()?.passed(membership.project.id, ref, ask);
  } catch (error) {
    logger.error('Whether an approval still counts was not looked up', { taskId, error });
    return undefined;
  }
}
