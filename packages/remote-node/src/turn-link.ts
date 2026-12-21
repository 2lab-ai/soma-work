/**
 * RN-10b (#1676, A52) — a node turn's data channel that outlives a short loss of its connection: the {@link FrameChannel}
 * the turn's CLI, its LLM proxy (`api`), its calls (`rpc`), its relayed MCP servers (`mcp`) and its mirror ride on,
 * carried over one WebSocket at a time (a "link") and re-attached to a new one after a drop, with nothing lost and
 * nothing delivered twice. Both ends run the same code; the main side asks for it only of an agent that understands it
 * (`open-channel.resume`, agent `NODE_RESUME_AGENT_VERSION` on) — every other turn keeps its plain channel.
 *
 * On a link every message is JSON text, one of:
 *
 *   {"type":"resume","lastSeenSeq":N}  the first message each end sends on a new link: the last frame it took from the
 *                                       peer (0 on the turn's first link). Nothing else is written on a link before the
 *                                       peer's resume came — then each end sends again, in order, what the peer has not
 *                                       seen (seq > its lastSeenSeq) and goes on live.
 *   {"seq":N, …frame}                  a frame (`frames.ts`) with its sequence number: 1, 2, 3 … per direction, for the
 *                                       turn's life (not per link). A receiver takes only seq = last + 1; one it already
 *                                       took (≤ last) is dropped — so a frame resent after a resume never runs twice.
 *   {"type":"ack","seq":N}             the receiver has taken every frame up to N: the sender lets go of them. Sent
 *                                       every {@link ACK_EVERY_FRAMES} frames or {@link ACK_EVERY_BYTES} bytes, and at
 *                                       most {@link ACK_DELAY_MS} after the first one not yet acknowledged.
 *   {"type":"end","seq":N,"reason":R}  the sender's channel is over (sequenced like a frame, so it comes after every
 *                                       frame before it). The receiver acks it and is over too.
 *
 * What it guarantees:
 * - a frame is handed to the listeners exactly once and in order, whatever the links did; what this end sent is kept
 *   until the peer acknowledges it — at most {@link MAX_UNACKED_FRAMES} frames and {@link MAX_UNACKED_BYTES} bytes
 *   (past either the channel fails at once, never a silent drop);
 * - a link that closes without `end` is a loss, not an end: the channel stays open for its listeners (sends wait) and
 *   the window ({@link RESUME_WINDOW_MS}) starts; a new link {@link TurnLink.attach}ed in time carries on, else the
 *   channel closes with {@link connectionLostReason} — the reason the card shows;
 * - a link lost before its first resume exchange (nothing crossed either way) fails the channel at once, as
 *   `neverOpened`; a link that closes on a message it could not read (`malformed`) fails it too (a broken peer would
 *   only send it again);
 * - `close()` is graceful: the listeners learn at once, the `end` (and whatever is not yet acknowledged before it) is
 *   still delivered — after a reconnect if need be, within the window; `abandon()` ends it now (revocation, stop).
 *
 * Who may attach a link — the same node, the same turn, inside the window, with the turn's resume secret, over a new
 * one-time channel token of the live control connection — is the hub's and the agent's business, not this module's.
 */
import type { ChannelClose, FrameChannel } from './channel';
import { decodeFrameValue, encodeFrame, type Frame, FrameProtocolError } from './frames';
import type { WebSocketMessageChannel } from './websocket-channel';

/** How long a turn whose connection was lost waits for a new one (ms) before it fails. */
export const RESUME_WINDOW_MS = 120_000;
/** The most bytes (of encoded frames) one end keeps unacknowledged for a turn; past it the turn fails. */
export const MAX_UNACKED_BYTES = 32 * 1024 * 1024;
/** The most frames one end keeps unacknowledged for a turn; past it the turn fails. */
export const MAX_UNACKED_FRAMES = 65_536;
/** An ack goes after this many frames taken … */
export const ACK_EVERY_FRAMES = 64;
/** … or this many bytes … */
export const ACK_EVERY_BYTES = 256 * 1024;
/** … or this long after the first frame not yet acknowledged (ms). */
export const ACK_DELAY_MS = 200;
/** The longest `end` reason sent. */
const MAX_END_REASON = 200;

/** Why a turn whose connection did not come back failed — fixed words, what the card shows. */
export function connectionLostReason(windowMs: number = RESUME_WINDOW_MS): string {
  return `the connection to the node was lost and not restored within ${Math.round(windowMs / 1000)} s`;
}

