/**
 * #744 — the dashboard's context rollback routes: GET …/rollback-points and
 * POST …/rollback (request or cancel), behind the owner gate, answered by the
 * host handler (SlackHandler in production).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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

const { forkable } = vi.hoisted(() => ({ forkable: vi.fn((): object => ({ why: 'no' })) }));
vi.mock('../../session/task-fork', async (original) => ({ ...(await original<object>()), forkOf: forkable }));

const AUTH_HEADER = { Authorization: 'Bearer test-token' };

function liveSession(overrides: Record<string, any> = {}) {
  return {
    sessionId: 'sid1',
    conversationId: 'conv1',
    ownerId: 'U1',
    channelId: 'C1',
    threadTs: 't1',
    activityState: 'idle',
    state: 'MAIN',
    lastActivity: new Date('2026-11-02T00:00:00Z'),
    ...overrides,
  };
}

describe('Dashboard — context rollback routes (#744)', () => {
  let web: any;
  let dashboard: any;

  beforeEach(async () => {
    vi.resetModules();
    web = await import('../web-server');
    dashboard = await import('../dashboard');
    await web.startWebServer({ listen: false });
  });
  afterEach(async () => {
    dashboard.setDashboardRollbackHandler(null);
    await web.stopWebServer();
  });

  it('GET rollback-points answers the host view', async () => {
    dashboard.setDashboardSessionAccessor(() => new Map([['C1:t1', liveSession()]]));
    const points = vi.fn(async () => ({ inputs: [{ anchor: 'a', label: 'l', at: 1 }], worklog: [] }));
    dashboard.setDashboardRollbackHandler({ points, request: vi.fn() });
    const res = await web.injectWebServer({
      method: 'GET',
      url: `/api/dashboard/session/${encodeURIComponent('C1:t1')}/rollback-points`,
      headers: AUTH_HEADER,
    });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).inputs[0].anchor).toBe('a');
    expect(points).toHaveBeenCalledWith('C1:t1', undefined);
  });

  it('POST title gives the session the title a person wrote; an empty one is refused', async () => {
    dashboard.setDashboardSessionAccessor(() => new Map([['C1:t1', liveSession()]]));
    const write = vi.fn();
    dashboard.setDashboardTitleWriter(write);
    const post = (title: unknown) =>
      web.injectWebServer({
        method: 'POST',
        url: `/api/dashboard/session/${encodeURIComponent('C1:t1')}/title`,
        headers: { ...AUTH_HEADER, 'content-type': 'application/json' },
        payload: JSON.stringify({ title }),
      });
    expect((await post('  Rocket  ')).statusCode).toBe(200);
    expect(write).toHaveBeenCalledWith('C1:t1', 'Rocket');
    expect((await post(' ')).statusCode).toBe(400);
    expect((await post(3)).statusCode).toBe(400);
  });

  it('POST fork starts a task in the same channel with what the old one knew, for its own person only', async () => {
    const old = { ...liveSession({ model: 'm2', effort: 'high', title: 'Paint' }) };
    dashboard.setDashboardSessionAccessor(() => new Map([['C1:t1', old]]));
    const channels = [{ id: 'C1', name: 'work' }];
    let stage: string | undefined;
    let status = 'running';
    const progress = await import('../instruction-progress');
    let inChannel = false;
    const start = vi.fn(async (_who: string, { requestId }: { requestId: string }) => {
      if (stage) progress.noteInstructionStage('C1:9', requestId, stage as never);
      return { channel: 'C1', threadTs: '9', sessionKey: 'C1:9', status };
    });
    const models = [
      { nickname: 'a', model: 'm1' },
      { nickname: 'b', model: 'm2' },
    ];
    dashboard.setDashboardNewTaskProvider({
      context: async () => ({ models, defaultEffort: 'low', channels }),
      start,
      isMember: async () => inChannel,
    });
    const fork = (who: string, body: object) =>
      web.requestAs(who, 'POST', `/api/dashboard/session/${encodeURIComponent('C1:t1')}/fork`, body);
    expect((await fork('U2', { message: 'go' })).status).toBeGreaterThanOrEqual(403);
    expect((await fork('U1', { message: ' ' })).status).toBe(400);
    expect((await fork('U1', { message: 'go' })).status).toBe(409);
    forkable.mockReturnValue({ sessionId: 'sid1', uuid: 'u' });
    expect(await fork('U1', { message: 'go', anchor: 'x' })).toMatchObject({
      status: 200,
      body: { threadKey: 'C1:9' },
    });
    expect(forkable).toHaveBeenLastCalledWith(old, 'x');
    expect(start).toHaveBeenCalledTimes(1);
    expect(start).toHaveBeenCalledWith(
      'U1',
      expect.objectContaining({
        prompt: 'go',
        channelId: 'C1',
        nickname: 'b',
        effort: 'high',
        fork: { from: { sessionId: 'sid1', uuid: 'u', opening: 'go' }, title: 'Paint (복제)' },
      }),
    );
    // No card came, and nothing says it stands in the line: that is no success yet.
    status = 'starting';
    expect((await fork('U1', { message: 'go' })).body).toMatchObject({ ok: true, unsure: true });
    stage = 'queued';
    expect((await fork('U1', { message: 'go' })).body.unsure).toBeUndefined();
    stage = 'same-work';
    expect(await fork('U1', { message: 'go' })).toMatchObject({
      status: 409,
      body: { error: expect.stringContaining('이미 진행 중') },
    });
    // Whoever has left the channel since starts nothing there; their own DM is on no list.
    stage = undefined;
    channels.pop();
    const before = start.mock.calls.length;
    expect((await fork('U1', { message: 'go' })).status).toBe(409);
    expect(start).toHaveBeenCalledTimes(before);
    // A channel without a repository is on no list either: whoever is in it may.
    inChannel = true;
    expect((await fork('U1', { message: 'go' })).status).toBe(200);
    inChannel = false;
    old.channelId = 'D1';
    expect((await fork('U1', { message: 'go' })).status).toBe(200);
  });

  it('POST rollback passes the point; a refusal answers its status and words', async () => {
    dashboard.setDashboardSessionAccessor(() => new Map([['C1:t1', liveSession()]]));
    const request = vi
      .fn()
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce({ ok: false, reason: 'busy' })
      .mockResolvedValueOnce({ ok: true, cancelled: true });
    dashboard.setDashboardRollbackHandler({ points: vi.fn(), request });
    const post = (payload: unknown) =>
      web.injectWebServer({
        method: 'POST',
        url: `/api/dashboard/session/${encodeURIComponent('C1:t1')}/rollback`,
        headers: AUTH_HEADER,
        payload,
      });

    const ok = await post({ anchor: 'sid1~0~u', label: '입력 직전: x', source: 'input', at: 50 });
    expect(ok.statusCode).toBe(200);
    expect(request).toHaveBeenNthCalledWith(
      1,
      'C1:t1',
      { anchor: 'sid1~0~u', label: '입력 직전: x', source: 'input', at: 50 },
      undefined,
    );

    const busy = await post({ anchor: 'sid1~0~u', label: 'x', source: 'worklog' });
    expect(busy.statusCode).toBe(409);
    expect(JSON.parse(busy.body).error).toContain('진행 중');

    const cancel = await post({ cancel: true });
    expect(cancel.statusCode).toBe(200);
    expect(request).toHaveBeenNthCalledWith(3, 'C1:t1', { cancel: true }, undefined);
  });

  it('POST rollback carries an input point’s instruction (quoted in the thread) and Redo (2026-11-03)', async () => {
    dashboard.setDashboardSessionAccessor(() => new Map([['C1:t1', liveSession()]]));
    const request = vi
      .fn()
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce({ ok: false, reason: 'nothing-to-redo' });
    dashboard.setDashboardRollbackHandler({ points: vi.fn(), request });
    const post = (payload: unknown) =>
      web.injectWebServer({
        method: 'POST',
        url: `/api/dashboard/session/${encodeURIComponent('C1:t1')}/rollback`,
        headers: AUTH_HEADER,
        payload,
      });
    const withText = await post({
      anchor: 'sid1~0~u',
      label: '입력 직전: 배포해',
      source: 'input',
      at: 5,
      text: '배포해\n자세히',
    });
    expect(withText.statusCode).toBe(200);
    expect(request).toHaveBeenNthCalledWith(
      1,
      'C1:t1',
      { anchor: 'sid1~0~u', label: '입력 직전: 배포해', source: 'input', at: 5, text: '배포해\n자세히' },
      undefined,
    );
    const redo = await post({ redo: true });
    expect(redo.statusCode).toBe(200);
    expect(request).toHaveBeenNthCalledWith(2, 'C1:t1', { redo: true }, undefined);
    const nothing = await post({ redo: true });
    expect(nothing.statusCode).toBe(409);
    expect(JSON.parse(nothing.body).error).toContain('되돌리기를 취소할 것이 없습니다');
    const tooLong = await post({ anchor: 'sid1~0~u', label: 'x', source: 'input', text: 'x'.repeat(4001) });
    expect(tooLong.statusCode).toBe(400);
    expect(request).toHaveBeenCalledTimes(3);
  });

  it('rejects a malformed body before the handler', async () => {
    dashboard.setDashboardSessionAccessor(() => new Map([['C1:t1', liveSession()]]));
    const request = vi.fn();
    dashboard.setDashboardRollbackHandler({ points: vi.fn(), request });
    const res = await web.injectWebServer({
      method: 'POST',
      url: `/api/dashboard/session/${encodeURIComponent('C1:t1')}/rollback`,
      headers: AUTH_HEADER,
      payload: { anchor: 'x', source: 'elsewhere' },
    });
    expect(res.statusCode).toBe(400);
    const badAt = await web.injectWebServer({
      method: 'POST',
      url: `/api/dashboard/session/${encodeURIComponent('C1:t1')}/rollback`,
      headers: AUTH_HEADER,
      payload: { anchor: 'sid1~0~u', label: 'x', source: 'input', at: 'yesterday' },
    });
    expect(badAt.statusCode).toBe(400);
    expect(request).not.toHaveBeenCalled();
  });

  it('the card says a rollback is possible and shows a waiting one', async () => {
    dashboard.setDashboardSessionAccessor(
      () =>
        new Map([
          [
            'C1:t1',
            liveSession({
              pendingRewind: {
                anchor: 'a',
                label: '입력 직전: 배포',
                requestedAt: 9,
                requestedBy: 'U1',
                source: 'input',
              },
            }),
          ],
        ]),
    );
    const res = await web.injectWebServer({ method: 'GET', url: '/api/dashboard/sessions', headers: AUTH_HEADER });
    const board = JSON.parse(res.body).board;
    const all = Object.values(board).flat() as any[];
    const card = all.find((c: any) => c && c.key === 'C1:t1');
    expect(card.rollbackAvailable).toBe(true);
    expect(card.pendingRewind).toEqual({ label: '입력 직전: 배포', requestedAt: 9, source: 'input' });
    expect(card.rewindRedo).toBeUndefined();
  });

  it('a waiting rollback says what it keeps (the marks show at once) and how far Redo goes (2026-11-03)', async () => {
    dashboard.setDashboardSessionAccessor(
      () =>
        new Map([
          [
            'C1:t1',
            liveSession({
              pendingRewind: {
                anchor: 'a',
                label: '응답까지: ok',
                requestedAt: 9,
                requestedBy: 'U1',
                source: 'worklog',
                keptUntil: 4,
              },
              rewindRedo: [null, { anchor: 'b', label: 'x', requestedAt: 7, requestedBy: 'U1', source: 'input' }],
            }),
          ],
        ]),
    );
    const res = await web.injectWebServer({ method: 'GET', url: '/api/dashboard/sessions', headers: AUTH_HEADER });
    const card = (Object.values(JSON.parse(res.body).board).flat() as any[]).find((c: any) => c && c.key === 'C1:t1');
    expect(card.pendingRewind).toEqual({ label: '응답까지: ok', requestedAt: 9, source: 'worklog', keptUntil: 4 });
    expect(card.rewindRedo).toBe(2);
  });

  it('the card carries what earlier rollbacks dropped, for the log and the conversation marks', async () => {
    dashboard.setDashboardSessionAccessor(
      () =>
        new Map([['C1:t1', liveSession({ contextRewinds: [{ from: 10, to: 20, label: '입력 직전: 배포', at: 21 }] })]]),
    );
    const res = await web.injectWebServer({ method: 'GET', url: '/api/dashboard/sessions', headers: AUTH_HEADER });
    const all = Object.values(JSON.parse(res.body).board).flat() as any[];
    const card = all.find((c: any) => c && c.key === 'C1:t1');
    expect(card.contextRewinds).toEqual([{ from: 10, to: 20, label: '입력 직전: 배포', at: 21 }]);
  });
});
