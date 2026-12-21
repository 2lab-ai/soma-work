/**
 * RN-8b (#1626, A50 · V8.1) — the dashboard's context rollback (#744) on a node card: the points and the request read
 * only its node's proven mirror (checked first — a main restart's copy too). A copy not proven is refused with the
 * mirror's reason (`NodeCardMirrorUnprovenError` → the route's 409); cancelling a waiting rollback reads nothing.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { encodeContextAnchor } from '@soma/slack/context-anchor';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const turns: any[] = [];
vi.mock('../conversation/recorder', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../conversation/recorder')>()),
  getConversation: vi.fn(async () => ({ turns })),
}));
vi.mock('../conversation/work-log', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../conversation/work-log')>()),
  readWorkLog: vi.fn(async () => ({ entries: [] })),
}));

import { type NodeCardMirror, NodeCardMirrorUnprovenError, setNodeCardMirror } from '../remote-node-transcripts';
import { SlackHandler } from '../slack-handler';

const SID = 'a1b2c3d4-0000-4000-8000-000000000001';
const U = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const A = (n: number) => encodeContextAnchor({ sid: SID, epoch: 0, uuid: U(n) });
const TRANSCRIPT = `${Array.from({ length: 9 }, (_, i) =>
  JSON.stringify({ type: i % 2 ? 'assistant' : 'user', uuid: U(i + 1), parentUuid: i ? U(i) : null }),
).join('\n')}\n`;

let configDir: string;
let session: any;
let saves: number;

/** The two methods on a stand-in host: the session, no running request, and a thread that takes notices. */
function host() {
  return {
    claudeHandler: { getSessionByKey: () => session, saveSessions: () => saves++ },
    requestCoordinator: { isRequestActive: () => false },
    slackApi: { postSystemMessage: vi.fn(async () => undefined) },
  };
}
const points = () => (SlackHandler.prototype as any).getContextRollbackPoints.call(host(), 'C1:T1', 'U1');
const request = (body: unknown) =>
  (SlackHandler.prototype as any).handleContextRollback.call(host(), 'C1:T1', body, 'U1');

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

beforeEach(() => {
  configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rn8b-dash-rollback-'));
  fs.mkdirSync(path.join(configDir, 'projects', 'node'), { recursive: true });
  fs.writeFileSync(path.join(configDir, 'projects', 'node', `${SID}.jsonl`), TRANSCRIPT);
  saves = 0;
  turns.length = 0;
  turns.push({ id: 't1', role: 'user', timestamp: 3, rawContent: '배포해줘', anchor: A(2), origin: { by: 'user' } });
  session = {
    ownerId: 'U1',
    channelId: 'C1',
    threadTs: 'T1',
    sessionId: SID,
    compactionCount: 0,
    contextAnchor: A(9),
    conversationId: 'conv-1',
    nodePlacement: { nodeId: 'node_a', workDir: '/Users/o/soma-work/s1' },
  };
});
afterEach(() => {
  setNodeCardMirror(undefined);
  fs.rmSync(configDir, { recursive: true, force: true });
});

describe('the dashboard’s rollback on a node card (RN-8b)', () => {
  it('a copy not proven: points and the request are refused with the mirror’s reason; nothing waits', async () => {
    setNodeCardMirror(mirrorOf({ complete: false, reason: 'a turn of this card is running' }));
    await expect(points()).rejects.toBeInstanceOf(NodeCardMirrorUnprovenError);
    await expect(points()).rejects.toThrow(
      '노드 카드의 대화 미러가 아직 증명되지 않음 — a turn of this card is running',
    );
    await expect(request({ anchor: A(2), label: 'l', source: 'input' })).rejects.toBeInstanceOf(
      NodeCardMirrorUnprovenError,
    );
    expect(session.pendingRewind).toBeUndefined();
    expect(saves).toBe(0);
    // Cancel reads nothing.
    expect(await request({ cancel: true })).toEqual({ ok: true, cancelled: false });
  });

  // Review R1 of #1680 (K1) — the copy taken by a node turn between the proof and the read: refused (the route's 409).
  it('a copy taken by a turn after the proof: points and the request are refused with the mirror’s reason', async () => {
    const files = new Map([[`${SID}.jsonl`, { size: Buffer.byteLength(TRANSCRIPT), start: 's1' }]]);
    let checked = false;
    setNodeCardMirror({
      proven: () =>
        checked ? { complete: false, reason: 'a turn of this card is running' } : { complete: true, configDir, files },
      prove: async () => {
        checked = true;
        return { complete: true, configDir, files };
      },
      onSettled: () => undefined,
    });
    await expect(points()).rejects.toThrow(
      '노드 카드의 대화 미러가 아직 증명되지 않음 — a turn of this card is running',
    );
    checked = false;
    await expect(request({ anchor: A(2), label: 'l', source: 'input' })).rejects.toBeInstanceOf(
      NodeCardMirrorUnprovenError,
    );
    expect(session.pendingRewind).toBeUndefined();
  });

  it('a proven copy after a main restart: the points come from it and the rollback waits for the next node turn', async () => {
    setNodeCardMirror(
      mirrorOf(
        { complete: false, reason: 'the copy is not checked yet' },
        {
          complete: true,
          configDir,
          files: new Map([[`${SID}.jsonl`, { size: Buffer.byteLength(TRANSCRIPT), start: 's1' }]]),
        },
      ),
    );
    const view = await points();
    expect(JSON.stringify(view)).toContain(A(2));
    expect(await request({ anchor: A(2), label: '입력 직전: 배포해줘', source: 'input' })).toEqual({ ok: true });
    expect(session.pendingRewind).toMatchObject({ anchor: A(2), source: 'input' });
    expect(saves).toBe(1);
  });
});
