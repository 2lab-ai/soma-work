/**
 * .prd/49 D22 — the live turn over the board's real socket: the page asks for a chat's turn and follows it. Its calls
 * quote commands and what they printed, so they are for the work log's readers alone (A20).
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as jwt from 'jsonwebtoken';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerPublicChannel } from '../__fixtures__/public-channel';

const VIEWER_TOKEN = 'test-token';
const mockConfig = {
  conversation: {
    summaryModel: 'claude-haiku-4-20250414',
    viewerHost: '127.0.0.1',
    viewerPort: 0,
    viewerUrl: '',
    viewerToken: VIEWER_TOKEN,
  },
  oauth: {
    google: { clientId: '', clientSecret: '' },
    microsoft: { clientId: '', clientSecret: '' },
    jwtSecret: '',
    jwtExpiresIn: 604800,
  },
};
const paths = vi.hoisted(() => ({ dataDir: '' }));
vi.mock('../../config', () => ({ config: mockConfig }));
vi.mock('../../env-paths', () => ({
  IS_DEV: true,
  get DATA_DIR() {
    return paths.dataDir;
  },
}));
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
  getArchiveStore: () => ({ listRecent: vi.fn().mockReturnValue([]) }),
}));

const cookieOf = (sub: string) =>
  `soma_dash_token=${encodeURIComponent(jwt.sign({ sub, email: `${sub}@x`, name: sub, provider: 'slack' }, VIEWER_TOKEN, { expiresIn: 3600 }))}`;

describe('the live turn over the socket', () => {
  let web: typeof import('../web-server');
  let sessions: Map<string, any>;
  let turn: import('../../live-turn/live-turn').LiveTurnHandle | undefined;
  const sockets: Array<{ terminate(): void }> = [];

  beforeEach(async () => {
    vi.resetModules();
    paths.dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'soma-live-turn-'));
    web = await import('../web-server');
    const dashboard = await import('../dashboard');
    const card = (channelId: string) => ({
      conversationId: channelId,
      ownerId: 'U_OWNER',
      currentInitiatorId: 'U_GUEST',
      channelId,
      threadTs: '1',
      activityState: 'working',
    });
    sessions = new Map<string, any>([
      ['C_PUB:1', card('C_PUB')],
      ['D_DM:1', card('D_DM')],
    ]);
    dashboard.setDashboardSessionAccessor(() => sessions);
    await web.startWebServer({ listen: false });
    await registerPublicChannel('C_PUB');
  });
  afterEach(async () => {
    turn?.end();
    turn = undefined;
    for (const ws of sockets.splice(0)) ws.terminate();
    await web.stopWebServer();
    fs.rmSync(paths.dataDir, { recursive: true, force: true });
  });

  const begin = async (key: string) => {
    const { beginLiveTurn } = await import('../../live-turn/live-turn');
    const live = beginLiveTurn(key, sessions.get(key), { model: 'claude-opus-5-6', effort: 'xhigh' });
    turn = live;
    live.frame({
      type: 'assistant',
      message: { content: [{ type: 'tool_use', id: 'a', name: 'Bash', input: { command: 'cat plan.md' } }] },
    });
    const failed = { type: 'tool_result', tool_use_id: 'a', is_error: true, content: 'Exit code 1' };
    live.frame({ type: 'user', message: { content: [failed] } });
    return live;
  };
  /** Opens the page's socket as `who`, asks for the chat of `key`; the turns it is sent, as they come. */
  const follow = async (who: string, key: string) => {
    const got: any[] = [];
    const ws: any = await web.injectWebServerWS('/ws/dashboard', { headers: { cookie: cookieOf(who) } }, (socket) => {
      (socket as any).on('message', (data: unknown) => {
        const message = JSON.parse(String(data));
        if (message.type === 'live_turn') got.push(message.turn);
      });
    });
    sockets.push(ws);
    ws.send(JSON.stringify({ type: 'live', key, cols: 90 }));
    return got;
  };

  it('A20 — the owner and an admin get the calls; a guest who instructs it and any other viewer the turn alone', async () => {
    const live = await begin('C_PUB:1');
    const [owner, admin, guest, viewer] = await Promise.all(
      ['U_OWNER', 'U_ADMIN', 'U_GUEST', 'U_OTHER'].map((who) => follow(who, 'C_PUB:1')),
    );
    await vi.waitFor(() => expect([owner, admin, guest, viewer].map((got) => got.length)).toEqual([1, 1, 1, 1]));
    for (const got of [owner, admin]) expect(got[0].activity.header).toBe('● Exited 1 cat plan.md');
    for (const got of [guest, viewer]) {
      expect(got[0]).toMatchObject({ model: 'claude-opus-5-6', effort: 'xhigh', phase: 'Working' });
      expect(got[0].activity).toBeUndefined();
      expect(JSON.stringify(got)).not.toMatch(/plan|cat/);
    }
    live.end();
    await vi.waitFor(() =>
      expect([owner, admin, guest, viewer].map((got) => got[1])).toEqual([null, null, null, null]),
    );
  });

  it('a session that took the place of the one the turn runs in shows none of it', async () => {
    await begin('C_PUB:1');
    sessions.set('C_PUB:1', { ...sessions.get('C_PUB:1'), ownerId: 'U_OTHER' });
    const got = await follow('U_OTHER', 'C_PUB:1');
    await vi.waitFor(() => expect(got).toEqual([null]));
  });

  it('a page of another site cannot open the socket on the reader’s cookie', async () => {
    const open = async (more: Record<string, string>) => {
      const headers = { cookie: cookieOf('U_OWNER'), host: 'soma.example', ...more };
      let told: { code?: number; first?: string } | undefined;
      const ws: any = await web.injectWebServerWS('/ws/dashboard', { headers }, (socket: any) => {
        socket.on('close', (code: number) => (told ??= { code }));
        socket.on('message', (data: unknown) => (told ??= { first: JSON.parse(String(data)).type }));
      });
      sockets.push(ws);
      await vi.waitFor(() => {
        // The in-process connection stays up after the close frame: end it, and the socket tells the code it was given.
        if (!told && ws.readyState === ws.CLOSING) ws.terminate();
        expect(told).toBeDefined();
      });
      return told;
    };
    expect(await open({ origin: 'https://evil.example' })).toEqual({ code: 1008 });
    expect(await open({ origin: 'https://soma.example' })).toEqual({ first: 'hello' });
    expect(await open({})).toEqual({ first: 'hello' });
    // Behind a proxy that writes its own Host: the address the links use.
    mockConfig.conversation.viewerUrl = 'https://board.example/dashboard';
    expect(await open({ origin: 'https://board.example' })).toEqual({ first: 'hello' });
    mockConfig.conversation.viewerUrl = '';
  });

  it('a private task’s turn is its owner’s and the admins’', async () => {
    const live = await begin('D_DM:1');
    const [owner, admin, guest, viewer] = await Promise.all(
      ['U_OWNER', 'U_ADMIN', 'U_GUEST', 'U_OTHER'].map((who) => follow(who, 'D_DM:1')),
    );
    await vi.waitFor(() => expect([owner.length, admin.length]).toEqual([1, 1]));
    live.end();
    await vi.waitFor(() => expect([owner.length, admin.length]).toEqual([2, 2]));
    expect([guest, viewer]).toEqual([[], []]);
  });

  it('a turn that streams is told of twice a second at most, its last word included', async () => {
    const live = await begin('C_PUB:1');
    const got = await follow('U_OWNER', 'C_PUB:1');
    await vi.waitFor(() => expect(got).toHaveLength(1));
    for (let i = 0; i < 200; i++) {
      live.frame({ type: 'assistant', message: { id: `m${i}`, content: [{ type: 'text', text: 'four' }] } });
    }
    await vi.waitFor(() => expect(got[got.length - 1].out).toBeGreaterThanOrEqual(200), { timeout: 3_000 });
    expect(got.length).toBeLessThanOrEqual(3);
    // And no more often while it goes on: 1.2 s of a frame every 20 ms.
    const [before, began] = [got.length, Date.now()];
    for (let i = 0; i < 60; i++) {
      live.frame({ type: 'assistant', message: { id: `n${i}`, content: [{ type: 'text', text: 'four' }] } });
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(got.length - before).toBeGreaterThanOrEqual(2);
    expect(got.length - before).toBeLessThanOrEqual(1 + Math.ceil((Date.now() - began) / 500));
  });
});