/** Why a turn failed because too much waited to be resent — fixed words, what the card shows. */
export function resendOverflowReason(maxFrames: number, maxBytes: number): string {
  return `more than ${maxFrames} frames or ${Math.round(maxBytes / (1024 * 1024))} MiB waited to be resent while the connection to the node was lost`;
}

/** One message on a link, decoded. */
export type LinkMessage =
  | { readonly kind: 'resume'; readonly lastSeenSeq: number }
  | { readonly kind: 'ack'; readonly seq: number }
  | { readonly kind: 'end'; readonly seq: number; readonly reason: string }
  | { readonly kind: 'frame'; readonly seq: number; readonly frame: Frame; readonly size: number };

/** A frame with its sequence number, as one link message. */
export function encodeSeqFrame(seq: number, frame: Frame): string {
  if ('seq' in frame) throw new FrameProtocolError('a frame carries no seq of its own');
  // `{"seq":N,` + the frame's own fields: one stringify, and `seq` first so a reader sees it before the bulk.
  return `{"seq":${seq},${encodeFrame(frame).slice(1)}`;
}

export function encodeLinkResume(lastSeenSeq: number): string {
  return `{"type":"resume","lastSeenSeq":${lastSeenSeq}}`;
}

export function encodeLinkAck(seq: number): string {
  return `{"type":"ack","seq":${seq}}`;
}

export function encodeLinkEnd(seq: number, reason: string): string {
  return JSON.stringify({ type: 'end', seq, reason: reason.slice(0, MAX_END_REASON) });
}

function sequence(value: unknown, where: string, allowZero: boolean): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < (allowZero ? 0 : 1)) {
    throw new FrameProtocolError(`${where} must be a ${allowZero ? 'non-negative' : 'positive'} whole number`);
  }
  return value;
}

function exactly(value: Record<string, unknown>, keys: readonly string[], what: string): void {
  for (const key of Object.keys(value)) {
    if (!keys.includes(key)) throw new FrameProtocolError(`unexpected field "${key}" in ${what}`);
  }
}

/** Parse one link message (strict, like `decodeFrame`: anything off its shape throws). */
export function decodeLinkMessage(text: string): LinkMessage {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new FrameProtocolError('not JSON');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new FrameProtocolError('not an object');
  }
  const value = parsed as Record<string, unknown>;
  if (value.ch === undefined) {
    if (value.type === 'resume') {
      exactly(value, ['type', 'lastSeenSeq'], 'resume');
      return { kind: 'resume', lastSeenSeq: sequence(value.lastSeenSeq, 'resume.lastSeenSeq', true) };
    }
    if (value.type === 'ack') {
      exactly(value, ['type', 'seq'], 'ack');
      return { kind: 'ack', seq: sequence(value.seq, 'ack.seq', true) };
    }
    if (value.type === 'end') {
      exactly(value, ['type', 'seq', 'reason'], 'end');
      if (typeof value.reason !== 'string' || value.reason.length > MAX_END_REASON) {
        throw new FrameProtocolError(`end.reason must be a string of at most ${MAX_END_REASON} characters`);
      }
      return { kind: 'end', seq: sequence(value.seq, 'end.seq', false), reason: value.reason };
    }
  }
  const seq = sequence(value.seq, 'seq', false);
  const { seq: _seq, ...frame } = value;
  return { kind: 'frame', seq, frame: decodeFrameValue(frame), size: text.length };
}

/**
 * Where the turn link stands: `connecting` (a link is attached, the peer's resume not yet in — what is sent waits),
 * `attached` (live), `detached` (no link: the window runs), `finished` (over for good: ended, failed or abandoned —
 * nothing more to resume).
 */
export type TurnLinkState = 'connecting' | 'attached' | 'detached' | 'finished';

export interface TurnLinkOptions {
  readonly windowMs?: number;
  readonly maxUnackedBytes?: number;
  readonly maxUnackedFrames?: number;
  readonly ackDelayMs?: number;
  readonly ackEveryFrames?: number;
  readonly ackEveryBytes?: number;
}

export interface TurnLink extends FrameChannel {
  /**
   * Carry the turn on `link` from now on (a previous link is closed first). The resume exchange runs on it before
   * anything else. False — and `link` closed — when the turn link is finished.
   */
  attach(link: WebSocketMessageChannel<LinkMessage>): boolean;
  /** Close the current link without ending the turn (its control connection ended): the window starts. */
  detach(reason: string): void;
  /** End now, with nothing more delivered or resumed (the node revoked, this end stopping). */
  abandon(reason: string): void;
  readonly state: TurnLinkState;
  /** Every change of {@link state}, with its reason. */
  onState(listener: (state: TurnLinkState, reason: string) => void): void;
}

interface Kept {
  readonly seq: number;
  readonly text: string;
}

