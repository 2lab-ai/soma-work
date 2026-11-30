import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  classifyEnvironmentScan,
  markedProcesses,
  parseProcArgs,
  processInspectionProblem,
  sessionMembers,
} from '../process-tree';

const me = 501;
const turnStart = Date.parse('Mon Nov 30 18:00:00 2026');
const row = (pid: number, over: Partial<{ ppid: number; uid: number; state: string; started: string }> = {}) => ({
  pid,
  ppid: over.ppid ?? 1,
  uid: over.uid ?? me,
  state: over.state ?? 'S',
  started: over.started ?? 'Mon Nov 30 18:00:05 2026',
});

describe('classifyEnvironmentScan (macOS marker scan)', () => {
  it('returns the pids that hold the marker', () => {
    expect(classifyEnvironmentScan(['10 HAS', '11 NO'], [row(10), row(11)], { uid: me, since: turnStart })).toEqual([
      10,
    ]);
  });

  it('skips a vanished pid, another user, a zombie, and a system binary whose environment the kernel withholds', () => {
    expect(
      classifyEnvironmentScan(
        ['20 ERR 3', '21 NOENV /bin/sleep', '22 NOENV /usr/libexec/x', '23 HAS', '24 HAS'],
        [row(20), row(21), row(22), row(23, { uid: 0 }), row(24, { state: 'Z' })],
        { uid: me, since: turnStart },
      ),
    ).toEqual([]);
  });

  it('skips a withheld environment it cannot belong to the turn: started before it, or with a live parent of its own', () => {
    expect(
      classifyEnvironmentScan(
        ['30 NOENV /Applications/App.app/Contents/MacOS/App', '31 NOENV /Applications/App.app/Contents/MacOS/Helper'],
        [row(30, { started: 'Mon Nov 30 17:00:00 2026' }), row(31, { ppid: 30 })],
        { uid: me, since: turnStart },
      ),
    ).toEqual([]);
  });

  it('an unreadable process is judged by its executable path too (an Apple program that errs is skipped)', () => {
    expect(
      classifyEnvironmentScan(['50 ERR 22'], [{ ...row(50), path: '/usr/libexec/xpcproxy' }], {
        uid: me,
        since: turnStart,
      }),
    ).toEqual([]);
  });

  it('a same-user orphan started during the turn whose environment cannot be read makes the scan incomplete', () => {
    expect(() =>
      classifyEnvironmentScan(['40 NOENV /opt/tool/daemon'], [row(40)], { uid: me, since: turnStart }),
    ).toThrow(/incomplete/);
    expect(() => classifyEnvironmentScan(['41 ERR 1'], [row(41)], { uid: me, since: turnStart })).toThrow(/incomplete/);
  });
});

describe('classifyEnvironmentScan: an app the user launched (macOS)', () => {
  it.each([
    ['in /Applications', '40 NOENV /Applications/Mail Helper.app/Contents/MacOS/Mail Helper', undefined],
    ['in ~/Applications', '41 NOENV /Users/u/Applications/Tool.app/Contents/MacOS/Tool', undefined],
    ['nested in another bundle', '42 NOENV /opt/x/Outer.app/Contents/Frameworks/In.app/Contents/MacOS/In', undefined],
    ['unreadable, judged by its path', '43 ERR 1', '/Applications/Editor.app/Contents/MacOS/Editor'],
  ])('an unreadable app bundle whose parent is launchd is skipped as user-launched — %s', (_label, line, path) => {
    const pid = Number(line.split(' ')[0]);
    expect(classifyEnvironmentScan([line], [{ ...row(pid), path }], { uid: me, since: turnStart })).toEqual([]);
  });

  it('an orphaned unreadable process outside an app bundle still makes the scan incomplete', () => {
    expect(() =>
      classifyEnvironmentScan(['44 NOENV /Applications/tools/daemon'], [row(44)], { uid: me, since: turnStart }),
    ).toThrow(/incomplete/);
    expect(() =>
      classifyEnvironmentScan(['45 NOENV /opt/Thing.app/bin/daemon'], [row(45)], { uid: me, since: turnStart }),
    ).toThrow(/incomplete/);
  });

  it('is a macOS rule: on Linux an unreadable process at such a path is not excused', () => {
    expect(() =>
      classifyEnvironmentScan(['46 ERR 13'], [{ ...row(46), path: '/opt/A.app/Contents/MacOS/A' }], {
        uid: me,
        since: turnStart,
        platform: 'linux',
      }),
    ).toThrow(/incomplete/);
  });
});

describe('parseProcArgs (KERN_PROCARGS2)', () => {
  it('keeps an empty argument as one, so the environment starts where it does', () => {
    const buf = Buffer.concat([
      Buffer.from([3, 0, 0, 0]),
      Buffer.from('/opt/tool\0\0\0\0tool\0\0last\0SOMA_NODE_TURN=abc\0HOME=/x\0\0\0'),
    ]);
    expect(parseProcArgs(buf)).toEqual({ exec: '/opt/tool', env: ['SOMA_NODE_TURN=abc', 'HOME=/x'] });
  });
});

describe('classifyEnvironmentScan on Linux', () => {
  const linux = { uid: me, since: turnStart, platform: 'linux' as const };
  it('an unreadable process started before the turn is skipped; one born in it and orphaned is not', () => {
    expect(classifyEnvironmentScan(['60 ERR 13'], [row(60, { started: 'Mon Nov 30 17:00:00 2026' })], linux)).toEqual(
      [],
    );
    expect(() => classifyEnvironmentScan(['61 ERR 13'], [row(61)], linux)).toThrow(/incomplete/);
    expect(() => classifyEnvironmentScan(['62 ERR 13'], [{ ...row(62), path: '/usr/bin/x' }], linux)).toThrow(
      /incomplete/,
    );
  });
});

