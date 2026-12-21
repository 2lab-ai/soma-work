/**
 * RN-8 (#1539) — the node streams its card's conversation to the main side over the turn's connection: the session
 * files its CLI writes (the transcript and its subagents' transcripts and metadata), found by the session id the CLI
 * itself announces on its stdout, bounded and in order. When the spawn said what the main side holds, the node goes on
 * from there if its file still begins with those bytes and starts again (`reset`) if not. After the CLI exited and
 * before its `exit` goes, the node seals every file as it is now (size and SHA-256) — or says it lost the mirror.
 * A spawn without `mirror` (a main side before RN-8) gets nothing of it.
 *
 * Review R1 of #1627: only the top-level `session_id` of the CLI's own `system` / `result` records names a session
 * (never a nested key a model or a tool wrote), and only in the card's own project folder (the CLI's name for the card
 * folder); a read error other than "not there" loses the mirror instead of sealing a subset; a folder judged once must
 * still be that folder at every open; an empty new file is announced; the sessions the main side holds are sealed too.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { ChannelClose, FrameChannel } from '@soma/remote-node/channel';
import { type Frame, fromWireData, type SpawnFrame, toWireData } from '@soma/remote-node/frames';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cliConfigDir, MIRROR_SESSIONS_MAX, withTurnMirror } from '../turn-mirror';

const SID = '0f1e2d3c-4b5a-4968-8776-655443322110';
const SID2 = '11111111-2222-4333-8444-555555555555';

let root: string;
let config: string;
let workRoot: string;
let project: string;

/** The CLI's name for a folder's project (`projects/<name>`): every character but a letter or a digit is `-`. */
const projectName = (folder: string) => folder.replace(/[^a-zA-Z0-9]/g, '-');

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'turn-mirror-')));
  config = path.join(root, '.claude');
  workRoot = path.join(root, 'work');
  fs.mkdirSync(path.join(workRoot, 'card-1'), { recursive: true });
  project = path.join(config, 'projects', projectName(path.join(workRoot, 'card-1')));
  fs.mkdirSync(project, { recursive: true });
});
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

const sha = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');

/** A stand-in for the agent's channel to the executor: records what goes out, in order. */
function fakeChannel() {
  const sent: Frame[] = [];
  /** Every frame handed over, open or not (the agent's channel keeps its turn's end even when the frame is dropped). */
  const attempted: Frame[] = [];
  const listeners: Array<(frame: Frame) => void> = [];
  const closeListeners: Array<(info: ChannelClose) => void> = [];
  let closed = false;
  let closeReason: string | undefined;
  const state = { backlog: 0, waiting: false };
  const channel: FrameChannel = {
    send(frame) {
      attempted.push(frame);
      if (closed) return false;
      sent.push(frame);
      return true;
    },
    onFrame: (listener) => void listeners.push(listener),
    onClose: (listener) => void closeListeners.push(listener),
    close(reason) {
      if (closed) return;
      closed = true;
      closeReason = reason;
      for (const l of closeListeners) l({ initiatedLocally: true, reason: reason ?? 'closed' });
    },
    get isClosed() {
      return closed;
    },
    get bufferedAmount() {
      return state.backlog;
    },
    get waiting() {
      return state.waiting;
    },
  };
  return {
    channel,
    sent,
    attempted,
    state,
    deliver: (frame: Frame) => {
      for (const l of listeners) l(frame);
    },
    closeReason: () => closeReason,
    closeFromPeer() {
      closed = true;
      for (const l of closeListeners) l({ initiatedLocally: false, reason: 'peer' });
    },
  };
}

function spawnFrame(mirror?: SpawnFrame['mirror']): SpawnFrame {
  return {
    type: 'spawn',
    cwd: 'card-1',
    args: [],
    env: {},
    cliVersion: '2.1.321',
    turnId: 't1',
    ...(mirror ? { mirror } : {}),
  };
}

const stdout = (text: string): Frame => ({ type: 'stdout', data: toWireData(Buffer.from(text)) });
const init = (sid = SID) => stdout(`{"type":"system","subtype":"init","cwd":"/w","session_id":"${sid}","tools":[]}\n`);

