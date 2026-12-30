import { randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import { PAGE_LATE_MS, PAGE_UNREAD_MAX, sendToPage } from '../page-socket';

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

  it('sends, and lets a page be that has no more than the limit unread', () => {
    const socket = socketWith(PAGE_UNREAD_MAX);
    sendToPage(socket, 'a board');
    vi.advanceTimersByTime(PAGE_LATE_MS * 2);
    expect(socket.send.mock.calls).toEqual([['a board']]);
    expect(socket.terminate).not.toHaveBeenCalled();
  });

  it('cuts the socket off when more is unread and stays so, also when nothing more is sent', () => {
    const socket = socketWith(PAGE_UNREAD_MAX + 1);
    sendToPage(socket, 'a board');
    vi.advanceTimersByTime(PAGE_LATE_MS - 1);
    expect(socket.terminate).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(socket.terminate).toHaveBeenCalledTimes(1);
  });

  it('does not put that off for what is sent meanwhile, and looks once', () => {
    const socket = socketWith(PAGE_UNREAD_MAX + 1);
    sendToPage(socket, 'a board');
    vi.advanceTimersByTime(PAGE_LATE_MS - 1);
    sendToPage(socket, 'the next');
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(1);
    expect(socket.terminate).toHaveBeenCalledTimes(1);
  });

  it('leaves a page that has read meanwhile, and looks again the next time', () => {
    const socket = socketWith(PAGE_UNREAD_MAX + 1);
    sendToPage(socket, 'a large view');
    socket._socket.writableLength = PAGE_UNREAD_MAX;
    vi.advanceTimersByTime(PAGE_LATE_MS);
    expect(socket.terminate).not.toHaveBeenCalled();
    socket._socket.writableLength = PAGE_UNREAD_MAX + 1;
    sendToPage(socket, 'a board');
    vi.advanceTimersByTime(PAGE_LATE_MS);
    expect(socket.terminate).toHaveBeenCalledTimes(1);
  });

  it('does not count against the page what the bot has yet to compress, but what comes of it', () => {
    const socket = socketWith(0, PAGE_UNREAD_MAX + 1);
    sendToPage(socket, 'the last of many boards');
    vi.advanceTimersByTime(PAGE_LATE_MS * 2);
    expect(socket.terminate).not.toHaveBeenCalled();
    socket.toCompress = 0;
    socket._socket.writableLength = PAGE_UNREAD_MAX + 1;
    vi.advanceTimersByTime(PAGE_LATE_MS);
    expect(socket.terminate).toHaveBeenCalledTimes(1);
  });

  it('stops looking once nothing much waits', () => {
    const socket = socketWith(0, PAGE_UNREAD_MAX + 1);
    sendToPage(socket, 'a board');
    socket.toCompress = 0;
    vi.advanceTimersByTime(PAGE_LATE_MS);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('gives nothing to a socket that is closing, and does not cut off one that has closed meanwhile', () => {
    const socket = socketWith(PAGE_UNREAD_MAX + 1);
    sendToPage(socket, 'a board');
    socket.readyState = CLOSING;
    sendToPage(socket, 'the next');
    vi.advanceTimersByTime(PAGE_LATE_MS);
    expect(socket.send.mock.calls).toEqual([['a board']]);
    expect(socket.terminate).not.toHaveBeenCalled();
  });
});

describe('sendToPage, over a real connection', () => {
  /** 4 MB, of which a little more than half is left once it is compressed. */
  const BOARD = randomBytes(2_000_000).toString('hex');
  let server: WebSocketServer | undefined;
  let page: WebSocket | undefined;
  afterEach(() => {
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
  const late = () => new Promise((resolve) => setTimeout(resolve, PAGE_LATE_MS + 500));

  it('a page that reads gets all of many boards at once', async () => {
    const { socket, read } = await connect(true);
    for (let sent = 0; sent < 12; sent += 1) sendToPage(socket as never, BOARD);
    expect(socket.bufferedAmount).toBeGreaterThan(PAGE_UNREAD_MAX);
    await Promise.all([vi.waitFor(() => expect(read).toHaveLength(12), 50_000), late()]);
    expect(socket.readyState).toBe(OPEN);
  }, 60_000);

  it('and a first view that is larger than the limit, not compressed, with what follows it at once', async () => {
    const { socket, read } = await connect(false);
    const view = 'v'.repeat(PAGE_UNREAD_MAX + 1);
    sendToPage(socket as never, view);
    sendToPage(socket as never, 'the chat');
    await Promise.all([vi.waitFor(() => expect(read).toEqual([view.length, 8]), 50_000), late()]);
    expect(socket.readyState).toBe(OPEN);
  }, 60_000);

  it('a page that does not read is cut off after the last of them', async () => {
    const { client, socket } = await connect(true);
    client.pause();
    for (let sent = 0; sent < 20; sent += 1) sendToPage(socket as never, BOARD);
    await vi.waitFor(() => expect(socket.readyState).not.toBe(OPEN), 50_000);
  }, 60_000);
});
