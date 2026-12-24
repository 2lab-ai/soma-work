import { execFileSync, spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { commandFailure, runChild } from './run-child.js';

/**
 * `runChild` stands in for `spawnSync` / `execFileSync` in a server that shares the bot's process: the same outcome
 * record and error text, without holding the event loop. Real children here — each case is compared with what the
 * blocking call says of the same command.
 */

const NODE = process.execPath;
const ENV = { PATH: process.env.PATH, HOME: process.env.HOME };

function gone(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch {
    return true;
  }
}

describe('runChild', () => {
  it('reports status, stdout and stderr as spawnSync does', async () => {
    const args = ['-e', 'process.stdout.write("out\\u00e9"); process.stderr.write("err"); process.exitCode = 3'];
    const sync = spawnSync(NODE, args, { encoding: 'utf-8', env: ENV });
    const result = await runChild(NODE, args, { env: ENV, timeout: 20_000 });
    expect(result).toEqual({ status: 3, signal: null, stdout: 'outé', stderr: 'err' });
    expect({ status: sync.status, signal: sync.signal, stdout: sync.stdout, stderr: sync.stderr }).toEqual(result);
  });

  it('without `input` the child reads an empty stdin and never waits for one', async () => {
    const result = await runChild('cat', [], { env: ENV, timeout: 20_000 });
    expect(result).toEqual({ status: 0, signal: null, stdout: '', stderr: '' });
  });

  it('feeds `input` to stdin, and a child that never reads it is no unhandled error', async () => {
    const echo = await runChild(NODE, ['-e', 'process.stdin.pipe(process.stdout)'], {
      env: ENV,
      input: 'hello',
      timeout: 20_000,
    });
    expect(echo.stdout).toBe('hello');
    // `true` exits before the megabytes are written: EPIPE on stdin stays inside the call.
    const deaf = await runChild('true', [], { env: ENV, input: 'x'.repeat(4 * 1024 * 1024), timeout: 20_000 });
    expect(deaf.status).toBe(0);
  });

  it('keeps the event loop free while the child runs', async () => {
    let ticks = 0;
    const timer = setInterval(() => {
      ticks += 1;
    }, 10);
    await runChild(NODE, ['-e', 'setTimeout(() => {}, 400)'], { env: ENV, timeout: 20_000 });
    clearInterval(timer);
    expect(ticks).toBeGreaterThan(3);
  });

  it('kills the child at the time limit and says so with the code spawnSync uses', async () => {
    let pid = 0;
    const result = await runChild(NODE, ['-e', 'console.log("before"); setInterval(() => {}, 1000)'], {
      env: ENV,
      timeout: 1_500,
      onSpawn: (p) => {
        pid = p;
      },
    });
    expect(result.error).toMatchObject({ code: 'ETIMEDOUT', syscall: `spawnSync ${NODE}` });
    expect(result.error?.message).toBe(`spawnSync ${NODE} ETIMEDOUT`);
    expect(result).toMatchObject({ status: null, signal: 'SIGTERM' });
    expect(gone(pid)).toBe(true);
  });

  it('a child that ignores SIGTERM is killed outright, so the call always ends', async () => {
    let pid = 0;
    const result = await runChild(
      NODE,
      ['-e', 'process.on("SIGTERM", () => {}); console.log("up"); setInterval(() => {}, 1000)'],
      {
        env: ENV,
        timeout: 1_500,
        killGraceMs: 200,
        onSpawn: (p) => {
          pid = p;
        },
      },
    );
    expect(result.error).toMatchObject({ code: 'ETIMEDOUT' });
    expect(result.signal).toBe('SIGKILL');
    expect(gone(pid)).toBe(true);
  });

  it('stops a child whose output passes maxBuffer on one stream (ENOBUFS), keeping what fits', async () => {
    const args = ['-e', 'const b = "x".repeat(4096); setInterval(() => process.stdout.write(b), 1)'];
    const result = await runChild(NODE, args, { env: ENV, timeout: 20_000, maxBuffer: 10_000 });
    expect(result.error).toMatchObject({ code: 'ENOBUFS' });
    expect(result.error?.message).toBe(`spawnSync ${NODE} ENOBUFS`);
    expect(result.stdout).toHaveLength(10_000);
  });

  it('a command that cannot start is an outcome, not a throw', async () => {
    const result = await runChild('/nonexistent/ssh', ['host'], { env: ENV, timeout: 5_000 });
    const sync = spawnSync('/nonexistent/ssh', ['host'], { encoding: 'utf-8' });
    expect(result.error).toMatchObject({ code: 'ENOENT', syscall: 'spawnSync /nonexistent/ssh' });
    expect(result.error?.message).toBe(sync.error?.message);
    expect(result.status).toBeNull();
  });

  it('a cancelled call stops its child', async () => {
    const abort = new AbortController();
    let pid = 0;
    const running = runChild(NODE, ['-e', 'setInterval(() => {}, 1000)'], {
      env: ENV,
      timeout: 60_000,
      signal: abort.signal,
      onSpawn: (p) => {
        pid = p;
        setTimeout(() => abort.abort(), 50);
      },
    });
    const result = await running;
    expect(result.error).toMatchObject({ code: 'ABORT_ERR' });
    expect(gone(pid)).toBe(true);
    // Already cancelled: nothing is started at all.
    let started = false;
    const never = await runChild(NODE, ['-e', ''], {
      env: ENV,
      timeout: 1_000,
      signal: abort.signal,
      onSpawn: () => {
        started = true;
      },
    });
    expect(never.error).toMatchObject({ code: 'ABORT_ERR' });
    expect(started).toBe(false);
  });

  it('gives the child the environment it was handed and nothing of this process’s', async () => {
    process.env.BOT_ONLY_SECRET_FOR_TEST = 'xoxb-bot-only';
    try {
      const result = await runChild(NODE, ['-e', 'process.stdout.write(JSON.stringify(process.env))'], {
        env: { ...ENV, GIVEN: 'yes', ABSENT: undefined },
        timeout: 20_000,
      });
      const seen = JSON.parse(result.stdout) as Record<string, string>;
      expect(seen.GIVEN).toBe('yes');
      expect(seen).not.toHaveProperty('ABSENT');
      expect(result.stdout).not.toContain('xoxb-bot-only');
    } finally {
      delete process.env.BOT_ONLY_SECRET_FOR_TEST;
    }
  });
});

describe('commandFailure', () => {
  it('is the error execFileSync throws: message, status, signal and both streams', async () => {
    const args = ['-e', 'process.stdout.write("o"); process.stderr.write("not a swarm manager"); process.exitCode = 1'];
    let sync: Record<string, unknown> & Error = new Error() as never;
    try {
      execFileSync(NODE, args, { encoding: 'utf-8', stdio: 'pipe', env: ENV });
    } catch (error) {
      sync = error as never;
    }
    const error = commandFailure(NODE, args, await runChild(NODE, args, { env: ENV, timeout: 20_000 })) as
      | (Error & Record<string, unknown>)
      | undefined;
    expect(error?.message).toBe(sync.message);
    for (const key of ['status', 'signal', 'stdout', 'stderr']) expect(error?.[key], key).toEqual(sync[key]);
  });

  it('is the spawn error itself for a child that did not run to its end, and undefined for a success', async () => {
    const result = await runChild('/nonexistent/ssh', [], { env: ENV, timeout: 5_000 });
    expect(commandFailure('/nonexistent/ssh', [], result)).toBe(result.error);
    expect(commandFailure('true', [], { status: 0, signal: null, stdout: '', stderr: '' })).toBeUndefined();
  });
});
