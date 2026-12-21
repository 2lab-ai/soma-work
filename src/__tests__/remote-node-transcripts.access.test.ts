/**
 * RN-8b (#1626, A50 · V8.1) — what a feature that reads a card's conversation (rewind, restore, the summary fork) may
 * read, decided once, after the mirror checked its record (a main restart's copy is checked before it is read):
 *
 * - a main card: this host's own CLI folder, as always;
 * - a node card on a host with no mirror (a remote-node switch off): `unsupported` — the feature answers as before RN-8b;
 * - a node card whose copy is not proven: `unproven`, with the mirror's reason — never read, never a success;
 * - a node card whose copy is proven: its transcript only, and no byte past the proven size.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  cardTranscriptAccess,
  mirrorUnprovenText,
  NODE_CARD_MIRROR_UNPROVEN_TEXT,
  type NodeCardMirror,
  NodeCardMirrorUnprovenError,
  nodeCardMirrorInstalled,
  setNodeCardMirror,
} from '../remote-node-transcripts';

const SID = '0f1e2d3c-4b5a-4968-8776-655443322110';
const OTHER = '11111111-2222-4333-8444-555555555555';
const UUID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const NODE_CARD = { sessionId: SID, nodePlacement: { nodeId: 'node_a', workDir: '/Users/o/w/c' } };
const FILES = new Map([[`${SID}.jsonl`, { size: 120, start: 's1' }]]);

/** A stand-in mirror: `sync` until the record is checked (`prove`), then what the check found — as the real one. */
function stub(
  sync: ReturnType<NodeCardMirror['proven']>,
  checked: ReturnType<NodeCardMirror['proven']> = sync,
): NodeCardMirror & { prove: ReturnType<typeof vi.fn> } {
  let now = sync;
  return {
    proven: vi.fn(() => now),
    prove: vi.fn(async () => {
      now = checked;
      return checked;
    }),
    onSettled: vi.fn(),
  };
}

const read = vi.fn((sid: string, configDir?: string, limit?: number) => `${sid}@${configDir ?? 'main'}:${limit}`);

afterEach(() => {
  setNodeCardMirror(undefined);
  read.mockClear();
});

describe('RN-8b — the transcript access of a feature that reads a card’s conversation', () => {
  it('a main card: this host’s own folder, mirror or not', async () => {
    const access = await cardTranscriptAccess({ sessionId: SID }, read);
    expect(access.kind).toBe('readable');
    if (access.kind !== 'readable') throw new Error('not readable');
    expect(access.read(SID)).toBe(`${SID}@main:undefined`);
    setNodeCardMirror(stub({ complete: true, configDir: '/m', files: FILES }));
    expect((await cardTranscriptAccess({ sessionId: SID }, read)).kind).toBe('readable');
  });

  it('a node card with no mirror on this host (a switch off): unsupported — nothing is read', async () => {
    expect(nodeCardMirrorInstalled()).toBe(false);
    expect(await cardTranscriptAccess(NODE_CARD, read)).toEqual({ kind: 'unsupported' });
    expect(read).not.toHaveBeenCalled();
  });

  it('a node card whose copy is not proven: unproven, with the mirror’s reason — nothing is read', async () => {
    setNodeCardMirror(stub({ complete: false, reason: 'a turn of this card is running' }));
    expect(nodeCardMirrorInstalled()).toBe(true);
    expect(await cardTranscriptAccess(NODE_CARD, read)).toEqual({
      kind: 'unproven',
      reason: 'a turn of this card is running',
    });
    // No conversation yet: unproven too.
    expect(await cardTranscriptAccess({ nodePlacement: NODE_CARD.nodePlacement }, read)).toMatchObject({
      kind: 'unproven',
    });
    expect(read).not.toHaveBeenCalled();
  });

  it('after a main restart: the copy is checked before it is read (the in-process check alone says “not yet”)', async () => {
    const mirror = stub(
      { complete: false, reason: 'the copy is not checked yet' },
      { complete: true, configDir: '/data/mirror/node_a', files: FILES },
    );
    setNodeCardMirror(mirror);
    const access = await cardTranscriptAccess({ ...NODE_CARD, contextAnchor: `${SID}~0~${UUID}` }, read);
    expect(mirror.prove).toHaveBeenCalledWith('node_a', SID, UUID);
    expect(access.kind).toBe('readable');
    if (access.kind !== 'readable') throw new Error('not readable');
    // The card's transcript, no byte past what was proven; another session of the node is not this card's.
    expect(access.read(SID)).toBe(`${SID}@/data/mirror/node_a:120`);
    expect(access.read(OTHER)).toBeUndefined();
    expect(read).toHaveBeenCalledTimes(1);
  });

  // Review R1 of #1680 (K1) — the read is checked against the proof right after it: a copy started again (a new
  // `start`), shorter than proven, or no longer proven gives no bytes but the mirror's reason.
  it.each([
    [
      'started again',
      { complete: true, configDir: '/m', files: new Map([[`${SID}.jsonl`, { size: 120, start: 's2' }]]) },
      'the copy changed while it was read',
    ],
    [
      'shorter',
      { complete: true, configDir: '/m', files: new Map([[`${SID}.jsonl`, { size: 60, start: 's1' }]]) },
      'the copy changed while it was read',
    ],
    ['a turn took it', { complete: false, reason: 'a turn of this card is running' }, 'a turn of this card is running'],
  ] as const)('a read after the proof: refused when the copy %s', async (_what, after, reason) => {
    let now: ReturnType<NodeCardMirror['proven']> = { complete: true, configDir: '/m', files: FILES };
    const mirror: NodeCardMirror = {
      proven: vi.fn(() => now),
      prove: vi.fn(async () => ({ complete: true as const, configDir: '/m', files: FILES })),
      onSettled: vi.fn(),
    };
    setNodeCardMirror(mirror);
    const access = await cardTranscriptAccess(NODE_CARD, read);
    if (access.kind !== 'readable') throw new Error('not readable');
    expect(access.read(SID)).toBe(`${SID}@/m:120`);
    now = after as never;
    expect(() => access.read(SID)).toThrow(new NodeCardMirrorUnprovenError(reason));
    // Appended and sealed again on the same start: the proven prefix is unchanged — still read.
    now = { complete: true, configDir: '/m', files: new Map([[`${SID}.jsonl`, { size: 200, start: 's1' }]]) };
    expect(access.read(SID)).toBe(`${SID}@/m:120`);
  });

  it('the refusal sentence: one Korean sentence and the mirror’s reason after a dash', () => {
    expect(mirrorUnprovenText('a turn of this card is running')).toBe(
      `${NODE_CARD_MIRROR_UNPROVEN_TEXT} — a turn of this card is running`,
    );
  });
});
