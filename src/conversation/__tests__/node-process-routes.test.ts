import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LeftoverBook, type LeftoverMeta } from '../../process-monitor/leftovers';
import type { ProcessTerminateInput } from '../../process-monitor/process-monitor';
import type { NodeProcessSnapshot, ProcessSample, ProcessTerminateResult } from '../../process-monitor/types';
import { registerNodeProcessRoutes, setNodeProcessSource } from '../node-process-routes';

/**
 * #1555 — the main node view's routes: an admin reads every task, anyone else their own plus one total; a process's
 * detail is its owner's or an admin's; killing takes the owner, an admin in admin mode, or the viewer token.
 */

function proc(pid: number, ppid: number, role: ProcessSample['role'], cpu = 1): ProcessSample {
  return {
    pid,
    ppid,
    startToken: `s${pid}`,
    depth: role === 'root' ? 0 : 1,
    role,
    state: 'sleeping',
    cpuPercent: cpu,
    rssBytes: 1_000,
    name: `p${pid}`,
    command: `cmd ${pid}`,
    cwd: '/tmp/x',
  };
}

const SNAPSHOT: NodeProcessSnapshot = {
  node: {
    nodeId: 'n1',
    platform: 'darwin',
    cpuCount: 8,
    cpuBusyPercent: 30,
    loadAvg1: 2,
    totalMemBytes: 16e9,
    availableMemBytes: 8e9,
  },
  sampledAt: 1,
  unattributed: { processCount: 0, cpuPercent: 0, rssBytes: 0 },
  sessions: [
    // Zhuge's live task: its Claude Code, a child, and a process that fell off its tree.
    {
      sessionKey: 'A',
      nodeId: 'n1',
      rootAlive: true,
      processCount: 3,
      stoppedCount: 0,
      cpuPercent: 3,
      rssBytes: 3_000,
      sampledAt: 1,
      processes: [proc(200, 100, 'root'), proc(300, 200, 'child'), proc(400, 1, 'orphan', 95)],
    },
    // Elon's closed task: one leftover.
    {
      sessionKey: 'B',
      nodeId: 'n1',
      rootAlive: false,
      processCount: 1,
      stoppedCount: 0,
      cpuPercent: 50,
      rssBytes: 1_000,
      sampledAt: 1,
      processes: [proc(700, 1, 'orphan', 50)],
    },
  ],
};

const BOARD: Record<string, LeftoverMeta> = { A: { ownerId: 'UZHUGE', ownerName: 'Zhuge', title: '작업 A' } };

let server: FastifyInstance;
let killed: ProcessTerminateInput[][];

beforeEach(async () => {
  killed = [];
  const book = new LeftoverBook({ file: null, lookup: (k) => BOARD[k] });
  book.noteStray('B', { ownerId: 'UELON', ownerName: 'Elon', title: '작업 B' });
  setNodeProcessSource({
    fresh: async () => SNAPSHOT,
    book,
    terminateMany: async (inputs) => {
      killed.push([...inputs]);
      return inputs.map(
        (i): ProcessTerminateResult =>
          i.pid === 200 && !i.allowRoot
            ? { ok: false, reason: 'root' }
            : { ok: true, pid: i.pid, signal: 'SIGTERM', gone: true },
      );
    },
    inspect: async ({ pid, sessionKey }) => ({ ok: true, detail: { pid, sessionKey } as never }),
  });
  server = Fastify();
  // Test auth: x-user = the signed-in Slack user, x-admin = in ADMIN_USERS, x-token = the viewer token.
  const auth = async (request: FastifyRequest, _reply: FastifyReply) => {
    const h = request.headers;
    (request as any).authContext = h['x-token']
      ? { mode: 'bearer_header', isAdmin: true }
      : { mode: 'oauth_jwt', userId: String(h['x-user'] ?? ''), isAdmin: h['x-admin'] === '1' };
  };
  registerNodeProcessRoutes(server, auth);
  await server.ready();
});

afterEach(async () => {
  setNodeProcessSource(null);
  await server.close();
});

const as = (user: string, extra: Record<string, string> = {}) => ({ 'x-user': user, ...extra });

