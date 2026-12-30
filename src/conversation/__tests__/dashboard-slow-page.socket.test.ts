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
  held: [] as Array<() => void>,
}));
vi.mock('../page-socket', async (importOriginal) => {
  const real = await importOriginal<typeof import('../page-socket')>();
  return {
    ...real,
    sendToPage: (socket: import('../page-socket').PageSocket, data: string, sent?: () => void) => {
      if (!network.seen.includes(socket)) network.seen.push(socket);
      real.sendToPage(socket, data, sent && (() => (network.stuck === socket ? network.held.push(sent) : sent())));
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
    Object.assign(network, { seen: [], stuck: undefined, held: [] });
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

  /** Opens a page: the boards it got, by the round they are of. `stall` stops reading. */
  const open = async () => {
    const boards: Array<string | undefined> = [];
    let closed = false;
    const ws: any = await web.injectWebServerWS('/ws/dashboard', { headers: { cookie } }, (socket: any) => {
      socket.on('message', (data: unknown) => {
        const text = String(data);
        if (text.startsWith('{"type":"session_update"')) boards.push(text.match(/round-\d+/)?.[0]);
      });
      socket.on('close', () => {
        closed = true;
      });
    });
    sockets.push(ws);
    await vi.waitFor(() => expect(boards).toHaveLength(1), 10_000);
    return { boards, closed: () => closed, stall: () => ws.pause() };
  };
  const change = (round: number) => {
    card.summaryTitle = `round-${round} ${noise(20_000)}`;
    dashboard.broadcastSessionUpdate();
  };

  it('gets the board that is on its way and then the newest; a page beside it gets every board', async () => {
    change(0);
    const slow = await open();
    const quick = await open();
    const rounds = (page: { boards: unknown[] }) => page.boards.filter((round, i) => round !== page.boards[i - 1]);
    network.stuck = network.seen[0];
    for (let round = 1; round <= 4; round += 1) {
      change(round);
      await vi.waitFor(() => expect(quick.boards[quick.boards.length - 1]).toBe(`round-${round}`), 10_000);
    }
    expect(rounds(quick)).toEqual(['round-0', 'round-1', 'round-2', 'round-3', 'round-4']);
    expect(rounds(slow)).toEqual(['round-0', 'round-1']);
    network.stuck = undefined;
    for (const sent of network.held.splice(0)) sent();
    await vi.waitFor(() => expect(rounds(slow)).toEqual(['round-0', 'round-1', 'round-4']), 10_000);
    expect(slow.closed()).toBe(false);
  }, 60_000);

  it('is cut off while it does not read, and has the state of then when it opens its socket again', async () => {
    change(0);
    const stuck = await open();
    stuck.stall();
    const turn = { id: 't', role: 'assistant', live: true, rawContent: noise(4_000_000) };
    // Half of each is left once it is compressed: 24 MB.
    for (let i = 0; i < 12; i += 1) dashboard.broadcastConversationUpdate('c1', turn);
    await vi.waitFor(() => expect(stuck.closed()).toBe(true), 15_000);
    change(1);
    expect((await open()).boards).toEqual(['round-1']);
  }, 60_000);
});
