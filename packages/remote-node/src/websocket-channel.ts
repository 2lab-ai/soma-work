/**
 * A {@link FrameChannel} over one WebSocket (#1526). Works with a `ws` client socket that is still connecting (the
 * main side creates the process synchronously, as the SDK requires) and with a server-side socket that is already
 * open (the node side).
 *
 * Liveness: this end pings every third of `deadAfterMs` and counts as a sign of life any frame, pong or ping from the
 * peer, and its own send backlog shrinking (on a slow link pings and pongs queue behind bulk data). Nothing of that for
 * `deadAfterMs` — a peer that hung, a route that died without a close, a connect that never completes — closes the
 * channel from this end, so whoever waits on it learns within that bound.
 */
import type { ChannelClose, FrameChannel } from './channel';
import { decodeFrame, encodeFrame } from './frames';

/** The largest message accepted before it is parsed (bytes); a spawn frame carries the CLI's arguments. */
export const DEFAULT_MAX_MESSAGE_BYTES = 16 * 1024 * 1024;

/** RN-10b (G1) — the close codes of a message one end could not take: 1009 too large, 1007 not decodable. */
const TOO_LARGE = 1009;
const UNREADABLE = 1007;
/**
 * Close codes that say the peer could not take what was sent (protocol error, unsupported or invalid data, too large):
 * sending it again would end the same way.
 */
const PERMANENT_CLOSE_CODES: ReadonlySet<number> = new Set([1002, 1003, 1007, 1009]);
/**
 * Close codes of a connection that went, not of a channel an end closed: no close frame at all (1006), a proxy between
 * the two going away or restarting (1001, 1012).
 */
const LOST_CLOSE_CODES: ReadonlySet<number> = new Set([1001, 1006, 1012]);

/**
 * How a WebSocket ended, by its close code or the error `ws` raised: `broken` — an end broke the protocol or its limits
 * (`WS_ERR_UNSUPPORTED_MESSAGE_LENGTH`, …), the same again would end the same way; `lost` — the connection went;
 * undefined — an end chose it. One rule for a turn's data connection and the node's control connection.
 */
export function socketEndCause(end: number | Error): 'broken' | 'lost' | undefined {
  if (typeof end === 'number') {
    if (PERMANENT_CLOSE_CODES.has(end)) return 'broken';
    return LOST_CLOSE_CODES.has(end) ? 'lost' : undefined;
  }
  const code = (end as { code?: unknown }).code;
  return typeof code === 'string' && code.startsWith('WS_ERR_') ? 'broken' : 'lost';
}

/** What a {@link ChannelClose} says of {@link socketEndCause}. */
const closeCause = (end: number | Error): Pick<ChannelClose, 'malformed' | 'lost'> => {
  const cause = socketEndCause(end);
  if (cause === 'broken') return { malformed: true };
  return cause === 'lost' ? { lost: true } : {};
};

/** How long a silent peer is given before the channel is declared dead (ms). */
export const DEFAULT_DEAD_AFTER_MS = 6_000;

const CONNECTING = 0;
const OPEN = 1;

/** The part of a `ws` WebSocket this channel uses (kept structural: the package depends on no npm module). */
export interface WebSocketLike {
  readonly readyState: number;
  /** Bytes queued to send and not yet on the network (`ws` has it). */
  readonly bufferedAmount?: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  terminate?(): void;
  ping?(): void;
  // biome-ignore lint/suspicious/noExplicitAny: the socket's own overloaded event signatures.
  on(event: string, listener: (...args: any[]) => void): unknown;
}

export interface WebSocketChannelOptions {
  /** Declare the peer dead after this long without a frame or a pong (ms). Default {@link DEFAULT_DEAD_AFTER_MS}. */
  readonly deadAfterMs?: number;
  /** Refuse (close on) a message larger than this before parsing it. Default {@link DEFAULT_MAX_MESSAGE_BYTES}. */
  readonly maxMessageBytes?: number;
}

function textOf(raw: unknown): string {
  if (typeof raw === 'string') return raw;
  if (Buffer.isBuffer(raw)) return raw.toString('utf8');
  if (Array.isArray(raw)) return Buffer.concat(raw as Buffer[]).toString('utf8');
  if (raw instanceof ArrayBuffer) return Buffer.from(raw).toString('utf8');
  return String(raw);
}

export function webSocketFrameChannel(socket: WebSocketLike, options: WebSocketChannelOptions = {}): FrameChannel {
  const messages = webSocketMessageChannel(socket, decodeFrame, options);
  return {
    send: (frame) => messages.send(encodeFrame(frame)),
    onFrame: (listener) => messages.onMessage(listener),
    onClose: (listener) => messages.onClose(listener),
    close: (reason, info) => messages.close(reason, info),
    get isClosed() {
      return messages.isClosed;
    },
    get bufferedAmount() {
      return messages.bufferedAmount;
    },
  };
}

/**
 * RN-10b (#1676) — the same WebSocket channel for any message kind: `decode` reads each message's text (a throw closes
 * the channel, `malformed` on its close), `send` takes text already encoded. {@link webSocketFrameChannel} is it with
 * frames; the resumable turn link (`turn-link.ts`) is it with link messages.
 */
export interface WebSocketMessageChannel<In> {
  /** Queue text for the peer, in order (before the socket opens it waits). False when the channel is closed. */
  send(text: string): boolean;
  onMessage(listener: (message: In) => void): void;
  /** Called once, when the channel closes for any reason. */
  onClose(listener: (info: ChannelClose) => void): void;
  /** `info.lost`: the connection to the peer is already gone ({@link ChannelClose.lost}). */
  close(reason?: string, info?: Pick<ChannelClose, 'lost'>): void;
  readonly isClosed: boolean;
  /** Bytes queued and not yet on the network. */
  readonly bufferedAmount: number;
}

