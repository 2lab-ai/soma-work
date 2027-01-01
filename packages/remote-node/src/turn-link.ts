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
 *   {"type":"skip","seq":N}            a frame the sender withdrew before the peer took it (a canceled LLM exchange,
 *                                       a call that timed out — review round 1 of #1679, G5 · G6): it holds the frame's
 *                                       place in the order and runs nothing.
 *
 * What it guarantees:
 * - a frame is handed to the listeners exactly once and in order, whatever the links did; what this end sent is kept
 *   until the peer acknowledges it — at most {@link MAX_UNACKED_FRAMES} frames and {@link MAX_UNACKED_BYTES} bytes
 *   (past either the channel fails at once, never a silent drop);
 * - a link that closes without `end` is a loss, not an end: the channel stays open for its listeners (sends wait) and
 *   the window ({@link RESUME_WINDOW_MS}) starts; a new link {@link TurnLink.attach}ed in time carries on, else the
 *   channel closes with {@link connectionLostReason} — the reason the card shows;
 * - a link lost, or closed by the peer, before its first resume exchange (nothing crossed either way) fails the channel
 *   at once, as `neverOpened` and `lost`; a link that closes on a message it could not read or take (`malformed` — undecodable, or larger
 *   than its peer takes) fails it too (it would only come again); a frame larger than the peer takes
 *   ({@link TurnLinkOptions.maxFrameBytes}) is never queued: the channel fails at once ({@link frameTooLargeReason});
 * - deadlines of their own (review round 1 of #1679, G1 · G4): a new link whose peer sends no resume within
 *   {@link HANDSHAKE_MS} is given up; re-attaching restarts the window only once the peer takes what was stuck when
 *   the connection went (a link that keeps dropping on the same frame fails at the window); an `end` the peer never
 *   acknowledges finishes the link at the window anyway;
 * - everything is counted in UTF-8 bytes (the caps, the ack threshold), and a frame the peer acknowledged is let go
 *   at once (review round 1 of #1679, G7 · G8);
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
/** How long a new link waits for its peer's `resume` before it is given up (ms). */
export const HANDSHAKE_MS = 15_000;
/** The largest link message either end takes (the WebSocket channels' `maxPayload` on both sides). */
export const MAX_LINK_MESSAGE_BYTES = 16 * 1024 * 1024;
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

/** Why a turn failed on a frame its peer could never take — fixed words, what the card shows. */
export function frameTooLargeReason(maxBytes: number): string {
  return `a message of the turn was larger than the ${Math.round(maxBytes / 1024)} KiB the other side takes`;
}

/** One message on a link, decoded. */
export type LinkMessage =
  | { readonly kind: 'resume'; readonly lastSeenSeq: number }
  | { readonly kind: 'ack'; readonly seq: number }
  | { readonly kind: 'end'; readonly seq: number; readonly reason: string }
  | { readonly kind: 'skip'; readonly seq: number }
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

export function encodeLinkSkip(seq: number): string {
  return `{"type":"skip","seq":${seq}}`;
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
    if (value.type === 'skip') {
      exactly(value, ['type', 'seq'], 'skip');
      return { kind: 'skip', seq: sequence(value.seq, 'skip.seq', false) };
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
  return { kind: 'frame', seq, frame: decodeFrameValue(frame), size: Buffer.byteLength(text, 'utf8') };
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
  /** How long a new link waits for the peer's `resume` (ms). Default {@link HANDSHAKE_MS}. */
  readonly handshakeMs?: number;
  /** The largest link message the peer takes (bytes). Default {@link MAX_LINK_MESSAGE_BYTES}. */
  readonly maxFrameBytes?: number;
}

/** What a turn link holds now (for its tests and its logs). */
export interface TurnLinkStats {
  /** Frames sent and not yet acknowledged. */
  readonly keptFrames: number;
  /** Their bytes (UTF-8). */
  readonly keptBytes: number;
  /** Slots of the backing store still holding a frame — acknowledged ones are let go at once (G7). */
  readonly retainedSlots: number;
}

export interface TurnLink extends FrameChannel {
  /**
   * Carry the turn on `link` from now on (a previous link is closed first). The resume exchange runs on it before
   * anything else. False — and `link` closed — when the turn link is finished.
   */
  attach(link: WebSocketMessageChannel<LinkMessage>): boolean;
  /** Close the current link without ending the turn (its control connection ended): the window starts. */
  detach(reason: string): void;
  /**
   * The peer's control connection broke the protocol. The window runs as ever — the peer may come back for the turn —
   * but past it, or when the peer comes back without the turn, the end is not {@link ChannelClose.lost}: a protocol
   * failure is not run again. A resume clears it.
   */
  protocolFailed(): void;
  /**
   * End now, with nothing more delivered or resumed (the node revoked, this end stopping). `info.lost`: because the
   * peer lost the turn ({@link ChannelClose.lost}).
   */
  abandon(reason: string, info?: Pick<ChannelClose, 'lost'>): void;
  /**
   * Withdraw what this end sent of one exchange and the peer has not acknowledged (`ch`, `id`, of these `types`): each
   * becomes a skip — it keeps its place in the order and runs nothing on a peer that had not taken it. For a canceled
   * LLM exchange and a call that timed out (G5 · G6). How many were withdrawn.
   */
  withdraw(ch: string, id: number, types: readonly string[]): number;
  readonly state: TurnLinkState;
  /** Every change of {@link state}, with its reason. */
  onState(listener: (state: TurnLinkState, reason: string) => void): void;
  stats(): TurnLinkStats;
}

interface Kept {
  readonly seq: number;
  text: string;
  bytes: number;
  /** The exchange it belongs to, for {@link TurnLink.withdraw}: `ch`, `id` and frame `type`, when it has them. */
  exchange?: { readonly ch: string; readonly id: number; readonly type: string };
}

const utf8 = (text: string) => Buffer.byteLength(text, 'utf8');

function exchangeOf(frame: Frame): Kept['exchange'] {
  if (!('ch' in frame)) return undefined;
  const id = (frame as { readonly id?: unknown }).id;
  return typeof id === 'number' ? { ch: frame.ch, id, type: frame.type } : undefined;
}

export function createTurnLink(options: TurnLinkOptions = {}): TurnLink {
  const windowMs = options.windowMs ?? RESUME_WINDOW_MS;
  const maxBytes = options.maxUnackedBytes ?? MAX_UNACKED_BYTES;
  const maxFrames = options.maxUnackedFrames ?? MAX_UNACKED_FRAMES;
  const ackDelayMs = options.ackDelayMs ?? ACK_DELAY_MS;
  const ackEveryFrames = options.ackEveryFrames ?? ACK_EVERY_FRAMES;
  const ackEveryBytes = options.ackEveryBytes ?? ACK_EVERY_BYTES;
  const handshakeMs = options.handshakeMs ?? HANDSHAKE_MS;
  const maxFrameBytes = options.maxFrameBytes ?? MAX_LINK_MESSAGE_BYTES;

  const frameListeners: Array<(frame: Frame) => void> = [];
  const closeListeners: Array<(info: ChannelClose) => void> = [];
  const stateListeners: Array<(state: TurnLinkState, reason: string) => void> = [];
  /**
   * What this end sent and the peer has not acknowledged, oldest first (from `head`). A released slot is emptied at
   * once (G7): nothing acknowledged stays referenced until the next compaction.
   */
  let kept: Array<Kept | undefined> = [];
  let head = 0;
  let keptBytes = 0;
  /** The last sequence number this end gave out, the last it ever put on a link, and the last it took from the peer. */
  let outSeq = 0;
  let sentSeq = 0;
  let inSeq = 0;
  let link: WebSocketMessageChannel<LinkMessage> | undefined;
  /** The peer's resume came on the current link: what is sent goes on it now. */
  let ready = false;
  let everReady = false;
  /** {@link TurnLink.protocolFailed} since the last resume. */
  let peerBroke = false;
  /** {@link FrameChannel.beforeOpen} */
  let lastCheck: (() => void) | undefined;
  /** The channel is over for its listeners (closed here, ended by the peer, failed). */
  let closed = false;
  /** This end's own `end`, once sent: the link is finished when the peer acknowledges it. */
  let endSeq: number | undefined;
  let state: TurnLinkState = 'detached';
  let windowTimer: ReturnType<typeof setTimeout> | undefined;
  /**
   * G1 — the first frame the peer had not taken when the connection went: the window runs on until the peer takes it,
   * whatever links come and go meanwhile (a frame that keeps the connection dropping cannot keep the turn alive).
   */
  let stalledSeq: number | undefined;
  let handshakeTimer: ReturnType<typeof setTimeout> | undefined;
  let finishTimer: ReturnType<typeof setTimeout> | undefined;
  let ackTimer: ReturnType<typeof setTimeout> | undefined;
  /** The last of this end's frames the peer has acknowledged (or said it took, in its resume). */
  let ackedSeq = 0;
  /**
   * H3 — the last frame the replay of a re-attach put on the new connection, and until when its drain counts as the
   * window's (bounded by it): the replayed backlog is `waiting`, not congestion, until the peer took it.
   */
  let replayUpTo = 0;
  let drainUntil = 0;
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

  const clearTimer = (timer: ReturnType<typeof setTimeout> | undefined) => {
    if (timer) clearTimeout(timer);
    return undefined;
  };

  /** Over for good: nothing kept, no timers, the link closed. */
  const finish = (reason: string) => {
    if (state === 'finished') return;
    windowTimer = clearTimer(windowTimer);
    handshakeTimer = clearTimer(handshakeTimer);
    finishTimer = clearTimer(finishTimer);
    ackTimer = clearTimer(ackTimer);
    kept = [];
    head = 0;
    keptBytes = 0;
    stalledSeq = undefined;
    const current = link;
    link = undefined;
    ready = false;
    // The connection goes first, so whoever hears `finished` sees it gone too (the hub: the node idle now).
    current?.close(reason);
    setState('finished', reason);
  };

  /** The listeners learn `reason` (unless they already know the channel is over), and the link ends now. */
  const fail = (reason: string, extra: Pick<ChannelClose, 'lost'> = {}) => {
    closeListenersWith({ initiatedLocally: true, reason, ...(everReady ? {} : { neverOpened: true }), ...extra });
    finish(reason);
  };

  const startWindow = () => {
    if (windowTimer || state === 'finished') return;
    windowTimer = setTimeout(() => {
      windowTimer = undefined;
      if (state === 'finished') return;
      // Live and nothing stuck: the connection came back and took what it had to.
      if (ready && stalledSeq === undefined) return;
      fail(connectionLostReason(windowMs), peerBroke ? {} : { lost: true });
    }, windowMs);
    windowTimer.unref?.();
  };

  /** The peer has taken everything up to `seq`: a frame that was stuck is through — the window is over. */
  const progressed = (seq: number) => {
    if (stalledSeq !== undefined && seq < stalledSeq) return;
    stalledSeq = undefined;
    if (ready) windowTimer = clearTimer(windowTimer);
  };

  /** Put `entry` on the current connection; only a frame the connection took counts as sent (H1). */
  const write = (entry: Kept): boolean => {
    if (!link) return false;
    if (!link.send(entry.text)) return false;
    if (entry.seq > sentSeq) sentSeq = entry.seq;
    return true;
  };

  const sendAck = () => {
    ackTimer = clearTimer(ackTimer);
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

  /** The peer has everything up to `seq`: let it go (the slot emptied, G7). */
  const release = (seq: number) => {
    if (seq > ackedSeq) ackedSeq = seq;
    while (head < kept.length && (kept[head] as Kept).seq <= seq) {
      keptBytes -= (kept[head] as Kept).bytes;
      kept[head] = undefined;
      head += 1;
    }
    if (head === kept.length) {
      kept = [];
      head = 0;
    } else if (head > 1024 && head * 2 > kept.length) {
      kept = kept.slice(head);
      head = 0;
    }
  };

  /** The current link is gone (closed by either end, silent, refused, no resume in time). */
  const lost = (reason: string, info?: ChannelClose) => {
    link = undefined;
    ready = false;
    ackTimer = clearTimer(ackTimer);
    handshakeTimer = clearTimer(handshakeTimer);
    unackedIn = 0;
    unackedInBytes = 0;
    if (state === 'finished') return;
    if (info?.malformed) {
      fail(`protocol: ${reason}`);
      return;
    }
    // Before the first resume exchange nothing was written either way: nothing of the turn crossed. A network that went,
    // or a peer that did (its process stops: it closes this before it says so), is a loss: the turn may be run again.
    if (!everReady) {
      // Not a peer known to have broken the protocol, whichever of its connections closes first.
      fail(reason, !peerBroke && (info?.lost || info?.initiatedLocally === false) ? { lost: true } : {});
      return;
    }
    if (stalledSeq === undefined && head < kept.length) stalledSeq = (kept[head] as Kept).seq;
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
        // G3 — the peer can have taken only what was ever on a wire.
        if (message.lastSeenSeq > sentSeq || message.lastSeenSeq < first - 1) {
          return fail('protocol: the peer resumes from a frame this end does not hold');
        }
        // What waits here for the peer's first word ({@link FrameChannel.beforeOpen}).
        const waits = everReady ? undefined : lastCheck;
        try {
          waits?.();
        } catch (error) {
          return fail((error as Error).message);
        }
        handshakeTimer = clearTimer(handshakeTimer);
        release(message.lastSeenSeq);
        ready = true;
        // What waits here has not gone out yet: that is its first frame on the wire, below.
        if (!waits || head === kept.length) everReady = true;
        peerBroke = false;
        if (endSeq !== undefined && message.lastSeenSeq >= endSeq) {
          finish('ended');
          return;
        }
        progressed(message.lastSeenSeq);
        let replayed = 0;
        for (let i = head; i < kept.length; i++) {
          if (write(kept[i] as Kept)) {
            everReady = true;
            replayed = (kept[i] as Kept).seq;
            continue;
          }
          // H1 · J1 — a connection that refuses the replay (closing, closed meanwhile) leaves the link recovering: it
          // is given up now, never `attached` with part of the replay unsent.
          if (link === current) {
            const reason = 'the connection did not take the replay';
            link = undefined;
            lost(reason, { initiatedLocally: false, reason, lost: true });
            current.close(reason);
          }
          return;
        }
        if (link !== current || !ready) return;
        if (replayed > 0) {
          replayUpTo = replayed;
          drainUntil = Date.now() + windowMs;
        }
        setState('attached', 'resumed');
        return;
      }
      case 'ack':
        if (!ready) return fail('protocol: an ack before the resume');
        // G3 — an ack of a frame never put on a wire is a broken peer.
        if (message.seq > sentSeq) return fail('protocol: an ack of a frame never sent');
        release(message.seq);
        progressed(message.seq);
        if (endSeq !== undefined && message.seq >= endSeq) finish('ended');
        return;
      case 'end':
      case 'skip':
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
        if (message.kind === 'skip') {
          took(0);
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

  /** Keep `text` as the next frame; false (and the turn failed) when it is past a cap. */
  const keep = (seq: number, text: string, exchange?: Kept['exchange']): Kept | undefined => {
    const bytes = utf8(text);
    if (bytes > maxFrameBytes) {
      fail(frameTooLargeReason(maxFrameBytes));
      return undefined;
    }
    if (kept.length - head >= maxFrames || keptBytes + bytes > maxBytes) {
      fail(resendOverflowReason(maxFrames, maxBytes));
      return undefined;
    }
    const entry: Kept = { seq, text, bytes, ...(exchange ? { exchange } : {}) };
    kept.push(entry);
    keptBytes += bytes;
    outSeq = seq;
    return entry;
  };

  return {
    send(frame) {
      if (closed || state === 'finished') return false;
      const seq = outSeq + 1;
      const entry = keep(seq, encodeSeqFrame(seq, frame), exchangeOf(frame));
      if (!entry) return false;
      if (ready && link) write(entry);
      return true;
    },
    onFrame(listener) {
      frameListeners.push(listener);
    },
    onClose(listener) {
      closeListeners.push(listener);
    },
    beforeOpen(check) {
      lastCheck = check;
    },
    close(reason = 'closed') {
      if (closed || state === 'finished') return;
      closeListenersWith({ initiatedLocally: true, reason, ...(everReady ? {} : { neverOpened: true }) });
      // Nothing crossed yet, so nothing is owed to the peer: over now.
      if (!everReady) {
        finish(reason);
        return;
      }
      const seq = outSeq + 1;
      const text = encodeLinkEnd(seq, reason);
      const bytes = utf8(text);
      // The last one: past the caps or not, the end is kept (it is small).
      const entry: Kept = { seq, text, bytes };
      kept.push(entry);
      keptBytes += bytes;
      outSeq = seq;
      endSeq = seq;
      // G4 — an end the peer never acknowledges (a live connection to a peer that does not answer) finishes anyway.
      finishTimer = setTimeout(() => finish('the end was not acknowledged'), windowMs);
      finishTimer.unref?.();
      if (ready && link) write(entry);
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
      ackTimer = clearTimer(ackTimer);
      handshakeTimer = clearTimer(handshakeTimer);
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
      // G4 — a peer that never sends its resume does not hold the connection (or the turn) forever.
      handshakeTimer = setTimeout(() => {
        handshakeTimer = undefined;
        if (link !== next || ready) return;
        const reason = `no resume from the other side within ${Math.round(handshakeMs / 1000)} s`;
        link = undefined;
        lost(reason, { initiatedLocally: true, reason, lost: true }); // The peer is silent past the bound.
        next.close(reason);
      }, handshakeMs);
      handshakeTimer.unref?.();
      next.send(encodeLinkResume(inSeq));
      return true;
    },
    detach(reason) {
      const current = link;
      if (!current || state === 'finished') return;
      lost(reason);
      current.close(reason);
    },
    protocolFailed() {
      peerBroke = true;
    },
    abandon(reason, info) {
      if (state === 'finished') return;
      fail(reason, info?.lost && !peerBroke ? { lost: true } : {});
    },
    withdraw(ch, id, types) {
      let withdrawn = 0;
      for (let i = head; i < kept.length; i++) {
        const entry = kept[i] as Kept;
        const exchange = entry.exchange;
        if (!exchange || exchange.ch !== ch || exchange.id !== id || !types.includes(exchange.type)) continue;
        const text = encodeLinkSkip(entry.seq);
        keptBytes += utf8(text) - entry.bytes;
        entry.text = text;
        entry.bytes = utf8(text);
        entry.exchange = undefined;
        withdrawn += 1;
      }
      return withdrawn;
    },
    get state() {
      return state;
    },
    onState(listener) {
      stateListeners.push(listener);
    },
    stats() {
      let retainedSlots = 0;
      for (const entry of kept) if (entry !== undefined) retainedSlots += 1;
      return { keptFrames: kept.length - head, keptBytes, retainedSlots };
    },
    get isClosed() {
      return closed;
    },
    get neverOpened() {
      return !everReady;
    },
    /**
     * G9 · H3 — what is buffered is a replay backlog, not congestion: no live connection, or the replay of a re-attach
     * the peer has not taken yet (bounded by the window).
     */
    get waiting() {
      if (state === 'finished') return false;
      if (!(ready && link)) return true;
      // H3 — the replay of a re-attach drains within the window: until the peer took it, it is not congestion.
      return replayUpTo > ackedSeq && Date.now() < drainUntil;
    },
    get bufferedAmount() {
      return ready && link ? link.bufferedAmount : keptBytes;
    },
  };
}
