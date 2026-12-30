/**
 * A page that reads slowly, or not at all (seen 2026-12-30: a viewer on a bad link held 300 MB of boards in the bot).
 * Over a real connection: what an in-process socket takes in, a network does not.
 */

import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import * as jwt from 'jsonwebtoken';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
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

const MB = 1024 * 1024;
const cookie = `soma_dash_token=${encodeURIComponent(jwt.sign({ sub: 'U_OWNER', email: 'o@x', name: 'o', provider: 'slack' }, VIEWER_TOKEN, { expiresIn: 3600 }))}`;
/** Text that does not compress away: a board of it fills the network's own buffers. */
const noise = (bytes: number) => randomBytes(bytes / 2).toString('hex');
const freePort = () =>
  new Promise<number>((resolve) => {
    const probe = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as net.AddressInfo;
      probe.close(() => resolve(port));
    });
  });

describe('a page that does not read', () => {
  let web: typeof import('../web-server');
  let dashboard: typeof import('../dashboard');
  let card: any;
  const pages: WebSocket[] = [];

  beforeEach(async () => {
    vi.resetModules();
    paths.dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'soma-slow-page-'));
    mockConfig.conversation.viewerPort = await freePort();
    web = await import('../web-server');
    dashboard = await import('../dashboard');
    card = {
      sessionId: 's1',
      conversationId: 'c1',
      ownerId: 'U_OWNER',
      channelId: 'C_PUB',
      threadTs: '1',
      activityState: 'working',
    };
    const sessions = new Map<string, any>([['C_PUB:1', card]]);
    dashboard.setDashboardSessionAccessor(() => sessions);
    await web.startWebServer({ listen: true });
    await registerPublicChannel('C_PUB');
  });
  afterEach(async () => {
    for (const page of pages.splice(0)) page.terminate();
    await web.stopWebServer();
    fs.rmSync(paths.dataDir, { recursive: true, force: true });
  });

  /** Opens a page; what it was sent, as it comes. `stall` stops reading, `read` goes on. */
  const open = async () => {
    const { viewerPort } = mockConfig.conversation;
    const ws = new WebSocket(`ws://127.0.0.1:${viewerPort}/ws/dashboard`, { headers: { cookie } });
    pages.push(ws);
    const got: any[] = [];
    let closed = false;
    ws.on('message', (data) => got.push(JSON.parse(String(data))));
    ws.on('close', () => {
      closed = true;
    });
    ws.on('error', () => undefined);
    const boards = () => got.filter((message) => message.type === 'session_update');
    await vi.waitFor(() => expect(boards()).toHaveLength(1), 10_000);
    const socket = (ws as any)._socket as net.Socket;
    return { got, boards, closed: () => closed, stall: () => socket.pause(), read: () => socket.resume() };
  };
  /** The round the page's last board is of. */
  const newest = (page: { boards(): any[] }) =>
    JSON.stringify(page.boards()[page.boards().length - 1]).match(/round-\d+/)?.[0];

  it('gets one board at a time, and the newest once it reads again; a page beside it gets every board', async () => {
    const slow = await open();
    const quick = await open();
    slow.stall();
    for (let round = 1; round <= 6; round += 1) {
      card.summaryTitle = `round-${round} ${noise(3 * MB)}`;
      dashboard.broadcastSessionUpdate();
      await vi.waitFor(() => expect(newest(quick)).toBe(`round-${round}`), 10_000);
    }
    expect(quick.boards()).toHaveLength(7);
    slow.read();
    await vi.waitFor(() => expect(newest(slow)).toBe('round-6'), 10_000);
    // Its first, one that was on its way when it stopped (or two: the network takes some), and the newest.
    expect(slow.boards().length).toBeLessThanOrEqual(4);
    expect(slow.closed()).toBe(false);
  }, 60_000);

  it('is cut off once too much waits for it, and has the state of then when it opens its socket again', async () => {
    const stuck = await open();
    stuck.stall();
    const turn = { id: 't', role: 'assistant', live: true, rawContent: noise(2 * MB) };
    // Half of each is left once it is compressed; what may wait is 16 MB, and the network takes a few.
    for (let i = 0; i < 28; i += 1) {
      dashboard.broadcastConversationUpdate('c1', turn);
      await new Promise((resolve) => setTimeout(resolve, 60));
    }
    stuck.read();
    await vi.waitFor(() => expect(stuck.closed()).toBe(true), 10_000);
    // At once, and not after all that waited: it has the few the network had taken.
    expect(stuck.got.length).toBeLessThan(12);
    card.summaryTitle = 'round-1';
    expect(newest(await open())).toBe('round-1');
  }, 60_000);
});