/**
 * Whether the kernel shows `pid`'s environment to this user (`ps e` reads it the way the scan does). A Node built with
 * the hardened runtime hides its own: then the scan must skip such a child (it has a live parent), not report it.
 */
async function environmentVisible(pid: number, needle: string): Promise<boolean> {
  if (process.platform === 'linux') return true;
  const { execFileSync } = await import('node:child_process');
  return execFileSync('ps', ['eww', '-o', 'command=', '-p', String(pid)], { encoding: 'utf8' }).includes(needle);
}

describe.runIf(process.platform === 'darwin' || process.platform === 'linux')('markedProcesses on a real child', () => {
  it('finds the marker in a child that was given an empty argument', async () => {
    const { spawn } = await import('node:child_process');
    const turnStartedAt = Date.now();
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)', '', 'x'], {
      stdio: 'ignore',
      env: { ...process.env, SOMA_NODE_TURN: 'empty-arg-marker' },
    });
    try {
      await new Promise((resolve) => setTimeout(resolve, 300));
      const found = await markedProcesses('SOMA_NODE_TURN', 'empty-arg-marker', { since: turnStartedAt });
      if (await environmentVisible(child.pid as number, 'SOMA_NODE_TURN=empty-arg-marker')) {
        expect(found).toContain(child.pid);
      } else {
        expect(found).not.toContain(child.pid);
      }
    } finally {
      child.kill('SIGKILL');
    }
  }, 30_000);
});

/** A Perl on PATH that cannot run `syscall` (as a Homebrew build can be): `answer` is the shell body of its `perl`. */
function fakePerl(answer: string): { dir: string; perl: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rn1-fake-perl-'));
  const perl = path.join(dir, 'perl');
  fs.writeFileSync(perl, `#!/bin/sh\n${answer}\n`, { mode: 0o755 });
  return { dir, perl };
}
const NO_SYSCALL = 'echo "The syscall function is unimplemented at -e line 1." >&2; exit 255';

describe.runIf(process.platform === 'darwin')("the Perl a macOS node runs is Apple's /usr/bin/perl", () => {
  it('with a Perl that has no syscall first on PATH, session ids, the marker scan and the capability check still work', async () => {
    const { spawn, execFileSync } = await import('node:child_process');
    // Shown only when the check fails: every perl on PATH and whether it was built with syscall.
    const which = execFileSync(
      '/bin/sh',
      ['-c', 'for p in $(which -a perl); do echo "$p $("$p" -V:d_syscall 2>&1)"; done; true'],
      { encoding: 'utf8' },
    ).trim();
    const fake = fakePerl(NO_SYSCALL);
    const saved = process.env.PATH;
    process.env.PATH = `${fake.dir}${path.delimiter}${saved ?? ''}`;
    const since = Date.now();
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], {
      detached: true,
      stdio: 'ignore',
      env: { ...process.env, SOMA_NODE_TURN: 'path-perl-marker' },
    });
    try {
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(processInspectionProblem(), `which -a perl: ${which}`).toBeUndefined();
      expect(await sessionMembers(child.pid as number)).toEqual([child.pid]);
      const found = await markedProcesses('SOMA_NODE_TURN', 'path-perl-marker', { since });
      if (await environmentVisible(child.pid as number, 'SOMA_NODE_TURN=path-perl-marker')) {
        expect(found).toContain(child.pid);
      } else {
        expect(found).not.toContain(child.pid);
      }
    } finally {
      child.kill('SIGKILL');
      process.env.PATH = saved;
      fs.rmSync(fake.dir, { recursive: true, force: true });
    }
  }, 30_000);

  it.each([
    ['has no syscall', NO_SYSCALL, /getsid .*The syscall function is unimplemented/],
    ['answers nothing', 'exit 0', /getsid .*no session id/],
    [
      'answers getsid but not the sysctl',
      'case "$2" in *310*) echo "$3 1" ;; *) echo "sysctl: no" >&2; exit 255 ;; esac',
      /KERN_PROCARGS2 .*sysctl: no/,
    ],
    [
      'answers the sysctl with an errno',
      'case "$2" in *310*) echo "$3 1" ;; *) echo "$3 ERR 1" ;; esac',
      /KERN_PROCARGS2 .*errno 1/,
    ],
    [
      'answers the sysctl with an empty buffer',
      'case "$2" in *310*) echo "$3 1" ;; *) echo "$3 OK 0000000000" ;; esac',
      /KERN_PROCARGS2 .*no executable path/,
    ],
    [
      'answers the sysctl with garbage',
      'case "$2" in *310*) echo "$3 1" ;; *) echo "$3 OK zz" ;; esac',
      /KERN_PROCARGS2 .*did not parse/,
    ],
  ])('a Perl that %s fails the capability check, and the reason names it and what failed', (_label, answer, reason) => {
    const fake = fakePerl(answer);
    try {
      const problem = processInspectionProblem(fake.perl);
      expect(problem).toMatch(reason);
      expect(problem).toContain(fake.perl);
    } finally {
      fs.rmSync(fake.dir, { recursive: true, force: true });
    }
  });

  it('a missing Perl fails it too', () => {
    expect(processInspectionProblem('/nonexistent/perl')).toMatch(/\/nonexistent\/perl.*ENOENT/);
  });
});
