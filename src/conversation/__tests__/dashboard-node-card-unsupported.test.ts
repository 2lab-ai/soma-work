/**
 * V4c.3 (#1533, RN-4c, R21): the dashboard's process view and pause, and its context rollback, answer a node card with
 * "노드 카드에서는 아직 지원 안 함" (409 `node_card_unsupported`) — not with this host's processes or transcript.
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

describe('Dashboard — a node card’s unsupported features (R21)', () => {
  let web: any;
  let dashboard: any;
  const fresh = vi.fn();
  const control = vi.fn();
  const points = vi.fn();
  const request = vi.fn();

  beforeEach(async () => {
    vi.resetModules();
    web = await import('../web-server');
    dashboard = await import('../dashboard');
    await web.startWebServer({ listen: false });
    dashboard.setDashboardSessionAccessor(() => new Map([['C1:t1', nodeCard()]]));
    dashboard.setDashboardProcessSource({ fresh, control, inspect: vi.fn(), onSample: vi.fn(() => () => {}) });
    dashboard.setDashboardRollbackHandler({ points, request });
  });
  afterEach(async () => {
    dashboard.setDashboardRollbackHandler(null);
    dashboard.setDashboardProcessSource?.(null);
    await web.stopWebServer();
  });

  it.each([
    ['GET', `/api/dashboard/session/${KEY}/processes`, undefined],
    ['POST', `/api/dashboard/session/${KEY}/processes/123/pause`, { startToken: 's' }],
    ['GET', `/api/dashboard/session/${KEY}/rollback-points`, undefined],
    ['POST', `/api/dashboard/session/${KEY}/rollback`, { anchor: 'a', label: 'l', source: 'input' }],
  ])('%s %s says a node card does not support it yet', async (method, url, payload) => {
    const res = await web.injectWebServer({ method, url, headers: AUTH_HEADER, ...(payload ? { payload } : {}) });
    expect(res.statusCode).toBe(409);
    const body = JSON.parse(res.body);
    expect(body.code).toBe('node_card_unsupported');
    expect(body.error).toContain('노드 카드에서는 아직 지원 안 함');
    expect(fresh).not.toHaveBeenCalled();
    expect(control).not.toHaveBeenCalled();
    expect(points).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
  });
});
