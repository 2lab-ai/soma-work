/**
 * RN-8 (#1539) — a node card's conversation mirrored on the main host, on the turn's data connection: the spawn frame
 * says what the main side holds of the card's session files (`spawn.mirror`, only to an agent that mirrors), and the
 * node streams the bytes its CLI writes (`ch: 'mirror'` — `piece`, `reset`) and, after the CLI exited and before its
 * `exit`, seals them (`seal`: every file as it is now) or says it could not (`lost`). Decoding stays strict and every
 * frame stays under the data connection's limits in UTF-8 bytes.
 */
import { describe, expect, it } from 'vitest';
import {
  agentAtLeast,
  NODE_MIRROR_AGENT_VERSION,
  NODE_PROCESSES_AGENT_VERSION,
  NODE_READS_AGENT_VERSION,
} from '../control-frames';
import {
  decodeFrame,
  encodeFrame,
  type Frame,
  FrameProtocolError,
  isMirrorFile,
  isTurnChannelFrame,
  MAX_FRAME_DATA_BYTES,
  MAX_MIRROR_FILE_BYTES,
  MAX_MIRROR_FILES,
  toWireData,
} from '../frames';

const SID = '0f1e2d3c-4b5a-4968-8776-655443322110';
const HASH = 'ab'.repeat(32);
const spawn = (extra: Record<string, unknown>) =>
  JSON.stringify({ type: 'spawn', cwd: 'card-1', args: [], env: {}, cliVersion: '2.1.321', turnId: 't1', ...extra });

/** The data connection's limit on one received message (`DATA_MAX_PAYLOAD`, .prd/42 §3 C8). */
const DATA_MAX_PAYLOAD = 16 * 1024 * 1024;

