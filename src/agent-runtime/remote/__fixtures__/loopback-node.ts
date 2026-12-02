/**
 * A loopback execution node for the remote-node contract tests (#1526): a WebSocket server on 127.0.0.1 that runs the
 * node executor of `@soma/remote-node` for each connection — the same code a real node agent runs (RN-2a), on this
 * machine. Every frame in either direction is recorded with its time, so a test can check the wire itself: what env
 * crossed it, in which order stdin EOF and the kill came, how long a hook took to come back.
 */
import { randomBytes } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { type FrameChannel, serveProcessChannel, webSocketFrameChannel } from '@soma/remote-node';
import type { Frame } from '@soma/remote-node/frames';
import type { NodeExecutorConfig, NodeExecutorEvent } from '@soma/remote-node/node-executor';
import { WebSocketServer } from 'ws';

export interface RecordedFrame {
  readonly dir: 'in' | 'out';
  readonly frame: Frame;
  /** The frame as it crossed the wire (JSON text), to search for values that must never cross. */
  readonly raw: string;
  readonly at: number;
  /** Which channel (one per CLI process) it crossed, to put each byte stream back together. */
  readonly channel: number;
}

let nextChannelId = 0;

/** Wrap a channel so every frame sent and received is recorded (the channel's behaviour is unchanged). */
export function tapChannel(channel: FrameChannel, log: RecordedFrame[]): FrameChannel {
  const id = ++nextChannelId;
  channel.onFrame((frame) =>
    log.push({ dir: 'in', frame, raw: JSON.stringify(frame), at: performance.now(), channel: id }),
  );
  return {
    send(frame) {
      log.push({ dir: 'out', frame, raw: JSON.stringify(frame), at: performance.now(), channel: id });
      return channel.send(frame);
    },
    onFrame: (listener) => channel.onFrame(listener),
    onClose: (listener) => channel.onClose(listener),
    close: (reason) => channel.close(reason),
    get isClosed() {
      return channel.isClosed;
    },
    get bufferedAmount() {
      return channel.bufferedAmount;
    },
  };
}

export interface LoopbackNodeOptions extends Omit<NodeExecutorConfig, 'onEvent'> {
  /** Answer the main side's pings (default true). Off: a node that went silent without closing its socket. */
  readonly autoPong?: boolean;
  /** The node side's liveness bound for its channel (ms). */
  readonly deadAfterMs?: number;
}

export interface LoopbackNode {
  readonly url: string;
  /** The bearer token a connection must carry (`authorization: Bearer <token>`); anything else is refused (401). */
  readonly token: string;
  /** Every frame the node saw, in order: `in` = from the main side, `out` = to it. */
  readonly frames: RecordedFrame[];
  readonly events: NodeExecutorEvent[];
  /** Cut every connection without a closing handshake (a network loss as the node sees it). */
  dropConnections(): void;
  /**
   * From now on send nothing to the main side, sockets left open: a node that hung or lost its route without a
   * close. With `autoPong: false` the main side then hears nothing at all.
   */
  freeze(): void;
  close(): Promise<void>;
}

export async function startLoopbackNode(options: LoopbackNodeOptions): Promise<LoopbackNode> {
  const frames: RecordedFrame[] = [];
  const events: NodeExecutorEvent[] = [];
  let frozen = false;
  // Loopback only, and only for whoever holds this run's token: no other local program can drive the executor.
  const token = randomBytes(24).toString('hex');
  const server = new WebSocketServer({
    host: '127.0.0.1',
    port: 0,
    autoPong: options.autoPong ?? true,
    verifyClient: (info: { req: IncomingMessage }) => info.req.headers.authorization === `Bearer ${token}`,
  });
  server.on('connection', (socket) => {
    const channel = tapChannel(webSocketFrameChannel(socket, { deadAfterMs: options.deadAfterMs }), frames);
    const node: FrameChannel = {
      ...channel,
      send: (frame) => (frozen ? true : channel.send(frame)),
      get isClosed() {
        return channel.isClosed;
      },
      get bufferedAmount() {
        return channel.bufferedAmount;
      },
    };
    serveProcessChannel(node, { ...options, onEvent: (event) => events.push(event) });
  });
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  const { port } = server.address() as AddressInfo;
  return {
    url: `ws://127.0.0.1:${port}`,
    token,
    frames,
    events,
    dropConnections() {
      for (const client of server.clients) client.terminate();
    },
    freeze() {
      frozen = true;
      // A hung node sends nothing at all — not even the heartbeat its own channel would.
      for (const client of server.clients) client.ping = () => {};
    },
    close: () =>
      new Promise<void>((resolve) => {
        for (const client of server.clients) client.terminate();
        server.close(() => resolve());
      }),
  };
}

/**
 * The control round trips the node saw: a control request the CLI wrote to its stdout (a hook callback, a permission
 * prompt, an SDK MCP call) and the host's answer that came back on its stdin. Times are the node's own clock, so the
 * figure is the whole loop — node → main → host callback → main → node.
 */
export function controlRoundTrips(frames: readonly RecordedFrame[]): Array<{ subtype: string; ms: number }> {
  const sent = new Map<string, { subtype: string; at: number }>();
  const out: Array<{ subtype: string; ms: number }> = [];
  const lines = { stdout: '', stdin: '' };
  for (const record of frames) {
    const frame = record.frame;
    const stream =
      frame.type === 'stdout' && record.dir === 'out'
        ? 'stdout'
        : frame.type === 'stdin' && record.dir === 'in'
          ? 'stdin'
          : undefined;
    if (!stream || (frame.type !== 'stdout' && frame.type !== 'stdin')) continue;
    lines[stream] += Buffer.from(frame.data, 'base64').toString('utf8');
    let newline = lines[stream].indexOf('\n');
    while (newline !== -1) {
      const line = lines[stream].slice(0, newline);
      lines[stream] = lines[stream].slice(newline + 1);
      newline = lines[stream].indexOf('\n');
      // biome-ignore lint/suspicious/noExplicitAny: stream-json control messages, read structurally.
      let message: any;
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      if (stream === 'stdout' && message?.type === 'control_request' && typeof message.request_id === 'string') {
        sent.set(message.request_id, { subtype: String(message.request?.subtype ?? 'unknown'), at: record.at });
      } else if (stream === 'stdin' && message?.type === 'control_response') {
        const id = message.response?.request_id;
        const request = typeof id === 'string' ? sent.get(id) : undefined;
        if (request) {
          out.push({ subtype: request.subtype, ms: record.at - request.at });
          sent.delete(id);
        }
      }
    }
  }
  return out;
}

/**
 * Every byte stream the frames carried, decoded and put back together per channel, direction and stream — what a scan
 * for leaked values must read (the frames themselves only hold base64, and a value can straddle two frames).
 */
export function decodedStreams(frames: readonly RecordedFrame[]): Array<{ key: string; text: string }> {
  const parts = new Map<string, Buffer[]>();
  for (const record of frames) {
    const frame = record.frame;
    if (frame.type !== 'stdin' && frame.type !== 'stdout' && frame.type !== 'stderr') continue;
    const key = `channel ${record.channel} ${record.dir} ${frame.type}`;
    const list = parts.get(key) ?? [];
    list.push(Buffer.from(frame.data, 'base64'));
    parts.set(key, list);
  }
  return [...parts].map(([key, list]) => ({ key, text: Buffer.concat(list).toString('utf8') }));
}
