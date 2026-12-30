/**
 * What waits for a page that does not read.
 *
 * A socket takes everything it is given and keeps it until the other side has read it, without a limit: one page that
 * has stopped reading, such as a tab the system has put to sleep, comes to hold hundreds of MB in the bot. A page that
 * has more than {@link PAGE_UNREAD_MAX} unread, and still has {@link PAGE_LATE_MS} later, is cut off. It opens its
 * socket again and gets the board as it is then, as after any other break of its connection.
 */

import { Logger } from '../logger';

const logger = new Logger('PageSocket');

/**
 * The most that may wait for one page to read it. The board of a few hundred cards is 3.6 MB, and 0.3 MB of that is
 * left when it waits here: a page has this much waiting when it is some hundred boards behind, not when it only reads
 * slowly.
 */
export const PAGE_UNREAD_MAX = 32 * 1024 * 1024;
/** The time a page has to read when it may have more than that: one message can be larger by itself. */
export const PAGE_LATE_MS = 5_000;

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

/** Send to a page, and cut its socket off if too much of all it was sent stays unread. */
export function sendToPage(socket: PageSocket, data: string): void {
  if (socket.readyState !== socket.OPEN) return;
  socket.send(data);
  if (!watched.has(socket)) lookAgain(socket);
}

/** The sockets that are looked at again. */
const watched = new WeakSet<PageSocket>();

function lookAgain(socket: PageSocket): void {
  if (socket.bufferedAmount <= PAGE_UNREAD_MAX) return;
  watched.add(socket);
  setTimeout(() => {
    watched.delete(socket);
    if (socket.readyState !== socket.OPEN) return;
    const unread = socket._socket.writableLength;
    if (unread <= PAGE_UNREAD_MAX) {
      lookAgain(socket);
      return;
    }
    logger.info('A page does not read what it is sent: its socket is cut off', { unread });
    // Not close(): that waits its turn behind everything the page has not read.
    socket.terminate();
  }, PAGE_LATE_MS).unref();
}