describe('RN-8 — the conversation mirror on the wire', () => {
  it('a spawn frame may say what the main side holds of the session files (none, or each with its size and hash)', () => {
    expect(decodeFrame(spawn({ mirror: { held: [] } }))).toMatchObject({ type: 'spawn', mirror: { held: [] } });
    const held = [
      { file: `${SID}.jsonl`, size: 120, sha256: HASH },
      { file: `${SID}/subagents/agent-a1b2.jsonl`, size: 0, sha256: HASH },
      { file: `${SID}/subagents/agent-a1b2.meta.json`, size: 40, sha256: HASH },
    ];
    expect(decodeFrame(spawn({ mirror: { held } }))).toMatchObject({ mirror: { held } });
    // A spawn without it is a turn that is not mirrored (an older main side, or an agent before RN-8): as before.
    expect(decodeFrame(spawn({}))).not.toHaveProperty('mirror');
  });

  it.each([
    ['a file outside a session', { held: [{ file: '../x.jsonl', size: 1, sha256: HASH }] }],
    ['an absolute path', { held: [{ file: `/Users/o/.claude/projects/p/${SID}.jsonl`, size: 1, sha256: HASH }] }],
    ['a file that is not a session file', { held: [{ file: `${SID}/tool-results/x.txt`, size: 1, sha256: HASH }] }],
    ['a session id that is not one', { held: [{ file: 'abc.jsonl', size: 1, sha256: HASH }] }],
    ['a bad hash', { held: [{ file: `${SID}.jsonl`, size: 1, sha256: 'xyz' }] }],
    ['a negative size', { held: [{ file: `${SID}.jsonl`, size: -1, sha256: HASH }] }],
    ['a size over the cap', { held: [{ file: `${SID}.jsonl`, size: MAX_MIRROR_FILE_BYTES + 1, sha256: HASH }] }],
    [
      'the same file twice',
      {
        held: [
          { file: `${SID}.jsonl`, size: 1, sha256: HASH },
          { file: `${SID}.jsonl`, size: 2, sha256: HASH },
        ],
      },
    ],
    ['an extra field', { held: [], dir: '/x' }],
    ['a held entry with an extra field', { held: [{ file: `${SID}.jsonl`, size: 1, sha256: HASH, path: '/x' }] }],
    ['no list', {}],
  ])('a spawn mirror with %s is refused', (_label, mirror) => {
    expect(() => decodeFrame(spawn({ mirror }))).toThrow(FrameProtocolError);
  });

  it('a spawn mirror lists at most the cap of files', () => {
    const held = Array.from({ length: MAX_MIRROR_FILES + 1 }, (_, i) => ({
      file: `${SID}/subagents/agent-${i}.jsonl`,
      size: 1,
      sha256: HASH,
    }));
    expect(() => decodeFrame(spawn({ mirror: { held } }))).toThrow(FrameProtocolError);
    expect(decodeFrame(spawn({ mirror: { held: held.slice(1) } }))).toMatchObject({ type: 'spawn' });
  });

  const frames: Frame[] = [
    { ch: 'mirror', type: 'piece', file: `${SID}.jsonl`, offset: 0, data: toWireData(Buffer.from('{"a":1}\n')) },
    { ch: 'mirror', type: 'piece', file: `${SID}/subagents/agent-x.jsonl`, offset: 12, data: '' },
    { ch: 'mirror', type: 'reset', file: `${SID}.jsonl` },
    {
      ch: 'mirror',
      type: 'seal',
      files: [
        { file: `${SID}.jsonl`, size: 8, sha256: HASH },
        { file: `${SID}/subagents/agent-x.meta.json`, size: 0, sha256: HASH },
      ],
    },
    { ch: 'mirror', type: 'seal', files: [] },
    { ch: 'mirror', type: 'lost', reason: 'the session files passed the cap of one turn' },
  ];

  it.each(frames.map((f) => [`${(f as { type: string }).type}`, f] as const))('round-trips mirror %s', (_l, frame) => {
    expect(decodeFrame(encodeFrame(frame))).toEqual(frame);
    expect(isTurnChannelFrame(frame)).toBe(true);
  });

  it.each([
    ['a piece of an unknown file', { ch: 'mirror', type: 'piece', file: 'x.txt', offset: 0, data: '' }],
    ['a piece at a negative offset', { ch: 'mirror', type: 'piece', file: `${SID}.jsonl`, offset: -1, data: '' }],
    [
      'a piece past the file cap',
      { ch: 'mirror', type: 'piece', file: `${SID}.jsonl`, offset: MAX_MIRROR_FILE_BYTES, data: 'QUFB' },
    ],
    ['a piece that is not base64', { ch: 'mirror', type: 'piece', file: `${SID}.jsonl`, offset: 0, data: '!!' }],
    [
      'a piece over one frame of bytes',
      {
        ch: 'mirror',
        type: 'piece',
        file: `${SID}.jsonl`,
        offset: 0,
        data: toWireData(Buffer.alloc(MAX_FRAME_DATA_BYTES + 1)),
      },
    ],
    ['a reset with an extra field', { ch: 'mirror', type: 'reset', file: `${SID}.jsonl`, offset: 0 }],
    ['a seal without its list', { ch: 'mirror', type: 'seal' }],
    ['a seal of a bad file', { ch: 'mirror', type: 'seal', files: [{ file: 'a', size: 0, sha256: HASH }] }],
    ['a lost without a reason', { ch: 'mirror', type: 'lost' }],
    ['a lost with a long reason', { ch: 'mirror', type: 'lost', reason: 'x'.repeat(1025) }],
    ['an unknown mirror type', { ch: 'mirror', type: 'call', id: 1 }],
  ])('%s is refused', (_label, frame) => {
    expect(() => decodeFrame(JSON.stringify(frame))).toThrow(FrameProtocolError);
  });

  it('(c) the largest frames stay under the data connection’s limit in UTF-8 bytes', () => {
    const piece = encodeFrame({
      ch: 'mirror',
      type: 'piece',
      file: `${SID}/subagents/${'a'.repeat(122)}.meta.json`,
      offset: MAX_MIRROR_FILE_BYTES - MAX_FRAME_DATA_BYTES,
      data: toWireData(Buffer.alloc(MAX_FRAME_DATA_BYTES, 0xff)),
    });
    const files = Array.from({ length: MAX_MIRROR_FILES }, (_, i) => ({
      file: `${SID}/subagents/${String(i).padEnd(122, 'a')}.meta.json`,
      size: MAX_MIRROR_FILE_BYTES,
      sha256: HASH,
    }));
    const seal = encodeFrame({ ch: 'mirror', type: 'seal', files });
    const held = spawn({ mirror: { held: files } });
    for (const text of [piece, seal, held]) {
      expect(Buffer.byteLength(text, 'utf8')).toBeLessThan(DATA_MAX_PAYLOAD);
      expect(() => decodeFrame(text)).not.toThrow();
    }
    // A piece is one data frame's worth: far under the limit, so a frame never waits on another.
    expect(Buffer.byteLength(piece, 'utf8')).toBeLessThan(MAX_FRAME_DATA_BYTES * 2);
  });

  it('session files are a session’s transcript and its subagents’ transcripts and metadata — nothing else', () => {
    for (const ok of [
      `${SID}.jsonl`,
      `${SID}/subagents/agent-a1b2c3.jsonl`,
      `${SID}/subagents/agent-a1b2c3.meta.json`,
      `${SID.toUpperCase()}.jsonl`,
    ]) {
      expect(isMirrorFile(ok), ok).toBe(true);
    }
    for (const bad of [
      '',
      `${SID}`,
      `${SID}.json`,
      `./${SID}.jsonl`,
      `${SID}/subagents/.hidden.jsonl`,
      `${SID}/subagents/../x.jsonl`,
      `${SID}/subagents/a/b.jsonl`,
      `${SID}/other/a.jsonl`,
      `${SID}/subagents/a.jsonl\n`,
      `x${SID}.jsonl`,
    ]) {
      expect(isMirrorFile(bad), JSON.stringify(bad)).toBe(false);
    }
  });

  it('the main side asks only an agent of 0.3.0 on (`agentAtLeast`, by major, minor, patch)', () => {
    expect(NODE_MIRROR_AGENT_VERSION).toBe('0.3.0');
    const mirrors = (version: string | undefined) => agentAtLeast(version ?? '', NODE_MIRROR_AGENT_VERSION);
    for (const current of [NODE_MIRROR_AGENT_VERSION, '0.3.1', '1.0.0', '0.10.0']) {
      expect(mirrors(current), current).toBe(true);
    }
    // 0.1.x and 0.2.x (RN-6's processes, RN-7's read) and a 0.3.0 prerelease decode `spawn.mirror` as a protocol error.
    for (const old of ['0.1.0', '0.1.1', '0.2.0', '0.2.9', '0.3.0-rc.1', '', undefined, 'x', '0.3']) {
      expect(mirrors(old), String(old)).toBe(false);
    }
    // An agent that mirrors also answers every older gate's calls.
    expect(agentAtLeast(NODE_MIRROR_AGENT_VERSION, NODE_READS_AGENT_VERSION)).toBe(true);
    expect(agentAtLeast(NODE_MIRROR_AGENT_VERSION, NODE_PROCESSES_AGENT_VERSION)).toBe(true);
  });
});
