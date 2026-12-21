/**
 * RN-10b (#1676) — what a person sees of a node turn whose connection dropped: the hub reports each link change
 * (`reconnecting` · `resumed` · `ended`), and `noteNodeTurnLink` passes on only the changes a person should see —
 * once into reconnecting, once back (or over) — so a flapping link does not post again and again.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { nodeTurnLinkText, noteNodeTurnLink, setNodeTurnLinkListener } from '../remote-node-dispatch';

afterEach(() => setNodeTurnLinkListener(undefined));

describe('RN-10b — a node turn’s connection, as the card and the thread see it', () => {
  it('passes on each change once: reconnecting, then resumed or ended — repeats dropped', () => {
    const seen: string[] = [];
    setNodeTurnLinkListener((sessionKey, event) => seen.push(`${sessionKey} ${event}`));
    noteNodeTurnLink('s1', 'reconnecting');
    noteNodeTurnLink('s1', 'reconnecting');
    noteNodeTurnLink('s1', 'resumed');
    noteNodeTurnLink('s1', 'resumed');
    // A turn that ends without ever dropping says nothing.
    noteNodeTurnLink('s2', 'ended');
    noteNodeTurnLink('s3', 'reconnecting');
    noteNodeTurnLink('s3', 'ended');
    expect(seen).toEqual(['s1 reconnecting', 's1 resumed', 's3 reconnecting', 's3 ended']);
  });

  it('a listener that throws does not reach the hub', () => {
    setNodeTurnLinkListener(() => {
      throw new Error('boom');
    });
    expect(() => noteNodeTurnLink('s4', 'reconnecting')).not.toThrow();
  });

  it('the thread’s words name the window and what happens', () => {
    expect(nodeTurnLinkText('reconnecting', 120_000)).toContain('2분');
    expect(nodeTurnLinkText('resumed', 120_000)).toContain('다시 연결');
  });
});
