/**
 * A50 · V8.1 (RN-8b #1626) — after a main restart, restore · rewind · summary fork work on a node card, and an
 * incomplete mirror is never reported as success. With the real mirror (`createConversationMirror`): a node turn seals
 * the card's conversation, the main host restarts (a new mirror over the same folder — nothing checked in this process
 * yet), and each feature reads the node's copy only once it is proven again. No node is connected at all here: the
 * three run with the node offline (the rollback itself is applied by the card's next node turn). A conversation whose
 * last turn ended without the node's seal is refused by each, with the mirror's reason.
 */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { type MirrorFrame, toWireData } from '@soma/remote-node/frames';
import { encodeContextAnchor } from '@soma/slack/context-anchor';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../env-paths', () => ({ DATA_DIR: path.join(os.tmpdir(), `soma-a50-data-${process.pid}`) }));
// Both remote-node switches on: the node directory says the card's node is registered and the owner's — and offline.
vi.mock('../../remote-nodes-config', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../remote-nodes-config')>()),
  isNodeDispatchOn: () => true,
}));

import { setUserNodeDirectory } from '../../remote-node-placement';
import {
  cardTranscriptAccess,
  mirrorUnprovenText,
  NodeCardMirrorUnprovenError,
  nodeCardForkSource,
  setNodeCardMirror,
} from '../../remote-node-transcripts';
import { readTranscriptText, requestContextRollback } from '../../session/context-rollback';
import { resolveArchivedCardResume } from '../../session-archive';
import type { ConversationSession } from '../../types';
import { createConversationMirror } from '../conversation-mirror';

const NODE = 'node-a';
const SID = '0f1e2d3c-4b5a-4968-8776-655443322110';
const SID2 = '11111111-2222-4333-8444-555555555555';
const U = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const TEXT = `${[1, 2, 3, 4]
  .map((n) => JSON.stringify({ type: n % 2 ? 'user' : 'assistant', uuid: U(n), parentUuid: n > 1 ? U(n - 1) : null }))
  .join('\n')}\n`;

let dataDir: string;
let stageRoot: string;
/** The main host's one mirror after its restart. */
let installed: ReturnType<typeof createConversationMirror>;

const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const piece = (sid: string, text: string): MirrorFrame => ({
  ch: 'mirror',
  type: 'piece',
  file: `${sid}.jsonl`,
  offset: 0,
  data: toWireData(Buffer.from(text)),
});
const seal = (sid: string, text: string): MirrorFrame => ({
  ch: 'mirror',
  type: 'seal',
  files: [{ file: `${sid}.jsonl`, size: Buffer.byteLength(text), sha256: sha(text) }],
});

/** One node turn of the card, as the node's agent streams it (with or without its seal at the end). */
async function nodeTurn(frames: MirrorFrame[], turnId: string): Promise<void> {
  const mirror = createConversationMirror({ dataDir, settleWaitMs: 2_000 });
  const turn = mirror.begin({ nodeId: NODE, sessionKey: 'work:C1:1.0', turnId }, [], { mirrors: true });
  if (!turn) throw new Error('no turn');
  await turn.ready;
  for (const frame of frames) turn.onFrame(frame);
  await turn.end();
}

function card(sessionId: string): ConversationSession {
  return {
    ownerId: 'U1',
    sessionId,
    compactionCount: 0,
    contextAnchor: encodeContextAnchor({ sid: sessionId, epoch: 0, uuid: U(4) }),
    nodePlacement: { nodeId: NODE, workDir: '/Users/owner/soma-work/s1', pinnedAt: 1 },
  } as unknown as ConversationSession;
}

beforeEach(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rn8b-a50-'));
  stageRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rn8b-a50-stage-'));
  await nodeTurn([piece(SID, TEXT), seal(SID, TEXT)], 't1');
  // The other conversation's last turn ended with no seal (the connection dropped, or main restarted mid-turn).
  await nodeTurn([piece(SID2, TEXT)], 't2');
  // The main host restarts: a new process, nothing checked yet.
  installed = createConversationMirror({ dataDir, settleWaitMs: 2_000 });
  setNodeCardMirror(installed);
  setUserNodeDirectory({
    get: (id) => (id === NODE ? { id, owner: 'U1', name: 'mac', workRoot: '/Users/owner/soma-work' } : undefined),
    ownedBy: () => [],
    isOnline: () => false,
    setSandbox: () => {
      throw new Error('not here');
    },
  });
});
afterEach(() => {
  setNodeCardMirror(undefined);
  setUserNodeDirectory(undefined);
  fs.rmSync(dataDir, { recursive: true, force: true });
  fs.rmSync(stageRoot, { recursive: true, force: true });
});

