/**
 * Remote children in the process registry (#1526): a CLI that runs on a node has no local pid. The registry still
 * owns it — by session and turn — so the next turn's cleanup (`hasLiveChildFor` → `waitForSessionExit` →
 * `killSession`), a turn's own close (`killOwned`) and shutdown (`drain`) cover it; the process monitor's `roots()`
 * (local pids it can inspect and pause) never lists it.
 */
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ClaudeChildProcessRegistry,
  createTrackedClaudeProcessSpawner,
  getClaudeChildProcessRegistry,
  type TrackedClaudeProcess,
} from '../claude-child-process-registry';

/** A remote child as the registry sees it: no pid, `remote: true`, ends only when its exit arrives. */
type FakeRemoteChild = TrackedClaudeProcess &
  EventEmitter & {
    readonly remote: true;
    kills: NodeJS.Signals[];
    finish(code: number | null, signal: NodeJS.Signals | null): void;
  };

function remoteChild(): FakeRemoteChild {
  const child = new EventEmitter() as FakeRemoteChild;
  let exitCode: number | null = null;
  let signalCode: NodeJS.Signals | null = null;
  let killed = false;
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.kills = [];
  Object.defineProperties(child, {
    remote: { value: true },
    pid: { value: undefined },
    exitCode: { get: () => exitCode },
    signalCode: { get: () => signalCode },
    killed: { get: () => killed },
  });
  child.kill = (signal: NodeJS.Signals) => {
    if (exitCode !== null || signalCode !== null) return false;
    child.kills.push(signal);
    killed = true;
    if (signal === 'SIGKILL') queueMicrotask(() => child.finish(null, 'SIGKILL'));
    return true;
  };
  child.finish = (code, signal) => {
    exitCode = code;
    signalCode = signal;
    child.emit('exit', code, signal);
  };
  return child;
}

afterEach(() => {
  vi.useRealTimers();
  getClaudeChildProcessRegistry().resetForTests();
});

describe('ClaudeChildProcessRegistry — remote children', () => {
  it('keeps a remote child after an error (it has no pid but did start) and drops it on its exit', () => {
    const registry = new ClaudeChildProcessRegistry();
    const child = remoteChild();
    registry.track(child, { sessionKey: 'work:C1:1.1' });

    child.emit('error', new Error('remote channel closed'));
    expect(registry.size).toBe(1);
    expect(registry.hasLiveChildFor('work:C1:1.1')).toBe(true);

    child.finish(null, null);
    expect(registry.size).toBe(0);
    expect(registry.hasLiveChildFor('work:C1:1.1')).toBe(false);
  });

  it('never lists a remote child among the monitor’s local roots', () => {
    const registry = new ClaudeChildProcessRegistry();
    registry.track(remoteChild(), { sessionKey: 'work:C1:1.1' });
    expect(registry.roots()).toEqual([]);
  });

  it('the next turn’s cleanup sees it: waits for its exit, and killSession ends it', async () => {
    const registry = new ClaudeChildProcessRegistry();
    const child = remoteChild();
    registry.track(child, { sessionKey: 'work:C1:1.1' });

    expect(await registry.waitForSessionExit('work:C1:1.1', 50)).toBe(false);
    expect(registry.killSession('work:C1:1.1', 'SIGKILL')).toBe(1);
    expect(child.kills).toEqual(['SIGKILL']);
    expect(await registry.waitForSessionExit('work:C1:1.1', 1_000)).toBe(true);
  });

  it('killOwned reaches a remote child by its owner object', () => {
    const registry = new ClaudeChildProcessRegistry();
    const owner = { sessionKey: 'work:C1:1.1' };
    const child = remoteChild();
    registry.track(child, owner);
    expect(registry.killOwned({ sessionKey: 'work:C1:1.1' }, 'SIGTERM')).toBe(0);
    expect(registry.killOwned(owner, 'SIGTERM')).toBe(1);
    expect(child.kills).toEqual(['SIGTERM']);
  });

  it('sends a remote child no SIGCONT (the node owns pausing; the kill itself is the frame)', () => {
    const registry = new ClaudeChildProcessRegistry();
    const child = remoteChild();
    registry.track(child, { sessionKey: 'work:C1:1.1' });
    registry.killSession('work:C1:1.1', 'SIGTERM');
    expect(child.kills).toEqual(['SIGTERM']);
  });

  it('drain ends remote children too: SIGTERM, then SIGKILL at the grace', async () => {
    const registry = new ClaudeChildProcessRegistry();
    const child = remoteChild();
    registry.track(child, { sessionKey: 'work:C1:1.1' });
    await registry.drain({ graceMs: 20, killWaitMs: 500 });
    expect(child.kills).toEqual(['SIGTERM', 'SIGKILL']);
    expect(registry.size).toBe(0);
  });
});

