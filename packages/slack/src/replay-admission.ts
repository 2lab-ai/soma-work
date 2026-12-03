/**
 * #1533 (review R2 of #1553) — the admission of a node card's emergency /compact replay.
 *
 * On a node card the overflowed turn is replayed as the person who sent it (its sandbox goes by the speaker), so an
 * admin's instruction on someone else's card replays as the admin's: a turn the owner-approval gate already let
 * through. The host marks that very replay with this admission (`routeContext.admittedReplay`, host-only), and the
 * gate lets the message through only while the mark is the admission of the message as it is now — its session (its
 * channel and thread), its sender, its ts and its exact words. Edited words (a queued replay's Edit), another message
 * or a bare claim are new words, and go through the gate.
 */
import { createHash } from 'node:crypto';

export interface ReplayAdmissionInput {
  readonly channel: string;
  readonly threadTs: string | undefined;
  readonly user: string;
  readonly ts: string;
  readonly text: string;
}

/** The admission of one replay: the sha256 (hex) of its session, sender, ts and words. */
export function replayAdmission(input: ReplayAdmissionInput): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        'soma-replay-admission-v1',
        input.channel,
        input.threadTs ?? '',
        input.user,
        input.ts,
        input.text,
      ]),
    )
    .digest('hex');
}

/** Whether `mark` is the admission of this message as it is now. */
export function isAdmittedReplay(mark: unknown, message: ReplayAdmissionInput): boolean {
  return typeof mark === 'string' && mark.length === 64 && mark === replayAdmission(message);
}
