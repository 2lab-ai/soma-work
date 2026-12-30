/** A page that is too far behind is cut off — not one that has just been sent a lot. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PAGE_BACKLOG_LIMIT, PAGE_BACKLOG_MAX, PAGE_LATE_MS, sendToPage } from '../page-socket';

describe('sendToPage', () => {
  const socket = { readyState: 1, bufferedAmount: 0, send: vi.fn(), terminate: vi.fn(), close: vi.fn() };
  beforeEach(() => {
    vi.useFakeTimers();
    Object.assign(socket, { readyState: 1, bufferedAmount: 0 });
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

  it('does not wait with a page that far too much waits for: at once, and once', () => {
    const cutOff = vi.fn();
    const each = 7 * 1024 * 1024;
    socket.send.mockImplementation(() => {
      socket.bufferedAmount += each;
    });
    socket.terminate.mockImplementation(() => {
      socket.readyState = 2;
    });
    for (let sent = 1; sent * each <= PAGE_BACKLOG_LIMIT; sent++) sendToPage(socket, 'more', undefined, cutOff);
    expect(socket.terminate).not.toHaveBeenCalled();
    // The one that goes past the limit, though nothing follows it; what still follows does not cut it off again.
    sendToPage(socket, 'the last one', undefined, cutOff);
    expect(socket.terminate).toHaveBeenCalledTimes(1);
    sendToPage(socket, 'one more', undefined, cutOff);
    expect(socket.terminate).toHaveBeenCalledTimes(1);
    expect(cutOff).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    socket.send.mockReset();
    socket.terminate.mockReset();
  });

  it('a single message that is larger than all that may wait gets its time', () => {
    socket.send.mockImplementationOnce(() => {
      socket.bufferedAmount = PAGE_BACKLOG_LIMIT * 2;
    });
    sendToPage(socket, 'a very large first board');
    expect(socket.terminate).not.toHaveBeenCalled();
    socket.bufferedAmount = 0;
    vi.advanceTimersByTime(PAGE_LATE_MS);
    expect(socket.terminate).not.toHaveBeenCalled();
  });

  it('lets go of what waits for a socket that is being closed too: its page may come back, as after its sign-in ran out', () => {
    const cutOff = vi.fn();
    socket.bufferedAmount = PAGE_BACKLOG_MAX + 1;
    sendToPage(socket, 'the last one', undefined, cutOff);
    socket.readyState = 2;
    vi.advanceTimersByTime(PAGE_LATE_MS);
    expect(socket.terminate).toHaveBeenCalledTimes(1);
    expect(cutOff).toHaveBeenCalledTimes(1);
  });

  it('says of no page that it was cut off whose socket closed by itself with something still waiting', () => {
    const cutOff = vi.fn();
    socket.bufferedAmount = PAGE_BACKLOG_MAX + 1;
    sendToPage(socket, 'the last one', undefined, cutOff);
    socket.readyState = 3;
    vi.advanceTimersByTime(PAGE_LATE_MS);
    sendToPage(socket, 'one more, to a socket that is not there', undefined, cutOff);
    vi.advanceTimersByTime(PAGE_LATE_MS);
    expect(cutOff).not.toHaveBeenCalled();
    expect(socket.terminate).not.toHaveBeenCalled();
  });
});
