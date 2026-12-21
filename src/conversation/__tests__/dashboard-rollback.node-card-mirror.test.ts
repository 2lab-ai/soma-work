/**
 * RN-8b (#1626, A50 · V8.1) — the dashboard's context rollback on a node card, on a host with the node cards' mirror
 * (both remote-node switches on): no longer "not supported" — the rollback handler reads the node's proven copy, and a
 * copy not proven is answered 409 `node_card_mirror_unproven` with the mirror's reason (never a list, never a waiting
 * rollback). Without the mirror the routes answer as before (`dashboard-node-card-unsupported.test.ts`).
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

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
  resummarizeTurn: vi.fn().mockResolvedValue(true),
}));
vi.mock('../viewer', () => ({
  renderConversationListPage: vi.fn().mockReturnValue('<html></html>'),
  renderConversationViewPage: vi.fn().mockReturnValue('<html></html>'),
}));
vi.mock('../../session-archive', () => ({
  getArchiveStore: () => ({ listRecent: () => [] }),
}));

const AUTH_HEADER = { Authorization: 'Bearer test-token' };
const KEY = encodeURIComponent('C1:t1');

function nodeCard() {
  return {
    sessionId: 'sid1',
    conversationId: 'conv1',
    ownerId: 'U1',
    channelId: 'C1',
    threadTs: 't1',
    activityState: 'idle',
    state: 'MAIN',
    lastActivity: new Date('2026-12-01T00:00:00Z'),
    nodePlacement: { nodeId: 'node_a', workDir: '/Users/o/soma-work/s1' },
  };
}

describe('Dashboard — a node card’s rollback with the mirror on this host (RN-8b)', () => {
  let web: any;
  let dashboard: any;
  let transcripts: any;
  const points = vi.fn();
  const request = vi.fn();

  beforeAll(async () => {
    web = await import('../web-server');
    dashboard = await import('../dashboard');
    transcripts = await import('../../remote-node-transcripts');
    await web.startWebServer({ listen: false });
    dashboard.setDashboardSessionAccessor(() => new Map([['C1:t1', nodeCard()]]));
    dashboard.setDashboardRollbackHandler({ points, request });
    transcripts.setNodeCardMirror({ proven: () => ({}), prove: async () => ({}), onSettled: () => undefined });
    // Loading the dashboard takes long on a busy host.
  }, 180_000);
  afterEach(() => {
    points.mockReset();
    request.mockReset();
  });
  afterAll(async () => {
    transcripts?.setNodeCardMirror(undefined);
    dashboard?.setDashboardRollbackHandler(null);
    await web?.stopWebServer();
  });

  it.each([
    ['GET', `/api/dashboard/session/${KEY}/rollback-points`, undefined],
    ['POST', `/api/dashboard/session/${KEY}/rollback`, { anchor: 'a', label: 'l', source: 'input' }],
  ])('%s %s — a copy not proven: 409 with the mirror’s reason', async (method, url, payload) => {
    const refusal = new transcripts.NodeCardMirrorUnprovenError('a turn of this card is running');
    points.mockRejectedValue(refusal);
    request.mockRejectedValue(refusal);
    const res = await web.injectWebServer({ method, url, headers: AUTH_HEADER, ...(payload ? { payload } : {}) });
    expect(res.statusCode).toBe(409);
    expect(JSON.parse(res.body)).toEqual({
      error: '노드 카드의 대화 미러가 아직 증명되지 않음 — a turn of this card is running',
      code: 'node_card_mirror_unproven',
    });
  });

  it('a proven copy: the rollback handler answers (the points it read from the mirror)', async () => {
    points.mockResolvedValue({ inputs: [], worklog: [], redo: 0 });
    const res = await web.injectWebServer({
      method: 'GET',
      url: `/api/dashboard/session/${KEY}/rollback-points`,
      headers: AUTH_HEADER,
    });
    expect(res.statusCode).toBe(200);
    expect(points).toHaveBeenCalledWith('C1:t1', undefined);
    request.mockResolvedValue({ ok: true });
    const posted = await web.injectWebServer({
      method: 'POST',
      url: `/api/dashboard/session/${KEY}/rollback`,
      headers: AUTH_HEADER,
      payload: { anchor: 'a', label: 'l', source: 'input' },
    });
    expect(posted.statusCode).toBe(200);
  });
});
