/**
 * RN-10a (#1675) — when the main side offers a node's agent the bundle it serves (`agent-updates.ts`): only to an agent
 * that knows the frame (0.5.0 on) and is older than the served version, only while the node has no live turn, one offer
 * at a time; a deferral waits for the turn to end, a failure backs off (capped), and the node's next hello tells whether
 * it came up on the new version. Every step is on the audit ledger as `node.update`.
 */
import type { UpdateFrame } from '@soma/remote-node/control-frames';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { type AgentUpdateTiming, NodeAgentUpdates, type ServedAgent } from '../agent-updates';
import type { RemoteNodeAuditRecord } from '../audit';

const SHA = 'c'.repeat(64);
const TIMING: AgentUpdateTiming = {
  retryInitialMs: 600_000,
  retryMaxMs: 6 * 3_600_000,
  deferRetryMs: 60_000,
  deferMaxMs: 3_600_000,
  answerTimeoutMs: 600_000,
  restartTimeoutMs: 900_000,
};

let clock: number;
let served: ServedAgent | undefined;
let audits: RemoteNodeAuditRecord[];
let updates: NodeAgentUpdates;

beforeEach(() => {
  clock = 1_000_000;
  served = { version: '0.5.1', sha256: SHA, size: 4242 };
  audits = [];
  updates = new NodeAgentUpdates({
    served: () => served,
    audit: (record) => audits.push(record),
    now: () => clock,
    timing: TIMING,
  });
});

const OFFER: UpdateFrame = { type: 'update', version: '0.5.1', sha256: SHA, size: 4242 };
const outcomes = () => audits.map((a) => `${a.outcome}${a.reason ? ` ${a.reason}` : ''}`);

