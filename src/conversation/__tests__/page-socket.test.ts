import { describe, expect, it, vi } from 'vitest';
import { PAGE_BACKLOG_MAX, sendToPage } from '../page-socket';

const OPEN = 1;
const CLOSING = 2;

describe('sendToPage', () => {
  /** A socket for which `waiting` bytes wait. Like a real one, it is closing once it is cut off. */
  const socketWith = (waiting: number, readyState = OPEN) => {
    const socket = { readyState, OPEN, bufferedAmount: waiting, send: vi.fn(), terminate: vi.fn() };
    socket.terminate.mockImplementation(() => {
      socket.readyState = CLOSING;
    });
    return socket;
  };

  it('sends as long as no more than the limit waits', () => {
    const socket = socketWith(PAGE_BACKLOG_MAX);
    sendToPage(socket, 'a board');
    expect(socket.send.mock.calls).toEqual([['a board']]);
    expect(socket.terminate).not.toHaveBeenCalled();
  });

  it('cuts the socket off, once, when more waits', () => {
    const socket = socketWith(PAGE_BACKLOG_MAX + 1);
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
