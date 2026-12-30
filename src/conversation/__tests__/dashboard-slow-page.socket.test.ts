/**
 * A page that reads slowly, or not at all (seen 2026-12-30: a viewer on a bad link held 300 MB of boards in the bot).
 * How much a network takes for such a page is nobody's to say, so the first test itself holds back that a board has left.
 */

import { randomBytes } from 'node:crypto';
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

/** The sockets whose messages go out but are not told to have left, and what is held back. */
const network = vi.hoisted(() => ({
  seen: [] as object[],
  stuck: undefined as object | undefined,
  holdNext: false,
  held: [] as Array<() => void>,
}));
vi.mock('../page-socket', async (importOriginal) => {
  const real = await importOriginal<typeof import('../page-socket')>();
  return {
    ...real,
    sendToPage: (...[socket, data, sent, cutOff]: Parameters<typeof real.sendToPage>) => {
      if (!network.seen.includes(socket)) network.seen.push(socket);
      const left = () => (network.stuck === socket || network.holdNext ? network.held.push(sent!) : sent!());
      real.sendToPage(socket, data, sent && left, cutOff);
    },
  };
});

const cookie = `soma_dash_token=${encodeURIComponent(jwt.sign({ sub: 'U_OWNER', email: 'o@x', name: 'o', provider: 'slack' }, VIEWER_TOKEN, { expiresIn: 3600 }))}`;
/** Text that does not compress away. */
const noise = (bytes: number) => randomBytes(bytes / 2).toString('hex');

describe('a page that does not read', () => {
  let web: typeof import('../web-server');
  let dashboard: typeof import('../dashboard');
  let card: any;
  const sockets: Array<{ terminate(): void }> = [];

  beforeEach(async () => {
    vi.resetModules();
    Object.assign(network, { seen: [], stuck: undefined, holdNext: false, held: [] });
    paths.dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'soma-slow-page-'));
    web = await import('../web-server');
    dashboard = await import('../dashboard');
    const at = { channelId: 'C_PUB', threadTs: '1', activityState: 'working' };
    card = { sessionId: 's1', conversationId: 'c1', ownerId: 'U_OWNER', ...at };
    const sessions = new Map<string, any>([['C_PUB:1', card]]);
    dashboard.setDashboardSessionAccessor(() => sessions);
    // No listener: nothing here is in the list of this machine's instances, or reads its permission requests.
    await web.startWebServer({ listen: false });
    await registerPublicChannel('C_PUB');
  });
  afterEach(async () => {
    for (const socket of sockets.splice(0)) socket.terminate();
    await web.stopWebServer();
    fs.rmSync(paths.dataDir, { recursive: true, force: true });
  });

  /** Opens a page: the boards it got, by the round they are of, and what it was greeted with. `stall` stops reading. */
  const open = async (page = '') => {
    const hello: any[] = [];
    const boards: Array<string | undefined> = [];
    /** When each copy of the card that came was built. */
    const builtAt: number[] = [];
    let closed = false;
    const ws: any = await web.injectWebServerWS(
      `/ws/dashboard?page=${page}`,
      { headers: { cookie } },
      (socket: any) => {
        socket.on('message', (data: unknown) => {
          const text = String(data);
          if (text.startsWith('{"type":"hello"')) hello.push(JSON.parse(text));
          if (text.startsWith('{"type":"session_update"')) boards.push(text.match(/round-\d+/)?.[0]);
          if (/^{"type":"session(_update|Updated|Patch)"/.test(text)) builtAt.push(JSON.parse(text).at);
        });
        socket.on('close', () => {
          closed = true;
        });
      },
    );
    sockets.push(ws);
    await vi.waitFor(() => expect(boards).toHaveLength(1), 10_000);
    return { hello, boards, builtAt, closed: () => closed, stall: () => ws.pause() };
  };
  const change = (round: number) => {
    card.summaryTitle = `round-${round} ${noise(20_000)}`;
    dashboard.broadcastSessionUpdate();
  };

  it('gets the board that is on its way and then the newest; a page beside it gets every board', async () => {
    change(0);
    const slow = await open();
    const quick = await open();
    network.stuck = network.seen[0];
    for (let round = 1; round <= 4; round += 1) {
      change(round);
      await vi.waitFor(() => expect(quick.boards[quick.boards.length - 1]).toBe(`round-${round}`), 10_000);
    }
    expect(slow.boards).toEqual(['round-0', 'round-1']);
    network.stuck = undefined;
    for (const sent of network.held.splice(0)) sent();
    await vi.waitFor(() => expect(slow.boards).toHaveLength(3), 10_000);
    // Long enough for one more to come, if one were due.
    await new Promise((resolve) => setTimeout(resolve, dashboard.BOARD_PUSH_DELAY_MS * 2));
    expect(slow.boards).toEqual(['round-0', 'round-1', 'round-4']);
    expect(quick.boards).toEqual(['round-0', 'round-1', 'round-2', 'round-3', 'round-4']);
    expect(slow.closed()).toBe(false);
  }, 60_000);

  it('every copy of a card says when it was built, on the socket and in a poll, so that the page can tell the newer', async () => {
    change(0);
    const page = await open();
    const poll = async () => {
      const url = '/api/dashboard/sessions';
      page.builtAt.push((await web.injectWebServer({ method: 'GET', url, headers: { cookie } })).json().at);
    };
    const comes = async (what: () => void) => {
      const before = page.builtAt.length;
      what();
      await vi.waitFor(() => expect(page.builtAt).toHaveLength(before + 1), 10_000);
      await poll();
    };
    await poll();
    await comes(() => change(1));
    for (const title of ['whole', 'a patch']) {
      card.summaryTitle = title;
      await comes(() => dashboard.broadcastSingleSessionUpdate('C_PUB:1'));
    }
    expect(page.builtAt).toHaveLength(8);
    expect(page.builtAt).toEqual([...new Set(page.builtAt)].sort((a, b) => a - b));
  }, 60_000);

  it('its first board counts too', async () => {
    change(0);
    network.holdNext = true;
    const slow = await open();
    change(1);
    await new Promise((resolve) => setTimeout(resolve, dashboard.BOARD_PUSH_DELAY_MS * 2));
    expect(slow.boards).toEqual(['round-0']);
    network.holdNext = false;
    for (const sent of network.held.splice(0)) sent();
    await vi.waitFor(() => expect(slow.boards).toEqual(['round-0', 'round-1']), 10_000);
  }, 60_000);

  it('is cut off while it does not read, and is told so and has the state of then when it opens its socket again', async () => {
    change(0);
    const stuck = await open('tab-1');
    expect(stuck.hello).toMatchObject([{ type: 'hello', build: expect.any(String) }]);
    expect(stuck.hello[0]).not.toHaveProperty('cutOff');
    stuck.stall();
    const turn = { id: 't', role: 'assistant', live: true, rawContent: noise(4_000_000) };
    // Half of each is left once it is compressed: 24 MB.
    for (let i = 0; i < 12; i += 1) dashboard.broadcastConversationUpdate('c1', turn);
    await vi.waitFor(() => expect(stuck.closed()).toBe(true), 15_000);
    change(1);
    expect((await open('tab-2')).hello[0]).not.toHaveProperty('cutOff');
    const back = await open('tab-1');
    expect(back.hello).toMatchObject([{ cutOff: true }]);
    expect(back.boards).toEqual(['round-1']);
    // Again: the one before may not have arrived. A page that has reloaded comes as another one.
    expect((await open('tab-1')).hello).toMatchObject([{ cutOff: true }]);
  }, 60_000);
});
