import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerPublicChannel } from '../__fixtures__/public-channel';

/**
 * RN-6 (#1537, R21 — the feature turned on): a card placed on a remote node shows its processes like a main card — the
 * 프로세스 tab, the card's node badge, pause and resume — read from its node (the node process source, `rpc` on the
 * turn's connection), never from this host's monitor. The same rules as a main card: commands to the owner and admins
 * only, pause and resume by the owner (or an admin in admin mode) with CSRF. A process in depth is not read on a node
 * (`unsupported`). A host with no node process source (a remote-node switch off) answers as before RN-6: 409
 * `node_card_unsupported`.
 */

const mockConfig = {
  conversation: {
    summaryModel: 'claude-haiku-4-20250414',
    viewerHost: '127.0.0.1',
    viewerPort: 0,
    viewerUrl: '',
    viewerToken: 'test-token',
  },
  oauth: {
    google: { clientId: '', clientSecret: '' },
    microsoft: { clientId: '', clientSecret: '' },
    jwtSecret: '',
    jwtExpiresIn: 604800,
  },
};

vi.mock('../../config', () => ({ config: mockConfig }));
vi.mock('../../env-paths', () => ({ IS_DEV: true, DATA_DIR: '/tmp/test-data' }));
vi.mock('../../admin-utils', () => ({ isAdminUser: (id: string) => id === 'U_ADMIN' }));
vi.mock('../recorder', () => ({
  listConversations: vi.fn().mockResolvedValue([]),
  getConversation: vi.fn().mockResolvedValue(null),
  getTurnRawContent: vi.fn().mockResolvedValue(null),
}));
vi.mock('../viewer', () => ({
  renderConversationListPage: vi.fn().mockReturnValue('<html></html>'),
  renderConversationViewPage: vi.fn().mockReturnValue('<html></html>'),
}));
vi.mock('../../session-archive', () => ({
  getArchiveStore: () => ({ listRecent: () => [] }),
}));

const AUTH_HEADER = { Authorization: 'Bearer test-token' };
const NODE_KEY = 'C1:node';
const MAIN_KEY = 'C1:main';
const START = 'Mon Dec 1 10:01:00 2026';

function session(overrides: Record<string, any> = {}) {
  return {
    sessionId: 'sid',
    ownerId: 'U1',
    channelId: 'C1',
    threadTs: 'node',
    model: 'claude-opus-5-5[1m]',
    activityState: 'working',
    state: 'MAIN',
    lastActivity: new Date('2026-12-01T00:00:00Z'),
    ...overrides,
  };
}

const nodeCapacity = {
  nodeId: 'node_a',
  platform: 'darwin',
  cpuCount: 10,
  cpuBusyPercent: 7,
  loadAvg1: 1,
  totalMemBytes: 32e9,
  availableMemBytes: 20e9,
};
const proc = (pid: number, extra: Record<string, unknown> = {}) => ({
  pid,
  ppid: 1,
  startToken: START,
  depth: 0,
  role: 'root',
  state: 'running',
  cpuPercent: 30,
  rssBytes: 300e6,
  name: 'claude',
  command: 'claude --model …',
  cwd: '/Users/o/soma-work/s1',
  ...extra,
});
const nodeTree = {
  sessionKey: NODE_KEY,
  nodeId: 'node_a',
  rootAlive: true,
  processCount: 2,
  stoppedCount: 0,
  cpuPercent: 35,
  rssBytes: 400e6,
  sampledAt: 1,
  processes: [proc(200), proc(400, { ppid: 200, depth: 1, role: 'child', name: 'sleep', command: 'sleep' })],
};
const nodeSnapshot = {
  node: nodeCapacity,
  sampledAt: 1,
  sessions: [nodeTree],
  unattributed: { processCount: 0, cpuPercent: 0, rssBytes: 0 },
};

function localSource() {
  return {
    latest: vi.fn(() => ({
      node: { ...nodeCapacity, nodeId: 'main-host' },
      sampledAt: 1,
      sessions: [],
      unattributed: { processCount: 0, cpuPercent: 0, rssBytes: 0 },
    })),
    fresh: vi.fn(async () => {
      throw new Error('the main monitor must not be read for a node card');
    }),
    control: vi.fn(async () => {
      throw new Error('the main monitor must not signal for a node card');
    }),
    inspect: vi.fn(async () => {
      throw new Error('the main monitor must not inspect for a node card');
    }),
    onSample: vi.fn(() => () => {}),
  };
}

