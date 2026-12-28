/**
 * Code changes API (.prd/26, .prd/27 §6) — what a work session did to code, for the detail card's 변경점 tab.
 *
 *   GET /api/dashboard/session/:conversationId/changes[?refresh=start|force|1]
 *     → 200 { doc: CodeChangesDoc without patches | null, live: boolean, progress: CollectProgress | null, now }
 *       refresh=start: a collect of the conversation's live session starts, unless one runs or has just ended, and the
 *       stored document is answered at once (.prd/49 D1) — `live` says there is one to read. `force`: even if one has
 *       just ended. refresh=1: the answer waits for the collect (up to 20 s).
 *   GET /api/dashboard/session/:conversationId/changes/progress
 *     → 200 { progress: CollectProgress | null, now } — the collect under way, or the last one (.prd/49 D2, D3): its
 *       steps with their times, and what it could not read (`missed`). `now` is this host's clock, the one those times
 *       are on. Null for a node card's viewer who may not have its node read.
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
 *   GET /api/dashboard/session/:conversationId/changes/node-file?path=<path relative to the card's folder>
 *     → 200 { path, size, text } | { path, size, binary: true } — RN-7: a file of a node card's folder as it is on its
 *       node, for the card's owner and admins only (403 for anyone else); 400 for a path not inside the folder, 404 for
 *       a card not on a node, 503 { code: 'node_offline' } "노드 오프라인", 422 { code: 'node_read_refused' } with the
 *       reason (a link on the way, not a regular file, too large …)
 *
 * A node card (#1533 → RN-7, #1538, R9 · R21): its checkouts are on its node. With the node reads installed (both
 * remote-node switches on — `setCodeChangesNodeFiles`) its document is collected through its node and answered as any
 * card's, with `node: { files, offline?, note? }` — `files` says whether this viewer may read its files (owner, admin),
 * and a refresh reaches the node only for them (anyone else gets the last read); an offline node is said ("노드
 * 오프라인") with the last read. Without the node reads both routes answer 409 `node_card_unsupported` with "노드
 * 카드에서는 아직 지원 안 함 — …" and read nothing (no refresh, no store), after the same 404 gate — as before RN-7.
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  NODE_CARD_UNSUPPORTED,
  NODE_OFFLINE_TEXT,
  NodeOfflineError,
  NodeReadRefusedError,
  NodeReadsUnsupportedError,
  nodeCardUnsupported,
} from '../agent-runtime/node-placement';
import { fileSources } from '../code-changes/collector';
import { looksBinary } from '../code-changes/git-diff-parse';
import type { CollectProgress } from '../code-changes/progress';
import type { StartOutcome } from '../code-changes/service';
import { getCodeChangesStore, isStoreKey } from '../code-changes/store';
import { Logger } from '../logger';
import type { AuthContext } from './oauth';
import { getConversation } from './recorder';
import { canViewTask, viewerSeesPrivate } from './task-visibility';

const logger = new Logger('CodeChangesRoutes');

/**
 * True when a live session was collected; RN-7: `node-offline` when a node card's node is not online,
 * `node-unsupported` when its agent predates the reads (review R1 of #1611).
 */
type Refresher = (conversationId: string) => Promise<boolean | 'node-offline' | 'node-unsupported'>;
let refresher: Refresher | undefined;

/** The host's "collect this conversation's live session now" (index.ts). */
export function setCodeChangesRefresher(fn: Refresher | undefined): void {
  refresher = fn;
}

/** A collect asked for without waiting, and what it is doing (`createCodeChangesService`). */
interface Collecting {
  start(conversationId: string, opts: { force: boolean }): StartOutcome;
  progress(conversationId: string): (CollectProgress & { ahead?: number }) | undefined;
}
let collecting: Collecting | undefined;

/** The host's collector as the tab uses it (index.ts): start one, and see how far it is. */
export function setCodeChangesCollecting(c: Collecting | undefined): void {
  collecting = c;
}

/** What the route reads of a card: whether it is (or was) placed on a node, and whose it is. */
type CardLike = { readonly conversationId?: string; readonly ownerId?: string; readonly nodePlacement?: unknown };
type SessionOf = (
  conversationId: string,
  record: { readonly channelId: string; readonly threadTs: string },
) => CardLike | undefined;
let sessionOf: SessionOf | undefined;

