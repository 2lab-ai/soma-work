/**
 * POST /api/dashboard/session/:key/command with a `requestId`: the page sends an instruction again when it did not hear
 * the answer, and the task gets it once.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { acceptedOrSettled } from '../../accepted-or-settled';

const mockConfig = {
  conversation: { summaryModel: 'm', viewerHost: '127.0.0.1', viewerPort: 0, viewerUrl: '', viewerToken: 'test-token' },
  oauth: {
    google: { clientId: '', clientSecret: '' },
    microsoft: { clientId: '', clientSecret: '' },
    jwtSecret: '',
    jwtExpiresIn: 604800,
  },
};

vi.mock('../../config', () => ({ config: mockConfig }));
vi.mock('../recorder', () => ({
  listConversations: vi.fn().mockResolvedValue([]),
  getConversation: vi.fn().mockResolvedValue(null),
  getTurnRawContent: vi.fn().mockResolvedValue(null),
}));
vi.mock('../viewer', () => ({
  renderConversationListPage: vi.fn().mockReturnValue('<html></html>'),
  renderConversationViewPage: vi.fn().mockReturnValue('<html></html>'),
}));
vi.mock('../../session-archive', () => ({ getArchiveStore: () => ({ listRecent: () => [] }) }));

const ID = 'b3f1c8c2-3f0e-4d6e-9f0a-1c2d3e4f5a6b';

describe('POST /api/dashboard/session/:key/command — requestId', () => {
  let web: typeof import('../web-server');
  const handler = vi.fn();

  beforeAll(async () => {
    await import('../web-server');
    await import('../dashboard');
  }, 300_000);

  beforeEach(async () => {
    vi.resetModules();
    handler.mockReset().mockResolvedValue(undefined);
    web = await import('../web-server');
    const dashboard = await import('../dashboard');
    const session = (threadTs: string) => ({
      ownerId: 'U0OWNER1',
      channelId: 'C0WORK',
      threadTs,
      activityState: 'working',
      state: 'MAIN',
      lastActivity: new Date(),
    });
    const sessions = new Map<string, any>([
      ['C0WORK:1.0', session('1.0')],
      ['C0WORK:2.0', session('2.0')],
    ]);
    dashboard.setDashboardSessionAccessor(() => sessions);
    dashboard.setDashboardCommandHandler(handler);
    await web.startWebServer({ listen: false });
  }, 60_000);

  afterEach(async () => {
    await web.stopWebServer();
  });

  const post = (payload: Record<string, unknown>, key = 'C0WORK:1.0') =>
    web.injectWebServer({
      method: 'POST',
      url: `/api/dashboard/session/${encodeURIComponent(key)}/command`,
      headers: { Authorization: 'Bearer test-token' },
      payload,
    } as never) as Promise<{ statusCode: number; json(): any }>;

  it.each([
    ['short'],
    ['has a space'],
    ['x'.repeat(65)],
    [12345678],
    [null],
    [{ id: ID }],
    [[ID]],
    [''],
  ])('refuses %j, and nothing runs', async (requestId) => {
    const answer = await post({ message: 'go', requestId });
    expect(answer.statusCode).toBe(400);
    expect(answer.json().error).toContain('requestId');
    expect(handler).not.toHaveBeenCalled();
  });

  it('the same id again gets the first answer, and the instruction runs once', async () => {
    const first = await post({ message: '/help', requestId: ID });
    const again = await post({ message: '/help', requestId: ID });
    expect(first.statusCode).toBe(200);
    expect(again.json()).toEqual(first.json());
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('also while the first is still running', async () => {
    let end!: () => void;
    handler.mockImplementation(() => new Promise<void>((resolve) => (end = resolve)));
    const answers = [post({ message: 'go', requestId: ID }), post({ message: 'go', requestId: ID })];
    await vi.waitFor(() => expect(handler).toHaveBeenCalled());
    // Long enough for the second to have reached the handler, had it been let through.
    await new Promise((resolve) => setTimeout(resolve, 50));
    end();
    expect((await Promise.all(answers)).map((answer) => answer.statusCode)).toEqual([200, 200]);
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('answers once the instruction is taken, and a turn that breaks later does not free the id', async () => {
    let fail!: (error: Error) => void;
    const late = vi.fn();
    const turn = new Promise<void>((_resolve, reject) => (fail = reject));
    // As index.ts wires it: the message is taken, its turn is held.
    handler.mockImplementation(() =>
      acceptedOrSettled((onAccepted) => {
        onAccepted();
        return turn;
      }, late),
    );
    const first = await post({ message: 'go', requestId: ID });
    expect(first.statusCode).toBe(200);
    fail(new Error('the turn broke'));
    await vi.waitFor(() => expect(late).toHaveBeenCalled());
    expect((await post({ message: 'go', requestId: ID })).json()).toEqual(first.json());
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('one that failed may be tried again with its id', async () => {
    handler.mockRejectedValueOnce(new Error('Slack is down'));
    expect((await post({ message: 'go', requestId: ID })).statusCode).toBe(500);
    expect((await post({ message: 'go', requestId: ID })).statusCode).toBe(200);
    expect(handler).toHaveBeenCalledTimes(2);
  });

  it('the same id for another task is another instruction', async () => {
    await post({ message: 'go', requestId: ID });
    await post({ message: 'go', requestId: ID }, 'C0WORK:2.0');
    expect(handler.mock.calls.map(([key]) => key)).toEqual(['C0WORK:1.0', 'C0WORK:2.0']);
  });

  it('without an id every request runs, as before', async () => {
    await post({ message: 'go' });
    await post({ message: 'go' });
    expect(handler.mock.calls).toEqual([
      ['C0WORK:1.0', 'go', [], undefined],
      ['C0WORK:1.0', 'go', [], undefined],
    ]);
  });
});