function nodeSource(live = true) {
  const listeners = new Set<(s: any) => void>();
  return {
    latest: vi.fn((key: string) => (live && key === NODE_KEY ? nodeSnapshot : null)),
    fresh: vi.fn(async (key: string) => (live && key === NODE_KEY ? nodeSnapshot : null)),
    control: vi.fn(async (input: any) => ({
      ok: true as const,
      pid: input.pid,
      state: input.action === 'pause' ? 'stopped' : 'sleeping',
    })),
    inspect: vi.fn(async () => ({ ok: false as const, reason: 'unsupported' as const })),
    nameOf: vi.fn((id: string) => (id === 'node_a' ? 'owner-mac' : undefined)),
    onSample: vi.fn((l: (s: any) => void) => {
      listeners.add(l);
      return () => listeners.delete(l);
    }),
    emit(s: any) {
      for (const l of listeners) l(s);
    },
  };
}

describe('Dashboard — a node card’s 프로세스 tab, badge, pause and resume (RN-6)', () => {
  let web: any;
  let dashboard: any;

  beforeEach(async () => {
    vi.resetModules();
    web = await import('../web-server');
    dashboard = await import('../dashboard');
    await web.startWebServer({ listen: false });
    await registerPublicChannel('C1');
    dashboard.setDashboardSessionAccessor(
      () =>
        new Map([
          [NODE_KEY, session({ nodePlacement: { nodeId: 'node_a', workDir: '/Users/o/soma-work/s1' } })],
          [MAIN_KEY, session({ threadTs: 'main' })],
        ]),
    );
  }, 60_000);

  afterEach(async () => {
    dashboard.setDashboardProcessSource(null);
    dashboard.setDashboardNodeProcessSource(null);
    await web.stopWebServer();
  });

  async function signIn(slackUserId: string) {
    const { issueSlackToken } = await import('../oauth');
    const token = issueSlackToken({ slackUserId, email: `${slackUserId}@slack.local`, name: slackUserId });
    const sso = await web.injectWebServer({ method: 'GET', url: `/auth/sso?token=${encodeURIComponent(token)}` });
    const cookie = String(sso.headers['set-cookie']).split(';')[0];
    const me = JSON.parse((await web.injectWebServer({ method: 'GET', url: '/auth/me', headers: { cookie } })).body);
    return { cookie, 'x-csrf-token': me.csrfToken as string };
  }
  const get = (headers: Record<string, string> = AUTH_HEADER, key = NODE_KEY) =>
    web.injectWebServer({ method: 'GET', url: `/api/dashboard/session/${encodeURIComponent(key)}/processes`, headers });
  const control = (op: string, pid: number, payload: unknown, headers: Record<string, string> = AUTH_HEADER) =>
    web.injectWebServer({
      method: 'POST',
      url: `/api/dashboard/session/${encodeURIComponent(NODE_KEY)}/processes/${pid}/${op}`,
      headers,
      payload,
    });
  const cardOf = async (key: string) =>
    Object.values(
      JSON.parse(
        (await web.injectWebServer({ method: 'GET', url: '/api/dashboard/sessions', headers: AUTH_HEADER })).body,
      ).board,
    )
      .filter(Array.isArray)
      .flat()
      .find((c: any) => c.key.endsWith(key)) as any;

  it('the tab reads the node’s tree — the node named as registered — and never this host’s monitor', async () => {
    const local = localSource();
    const remote = nodeSource();
    dashboard.setDashboardProcessSource(local);
    dashboard.setDashboardNodeProcessSource(remote);
    const res = await get(await signIn('U2'));
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.node).toEqual({ ...nodeCapacity, name: 'owner-mac' });
    expect(body.session.processes.map((p: any) => p.pid)).toEqual([200, 400]);
    expect(remote.fresh).toHaveBeenCalledWith(NODE_KEY, expect.any(Number));
    expect(local.fresh).not.toHaveBeenCalled();
  });

  it('commands and folders: the owner and admins only, as on a main card', async () => {
    dashboard.setDashboardNodeProcessSource(nodeSource());
    const read = async (who: string) => JSON.parse((await get(await signIn(who))).body);
    expect((await read('U1')).session.processes[1]).toMatchObject({ command: 'sleep', cwd: '/Users/o/soma-work/s1' });
    expect((await read('U_ADMIN')).session.processes[1].command).toBe('sleep');
    const other = await read('U2');
    expect(other.commands).toBe(false);
    expect(other.session.processes.map((p: any) => [p.command, p.cwd])).toEqual([
      ['', ''],
      ['', ''],
    ]);
  });

  it('a node card between turns: its node, no tree; no node source here (a switch off): not supported, as before RN-6', async () => {
    dashboard.setDashboardNodeProcessSource(nodeSource(false));
    const idle = JSON.parse((await get()).body);
    expect(idle.session).toBeNull();
    expect(idle.node).toMatchObject({ nodeId: 'node_a', name: 'owner-mac' });
    dashboard.setDashboardNodeProcessSource(null);
    const local = localSource();
    dashboard.setDashboardProcessSource(local);
    const off = await get();
    expect(off.statusCode).toBe(409);
    expect(JSON.parse(off.body)).toMatchObject({ code: 'node_card_unsupported' });
    const paused = await control('pause', 400, { startToken: START }, await signIn('U1'));
    expect(paused.statusCode).toBe(409);
    expect(local.fresh).not.toHaveBeenCalled();
    expect(local.control).not.toHaveBeenCalled();
    // A main card on the same host still reads its monitor.
    expect((await get(AUTH_HEADER, MAIN_KEY)).statusCode).not.toBe(409);
  });

  it('V6.1 — pause and resume go to the node source with the pid and the start time; this host signals nothing', async () => {
    const local = localSource();
    const remote = nodeSource();
    dashboard.setDashboardProcessSource(local);
    dashboard.setDashboardNodeProcessSource(remote);
    const owner = await signIn('U1');
    const paused = await control('pause', 400, { startToken: START }, owner);
    expect(paused.statusCode).toBe(200);
    expect(JSON.parse(paused.body)).toEqual({ ok: true, pid: 400, state: 'stopped' });
    expect(remote.control).toHaveBeenCalledWith({ sessionKey: NODE_KEY, pid: 400, startToken: START, action: 'pause' });
    expect((await control('resume', 400, { startToken: START }, owner)).statusCode).toBe(200);
    expect(local.control).not.toHaveBeenCalled();
  });

  it('only the owner, or an admin in admin mode, with CSRF — the existing rule', async () => {
    const remote = nodeSource();
    dashboard.setDashboardNodeProcessSource(remote);
    const body = { startToken: START };
    expect((await control('pause', 400, body, await signIn('U2'))).statusCode).toBe(403);
    const admin = await signIn('U_ADMIN');
    expect((await control('pause', 400, body, admin)).statusCode).toBe(403);
    expect((await control('pause', 400, body, { ...admin, 'x-admin-mode': 'on' })).statusCode).toBe(200);
    const { cookie } = await signIn('U1');
    expect((await control('pause', 400, body, { cookie })).statusCode).toBe(403);
    expect(remote.control).toHaveBeenCalledTimes(1);
  });

  it('the node’s refusal is the answer (another start time: 409 stale); a failed node read is a 500, never done', async () => {
    const remote = nodeSource();
    remote.control.mockResolvedValueOnce({ ok: false, reason: 'stale' } as never);
    dashboard.setDashboardNodeProcessSource(remote);
    const stale = await control('pause', 400, { startToken: 'Mon Dec 1 09:00:00 2026' });
    expect(stale.statusCode).toBe(409);
    expect(JSON.parse(stale.body)).toEqual({ ok: false, code: 'stale' });
    remote.control.mockRejectedValueOnce(new Error('the node did not answer in time'));
    expect((await control('pause', 400, { startToken: START })).statusCode).toBe(500);
    remote.fresh.mockRejectedValueOnce(new Error('incomplete'));
    expect((await get()).statusCode).toBe(500);
  });

  it('a process in depth on a node card: the node source answers unsupported (501), not node_card_unsupported', async () => {
    const remote = nodeSource();
    dashboard.setDashboardNodeProcessSource(remote);
    const res = await web.injectWebServer({
      method: 'GET',
      url: `/api/dashboard/session/${encodeURIComponent(NODE_KEY)}/processes/400/detail?start=${encodeURIComponent(START)}`,
      headers: await signIn('U1'),
    });
    expect(res.statusCode).toBe(501);
    expect(JSON.parse(res.body)).toEqual({ ok: false, code: 'unsupported' });
    expect(remote.inspect).toHaveBeenCalledWith({ sessionKey: NODE_KEY, pid: 400, startToken: START });
  });

  it('the node card carries its node badge (procUsage from the node, named as registered); a main card its own', async () => {
    dashboard.setDashboardProcessSource(localSource());
    dashboard.setDashboardNodeProcessSource(nodeSource());
    expect((await cardOf(NODE_KEY)).procUsage).toEqual({
      nodeId: 'node_a',
      nodeName: 'owner-mac',
      cpuCount: 10,
      nodeMemBytes: 32e9,
      rootAlive: true,
      processCount: 2,
      stoppedCount: 0,
      cpuPercent: 35,
      rssBytes: 400e6,
    });
    expect(await cardOf(MAIN_KEY)).not.toHaveProperty('procUsage');
  });

  it('the node source’s rounds push only the node cards whose badge changed, and once more when the turn ends', () => {
    const remote = nodeSource();
    const pushCard = vi.fn();
    dashboard.setDashboardNodeProcessSource(remote, pushCard);
    remote.emit([nodeSnapshot]);
    remote.emit([nodeSnapshot]);
    remote.emit([]);
    expect(pushCard.mock.calls).toEqual([[NODE_KEY], [NODE_KEY]]);
    dashboard.setDashboardNodeProcessSource(null);
    remote.emit([nodeSnapshot]);
    expect(pushCard).toHaveBeenCalledTimes(2);
  });
});
