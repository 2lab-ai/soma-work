/**
 * `rollback` on a node card (#1533 R21 → RN-8b #1626, A50 · V8.1). Its transcript is on its node; the main host reads
 * only the node's proven mirror:
 * - no mirror on this host (a remote-node switch off): "노드 카드에서는 아직 지원 안 함" as before, nothing changes;
 * - a mirror whose copy is not proven: refused with the mirror's reason (never a list, never a waiting rollback);
 *   cancelling a waiting rollback reads nothing and still works;
 * - a proven copy — after a main restart too (checked before it is read): the inputs are listed from it and the
 *   rollback waits for the card's next node turn (`resumeSessionAt` runs there).
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { encodeContextAnchor } from '@soma/slack/context-anchor';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const turns: any[] = [];
vi.mock('../../../conversation/recorder', () => ({
  getConversation: vi.fn(async () => ({ turns })),
}));

import { type NodeCardMirror, setNodeCardMirror } from '../../../remote-node-transcripts';
import { RollbackHandler } from '../rollback-handler';
import type { CommandDependencies } from '../types';

const SID = 'a1b2c3d4-0000-4000-8000-000000000001';
const U = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const A = (n: number) => encodeContextAnchor({ sid: SID, epoch: 0, uuid: U(n) });
const PLACEMENT = { nodeId: 'node_a', workDir: '/Users/o/soma-work/s1' };

/** A transcript whose active chain is U(1) … U(9). */
const TRANSCRIPT = `${Array.from({ length: 9 }, (_, i) =>
  JSON.stringify({ type: i % 2 ? 'assistant' : 'user', uuid: U(i + 1), parentUuid: i ? U(i) : null }),
).join('\n')}\n`;

let configDir: string;
let posted: string[];
let session: any;
let saves: number;

function handler(): RollbackHandler {
  return new RollbackHandler({
    slackApi: { postSystemMessage: vi.fn(async (_c: string, text: string) => posted.push(text)) },
    claudeHandler: {
      getSession: () => session,
      getSessionKey: () => 'C1:T1',
      saveSessions: () => {
        saves += 1;
      },
    },
    requestCoordinator: { isRequestActive: () => false },
  } as unknown as CommandDependencies);
}

const run = (text: string) =>
  handler().execute({ user: 'U1', channel: 'C1', threadTs: 'T1', text, say: vi.fn() } as never);

/** The node's mirror: sync answer (what this process checked) and the answer once the record is checked. */
function mirrorOf(
  sync: ReturnType<NodeCardMirror['proven']>,
  checked: ReturnType<NodeCardMirror['proven']> = sync,
): NodeCardMirror {
  // As the real mirror: `sync` until the record is checked, then what the check found.
  let now = sync;
  return {
    proven: () => now,
    prove: async () => {
      now = checked;
      return checked;
    },
    onSettled: () => undefined,
  };
}

const provenCopy = () =>
  ({
    complete: true,
    configDir,
    files: new Map([[`${SID}.jsonl`, { size: Buffer.byteLength(TRANSCRIPT), start: 's1' }]]),
  }) as const;

beforeEach(() => {
  configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rn8b-rollback-'));
  fs.mkdirSync(path.join(configDir, 'projects', 'node'), { recursive: true });
  fs.writeFileSync(path.join(configDir, 'projects', 'node', `${SID}.jsonl`), TRANSCRIPT);
  posted = [];
  saves = 0;
  turns.length = 0;
  turns.push(
    { id: 't1', role: 'user', timestamp: 3, rawContent: '배포해줘', anchor: A(2), origin: { by: 'user' } },
    { id: 't2', role: 'user', timestamp: 5, rawContent: '테스트 다시', anchor: A(4), origin: { by: 'user' } },
  );
  session = {
    ownerId: 'U1',
    sessionId: SID,
    compactionCount: 0,
    contextAnchor: A(9),
    conversationId: 'conv-1',
    nodePlacement: PLACEMENT,
  };
});
afterEach(() => {
  setNodeCardMirror(undefined);
  fs.rmSync(configDir, { recursive: true, force: true });
});

