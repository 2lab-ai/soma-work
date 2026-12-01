/**
 * #1546 (the RN-2a follow-ups' "before RN-3" item) — a person releases a held session by hand: the main side holds a
 * session while a node turn's exit is unconfirmed, and a node gone for good (or one that can only report
 * `cleared:false`) never frees it. `releaseHeldSession` lets go of that session's holds and says which turns they were;
 * the node keeps its record and retries its report — a later confirmation of a released turn is a no-op.
 */
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ClaudeChildProcessRegistry,
  getClaudeChildProcessRegistry,
  type TrackedClaudeProcess,
} from '../claude-child-process-registry';

type FakeRemoteChild = TrackedClaudeProcess & EventEmitter & { finish(): void };

/** A remote child whose exit the node did not confirm. */
function unconfirmed(turnId: string): FakeRemoteChild {
  const child = new EventEmitter() as FakeRemoteChild;
  let exitCode: number | null = null;
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  Object.defineProperties(child, {
    remote: { value: true },
    pid: { value: undefined },
    exitCode: { get: () => exitCode },
    signalCode: { get: () => null },
    killed: { get: () => false },
    exitConfirmed: { get: () => false },
    turnId: { value: turnId },
  });
  child.kill = () => false;
  child.finish = () => {
    exitCode = 1;
    child.emit('exit', 1, null);
  };
  return child;
}

afterEach(() => {
  getClaudeChildProcessRegistry().resetForTests();
});

describe('ClaudeChildProcessRegistry.releaseHeldSession', () => {
  it('lets go of the session’s holds, names the turns, and wakes whoever waits for the session', async () => {
    const registry = new ClaudeChildProcessRegistry();
    const a = unconfirmed('turn-a');
    registry.track(a, { sessionKey: 'work:C1:1.1' });
    a.finish();
    const other = unconfirmed('turn-o');
    registry.track(other, { sessionKey: 'work:C2:2.2' });
    other.finish();
    expect(registry.heldTurnsOf('work:C1:1.1')).toEqual(['turn-a']);
    const waiting = registry.waitForSessionExit('work:C1:1.1', 60_000);

    expect(registry.releaseHeldSession('work:C1:1.1')).toEqual(['turn-a']);
    expect(await waiting).toBe(true);
    expect(registry.hasLiveChildFor('work:C1:1.1')).toBe(false);
    expect(registry.heldTurnsOf('work:C1:1.1')).toEqual([]);
    // Another session's hold stays.
    expect(registry.hasLiveChildFor('work:C2:2.2')).toBe(true);
    // The node's later confirmation of the released turn is a no-op.
    expect(registry.confirmRemoteExit('work:C1:1.1', 'turn-a')).toBe(false);
    expect(registry.hasLiveChildFor('work:C1:1.1')).toBe(false);
  });

  it('a session with nothing held: nothing released', () => {
    const registry = new ClaudeChildProcessRegistry();
    expect(registry.heldTurnsOf('work:C9:9.9')).toEqual([]);
    expect(registry.releaseHeldSession('work:C9:9.9')).toEqual([]);
  });
});
