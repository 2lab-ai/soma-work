/**
 * `agent place <node>` (#1534, RN-5 — V5.4 · V5.5 · D4's cost): the one way a card is placed on a real node before
 * RN-3's user switch. Only while `remoteNodes.dispatch` is on (off, not a command), only by an admin, only the admin's
 * own card onto the admin's own node (never someone else's card onto a personal node), only a card not already on one.
 * The placement names its maker (`placedBy`), the card's folder under the node's work root (D6), and the card starts a
 * new conversation there (the main side's transcript does not travel).
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetAdminUsersCache } from '../../../admin-utils';
import { createRemoteNodeServices, type RemoteNodeServices } from '../../../remote-node/services';
import { setRemoteNodesConfig } from '../../../remote-nodes-config';
import type { ConversationSession } from '../../../types';
import { AgentPlaceHandler } from '../agent-place-handler';
import type { CommandContext } from '../types';

const ADMIN = 'U0ADMIN1534';
const OTHER_ADMIN = 'U0ADMIN2534';
const USER = 'U0USER01534';

let dataDir: string;
let services: RemoteNodeServices;
let sessions: Map<string, ConversationSession>;
let saves: number;

function node(owner: string, name = 'owner-mac') {
  return services.registry.add({
    owner,
    name,
    os: 'darwin',
    arch: 'arm64',
    cores: 8,
    memBytes: 1,
    workRoot: `/Users/${owner}/soma-work`,
    publicKey: 'MCowBQYDK2VwAyEA'.padEnd(60, 'A'),
  });
}

function session(owner: string, extra: Partial<ConversationSession> = {}): ConversationSession {
  const s = {
    ownerId: owner,
    userId: owner,
    channelId: 'C1',
    threadTs: '1.1',
    isActive: true,
    lastActivity: new Date(),
    sessionId: 'main-cli-session-1',
    ...extra,
  } as ConversationSession;
  sessions.set('C1:1.1', s);
  return s;
}

function handler() {
  return new AgentPlaceHandler({
    services: async () => services,
    sessions: {
      get: (channel, threadTs) => sessions.get(`${channel}:${threadTs}`),
      keyOf: (channel, threadTs) => `work:${channel}:${threadTs}`,
      save: () => {
        saves += 1;
      },
    },
  });
}

function ctx(user: string, text: string): CommandContext {
  return { user, channel: 'C1', threadTs: '1.1', text, say: vi.fn().mockResolvedValue({ ts: '2.2' }) };
}

const replyOf = (c: CommandContext) => {
  const calls = (c.say as ReturnType<typeof vi.fn>).mock.calls;
  return String(calls[calls.length - 1]?.[0]?.text ?? '');
};

beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-place-'));
  services = createRemoteNodeServices({ dataDir });
  sessions = new Map();
  saves = 0;
  process.env.ADMIN_USERS = `${ADMIN},${OTHER_ADMIN}`;
  resetAdminUsersCache();
  setRemoteNodesConfig({ registration: true, dispatch: true, publicUrl: 'https://soma.example.com' });
});
afterEach(() => {
  services.hub.close();
  setRemoteNodesConfig({ registration: false });
  delete process.env.ADMIN_USERS;
  resetAdminUsersCache();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

describe('agent place (V5.4: admin placements only)', () => {
  it('is a command only while dispatch is on', () => {
    expect(handler().canHandle('agent place node_x')).toBe(true);
    expect(handler().canHandle('agent place node_x owner/repo')).toBe(true);
    expect(handler().canHandle('agent placed node_x')).toBe(false);
    setRemoteNodesConfig({ registration: true, publicUrl: 'https://soma.example.com' });
    expect(handler().canHandle('agent place node_x')).toBe(false);
  });

  it('an admin places their own card on their own node: folder under its work root, maker recorded, new conversation', async () => {
    const mine = node(ADMIN);
    const card = session(ADMIN);
    const c = ctx(ADMIN, `agent place ${mine.id} owner/repo`);
    expect((await handler().execute(c)).handled).toBe(true);
    expect(card.nodePlacement).toEqual({
      nodeId: mine.id,
      workDir: `/Users/${ADMIN}/soma-work/work_C1_1.1`,
      repo: 'owner/repo',
      placedBy: ADMIN,
    });
    expect(card.sessionId).toBeUndefined();
    expect(saves).toBe(1);
    expect(replyOf(c)).toContain(mine.name);
    const audit = fs.readFileSync(path.join(dataDir, 'remote-node-audit.jsonl'), 'utf8');
    expect(audit).toContain('"action":"card.place"');
    expect(audit).toContain(`"actor":"${ADMIN}"`);
    // #1646 (review round 1 of #1648, D1) — the repository the card is bound to, and where it was placed from.
    expect(audit).toContain('"repo":"owner/repo"');
    expect(audit).toContain(`"channel":"${c.channel}"`);
  });

  it('nobody but an admin places a card', async () => {
    const mine = node(USER);
    const card = session(USER);
    const c = ctx(USER, `agent place ${mine.id}`);
    await handler().execute(c);
    expect(card.nodePlacement).toBeUndefined();
    expect(saves).toBe(0);
  });

  it('an admin may not place someone else’s card, nor put a card on someone else’s node (D4’s cost, V5.5)', async () => {
    const theirs = node(USER);
    const mine = node(ADMIN, 'admin-mac');
    const usersCard = session(USER);
    await handler().execute(ctx(ADMIN, `agent place ${mine.id}`));
    expect(usersCard.nodePlacement).toBeUndefined();
    const adminsCard = session(ADMIN);
    await handler().execute(ctx(ADMIN, `agent place ${theirs.id}`));
    expect(adminsCard.nodePlacement).toBeUndefined();
    const another = node(OTHER_ADMIN, 'other-admin-mac');
    await handler().execute(ctx(ADMIN, `agent place ${another.id}`));
    expect(adminsCard.nodePlacement).toBeUndefined();
    expect(saves).toBe(0);
  });

  it('refused: no card in the thread, a deleted or unknown node, a card already placed, a running turn', async () => {
    const mine = node(ADMIN);
    const none = ctx(ADMIN, `agent place ${mine.id}`);
    await handler().execute(none);
    expect(replyOf(none)).toMatch(/카드/);
    const card = session(ADMIN, { nodePlacement: { nodeId: 'node_old', workDir: '/Users/x/soma-work/a' } });
    await handler().execute(ctx(ADMIN, `agent place ${mine.id}`));
    expect(card.nodePlacement?.nodeId).toBe('node_old');
    const busy = session(ADMIN, { activityState: 'working' } as Partial<ConversationSession>);
    await handler().execute(ctx(ADMIN, `agent place ${mine.id}`));
    expect(busy.nodePlacement).toBeUndefined();
    const fresh = session(ADMIN);
    await handler().execute(ctx(ADMIN, 'agent place node_unknown'));
    services.registry.revoke(mine.id);
    await handler().execute(ctx(ADMIN, `agent place ${mine.id}`));
    expect(fresh.nodePlacement).toBeUndefined();
    expect(saves).toBe(0);
  });

  /**
   * Review round 1 of #1564 (fable P3): the card's state was checked before the node services were loaded (a lazy
   * import, awaited) and the placement written after — a turn that started in between ran on the main host while the
   * card was placed under it. What the placement depends on is read again right before it is written.
   */
  it('a turn that starts while the node services load: the card is not placed', async () => {
    const mine = node(ADMIN);
    const card = session(ADMIN);
    const racing = new AgentPlaceHandler({
      services: async () => {
        // The card starts a turn meanwhile.
        (card as { activityState?: string }).activityState = 'working';
        return services;
      },
      sessions: {
        get: (channel, threadTs) => sessions.get(`${channel}:${threadTs}`),
        keyOf: (channel, threadTs) => `work:${channel}:${threadTs}`,
        save: () => {
          saves += 1;
        },
      },
    });
    const c = ctx(ADMIN, `agent place ${mine.id}`);
    await racing.execute(c);
    expect(card.nodePlacement).toBeUndefined();
    expect(card.sessionId).toBe('main-cli-session-1');
    expect(saves).toBe(0);
    expect(replyOf(c)).toMatch(/턴이 도는 중/);
  });

  it('a card placed (or taken over by someone else) while the node services load: nothing is written over it', async () => {
    const mine = node(ADMIN);
    for (const change of [
      (card: ConversationSession) => {
        card.nodePlacement = { nodeId: 'node_other', workDir: '/Users/x/soma-work/b', placedBy: ADMIN };
      },
      (card: ConversationSession) => {
        card.ownerId = OTHER_ADMIN;
      },
    ]) {
      const card = session(ADMIN);
      const racing = new AgentPlaceHandler({
        services: async () => {
          change(card);
          return services;
        },
        sessions: {
          get: (channel, threadTs) => sessions.get(`${channel}:${threadTs}`),
          keyOf: (channel, threadTs) => `work:${channel}:${threadTs}`,
          save: () => {
            saves += 1;
          },
        },
      });
      await racing.execute(ctx(ADMIN, `agent place ${mine.id}`));
      expect(card.nodePlacement?.nodeId).not.toBe(mine.id);
    }
    expect(saves).toBe(0);
  });
});