/** The executor's side: it got the channel from the wrapper, sees the spawn, and writes stdout and the exit. */
function harness(options: Partial<Parameters<typeof withTurnMirror>[1]> = {}) {
  const inner = fakeChannel();
  const wrapped = withTurnMirror(inner.channel, {
    configDir: config,
    workRoot,
    pollMs: 20,
    finishTimeoutMs: 5_000,
    ...options,
  });
  const seen: Frame[] = [];
  wrapped.onFrame((frame) => seen.push(frame));
  return { inner, wrapped, seen };
}

/** The bytes the main side would hold of `file` after the frames (pieces in order, resets honoured). */
function rebuilt(frames: readonly Frame[], file: string, start: Buffer = Buffer.alloc(0)): Buffer {
  let held = start;
  for (const f of frames) {
    if (!('ch' in f) || f.ch !== 'mirror' || !('file' in f) || f.file !== file) continue;
    if (f.type === 'reset') held = Buffer.alloc(0);
    if (f.type === 'piece') {
      expect(f.offset, `${file} piece in order`).toBe(held.length);
      held = Buffer.concat([held, fromWireData(f.data)]);
    }
  }
  return held;
}

const mirrorFrames = (frames: readonly Frame[]) => frames.filter((f) => 'ch' in f && f.ch === 'mirror');

