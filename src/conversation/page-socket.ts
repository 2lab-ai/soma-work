/**
 * What a page is sent goes no faster than it reads.
 *
 * A socket takes everything it is given and keeps it until the other side reads. A viewer on a bad link held 300 MB of
 * boards in the bot this way, and more every minute (2026-12-30). A whole board therefore waits for the one before it
 * (dashboard.ts `sendBoard`), and a page that is still too far behind is cut off here: it opens its socket again and
 * gets what is true then, which is less than what waited for it.
 */

import { Logger } from '../logger';

const logger = new Logger('PageSocket');

/** The most that may go on waiting for one page: several boards of a few MB each. */
export const PAGE_BACKLOG_MAX = 16 * 1024 * 1024;
/** For how long more than that may wait: a big first view counts in full until it is compressed. */
export const PAGE_LATE_MS = 2_000;
/** With this much waiting, a page gets nothing more: it is cut off at once. */
export const PAGE_BACKLOG_LIMIT = 64 * 1024 * 1024;

const OPEN = 1;
const CLOSED = 3;

/** The part of a `ws` socket this needs. */
export interface PageSocket {
  readonly readyState: number;
  /** Bytes that have not left for the network; a message counts uncompressed until its turn has come. */
  readonly bufferedAmount: number;
  send(data: string, sent?: () => void): void;
  terminate(): void;
}

/** The sockets that passed the limit, and when each is looked at again. */
const late = new WeakMap<PageSocket, ReturnType<typeof setTimeout>>();

/**
 * Send to a page, and cut it off if too much waits for it and goes on waiting. `sent`: this has left for the network.
 * `cutOff`: the page is cut off, and what waited for it is lost.
 */
export function sendToPage(socket: PageSocket, data: string, sent?: () => void, cutOff?: () => void): void {
  if (socket.bufferedAmount <= PAGE_BACKLOG_MAX) {
    clearTimeout(late.get(socket));
    late.delete(socket);
  }
  const cutIfOver = (most: number): boolean => {
    const waiting = socket.bufferedAmount;
    // One that has closed meanwhile still counts what it never sent.
    if (waiting <= most || socket.readyState === CLOSED) return false;
    clearTimeout(late.get(socket));
    late.delete(socket);
    // One that is being closed holds what waits for it until the page has read it; the page is not told of that.
    if (socket.readyState === OPEN) {
      logger.info('A page reads too slowly — its socket is cut off, and the page opens it again', { waiting });
      cutOff?.();
    }
    // Not close(): that waits its turn behind everything the page has not read.
    socket.terminate();
    return true;
  };
  // Before it is sent: one message that is larger by itself is no backlog.
  if (socket.readyState === OPEN && cutIfOver(PAGE_BACKLOG_LIMIT)) return;
  socket.send(data, sent);
  if (socket.bufferedAmount <= PAGE_BACKLOG_MAX || socket.readyState !== OPEN || late.has(socket)) return;
  const timer = setTimeout(() => {
    late.delete(socket);
    cutIfOver(PAGE_BACKLOG_MAX);
  }, PAGE_LATE_MS);
  timer.unref();
  late.set(socket, timer);
}
