/**
 * RN-8 (#1539) — the main side's copy of a node card's conversation (`conversation-mirror.ts`). Byte for byte what the
 * node streamed, laid out like a CLI config folder (`projects/<project>/<id>.jsonl`, `<id>/subagents/…`) so the readers
 * that read a transcript read it unchanged; per node, never shared between nodes. It is trusted only once proven:
 * complete = the node sealed the turn and the main side holds exactly the sealed bytes. A turn running, a turn that
 * ended without a seal (a restart, a lost connection), a seal that does not match, an agent that does not mirror — each
 * leaves the session incomplete, on disk, and the readers are told why.
 */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { type MirrorFrame, toWireData } from '@soma/remote-node/frames';
import { findTranscriptPath } from '@soma/slack/pipeline/transcript-sanitizer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type ConversationMirror,
  createConversationMirror,
  MIRROR_TURN_MAX_SESSIONS,
  resumedSessionOf,
} from '../conversation-mirror';

const NODE = 'node-a';
const SID = '0f1e2d3c-4b5a-4968-8776-655443322110';
const SID2 = '11111111-2222-4333-8444-555555555555';

let dataDir: string;
let mirror: ConversationMirror;

beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rn8-mirror-'));
  mirror = createConversationMirror({ dataDir });
});
afterEach(() => {
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const sha = (text: string | Buffer) => createHash('sha256').update(text).digest('hex');
const binding = (turnId = 't1', nodeId = NODE) => ({ nodeId, sessionKey: 'work:C1:1.0', turnId });
const piece = (file: string, offset: number, text: string): MirrorFrame => ({
  ch: 'mirror',
  type: 'piece',
  file,
  offset,
  data: toWireData(Buffer.from(text)),
});
const seal = (...files: Array<[string, string]>): MirrorFrame => ({
  ch: 'mirror',
  type: 'seal',
  files: files.map(([file, text]) => ({ file, size: Buffer.byteLength(text), sha256: sha(text) })),
});

/** One whole turn of a new session: pieces, then the seal of what the node has. */
async function turnOf(frames: MirrorFrame[], args: string[] = [], turnId = 't1', nodeId = NODE) {
  const turn = mirror.begin(binding(turnId, nodeId), args, { mirrors: true });
  if (!turn) throw new Error('no turn');
  for (const frame of frames) turn.onFrame(frame);
  await turn.end();
  return turn;
}

describe('RN-8 — the main side’s mirror of a node card’s conversation', () => {
  it('the session a turn resumes, from the CLI arguments the SDK built (`--resume=<id>`, or two words)', () => {
    expect(resumedSessionOf(['--print', `--resume=${SID}`, '--model', 'x'])).toBe(SID);
    expect(resumedSessionOf(['--resume', SID])).toBe(SID);
    expect(resumedSessionOf([`--resume=${SID}`, '--fork-session'])).toBeUndefined();
    expect(resumedSessionOf(['--resume=../../etc'])).toBeUndefined();
    expect(resumedSessionOf([])).toBeUndefined();
  });

  it('a sealed turn: the copy is byte for byte, proven, and a transcript reader finds it where a CLI keeps one', async () => {
    const text = '{"type":"user","uuid":"u1"}\n{"type":"assistant","uuid":"a1","t":"é"}\n';
    const settled = vi.fn();
    mirror.onSettled(settled);
    await turnOf([
      piece(`${SID}.jsonl`, 0, text.slice(0, 10)),
      piece(`${SID}.jsonl`, 10, text.slice(10)),
      seal([`${SID}.jsonl`, text]),
    ]);
    const proof = mirror.proven(NODE, SID);
    expect(proof).toEqual({ complete: true, configDir: expect.any(String) });
    if (!proof.complete) throw new Error('not proven');
    const file = findTranscriptPath(SID, proof.configDir);
    expect(file && fs.readFileSync(file, 'utf8')).toBe(text);
    expect(settled).toHaveBeenCalledWith(NODE, SID, true);
    // Another node's namespace is not this one's: the same session id there is not proven.
    expect(mirror.proven('node-b', SID)).toMatchObject({ complete: false });
  });

  it('subagents’ transcripts and metadata land where the spend reader looks: <id>/subagents/', async () => {
    await turnOf([
      piece(`${SID}.jsonl`, 0, 'm\n'),
      piece(`${SID}/subagents/agent-a1.jsonl`, 0, 's\n'),
      piece(`${SID}/subagents/agent-a1.meta.json`, 0, '{}'),
      seal(
        [`${SID}.jsonl`, 'm\n'],
        [`${SID}/subagents/agent-a1.jsonl`, 's\n'],
        [`${SID}/subagents/agent-a1.meta.json`, '{}'],
      ),
    ]);
    const proof = mirror.proven(NODE, SID);
    if (!proof.complete) throw new Error('not proven');
    const main = findTranscriptPath(SID, proof.configDir) as string;
    expect(fs.readFileSync(path.join(path.dirname(main), SID, 'subagents', 'agent-a1.jsonl'), 'utf8')).toBe('s\n');
  });

  it.each([
    ['the seal does not match the bytes', [piece(`${SID}.jsonl`, 0, 'abc\n'), seal([`${SID}.jsonl`, 'abd\n'])]],
    [
      'the seal names a file the main side does not hold',
      [piece(`${SID}.jsonl`, 0, 'a\n'), seal([`${SID}.jsonl`, 'a\n'], [`${SID}/subagents/agent-x.jsonl`, 'x'])],
    ],
    ['the turn ended without a seal (a restart, a lost connection)', [piece(`${SID}.jsonl`, 0, 'a\n')]],
    [
      'the node said it lost the mirror',
      [piece(`${SID}.jsonl`, 0, 'a\n'), { ch: 'mirror', type: 'lost', reason: 'cap' } as MirrorFrame],
    ],
    [
      'a piece out of order',
      [piece(`${SID}.jsonl`, 0, 'a\n'), piece(`${SID}.jsonl`, 5, 'b\n'), seal([`${SID}.jsonl`, 'a\nb\n'])],
    ],
  ])('incomplete when %s — never proven, and the readers are told why', async (_label, frames) => {
    const settled = vi.fn();
    mirror.onSettled(settled);
    await turnOf(frames as MirrorFrame[]);
    const proof = mirror.proven(NODE, SID);
    expect(proof).toMatchObject({ complete: false, reason: expect.any(String) });
    expect(settled).toHaveBeenCalledWith(NODE, SID, false);
  });

  it('a running turn leaves its session unproven — on disk, so a restart in the middle cannot trust it', async () => {
    await turnOf([piece(`${SID}.jsonl`, 0, 'a\n'), seal([`${SID}.jsonl`, 'a\n'])]);
    expect(mirror.proven(NODE, SID).complete).toBe(true);
    const turn = mirror.begin(binding('t2'), [`--resume=${SID}`], { mirrors: true });
    expect(turn?.spawn).toEqual({ held: [{ file: `${SID}.jsonl`, size: 2, sha256: sha('a\n') }] });
    expect(mirror.proven(NODE, SID)).toMatchObject({ complete: false });
    // The turn wrote bytes past its record, then the main host restarted: a fresh process reads the disk.
    const dir = path.join(dataDir, 'remote-nodes', 'mirror', NODE, 'projects', 'node');
    fs.appendFileSync(path.join(dir, `${SID}.jsonl`), 'b\n');
    const after = createConversationMirror({ dataDir });
    expect(after.proven(NODE, SID)).toMatchObject({ complete: false });
    // Its next turn starts from what the record says it holds (the bytes written past it are cut).
    const next = after.begin(binding('t3'), [`--resume=${SID}`], { mirrors: true });
    expect(next?.spawn.held).toEqual([{ file: `${SID}.jsonl`, size: 2, sha256: sha('a\n') }]);
    next?.onFrame(piece(`${SID}.jsonl`, 2, 'c\n'));
    next?.onFrame(seal([`${SID}.jsonl`, 'a\nc\n']));
    await next?.end();
    const proof = after.proven(NODE, SID);
    if (!proof.complete) throw new Error('not proven');
    expect(fs.readFileSync(findTranscriptPath(SID, proof.configDir) as string, 'utf8')).toBe('a\nc\n');
  });

  it('a reset drops the copy: the pieces start again at 0', async () => {
    await turnOf([piece(`${SID}.jsonl`, 0, 'old\n'), seal([`${SID}.jsonl`, 'old\n'])]);
    await turnOf(
      [
        { ch: 'mirror', type: 'reset', file: `${SID}.jsonl` },
        piece(`${SID}.jsonl`, 0, 'new\n'),
        seal([`${SID}.jsonl`, 'new\n']),
      ],
      [`--resume=${SID}`],
      't2',
    );
    const proof = mirror.proven(NODE, SID);
    if (!proof.complete) throw new Error('not proven');
    expect(fs.readFileSync(findTranscriptPath(SID, proof.configDir) as string, 'utf8')).toBe('new\n');
  });

  it('a file the main side holds that the seal no longer lists is removed; the rest proven', async () => {
    await turnOf([
      piece(`${SID}.jsonl`, 0, 'm\n'),
      piece(`${SID}/subagents/agent-x.jsonl`, 0, 'x\n'),
      seal([`${SID}.jsonl`, 'm\n'], [`${SID}/subagents/agent-x.jsonl`, 'x\n']),
    ]);
    await turnOf([seal([`${SID}.jsonl`, 'm\n'])], [`--resume=${SID}`], 't2');
    const proof = mirror.proven(NODE, SID);
    if (!proof.complete) throw new Error('not proven');
    const dir = path.dirname(findTranscriptPath(SID, proof.configDir) as string);
    expect(fs.existsSync(path.join(dir, SID, 'subagents', 'agent-x.jsonl'))).toBe(false);
  });

  it('a resumed session the turn did not write (the CLI forked it, or never announced it) keeps what it was', async () => {
    await turnOf([piece(`${SID}.jsonl`, 0, 'a\n'), seal([`${SID}.jsonl`, 'a\n'])]);
    await turnOf([piece(`${SID2}.jsonl`, 0, 'b\n'), seal([`${SID2}.jsonl`, 'b\n'])], [`--resume=${SID}`], 't2');
    expect(mirror.proven(NODE, SID).complete).toBe(true);
    expect(mirror.proven(NODE, SID2).complete).toBe(true);
  });

  it('(d) per turn and node: a turn that ends after a later turn began on the same session does not judge it', async () => {
    await turnOf([piece(`${SID}.jsonl`, 0, 'a\n'), seal([`${SID}.jsonl`, 'a\n'])]);
    const first = mirror.begin(binding('t2'), [`--resume=${SID}`], { mirrors: true });
    const second = mirror.begin(binding('t3'), [`--resume=${SID}`], { mirrors: true });
    first?.onFrame(seal([`${SID}.jsonl`, 'a\n']));
    await first?.end();
    // The later turn holds it: still running, not proven by the earlier one's seal.
    expect(mirror.proven(NODE, SID)).toMatchObject({ complete: false });
    second?.onFrame(piece(`${SID}.jsonl`, 2, 'b\n'));
    second?.onFrame(seal([`${SID}.jsonl`, 'a\nb\n']));
    await second?.end();
    expect(mirror.proven(NODE, SID).complete).toBe(true);
  });

  it('an agent that does not mirror: no spawn mirror, and a session it resumes is no longer proven', async () => {
    await turnOf([piece(`${SID}.jsonl`, 0, 'a\n'), seal([`${SID}.jsonl`, 'a\n'])]);
    expect(mirror.begin(binding('t2'), [`--resume=${SID}`], { mirrors: false })).toBeUndefined();
    expect(mirror.proven(NODE, SID)).toMatchObject({ complete: false, reason: expect.stringMatching(/agent/) });
  });

  it(`a turn mirrors at most ${MIRROR_TURN_MAX_SESSIONS} sessions; one more is never proven`, async () => {
    const sids = Array.from(
      { length: MIRROR_TURN_MAX_SESSIONS + 1 },
      (_, i) => `${String(i).padStart(8, '0')}-2222-4333-8444-555555555555`,
    );
    await turnOf([
      ...sids.map((sid) => piece(`${sid}.jsonl`, 0, 'x\n')),
      seal(...sids.map((sid): [string, string] => [`${sid}.jsonl`, 'x\n'])),
    ]);
    expect(sids.filter((sid) => mirror.proven(NODE, sid).complete)).toHaveLength(MIRROR_TURN_MAX_SESSIONS);
  });

  it('a proven copy must hold the card’s latest point: one behind it (turns run unmirrored since) is not read', async () => {
    const near = 'aaaaaaaa-bbbb-4ccc-8ddd-000000000001';
    const early = 'aaaaaaaa-bbbb-4ccc-8ddd-000000000002';
    const text = `{"type":"user","uuid":"${early}"}\n${'{"type":"x"}\n'.repeat(70_000)}{"type":"assistant","uuid":"${near}"}\n`;
    await turnOf([piece(`${SID}.jsonl`, 0, text), seal([`${SID}.jsonl`, text])]);
    expect(mirror.proven(NODE, SID, near).complete).toBe(true);
    // Far from the end too (a whole read when the tail does not have it).
    expect(mirror.proven(NODE, SID, early).complete).toBe(true);
    expect(mirror.proven(NODE, SID, 'aaaaaaaa-bbbb-4ccc-8ddd-000000000009')).toMatchObject({
      complete: false,
      reason: expect.stringMatching(/latest point/),
    });
  });

  it('a spawn that never reached the node (its connection never opened) leaves the session as it was', async () => {
    await turnOf([piece(`${SID}.jsonl`, 0, 'a\n'), seal([`${SID}.jsonl`, 'a\n'])]);
    const turn = mirror.begin(binding('t2'), [`--resume=${SID}`], { mirrors: true });
    expect(mirror.proven(NODE, SID).complete).toBe(false);
    await turn?.end({ neverRan: true });
    expect(mirror.proven(NODE, SID).complete).toBe(true);
    // A session it never had stays unknown.
    const fresh = mirror.begin(binding('t3'), [`--resume=${SID2}`], { mirrors: true });
    await fresh?.end({ neverRan: true });
    expect(mirror.proven(NODE, SID2)).toMatchObject({ complete: false, reason: expect.stringMatching(/no mirror/) });
  });

  it('a session never mirrored is not proven', () => {
    expect(mirror.proven(NODE, SID)).toMatchObject({ complete: false });
    expect(mirror.proven(NODE, 'not-a-session')).toMatchObject({ complete: false });
    expect(mirror.proven('../x', SID)).toMatchObject({ complete: false });
  });

  it('end() is once: frames after it are ignored', async () => {
    const turn = await turnOf([piece(`${SID}.jsonl`, 0, 'a\n'), seal([`${SID}.jsonl`, 'a\n'])]);
    turn.onFrame(piece(`${SID}.jsonl`, 2, 'late\n'));
    await turn.end();
    const proof = mirror.proven(NODE, SID);
    if (!proof.complete) throw new Error('not proven');
    expect(fs.readFileSync(findTranscriptPath(SID, proof.configDir) as string, 'utf8')).toBe('a\n');
  });
});