async function exitAndWait(h: ReturnType<typeof harness>) {
  h.wrapped.send({ type: 'exit', code: 0, signal: null, cleared: true });
  h.wrapped.close('exited');
  for (let i = 0; i < 500 && !h.inner.sent.some((f) => f.type === 'exit'); i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  expect(h.inner.sent.some((f) => f.type === 'exit')).toBe(true);
}

describe('RN-8 — the node mirrors its card’s conversation on the turn’s connection', () => {
  it('the CLI’s config folder: its env’s CLAUDE_CONFIG_DIR when absolute, else ~/.claude of its HOME', () => {
    expect(cliConfigDir({ HOME: '/Users/o', CLAUDE_CONFIG_DIR: '/Users/o/cfg' })).toBe('/Users/o/cfg');
    expect(cliConfigDir({ HOME: '/Users/o', CLAUDE_CONFIG_DIR: 'rel' })).toBe('/Users/o/.claude');
    expect(cliConfigDir({ HOME: '/Users/o' })).toBe('/Users/o/.claude');
    expect(cliConfigDir({})).toBeUndefined();
  });

  it('a spawn without `mirror` (a main side before RN-8): no mirror frame, the exit goes at once', async () => {
    fs.writeFileSync(path.join(project, `${SID}.jsonl`), '{"a":1}\n');
    const h = harness();
    h.inner.deliver(spawnFrame());
    h.wrapped.send(init());
    h.wrapped.send({ type: 'exit', code: 0, signal: null, cleared: true });
    h.wrapped.close('exited');
    expect(h.inner.sent.map((f) => f.type)).toEqual(['stdout', 'exit']);
    expect(h.inner.closeReason()).toBe('exited');
    expect(h.seen.map((f) => f.type)).toEqual(['spawn']);
  });

  it('streams the session the CLI announced, byte for byte, then seals it — before the exit and the close', async () => {
    const text = `${'{"type":"user","uuid":"u1"}\n'.repeat(4000)}{"type":"assistant","uuid":"a1","x":"é"}\n`;
    fs.writeFileSync(path.join(project, `${SID}.jsonl`), text);
    // Another session in the same folder: never announced, never sent.
    fs.writeFileSync(path.join(project, `${SID2}.jsonl`), 'other\n');
    const h = harness();
    h.inner.deliver(spawnFrame({ held: [] }));
    h.wrapped.send(init());
    await exitAndWait(h);
    const out = h.inner.sent;
    const bytes = rebuilt(out, `${SID}.jsonl`);
    expect(bytes.equals(Buffer.from(text))).toBe(true);
    const seal = out.find((f) => 'ch' in f && f.ch === 'mirror' && f.type === 'seal');
    expect(seal).toEqual({
      ch: 'mirror',
      type: 'seal',
      files: [{ file: `${SID}.jsonl`, size: Buffer.byteLength(text), sha256: sha(text) }],
    });
    const types = out.map((f) => ('ch' in f ? `${f.ch}.${f.type}` : f.type));
    expect(types.indexOf('mirror.seal')).toBeLessThan(types.indexOf('exit'));
    expect(types.lastIndexOf('mirror.piece')).toBeLessThan(types.indexOf('mirror.seal'));
    expect(h.inner.closeReason()).toBe('exited');
    expect(out.some((f) => 'file' in f && String(f.file).startsWith(SID2))).toBe(false);
    // Each piece is at most one frame of bytes.
    for (const f of mirrorFrames(out))
      if (f.type === 'piece') expect(fromWireData(f.data).length).toBeLessThanOrEqual(65_536);
  });

  it('the subagents’ transcripts and metadata go too; nothing else of the session folder', async () => {
    fs.writeFileSync(path.join(project, `${SID}.jsonl`), 'main\n');
    const sub = path.join(project, SID, 'subagents');
    fs.mkdirSync(sub, { recursive: true });
    fs.writeFileSync(path.join(sub, 'agent-a1.jsonl'), 'sub\n');
    fs.writeFileSync(path.join(sub, 'agent-a1.meta.json'), '{"agentType":"x"}');
    fs.writeFileSync(path.join(sub, 'notes.txt'), 'not a session file');
    fs.mkdirSync(path.join(project, SID, 'tool-results'));
    fs.writeFileSync(path.join(project, SID, 'tool-results', 'r.txt'), 'big output');
    const h = harness();
    h.inner.deliver(spawnFrame({ held: [] }));
    h.wrapped.send(init());
    await exitAndWait(h);
    const seal = h.inner.sent.find((f) => 'ch' in f && f.ch === 'mirror' && f.type === 'seal') as Extract<
      Frame,
      { type: 'seal' }
    >;
    expect(seal.files.map((f) => f.file).sort()).toEqual(
      [`${SID}.jsonl`, `${SID}/subagents/agent-a1.jsonl`, `${SID}/subagents/agent-a1.meta.json`].sort(),
    );
    expect(rebuilt(h.inner.sent, `${SID}/subagents/agent-a1.jsonl`).toString()).toBe('sub\n');
  });

  it('a subagent file that is a link: the mirror is lost (nothing of the link’s target goes, nothing is sealed)', async () => {
    fs.writeFileSync(path.join(project, `${SID}.jsonl`), 'main\n');
    const sub = path.join(project, SID, 'subagents');
    fs.mkdirSync(sub, { recursive: true });
    const outside = path.join(root, 'secret.jsonl');
    fs.writeFileSync(outside, 'secret\n');
    fs.symlinkSync(outside, path.join(sub, 'agent-link.jsonl'));
    const h = harness();
    h.inner.deliver(spawnFrame({ held: [] }));
    h.wrapped.send(init());
    await exitAndWait(h);
    expect(mirrorFrames(h.inner.sent).some((f) => f.type === 'seal')).toBe(false);
    expect(mirrorFrames(h.inner.sent).at(-1)).toMatchObject({ type: 'lost' });
    expect(JSON.stringify(h.inner.sent)).not.toContain(toWireData(Buffer.from('secret\n')));
  });

  it('a FIFO among the subagent files is never opened to wait on: the mirror is lost at once, not sealed', async () => {
    fs.writeFileSync(path.join(project, `${SID}.jsonl`), 'main\n');
    const sub = path.join(project, SID, 'subagents');
    fs.mkdirSync(sub, { recursive: true });
    execFileSync('/usr/bin/mkfifo', [path.join(sub, 'agent-fifo.jsonl')], { timeout: 5_000 });
    const h = harness();
    h.inner.deliver(spawnFrame({ held: [] }));
    h.wrapped.send(init());
    const started = Date.now();
    await exitAndWait(h);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(mirrorFrames(h.inner.sent).some((f) => f.type === 'seal')).toBe(false);
    expect(mirrorFrames(h.inner.sent).at(-1)).toMatchObject({ type: 'lost' });
  });

  it('a transcript that is a link is not mirrored: the mirror is lost, nothing of it goes', async () => {
    const outside = path.join(root, 'elsewhere.jsonl');
    fs.writeFileSync(outside, 'x\n');
    fs.symlinkSync(outside, path.join(project, `${SID}.jsonl`));
    const h = harness();
    h.inner.deliver(spawnFrame({ held: [] }));
    h.wrapped.send(init());
    await exitAndWait(h);
    expect(mirrorFrames(h.inner.sent).some((f) => f.type === 'piece' || f.type === 'seal')).toBe(false);
    expect(mirrorFrames(h.inner.sent).at(-1)).toMatchObject({ type: 'lost' });
  });

  it('N1 — a session announced by a nested key (a tool’s input) or by a record that is not the CLI’s own is not taken', async () => {
    fs.writeFileSync(path.join(project, `${SID}.jsonl`), 'mine\n');
    fs.writeFileSync(path.join(project, `${SID2}.jsonl`), 'not mine\n');
    const h = harness();
    h.inner.deliver(spawnFrame({ held: [] }));
    // A tool_use whose input names another session, as the model wrote it — plain JSON, nothing escaped.
    h.wrapped.send(
      stdout(
        `{"type":"assistant","message":{"content":[{"type":"tool_use","id":"t1","name":"x","input":{"session_id":"${SID2}"}}]},"session_id":"${SID2}"}\n`,
      ),
    );
    h.wrapped.send(stdout(`{"type":"user","tool_use_result":{"session_id":"${SID2}"},"session_id":"${SID2}"}\n`));
    h.wrapped.send(init());
    await exitAndWait(h);
    const seal = mirrorFrames(h.inner.sent).find((f) => f.type === 'seal') as Extract<Frame, { type: 'seal' }>;
    expect(seal.files.map((f) => f.file)).toEqual([`${SID}.jsonl`]);
    expect(h.inner.sent.some((f) => 'file' in f && String(f.file).startsWith(SID2))).toBe(false);
  });

  it('N1 — the session’s file in another project folder (not the card’s) is not read: nothing of it, nothing sealed of it', async () => {
    const other = path.join(config, 'projects', '-somewhere-else');
    fs.mkdirSync(other, { recursive: true });
    fs.writeFileSync(path.join(other, `${SID}.jsonl`), 'elsewhere\n');
    const h = harness();
    h.inner.deliver(spawnFrame({ held: [] }));
    h.wrapped.send(init());
    await exitAndWait(h);
    // Nothing of it read; and a session whose transcript is not in the card's folder proves nothing (R2 P1): lost.
    expect(mirrorFrames(h.inner.sent)).toEqual([{ ch: 'mirror', type: 'lost', reason: expect.any(String) }]);
  });

  it('R2 P1 — a session whose transcript is gone but whose subagent files remain: lost, never a seal of the subagents', async () => {
    const sub = path.join(project, SID, 'subagents');
    fs.mkdirSync(sub, { recursive: true });
    fs.writeFileSync(path.join(sub, 'agent-a.jsonl'), 'a\n');
    const h = harness();
    h.inner.deliver(spawnFrame({ held: [] }));
    h.wrapped.send(init());
    await exitAndWait(h);
    expect(mirrorFrames(h.inner.sent).some((f) => f.type === 'seal')).toBe(false);
    expect(mirrorFrames(h.inner.sent).at(-1)).toMatchObject({ type: 'lost' });
  });

  it('N2 — a subagent folder that cannot be listed (not “not there”): lost, never a seal of a subset', async () => {
    fs.writeFileSync(path.join(project, `${SID}.jsonl`), 'main\n');
    const sub = path.join(project, SID, 'subagents');
    fs.mkdirSync(sub, { recursive: true });
    fs.writeFileSync(path.join(sub, 'agent-a.jsonl'), 'a\n');
    fs.chmodSync(sub, 0o000);
    const h = harness();
    h.inner.deliver(spawnFrame({ held: [] }));
    h.wrapped.send(init());
    try {
      await exitAndWait(h);
    } finally {
      fs.chmodSync(sub, 0o700);
    }
    expect(mirrorFrames(h.inner.sent).some((f) => f.type === 'seal')).toBe(false);
    expect(mirrorFrames(h.inner.sent).at(-1)).toMatchObject({ type: 'lost' });
  });

  it('N2 — a session the main side holds is sealed too, even when the CLI never announced it (it forked)', async () => {
    const text = '{"n":1}\n';
    fs.writeFileSync(path.join(project, `${SID2}.jsonl`), text);
    fs.writeFileSync(path.join(project, `${SID}.jsonl`), 'fork\n');
    const h = harness();
    h.inner.deliver(spawnFrame({ held: [{ file: `${SID2}.jsonl`, size: text.length, sha256: sha(text) }] }));
    h.wrapped.send(init(SID));
    await exitAndWait(h);
    const seal = mirrorFrames(h.inner.sent).find((f) => f.type === 'seal') as Extract<Frame, { type: 'seal' }>;
    expect(seal.files).toEqual(
      expect.arrayContaining([
        { file: `${SID2}.jsonl`, size: text.length, sha256: sha(text) },
        { file: `${SID}.jsonl`, size: 5, sha256: sha('fork\n') },
      ]),
    );
    // Nothing of the held session needed sending: it was the same.
    expect(
      h.inner.sent.some((f) => 'ch' in f && f.ch === 'mirror' && f.type === 'piece' && f.file === `${SID2}.jsonl`),
    ).toBe(false);
  });

  it('N4 — the card’s project folder swapped for a link between two looks: lost', async () => {
    const file = path.join(project, `${SID}.jsonl`);
    fs.writeFileSync(file, 'first\n');
    const h = harness();
    h.inner.deliver(spawnFrame({ held: [] }));
    h.wrapped.send(init());
    for (let i = 0; i < 300 && rebuilt(h.inner.sent, `${SID}.jsonl`).length === 0; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    // Another folder with a session file of the same name, put where the project folder was.
    const decoy = path.join(root, 'decoy');
    fs.mkdirSync(decoy);
    fs.writeFileSync(path.join(decoy, `${SID}.jsonl`), 'first\nsecret\n');
    fs.renameSync(project, path.join(root, 'moved'));
    fs.symlinkSync(decoy, project);
    await exitAndWait(h);
    expect(mirrorFrames(h.inner.sent).some((f) => f.type === 'seal')).toBe(false);
    expect(mirrorFrames(h.inner.sent).at(-1)).toMatchObject({ type: 'lost' });
    expect(rebuilt(h.inner.sent, `${SID}.jsonl`).toString()).toBe('first\n');
  });

  it('an empty new file is announced (a piece of no bytes) before the seal names it', async () => {
    fs.writeFileSync(path.join(project, `${SID}.jsonl`), 'main\n');
    const sub = path.join(project, SID, 'subagents');
    fs.mkdirSync(sub, { recursive: true });
    fs.writeFileSync(path.join(sub, 'agent-e.jsonl'), '');
    const h = harness();
    h.inner.deliver(spawnFrame({ held: [] }));
    h.wrapped.send(init());
    await exitAndWait(h);
    const frames = mirrorFrames(h.inner.sent);
    const empty = frames.findIndex((f) => f.type === 'piece' && f.file === `${SID}/subagents/agent-e.jsonl`);
    expect(empty).toBeGreaterThanOrEqual(0);
    expect(frames[empty]).toMatchObject({ offset: 0, data: '' });
    expect(empty).toBeLessThan(frames.findIndex((f) => f.type === 'seal'));
  });

  it('a connection that stays blocked: lost within the finish deadline, then the exit and close — no seal, no piece after', async () => {
    fs.writeFileSync(path.join(project, `${SID}.jsonl`), 'b'.repeat(200_000));
    const h = harness({ backlogBytes: 1_000, finishTimeoutMs: 300 });
    h.inner.state.backlog = 10_000;
    h.inner.deliver(spawnFrame({ held: [] }));
    h.wrapped.send(init());
    const started = Date.now();
    await exitAndWait(h);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(h.inner.closeReason()).toBe('exited');
    const before = mirrorFrames(h.inner.sent).length;
    expect(mirrorFrames(h.inner.sent).some((f) => f.type === 'seal')).toBe(false);
    expect(mirrorFrames(h.inner.sent).at(-1)).toMatchObject({ type: 'lost' });
    h.inner.state.backlog = 0;
    await new Promise((r) => setTimeout(r, 200));
    expect(mirrorFrames(h.inner.attempted).length).toBe(before);
  });

  // RN-10b (review round 1 of #1679, G9) — a turn link waiting for its connection holds a replay backlog for the
  // window: the finish deadline does not run meanwhile, so the mirror seals once the connection is back.
  it('the finish deadline does not run while the link waits for its connection: sealed once it is back', async () => {
    fs.writeFileSync(path.join(project, `${SID}.jsonl`), 'c'.repeat(200_000));
    const h = harness({ backlogBytes: 1_000, finishTimeoutMs: 300 });
    h.inner.state.backlog = 10_000;
    h.inner.state.waiting = true;
    h.inner.deliver(spawnFrame({ held: [] }));
    h.wrapped.send(init());
    h.wrapped.send({ type: 'exit', code: 0, signal: null, cleared: true });
    await new Promise((r) => setTimeout(r, 800));
    expect(mirrorFrames(h.inner.sent).some((f) => f.type === 'lost')).toBe(false);
    h.inner.state.waiting = false;
    h.inner.state.backlog = 0;
    for (let i = 0; i < 300 && !h.inner.sent.some((f) => f.type === 'exit'); i++)
      await new Promise((r) => setTimeout(r, 10));
    expect(mirrorFrames(h.inner.sent).some((f) => f.type === 'seal')).toBe(true);
  });

  it('what the main side holds: the node goes on from there when its file still begins with it', async () => {
    const before = '{"n":1}\n{"n":2}\n';
    const after = '{"n":3}\n';
    fs.writeFileSync(path.join(project, `${SID}.jsonl`), before + after);
    const h = harness();
    h.inner.deliver(
      spawnFrame({ held: [{ file: `${SID}.jsonl`, size: Buffer.byteLength(before), sha256: sha(before) }] }),
    );
    h.wrapped.send(init());
    await exitAndWait(h);
    const frames = mirrorFrames(h.inner.sent);
    expect(frames.some((f) => f.type === 'reset')).toBe(false);
    const pieces = frames.filter((f) => f.type === 'piece');
    expect(pieces[0]).toMatchObject({ offset: Buffer.byteLength(before) });
    expect(rebuilt(h.inner.sent, `${SID}.jsonl`, Buffer.from(before)).toString()).toBe(before + after);
  });

  it.each([
    ['its file no longer begins with it', '{"n":1}\n{"N":2}\n{"n":3}\n', '{"n":1}\n{"n":2}\n'],
    ['its file is shorter', '{"n":1}\n', '{"n":1}\n{"n":2}\n'],
  ])('what the main side holds when %s: reset, then from 0', async (_label, onNode, held) => {
    fs.writeFileSync(path.join(project, `${SID}.jsonl`), onNode);
    const h = harness();
    h.inner.deliver(spawnFrame({ held: [{ file: `${SID}.jsonl`, size: Buffer.byteLength(held), sha256: sha(held) }] }));
    h.wrapped.send(init());
    await exitAndWait(h);
    const frames = mirrorFrames(h.inner.sent);
    expect(frames[0]).toEqual({ ch: 'mirror', type: 'reset', file: `${SID}.jsonl` });
    expect(rebuilt(h.inner.sent, `${SID}.jsonl`, Buffer.from(held)).toString()).toBe(onNode);
  });

  it('real time: lines the CLI writes while it runs reach the main side before the turn ends, in order', async () => {
    const file = path.join(project, `${SID}.jsonl`);
    fs.writeFileSync(file, '{"n":0}\n');
    const h = harness();
    h.inner.deliver(spawnFrame({ held: [] }));
    h.wrapped.send(init());
    for (let n = 1; n <= 5; n++) {
      fs.appendFileSync(file, `{"n":${n}}\n`);
      const want = fs.readFileSync(file);
      for (let i = 0; i < 300 && !rebuilt(h.inner.sent, `${SID}.jsonl`).equals(want); i++) {
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(rebuilt(h.inner.sent, `${SID}.jsonl`).equals(want), `line ${n} mirrored while running`).toBe(true);
    }
    expect(h.inner.sent.some((f) => f.type === 'exit')).toBe(false);
    await exitAndWait(h);
  });

  it('a file the CLI rewrites shorter during the turn: reset, and the main side gets it again whole', async () => {
    const file = path.join(project, `${SID}.jsonl`);
    fs.writeFileSync(file, '{"long":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}\n');
    const h = harness();
    h.inner.deliver(spawnFrame({ held: [] }));
    h.wrapped.send(init());
    for (let i = 0; i < 300 && rebuilt(h.inner.sent, `${SID}.jsonl`).length === 0; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    fs.writeFileSync(file, '{"s":1}\n');
    await exitAndWait(h);
    expect(rebuilt(h.inner.sent, `${SID}.jsonl`).toString()).toBe('{"s":1}\n');
    expect(mirrorFrames(h.inner.sent).some((f) => f.type === 'reset')).toBe(true);
  });

  it('a busy connection: nothing more is queued while its backlog is over the bound; it goes once it drains', async () => {
    const file = path.join(project, `${SID}.jsonl`);
    fs.writeFileSync(file, 'x'.repeat(10_000));
    const h = harness({ backlogBytes: 1_000 });
    h.inner.state.backlog = 5_000;
    h.inner.deliver(spawnFrame({ held: [] }));
    h.wrapped.send(init());
    await new Promise((r) => setTimeout(r, 150));
    expect(mirrorFrames(h.inner.sent)).toEqual([]);
    h.inner.state.backlog = 0;
    await exitAndWait(h);
    expect(rebuilt(h.inner.sent, `${SID}.jsonl`).length).toBe(10_000);
  });

  it('past the cap of one turn: the mirror is lost (said so), nothing is sealed', async () => {
    fs.writeFileSync(path.join(project, `${SID}.jsonl`), 'y'.repeat(200_000));
    const h = harness({ turnBytes: 100_000 });
    h.inner.deliver(spawnFrame({ held: [] }));
    h.wrapped.send(init());
    await exitAndWait(h);
    const frames = mirrorFrames(h.inner.sent);
    expect(frames.some((f) => f.type === 'seal')).toBe(false);
    expect(frames.at(-1)).toMatchObject({ type: 'lost' });
  });

  it('no config folder on this node: the mirror is lost, the turn goes on', async () => {
    const h = harness({ configDir: undefined });
    h.inner.deliver(spawnFrame({ held: [] }));
    h.wrapped.send(init());
    await exitAndWait(h);
    expect(mirrorFrames(h.inner.sent)).toEqual([{ ch: 'mirror', type: 'lost', reason: expect.any(String) }]);
  });

  it('only the session ids the CLI writes as its own: an escaped one inside a message is not taken', async () => {
    fs.writeFileSync(path.join(project, `${SID}.jsonl`), 'mine\n');
    fs.writeFileSync(path.join(project, `${SID2}.jsonl`), 'not mine\n');
    const h = harness();
    h.inner.deliver(spawnFrame({ held: [] }));
    h.wrapped.send(
      stdout(`{"type":"system","subtype":"init","message":"{\\"session_id\\":\\"${SID2}\\"}","session_id":"${SID}"}\n`),
    );
    await exitAndWait(h);
    const seal = mirrorFrames(h.inner.sent).find((f) => f.type === 'seal') as Extract<Frame, { type: 'seal' }>;
    expect(seal.files.map((f) => f.file)).toEqual([`${SID}.jsonl`]);
  });

  it('a session id split across two stdout frames is still found', async () => {
    fs.writeFileSync(path.join(project, `${SID}.jsonl`), 'split\n');
    const h = harness();
    h.inner.deliver(spawnFrame({ held: [] }));
    const line = `{"type":"system","subtype":"init","session_id":"${SID}"}\n`;
    h.wrapped.send(stdout(line.slice(0, 40)));
    h.wrapped.send(stdout(line.slice(40)));
    await exitAndWait(h);
    expect(rebuilt(h.inner.sent, `${SID}.jsonl`).toString()).toBe('split\n');
  });

  it(`at most ${MIRROR_SESSIONS_MAX} sessions in one turn`, async () => {
    const sids = Array.from(
      { length: MIRROR_SESSIONS_MAX + 2 },
      (_, i) => `${String(i).padStart(8, '0')}-2222-4333-8444-555555555555`,
    );
    for (const sid of sids) fs.writeFileSync(path.join(project, `${sid}.jsonl`), `${sid}\n`);
    const h = harness();
    h.inner.deliver(spawnFrame({ held: [] }));
    for (const sid of sids) h.wrapped.send(init(sid));
    await exitAndWait(h);
    const seal = mirrorFrames(h.inner.sent).find((f) => f.type === 'seal') as Extract<Frame, { type: 'seal' }>;
    expect(seal.files.length).toBe(MIRROR_SESSIONS_MAX);
  });

  it('the connection closes while the node seals: the exit still reaches the agent (its turn end is kept)', async () => {
    fs.writeFileSync(path.join(project, `${SID}.jsonl`), 'z'.repeat(1_000));
    const h = harness();
    h.inner.deliver(spawnFrame({ held: [] }));
    h.wrapped.send(init());
    h.inner.closeFromPeer();
    h.wrapped.send({ type: 'exit', code: 0, signal: null, cleared: true });
    for (let i = 0; i < 200 && !h.inner.attempted.some((f) => f.type === 'exit'); i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    // Dropped on the closed connection, but handed over: the agent's channel records the turn's end on it.
    expect(h.inner.attempted.some((f) => f.type === 'exit')).toBe(true);
    expect(h.inner.sent.some((f) => f.type === 'exit')).toBe(false);
  });
});
