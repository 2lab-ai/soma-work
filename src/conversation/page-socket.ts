/**
 * What a page is sent goes no faster than it reads.
 *
 * A socket takes everything it is given and keeps it until the other side reads. A viewer on a bad link held 300 MB of
 * boards in the bot this way, and more every minute (2026-12-30). A whole board therefore waits for the one before it
 * (dashboard.ts `pushBoard`), and a page that is still too far behind is cut off here: it opens its socket again and
 * gets what is true then, which is less than what waited for it.
 */

import { Logger } from '../logger';

const logger = new Logger('PageSocket');

/** The most that may wait for one page. Several boards of a few MB each, as they are before they are compressed. */
export const PAGE_BACKLOG_MAX = 16 * 1024 * 1024;

/** The part of a `ws` socket this needs. */
interface PageSocket {
  readonly bufferedAmount?: number;
  send(data: string, sent?: () => void): void;
  terminate(): void;
}

/** Send to a page, or cut it off when too much waits for it. `sent`: this has left for the network. */
export function sendToPage(socket: PageSocket, data: string, sent?: () => void): void {
  const waiting = socket.bufferedAmount ?? 0;
  if (waiting <= PAGE_BACKLOG_MAX) {
    socket.send(data, sent);
    return;
  }
  logger.info('A page reads too slowly — its socket is cut off, and the page opens it again', { waiting });
  // Not close(): that waits its turn behind everything the page has not read.
  socket.terminate();
}
