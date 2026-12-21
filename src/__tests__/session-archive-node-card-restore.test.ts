/**
 * RN-8b (#1626, A50 · V8.1) — restoring an archived node card. Its conversation is on its node; the main host proves it
 * by the node's mirror (checked first: a copy kept across a main restart too), never by this host's own folder, and
 * the card comes back with no main folder (its folder is on its node) — its next turn resumes the conversation there.
 * The node need not be online: the proof is the main host's.
 * - a copy not proven: refused (`mirror_unproven`) with the mirror's reason — never restored as if it could continue;
 * - no mirror on this host (a remote-node switch off): exactly as before RN-8b (`resolveArchivedResume`);
 * - a main card: as before, whatever is installed.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../env-paths', () => ({
  DATA_DIR: path.join(os.tmpdir(), `soma-archive-node-restore-data-${process.pid}`),
}));

// Both remote-node switches on (the mirror and the node directory are installed only then).
vi.mock('../remote-nodes-config', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../remote-nodes-config')>()),
  isNodeDispatchOn: () => true,
}));

import { setUserNodeDirectory, type UserNode, type UserNodeDirectory } from '../remote-node-placement';
import { type NodeCardMirror, setNodeCardMirror } from '../remote-node-transcripts';
import {
  type ArchivedSession,
  resolveArchivedCardResume,
  resolveArchivedResume,
  restoreArchivedCard,
} from '../session-archive';
import { SessionRegistry } from '../session-registry';

const SID = '7f3c2a10-0000-4000-8000-000000000001';
const PLACEMENT = { nodeId: 'node_0123456789abcdef', workDir: '/Users/owner/soma-work/s1', pinnedAt: 1 };

function archived(overrides: Partial<ArchivedSession> = {}): ArchivedSession {
  return {
    archivedAt: 1793600000000,
    archiveReason: 'sleep_expired',
    sessionKey: 'work:C1626:900.001',
    sessionId: SID,
    conversationId: 'conv-node',
    ownerId: 'U1',
    channelId: 'C1626',
    threadTs: '900.001',
    lastActivity: new Date().toISOString(),
    nodePlacement: PLACEMENT,
    ...overrides,
  };
}

function mirrorOf(
  sync: ReturnType<NodeCardMirror['proven']>,
  checked: ReturnType<NodeCardMirror['proven']> = sync,
): NodeCardMirror & { prove: ReturnType<typeof vi.fn> } {
  return { proven: () => sync, prove: vi.fn(async () => checked), onSettled: () => undefined };
}
const PROVEN = {
  complete: true,
  configDir: '/data/remote-nodes/mirror/node_0123456789abcdef',
  files: new Map([[`${SID}.jsonl`, { size: 10, start: 's1' }]]),
} as const;

/** The node directory (both switches on): the card's node, registered and its owner's — offline (A50: no node needed). */
function directoryOf(row: UserNode | undefined | (() => never)): UserNodeDirectory {
  return {
    get: (id) => (typeof row === 'function' ? row() : row?.id === id ? row : undefined),
    ownedBy: () => [],
    isOnline: () => false,
    setSandbox: () => {
      throw new Error('not here');
    },
  };
}
const NODE_ROW: UserNode = { id: PLACEMENT.nodeId, owner: 'U1', name: 'mac', workRoot: '/Users/owner/soma-work' };

beforeEach(() => setUserNodeDirectory(directoryOf(NODE_ROW)));
afterEach(() => {
  setNodeCardMirror(undefined);
  setUserNodeDirectory(undefined);
});