export function webSocketMessageChannel<In>(
  socket: WebSocketLike,
  decode: (text: string) => In,
  options: WebSocketChannelOptions = {},
): WebSocketMessageChannel<In> {
  const deadAfterMs = options.deadAfterMs ?? DEFAULT_DEAD_AFTER_MS;
  const frameListeners: Array<(message: In) => void> = [];
  const closeListeners: Array<(info: ChannelClose) => void> = [];
  const pending: string[] = [];
  let closed = false;
  let lastHeard = Date.now();
  let lastBacklog = 0;

  const finish = (info: ChannelClose) => {
    if (closed) return;
    closed = true;
    clearInterval(heartbeat);
    pending.length = 0;
    for (const listener of closeListeners) {
      try {
        listener(info);
      } catch {
        // One listener's failure must not keep the others from learning the channel is gone.
      }
    }
  };

  /** Close from this end: tell the listeners first, then end the socket (abruptly when the peer is not answering). */
  /**
   * `malformed`: the close code that tells the peer why (RN-10b, review round 1 of #1679, G1) — 1009 a message too
   * large, 1007 one that did not decode — so it, too, takes the close for what it is, not for a lost network.
   * An `abrupt` end is always one: the peer is silent, or the socket fails.
   */
  const shutdown = (
    reason: string,
    abrupt: boolean,
    malformed?: typeof TOO_LARGE | typeof UNREADABLE,
    lost: boolean = abrupt,
  ) => {
    if (closed) return;
    finish({
      initiatedLocally: true,
      reason,
      ...(malformed ? { malformed: true as const } : {}),
      ...(lost ? { lost: true as const } : {}),
    });
    try {
      if (abrupt && socket.terminate) socket.terminate();
      else socket.close(malformed ?? (abrupt ? 4000 : 1000), Buffer.from(reason).subarray(0, 120).toString());
    } catch {
      // Already closing: nothing more to end.
    }
  };

  const flush = () => {
    while (pending.length > 0 && socket.readyState === OPEN) {
      const text = pending.shift() as string;
      try {
        socket.send(text);
      } catch (error) {
        shutdown(`send failed: ${(error as Error).message}`, true);
        return;
      }
    }
  };

  const heartbeat = setInterval(
    () => {
      if (closed) return;
      const backlog = socket.bufferedAmount ?? 0;
      if (backlog < lastBacklog) lastHeard = Date.now();
      lastBacklog = backlog;
      if (Date.now() - lastHeard > deadAfterMs) {
        shutdown(`liveness: no answer from the peer for ${deadAfterMs} ms`, true);
        return;
      }
      if (socket.readyState === OPEN) {
        try {
          socket.ping?.();
        } catch {
          // A failing ping shows up as a close or as silence.
        }
      }
    },
    Math.max(Math.floor(deadAfterMs / 3), 20),
  );
  heartbeat.unref?.();

  socket.on('open', () => {
    lastHeard = Date.now();
    flush();
  });
  socket.on('message', (raw: unknown) => {
    if (closed) return;
    lastHeard = Date.now();
    // Counted on the bytes as received, before any decoding (a fragmented message arrives as a list of buffers).
    const size =
      typeof raw === 'string'
        ? Buffer.byteLength(raw)
        : Buffer.isBuffer(raw)
          ? raw.length
          : Array.isArray(raw)
            ? (raw as Buffer[]).reduce((sum, part) => sum + part.length, 0)
            : raw instanceof ArrayBuffer
              ? raw.byteLength
              : textOf(raw).length;
    if (size > (options.maxMessageBytes ?? DEFAULT_MAX_MESSAGE_BYTES)) {
      shutdown(`message larger than ${options.maxMessageBytes ?? DEFAULT_MAX_MESSAGE_BYTES} bytes`, false, TOO_LARGE);
      return;
    }
    let frame: In;
    try {
      frame = decode(textOf(raw));
    } catch (error) {
      shutdown((error as Error).message, false, UNREADABLE);
      return;
    }
    for (const listener of frameListeners) listener(frame);
  });
  socket.on('pong', () => {
    lastHeard = Date.now();
  });
  socket.on('ping', () => {
    lastHeard = Date.now();
  });
  socket.on('close', (code: number, reason: unknown) => {
    const text = textOf(reason ?? '');
    finish({
      initiatedLocally: false,
      reason: `socket closed (${code}${text ? `: ${text}` : ''})`,
      ...closeCause(code),
    });
  });
  socket.on('error', (error: Error) => {
    finish({
      initiatedLocally: false,
      reason: `socket error: ${error.message}`,
      ...closeCause(error),
    });
    try {
      socket.terminate?.();
    } catch {
      // Already gone.
    }
  });

  return {
    send(text) {
      if (closed) return false;
      if (socket.readyState === OPEN && pending.length === 0) {
        try {
          socket.send(text);
        } catch (error) {
          shutdown(`send failed: ${(error as Error).message}`, true);
          return false;
        }
      } else if (socket.readyState === CONNECTING || socket.readyState === OPEN) {
        pending.push(text);
      } else {
        return false;
      }
      return true;
    },
    onMessage(listener) {
      frameListeners.push(listener);
    },
    onClose(listener) {
      closeListeners.push(listener);
    },
    close(reason = 'closed', info) {
      shutdown(reason, false, undefined, info?.lost === true);
    },
    get isClosed() {
      return closed;
    },
    get bufferedAmount() {
      return (socket.bufferedAmount ?? 0) + pending.reduce((sum, text) => sum + text.length, 0);
    },
  };
}
