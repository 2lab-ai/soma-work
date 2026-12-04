/**
 * RN-8 (#1539) — the main side's copy of a node card's conversation (`conversation-mirror.ts`). Byte for byte what the
 * node streamed, laid out like a CLI config folder (`projects/<project>/<id>.jsonl`, `<id>/subagents/…`) so the readers
 * that read a transcript read it unchanged; per node, never shared between nodes. It is trusted only once proven:
 * complete = the node sealed the turn and the main side holds exactly the sealed bytes. A turn running, a turn that
 * ended without a seal (a restart, a lost connection), a seal that does not match, an agent that does not mirror — each
 * leaves the session incomplete, on disk, and the readers are told why.
 *
 * Review R1 of #1627: a turn never takes a session another live turn holds, and an older turn never one a newer turn
 * holds (N1); a resumed session the seal does not prove stays unproven (N2); a turn's claim waits for the previous
 * turn on the session to settle, and every write, cut and clean-up of a session runs in one order with its owner
 * checked (N3); copies are written only through real folders, never through a link (N4); a proof survives a restart
 * only if the bytes do — checked, streamed, once per record (N5); a storage failure turns the session unproven and
 * never throws (N7); resets count against the file cap and the anchor check is async (N8).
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
  mirror = createConversationMirror({ dataDir, settleWaitMs: 2_000 });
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

/** One whole turn: its claim ready, its pieces, then the seal of what the node has. */
async function turnOf(frames: MirrorFrame[], args: string[] = [], turnId = 't1', nodeId = NODE) {
  const turn = mirror.begin(binding(turnId, nodeId), args, { mirrors: true });
  if (!turn) throw new Error('no turn');
  await turn.ready;
  for (const frame of frames) turn.onFrame(frame);
  await turn.end();
  return turn;
}

