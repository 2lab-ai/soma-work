/** A page that is too far behind is cut off — not one that has just been sent a lot. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PAGE_BACKLOG_MAX, PAGE_LATE_MS, sendToPage } from '../page-socket';

describe('sendToPage', () => {
  const socket = { bufferedAmount: 0, send: vi.fn(), terminate: vi.fn(), close: vi.fn() };
  beforeEach(() => {
    vi.useFakeTimers();
    socket.bufferedAmount = 0;
    for (const call of [socket.send, socket.terminate, socket.close]) call.mockClear();
  });
  afterEach(() => vi.useRealTimers());

  it('passes on what it is given, and who wants to know when it has left', () => {
    const sent = vi.fn();
    sendToPage(socket, 'a', sent);
    expect(socket.send).toHaveBeenCalledWith('a', sent);
    vi.advanceTimersByTime(60_000);
    expect(socket.terminate).not.toHaveBeenCalled();
  });

  it('cuts off a page that stays over the limit, though nothing more is sent, and does not wait for it to read', () => {
    socket.send.mockImplementationOnce(() => {
      socket.bufferedAmount = PAGE_BACKLOG_MAX + 1;
    });
    sendToPage(socket, 'the last one');
    vi.advanceTimersByTime(PAGE_LATE_MS - 1);
    expect(socket.terminate).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(socket.terminate).toHaveBeenCalledTimes(1);
    expect(socket.close).not.toHaveBeenCalled();
  });

  it('leaves a page alone that was sent a lot at once and is through with it in time, and looks again the next time', () => {
    socket.bufferedAmount = PAGE_BACKLOG_MAX * 2;
    sendToPage(socket, 'a big first view');
    sendToPage(socket, 'what follows it');
    expect(vi.getTimerCount()).toBe(1);
    socket.bufferedAmount = PAGE_BACKLOG_MAX;
    vi.advanceTimersByTime(PAGE_LATE_MS);
    expect(socket.terminate).not.toHaveBeenCalled();
    socket.bufferedAmount = PAGE_BACKLOG_MAX + 1;
    sendToPage(socket, 'more');
    vi.advanceTimersByTime(PAGE_LATE_MS);
    expect(socket.terminate).toHaveBeenCalledTimes(1);
  });

  it('counts anew for a page that was through with it in between, and says once that it was cut off', () => {
    const cutOff = vi.fn();
    const most = (waiting: number) => {
      socket.send.mockImplementationOnce(() => {
        socket.bufferedAmount = waiting;
      });
      sendToPage(socket, 'a lot', undefined, cutOff);
    };
    most(PAGE_BACKLOG_MAX + 1);
    vi.advanceTimersByTime(PAGE_LATE_MS - 10);
    socket.bufferedAmount = 0;
    most(PAGE_BACKLOG_MAX + 1);
    vi.advanceTimersByTime(PAGE_LATE_MS - 1);
    expect(socket.terminate).not.toHaveBeenCalled();
    expect(cutOff).not.toHaveBeenCalled();
    most(PAGE_BACKLOG_MAX * 2);
    vi.advanceTimersByTime(PAGE_LATE_MS * 3);
    expect(socket.terminate).toHaveBeenCalledTimes(1);
    expect(cutOff).toHaveBeenCalledTimes(1);
  });
});
