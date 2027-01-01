/** Asked by the thread's queue, which knows nothing else of the projects' chats. */

import { Logger } from '../../logger';
import { projectMembershipOf } from '../turn';
import { projectVault } from '../vault';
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
  try {
    const chats = getProjectChats();
    const membership = projectMembershipOf(taskId);
    const its = membership?.kind === 'project' ? membership.project.id : undefined;
    // A task that was taken out, or moved, still has what the chat before had sent it.
    const from =
      its && chats?.gave(its, ref)
        ? its
        : projectVault()
            .all()
            .find(({ id }) => chats?.gave(id, ref))?.id;
    return from && chats?.passed(from, ref, ask);
  } catch (error) {
    logger.error('Whether an approval still counts was not looked up', { taskId, error });
    return undefined;
  }
}
