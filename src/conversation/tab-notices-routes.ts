/**
 * What waits behind the tabs of a session's card, for the person who asks (.prd/49 §6, #1723).
 *
 *   GET  /api/dashboard/session/:conversationId/notices
 *     → 200 { log?: { count, upTo }, changes: { count, upTo } } — errors in the work log and a failed read of the code
 *       changes this person has not seen. `log` only for whoever may read the work log (its owner and admins, the work
 *       log's own rule): for anyone else there is no number either.
 *   POST /api/dashboard/session/:conversationId/notices/seen { tab: 'log' | 'changes', upTo } (CSRF)
 *     → 200, the same shape: they looked at that tab, which held everything up to `upTo`. Their other windows are told.
 *       500 when it could not be kept: it still waits.
 *
 * Who may ask: whoever may see the card (404 otherwise, as for every session route). Signed in with the shared viewer
 * token there is no person: those readers share one mark.
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { Logger } from '../logger';
import type { AuthContext } from './oauth';
import { getConversation } from './recorder';
import { type NoticeTab, type TabNotice, type TabNoticeStore, TOKEN_READER } from './tab-notices';
import { canViewTask } from './task-visibility';
import { canReadWorkLog } from './work-log-routes';

const logger = new Logger('TabNoticesRoutes');

type Middleware = (request: FastifyRequest, reply: FastifyReply) => Promise<void>;

export function registerTabNoticeRoutes(
  server: FastifyInstance,
  authMiddleware: Middleware,
  csrfMiddleware: Middleware,
  store: () => TabNoticeStore,
): void {
  const noStore = async (_request: FastifyRequest, reply: FastifyReply, payload: unknown) => {
    reply.header('Cache-Control', 'no-store');
    return payload;
  };

  /** Who asks and whether the work log is theirs to read; 404 answered here when the card is not theirs to see. */
  async function readerOf(request: FastifyRequest, reply: FastifyReply, conversationId: string) {
    const record = await getConversation(conversationId);
    const auth = (request as FastifyRequest & { authContext?: AuthContext }).authContext;
    if (!record || !auth || !canViewTask(auth, record)) {
      reply.status(404).send({ error: 'Conversation not found' });
      return undefined;
    }
    return { id: auth.userId ?? TOKEN_READER, log: canReadWorkLog(auth, record.ownerId || undefined) };
  }

  const answer = (
    conversationId: string,
    reader: { id: string; log: boolean },
  ): { log?: TabNotice; changes: TabNotice } => {
    const { log, changes } = store().of(conversationId, reader.id);
    return { ...(reader.log ? { log } : {}), changes };
  };

  server.get<{ Params: { conversationId: string } }>(
    '/api/dashboard/session/:conversationId/notices',
    { onSend: noStore, preHandler: [authMiddleware] },
    async (request, reply) => {
      try {
        const { conversationId } = request.params;
        const reader = await readerOf(request, reply, conversationId);
        if (reader) reply.send(answer(conversationId, reader));
      } catch (error) {
        logger.error('Error reading tab notices', error);
        reply.status(500).send({ error: 'Internal Server Error' });
      }
    },
  );

  server.post<{ Params: { conversationId: string }; Body: { tab?: unknown; upTo?: unknown } }>(
    '/api/dashboard/session/:conversationId/notices/seen',
    { onSend: noStore, preHandler: [authMiddleware, csrfMiddleware] },
    async (request, reply) => {
      try {
        const { tab, upTo } = request.body ?? {};
        if ((tab !== 'log' && tab !== 'changes') || !Number.isSafeInteger(upTo) || (upTo as number) < 0) {
          reply.status(400).send({ error: 'bad_request' });
          return;
        }
        const { conversationId } = request.params;
        const reader = await readerOf(request, reply, conversationId);
        if (!reader) return;
        if (tab === 'log' && !reader.log) {
          reply.status(403).send({ error: 'forbidden' });
          return;
        }
        store().see(conversationId, reader.id, tab as NoticeTab, upTo as number);
        reply.send(answer(conversationId, reader));
      } catch (error) {
        logger.error('Error marking a tab as seen', error);
        reply.status(500).send({ error: 'Internal Server Error' });
      }
    },
  );
}
