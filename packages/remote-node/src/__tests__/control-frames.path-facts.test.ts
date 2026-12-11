/**
 * RN-9 (#1540, D6) — the main side asks a node for path facts with no turn running (an owner allowing a root, a card's
 * owner choosing its checkout): `path-facts {id, query}` on the control connection, answered once by `path-facts-answer
 * {id, answer}` or `path-facts-failed {id, reason}`. The query and the answer are RN-5's `path-facts` shapes as JSON
 * text (`path-facts.ts`). Only an agent from {@link NODE_CHECKOUT_AGENT_VERSION} on answers it — an older one would take
 * the frame as a protocol error and end its control connection, so the main side never sends it one.
 */
import { describe, expect, it } from 'vitest';
import {
  agentAtLeast,
  decodeControlFrame,
  encodeControlFrame,
  MAX_CONTROL_PATH_FACTS_PATHS,
  NODE_CHECKOUT_AGENT_VERSION,
} from '../control-frames';
import { FrameProtocolError } from '../frames';

const query = JSON.stringify({ p0: '/Users/me/src', home: '1' });

describe('RN-9 — path facts on the control connection', () => {
  it('main → node `path-facts {id, query}`; node → main `path-facts-answer {id, answer}` or `path-facts-failed`', () => {
    const ask = { type: 'path-facts', id: 7, query } as const;
    expect(decodeControlFrame(encodeControlFrame(ask), 'main')).toEqual(ask);
    const answer = { type: 'path-facts-answer', id: 7, answer: JSON.stringify({ home: '/Users/me' }) } as const;
    expect(decodeControlFrame(encodeControlFrame(answer), 'node')).toEqual(answer);
    const failed = { type: 'path-facts-failed', id: 7, reason: 'busy' } as const;
    expect(decodeControlFrame(encodeControlFrame(failed), 'node')).toEqual(failed);
  });

  it('each side sends only its own: a node never asks, the main side never answers', () => {
    expect(() => decodeControlFrame(JSON.stringify({ type: 'path-facts', id: 1, query }), 'node')).toThrow(
      FrameProtocolError,
    );
    expect(() =>
      decodeControlFrame(JSON.stringify({ type: 'path-facts-answer', id: 1, answer: '{}' }), 'main'),
    ).toThrow(FrameProtocolError);
  });

  it.each([
    ['a zero id', { type: 'path-facts', id: 0, query }],
    ['a negative id', { type: 'path-facts', id: -1, query }],
    ['a fractional id', { type: 'path-facts', id: 1.5, query }],
    ['an id past 2^31', { type: 'path-facts', id: 2 ** 31, query }],
    ['an empty query', { type: 'path-facts', id: 1, query: '' }],
    ['an extra field', { type: 'path-facts', id: 1, query, nodeId: 'n' }],
    ['an answer that is not text', { type: 'path-facts-answer', id: 1, answer: {} }],
    ['a failure with no reason', { type: 'path-facts-failed', id: 1, reason: '' }],
  ])('refuses %s', (_what, frame) => {
    expect(() => decodeControlFrame(JSON.stringify(frame))).toThrow(FrameProtocolError);
  });

  it('a control path-facts call asks about a handful of paths (its answer fits one control frame)', () => {
    expect(MAX_CONTROL_PATH_FACTS_PATHS).toBeGreaterThanOrEqual(4);
    expect(MAX_CONTROL_PATH_FACTS_PATHS).toBeLessThanOrEqual(8);
  });
});

describe('RN-9 — which agents work in a chosen checkout (`hello.agentVersion`)', () => {
  it('from 0.4.0 on (RN-7 took 0.2.0, RN-8a 0.3.0)', () => {
    expect(NODE_CHECKOUT_AGENT_VERSION).toBe('0.4.0');
    for (const v of ['0.4.0', '0.4.1', '0.10.0', '1.0.0', '0.4.0+build.1']) {
      expect(agentAtLeast(v, NODE_CHECKOUT_AGENT_VERSION)).toBe(true);
    }
    for (const v of ['0.1.0', '0.2.0', '0.3.9', '0.4.0-beta.1', '0.0.99', 'x', '']) {
      expect(agentAtLeast(v, NODE_CHECKOUT_AGENT_VERSION)).toBe(false);
    }
  });
});
