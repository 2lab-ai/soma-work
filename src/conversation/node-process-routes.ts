/**
 * #1555 — the main node view's HTTP surface: every process soma-work started on this node, by task, with the
 * leftovers a task left behind, and the way to kill them.
 *
 *   GET  /api/dashboard/nodes/local/processes[?scan=1]        → the node view (scan=1: run the folder scan first)
 *   GET  /api/dashboard/nodes/local/processes/:pid/detail?session=&start=   → one process in depth (a snapshot)
 *   POST /api/dashboard/nodes/local/processes/:pid/kill       { sessionKey, startToken } → SIGTERM, then SIGKILL
 *   POST /api/dashboard/nodes/local/leftovers/cleanup         → every leftover the caller may kill
 *
 * Who sees what (the 프로세스 tab's rule, node-wide):
 * - An admin reads every task, with owner names, commands and folders.
 * - Anyone else reads their own tasks only, plus one total for everyone else's (count, CPU, memory — no names).
 * - A process's detail: its task's owner, or an admin.
 * - Killing: the task's owner, an admin in admin mode, or the viewer token (the #716 write policy). A live task's
 *   own Claude Code is not killed here — its 중지 stops it and the task can be resumed.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { Logger } from '../logger';
import type { LeftoverBook } from '../process-monitor/leftovers';
import type { ProcessTerminateInput } from '../process-monitor/process-monitor';
import type {
  NodeProcessSnapshot,
  NodeProcessView,
  NodeTaskGroup,
  ProcessInspectResult,
  ProcessTerminateResult,
} from '../process-monitor/types';
import { getActiveWorkerNicknames } from '../process-monitor/worker-nicknames';

type Middleware = (request: FastifyRequest, reply: FastifyReply) => Promise<void>;

const logger = new Logger('NodeProcessRoutes');

/** What the routes read and act through: the node's monitor, its leftover book and folder scan. */
export interface NodeProcessSource {
  fresh(maxAgeMs?: number): Promise<NodeProcessSnapshot>;
  terminateMany(inputs: readonly ProcessTerminateInput[]): Promise<ProcessTerminateResult[]>;
  inspect(input: { sessionKey: string; pid: number; startToken: string }): Promise<ProcessInspectResult>;
  readonly book: LeftoverBook;
  /** Run the folder scan now (throttled); how many strays it adopted. */
  scanNow?(): Promise<number>;
  /** The tasks a folder scan since then found processes of that had left their trees; undefined: nobody could look. */
  strayOf?(since: number): Promise<ReadonlySet<string> | undefined>;
}

let source: NodeProcessSource | null = null;

export function setNodeProcessSource(next: NodeProcessSource | null): void {
  source = next;
}

export const getNodeProcessSource = (): NodeProcessSource | null => source;

interface Viewer {
  readonly userId: string;
  /** Reads every task (admins; the viewer token). */
  readonly admin: boolean;
}

function viewerOf(request: FastifyRequest): Viewer | null {
  const auth = (request as any).authContext;
  if (!auth) return null;
  return { userId: typeof auth.userId === 'string' ? auth.userId : '', admin: auth.isAdmin === true };
}

/** The #716 write policy: the owner, an admin with `X-Admin-Mode: on`, or the viewer token. */
export function mayKill(request: FastifyRequest, ownerId: string): boolean {
  const auth = (request as any).authContext;
  if (!auth) return false;
  if (auth.mode === 'bearer_header' || auth.mode === 'bearer_cookie') return true;
  if (typeof auth.userId === 'string' && auth.userId && ownerId && auth.userId === ownerId) return true;
  const header = request.headers?.['x-admin-mode'];
  const on = Array.isArray(header) ? header[0] === 'on' : header === 'on';
  return auth.isAdmin === true && on;
}

/** The node view as this viewer may read it: all tasks for an admin; their own plus a total of the rest otherwise. */
export function viewFor(view: NodeProcessView, viewer: Viewer, nodeName?: string) {
  const node = nodeName ? { ...view.node, name: nodeName } : view.node;
  if (viewer.admin) return { ...view, node, viewer };
  const mine: NodeTaskGroup[] = [];
  const others = { tasks: 0, processCount: 0, cpuPercent: 0, rssBytes: 0, leftoverCount: 0 };
  for (const t of view.tasks) {
    if (viewer.userId && t.ownerId === viewer.userId) mine.push(t);
    else {
      others.tasks++;
      others.processCount += t.processCount;
      others.cpuPercent += t.cpuPercent;
      others.rssBytes += t.rssBytes;
      others.leftoverCount += t.leftoverCount;
    }
  }
  others.cpuPercent = Math.round(others.cpuPercent * 10) / 10;
  return { ...view, node, tasks: mine, others, viewer };
}

const PID = /^[1-9]\d{0,9}$/;

function startTokenOk(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0 && v.length <= 64;
}

const FAIL_STATUS: Record<Exclude<ProcessTerminateResult, { ok: true }>['reason'], number> = {
  'not-found': 404,
  stale: 409,
  denied: 403,
  unsupported: 501,
  root: 409,
  zombie: 409,
};

