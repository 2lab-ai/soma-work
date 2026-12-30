/**
 * A page that has stopped reading: a tab the system has put to sleep, a machine that has gone (page-socket.ts).
 */

import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as jwt from 'jsonwebtoken';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerPublicChannel } from '../__fixtures__/public-channel';
import { PAGE_LATE_S } from '../page-socket';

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

/** What went the way that cuts off a page which does not read. */
const pageSocket = vi.hoisted(() => ({ sent: [] as string[] }));
vi.mock('../page-socket', async (importOriginal) => {
  const real = await importOriginal<typeof import('../page-socket')>();
  return {
    ...real,
    sendToPage: (...args: Parameters<typeof real.sendToPage>) => {
      pageSocket.sent.push(JSON.parse(args[1]).type);
      real.sendToPage(...args);
    },
  };
});

const cookie = `soma_dash_token=${encodeURIComponent(jwt.sign({ sub: 'U_OWNER', email: 'o@x', name: 'o', provider: 'slack' }, VIEWER_TOKEN, { expiresIn: 3600 }))}`;
/** 4 MB of text. The sockets here do not compress. */
const NEWS = randomBytes(2_000_000).toString('hex');

describe('a page that does not read', () => {
  let web: typeof import('../web-server');
  let dashboard: typeof import('../dashboard');
  let card: any;
  const sockets: Array<{ terminate(): void }> = [];

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    vi.resetModules();
    paths.dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'soma-unread-page-'));
    web = await import('../web-server');
    dashboard = await import('../dashboard');
    const at = { channelId: 'C_PUB', threadTs: '1', activityState: 'working', summaryTitle: 'before' };
    card = { sessionId: 's1', conversationId: 'c1', ownerId: 'U_OWNER', ...at };
    const sessions = new Map<string, any>([['C_PUB:1', card]]);
    dashboard.setDashboardSessionAccessor(() => sessions);
    // No listener: nothing here is in the list of this machine's instances, or reads its permission requests.
    await web.startWebServer({ listen: false });
    await registerPublicChannel('C_PUB');
    // The first import of the server is slow on a busy machine.
  }, 180_000);
  afterEach(async () => {
    for (const socket of sockets.splice(0)) socket.terminate();
    await web?.stopWebServer();
    vi.useRealTimers();
    fs.rmSync(paths.dataDir, { recursive: true, force: true });
  });

  /** Opens a page and waits for its first board. */
  const open = async () => {
    const page = { boards: [] as any[], news: 0, closed: false, stopReading: () => {} };
    const ws: any = await web.injectWebServerWS('/ws/dashboard', { headers: { cookie } }, (socket: any) => {
      socket.on('message', (data: Buffer) => {
        const type = data.subarray(0, 60).toString();
        if (type.startsWith('{"type":"session_update"')) page.boards.push(JSON.parse(String(data)).board);
        if (type.startsWith('{"type":"conversation_update"')) page.news += 1;
      });
      socket.on('close', () => {
        page.closed = true;
      });
    });
    page.stopReading = () => ws.pause();
    sockets.push(ws);
    await vi.waitFor(() => expect(page.boards).toHaveLength(1), 10_000);
    return page;
  };

  it('is cut off; the page beside it gets everything, and its next socket brings the board of then', async () => {
    const asleep = await open();
    // Its first board as well.
    expect(pageSocket.sent).toEqual(['hello', 'session_update']);
    const awake = await open();
    asleep.stopReading();
    const turn = { id: 't', role: 'assistant', live: true, rawContent: NEWS };
    // 48 MB, each sent when the page that reads has the one before.
    for (let sent = 1; sent <= 12; sent += 1) {
      dashboard.broadcastConversationUpdate('c1', turn);
      await vi.waitFor(() => expect(awake.news).toBe(sent), 10_000);
    }
    vi.advanceTimersByTime(PAGE_LATE_S * 1_000);
    await vi.waitFor(() => expect(asleep.closed).toBe(true), 10_000);
    expect(awake.closed).toBe(false);

    card.summaryTitle = 'meanwhile';
    const back = await open();
    expect(JSON.stringify(back.boards)).toContain('meanwhile');
  }, 90_000);
});
