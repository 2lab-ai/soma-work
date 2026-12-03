import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * 응답 대기 아카이브 (Z 2026-12-01) — "질문이 있는데 시간이 지나서 아카이브 되는 것들은 응답 필요 밑에 … 응답 대기 아카이브를
 * 별도로 만들어서 거기에 리스트 추가해줘. 완료된 이슈랑 섞으면 찾기가 힘들어짐."
 *
 * The server marks the card (`awaitingArchive`); the page files it under 응답 필요 in a folded group instead of 완료.
 * Marked: a 응답 필요 card that fell asleep (SLEEPING while it waits — a question, a prompt, a goal that asks), and an
 * archive its sleep's expiry wrote while it still waited. Not marked: a live card that waits (it is in 응답 필요
 * itself), a sleeping card with nothing to answer, a session its owner closed.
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

const store = vi.hoisted(() => ({ archives: [] as Array<Record<string, unknown>> }));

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
  getArchiveStore: () => ({ listRecent: () => store.archives }),
}));

const AUTH_HEADER = { Authorization: 'Bearer test-token' };

const QUESTION = {
  type: 'user_choice',
  question: 'ABC-12 에픽의 남은 9건을 어떻게 마감할까요?',
  choices: [
    { id: 'keep', label: 'keep. 그대로 두기' },
    { id: 'close-all', label: 'close-all. 9건 모두 완료로 옮기고 에픽 닫기' },
  ],
};

function session(overrides: Record<string, any> = {}) {
  return {
    sessionId: 'sid1',
    ownerId: 'U1',
    channelId: 'C1',
    threadTs: 't1',
    activityState: 'idle',
    state: 'MAIN',
    lastActivity: new Date(Date.now() - 60_000),
    ...overrides,
  };
}

function archive(overrides: Record<string, any> = {}) {
  const archivedAt = Date.now() - 60_000;
  return {
    archivedAt,
    archiveReason: 'sleep_expired',
    sessionKey: 'C9:t9',
    sessionId: 'sid9',
    conversationId: 'conv9',
    ownerId: 'U1',
    channelId: 'C9',
    threadTs: 't9',
    title: 'Executive Summary for merged PR #3839',
    lastActivity: new Date(archivedAt - 60_000).toISOString(),
    finalState: 'SLEEPING',
    finalActivityState: 'idle',
    ...overrides,
  };
}

describe('Dashboard — 응답 대기 아카이브: a card time took off the board with its question open', () => {
  let startWebServer: any;
  let stopWebServer: any;
  let injectWebServer: any;
  let dashboard: any;

  beforeEach(async () => {
    vi.resetModules();
    store.archives = [];
    const webServer = await import('../web-server');
    startWebServer = webServer.startWebServer;
    stopWebServer = webServer.stopWebServer;
    injectWebServer = webServer.injectWebServer;
    dashboard = await import('../dashboard');
    await startWebServer({ listen: false });
  });

  afterEach(async () => {
    await stopWebServer();
  });

  async function board(sessions: Map<string, any>) {
    dashboard.setDashboardSessionAccessor(() => sessions);
    const res = await injectWebServer({ method: 'GET', url: '/api/dashboard/sessions', headers: AUTH_HEADER });
    expect(res.statusCode).toBe(200);
    return JSON.parse(res.body).board;
  }

  it('asleep while its question waits → closed, marked awaitingArchive (the question kept on the card)', async () => {
    const b = await board(
      new Map([
        ['C1:t1', session({ state: 'SLEEPING', activityState: 'waiting', actionPanel: { pendingQuestion: QUESTION } })],
      ]),
    );
    expect(b.waiting).toHaveLength(0);
    expect(b.closed).toHaveLength(1);
    expect(b.closed[0].awaitingArchive).toBe(true);
    expect(b.closed[0].pendingQuestion?.question).toBe(QUESTION.question);
  });

  it('asleep with a question kept on its panel though its state reads idle → marked too', async () => {
    const b = await board(
      new Map([['C1:t1', session({ state: 'SLEEPING', actionPanel: { pendingQuestion: QUESTION } })]]),
    );
    expect(b.closed.map((c: any) => c.awaitingArchive)).toEqual([true]);
  });

  it('asleep with nothing to answer → closed, not marked (it is finished work, 완료)', async () => {
    const b = await board(new Map([['C1:t1', session({ state: 'SLEEPING' })]]));
    expect(b.closed).toHaveLength(1);
    expect(b.closed[0].awaitingArchive).toBeUndefined();
  });

  it('awake and waiting → 응답 필요 itself, not marked', async () => {
    const b = await board(
      new Map([['C1:t1', session({ activityState: 'waiting', actionPanel: { pendingQuestion: QUESTION } })]]),
    );
    expect(b.waiting).toHaveLength(1);
    expect(b.waiting[0].awaitingArchive).toBeUndefined();
    expect(b.closed).toHaveLength(0);
  });

  it('archived by its sleep’s expiry while it waited → closed, marked awaitingArchive', async () => {
    store.archives = [archive({ finalActivityState: 'waiting' })];
    const b = await board(new Map());
    expect(b.closed).toHaveLength(1);
    expect(b.closed[0].terminated).toBe(true);
    expect(b.closed[0].awaitingArchive).toBe(true);
  });

  it('asleep while its plan waits to start (its state idle) → marked too (review: same rule as the archive)', async () => {
    const b = await board(new Map([['C1:t1', session({ state: 'SLEEPING', taskPlan: { state: 'awaiting' } })]]));
    expect(b.closed.map((c: any) => c.awaitingArchive)).toEqual([true]);
  });

  it('asleep while its goal asks the owner (the cap question; no panel question, state idle) → marked too', async () => {
    const goal = {
      goalId: 'g1',
      objective: 'ship the release',
      status: 'active',
      createdAt: 1,
      updatedAt: 1,
      createdBy: 'U1',
      continuationCount: 10,
      maxContinuations: 10,
      epoch: 1,
      capDmPendingAt: 4242,
      capDecisionId: 'r1',
    };
    const b = await board(new Map([['C1:t1', session({ state: 'SLEEPING', goal })]]));
    expect(b.closed.map((c: any) => c.awaitingArchive)).toEqual([true]);
  });

  it('archived by its sleep’s expiry with awaitingOwner (its last state idle — a plan, a goal, a restart) → marked', async () => {
    store.archives = [archive({ awaitingOwner: true })];
    const b = await board(new Map());
    expect(b.closed.map((c: any) => c.awaitingArchive)).toEqual([true]);
  });

  it('archived by its sleep’s expiry with nothing to answer → not marked', async () => {
    store.archives = [archive()];
    const b = await board(new Map());
    expect(b.closed.map((c: any) => c.awaitingArchive)).toEqual([undefined]);
  });

  it('closed by its owner while it waited → not marked (the owner chose to end it)', async () => {
    store.archives = [archive({ archiveReason: 'terminated', finalActivityState: 'waiting' })];
    const b = await board(new Map());
    expect(b.closed.map((c: any) => c.awaitingArchive)).toEqual([undefined]);
  });
});