describe('GET /api/dashboard/nodes/local/processes', () => {
  it('an admin reads every task with owners, leftovers flagged, busiest first', async () => {
    const res = await server.inject({
      url: '/api/dashboard/nodes/local/processes',
      headers: as('UADMIN', { 'x-admin': '1' }),
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(
      body.tasks.map((t: { sessionKey: string; ownerName: string; live: boolean }) => [
        t.sessionKey,
        t.ownerName,
        t.live,
      ]),
    ).toEqual([
      ['A', 'Zhuge', true],
      ['B', 'Elon', false],
    ]);
    expect(body.leftovers).toEqual({ processCount: 2, cpuPercent: 145, rssBytes: 2_000 });
    expect(body.others).toBeUndefined();
    expect(body.viewer).toEqual({ userId: 'UADMIN', admin: true });
  });

  it('anyone else reads their own tasks and one nameless total for the rest', async () => {
    const res = await server.inject({ url: '/api/dashboard/nodes/local/processes', headers: as('UZHUGE') });
    const body = res.json();
    expect(body.tasks.map((t: { sessionKey: string }) => t.sessionKey)).toEqual(['A']);
    expect(body.others).toEqual({ tasks: 1, processCount: 1, cpuPercent: 50, rssBytes: 1_000, leftoverCount: 1 });
    expect(JSON.stringify(body)).not.toContain('Elon');
    const stranger = (
      await server.inject({ url: '/api/dashboard/nodes/local/processes', headers: as('UNOBODY') })
    ).json();
    expect(stranger.tasks).toEqual([]);
    expect(stranger.others.tasks).toBe(2);
  });

  it('says so when the monitor is off', async () => {
    setNodeProcessSource(null);
    const res = await server.inject({ url: '/api/dashboard/nodes/local/processes', headers: as('UZHUGE') });
    expect(res.statusCode).toBe(503);
  });
});

describe('detail', () => {
  it('its task owner or an admin; nobody else', async () => {
    const url = '/api/dashboard/nodes/local/processes/700/detail?session=B&start=s700';
    expect((await server.inject({ url, headers: as('UELON') })).statusCode).toBe(200);
    expect((await server.inject({ url, headers: as('UADMIN', { 'x-admin': '1' }) })).statusCode).toBe(200);
    expect((await server.inject({ url, headers: as('UZHUGE') })).statusCode).toBe(403);
    expect(
      (await server.inject({ url: '/api/dashboard/nodes/local/processes/700/detail?session=B', headers: as('UELON') }))
        .statusCode,
    ).toBe(400);
  });
});

describe('kill', () => {
  const kill = (pid: number, sessionKey: string, headers: Record<string, string>) =>
    server.inject({
      method: 'POST',
      url: `/api/dashboard/nodes/local/processes/${pid}/kill`,
      headers,
      payload: { sessionKey, startToken: `s${pid}` },
    });

  it('the owner kills their leftover; a closed task’s may include its Claude Code (allowRoot)', async () => {
    const res = await kill(700, 'B', as('UELON'));
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, pid: 700, signal: 'SIGTERM', gone: true });
    expect(killed[0]).toEqual([{ sessionKey: 'B', pid: 700, startToken: 's700', allowRoot: true }]);
  });

  it('a live task’s Claude Code is refused (409 root): its 중지 stops it', async () => {
    const res = await kill(200, 'A', as('UZHUGE'));
    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe('root');
    expect(killed[0][0].allowRoot).toBe(false);
  });

  it('someone else is refused; an admin needs admin mode; the viewer token passes', async () => {
    expect((await kill(700, 'B', as('UZHUGE'))).statusCode).toBe(403);
    expect((await kill(700, 'B', as('UADMIN', { 'x-admin': '1' }))).statusCode).toBe(403);
    expect((await kill(700, 'B', as('UADMIN', { 'x-admin': '1', 'x-admin-mode': 'on' }))).statusCode).toBe(200);
    expect((await kill(700, 'B', { 'x-token': '1' })).statusCode).toBe(200);
    expect(killed).toHaveLength(2);
  });

  it('refuses a malformed request before anything else', async () => {
    const res = await server.inject({
      method: 'POST',
      url: '/api/dashboard/nodes/local/processes/abc/kill',
      headers: as('UELON'),
      payload: { sessionKey: 'B', startToken: 's700' },
    });
    expect(res.statusCode).toBe(400);
  });
});

describe('cleanup', () => {
  it('kills every leftover the caller may kill, never a live task’s Claude Code or its live children', async () => {
    const mine = (
      await server.inject({
        method: 'POST',
        url: '/api/dashboard/nodes/local/leftovers/cleanup',
        headers: as('UZHUGE'),
      })
    ).json();
    expect(killed[0].map((i) => [i.sessionKey, i.pid])).toEqual([['A', 400]]);
    expect(mine).toMatchObject({ ok: true, attempted: 1, killed: 1, remaining: 0 });
    const all = (
      await server.inject({
        method: 'POST',
        url: '/api/dashboard/nodes/local/leftovers/cleanup',
        headers: as('UADMIN', { 'x-admin': '1', 'x-admin-mode': 'on' }),
      })
    ).json();
    expect(killed[1].map((i) => [i.sessionKey, i.pid, i.allowRoot])).toEqual([
      ['A', 400, false],
      ['B', 700, true],
    ]);
    expect(all.killed).toBe(2);
    const none = (
      await server.inject({
        method: 'POST',
        url: '/api/dashboard/nodes/local/leftovers/cleanup',
        headers: as('UNOBODY'),
      })
    ).json();
    expect(none).toMatchObject({ attempted: 0, killed: 0 });
  });
});

describe('CSRF on the two that kill', () => {
  it('a request without the page’s token is refused before any signal, for 종료 and 전체 정리 alike', async () => {
    const guarded = Fastify();
    const auth = async (request: FastifyRequest) => {
      (request as any).authContext = { mode: 'oauth_jwt', userId: 'UELON', isAdmin: false };
    };
    const csrf = async (request: FastifyRequest, reply: FastifyReply) => {
      if (request.headers['x-csrf-token'] !== 'ok') return reply.code(403).send({ error: 'csrf' });
    };
    registerNodeProcessRoutes(guarded, auth, csrf);
    await guarded.ready();
    const post = (url: string, token?: string) =>
      guarded.inject({
        method: 'POST',
        url,
        headers: token ? { 'x-csrf-token': token } : {},
        payload: { sessionKey: 'B', startToken: 's700' },
      });
    for (const url of [
      '/api/dashboard/nodes/local/processes/700/kill',
      '/api/dashboard/nodes/local/leftovers/cleanup',
    ]) {
      expect((await post(url)).statusCode).toBe(403);
      expect((await post(url, 'wrong')).statusCode).toBe(403);
    }
    expect(killed).toEqual([]);
    // The same requests with the token go through.
    expect((await post('/api/dashboard/nodes/local/processes/700/kill', 'ok')).statusCode).toBe(200);
    expect((await post('/api/dashboard/nodes/local/leftovers/cleanup', 'ok')).statusCode).toBe(200);
    expect(killed).toHaveLength(2);
    await guarded.close();
  });
});
