/**
 * RN-8 (#1539) — where the main host reads a card's conversation (cost, usage, redelivery): a main card's in this
 * host's CLI folder, as before; a node card's only in the node's proven mirror — and only when the mirror holds the
 * card's latest point (its context anchor), so a copy left behind by turns the mirror never saw is not read. Without
 * the mirror (a switch off) every card is read as before RN-8.
 *
 * Review R1 of #1627: the text read is no longer than what was proven (N6); with both switches on and a mirror that
 * failed to start, a node card is not read at all — never this host's own file of the same session id (N9); the
 * daemon checks the recent proofs before the restart redelivery reads them (N5).
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  type NodeCardMirror,
  readCardTranscript,
  setNodeCardMirror,
  transcriptSourceOf,
  transcriptSourceOfAsync,
  unavailableNodeCardMirror,
} from '../remote-node-transcripts';

const SID = '0f1e2d3c-4b5a-4968-8776-655443322110';
const UUID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const NODE_CARD = { sessionId: SID, nodePlacement: { nodeId: 'node_a', workDir: '/Users/o/w/c' } };
const FILES = new Map([[`${SID}.jsonl`, { size: 120, start: 's1' }]]);

/** A stand-in mirror: every session proven (or not), the same answer sync and async. */
function stub(proof: ReturnType<NodeCardMirror['proven']>): NodeCardMirror & {
  proven: ReturnType<typeof vi.fn>;
  prove: ReturnType<typeof vi.fn>;
} {
  return { proven: vi.fn(() => proof), prove: vi.fn(async () => proof), onSettled: vi.fn() };
}

afterEach(() => setNodeCardMirror(undefined));

describe('RN-8 — where a card’s conversation is read on the main host', () => {
  it('a main card: this host’s own CLI folder, whatever is installed', async () => {
    expect(transcriptSourceOf({ sessionId: SID })).toEqual({ kind: 'main' });
    setNodeCardMirror(stub({ complete: true, configDir: '/m', files: FILES }));
    expect(transcriptSourceOf({ sessionId: SID, nodePlacement: undefined })).toEqual({ kind: 'main' });
    expect(transcriptSourceOf(undefined)).toEqual({ kind: 'main' });
    expect(await transcriptSourceOfAsync({ sessionId: SID })).toEqual({ kind: 'main' });
  });

  it('a node card without the mirror (a switch off): this host’s folder, exactly as before RN-8', async () => {
    expect(transcriptSourceOf(NODE_CARD)).toEqual({ kind: 'main' });
    expect(await transcriptSourceOfAsync(NODE_CARD)).toEqual({ kind: 'main' });
  });

  it('N9 — both switches on and the mirror failed to start: a node card is not read here at all', async () => {
    setNodeCardMirror(unavailableNodeCardMirror('the conversation mirror did not start'));
    expect(transcriptSourceOf(NODE_CARD)).toEqual({
      kind: 'unavailable',
      reason: 'the conversation mirror did not start',
    });
    expect(await transcriptSourceOfAsync(NODE_CARD)).toMatchObject({ kind: 'unavailable' });
    const read = vi.fn(() => 'this host’s file of the same session id');
    expect(readCardTranscript(NODE_CARD, read)).toBeUndefined();
    expect(read).not.toHaveBeenCalled();
    // A main card is read as always.
    expect(transcriptSourceOf({ sessionId: SID })).toEqual({ kind: 'main' });
  });

  it('a node card: its node’s mirror when proven — asked to hold the card’s latest point', async () => {
    const mirror = stub({ complete: true, configDir: '/data/mirror/node_a', files: FILES });
    setNodeCardMirror(mirror);
    expect(transcriptSourceOf({ ...NODE_CARD, contextAnchor: `${SID}~0~${UUID}` })).toEqual({
      kind: 'mirror',
      configDir: '/data/mirror/node_a',
      files: FILES,
    });
    expect(mirror.proven).toHaveBeenLastCalledWith('node_a', SID, UUID);
    // An anchor of another conversation says nothing of this one.
    transcriptSourceOf({ ...NODE_CARD, contextAnchor: `11111111-2222-4333-8444-555555555555~0~${UUID}` });
    expect(mirror.proven).toHaveBeenLastCalledWith('node_a', SID, undefined);
    // The async source checks the proof first (a restart's copy is checked before it is read).
    await transcriptSourceOfAsync({ ...NODE_CARD, contextAnchor: `${SID}~0~${UUID}` });
    expect(mirror.prove).toHaveBeenLastCalledWith('node_a', SID, UUID);
  });

  it('a node card whose mirror is not proven: not read, with the reason', () => {
    setNodeCardMirror(stub({ complete: false, reason: 'a turn of this card is running' }));
    expect(transcriptSourceOf(NODE_CARD)).toEqual({ kind: 'unavailable', reason: 'a turn of this card is running' });
    expect(transcriptSourceOf({ nodePlacement: NODE_CARD.nodePlacement })).toMatchObject({ kind: 'unavailable' });
  });

  it('the transcript text: a main card’s from this host; a node card’s from the proven mirror, no byte past it', () => {
    const read = vi.fn(
      (_sid: string, configDir?: string, limit?: number) => `text from ${configDir ?? 'main'} ${limit}`,
    );
    expect(readCardTranscript({ sessionId: SID }, read)).toBe('text from main undefined');
    expect(read).toHaveBeenLastCalledWith(SID);
    expect(readCardTranscript(NODE_CARD, read)).toBe('text from main undefined');
    setNodeCardMirror(stub({ complete: false, reason: 'running' }));
    expect(readCardTranscript(NODE_CARD, read)).toBeUndefined();
    setNodeCardMirror(stub({ complete: true, configDir: '/m', files: FILES }));
    expect(readCardTranscript(NODE_CARD, read)).toBe('text from /m 120');
    // Review R2 of #1680 (L2) — exactly the mirror's project folder, never a search across folders.
    expect(read).toHaveBeenLastCalledWith(SID, '/m', 120, 'node');
    expect(readCardTranscript({ nodePlacement: NODE_CARD.nodePlacement }, read)).toBeUndefined();
  });
});

describe('RN-8 — the daemon installs the mirror before it takes a message', () => {
  const source = () => fs.readFileSync(path.join(__dirname, '..', 'index.ts'), 'utf8');

  it('index.ts: the mirror is loaded and installed before `app.start()` — no node turn runs without it', () => {
    const text = source();
    const install = text.indexOf('setNodeCardMirror(nodeCardConversations)');
    const load = text.indexOf('getRemoteNodeServices().conversationMirror()');
    const start = text.indexOf('await app.start()');
    expect(load).toBeGreaterThan(0);
    expect(install).toBeGreaterThan(load);
    expect(start).toBeGreaterThan(install);
  });

  it('N9 · N5 — a mirror that failed to start is installed as unavailable; the recent proofs are checked before the sessions load', () => {
    const text = source();
    const load = text.indexOf('getRemoteNodeServices().conversationMirror()');
    const failed = text.indexOf('setNodeCardMirror(unavailableNodeCardMirror(');
    const warm = text.indexOf('.warm({ sinceMs');
    const sessions = text.indexOf('= slackHandler.loadSavedSessions(');
    expect(failed).toBeGreaterThan(load);
    expect(warm).toBeGreaterThan(load);
    expect(sessions).toBeGreaterThan(warm);
  });
});