export function registerNodeProcessRoutes(
  server: FastifyInstance,
  authMiddleware: Middleware,
  csrfMiddleware?: Middleware,
): void {
  const read = { preHandler: [authMiddleware] };
  const write = { preHandler: [authMiddleware, ...(csrfMiddleware ? [csrfMiddleware] : [])] };

  server.get<{ Querystring: { scan?: string } }>(
    '/api/dashboard/nodes/local/processes',
    read,
    async (request, reply) => {
      const viewer = viewerOf(request);
      if (!viewer) {
        reply.status(401).send({ error: 'Sign in first' });
        return;
      }
      const src = source;
      if (!src) {
        reply.status(503).send({ error: 'Process monitor is not running', code: 'monitor_off' });
        return;
      }
      try {
        const adopted = request.query?.scan === '1' && src.scanNow ? await src.scanNow() : 0;
        const snapshot = await src.fresh(adopted > 0 ? 0 : 2_000);
        const nodeName = getActiveWorkerNicknames()?.nicknameOf(snapshot.node.nodeId);
        reply.send(viewFor(src.book.view(snapshot), viewer, nodeName));
      } catch (error) {
        logger.warn('Node process view failed', { error: error instanceof Error ? error.message : String(error) });
        reply.status(500).send({ error: 'Node sample failed' });
      }
    },
  );

  server.get<{ Params: { pid: string }; Querystring: { session?: unknown; start?: unknown } }>(
    '/api/dashboard/nodes/local/processes/:pid/detail',
    read,
    async (request, reply) => {
      const viewer = viewerOf(request);
      const src = source;
      const pid = PID.test(request.params.pid ?? '') ? Number(request.params.pid) : Number.NaN;
      const sessionKey = request.query?.session;
      const startToken = request.query?.start;
      if (!Number.isSafeInteger(pid) || typeof sessionKey !== 'string' || !sessionKey || !startTokenOk(startToken)) {
        reply.status(400).send({ error: 'pid, session and start (the start time the list showed) are required' });
        return;
      }
      if (!src) {
        reply.status(503).send({ error: 'Process monitor is not running', code: 'monitor_off' });
        return;
      }
      const ownerId = src.book.metaOf(sessionKey)?.ownerId ?? '';
      if (!viewer || (!viewer.admin && !(viewer.userId && viewer.userId === ownerId))) {
        reply.status(403).send({ error: 'Only the task owner and admins can open a process', code: 'forbidden' });
        return;
      }
      try {
        const result = await src.inspect({ sessionKey, pid, startToken });
        if (result.ok) {
          reply.send({ ok: true, detail: result.detail });
          return;
        }
        const status = { 'not-found': 404, stale: 409, unsupported: 501, busy: 429 }[result.reason];
        reply.status(status).send({ ok: false, code: result.reason });
      } catch (error) {
        logger.warn('Node process inspect failed', { error: error instanceof Error ? error.message : String(error) });
        reply.status(500).send({ error: 'Process inspect failed' });
      }
    },
  );

  server.post<{ Params: { pid: string }; Body: { sessionKey?: unknown; startToken?: unknown } | undefined }>(
    '/api/dashboard/nodes/local/processes/:pid/kill',
    write,
    async (request, reply) => {
      const src = source;
      const pid = PID.test(request.params.pid ?? '') ? Number(request.params.pid) : Number.NaN;
      const sessionKey = request.body?.sessionKey;
      const startToken = request.body?.startToken;
      if (!Number.isSafeInteger(pid) || typeof sessionKey !== 'string' || !sessionKey || !startTokenOk(startToken)) {
        reply
          .status(400)
          .send({ error: 'pid, sessionKey and startToken (the start time the list showed) are required' });
        return;
      }
      if (!src) {
        reply.status(503).send({ error: 'Process monitor is not running', code: 'monitor_off' });
        return;
      }
      const ownerId = src.book.metaOf(sessionKey)?.ownerId ?? '';
      if (!mayKill(request, ownerId)) {
        reply.status(403).send({
          error: 'Killing a process takes its task owner, or an admin in admin mode',
          code: 'forbidden',
        });
        return;
      }
      try {
        const [result] = await src.terminateMany([
          { sessionKey, pid, startToken, allowRoot: !src.book.isLive(sessionKey) },
        ]);
        logger.info('Process kill from the main node view', {
          sessionKey,
          pid,
          actor: (request as any).authContext?.userId,
          result: result.ok ? `${result.signal}${result.gone ? '' : ' (still there)'}` : result.reason,
        });
        if (result.ok) {
          reply.send(result);
          return;
        }
        reply.status(FAIL_STATUS[result.reason]).send({ ok: false, code: result.reason });
      } catch (error) {
        logger.error('Process kill failed', error);
        reply.status(500).send({ error: 'Internal Server Error' });
      }
    },
  );

  server.post('/api/dashboard/nodes/local/leftovers/cleanup', write, async (request, reply) => {
    const src = source;
    if (!src) {
      reply.status(503).send({ error: 'Process monitor is not running', code: 'monitor_off' });
      return;
    }
    try {
      const view = src.book.view(await src.fresh(0));
      const inputs: ProcessTerminateInput[] = [];
      const names: string[] = [];
      for (const t of view.tasks) {
        if (!mayKill(request, t.ownerId)) continue;
        for (const p of t.processes) {
          if (!p.leftover || p.state === 'zombie') continue;
          inputs.push({ sessionKey: t.sessionKey, pid: p.pid, startToken: p.startToken, allowRoot: !t.live });
          names.push(p.name);
        }
      }
      const results = await src.terminateMany(inputs);
      const rows = results.map((r, i) => ({
        sessionKey: inputs[i].sessionKey,
        pid: inputs[i].pid,
        name: names[i],
        ...r,
      }));
      const killed = rows.filter((r) => r.ok && r.gone).length;
      logger.info('Leftover cleanup from the main node view', {
        actor: (request as any).authContext?.userId,
        attempted: rows.length,
        killed,
      });
      reply.send({ ok: true, attempted: rows.length, killed, remaining: rows.length - killed, results: rows });
    } catch (error) {
      logger.error('Leftover cleanup failed', error);
      reply.status(500).send({ error: 'Internal Server Error' });
    }
  });
}
