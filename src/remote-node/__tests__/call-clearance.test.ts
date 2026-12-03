/**
 * A node turn's clearance records (#1532, .prd/42 §4.1, R4 · R5): (tool, input digest) — the digest of the input's
 * canonical JSON, so the same call matches whatever its key order — consumed once, atomically; the permission prompt
 * takes a pending record once; nothing survives the turn's end. Only `mcp__` calls are recorded.
 */
import { describe, expect, it } from 'vitest';
import { CallClearance, canonicalJson, inputDigest, judgeAtEndpoint, MAX_CLEARANCE_RECORDS } from '../call-clearance';

const TOOL = 'mcp__slack-mcp__send_file';

describe('the call digest', () => {
  it('is the same for the same input in any key order, with no white space, and differs for another input', () => {
    expect(canonicalJson({ b: 1, a: { d: [1, { z: 1, y: 2 }], c: 'x' } })).toBe(
      '{"a":{"c":"x","d":[1,{"y":2,"z":1}]},"b":1}',
    );
    expect(inputDigest({ a: 1, b: 2 })).toBe(inputDigest({ b: 2, a: 1 }));
    expect(inputDigest({ a: 1, b: 2 })).not.toBe(inputDigest({ a: 1, b: 3 }));
    expect(inputDigest(undefined)).toBe(inputDigest({}));
    expect(inputDigest({ a: undefined, b: 1 })).toBe(inputDigest({ b: 1 }));
    expect(inputDigest({ a: 1 })).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('CallClearance', () => {
  it('clears only calls that can reach an endpoint (mcp__); a pending record is kept for any tool the prompt asks about', () => {
    const c = new CallClearance();
    c.clear('Bash', { command: 'ls' });
    expect(c.size).toBe(0);
    c.pend('Bash', { command: 'rm -rf build' });
    expect(c.size).toBe(1);
    const pending = c.takePending('Bash', { command: 'rm -rf build' });
    expect(pending).toEqual({ tool: 'Bash' });
    // Approved: the person let the node run it — nothing at a main-side endpoint, so no clearance.
    c.approve(pending as { tool: string }, { command: 'rm -rf build' });
    expect(c.size).toBe(0);
    expect(c.find('Bash', { command: 'rm -rf build' })).toBeNull();
    c.clear(TOOL, { file_path: '/a' });
    expect(c.size).toBe(1);
  });

  it('finds a clearance of exactly the call, and consumes it once', () => {
    const c = new CallClearance();
    c.clear(TOOL, { file_path: '/a', title: 't' });
    expect(c.find(TOOL, { file_path: '/a' })).toBeNull();
    expect(c.find('mcp__other__send_file', { file_path: '/a', title: 't' })).toBeNull();
    const id = c.find(TOOL, { title: 't', file_path: '/a' });
    expect(id).not.toBeNull();
    expect(c.consume(id as string)).toBe(true);
    expect(c.consume(id as string)).toBe(false);
    expect(c.find(TOOL, { file_path: '/a', title: 't' })).toBeNull();
  });

  it('keeps one record per hook pass: two clearances run the call twice, a third replay finds none', () => {
    const c = new CallClearance();
    c.clear(TOOL, { n: 1 });
    c.clear(TOOL, { n: 1 });
    const first = c.find(TOOL, { n: 1 }) as string;
    expect(c.consume(first)).toBe(true);
    const second = c.find(TOOL, { n: 1 }) as string;
    expect(second).not.toBe(first);
    expect(c.consume(second)).toBe(true);
    expect(c.find(TOOL, { n: 1 })).toBeNull();
  });

  it('a pending record is no clearance; the prompt takes it once; an approval clears the call as approved', () => {
    const c = new CallClearance();
    c.pend(TOOL, { n: 1 });
    expect(c.find(TOOL, { n: 1 })).toBeNull();
    expect(c.takePending(TOOL, { n: 2 })).toBeUndefined();
    const pending = c.takePending(TOOL, { n: 1 });
    expect(pending).toEqual({ tool: TOOL });
    expect(c.takePending(TOOL, { n: 1 })).toBeUndefined();
    c.approve(pending as { tool: string }, { n: 1, edited: true });
    expect(c.find(TOOL, { n: 1 })).toBeNull();
    expect(c.find(TOOL, { edited: true, n: 1 })).not.toBeNull();
    // A pending record taken and never approved (the person refused) leaves nothing.
    c.pend(TOOL, { n: 3 });
    expect(c.takePending(TOOL, { n: 3 })).toBeDefined();
    expect(c.find(TOOL, { n: 3 })).toBeNull();
  });

  it('the turn’s end drops every record, and nothing is recorded or consumed after it', () => {
    const c = new CallClearance();
    c.clear(TOOL, { n: 1 });
    c.pend(TOOL, { n: 2 });
    const id = c.find(TOOL, { n: 1 }) as string;
    c.end();
    expect(c.alive).toBe(false);
    expect(c.size).toBe(0);
    expect(c.consume(id)).toBe(false);
    expect(c.takePending(TOOL, { n: 2 })).toBeUndefined();
    c.clear(TOOL, { n: 1 });
    c.approve({ tool: TOOL }, { n: 1 });
    expect(c.size).toBe(0);
    expect(c.find(TOOL, { n: 1 })).toBeNull();
  });

  it('holds at most MAX_CLEARANCE_RECORDS records a turn', () => {
    const c = new CallClearance();
    for (let i = 0; i < MAX_CLEARANCE_RECORDS + 10; i += 1) c.clear(TOOL, { i });
    expect(c.size).toBe(MAX_CLEARANCE_RECORDS);
    expect(c.find(TOOL, { i: MAX_CLEARANCE_RECORDS + 5 })).toBeNull();
  });
});

describe('judgeAtEndpoint — carrying the policy’s decision out', () => {
  it('runs an allow that names a record only by consuming it; a replay of the same decision is refused', () => {
    const c = new CallClearance();
    c.clear(TOOL, { n: 1 });
    const id = c.find(TOOL, { n: 1 }) as string;
    // A policy that always names the record (as a stale decision would): the second time it is gone.
    const policy = () => ({ decision: 'allow' as const, reason: 'node-card: cleared', clearance: id });
    expect(judgeAtEndpoint(policy, c, TOOL, { n: 1 }, true).runs).toBe(true);
    const again = judgeAtEndpoint(policy, c, TOOL, { n: 1 }, true);
    expect(again.runs).toBe(false);
    expect(again.reason).toMatch(/already consumed/);
  });

  it('gives the policy the turn’s liveness and its lookup, and runs nothing it did not allow', () => {
    const c = new CallClearance();
    const stages: unknown[] = [];
    const deny = (_t: string, _i: unknown, stage: unknown) => {
      stages.push(stage);
      return { decision: 'deny' as const, reason: 'x', denyMessage: 'no' };
    };
    expect(judgeAtEndpoint(deny, c, TOOL, {}, false)).toEqual({ runs: false, reason: 'x', message: 'no' });
    expect(stages[0]).toMatchObject({ at: 'endpoint', turnAlive: false });
    for (const decision of ['pass', 'ask', 'classify'] as const) {
      expect(judgeAtEndpoint(() => ({ decision, reason: decision }), c, TOOL, {}, true).runs).toBe(false);
    }
    expect(judgeAtEndpoint(() => ({ decision: 'allow', reason: 'tiers' }), c, TOOL, {}, true).runs).toBe(true);
  });
});