describe('ClaudeChildProcessRegistry — a remote exit the node never confirmed', () => {
  function unconfirmed(turnId: string): FakeRemoteChild {
    const child = remoteChild();
    Object.defineProperties(child, { exitConfirmed: { get: () => false }, turnId: { value: turnId } });
    return child;
  }

  it('holds the session with no time limit — past the old 12 s bound — until the node confirms the exit', async () => {
    vi.useFakeTimers();
    const registry = new ClaudeChildProcessRegistry();
    const child = unconfirmed('turn-a');
    registry.track(child, { sessionKey: 'work:C1:1.1' });
    child.finish(null, null);

    await vi.advanceTimersByTimeAsync(13_000);
    expect(registry.hasLiveChildFor('work:C1:1.1')).toBe(true);
    expect(registry.killSession('work:C1:1.1', 'SIGKILL')).toBe(0);
    const waiting = registry.waitForSessionExit('work:C1:1.1', 60_000);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(registry.hasLiveChildFor('work:C1:1.1')).toBe(true);

    expect(registry.confirmRemoteExit('work:C1:1.1', 'another-turn')).toBe(false);
    expect(registry.hasLiveChildFor('work:C1:1.1')).toBe(true);
    expect(registry.confirmRemoteExit('work:C1:1.1', 'turn-a')).toBe(true);
    expect(await waiting).toBe(true);
    expect(registry.hasLiveChildFor('work:C1:1.1')).toBe(false);
  });

  it('does not hold up shutdown: drain is not waiting on what it cannot reach', async () => {
    const registry = new ClaudeChildProcessRegistry();
    const child = unconfirmed('turn-b');
    registry.track(child, { sessionKey: 'work:C1:1.1' });
    child.finish(null, null);
    const started = Date.now();
    await registry.drain({ graceMs: 1_000, killWaitMs: 100 });
    expect(Date.now() - started).toBeLessThan(500);
  });

  it('a confirmation that comes before the exit is kept: the unconfirmed exit after it holds nothing (review round 2, #1547)', () => {
    const registry = new ClaudeChildProcessRegistry();
    const child = unconfirmed('turn-early');
    registry.track(child, { sessionKey: 'work:C1:1.1' });
    expect(registry.confirmRemoteExit('work:C1:1.1', 'turn-early')).toBe(false);
    child.finish(null, null);
    expect(registry.hasLiveChildFor('work:C1:1.1')).toBe(false);
  });

  it('…only for that session’s that turn: another turn, or the same turn id in another session, is still held', () => {
    const registry = new ClaudeChildProcessRegistry();
    registry.confirmRemoteExit('work:C1:1.1', 'turn-x');
    const other = unconfirmed('turn-y');
    registry.track(other, { sessionKey: 'work:C1:1.1' });
    other.finish(null, null);
    const elsewhere = unconfirmed('turn-x');
    registry.track(elsewhere, { sessionKey: 'work:C2:2.2' });
    elsewhere.finish(null, null);
    expect(registry.hasLiveChildFor('work:C1:1.1')).toBe(true);
    expect(registry.hasLiveChildFor('work:C2:2.2')).toBe(true);
  });

  it('…and a kept confirmation is used once', () => {
    const registry = new ClaudeChildProcessRegistry();
    const first = unconfirmed('turn-a');
    registry.track(first, { sessionKey: 'work:C1:1.1' });
    registry.confirmRemoteExit('work:C1:1.1', 'turn-a');
    first.finish(null, null);
    const again = unconfirmed('turn-a');
    registry.track(again, { sessionKey: 'work:C1:1.1' });
    again.finish(null, null);
    expect(registry.hasLiveChildFor('work:C1:1.1')).toBe(true);
  });

  it('kept confirmations are never dropped by a count while the session has a remote child: 17 early, 17 exits, nothing held (review round 3, #1547)', () => {
    const registry = new ClaudeChildProcessRegistry();
    const children = Array.from({ length: 17 }, (_, i) => unconfirmed(`t${i}`));
    for (const child of children) registry.track(child, { sessionKey: 'work:C1:1.1' });
    for (let i = 0; i < 17; i += 1) expect(registry.confirmRemoteExit('work:C1:1.1', `t${i}`)).toBe(false);
    for (const child of children) child.finish(null, null);
    expect(registry.hasLiveChildFor('work:C1:1.1')).toBe(false);
  });

  it('a confirmation for a session with no remote child is not kept; kept ones go when the session’s last remote child does', () => {
    const registry = new ClaudeChildProcessRegistry();
    registry.confirmRemoteExit('work:C1:1.1', 'nobody');
    const later = unconfirmed('nobody');
    registry.track(later, { sessionKey: 'work:C1:1.1' });
    later.finish(null, null);
    expect(registry.hasLiveChildFor('work:C1:1.1')).toBe(true); // not kept: nothing it could have been for
    expect(registry.confirmRemoteExit('work:C1:1.1', 'nobody')).toBe(true);

    const running = unconfirmed('running');
    registry.track(running, { sessionKey: 'work:C2:2.2' });
    registry.confirmRemoteExit('work:C2:2.2', 'other'); // kept while `running` is registered
    running.finish(0, null); // the session's last remote child leaves (held: its own exit was not confirmed)
    expect(registry.confirmRemoteExit('work:C2:2.2', 'running')).toBe(true);
    const stray = unconfirmed('other');
    registry.track(stray, { sessionKey: 'work:C2:2.2' });
    stray.finish(null, null);
    expect(registry.hasLiveChildFor('work:C2:2.2')).toBe(true); // `other` was dropped with the session's last child
  });

  it('a confirmed exit releases the session at once', () => {
    const registry = new ClaudeChildProcessRegistry();
    const child = remoteChild();
    Object.defineProperties(child, { exitConfirmed: { get: () => true }, turnId: { value: 'turn-c' } });
    registry.track(child, { sessionKey: 'work:C1:1.1' });
    child.finish(0, null);
    expect(registry.hasLiveChildFor('work:C1:1.1')).toBe(false);
  });
});

