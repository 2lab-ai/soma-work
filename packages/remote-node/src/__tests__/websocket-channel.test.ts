/**
 * The WebSocket frame channel: frames sent before the socket opens wait and go in order (the process is created
 * synchronously, the connection is not), a bad frame closes the channel, and a peer that stops answering is declared
 * dead within the configured bound.
 */
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';
import type { ChannelClose } from '../channel';
import type { Frame } from '../frames';
import { webSocketFrameChannel, webSocketMessageChannel } from '../websocket-channel';

const servers: WebSocketServer[] = [];

async function server(options: { autoPong?: boolean } = {}) {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0, autoPong: options.autoPong ?? true });
  servers.push(wss);
  await new Promise<void>((resolve) => wss.once('listening', () => resolve()));
  const sockets: WebSocket[] = [];
  wss.on('connection', (socket) => sockets.push(socket));
  return { url: `ws://127.0.0.1:${(wss.address() as AddressInfo).port}`, sockets, wss };
}

afterEach(async () => {
  for (const wss of servers.splice(0)) {
    for (const client of wss.clients) client.terminate();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
  }
});

const until = async (probe: () => boolean, ms = 3_000) => {
  const deadline = Date.now() + ms;
  while (!probe()) {
    if (Date.now() > deadline) throw new Error('timed out');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

describe('webSocketFrameChannel', () => {
  it('queues frames sent before the socket opens and delivers them in order', async () => {
    const { url, wss } = await server();
    const received: Frame[] = [];
    wss.on('connection', (socket) => webSocketFrameChannel(socket).onFrame((frame) => received.push(frame)));
    const main = webSocketFrameChannel(new WebSocket(url));
    main.send({ type: 'stdin-end' });
    main.send({ type: 'flow', state: 'pause' });
    main.send({ type: 'kill', signal: 'SIGTERM' });
    await until(() => received.length === 3);
    expect(received).toEqual([
      { type: 'stdin-end' },
      { type: 'flow', state: 'pause' },
      { type: 'kill', signal: 'SIGTERM' },
    ]);
    main.close();
  });

  it('closing one end is seen by the other as a remote close', async () => {
    const { url, wss } = await server();
    const closes: ChannelClose[] = [];
    wss.on('connection', (socket) => webSocketFrameChannel(socket).onClose((info) => closes.push(info)));
    const main = webSocketFrameChannel(new WebSocket(url));
    main.send({ type: 'stdin-end' });
    const mainCloses: ChannelClose[] = [];
    main.onClose((info) => mainCloses.push(info));
    await until(() => wss.clients.size === 1);
    main.close('done');
    await until(() => closes.length === 1 && mainCloses.length === 1);
    expect(closes[0].initiatedLocally).toBe(false);
    expect(mainCloses[0].initiatedLocally).toBe(true);
    expect(main.isClosed).toBe(true);
    expect(main.send({ type: 'stdin-end' })).toBe(false);
  });

  it('a message over the size bound closes the channel before it is parsed', async () => {
    const { url, sockets } = await server();
    const main = webSocketFrameChannel(new WebSocket(url), { maxMessageBytes: 1024 });
    const closes: ChannelClose[] = [];
    main.onClose((info) => closes.push(info));
    main.send({ type: 'stdin-end' });
    await until(() => sockets.length === 1);
    sockets[0].send(JSON.stringify({ type: 'stdout', data: Buffer.alloc(2048).toString('base64') }));
    await until(() => closes.length === 1);
    expect(closes[0].reason).toMatch(/larger than/);
  });

  it('a frame that does not decode closes the channel (fail closed)', async () => {
    const { url, sockets } = await server();
    const main = webSocketFrameChannel(new WebSocket(url));
    const closes: ChannelClose[] = [];
    main.onClose((info) => closes.push(info));
    main.send({ type: 'stdin-end' });
    await until(() => sockets.length === 1);
    sockets[0].send('{"type":"exec","cmd":"rm -rf /"}');
    await until(() => closes.length === 1);
    expect(closes[0].reason).toMatch(/frame/i);
  });

  // RN-10b (review round 1 of #1679, G1) — a close on a message one end could not take is no network loss: both ends
  // say so (`malformed`), so a resumable turn fails instead of reconnecting to send it again.
  it('a message over the receiver’s ws maxPayload: the sender sees 1009, both ends `malformed`', async () => {
    const wss = new WebSocketServer({ host: '127.0.0.1', port: 0, maxPayload: 1024 });
    servers.push(wss);
    await new Promise<void>((resolve) => wss.once('listening', () => resolve()));
    const serverCloses: ChannelClose[] = [];
    wss.on('connection', (socket) =>
      webSocketMessageChannel(socket, (text) => text).onClose((info) => serverCloses.push(info)),
    );
    const client = webSocketMessageChannel(
      new WebSocket(`ws://127.0.0.1:${(wss.address() as AddressInfo).port}`),
      (t) => t,
    );
    const closes: ChannelClose[] = [];
    client.onClose((info) => closes.push(info));
    client.send('x'.repeat(4096));
    await until(() => closes.length === 1 && serverCloses.length === 1);
    expect(closes[0]).toMatchObject({ malformed: true });
    expect(serverCloses[0]).toMatchObject({ malformed: true });
  });

  it('a channel that closes on a message it could not read tells the peer (not a plain close)', async () => {
    const { url, sockets } = await server();
    const main = webSocketMessageChannel(new WebSocket(url), (text) => {
      if (text.startsWith('bad')) throw new Error('not a message');
      return text;
    });
    main.send('hello');
    await until(() => sockets.length === 1);
    const peerCloses: ChannelClose[] = [];
    webSocketMessageChannel(sockets[0], (t) => t).onClose((info) => peerCloses.push(info));
    sockets[0].send('bad message');
    await until(() => peerCloses.length === 1);
    expect(peerCloses[0]).toMatchObject({ malformed: true });
  });

  it('declares a peer that stops answering dead within the bound', async () => {
    const { url, sockets } = await server({ autoPong: false });
    const main = webSocketFrameChannel(new WebSocket(url), { deadAfterMs: 400 });
    const closes: Array<ChannelClose & { at: number }> = [];
    main.onClose((info) => closes.push({ ...info, at: Date.now() }));
    main.send({ type: 'stdin-end' });
    await until(() => sockets.length === 1);
    const from = Date.now();
    await until(() => closes.length === 1, 3_000);
    expect(closes[0].at - from).toBeLessThan(1_500);
    expect(closes[0].reason).toMatch(/liveness|no answer/i);
    expect(closes[0].initiatedLocally).toBe(true);
  });

  it('a peer that keeps pinging stays up past the bound even when its pongs are slow (its heartbeat is progress)', async () => {
    const { url, sockets } = await server({ autoPong: false });
    const main = webSocketFrameChannel(new WebSocket(url), { deadAfterMs: 300 });
    main.send({ type: 'stdin-end' });
    await until(() => sockets.length === 1);
    const pinger = setInterval(() => sockets[0].ping(), 50);
    try {
      await new Promise((resolve) => setTimeout(resolve, 900));
      expect(main.isClosed).toBe(false);
    } finally {
      clearInterval(pinger);
      main.close();
    }
  });

  it('a send backlog that keeps shrinking is progress (pongs queue behind bulk data); one that stops is not', async () => {
    // No frame, ping or pong ever arrives: only this end's own backlog moves.
    const socket = {
      readyState: 1,
      bufferedAmount: 50_000_000,
      send() {},
      close() {},
      terminate() {},
      ping() {},
      on() {},
    };
    const main = webSocketFrameChannel(socket, { deadAfterMs: 300 });
    const closes: Array<ChannelClose & { at: number }> = [];
    main.onClose((info) => closes.push({ ...info, at: Date.now() }));
    const drain = setInterval(() => {
      socket.bufferedAmount -= 10_000;
    }, 30);
    try {
      await new Promise((resolve) => setTimeout(resolve, 1_200));
      expect(main.isClosed).toBe(false);
    } finally {
      clearInterval(drain);
    }
    const stalled = Date.now();
    await until(() => closes.length === 1, 3_000);
    expect(closes[0].at - stalled).toBeLessThan(1_500);
    expect(closes[0].reason).toMatch(/liveness|no answer/i);
    expect(closes[0].initiatedLocally).toBe(true);
  });

  it('a peer that answers pings stays up past the bound', async () => {
    const { url, sockets } = await server({ autoPong: true });
    const main = webSocketFrameChannel(new WebSocket(url), { deadAfterMs: 300 });
    main.send({ type: 'stdin-end' });
    await until(() => sockets.length === 1);
    await new Promise((resolve) => setTimeout(resolve, 900));
    expect(main.isClosed).toBe(false);
    main.close();
  });

  it('this end’s own event loop held up past the bound is not the peer’s silence (the tick runs before the read)', async () => {
    const { url, sockets } = await server({ autoPong: true });
    const main = webSocketFrameChannel(new WebSocket(url), { deadAfterMs: 300 });
    const closes: ChannelClose[] = [];
    main.onClose((info) => closes.push(info));
    main.send({ type: 'stdin-end' });
    await until(() => sockets.length === 1);
    await new Promise((resolve) => setTimeout(resolve, 150));
    holdEventLoop(1_200);
    await new Promise((resolve) => setTimeout(resolve, 900));
    expect(closes).toEqual([]);
    expect(main.isClosed).toBe(false);
    main.close();
  });

  it('after its own hold-up, a peer that is really gone is still declared dead within the bound', async () => {
    const { url, sockets } = await server({ autoPong: false });
    const main = webSocketFrameChannel(new WebSocket(url), { deadAfterMs: 400 });
    const closes: Array<ChannelClose & { at: number }> = [];
    main.onClose((info) => closes.push({ ...info, at: Date.now() }));
    main.send({ type: 'stdin-end' });
    await until(() => sockets.length === 1);
    holdEventLoop(1_000);
    const from = Date.now();
    await until(() => closes.length === 1, 3_000);
    expect(closes[0].at - from).toBeLessThan(1_500);
    expect(closes[0].reason).toMatch(/liveness|no answer/i);
  });

  it('a loop that is late on every tick still declares a peer that is really gone dead', async () => {
    const { url, sockets } = await server({ autoPong: false });
    const main = webSocketFrameChannel(new WebSocket(url), { deadAfterMs: 300 });
    const closes: ChannelClose[] = [];
    main.onClose((info) => closes.push(info));
    main.send({ type: 'stdin-end' });
    await until(() => sockets.length === 1);
    const busy = setInterval(() => holdEventLoop(80), 100);
    try {
      await until(() => closes.length === 1, 4_000);
    } finally {
      clearInterval(busy);
    }
    expect(closes[0].reason).toMatch(/liveness|no answer/i);
  });
});

/** Synchronous work on this end: nothing else in the process runs meanwhile (timers and reads wait). */
function holdEventLoop(ms: number): void {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    // busy
  }
}
