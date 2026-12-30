/**
 * What waits for a page that does not read.
 *
 * A socket takes everything it is given and keeps it until the other side has read it, without a limit: one page that
 * has stopped reading, such as a tab the system has put to sleep, comes to hold hundreds of MB in the bot. Past
 * {@link PAGE_BACKLOG_MAX} its socket is cut off. The page opens it again and gets the board as it is then, as after
 * any other break of its connection.
 */

import { Logger } from '../logger';

const logger = new Logger('PageSocket');

/**
 * The most that may wait for one page. The board of a few hundred cards is 3.6 MB, and waits as 0.3 MB once it is
 * compressed: a page has this much waiting when it is some hundred boards behind, not when it only reads slowly.
 */
export const PAGE_BACKLOG_MAX = 32 * 1024 * 1024;

/** The part of a `ws` socket this needs. */
export interface PageSocket {
  readonly readyState: number;
  readonly OPEN: number;
  /** Bytes that have not left for the network. */
  readonly bufferedAmount: number;
  send(data: string): void;
  terminate(): void;
}

/** Send to a page, or cut its socket off if too much waits for it already. */
export function sendToPage(socket: PageSocket, data: string): void {
  if (socket.readyState !== socket.OPEN) return;
  const waiting = socket.bufferedAmount;
  if (waiting <= PAGE_BACKLOG_MAX) {
    socket.send(data);
    return;
  }
  logger.info('A page does not read what it is sent: its socket is cut off', { waiting });
  // Not close(): that waits its turn behind everything the page has not read.
  socket.terminate();
}
