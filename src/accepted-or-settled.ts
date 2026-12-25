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