describe('RN-10a — an update that outlives the connection it was offered on', () => {
  // The agent goes on fetching while its connection is broken: its answer on the next connection is the one that was missing.
  const reconnected = () => {
    updates.offer('node_a', '0.5.0', true);
    updates.hello('node_a', '0.5.0');
    expect(updates.statusOf('node_a')).toMatchObject({ phase: 'failed', reason: 'no-answer' });
  };

  it('its late `updating` counts: it restarts', () => {
    reconnected();
    updates.answered('node_a', { type: 'updating', version: '0.5.1' });
    expect(updates.statusOf('node_a')).toEqual({ phase: 'updating', version: '0.5.1', at: clock });
    updates.hello('node_a', '0.5.1');
    expect(updates.statusOf('node_a')).toMatchObject({ phase: 'updated' });
  });

  it('how long it restarts is counted on a clock nobody sets', () => {
    vi.useFakeTimers({ toFake: ['performance'] });
    try {
      expect(updates.updatingFor('node_a')).toBeUndefined();
      updates.offer('node_a', '0.5.0', true);
      expect(updates.updatingFor('node_a')).toBeUndefined(); // only offered: it puts the update off for a turn
      updates.answered('node_a', { type: 'updating', version: '0.5.1' });
      vi.advanceTimersByTime(30_000);
      clock -= 5 * 60_000;
      expect(updates.updatingFor('node_a')).toBe(30_000);
      updates.hello('node_a', '0.5.1');
      expect(updates.updatingFor('node_a')).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('its late `update-deferred` counts: a turn came first', () => {
    reconnected();
    updates.answered('node_a', { type: 'update-deferred', version: '0.5.1' });
    expect(updates.statusOf('node_a')).toEqual({
      phase: 'deferred',
      version: '0.5.1',
      at: clock,
      retryAt: clock + TIMING.deferRetryMs,
    });
    // It was no failure: the first real one waits as a first one does.
    clock += TIMING.deferRetryMs;
    updates.offer('node_a', '0.5.0', true);
    updates.answered('node_a', { type: 'update-failed', version: '0.5.1', reason: 'hash-mismatch' });
    expect(updates.statusOf('node_a')?.retryAt).toBe(clock + TIMING.retryInitialMs);
  });

  it('one that said it failed does not restart: a stray `updating` does not count', () => {
    updates.offer('node_a', '0.5.0', true);
    updates.answered('node_a', { type: 'update-failed', version: '0.5.1', reason: 'hash-mismatch' });
    updates.answered('node_a', { type: 'updating', version: '0.5.1' });
    expect(updates.statusOf('node_a')).toMatchObject({ phase: 'failed', reason: 'hash-mismatch' });
  });
});

describe('RN-10a — who is offered the served agent', () => {
  it('an idle agent from 0.5.0 on, older than the served version: offered once, on the record', () => {
    expect(updates.offer('node_a', '0.5.0', true)).toEqual(OFFER);
    expect(audits).toEqual([
      { action: 'node.update', nodeId: 'node_a', version: '0.5.1', outcome: 'offered', reason: 'from 0.5.0' },
    ]);
    // One offer at a time: no second one while the first is unanswered.
    expect(updates.offer('node_a', '0.5.0', true)).toBeUndefined();
    expect(updates.statusOf('node_a')).toMatchObject({ phase: 'offered', version: '0.5.1' });
  });

  it('an agent older than 0.5.0 never gets the frame (it would end its control connection on it)', () => {
    for (const v of ['0.1.0', '0.1.1', '0.4.0', '0.4.9', '0.5.0-beta.1']) {
      expect(updates.offer('node_old', v, true)).toBeUndefined();
    }
    expect(audits).toEqual([]);
    expect(updates.statusOf('node_old')).toBeUndefined();
  });

  it('an agent at or past the served version is not offered it (never a downgrade)', () => {
    expect(updates.offer('node_a', '0.5.1', true)).toBeUndefined();
    expect(updates.offer('node_a', '0.6.0', true)).toBeUndefined();
    expect(audits).toEqual([]);
  });

  it('a host with no bundle, or one whose banner names no version, offers nothing', () => {
    served = undefined;
    expect(updates.offer('node_a', '0.5.0', true)).toBeUndefined();
    expect(audits).toEqual([]);
  });

  it('a node with a live turn is not offered it — the offer comes once the node is idle', () => {
    expect(updates.offer('node_a', '0.5.0', false)).toBeUndefined();
    expect(audits).toEqual([]);
    expect(updates.offer('node_a', '0.5.0', true)).toEqual(OFFER);
  });
});

describe('RN-10a — the node’s answer', () => {
  it('deferred (a turn came): offered again once idle, after a short wait that grows', () => {
    updates.offer('node_a', '0.5.0', true);
    updates.answered('node_a', { type: 'update-deferred', version: '0.5.1' });
    expect(updates.statusOf('node_a')).toMatchObject({ phase: 'deferred' });
    expect(updates.offer('node_a', '0.5.0', true)).toBeUndefined();
    clock += TIMING.deferRetryMs;
    expect(updates.offer('node_a', '0.5.0', true)).toEqual(OFFER);
    updates.answered('node_a', { type: 'update-deferred', version: '0.5.1' });
    clock += TIMING.deferRetryMs;
    expect(updates.offer('node_a', '0.5.0', true)).toBeUndefined();
    clock += TIMING.deferRetryMs;
    expect(updates.offer('node_a', '0.5.0', true)).toEqual(OFFER);
    expect(outcomes()).toEqual([
      'offered from 0.5.0',
      'deferred',
      'offered from 0.5.0',
      'deferred',
      'offered from 0.5.0',
    ]);
  });

  // Review round 1 of #1678 (F2) — with the production waits: the node's last turn ending (or its next hello) offers the
  // update at once; only the keep-alive rounds wait out the deferral.
  it('deferred: offered at once when the node’s last turn ends, or at its next hello — the rounds alone wait', () => {
    const prod = new NodeAgentUpdates({
      served: () => served,
      audit: (record) => audits.push(record),
      now: () => clock,
    });
    expect(prod.offer('node_a', '0.5.0', true)).toEqual(OFFER);
    prod.answered('node_a', { type: 'update-deferred', version: '0.5.1' });
    // A keep-alive round, idle: the deferral's wait holds (a node that defers for what this side cannot see).
    expect(prod.offer('node_a', '0.5.0', true)).toBeUndefined();
    expect(prod.offer('node_a', '0.5.0', true, 'tick')).toBeUndefined();
    // The turn ends — the node is idle: offered now.
    expect(prod.offer('node_a', '0.5.0', true, 'turn-ended')).toEqual(OFFER);
    prod.answered('node_a', { type: 'update-deferred', version: '0.5.1' });
    expect(prod.offer('node_a', '0.5.0', true, 'hello')).toEqual(OFFER);
    // A turn end with the node still busy offers nothing; a failure's back-off is never skipped.
    prod.answered('node_a', { type: 'update-deferred', version: '0.5.1' });
    expect(prod.offer('node_a', '0.5.0', false, 'turn-ended')).toBeUndefined();
    prod.answered('node_a', { type: 'update-failed', version: '0.5.1', reason: 'download-failed' });
    expect(prod.offer('node_a', '0.5.0', true, 'turn-ended')).toBeUndefined();
    expect(prod.offer('node_a', '0.5.0', true, 'hello')).toBeUndefined();
  });

  it('updating, then the next hello on the served version: done', () => {
    updates.offer('node_a', '0.5.0', true);
    updates.answered('node_a', { type: 'updating', version: '0.5.1' });
    expect(updates.statusOf('node_a')).toMatchObject({ phase: 'updating' });
    expect(updates.offer('node_a', '0.5.0', true)).toBeUndefined();
    updates.hello('node_a', '0.5.1');
    expect(updates.statusOf('node_a')).toMatchObject({ phase: 'updated', version: '0.5.1' });
    expect(outcomes()).toEqual(['offered from 0.5.0', 'updating', 'done']);
    expect(updates.offer('node_a', '0.5.1', true)).toBeUndefined();
  });

  it('failed with a code: the version stays, the next offer waits — longer each time, up to the cap', () => {
    updates.offer('node_a', '0.5.0', true);
    updates.answered('node_a', { type: 'update-failed', version: '0.5.1', reason: 'hash-mismatch' });
    expect(updates.statusOf('node_a')).toMatchObject({ phase: 'failed', reason: 'hash-mismatch' });
    const waits: number[] = [];
    for (let i = 0; i < 8; i++) {
      const failedAt = clock;
      let waited = 0;
      while (!updates.offer('node_a', '0.5.0', true)) {
        clock += 60_000;
        waited = clock - failedAt;
        if (waited > 24 * 3_600_000) throw new Error('never offered again');
      }
      waits.push(waited);
      updates.answered('node_a', { type: 'update-failed', version: '0.5.1', reason: 'download-failed' });
    }
    expect(waits.slice(0, 4)).toEqual([600_000, 1_200_000, 2_400_000, 4_800_000]);
    expect(Math.max(...waits)).toBe(TIMING.retryMaxMs);
    expect(audits.filter((a) => a.outcome === 'failed')[0]).toEqual({
      action: 'node.update',
      nodeId: 'node_a',
      version: '0.5.1',
      outcome: 'failed',
      reason: 'hash-mismatch',
    });
  });

  it('came back on the old version after `updating` with no report: failed (not-updated) — the node’s own code refines it', () => {
    updates.offer('node_a', '0.5.0', true);
    updates.answered('node_a', { type: 'updating', version: '0.5.1' });
    updates.hello('node_a', '0.5.0');
    expect(updates.statusOf('node_a')).toMatchObject({ phase: 'failed', reason: 'not-updated' });
    // The rolled-back agent reports why, once it is accepted.
    updates.answered('node_a', { type: 'update-failed', version: '0.5.1', reason: 'boot-failed' });
    expect(updates.statusOf('node_a')).toMatchObject({ phase: 'failed', reason: 'boot-failed' });
    // One failure, not two: the wait is the first one's.
    clock += TIMING.retryInitialMs;
    expect(updates.offer('node_a', '0.5.0', true)).toEqual(OFFER);
    expect(outcomes()).toEqual([
      'offered from 0.5.0',
      'updating',
      'failed not-updated',
      'failed boot-failed',
      'offered from 0.5.0',
    ]);
  });

  it('a report with no offer behind it (the main host restarted meanwhile) is kept, and backs off', () => {
    updates.answered('node_a', { type: 'update-failed', version: '0.5.1', reason: 'boot-failed' });
    expect(updates.statusOf('node_a')).toMatchObject({ phase: 'failed', reason: 'boot-failed', version: '0.5.1' });
    expect(updates.offer('node_a', '0.5.0', true)).toBeUndefined();
    clock += TIMING.retryInitialMs;
    expect(updates.offer('node_a', '0.5.0', true)).toEqual(OFFER);
  });

  it('no answer to an offer in time, or a reconnect before one: failed (no-answer), backs off', () => {
    updates.offer('node_a', '0.5.0', true);
    clock += TIMING.answerTimeoutMs;
    expect(updates.offer('node_a', '0.5.0', true)).toBeUndefined();
    expect(updates.statusOf('node_a')).toMatchObject({ phase: 'failed', reason: 'no-answer' });
    updates.offer('node_b', '0.5.0', true);
    updates.hello('node_b', '0.5.0');
    expect(updates.statusOf('node_b')).toMatchObject({ phase: 'failed', reason: 'no-answer' });
  });

  it('an answer for another version than offered is ignored', () => {
    updates.offer('node_a', '0.5.0', true);
    updates.answered('node_a', { type: 'updating', version: '0.4.9' });
    expect(updates.statusOf('node_a')).toMatchObject({ phase: 'offered' });
  });

  it('a newer served version starts over: no wait left from the old one’s failures', () => {
    updates.offer('node_a', '0.5.0', true);
    updates.answered('node_a', { type: 'update-failed', version: '0.5.1', reason: 'check-failed' });
    served = { version: '0.5.2', sha256: 'd'.repeat(64), size: 1 };
    expect(updates.offer('node_a', '0.5.0', true)).toEqual({
      type: 'update',
      version: '0.5.2',
      sha256: 'd'.repeat(64),
      size: 1,
    });
  });

  it('a deleted node is forgotten', () => {
    updates.offer('node_a', '0.5.0', true);
    updates.forget('node_a');
    expect(updates.statusOf('node_a')).toBeUndefined();
  });
});
