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
  extra: { onAccepted: () => void; adminMode?: true; task?: string; after?: string },
) => Promise<unknown>;

/** What the dashboard's command route calls: the page hears once its message is taken, not once its turn has ended. */
export function dashboardCommand(
  inject: DashboardInject,
  onLateError: (sessionKey: string, error: unknown) => void,
): (
  sessionKey: string,
  message: string,
  attachments: NewTaskAttachment[],
  actorUserId?: string,
  clientRef?: string,
  opts?: { adminMode?: true; task?: string; after?: string },
) => Promise<void> {
  return (sessionKey, message, attachments, actorUserId, clientRef, opts) =>
    acceptedOrSettled(
      (onAccepted) =>
        inject(sessionKey, message, undefined, attachments, actorUserId, clientRef, {
          onAccepted,
          ...(opts?.adminMode ? { adminMode: true as const } : {}),
          ...(opts?.task ? { task: opts.task } : {}),
          ...(opts?.after ? { after: opts.after } : {}),
        }),
      (error) => onLateError(sessionKey, error),
    );
}
