/**
 * What waits for a page that does not read.
 *
 * A socket takes everything it is given and keeps it until the other side has read it, without a limit: one page that
 * has stopped reading, such as a tab the system has put to sleep, comes to hold hundreds of MB in the bot. A page that
 * has more than {@link PAGE_UNREAD_MAX} unread for {@link PAGE_LATE_S} seconds on end is cut off. It opens its socket
 * again and gets the board as it is then, as after any other break of its connection.
 */

import { Logger } from '../logger';

const logger = new Logger('PageSocket');

/**
 * The most that may wait for one page to read it. The board of a few hundred cards is 3.6 MB, and 0.3 MB of that is
 * left when it waits here: a page has this much waiting when it is some hundred boards behind, not when it only reads
 * slowly.
 */
export const PAGE_UNREAD_MAX = 32 * 1024 * 1024;
/** One message can be larger than that by itself, and counts in full until all of it has left. */
export const PAGE_LATE_S = 30;

/** The part of a `ws` socket this needs. */
export interface PageSocket {
  readonly readyState: number;
  readonly OPEN: number;
  /** All that waits: for the page to read it, and in the bot itself to be compressed. */
  readonly bufferedAmount: number;
  /** The connection under it, for which `ws` has no public name. What waits there waits for the page alone. */
  readonly _socket: { readonly writableLength: number };
  send(data: string): void;
  terminate(): void;
}

/** The sockets for which more than the limit waits. */
const watched = new WeakSet<PageSocket>();

/** Send to a page, and cut its socket off if too much of all it was sent stays unread. */
export function sendToPage(socket: PageSocket, data: string): void {
  if (socket.readyState !== socket.OPEN) return;
  socket.send(data);
  if (socket.bufferedAmount > PAGE_UNREAD_MAX && !watched.has(socket)) watch(socket);
}

function watch(socket: PageSocket): void {
  watched.add(socket);
  let late = 0;
  const everySecond = setInterval(() => {
    if (socket.readyState !== socket.OPEN || socket.bufferedAmount <= PAGE_UNREAD_MAX) {
      clearInterval(everySecond);
      watched.delete(socket);
      return;
    }
    const unread = socket._socket.writableLength;
    late = unread > PAGE_UNREAD_MAX ? late + 1 : 0;
    if (late < PAGE_LATE_S) return;
    logger.info('A page does not read what it is sent: its socket is cut off', { unread });
    // Not close(): that waits its turn behind everything the page has not read.
    socket.terminate();
  }, 1_000);
  everySecond.unref();
}