describe('rollback on a node card', () => {
  it('no mirror on this host (a switch off): not supported, as before — and nothing changes', async () => {
    for (const text of ['rollback', 'rollback 1', '롤백 취소']) await run(text);
    expect(posted).toHaveLength(3);
    for (const text of posted) expect(text).toContain('노드 카드에서는 아직 지원 안 함');
    expect(saves).toBe(0);
    expect(session.pendingRewind).toBeUndefined();
  });

  it('a copy not proven: refused with the mirror’s reason — no list, no waiting rollback', async () => {
    setNodeCardMirror(mirrorOf({ complete: false, reason: 'a turn of this card is running' }));
    for (const text of ['rollback', 'rollback 1', 'rollback goal']) await run(text);
    expect(posted).toHaveLength(3);
    for (const text of posted) {
      expect(text).toBe('⛔ 노드 카드의 대화 미러가 아직 증명되지 않음 — a turn of this card is running');
    }
    expect(saves).toBe(0);
    expect(session.pendingRewind).toBeUndefined();
    // Cancelling reads nothing: it still answers.
    await run('rollback cancel');
    expect(posted[3]).toContain('예약된 문맥 되돌리기가 없습니다');
  });

  it('a proven copy after a main restart: listed from the mirror, and the rollback waits for the next node turn', async () => {
    setNodeCardMirror(mirrorOf({ complete: false, reason: 'the copy is not checked yet' }, provenCopy()));
    await run('rollback');
    expect(posted[0]).toContain('1. 배포해줘');
    expect(posted[0]).toContain('2. 테스트 다시');
    await run('rollback 1');
    expect(session.pendingRewind).toMatchObject({ anchor: A(2), source: 'input', requestedBy: 'U1' });
    expect(saves).toBe(1);
    expect(posted[1]).toContain('배포해줘');
  });

  // Review R1 of #1680 (K1) — a node turn takes the session between the proof and the read: the read is refused with
  // the mirror's reason, and nothing waits.
  it.each([
    'rollback',
    'rollback 1',
    'rollback goal',
  ])('%s — the copy taken by a turn after the proof: refused with the reason', async (text) => {
    let checked = false;
    setNodeCardMirror({
      proven: () => (checked ? { complete: false, reason: 'a turn of this card is running' } : provenCopy()),
      prove: async () => {
        checked = true;
        return provenCopy();
      },
      onSettled: () => undefined,
    });
    session.goal = {
      goalId: 'g1',
      status: 'active',
      stall: { stallId: 's1', stalledAt: 1, reason: 'r', actions: ['a'], confidence: 0.99, rollbackAnchor: A(6) },
    };
    await run(text);
    expect(posted).toEqual(['⛔ 노드 카드의 대화 미러가 아직 증명되지 않음 — a turn of this card is running']);
    expect(session.pendingRewind).toBeUndefined();
    expect(saves).toBe(0);
  });

  it('a proven copy that lacks the point: refused as on a main card (never this host’s own file)', async () => {
    const short = TRANSCRIPT.split('\n').slice(0, 1).join('\n');
    setNodeCardMirror(
      mirrorOf({
        complete: true,
        configDir,
        files: new Map([[`${SID}.jsonl`, { size: Buffer.byteLength(short), start: 's1' }]]),
      }),
    );
    session.contextAnchor = A(1);
    await run('rollback 1');
    expect(session.pendingRewind).toBeUndefined();
  });

  it('rollback goal on a proven copy: to where the stalled goal first failed', async () => {
    setNodeCardMirror(mirrorOf(provenCopy()));
    session.goal = {
      goalId: 'g1',
      status: 'active',
      stall: { stallId: 's1', stalledAt: 1, reason: 'r', actions: ['a'], confidence: 0.99, rollbackAnchor: A(6) },
    };
    await run('rollback goal');
    expect(session.pendingRewind).toMatchObject({ anchor: A(6), source: 'goal' });
  });
});
