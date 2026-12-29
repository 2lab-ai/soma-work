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
import { spawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { SCRATCH_ROOT_ENV } from '../hermetic-test-env';
import setup, { failExitBeforeRunIsOver } from '../vitest-global-setup';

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

describe('vitest global setup: the end of a run', () => {
  it('removes the scratch root also while a program still writes into it', async () => {
    const ownRoot = process.env[SCRATCH_ROOT_ENV];
    const end = setup();
    const root = String(process.env[SCRATCH_ROOT_ENV]);
    if (ownRoot === undefined) delete process.env[SCRATCH_ROOT_ENV];
    else process.env[SCRATCH_ROOT_ENV] = ownRoot;
    const dir = path.join(root, 'data');
    fs.mkdirSync(dir);
    const writer = spawn(
      process.execPath,
      [
        '-e',
        `const until = Date.now() + 300;
         for (let n = 0; Date.now() < until; n++) {
           try { require('fs').writeFileSync(${JSON.stringify(dir)} + '/' + n, ''); } catch {}
           if (n === 20) process.stdout.write('writing');
         }`,
      ],
      { stdio: ['ignore', 'pipe', 'ignore'] },
    );
    const ended = once(writer, 'exit');
    await once(writer.stdout, 'data');
    await end();
    expect(fs.existsSync(root)).toBe(false);
    await ended;
  });
});