/** #1533 — the host's card of a conversation (index.ts, {@link conversationCardFinder}): a node card's changes are not read here. */
export function setCodeChangesSessionOf(fn: SessionOf | undefined): void {
  sessionOf = fn;
}

/** RN-7 — a file of a node card's folder (relative to it), read on its node; throws NodeOfflineError · NodeReadRefusedError. */
type NodeFiles = (card: CardLike, path: string) => Promise<Buffer>;
let nodeFiles: NodeFiles | undefined;

/**
 * RN-7 (#1538) — the node card reads (index.ts, both remote-node switches on): a node card's 변경점 are answered from its
 * node's read, and its files are given to its owner and admins. Unset: a node card answers 409 as before RN-7.
 */
export function setCodeChangesNodeFiles(fn: NodeFiles | undefined): void {
  nodeFiles = fn;
}

/**
 * RN-7 (review R2 of #1611, G4) — whether a node card's node answers reads, by its stored hello (no read is sent): one
 * whose agent predates RN-7 is answered 409 `node_card_unsupported` for anyone who sees the card. Unset: it does.
 */
type NodeSupport = (card: CardLike) => boolean;
let nodeSupport: NodeSupport | undefined;

/** RN-7 (review R2 of #1611, G4) — the daemon's judgement of a node card's node (index.ts, with the node reads). */
export function setCodeChangesNodeSupport(fn: NodeSupport | undefined): void {
  nodeSupport = fn;
}

const isNodeCard = (card: CardLike | undefined): card is CardLike =>
  card?.nodePlacement !== undefined && card?.nodePlacement !== null;

