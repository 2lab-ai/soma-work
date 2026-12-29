/**
 * A test run that ends before it is over must not pass.
 *
 * 2026-12-02 (#1546): in CI (Node 20) a test worker died of heap exhaustion and
 * vitest's main process, left with nothing to wait on, exited 0 with no
 * summary — about 800 of 1300 test files never ran, and the Test step was
 * green. `vitest-global-setup.ts` turns an exit before its teardown (the end of
 * the run) into a failure. These tests pin that rule on a stand-in process;
 * the real crash is the PR's receipt (Node 20, a worker out of heap: exit 1).
 */
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { failExitBeforeRunIsOver, removeOnceQuiet } from '../vitest-global-setup';

function standIn() {
  const proc = new EventEmitter() as EventEmitter & { exitCode?: number | string };
  const warnings: string[] = [];
  const runIsOver = failExitBeforeRunIsOver(proc, (text) => warnings.push(text));
  return { proc, warnings, runIsOver };
}

describe('vitest global setup: a run that ends early fails', () => {
  it('an exit with code 0 before the run is over becomes exit code 1, and says why', () => {
    const { proc, warnings } = standIn();
    proc.emit('exit', 0);
    expect(proc.exitCode).toBe(1);
    expect(warnings.join('')).toMatch(/before its run was over/);
  });

  it('an exit once the run is over keeps its code', () => {
    const { proc, warnings, runIsOver } = standIn();
    runIsOver();
    proc.emit('exit', 0);
    expect(proc.exitCode).toBeUndefined();
    expect(warnings).toEqual([]);
  });

  it('an exit that already fails keeps its own code', () => {
    const { proc, warnings } = standIn();
    proc.exitCode = 3;
    proc.emit('exit', 3);
    expect(proc.exitCode).toBe(3);
    expect(warnings).toEqual([]);
  });
});

describe('vitest global setup: the scratch root goes although something still writes there', () => {
  const notEmpty = () => {
    throw Object.assign(new Error('Directory not empty'), { code: 'ENOTEMPTY' });
  };
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('starts over until the removal goes through', async () => {
    const remove = vi.fn().mockImplementationOnce(notEmpty).mockImplementationOnce(notEmpty);
    const removed = removeOnceQuiet(remove);
    await vi.runAllTimersAsync();
    await removed;
    expect(remove).toHaveBeenCalledTimes(3);
  });

  it('fails the run when the writing does not end', async () => {
    const removed = expect(removeOnceQuiet(notEmpty)).rejects.toThrow('Directory not empty');
    await vi.runAllTimersAsync();
    await removed;
  });
});