const copyDir = () => path.join(dataDir, 'remote-nodes', 'mirror', NODE, 'projects', 'node');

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
    expect(proof).toMatchObject({ complete: true, configDir: expect.any(String) });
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
    await turn?.ready;
    expect(turn?.spawn).toEqual({ held: [{ file: `${SID}.jsonl`, size: 2, sha256: sha('a\n') }] });
    expect(mirror.proven(NODE, SID)).toMatchObject({ complete: false });
    // The turn wrote bytes past its record, then the main host restarted: a fresh process reads the disk.
    fs.appendFileSync(path.join(copyDir(), `${SID}.jsonl`), 'b\n');
    const after = createConversationMirror({ dataDir });
    expect(await after.prove(NODE, SID)).toMatchObject({ complete: false });
    // Its next turn starts from what the record says it holds (the bytes written past it are cut).
    const next = after.begin(binding('t3'), [`--resume=${SID}`], { mirrors: true });
    await next?.ready;
    expect(next?.spawn.held).toEqual([{ file: `${SID}.jsonl`, size: 2, sha256: sha('a\n') }]);
    next?.onFrame(piece(`${SID}.jsonl`, 2, 'c\n'));
    next?.onFrame(seal([`${SID}.jsonl`, 'a\nc\n']));
    await next?.end();
    const proof = await after.prove(NODE, SID);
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

  it('a resumed session the CLI forked away from: proven again by the seal, which names it as it is', async () => {
    await turnOf([piece(`${SID}.jsonl`, 0, 'a\n'), seal([`${SID}.jsonl`, 'a\n'])]);
    await turnOf(
      [piece(`${SID2}.jsonl`, 0, 'b\n'), seal([`${SID}.jsonl`, 'a\n'], [`${SID2}.jsonl`, 'b\n'])],
      [`--resume=${SID}`],
      't2',
    );
    expect(mirror.proven(NODE, SID).complete).toBe(true);
    expect(mirror.proven(NODE, SID2).complete).toBe(true);
  });

  it('N2 — a resumed session the seal does not name stays unproven (its earlier proof is not restored)', async () => {
    await turnOf([piece(`${SID}.jsonl`, 0, 'a\n'), seal([`${SID}.jsonl`, 'a\n'])]);
    await turnOf([piece(`${SID2}.jsonl`, 0, 'b\n'), seal([`${SID2}.jsonl`, 'b\n'])], [`--resume=${SID}`], 't2');
    expect(mirror.proven(NODE, SID)).toMatchObject({ complete: false, reason: expect.stringMatching(/seal/) });
    expect(mirror.proven(NODE, SID2).complete).toBe(true);
  });

  it('(d) · R2 P5 — a claim that cannot be made in time fails its spawn (with the reason); the earlier turn still judges', async () => {
    await turnOf([piece(`${SID}.jsonl`, 0, 'a\n'), seal([`${SID}.jsonl`, 'a\n'])]);
    mirror = createConversationMirror({ dataDir, settleWaitMs: 50 });
    const first = mirror.begin(binding('t2'), [`--resume=${SID}`], { mirrors: true });
    await first?.ready;
    const second = mirror.begin(binding('t3'), [`--resume=${SID}`], { mirrors: true });
    // The earlier turn is not judged within the bound: the later spawn fails, said why — never a takeover.
    const started = Date.now();
    await expect(second?.ready).rejects.toThrow(/still|busy/);
    expect(Date.now() - started).toBeLessThan(1_000);
    await second?.end({ neverRan: true });
    first?.onFrame(piece(`${SID}.jsonl`, 2, 'b\n'));
    first?.onFrame(seal([`${SID}.jsonl`, 'a\nb\n']));
    await first?.end();
    expect(mirror.proven(NODE, SID).complete).toBe(true);
    // The next turn claims it at once now.
    const third = mirror.begin(binding('t4'), [`--resume=${SID}`], { mirrors: true });
    await expect(third?.ready).resolves.toBeUndefined();
    expect(third?.spawn.held).toEqual([{ file: `${SID}.jsonl`, size: 4, sha256: sha('a\nb\n') }]);
    await third?.end({ neverRan: true });
  });

  it('R2 P5 — the boot check stops at its budget, even inside a file: the rest stays unchecked (not proven) until asked', async () => {
    const big = 'q'.repeat(8 * 1024 * 1024);
    const pieces: MirrorFrame[] = [];
    for (let at = 0; at < big.length; at += 65_536) pieces.push(piece(`${SID}.jsonl`, at, big.slice(at, at + 65_536)));
    await turnOf([...pieces, seal([`${SID}.jsonl`, big])]);
    // A restart; this host hashes slowly (small reads).
    const slow = createConversationMirror({ dataDir, hashChunkBytes: 512 });
    const started = Date.now();
    await slow.warm({ budgetMs: 30 });
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(slow.proven(NODE, SID)).toMatchObject({ complete: false, reason: expect.stringMatching(/not checked/) });
    // Asked for, it is checked whole.
    expect((await slow.prove(NODE, SID)).complete).toBe(true);
  }, 60_000);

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
    // More than 4 MiB, the early point far from the end (bot review P2: the check must hold it too).
    const text = `{"type":"user","uuid":"${early}"}\n${'{"type":"x"}\n'.repeat(500_000)}{"type":"assistant","uuid":"${near}"}\n`;
    expect(text.length).toBeGreaterThan(5 * 1024 * 1024);
    const pieces: MirrorFrame[] = [];
    for (let at = 0; at < text.length; at += 65_536)
      pieces.push(piece(`${SID}.jsonl`, at, text.slice(at, at + 65_536)));
    await turnOf([...pieces, seal([`${SID}.jsonl`, text])]);
    expect(mirror.proven(NODE, SID, near).complete).toBe(true);
    expect(mirror.proven(NODE, SID, early).complete).toBe(true);
    // After a restart the same, once checked (streamed, off the event loop's critical path).
    const after = createConversationMirror({ dataDir });
    expect((await after.prove(NODE, SID, early)).complete).toBe(true);
    expect(mirror.proven(NODE, SID, 'aaaaaaaa-bbbb-4ccc-8ddd-000000000009')).toMatchObject({
      complete: false,
      reason: expect.stringMatching(/latest point/),
    });
  });

  it('a spawn that never reached the node (its connection never opened) leaves the session as it was', async () => {
    await turnOf([piece(`${SID}.jsonl`, 0, 'a\n'), seal([`${SID}.jsonl`, 'a\n'])]);
    const turn = mirror.begin(binding('t2'), [`--resume=${SID}`], { mirrors: true });
    await turn?.ready;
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

  it('N1 — a turn never takes a session another live turn holds: nothing of it changes', async () => {
    await turnOf([piece(`${SID}.jsonl`, 0, 'a\n'), seal([`${SID}.jsonl`, 'a\n'])]);
    // B resumes SID; A (live at the same time on the same node) sends pieces of SID — its CLI is not SID's.
    const a = mirror.begin(binding('tA'), [], { mirrors: true });
    const b = mirror.begin(binding('tB'), [`--resume=${SID}`], { mirrors: true });
    await Promise.all([a?.ready, b?.ready]);
    a?.onFrame({ ch: 'mirror', type: 'reset', file: `${SID}.jsonl` });
    a?.onFrame(piece(`${SID}.jsonl`, 0, 'forged\n'));
    a?.onFrame(seal([`${SID}.jsonl`, 'forged\n']));
    await a?.end();
    b?.onFrame(piece(`${SID}.jsonl`, 2, 'b\n'));
    b?.onFrame(seal([`${SID}.jsonl`, 'a\nb\n']));
    await b?.end();
    const proof = await mirror.prove(NODE, SID);
    if (!proof.complete) throw new Error(proof.reason);
    expect(fs.readFileSync(path.join(copyDir(), `${SID}.jsonl`), 'utf8')).toBe('a\nb\n');
  });

  it('N1 — an older turn’s delayed first piece never replaces a newer turn’s claim', async () => {
    const older = mirror.begin(binding('t-old'), [], { mirrors: true });
    await older?.ready;
    const newer = mirror.begin(binding('t-new'), [`--resume=${SID}`], { mirrors: true });
    await newer?.ready;
    // The older turn's first piece of SID arrives only now.
    older?.onFrame(piece(`${SID}.jsonl`, 0, 'old\n'));
    older?.onFrame(seal([`${SID}.jsonl`, 'old\n']));
    await older?.end();
    expect(mirror.proven(NODE, SID).complete).toBe(false);
    newer?.onFrame(piece(`${SID}.jsonl`, 0, 'new\n'));
    newer?.onFrame(seal([`${SID}.jsonl`, 'new\n']));
    await newer?.end();
    expect(mirror.proven(NODE, SID).complete).toBe(true);
    expect(fs.readFileSync(path.join(copyDir(), `${SID}.jsonl`), 'utf8')).toBe('new\n');
  });

  it('N3 — the next turn’s claim waits for the previous one to settle: what it is told it holds is the sealed copy', async () => {
    const first = mirror.begin(binding('t1'), [], { mirrors: true });
    await first?.ready;
    const text = 'x'.repeat(200_000);
    for (let at = 0; at < text.length; at += 65_536)
      first?.onFrame(piece(`${SID}.jsonl`, at, text.slice(at, at + 65_536)));
    first?.onFrame(seal([`${SID}.jsonl`, text]));
    // The exit handler does not wait for the judgment: the next spawn is built at once.
    const judged = first?.end();
    const second = mirror.begin(binding('t2'), [`--resume=${SID}`], { mirrors: true });
    await second?.ready;
    expect(second?.spawn.held).toEqual([{ file: `${SID}.jsonl`, size: text.length, sha256: sha(text) }]);
    second?.onFrame(piece(`${SID}.jsonl`, text.length, 'tail\n'));
    second?.onFrame(seal([`${SID}.jsonl`, `${text}tail\n`]));
    await Promise.all([judged, second?.end()]);
    expect(mirror.proven(NODE, SID).complete).toBe(true);
    expect(fs.readFileSync(path.join(copyDir(), `${SID}.jsonl`), 'utf8')).toBe(`${text}tail\n`);
  });

  it('N3 — an older settlement never deletes a file the next turn wrote', async () => {
    await turnOf([
      piece(`${SID}.jsonl`, 0, 'm\n'),
      piece(`${SID}/subagents/agent-x.jsonl`, 0, 'x\n'),
      seal([`${SID}.jsonl`, 'm\n'], [`${SID}/subagents/agent-x.jsonl`, 'x\n']),
    ]);
    const older = mirror.begin(binding('t2'), [`--resume=${SID}`], { mirrors: true });
    await older?.ready;
    // Its seal no longer lists agent-x: its settlement removes that copy — and only what it saw.
    older?.onFrame(seal([`${SID}.jsonl`, 'm\n']));
    const judged = older?.end();
    const newer = mirror.begin(binding('t3'), [`--resume=${SID}`], { mirrors: true });
    await newer?.ready;
    newer?.onFrame(piece(`${SID}/subagents/agent-y.jsonl`, 0, 'y\n'));
    newer?.onFrame(seal([`${SID}.jsonl`, 'm\n'], [`${SID}/subagents/agent-y.jsonl`, 'y\n']));
    await Promise.all([judged, newer?.end()]);
    expect(mirror.proven(NODE, SID).complete).toBe(true);
    expect(fs.readFileSync(path.join(copyDir(), SID, 'subagents', 'agent-y.jsonl'), 'utf8')).toBe('y\n');
    expect(fs.existsSync(path.join(copyDir(), SID, 'subagents', 'agent-x.jsonl'))).toBe(false);
  });

  it('N4 — a link planted where a copy goes is refused: the session unproven, the link’s target untouched', async () => {
    const outside = path.join(dataDir, 'outside.txt');
    fs.writeFileSync(outside, 'keep\n');
    fs.mkdirSync(copyDir(), { recursive: true });
    fs.symlinkSync(outside, path.join(copyDir(), `${SID}.jsonl`));
    await turnOf([piece(`${SID}.jsonl`, 0, 'a\n'), seal([`${SID}.jsonl`, 'a\n'])]);
    expect(mirror.proven(NODE, SID).complete).toBe(false);
    expect(fs.readFileSync(outside, 'utf8')).toBe('keep\n');
    // A folder on the way that is a link: the same.
    const elsewhere = path.join(dataDir, 'elsewhere');
    fs.mkdirSync(elsewhere);
    fs.symlinkSync(elsewhere, path.join(copyDir(), SID2));
    await turnOf(
      [
        piece(`${SID2}.jsonl`, 0, 'b\n'),
        piece(`${SID2}/subagents/agent-a.jsonl`, 0, 's\n'),
        seal([`${SID2}.jsonl`, 'b\n'], [`${SID2}/subagents/agent-a.jsonl`, 's\n']),
      ],
      [],
      't2',
    );
    expect(mirror.proven(NODE, SID2).complete).toBe(false);
    expect(fs.readdirSync(elsewhere)).toEqual([]);
  });

  it('N5 — after a restart a proof holds only if the bytes do: a subagent copy gone → unproven', async () => {
    await turnOf([
      piece(`${SID}.jsonl`, 0, 'm\n'),
      piece(`${SID}/subagents/agent-a.jsonl`, 0, 's\n'),
      seal([`${SID}.jsonl`, 'm\n'], [`${SID}/subagents/agent-a.jsonl`, 's\n']),
    ]);
    fs.rmSync(path.join(copyDir(), SID, 'subagents', 'agent-a.jsonl'));
    const after = createConversationMirror({ dataDir });
    // Not trusted before it is checked, and not after either.
    expect(after.proven(NODE, SID).complete).toBe(false);
    expect(await after.prove(NODE, SID)).toMatchObject({ complete: false });
    // The same with a byte changed in place.
    await turnOf([piece(`${SID2}.jsonl`, 0, 'abc\n'), seal([`${SID2}.jsonl`, 'abc\n'])], [], 't2');
    fs.writeFileSync(path.join(copyDir(), `${SID2}.jsonl`), 'abd\n');
    expect(await createConversationMirror({ dataDir }).prove(NODE, SID2)).toMatchObject({ complete: false });
    // An untouched copy is proven after the check, and then read at once.
    await turnOf(
      [
        { ch: 'mirror', type: 'reset', file: `${SID}.jsonl` },
        piece(`${SID}.jsonl`, 0, 'z\n'),
        seal([`${SID}.jsonl`, 'z\n']),
      ],
      [`--resume=${SID}`],
      't3',
    );
    const again = createConversationMirror({ dataDir });
    expect((await again.prove(NODE, SID)).complete).toBe(true);
    expect(again.proven(NODE, SID).complete).toBe(true);
  });

  it('N7 — a storage failure turns the session unproven and never throws (a copy that cannot be written)', async () => {
    fs.mkdirSync(copyDir(), { recursive: true });
    fs.chmodSync(copyDir(), 0o500);
    try {
      const turn = mirror.begin(binding('t1'), [], { mirrors: true });
      await turn?.ready;
      expect(() => turn?.onFrame(piece(`${SID}.jsonl`, 0, 'a\n'))).not.toThrow();
      turn?.onFrame(seal([`${SID}.jsonl`, 'a\n']));
      await expect(turn?.end()).resolves.toBeUndefined();
      expect(mirror.proven(NODE, SID).complete).toBe(false);
    } finally {
      fs.chmodSync(copyDir(), 0o700);
    }
  });

  it('N7 — a record that cannot be written at the claim: no throw, the session not proven', async () => {
    await turnOf([piece(`${SID}.jsonl`, 0, 'a\n'), seal([`${SID}.jsonl`, 'a\n'])]);
    const sessions = path.join(dataDir, 'remote-nodes', 'mirror', NODE, 'sessions');
    fs.chmodSync(sessions, 0o500);
    try {
      const turn = mirror.begin(binding('t2'), [`--resume=${SID}`], { mirrors: true });
      await expect(turn?.ready).resolves.toBeUndefined();
      expect(mirror.proven(NODE, SID).complete).toBe(false);
      await turn?.end();
    } finally {
      fs.chmodSync(sessions, 0o700);
    }
    expect(mirror.proven(NODE, SID).complete).toBe(false);
  });

  it('R3 — a record that cannot be written because sessions/ is a link: the clean-up never deletes through it', async () => {
    await turnOf([piece(`${SID}.jsonl`, 0, 'a\n'), seal([`${SID}.jsonl`, 'a\n'])]);
    const nodeDir = path.join(dataDir, 'remote-nodes', 'mirror', NODE);
    const sessions = path.join(nodeDir, 'sessions');
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'rn8-outside-'));
    try {
      fs.writeFileSync(path.join(outside, `${SID}.json`), 'not the mirror’s');
      fs.renameSync(sessions, path.join(nodeDir, 'sessions-moved'));
      fs.symlinkSync(outside, sessions);
      const turn = mirror.begin(binding('t2'), [`--resume=${SID}`], { mirrors: true });
      await turn?.ready;
      await turn?.end();
      expect(fs.readFileSync(path.join(outside, `${SID}.json`), 'utf8')).toBe('not the mirror’s');
      expect(mirror.proven(NODE, SID).complete).toBe(false);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it('R3 — the mirror root itself is checked: a root that is a link is never written through', async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'rn8-outside-root-'));
    try {
      fs.mkdirSync(path.join(dataDir, 'remote-nodes'), { recursive: true });
      fs.symlinkSync(outside, path.join(dataDir, 'remote-nodes', 'mirror'));
      const fresh = createConversationMirror({ dataDir });
      const turn = fresh.begin(binding('t1'), [], { mirrors: true });
      await turn?.ready;
      expect(() => turn?.onFrame(piece(`${SID}.jsonl`, 0, 'a\n'))).not.toThrow();
      turn?.onFrame(seal([`${SID}.jsonl`, 'a\n']));
      await turn?.end();
      expect(fs.readdirSync(outside)).toEqual([]);
      expect(fresh.proven(NODE, SID).complete).toBe(false);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it('R4 — a remote-nodes folder that is a link: nothing is made beyond it (each folder checked before the next is made)', async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'rn8-outside-rn-'));
    try {
      fs.symlinkSync(outside, path.join(dataDir, 'remote-nodes'));
      const fresh = createConversationMirror({ dataDir });
      const turn = fresh.begin(binding('t1'), [], { mirrors: true });
      await turn?.ready;
      turn?.onFrame(piece(`${SID}.jsonl`, 0, 'a\n'));
      turn?.onFrame(seal([`${SID}.jsonl`, 'a\n']));
      await turn?.end();
      expect(fs.readdirSync(outside)).toEqual([]);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it('R4 — a record that is a link is replaced, never read through for its backup', async () => {
    await turnOf([piece(`${SID}.jsonl`, 0, 'a\n'), seal([`${SID}.jsonl`, 'a\n'])]);
    const sessions = path.join(dataDir, 'remote-nodes', 'mirror', NODE, 'sessions');
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'rn8-outside-rec-'));
    try {
      const secret = path.join(outside, 'secret.json');
      fs.writeFileSync(secret, '{"secret":"outside"}');
      fs.rmSync(path.join(sessions, `${SID}.json`), { force: true });
      fs.rmSync(path.join(sessions, `${SID}.json.bak`), { force: true });
      fs.symlinkSync(secret, path.join(sessions, `${SID}.json`));
      const turn = mirror.begin(binding('t2'), [`--resume=${SID}`], { mirrors: true });
      await turn?.ready;
      await turn?.end();
      const bak = path.join(sessions, `${SID}.json.bak`);
      expect(fs.existsSync(bak) ? fs.readFileSync(bak, 'utf8') : '').not.toContain('outside');
      expect(fs.readFileSync(secret, 'utf8')).toBe('{"secret":"outside"}');
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it('N8 — resets count against the file cap: past it the session breaks and no more copies are made', async () => {
    const turn = mirror.begin(binding('t1'), [], { mirrors: true });
    await turn?.ready;
    turn?.onFrame(piece(`${SID}.jsonl`, 0, 'a\n'));
    for (let i = 0; i < 400; i++)
      turn?.onFrame({ ch: 'mirror', type: 'reset', file: `${SID}/subagents/agent-${i}.jsonl` });
    turn?.onFrame(seal([`${SID}.jsonl`, 'a\n']));
    await turn?.end();
    expect(mirror.proven(NODE, SID).complete).toBe(false);
    const made = fs.existsSync(path.join(copyDir(), SID, 'subagents'))
      ? fs.readdirSync(path.join(copyDir(), SID, 'subagents')).length
      : 0;
    expect(made).toBeLessThan(256);
  });

  it('R2 P1 — a seal that does not name the transcript proves nothing and removes nothing', async () => {
    await turnOf([
      piece(`${SID}.jsonl`, 0, 'm\n'),
      piece(`${SID}/subagents/agent-a.jsonl`, 0, 's\n'),
      seal([`${SID}.jsonl`, 'm\n'], [`${SID}/subagents/agent-a.jsonl`, 's\n']),
    ]);
    // The node's transcript went away; it sealed the subagent file only.
    await turnOf([seal([`${SID}/subagents/agent-a.jsonl`, 's\n'])], [`--resume=${SID}`], 't2');
    expect(mirror.proven(NODE, SID)).toMatchObject({ complete: false, reason: expect.stringMatching(/transcript/) });
    expect(fs.readFileSync(path.join(copyDir(), `${SID}.jsonl`), 'utf8')).toBe('m\n');
  });

  it('R2 P2 — an older turn’s first piece after a newer turn resumed, sealed and ended is still refused', async () => {
    const older = mirror.begin(binding('t-old'), [], { mirrors: true });
    await older?.ready;
    const newer = mirror.begin(binding('t-new'), [`--resume=${SID}`], { mirrors: true });
    await newer?.ready;
    newer?.onFrame(piece(`${SID}.jsonl`, 0, 'new\n'));
    newer?.onFrame(seal([`${SID}.jsonl`, 'new\n']));
    await newer?.end();
    expect(mirror.proven(NODE, SID).complete).toBe(true);
    // Only now does the older turn's first piece of SID arrive.
    older?.onFrame({ ch: 'mirror', type: 'reset', file: `${SID}.jsonl` });
    older?.onFrame(piece(`${SID}.jsonl`, 0, 'old\n'));
    older?.onFrame(seal([`${SID}.jsonl`, 'old\n']));
    await older?.end();
    expect(mirror.proven(NODE, SID).complete).toBe(true);
    expect(fs.readFileSync(path.join(copyDir(), `${SID}.jsonl`), 'utf8')).toBe('new\n');
  });

  it('R2 P3 — cutting, dropping and cleaning copies never go through a link: a swapped subagents folder’s target is untouched', async () => {
    await turnOf([
      piece(`${SID}.jsonl`, 0, 'm\n'),
      piece(`${SID}/subagents/agent-a.jsonl`, 0, 's\n'),
      piece(`${SID}/subagents/agent-b.jsonl`, 0, 'b\n'),
      seal(
        [`${SID}.jsonl`, 'm\n'],
        [`${SID}/subagents/agent-a.jsonl`, 's\n'],
        [`${SID}/subagents/agent-b.jsonl`, 'b\n'],
      ),
    ]);
    // The subagents folder becomes a link to a folder holding longer files of the same names.
    const outside = path.join(dataDir, 'outside');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'agent-a.jsonl'), 'outside, longer than the record\n');
    fs.writeFileSync(path.join(outside, 'agent-b.jsonl'), 'outside too\n');
    fs.renameSync(path.join(copyDir(), SID, 'subagents'), path.join(dataDir, 'moved'));
    fs.symlinkSync(outside, path.join(copyDir(), SID, 'subagents'));
    // A resumed turn cuts the copy to its record; its seal names the transcript only (the cleanup would remove the rest).
    await turnOf([seal([`${SID}.jsonl`, 'm\n'])], [`--resume=${SID}`], 't2');
    expect(fs.readFileSync(path.join(outside, 'agent-a.jsonl'), 'utf8')).toBe('outside, longer than the record\n');
    expect(fs.readFileSync(path.join(outside, 'agent-b.jsonl'), 'utf8')).toBe('outside too\n');
    expect(mirror.proven(NODE, SID).complete).toBe(false);
    // A fresh process checking the record does not read through it either.
    expect((await createConversationMirror({ dataDir }).prove(NODE, SID)).complete).toBe(false);
  });
});