/** A path relative to the card's folder that stays inside it: no `/` first, no empty, `.` or `..` step, no control. */
function isFolderPath(text: unknown): text is string {
  if (typeof text !== 'string' || text.length === 0 || text.length > 1024 || text.startsWith('/')) return false;
  for (const ch of text) {
    const code = ch.charCodeAt(0);
    if (code < 0x20 || code === 0x7f || ch === '\\') return false;
  }
  return text.split('/').every((step) => step !== '' && step !== '.' && step !== '..');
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

  /**
   * 404 (or, without the node reads, a node card's 409) answered here; else who reads, and the card the conversation
   * is (undefined: none found — a main card's record).
   */
  async function readable(
    request: FastifyRequest,
    reply: FastifyReply,
    conversationId: string,
  ): Promise<{ auth: AuthContext; card: CardLike | undefined } | undefined> {
    if (!isStoreKey(conversationId)) {
      reply.status(404).send({ error: 'Conversation not found' });
      return undefined;
    }
    const record = await getConversation(conversationId);
    if (!record) {
      reply.status(404).send({ error: 'Conversation not found' });
      return undefined;
    }
    // The card's rule, checked here too: the gate in front of this route reads the live session first, this the record.
    const auth = (request as FastifyRequest & { authContext?: AuthContext }).authContext;
    if (!auth || !canViewTask(auth, record)) {
      reply.status(404).send({ error: 'Conversation not found' });
      return undefined;
    }
    const card = sessionOf?.(conversationId, record);
    // #1533 (R21) — without the node reads a node card's checkouts are nowhere here: nothing of this host answers.
    const onNode =
      nodeFiles && !(isNodeCard(card) && nodeSupport && !nodeSupport(card))
        ? undefined
        : nodeCardUnsupported(card, 'code-changes');
    if (onNode) {
      reply.status(409).send({ error: onNode, code: 'node_card_unsupported' });
      return undefined;
    }
    return { auth, card };
  }

  /** What the collect is doing — of a node card, for whoever may have it read (its owner, admins): it names its folders. */
  const progressFor = (found: { auth: AuthContext; card: CardLike | undefined }, conversationId: string) =>
    !isNodeCard(found.card) || viewerSeesPrivate(found.auth, found.card?.ownerId)
      ? (collecting?.progress(conversationId) ?? null)
      : null;

  server.get<{ Params: { conversationId: string }; Querystring: { refresh?: string } }>(
    '/api/dashboard/session/:conversationId/changes',
    { onSend: noStore, preHandler: [authMiddleware] },
    async (request, reply) => {
      try {
        const { conversationId } = request.params;
        const found = await readable(request, reply, conversationId);
        if (!found) return;
        // RN-7 — a node card's files, and a fresh read on its node, are its owner's and the admins'.
        const onNode = isNodeCard(found.card);
        const files = onNode && viewerSeesPrivate(found.auth, found.card?.ownerId);
        let live = false;
        let offline = false;
        const ask = request.query.refresh;
        if (ask && (!onNode || files)) {
          const outcome =
            ask === '1'
              ? await refresher?.(conversationId).catch(() => false)
              : ask === 'start' || ask === 'force'
                ? collecting?.start(conversationId, { force: ask === 'force' })
                : false;
          // A node whose agent predates the reads: not supported there yet — as before RN-7 (review R1 of #1611).
          if (outcome === 'node-unsupported') {
            reply
              .status(409)
              .send({ error: NODE_CARD_UNSUPPORTED['code-changes'].text, code: 'node_card_unsupported' });
            return;
          }
          live = outcome === true || outcome === 'started' || outcome === 'fresh';
          offline = outcome === 'node-offline';
        }
        reply.send({
          doc: getCodeChangesStore().readList(conversationId) ?? null,
          live,
          progress: progressFor(found, conversationId),
          now: Date.now(),
          ...(onNode ? { node: { files, ...(offline ? { offline: true, note: NODE_OFFLINE_TEXT } : {}) } } : {}),
        });
      } catch (error) {
        logger.error('Error reading code changes', error);
        reply.status(500).send({ error: 'Internal Server Error' });
      }
    },
  );

  server.get<{ Params: { conversationId: string } }>(
    '/api/dashboard/session/:conversationId/changes/progress',
    { onSend: noStore, preHandler: [authMiddleware] },
    async (request, reply) => {
      try {
        const { conversationId } = request.params;
        const found = await readable(request, reply, conversationId);
        if (found) reply.send({ progress: progressFor(found, conversationId), now: Date.now() });
      } catch (error) {
        logger.error('Error reading the progress of a collect', error);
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

  server.get<{ Params: { conversationId: string }; Querystring: { path?: string } }>(
    '/api/dashboard/session/:conversationId/changes/node-file',
    { onSend: noStore, preHandler: [authMiddleware] },
    async (request, reply) => {
      try {
        const rel = request.query.path;
        // Inside the card's folder only — refused here, before the node is asked.
        if (!isFolderPath(rel)) {
          reply.status(400).send({ error: 'bad_request' });
          return;
        }
        const { conversationId } = request.params;
        const found = await readable(request, reply, conversationId);
        if (!found) return;
        const card = found.card;
        if (!nodeFiles || !isNodeCard(card)) {
          reply.status(404).send({ error: 'not_found' });
          return;
        }
        // The node's files are its owner's: the card's owner and admins read them — whoever else sees the card does not.
        if (!viewerSeesPrivate(found.auth, card.ownerId)) {
          reply.status(403).send({ error: 'forbidden' });
          return;
        }
        let bytes: Buffer;
        try {
          bytes = await nodeFiles(card, rel);
        } catch (error) {
          if (error instanceof NodeOfflineError) {
            reply.status(503).send({ error: NODE_OFFLINE_TEXT, code: 'node_offline' });
            return;
          }
          if (error instanceof NodeReadRefusedError) {
            reply.status(422).send({ error: error.message, code: 'node_read_refused' });
            return;
          }
          if (error instanceof NodeReadsUnsupportedError) {
            reply.status(409).send({ error: error.message, code: 'node_card_unsupported' });
            return;
          }
          throw error;
        }
        reply.send(
          looksBinary(bytes)
            ? { path: rel, size: bytes.length, binary: true }
            : { path: rel, size: bytes.length, text: bytes.toString('utf8') },
        );
      } catch (error) {
        logger.error('Error reading a node card file', error);
        reply.status(500).send({ error: 'Internal Server Error' });
      }
    },
  );
}
