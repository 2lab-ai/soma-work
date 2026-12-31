/**
 * RN-10b (#1676, A52) — the node agent's side of re-attaching a turn whose connection was lost. A turn whose
 * `open-channel` carried `resume` runs on a resumable turn link (`@soma/remote-node/turn-link`); this keeps those links
 * and brings each back when its connection goes:
 *
 * - a link that detaches is asked back with `resume-turn {sessionKey, turnId, resume}` on the control connection the
 *   main side accepted — at once while it is fine (only the data connection went), else as soon as a new one is
 *   accepted (both went: the network);
 * - `resume-channel {channelId, token}` → the turn's new data connection is dialled with that one-time token and the
 *   link attached to it (the link runs the resume exchange and resends what the main side missed); a connection that
 *   fails before that is tried again after {@link RESUME_RETRY_MS}, never in a loop;
 * - `resume-refused {reason}` → the turn ends with the main side's code (its CLI is ended by the executor, its report
 *   goes as usual);
 * - a `resume-turn` left unanswered for {@link RESUME_ANSWER_TIMEOUT_MS} means the control connection is dead too: it is
 *   ended, and the reconnect that follows asks again;
 * - control lost: every link is detached (a data connection never outlives its control connection — the main side
 *   does the same);
 * - {@link TurnResumer.holds}: a turn's `turn-ended` waits while its link still holds what the main side must get (its
 *   last output, its `exit`) — the main side ends a detached turn it gets the report of.
 *
 * The window itself (how long a detached link waits) is the link's: past it the link fails and the turn ends.
 * The secret lives here, in memory only — never on disk, never in a log: an agent that restarts cannot re-attach.
 */
import type {
  ResumeChannelFrame,
  ResumeRefusedFrame,
  ResumeTurnFrame,
  TurnRef,
} from '@soma/remote-node/control-frames';
import type { LinkMessage, TurnLink } from '@soma/remote-node/turn-link';
import type { WebSocketMessageChannel } from '@soma/remote-node/websocket-channel';

/** How long a `resume-turn` may go unanswered before the control connection is taken for dead (ms). */
export const RESUME_ANSWER_TIMEOUT_MS = 10_000;
/** The pause before a turn whose new connection failed is asked back again (ms). */
export const RESUME_RETRY_MS = 1_000;

export interface TurnResumerOptions {
  /** Send on the control connection the main side accepted; false when there is none. */
  readonly send: (frame: ResumeTurnFrame) => boolean;
  /** Dial a turn's new data connection with its one-time token: the link's messages, listened to from the start. */
  readonly dial: (ref: TurnRef, channelId: string, token: string) => WebSocketMessageChannel<LinkMessage>;
  /** The control connection did not answer a `resume-turn` in time: end it (a reconnect follows). */
  readonly abandonControl: (why: string) => void;
  /** A turn's link is finished: nothing more of it to resume (its report may go now). */
  readonly onFinished: (ref: TurnRef) => void;
  readonly log: (line: string) => void;
  readonly answerTimeoutMs?: number;
  readonly retryMs?: number;
}

export interface TurnResumer {
  /** A resumable turn: its link, and the secret its `open-channel` carried. */
  add(ref: TurnRef, secret: string, link: TurnLink): void;
  /** Whether the turn's link is not yet finished (its report waits). */
  holds(ref: TurnRef): boolean;
  /** Whether any turn link is not yet finished (RN-10a: no update is taken then). */
  busy(): boolean;
  /** The main side accepted a control connection: every detached turn is asked back on it. */
  accepted(): void;
  /** The accepted control connection is gone: every link detaches, nothing is asked until the next one. */
  controlLost(): void;
  /** The main side's answer to a `resume-turn`. */
  answer(frame: ResumeChannelFrame | ResumeRefusedFrame): void;
  /** End every turn link now (the agent stopping, the node revoked). */
  abandonAll(reason: string): void;
}

interface Entry {
  readonly ref: TurnRef;
  readonly secret: string;
  readonly link: TurnLink;
  /** A `resume-turn` is out, unanswered. */
  asked?: ReturnType<typeof setTimeout>;
  /** The next ask, after a failed connection. */
  retry?: ReturnType<typeof setTimeout>;
  /** Asks since the link was last attached. */
  tries: number;
}

const keyOf = (ref: TurnRef) => `${ref.sessionKey} ${ref.turnId}`;

