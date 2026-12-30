import { randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import { PAGE_UNREAD_MAX, sendToPage } from '../page-socket';

const OPEN = 1;
const CLOSING = 2;

describe('sendToPage', () => {
  /** A socket with `unread` bytes waiting. Like a real one, it is closing once it is cut off. */
  const socketWith = (unread: number, readyState = OPEN) => {
    const socket = { readyState, OPEN, _socket: { writableLength: unread }, send: vi.fn(), terminate: vi.fn() };
    socket.terminate.mockImplementation(() => {
      socket.readyState = CLOSING;
    });
    return socket;
  };

  it('sends as long as no more than the limit waits', () => {
    const socket = socketWith(PAGE_UNREAD_MAX);
    sendToPage(socket, 'a board');
    expect(socket.send.mock.calls).toEqual([['a board']]);
    expect(socket.terminate).not.toHaveBeenCalled();
  });

  it('cuts the socket off, once, when more waits', () => {
    const socket = socketWith(PAGE_UNREAD_MAX + 1);
    sendToPage(socket, 'a board');
    sendToPage(socket, 'the next');
    expect(socket.send).not.toHaveBeenCalled();
    expect(socket.terminate).toHaveBeenCalledTimes(1);
  });

  it('gives nothing to a socket that is closing', () => {
    const socket = socketWith(0, CLOSING);
    sendToPage(socket, 'a board');
    expect(socket.send).not.toHaveBeenCalled();
  });
});

describe('sendToPage, over a real connection that compresses', () => {
  /** 4 MB, of which a little more than half is left once it is compressed. */
  const BOARD = randomBytes(2_000_000).toString('hex');
  let server: WebSocketServer | undefined;
  let page: WebSocket | undefined;
  afterEach(() => {
    page?.terminate();
    server?.close();
  });

  const connect = async () => {
    const listening = new WebSocketServer({ port: 0, host: '127.0.0.1', perMessageDeflate: { threshold: 1024 } });
    server = listening;
    const opened = new Promise<WebSocket>((resolve) => listening.once('connection', resolve));
    await new Promise((resolve) => listening.once('listening', resolve));
    const client = new WebSocket(`ws://127.0.0.1:${(listening.address() as AddressInfo).port}`);
    page = client;
    let read = 0;
    client.on('message', () => {
      read += 1;
    });
    // One that is still opening cannot be paused.
    await new Promise((resolve) => client.once('open', resolve));
    const socket = await opened;
    expect(socket.extensions).toContain('permessage-deflate');
    return { client, socket, read: () => read };
  };

  it('a page that reads gets all of many boards at once, however long the bot takes to compress them', async () => {
    const { socket, read } = await connect();
    for (let sent = 0; sent < 12; sent += 1) sendToPage(socket as never, BOARD);
    // More than the limit waits in the bot, none of it for the page.
    expect(socket.bufferedAmount).toBeGreaterThan(PAGE_UNREAD_MAX);
    sendToPage(socket as never, BOARD);
    await vi.waitFor(() => expect(read()).toBe(13), 50_000);
    expect(socket.readyState).toBe(OPEN);
  }, 60_000);

  it('a page that does not read is cut off', async () => {
    const { client, socket } = await connect();
    client.pause();
    let sent = 0;
    while (socket.readyState === OPEN && sent < 40) {
      sendToPage(socket as never, BOARD);
      sent += 1;
      // Each is compressed before the next.
      await vi.waitFor(() => expect(socket.bufferedAmount - (socket as any)._socket.writableLength).toBe(0), 10_000);
    }
    expect(socket.readyState).not.toBe(OPEN);
    // Not before the limit: that is 14 of these, and what the network itself takes.
    expect(sent).toBeGreaterThan(14);
  }, 60_000);
});
