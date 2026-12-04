/**
 * RN-8 (#1539) — where the main host reads a card's conversation (cost, usage, redelivery): a main card's in this
 * host's CLI folder, as before; a node card's only in the node's proven mirror — and only when the mirror holds the
 * card's latest point (its context anchor), so a copy left behind by turns the mirror never saw is not read. Without
 * the mirror (a switch off) a node card's conversation is not read here: as before RN-8.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  type NodeCardMirror,
  readCardTranscript,
  setNodeCardMirror,
  transcriptSourceOf,
} from '../remote-node-transcripts';

const SID = '0f1e2d3c-4b5a-4968-8776-655443322110';
const UUID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const NODE_CARD = { sessionId: SID, nodePlacement: { nodeId: 'node_a', workDir: '/Users/o/w/c' } };

afterEach(() => setNodeCardMirror(undefined));

describe('RN-8 — where a card’s conversation is read on the main host', () => {
  it('a main card: this host’s own CLI folder, whatever is installed', () => {
    expect(transcriptSourceOf({ sessionId: SID })).toEqual({ kind: 'main' });
    setNodeCardMirror({ proven: vi.fn(), onSettled: vi.fn() });
    expect(transcriptSourceOf({ sessionId: SID, nodePlacement: undefined })).toEqual({ kind: 'main' });
    expect(transcriptSourceOf(undefined)).toEqual({ kind: 'main' });
  });

  it('a node card without the mirror (a switch off): this host’s folder, exactly as before RN-8', () => {
    expect(transcriptSourceOf(NODE_CARD)).toEqual({ kind: 'main' });
  });

  it('a node card: its node’s mirror when proven — asked to hold the card’s latest point', () => {
    const proven = vi.fn<NodeCardMirror['proven']>(() => ({ complete: true, configDir: '/data/mirror/node_a' }));
    setNodeCardMirror({ proven, onSettled: vi.fn() });
    expect(transcriptSourceOf({ ...NODE_CARD, contextAnchor: `${SID}~0~${UUID}` })).toEqual({
      kind: 'mirror',
      configDir: '/data/mirror/node_a',
    });
    expect(proven).toHaveBeenLastCalledWith('node_a', SID, UUID);
    // An anchor of another conversation says nothing of this one.
    transcriptSourceOf({ ...NODE_CARD, contextAnchor: `11111111-2222-4333-8444-555555555555~0~${UUID}` });
    expect(proven).toHaveBeenLastCalledWith('node_a', SID, undefined);
  });

  it('a node card whose mirror is not proven: not read, with the reason', () => {
    setNodeCardMirror({
      proven: () => ({ complete: false, reason: 'a turn of this card is running' }),
      onSettled: vi.fn(),
    });
    expect(transcriptSourceOf(NODE_CARD)).toEqual({ kind: 'unavailable', reason: 'a turn of this card is running' });
    expect(transcriptSourceOf({ nodePlacement: NODE_CARD.nodePlacement })).toMatchObject({ kind: 'unavailable' });
  });

  it('the transcript text: a main card’s from this host, a node card’s from the proven mirror, else none', () => {
    const read = vi.fn((_sid: string, configDir?: string) => `text from ${configDir ?? 'main'}`);
    expect(readCardTranscript({ sessionId: SID }, read)).toBe('text from main');
    expect(readCardTranscript(NODE_CARD, read)).toBe('text from main');
    expect(read).toHaveBeenLastCalledWith(SID);
    setNodeCardMirror({ proven: () => ({ complete: false, reason: 'running' }), onSettled: vi.fn() });
    expect(readCardTranscript(NODE_CARD, read)).toBeUndefined();
    setNodeCardMirror({ proven: () => ({ complete: true, configDir: '/m' }), onSettled: vi.fn() });
    expect(readCardTranscript(NODE_CARD, read)).toBe('text from /m');
    expect(read).toHaveBeenLastCalledWith(SID, '/m');
    expect(readCardTranscript({ nodePlacement: NODE_CARD.nodePlacement }, read)).toBeUndefined();
  });
});

describe('RN-8 — the daemon installs the mirror before it takes a message', () => {
  it('index.ts: the mirror is loaded and installed before `app.start()` — no node turn runs without it', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const source = fs.readFileSync(path.join(__dirname, '..', 'index.ts'), 'utf8');
    const install = source.indexOf('setNodeCardMirror(nodeCardConversations)');
    const load = source.indexOf('getRemoteNodeServices().conversationMirror()');
    const start = source.indexOf('await app.start()');
    expect(load).toBeGreaterThan(0);
    expect(install).toBeGreaterThan(load);
    expect(start).toBeGreaterThan(install);
  });
});
