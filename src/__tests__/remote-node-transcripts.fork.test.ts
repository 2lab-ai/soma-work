/**
 * RN-8b (#1626, A50 · V8.1) — the summary fork of a node card runs on the main host, from its node's proven mirror
 * (decision recorded in `.prd/41` §RN-8b: a tool-less one-shot over the conversation — no node, no wire, works with the
 * node offline). The proven bytes of the card's transcript are copied into a fresh CLI config folder of their own, under
 * the project folder of a fresh cwd, so the CLI's `resume` + `forkSession` finds them there and writes its fork there —
 * never into the mirror (whose proof is its exact files) and never this host's own CLI folder.
 * - a main card, or a node card on a host with no mirror: `main` — the fork runs as before;
 * - a copy not proven (after a restart: checked first) or one that no longer holds the proven bytes: `unproven`.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { findTranscriptPath } from '@soma/slack/pipeline/transcript-sanitizer';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type NodeCardMirror, nodeCardForkSource, setNodeCardMirror } from '../remote-node-transcripts';

const SID = '0f1e2d3c-4b5a-4968-8776-655443322110';
const TEXT = '{"type":"user","uuid":"u1"}\n{"type":"assistant","uuid":"a1"}\n';
const NODE_CARD = { sessionId: SID, nodePlacement: { nodeId: 'node_a', workDir: '/Users/o/w/c' } };

let mirrorDir: string;
let stageRoot: string;

function mirrorOf(
  sync: ReturnType<NodeCardMirror['proven']>,
  checked: ReturnType<NodeCardMirror['proven']> = sync,
): NodeCardMirror {
  return { proven: () => sync, prove: async () => checked, onSettled: () => undefined };
}
const proven = (size = Buffer.byteLength(TEXT)) =>
  ({ complete: true, configDir: mirrorDir, files: new Map([[`${SID}.jsonl`, { size, start: 's1' }]]) }) as const;

beforeEach(() => {
  mirrorDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rn8b-fork-mirror-'));
  stageRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rn8b-fork-stage-'));
  fs.mkdirSync(path.join(mirrorDir, 'projects', 'node'), { recursive: true });
  // The node wrote on after the seal: what is past the proven size is not the proven copy's.
  fs.writeFileSync(path.join(mirrorDir, 'projects', 'node', `${SID}.jsonl`), `${TEXT}{"type":"user","uuid":"late"}\n`);
});
afterEach(() => {
  setNodeCardMirror(undefined);
  fs.rmSync(mirrorDir, { recursive: true, force: true });
  fs.rmSync(stageRoot, { recursive: true, force: true });
});

describe('the summary fork of a node card (RN-8b)', () => {
  it('a main card, or a node card with no mirror on this host: the fork runs as before', async () => {
    expect(await nodeCardForkSource({ sessionId: SID }, { stageRoot })).toEqual({ kind: 'main' });
    expect(await nodeCardForkSource(NODE_CARD, { stageRoot })).toEqual({ kind: 'main' });
    expect(fs.readdirSync(stageRoot)).toEqual([]);
  });

  it('a proven copy after a main restart: staged on its own — exactly the proven bytes, found by its cwd — and dropped', async () => {
    setNodeCardMirror(mirrorOf({ complete: false, reason: 'the copy is not checked yet' }, proven()));
    const source = await nodeCardForkSource(NODE_CARD, { stageRoot });
    expect(source.kind).toBe('staged');
    if (source.kind !== 'staged') throw new Error('not staged');
    expect(source.configDir.startsWith(stageRoot)).toBe(true);
    expect(fs.statSync(source.cwd).isDirectory()).toBe(true);
    const staged = findTranscriptPath(SID, source.configDir) as string;
    expect(fs.readFileSync(staged, 'utf8')).toBe(TEXT);
    // The CLI looks for a resumed session under the project folder of its (real) cwd.
    expect(path.basename(path.dirname(staged))).toBe(fs.realpathSync(source.cwd).replace(/[^a-zA-Z0-9]/g, '-'));
    expect((fs.statSync(path.dirname(source.configDir)).mode & 0o077) === 0).toBe(true);
    // The mirror is untouched.
    expect(fs.readdirSync(path.join(mirrorDir, 'projects', 'node'))).toEqual([`${SID}.jsonl`]);
    source.release();
    expect(fs.readdirSync(stageRoot)).toEqual([]);
  });

  it('a copy not proven: never staged, with the mirror’s reason', async () => {
    setNodeCardMirror(mirrorOf({ complete: false, reason: 'a turn of this card is running' }));
    expect(await nodeCardForkSource(NODE_CARD, { stageRoot })).toEqual({
      kind: 'unproven',
      reason: 'a turn of this card is running',
    });
    expect(fs.readdirSync(stageRoot)).toEqual([]);
  });

  it('a copy shorter than what was proven (it changed): not staged — fail closed, nothing left behind', async () => {
    setNodeCardMirror(mirrorOf(proven(10_000)));
    expect(await nodeCardForkSource(NODE_CARD, { stageRoot })).toMatchObject({ kind: 'unproven' });
    expect(fs.readdirSync(stageRoot)).toEqual([]);
  });

  // Review R1 of #1680 (K1) — the copy is checked against the proof once it is staged: started again meanwhile → no fork.
  it('a copy started again while it was staged: not staged, with the reason — nothing left behind', async () => {
    let calls = 0;
    setNodeCardMirror({
      proven: () => proven(),
      prove: async () =>
        ++calls === 1
          ? proven()
          : {
              complete: true,
              configDir: mirrorDir,
              files: new Map([[`${SID}.jsonl`, { size: Buffer.byteLength(TEXT), start: 's2' }]]),
            },
      onSettled: () => undefined,
    });
    expect(await nodeCardForkSource(NODE_CARD, { stageRoot })).toEqual({
      kind: 'unproven',
      reason: 'the copy changed while it was read',
    });
    expect(fs.readdirSync(stageRoot)).toEqual([]);
  });

  it('a link in place of the copy is not followed', async () => {
    const file = path.join(mirrorDir, 'projects', 'node', `${SID}.jsonl`);
    const elsewhere = path.join(mirrorDir, 'elsewhere.jsonl');
    fs.writeFileSync(elsewhere, TEXT);
    fs.rmSync(file);
    fs.symlinkSync(elsewhere, file);
    setNodeCardMirror(mirrorOf(proven()));
    expect(await nodeCardForkSource(NODE_CARD, { stageRoot })).toMatchObject({ kind: 'unproven' });
    expect(fs.readdirSync(stageRoot)).toEqual([]);
  });
});