describe('createTrackedClaudeProcessSpawner — remote factory', () => {
  it('uses the given factory instead of a local spawn, hands it the stderr sink, and tracks the child by session', () => {
    const child = remoteChild();
    const factory = vi.fn(() => child);
    const onStderr = vi.fn();
    const spawner = createTrackedClaudeProcessSpawner(onStderr, { sessionKey: 'work:C1:2.2' }, factory);
    const options = {
      command: '/x/claude',
      args: ['-p'],
      cwd: '/node/w',
      env: {},
      signal: new AbortController().signal,
    };

    expect(spawner(options)).toBe(child);
    expect(factory).toHaveBeenCalledWith(options, onStderr);
    expect(getClaudeChildProcessRegistry().hasLiveChildFor('work:C1:2.2')).toBe(true);
    expect(getClaudeChildProcessRegistry().roots()).toEqual([]);
  });

  it('the spawner module never loads the remote code itself (the remote side passes its factory in)', () => {
    const source = fs.readFileSync(path.join(__dirname, '..', 'claude-child-process-registry.ts'), 'utf8');
    expect(source).not.toMatch(/from\s+['"][^'"]*remote[^'"]*['"]/);
    expect(source).not.toMatch(/import\(\s*['"][^'"]*remote/);
    expect(source).not.toMatch(/@soma\/remote-node/);
  });
});