export function createTurnResumer(options: TurnResumerOptions): TurnResumer {
  const answerTimeoutMs = options.answerTimeoutMs ?? RESUME_ANSWER_TIMEOUT_MS;
  const retryMs = options.retryMs ?? RESUME_RETRY_MS;
  const entries = new Map<string, Entry>();
  let online = false;

  const clear = (entry: Entry) => {
    if (entry.asked) clearTimeout(entry.asked);
    if (entry.retry) clearTimeout(entry.retry);
    entry.asked = undefined;
    entry.retry = undefined;
  };

  const ask = (entry: Entry) => {
    if (!online || entry.link.state !== 'detached' || entry.asked || entry.retry) return;
    const sent = options.send({
      type: 'resume-turn',
      sessionKey: entry.ref.sessionKey,
      turnId: entry.ref.turnId,
      resume: entry.secret,
    });
    if (!sent) return;
    entry.tries += 1;
    entry.asked = setTimeout(() => {
      entry.asked = undefined;
      if (entry.link.state === 'finished') return;
      options.abandonControl(`no answer to the re-attach of turn ${entry.ref.turnId} within ${answerTimeoutMs} ms`);
    }, answerTimeoutMs);
    entry.asked.unref?.();
  };

  /** Ask now — or, after a connection that failed, after the pause. */
  const askSoon = (entry: Entry) => {
    if (entry.tries === 0) {
      ask(entry);
      return;
    }
    if (entry.retry || entry.asked) return;
    entry.retry = setTimeout(() => {
      entry.retry = undefined;
      ask(entry);
    }, retryMs);
    entry.retry.unref?.();
  };

  return {
    add(ref, secret, link) {
      const entry: Entry = { ref, secret, link, tries: 0 };
      entries.set(keyOf(ref), entry);
      link.onState((state, reason) => {
        if (state === 'detached' && link.state !== state) return; // Ended by who heard of it first.
        if (state === 'detached') {
          options.log(`turn ${ref.turnId}: its connection was lost (${reason}); re-attaching it`);
          askSoon(entry);
        } else if (state === 'attached') {
          if (entry.tries > 0) options.log(`turn ${ref.turnId}: re-attached`);
          entry.tries = 0;
          clear(entry);
        } else if (state === 'finished') {
          clear(entry);
          if (entries.get(keyOf(ref)) === entry) entries.delete(keyOf(ref));
          options.onFinished(ref);
        }
      });
    },
    holds(ref) {
      const entry = entries.get(keyOf(ref));
      return entry !== undefined && entry.link.state !== 'finished';
    },
    busy() {
      for (const entry of entries.values()) if (entry.link.state !== 'finished') return true;
      return false;
    },
    accepted() {
      online = true;
      for (const entry of [...entries.values()]) {
        // Whatever was asked on the connection before is moot: ask on this one.
        clear(entry);
        ask(entry);
      }
    },
    controlLost() {
      online = false;
      for (const entry of [...entries.values()]) {
        clear(entry);
        entry.link.detach('control connection lost');
      }
    },
    answer(frame) {
      const entry = entries.get(keyOf(frame));
      if (!entry) {
        options.log(`a ${frame.type} for turn ${frame.turnId}, which this agent does not hold; ignored`);
        return;
      }
      clear(entry);
      // G2 — `busy` is the main host's moment, not the turn's end: asked again after the pause, inside the window.
      if (frame.type === 'resume-refused' && frame.reason === 'busy') {
        options.log(`turn ${frame.turnId}: the main host is busy; asking again`);
        entry.tries = Math.max(entry.tries, 1);
        askSoon(entry);
        return;
      }
      if (frame.type === 'resume-refused') {
        options.log(`turn ${frame.turnId}: the main host refused to re-attach it (${frame.reason}); ending it`);
        entry.link.abandon(`the main host refused to re-attach the turn (${frame.reason})`);
        return;
      }
      if (entry.link.state === 'finished') return;
      let connection: WebSocketMessageChannel<LinkMessage>;
      try {
        connection = options.dial(entry.ref, frame.channelId, frame.token);
      } catch (error) {
        options.log(`turn ${frame.turnId}: could not dial its new connection: ${(error as Error).message}`);
        askSoon(entry);
        return;
      }
      entry.link.attach(connection);
    },
    abandonAll(reason) {
      for (const entry of [...entries.values()]) {
        clear(entry);
        entry.link.abandon(reason);
      }
    },
  };
}
