import { randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import { PAGE_LATE_S, PAGE_UNREAD_MAX, sendToPage } from '../page-socket';

const OPEN = 1;
const CLOSING = 2;

describe('sendToPage', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** A socket with `unread` bytes for the page to read, and `toCompress` in the bot itself. */
  const socketWith = (unread: number, toCompress = 0) => {
    const socket = {
      readyState: OPEN,
      OPEN,
      _socket: { writableLength: unread },
      toCompress,
      get bufferedAmount() {
        return this._socket.writableLength + this.toCompress;
      },
      send: vi.fn(),
      terminate: vi.fn(),
    };
    socket.terminate.mockImplementation(() => {
      socket.readyState = CLOSING;
    });
    return socket;
  };

  const seconds = (count: number) => vi.advanceTimersByTime(count * 1_000);
  const OVER = PAGE_UNREAD_MAX + 1;

  it('sends, and lets a page be that has no more than the limit unread', () => {
    const socket = socketWith(PAGE_UNREAD_MAX);
    sendToPage(socket, 'a board');
    expect(socket.send.mock.calls).toEqual([['a board']]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('cuts the socket off when more stays unread, whether or not more is sent', () => {
    for (const next of [undefined, 'the next']) {
      const socket = socketWith(OVER);
      sendToPage(socket, 'a board');
      seconds(PAGE_LATE_S - 1);
      expect(socket.terminate).not.toHaveBeenCalled();
      if (next) sendToPage(socket, next);
      expect(vi.getTimerCount()).toBe(1);
      seconds(1);
      expect(socket.terminate).toHaveBeenCalledTimes(1);
      seconds(PAGE_LATE_S);
      expect(socket.terminate).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    }
  });

  it('gives a page the whole time again once it has read', () => {
    const socket = socketWith(OVER);
    sendToPage(socket, 'a large view');
    seconds(PAGE_LATE_S - 1);
    // Another is on its way already, but is still to be compressed.
    Object.assign(socket, { toCompress: OVER });
    socket._socket.writableLength = 0;
    seconds(1);
    socket._socket.writableLength = OVER;
    seconds(PAGE_LATE_S - 1);
    expect(socket.terminate).not.toHaveBeenCalled();
    seconds(1);
    expect(socket.terminate).toHaveBeenCalledTimes(1);
  });

  it('does not count against a page what the bot has yet to compress', () => {
    const socket = socketWith(0, OVER);
    sendToPage(socket, 'the last of many boards');
    seconds(PAGE_LATE_S * 2);
    expect(socket.terminate).not.toHaveBeenCalled();
    // It is compressed at last, and still too much for a page that does not read.
    Object.assign(socket, { toCompress: 0 });
    socket._socket.writableLength = OVER;
    seconds(PAGE_LATE_S);
    expect(socket.terminate).toHaveBeenCalledTimes(1);
  });

  it('stops looking when no more than the limit waits, and looks again the next time', () => {
    const socket = socketWith(OVER);
    sendToPage(socket, 'a board');
    socket._socket.writableLength = PAGE_UNREAD_MAX;
    seconds(1);
    expect(vi.getTimerCount()).toBe(0);
    socket._socket.writableLength = OVER;
    sendToPage(socket, 'the next');
    seconds(PAGE_LATE_S);
    expect(socket.terminate).toHaveBeenCalledTimes(1);
  });

  it('gives nothing to a socket that is closing, and stops looking at it', () => {
    const socket = socketWith(OVER);
    sendToPage(socket, 'a board');
    socket.readyState = CLOSING;
    sendToPage(socket, 'the next');
    seconds(1);
    expect(vi.getTimerCount()).toBe(0);
    expect(socket.send.mock.calls).toEqual([['a board']]);
    expect(socket.terminate).not.toHaveBeenCalled();
  });
});

describe('sendToPage, over a real connection', () => {
  /** 4 MB, of which a little more than half is left once it is compressed. */
  const BOARD = randomBytes(2_000_000).toString('hex');
  let server: WebSocketServer | undefined;
  let page: WebSocket | undefined;
  beforeEach(() => {
    // The network keeps its own time.
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  });
  afterEach(() => {
    vi.useRealTimers();
    page?.terminate();
    server?.close();
  });

  const connect = async (compressed: boolean) => {
    const deflate = compressed && { threshold: 1024 };
    const listening = new WebSocketServer({ port: 0, host: '127.0.0.1', perMessageDeflate: deflate });
    server = listening;
    const opened = new Promise<WebSocket>((resolve) => listening.once('connection', resolve));
    await new Promise((resolve) => listening.once('listening', resolve));
    const client = new WebSocket(`ws://127.0.0.1:${(listening.address() as AddressInfo).port}`);
    page = client;
    const read: number[] = [];
    client.on('message', (data: Buffer) => read.push(data.length));
    // One that is still opening cannot be paused.
    await new Promise((resolve) => client.once('open', resolve));
    const socket = await opened;
    expect(socket.extensions.includes('permessage-deflate')).toBe(compressed);
    return { client, socket, read };
  };
  /** Until it is so, without moving the clock that a page is watched by. */
  const until = async (so: () => boolean) => {
    while (!so()) await new Promise((resolve) => setTimeout(resolve, 10));
  };
  const longAfter = () => vi.advanceTimersByTime(PAGE_LATE_S * 1_000);

  it('a page that reads gets all of many boards at once', async () => {
    const { socket, read } = await connect(true);
    for (let sent = 0; sent < 12; sent += 1) sendToPage(socket as never, BOARD);
    expect(socket.bufferedAmount).toBeGreaterThan(PAGE_UNREAD_MAX);
    longAfter();
    await until(() => read.length === 12);
    longAfter();
    expect(socket.readyState).toBe(OPEN);
  }, 60_000);

  it('and a first view that is larger than the limit, not compressed, with what follows it at once', async () => {
    const { socket, read } = await connect(false);
    const view = 'v'.repeat(PAGE_UNREAD_MAX + 1);
    sendToPage(socket as never, view);
    sendToPage(socket as never, 'the chat');
    vi.advanceTimersByTime((PAGE_LATE_S - 1) * 1_000);
    await until(() => read.length === 2);
    expect(read).toEqual([view.length, 8]);
    longAfter();
    expect(socket.readyState).toBe(OPEN);
  }, 60_000);

  it('a page that does not read is cut off after the last of them', async () => {
    const { client, socket } = await connect(true);
    client.pause();
    for (let sent = 0; sent < 20; sent += 1) sendToPage(socket as never, BOARD);
    // All of it is compressed, and none of it read.
    await until(() => socket.bufferedAmount === (socket as any)._socket.writableLength);
    const terminate = vi.spyOn(socket, 'terminate');
    longAfter();
    expect(terminate).toHaveBeenCalledTimes(1);
  }, 60_000);
});