export function createTurnLink(options: TurnLinkOptions = {}): TurnLink {
  const windowMs = options.windowMs ?? RESUME_WINDOW_MS;
  const maxBytes = options.maxUnackedBytes ?? MAX_UNACKED_BYTES;
  const maxFrames = options.maxUnackedFrames ?? MAX_UNACKED_FRAMES;
  const ackDelayMs = options.ackDelayMs ?? ACK_DELAY_MS;
  const ackEveryFrames = options.ackEveryFrames ?? ACK_EVERY_FRAMES;
  const ackEveryBytes = options.ackEveryBytes ?? ACK_EVERY_BYTES;

  const frameListeners: Array<(frame: Frame) => void> = [];
  const closeListeners: Array<(info: ChannelClose) => void> = [];
  const stateListeners: Array<(state: TurnLinkState, reason: string) => void> = [];
  /** What this end sent and the peer has not acknowledged, oldest first (from `head`). */
  let kept: Kept[] = [];
  let head = 0;
  let keptBytes = 0;
  /** The last sequence number this end gave out, and the last it took from the peer. */
  let outSeq = 0;
  let inSeq = 0;
  let link: WebSocketMessageChannel<LinkMessage> | undefined;
  /** The peer's resume came on the current link: what is sent goes on it now. */
  let ready = false;
  let everReady = false;
  /** The channel is over for its listeners (closed here, ended by the peer, failed). */
  let closed = false;
  /** This end's own `end`, once sent: the link is finished when the peer acknowledges it. */
  let endSeq: number | undefined;
  let state: TurnLinkState = 'detached';
  let windowTimer: ReturnType<typeof setTimeout> | undefined;
  let ackTimer: ReturnType<typeof setTimeout> | undefined;
  let unackedIn = 0;
  let unackedInBytes = 0;

  const setState = (next: TurnLinkState, reason: string) => {
    if (state === next) return;
    state = next;
    for (const listener of stateListeners) {
      try {
        listener(next, reason);
      } catch {
        // An observer's failure changes nothing here.
      }
    }
  };

  const closeListenersWith = (info: ChannelClose) => {
    if (closed) return;
    closed = true;
    for (const listener of closeListeners) {
      try {
        listener(info);
      } catch {
        // One listener's failure must not keep the others from learning the channel is gone.
      }
    }
  };

  /** Over for good: nothing kept, no timers, the link closed. */
  const finish = (reason: string) => {
    if (state === 'finished') return;
    if (windowTimer) clearTimeout(windowTimer);
    if (ackTimer) clearTimeout(ackTimer);
    windowTimer = undefined;
    ackTimer = undefined;
    kept = [];
    head = 0;
    keptBytes = 0;
    const current = link;
    link = undefined;
    ready = false;
    // The connection goes first, so whoever hears `finished` sees it gone too (the hub: the node idle now).
    current?.close(reason);
    setState('finished', reason);
  };

  /** The listeners learn `reason` (unless they already know the channel is over), and the link ends now. */
  const fail = (reason: string, extra: { readonly neverOpened?: true } = {}) => {
    closeListenersWith({ initiatedLocally: true, reason, ...extra });
    finish(reason);
  };

  const startWindow = () => {
    if (windowTimer || state === 'finished') return;
    windowTimer = setTimeout(() => {
      windowTimer = undefined;
      if (state === 'finished' || ready) return;
      fail(connectionLostReason(windowMs));
    }, windowMs);
    windowTimer.unref?.();
  };

  const sendAck = () => {
    if (ackTimer) clearTimeout(ackTimer);
    ackTimer = undefined;
    unackedIn = 0;
    unackedInBytes = 0;
    if (link && ready) link.send(encodeLinkAck(inSeq));
  };

  const took = (bytes: number) => {
    unackedIn += 1;
    unackedInBytes += bytes;
    if (unackedIn >= ackEveryFrames || unackedInBytes >= ackEveryBytes) {
      sendAck();
      return;
    }
    if (!ackTimer) {
      ackTimer = setTimeout(sendAck, ackDelayMs);
      ackTimer.unref?.();
    }
  };

  /** The peer has everything up to `seq`: let it go. */
  const release = (seq: number) => {
    while (head < kept.length && (kept[head] as Kept).seq <= seq) {
      keptBytes -= (kept[head] as Kept).text.length;
      head += 1;
    }
    if (head > 1024 && head * 2 > kept.length) {
      kept = kept.slice(head);
      head = 0;
    }
  };

  /** The current link is gone (closed by either end, silent, refused). */
  const lost = (reason: string, info?: ChannelClose) => {
    link = undefined;
    ready = false;
    if (ackTimer) clearTimeout(ackTimer);
    ackTimer = undefined;
    unackedIn = 0;
    unackedInBytes = 0;
    if (state === 'finished') return;
    if (info?.malformed) {
      fail(`protocol: ${reason}`);
      return;
    }
    // Before the first resume exchange nothing was written either way: nothing of the turn crossed.
    if (!everReady) {
      fail(reason, { neverOpened: true });
      return;
    }
    setState('detached', reason);
    startWindow();
  };

  const onMessage = (message: LinkMessage) => {
    const current = link;
    if (!current) return;
    switch (message.kind) {
      case 'resume': {
        if (ready) return fail('protocol: a second resume on one connection');
        const first = head < kept.length ? (kept[head] as Kept).seq : outSeq + 1;
        if (message.lastSeenSeq > outSeq || message.lastSeenSeq < first - 1) {
          return fail('protocol: the peer resumes from a frame this end does not hold');
        }
        release(message.lastSeenSeq);
        ready = true;
        everReady = true;
        if (windowTimer) clearTimeout(windowTimer);
        windowTimer = undefined;
        if (endSeq !== undefined && message.lastSeenSeq >= endSeq) {
          finish('ended');
          return;
        }
        for (let i = head; i < kept.length; i++) current.send((kept[i] as Kept).text);
        setState('attached', 'resumed');
        return;
      }
      case 'ack':
        if (!ready) return fail('protocol: an ack before the resume');
        if (message.seq > outSeq) return fail('protocol: an ack of a frame never sent');
        release(message.seq);
        if (endSeq !== undefined && message.seq >= endSeq) finish('ended');
        return;
      case 'end':
      case 'frame': {
        if (!ready) return fail('protocol: a frame before the resume');
        // Already taken (sent again after a resume): dropped — it never runs twice.
        if (message.seq <= inSeq) return;
        if (message.seq !== inSeq + 1) return fail('protocol: a frame out of order');
        inSeq = message.seq;
        if (message.kind === 'end') {
          sendAck();
          closeListenersWith({ initiatedLocally: false, reason: message.reason });
          finish(message.reason);
          return;
        }
        took(message.size);
        // Over here already: counted and acknowledged, not delivered.
        if (closed) return;
        for (const listener of frameListeners) listener(message.frame);
        return;
      }
    }
  };

  return {
    send(frame) {
      if (closed || state === 'finished') return false;
      const seq = outSeq + 1;
      const text = encodeSeqFrame(seq, frame);
      if (kept.length - head >= maxFrames || keptBytes + text.length > maxBytes) {
        fail(resendOverflowReason(maxFrames, maxBytes));
        return false;
      }
      outSeq = seq;
      kept.push({ seq, text });
      keptBytes += text.length;
      if (ready && link) link.send(text);
      return true;
    },
    onFrame(listener) {
      frameListeners.push(listener);
    },
    onClose(listener) {
      closeListeners.push(listener);
    },
    close(reason = 'closed') {
      if (closed || state === 'finished') return;
      closeListenersWith({ initiatedLocally: true, reason });
      // Nothing crossed yet, so nothing is owed to the peer: over now.
      if (!everReady) {
        finish(reason);
        return;
      }
      const seq = outSeq + 1;
      outSeq = seq;
      endSeq = seq;
      const text = encodeLinkEnd(seq, reason);
      kept.push({ seq, text });
      keptBytes += text.length;
      if (ready && link) link.send(text);
      else startWindow();
    },
    attach(next) {
      if (state === 'finished') {
        next.close('the turn is over');
        return false;
      }
      const previous = link;
      link = next;
      ready = false;
      if (ackTimer) clearTimeout(ackTimer);
      ackTimer = undefined;
      if (previous) previous.close('replaced by a newer connection');
      setState('connecting', 'a connection attached');
      next.onMessage((message) => {
        if (link !== next) return;
        onMessage(message);
      });
      next.onClose((info) => {
        if (link !== next) return;
        lost(info.reason, info);
      });
      next.send(encodeLinkResume(inSeq));
      return true;
    },
    detach(reason) {
      const current = link;
      if (!current || state === 'finished') return;
      lost(reason);
      current.close(reason);
    },
    abandon(reason) {
      if (state === 'finished') return;
      fail(reason);
    },
    get state() {
      return state;
    },
    onState(listener) {
      stateListeners.push(listener);
    },
    get isClosed() {
      return closed;
    },
    get neverOpened() {
      return !everReady;
    },
    get bufferedAmount() {
      return ready && link ? link.bufferedAmount : keptBytes;
    },
  };
}
