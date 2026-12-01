/**
 * Code changes API (.prd/26, .prd/27 §6) — what a work session did to code, for the detail card's 변경점 tab.
 *
 *   GET /api/dashboard/session/:conversationId/changes[?refresh=1]
 *     → 200 { doc: CodeChangesDoc without patches | null, live: boolean }
 *       refresh=1: a live session of the conversation is collected first (waiting up to 20 s) — `live` says one was.
 *   GET /api/dashboard/session/:conversationId/changes/file?repo=<repo>&path=<path>
 *     → 200 { repo, path, updatedAt, sources: [{ layer, label, prUrl?, prNumber?, file }] } — every layer's patch of one
 *       file, and the collect it is from
 *     → 404 { error: 'not_found' } when no layer has it
 *
 * Who may read: whoever may see the task's card (task-visibility.ts, SSOT 2026-11-17 "다른 사람의 작업도 변경점 읽을수
 * 있게 해줘") — any signed-in viewer for a public channel's task, its owner and admins for a private one. A task this
 * viewer may not see answers 404, as the private-task gate does for every session route: as if it did not exist.
 * Unknown conversation → 404. Every answer carries no-store.
 *
 * A node card (#1533, R21): its checkouts are on its node, not here — both routes answer 409 `node_card_unsupported`
 * with "노드 카드에서는 아직 지원 안 함 — …" (RN-7) and read nothing (no refresh, no store), after the same 404 gate.
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { nodeCardUnsupported } from '../agent-runtime/node-placement';
import { fileSources, listView } from '../code-changes/collector';
import { getCodeChangesStore, isStoreKey } from '../code-changes/store';
import { Logger } from '../logger';
import type { AuthContext } from './oauth';
import { getConversation } from './recorder';
import { canViewTask } from './task-visibility';

const logger = new Logger('CodeChangesRoutes');

type Refresher = (conversationId: string) => Promise<boolean>;
let refresher: Refresher | undefined;

/** The host's "collect this conversation's live session now" (index.ts). */
export function setCodeChangesRefresher(fn: Refresher | undefined): void {
  refresher = fn;
}

/** What the route reads of a card: whether it is (or was) placed on a node. */
type CardLike = { readonly conversationId?: string; readonly nodePlacement?: unknown };
type SessionOf = (
  conversationId: string,
  record: { readonly channelId: string; readonly threadTs: string },
) => CardLike | undefined;
let sessionOf: SessionOf | undefined;

/** #1533 — the host's card of a conversation (index.ts, {@link conversationCardFinder}): a node card's changes are not read here. */
export function setCodeChangesSessionOf(fn: SessionOf | undefined): void {
  sessionOf = fn;
}

/**
 * #1533 (review R2 of #1553) — the card a conversation is, closed or not: its session in the registry (a terminated one
 * too — it stays a node card after the close), else the newest archive of this very conversation among its thread's
 * archives (review R3: a thread keeps every archive of its key, and another conversation of the thread may have been
 * archived after it — `SessionArchiveStore.latestOfConversation`; the archive keeps the placement). A node card never
 * answers with this host's changes.
 */
export function conversationCardFinder(deps: {
  readonly sessions: () => Iterable<readonly [string, CardLike]>;
  readonly sessionKeyOf: (channelId: string, threadTs: string) => string;
  readonly archiveOf: (sessionKey: string, conversationId: string) => CardLike | null | undefined;
}): SessionOf {
  return (conversationId, record) => {
    for (const [, session] of deps.sessions()) if (session.conversationId === conversationId) return session;
    const archived = deps.archiveOf(deps.sessionKeyOf(record.channelId, record.threadTs), conversationId);
    return archived?.conversationId === conversationId ? archived : undefined;
  };
}

const MAX_PARAM = 2048;

export async function registerCodeChangesRoutes(
  server: FastifyInstance,
  authMiddleware: (request: FastifyRequest, reply: FastifyReply) => Promise<void>,
): Promise<void> {
  const noStore = async (_request: FastifyRequest, reply: FastifyReply, payload: unknown) => {
    reply.header('Cache-Control', 'no-store');
    return payload;
  };

  /** 404 (or a node card's 409) answered here; true when the viewer may read the conversation's changes. */
  async function readable(request: FastifyRequest, reply: FastifyReply, conversationId: string): Promise<boolean> {
    if (!isStoreKey(conversationId)) {
      reply.status(404).send({ error: 'Conversation not found' });
      return false;
    }
    const record = await getConversation(conversationId);
    if (!record) {
      reply.status(404).send({ error: 'Conversation not found' });
      return false;
    }
    // The card's rule, checked here too: the gate in front of this route reads the live session first, this the record.
    const auth = (request as FastifyRequest & { authContext?: AuthContext }).authContext;
    if (!auth || !canViewTask(auth, record)) {
      reply.status(404).send({ error: 'Conversation not found' });
      return false;
    }
    // #1533 (R21) — a node card's checkouts are on its node: nothing of this host answers for them (RN-7).
    const onNode = nodeCardUnsupported(sessionOf?.(conversationId, record), 'code-changes');
    if (onNode) {
      reply.status(409).send({ error: onNode, code: 'node_card_unsupported' });
      return false;
    }
    return true;
  }

  server.get<{ Params: { conversationId: string }; Querystring: { refresh?: string } }>(
    '/api/dashboard/session/:conversationId/changes',
    { onSend: noStore, preHandler: [authMiddleware] },
    async (request, reply) => {
      try {
        const { conversationId } = request.params;
        if (!(await readable(request, reply, conversationId))) return;
        let live = false;
        if (request.query.refresh === '1' && refresher) live = await refresher(conversationId).catch(() => false);
        const doc = getCodeChangesStore().read(conversationId);
        reply.send({ doc: doc ? listView(doc) : null, live });
      } catch (error) {
        logger.error('Error reading code changes', error);
        reply.status(500).send({ error: 'Internal Server Error' });
      }
    },
  );

  server.get<{ Params: { conversationId: string }; Querystring: { repo?: string; path?: string } }>(
    '/api/dashboard/session/:conversationId/changes/file',
    { onSend: noStore, preHandler: [authMiddleware] },
    async (request, reply) => {
      try {
        const { repo, path } = request.query;
        if (
          typeof repo !== 'string' ||
          typeof path !== 'string' ||
          !repo ||
          !path ||
          repo.length > MAX_PARAM ||
          path.length > MAX_PARAM
        ) {
          reply.status(400).send({ error: 'bad_request' });
          return;
        }
        const { conversationId } = request.params;
        if (!(await readable(request, reply, conversationId))) return;
        const doc = getCodeChangesStore().read(conversationId);
        const sources = doc ? fileSources(doc, repo, path) : [];
        if (sources.length === 0) {
          reply.status(404).send({ error: 'not_found' });
          return;
        }
        // The collect these layers come from: the tab drops an answer of a collect other than the one it lists.
        reply.send({ repo, path, updatedAt: doc?.updatedAt, sources });
      } catch (error) {
        logger.error('Error reading a changed file', error);
        reply.status(500).send({ error: 'Internal Server Error' });
      }
    },
  );
}
