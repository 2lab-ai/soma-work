import type { NewTaskAttachment } from './conversation/new-task';

/**
 * Waits for a message a host sends into a thread until it is taken (`onAccepted`: its turn runs, or it is queued), or
 * until the send ends, whichever is first. The send itself ends only with the whole turn, so whoever asked would hear
 * nothing for as long as that runs. A send that ends without being taken is an answer too: a command that only answers
 * starts no turn.
 *
 * A failure after the message was taken is the turn's, not the send's: it goes to `onLateError`.
 */
export function acceptedOrSettled(
  send: (onAccepted: () => void) => Promise<unknown>,
  onLateError: (error: unknown) => void,
): Promise<void> {
  return new Promise((resolve, reject) => {
    let accepted = false;
    send(() => {
      accepted = true;
      resolve();
    }).then(
      () => resolve(),
      (error: unknown) => (accepted ? onLateError(error) : reject(error)),
    );
  });
}

/** Sends the panel's message into its session's thread, as the host does; ends with the turn it starts. */
export type DashboardInject = (
  sessionKey: string,
  message: string,
  onSent: undefined,
  attachments: NewTaskAttachment[],
  actorUserId: string | undefined,
  clientRef: string | undefined,
  extra: { onAccepted: () => void; adminMode?: true; stillFits?: () => boolean },
) => Promise<unknown>;

/**
 * What the dashboard's command route calls: the page hears once its message is taken, not once its turn has ended.
 *
 * Words that nobody signed (a viewer token) go into the thread as the task owner's. A project's task takes none of those,
 * and the route refuses them; `isProjectTask` is asked again here for a task that became one while they were on their way.
 */
export function dashboardCommand(
  inject: DashboardInject,
  onLateError: (sessionKey: string, error: unknown) => void,
  isProjectTask: (sessionKey: string) => boolean,
): (
  sessionKey: string,
  message: string,
  attachments: NewTaskAttachment[],
  actorUserId?: string,
  clientRef?: string,
  opts?: { adminMode?: true },
) => Promise<void> {
  return (sessionKey, message, attachments, actorUserId, clientRef, opts) => {
    const unsigned = !actorUserId && !isProjectTask(sessionKey);
    return acceptedOrSettled(
      (onAccepted) =>
        inject(sessionKey, message, undefined, attachments, actorUserId, clientRef, {
          onAccepted,
          ...(opts?.adminMode ? { adminMode: true as const } : {}),
          ...(actorUserId ? {} : { stillFits: () => !unsigned || !isProjectTask(sessionKey) }),
        }),
      (error) => onLateError(sessionKey, error),
    );
  };
}