describe('restoring an archived node card (RN-8b)', () => {
  it('a proven copy after a main restart: restorable with no main folder — the node need not be online', async () => {
    const mirror = mirrorOf({ complete: false, reason: 'the copy is not checked yet' }, PROVEN);
    setNodeCardMirror(mirror);
    expect(await resolveArchivedCardResume(archived())).toEqual({ ok: true });
    expect(mirror.prove).toHaveBeenCalledWith(PLACEMENT.nodeId, SID, undefined);
  });

  // Review R2 of #1680 (L3) — the archive keeps the context anchor: the node's copy must hold it to be restored from.
  it('an archived context anchor is what the copy must hold', async () => {
    const mirror = mirrorOf(PROVEN);
    setNodeCardMirror(mirror);
    const uuid = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    expect(await resolveArchivedCardResume(archived({ contextAnchor: `${SID}~0~${uuid}` }))).toEqual({ ok: true });
    expect(mirror.prove).toHaveBeenCalledWith(PLACEMENT.nodeId, SID, uuid);
  });

  it('a copy not proven: refused with the mirror’s reason', async () => {
    setNodeCardMirror(mirrorOf({ complete: false, reason: 'the turn that last wrote it never ended here' }));
    expect(await resolveArchivedCardResume(archived())).toEqual({
      ok: false,
      code: 'mirror_unproven',
      message: '노드 카드의 대화 미러가 아직 증명되지 않음 — the turn that last wrote it never ended here',
    });
  });

  // Review R1 of #1680 (K3) — the mirror outlives a deleted node: restoring the card would bring back a card every turn
  // of which is refused. Its node must still be registered and the card owner's (offline is fine) — before the mirror.
  it.each([
    ['deleted', { ...NODE_ROW, revokedAt: '2026-12-20T00:00:00Z' }, '이 카드의 노드가 삭제되어 살릴 수 없어요'],
    ['not registered', undefined, '이 카드의 노드가 삭제되어 살릴 수 없어요'],
    ['another person’s', { ...NODE_ROW, owner: 'U2' }, '이 카드의 노드 주인이 카드 주인과 달라 살릴 수 없어요'],
    [
      'unreadable',
      () => {
        throw new Error('registry down');
      },
      '노드 등록부를 읽지 못해 지금은 살릴 수 없어요',
    ],
  ] as const)('a node %s: refused before the mirror is asked', async (_what, row, message) => {
    setUserNodeDirectory(directoryOf(row as never));
    const mirror = mirrorOf(PROVEN);
    setNodeCardMirror(mirror);
    expect(await resolveArchivedCardResume(archived())).toEqual({ ok: false, code: 'node_unavailable', message });
    expect(mirror.prove).not.toHaveBeenCalled();
  });

  // Review R2 of #1680 (L1) — the node deleted (or handed to someone else) while the mirror's proof was awaited: checked
  // again synchronously right before the restore is committed — never a card restored to a node that is gone.
  it.each([
    ['deleted', { ...NODE_ROW, revokedAt: '2026-12-21T00:00:00Z' }],
    ['handed to someone else', { ...NODE_ROW, owner: 'U2' }],
  ] as const)('a node %s during the proof: not restored', async (_what, after) => {
    let row: UserNode = NODE_ROW;
    setUserNodeDirectory(directoryOf(() => row as never));
    setNodeCardMirror({
      proven: () => PROVEN,
      prove: async () => {
        row = after;
        return PROVEN;
      },
      onSettled: () => undefined,
    });
    const commit = vi.fn(() => ({ ok: true as const, sessionKey: 'k', starred: false, revived: true }));
    expect(await restoreArchivedCard(archived(), {}, commit)).toMatchObject({ ok: false, code: 'node_unavailable' });
    expect(commit).not.toHaveBeenCalled();
  });

  it('restoreArchivedCard commits a proven node card with no main folder, and a main card with its proven cwd', async () => {
    setNodeCardMirror(mirrorOf(PROVEN));
    const commit = vi.fn((_cwd: string | undefined) => ({
      ok: true as const,
      sessionKey: 'k',
      starred: false,
      revived: true,
    }));
    expect(await restoreArchivedCard(archived(), {}, commit)).toMatchObject({ ok: true });
    expect(commit).toHaveBeenCalledWith(undefined);
    commit.mockClear();
    // A main card: the proof as before (no transcript here → refused, nothing committed).
    expect(await restoreArchivedCard(archived({ nodePlacement: undefined }), {}, commit)).toMatchObject({
      ok: false,
      code: 'transcript_missing',
    });
    expect(commit).not.toHaveBeenCalled();
  });

  it('no node directory on this host while the mirror is on: refused (fail closed)', async () => {
    setUserNodeDirectory(undefined);
    setNodeCardMirror(mirrorOf(PROVEN));
    expect(await resolveArchivedCardResume(archived())).toMatchObject({ ok: false, code: 'node_unavailable' });
  });

  it('the refusals that read no transcript come first, as on a main card', async () => {
    setNodeCardMirror(mirrorOf(PROVEN));
    expect(await resolveArchivedCardResume(archived({ sessionId: undefined }))).toMatchObject({
      ok: false,
      code: 'no_conversation',
    });
    expect(await resolveArchivedCardResume(archived(), { incidentChannelIds: ['C1626'] })).toMatchObject({
      ok: false,
      code: 'incident_provenance',
    });
    expect(await resolveArchivedCardResume(archived({ workflow: 'z-plan-to-work' as never }))).toMatchObject({
      ok: false,
      code: 'handoff_provenance',
    });
  });

  it('no mirror on this host, or a main card: exactly the proof as before RN-8b', async () => {
    const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rn8b-restore-main-'));
    try {
      expect(await resolveArchivedCardResume(archived(), { configDir })).toEqual(
        resolveArchivedResume(archived(), { configDir }),
      );
      setNodeCardMirror(mirrorOf(PROVEN));
      const main = archived({ nodePlacement: undefined });
      expect(await resolveArchivedCardResume(main, { configDir })).toEqual(resolveArchivedResume(main, { configDir }));
    } finally {
      fs.rmSync(configDir, { recursive: true, force: true });
    }
  });

  it('the registry brings the node card back with its placement and conversation, and no main folder', () => {
    const registry = new SessionRegistry();
    expect(registry.restoreArchivedSession(archived(), undefined)).toMatchObject({ ok: true, revived: true });
    const revived = registry.getSession('C1626', '900.001');
    expect(revived?.nodePlacement).toEqual(PLACEMENT);
    expect(revived?.sessionId).toBe(SID);
    expect(revived?.sessionWorkingDir).toBeUndefined();
    expect(revived?.sourceWorkingDirs).toEqual([]);
  });
});
