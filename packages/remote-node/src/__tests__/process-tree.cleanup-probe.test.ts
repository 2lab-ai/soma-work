/**
 * #1545 (b) — the RN-1 cleanup items triaged "before RN-5 dispatch" that were still open:
 *
 * - "Cancel signature verification when the scan deadline expires": a signature check still running at the scan's
 *   deadline counted as not verified, but its `codesign` went on (up to a minute) — now it is killed then.
 * - "Probe the required ps invocation before accepting work": the node took work when a `ps` was on PATH, without
 *   running the very listing the cleanup needs — now that listing must run and parse before the node takes work.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  isTrustedAppBundle,
  processListingProblem,
  processTable,
  processTableAsync,
  sessionMembers,
  verifiedAppBundles,
} from '../process-tree';

let dir: string;
beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'process-tree-rn5-')));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * A stand-in `codesign` that ignores SIGTERM, writes its pid and then hangs (review of #1564: a verifier that shrugs off
 * an ordinary kill must still be gone — only SIGKILL ends it).
 */
function hangingVerifier(): { program: string; pidFile: string } {
  const pidFile = path.join(dir, 'verifier.pid');
  const program = path.join(dir, 'codesign');
  fs.writeFileSync(program, `#!/bin/sh\ntrap '' TERM\necho $$ > '${pidFile}'\nwhile :; do sleep 1; done\n`, {
    mode: 0o755,
  });
  return { program, pidFile };
}

async function until(probe: () => boolean, ms = 5_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!probe()) {
    if (Date.now() > deadline) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe('a signature check is cancelled at the scan deadline (#1545 b)', () => {
  it('an aborted check answers false at once and its verifier process is gone', async () => {
    const { program, pidFile } = hangingVerifier();
    const controller = new AbortController();
    const started = Date.now();
    const verdict = isTrustedAppBundle('/Applications/X.app', 'anchor apple generic', {
      program,
      signal: controller.signal,
    });
    await until(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8').trim() !== '');
    const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    expect(alive(pid)).toBe(true);
    controller.abort();
    expect(await verdict).toBe(false);
    expect(Date.now() - started).toBeLessThan(10_000);
    await until(() => !alive(pid));
  }, 20_000);

  it('verifiedAppBundles stops the checks still running at its deadline', async () => {
    const { program, pidFile } = hangingVerifier();
    const home = dir;
    const uid = process.getuid?.() ?? 0;
    const since = Date.now() - 1_000;
    const row = { pid: 4242, ppid: 1, uid, state: 'S', started: new Date().toISOString(), path: '' };
    const lines = ['4242 NOENV /Applications/Hanging.app/Contents/MacOS/Hanging'];
    const pending = verifiedAppBundles(lines, [row], {
      uid,
      since,
      home,
      deadline: Date.now() + 3_000,
      verifier: program,
    });
    // The verifier is running (it hangs: it would run its 30 s past the scan without the cancel).
    await until(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8').trim() !== '', 3_000);
    const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    const trusted = await pending;
    expect(trusted.size).toBe(0);
    await until(() => !alive(pid));
  }, 20_000);
});

describe('the node runs the process listing it needs before it takes work (#1545 b)', () => {
  it('the real listing passes', () => {
    expect(processListingProblem()).toBeUndefined();
  });

  it('a `ps` that is on PATH but cannot give the listing is a reason to refuse work', () => {
    const bin = path.join(dir, 'bin');
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'ps'), '#!/bin/sh\necho "ps: option not supported" >&2\nexit 1\n', { mode: 0o755 });
    expect(processListingProblem({ PATH: bin })).toMatch(/ps/);
    fs.writeFileSync(path.join(bin, 'ps'), '#!/bin/sh\necho garbage\n', { mode: 0o755 });
    expect(processListingProblem({ PATH: bin })).toMatch(/ps/);
  });
});

// Bot review of #1768 at 8cc76c60: a turn's record holds start times from this list, and another agent reads them.
it('a start time in the list is the same whatever time zone this process runs in', async () => {
  const mine = (rows: ReadonlyArray<{ pid: number; started: string }>) =>
    rows.find((row) => row.pid === process.pid)?.started as string;
  const seen: string[] = [];
  try {
    for (const zone of ['Pacific/Auckland', 'America/Los_Angeles']) {
      vi.stubEnv('TZ', zone);
      seen.push(mine(processTable()), mine(await processTableAsync()));
    }
  } finally {
    vi.unstubAllEnvs();
  }
  expect(new Set(seen).size).toBe(1);
  expect(Math.abs(Date.parse(`${seen[0]} UTC`) - performance.timeOrigin)).toBeLessThan(60_000);
});

// Bot review of #1768 at 8215dbb0 and d774c3ff: the sweep holds its one slot as long as these looks take.
it.each([
  ['a process listing', () => processTableAsync(4_000)],
  // Linux reads the sessions without a program.
  ...(process.platform === 'darwin' ? [['a session listing', () => sessionMembers(1, 4_000)] as const] : []),
] as const)(
  '%s that does not answer is ended, and counts as a failed look',
  async (_what, look) => {
    const pidFile = path.join(dir, 'ps.pid');
    fs.writeFileSync(
      path.join(dir, 'ps'),
      `#!/bin/sh\ntrap '' TERM\necho $$ > '${pidFile}'\nfor i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do /bin/sleep 1; done\n`,
      { mode: 0o755 },
    );
    vi.stubEnv('PATH', dir);
    try {
      await expect(look()).rejects.toMatchObject({ name: 'ProcessListError' });
    } finally {
      vi.unstubAllEnvs();
    }
    await until(() => !alive(Number(fs.readFileSync(pidFile, 'utf8').trim())));
  },
  20_000,
);