describe('A50 — a node card after a main restart, with its node offline', () => {
  it('rewind: the rollback is checked against the proven copy and waits for the next node turn', async () => {
    const session = card(SID);
    const access = await cardTranscriptAccess(session, readTranscriptText);
    expect(access.kind).toBe('readable');
    if (access.kind !== 'readable') throw new Error('not readable');
    const anchor = encodeContextAnchor({ sid: SID, epoch: 0, uuid: U(2) });
    const result = requestContextRollback(session, { anchor, label: 'l', source: 'worklog' }, 'U1', {
      requestActive: false,
      readTranscript: access.read,
    });
    expect(result).toMatchObject({ ok: true });
    expect(session.pendingRewind?.anchor).toBe(anchor);
  });

  it('restore: the archived card is proven by the copy and comes back with no main folder', async () => {
    const archived = {
      archivedAt: 1,
      archiveReason: 'sleep_expired',
      sessionKey: 'work:C1:1.0',
      sessionId: SID,
      ownerId: 'U1',
      channelId: 'C1',
      threadTs: '1.0',
      lastActivity: new Date().toISOString(),
      nodePlacement: card(SID).nodePlacement,
    };
    expect(await resolveArchivedCardResume(archived as never)).toEqual({ ok: true });
  });

  it('summary fork: the proven bytes are staged for the one query, then dropped', async () => {
    const source = await nodeCardForkSource(card(SID), { stageRoot });
    expect(source.kind).toBe('staged');
    if (source.kind !== 'staged') throw new Error('not staged');
    expect(readTranscriptText(SID, source.configDir)).toBe(TEXT);
    source.release();
    expect(fs.readdirSync(stageRoot)).toEqual([]);
  });

  // Review R1 of #1680 (K1) — the proof is taken, then other work is awaited, then the copy is read: a node turn that
  // claims the session in between (it is then rewritten) must not be read as the proven copy. The read is checked
  // against the proof right after it, and refused with the mirror's reason when the proof no longer stands.
  it('K1 — a node turn that takes the session between the proof and the read: the read is refused, never the bytes', async () => {
    const session = card(SID);
    const access = await cardTranscriptAccess(session, readTranscriptText);
    if (access.kind !== 'readable') throw new Error('not readable');
    // The card's next node turn resumes the session (the copy is now the running turn's).
    const turn = installed.begin({ nodeId: NODE, sessionKey: 'work:C1:1.0', turnId: 't3' }, [`--resume=${SID}`], {
      mirrors: true,
    });
    await turn?.ready;
    let refusal: unknown;
    try {
      access.read(SID);
    } catch (error) {
      refusal = error;
    }
    expect(refusal).toBeInstanceOf(NodeCardMirrorUnprovenError);
    expect((refusal as Error).message).toBe(mirrorUnprovenText('a turn of this card is running'));
  });

  it('an incomplete mirror is never a success: each refuses with the mirror’s reason', async () => {
    const session = card(SID2);
    const access = await cardTranscriptAccess(session, readTranscriptText);
    expect(access.kind).toBe('unproven');
    if (access.kind !== 'unproven') throw new Error('proven');
    expect(access.reason).toMatch(/never ended|seal/);
    const archived = {
      archivedAt: 1,
      archiveReason: 'sleep_expired',
      sessionKey: 'work:C1:2.0',
      sessionId: SID2,
      ownerId: 'U1',
      channelId: 'C1',
      threadTs: '2.0',
      lastActivity: new Date().toISOString(),
      nodePlacement: session.nodePlacement,
    };
    expect(await resolveArchivedCardResume(archived as never)).toEqual({
      ok: false,
      code: 'mirror_unproven',
      message: mirrorUnprovenText(access.reason),
    });
    expect(await nodeCardForkSource(session, { stageRoot })).toEqual({ kind: 'unproven', reason: access.reason });
    expect(fs.readdirSync(stageRoot)).toEqual([]);
  });
});
