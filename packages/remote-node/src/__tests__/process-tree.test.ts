import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  classifyEnvironmentScan,
  IncompleteScanError,
  isTrustedAppBundle,
  markedProcesses,
  parseProcArgs,
  procArgsVerdict,
  processInspectionProblem,
  sessionMembers,
  verifiedAppBundles,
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

  it('an incomplete scan still hands over what it found: the marked pids ride on the error', () => {
    let error: unknown;
    try {
      classifyEnvironmentScan(['10 HAS', '40 NOENV /opt/tool/daemon', '11 HAS'], [row(10), row(40), row(11)], {
        uid: me,
        since: turnStart,
      });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(IncompleteScanError);
    expect((error as IncompleteScanError).message).toMatch(/incomplete.*pid 40/);
    expect((error as IncompleteScanError).found).toEqual([10, 11]);
  });

  it.each([
    ['an ordinary path', '42 NOENV /opt/a\nb'],
    ['one that starts like a system program', '43 NOENV /usr/bin/x\n/opt/y'],
    ['one that starts like a signed app', '44 NOENV /Applications/A.app/Contents/MacOS/A\n'],
  ])('a NOENV record whose path carries a newline is read whole, and that path excuses nothing — %s', (_label, line) => {
    const pid = Number(line.split(' ')[0]);
    expect(() =>
      classifyEnvironmentScan([line], [row(pid)], { uid: me, since: turnStart, trustedApp: () => true }),
    ).toThrow(/incomplete/);
    // The usual rules still apply to it: started before the turn, it is skipped.
    expect(
      classifyEnvironmentScan([line], [row(pid, { started: 'Mon Nov 30 17:00:00 2026' })], {
        uid: me,
        since: turnStart,
      }),
    ).toEqual([]);
  });

  it.each(['garbage', '12 WHAT', '13 OK 00ff', 'x HAS'])('a malformed record fails the scan — %s', (line) => {
    expect(() => classifyEnvironmentScan([line], [row(12), row(13)], { uid: me, since: turnStart })).toThrow(
      /malformed/,
    );
  });

  it('an empty line (the end of the helper output) is not a record', () => {
    expect(classifyEnvironmentScan(['10 HAS', ''], [row(10)], { uid: me, since: turnStart })).toEqual([10]);
  });

  it('the writable Data volume is not a system location: an unreadable orphan there is not excused', () => {
    expect(() =>
      classifyEnvironmentScan(['45 NOENV /System/Volumes/Data/Users/u/bin/daemon'], [row(45)], {
        uid: me,
        since: turnStart,
      }),
    ).toThrow(/incomplete/);
    expect(() =>
      classifyEnvironmentScan(['46 ERR 1'], [{ ...row(46), path: '/System/Volumes/Data/private/tmp/x' }], {
        uid: me,
        since: turnStart,
      }),
    ).toThrow(/incomplete/);
    expect(() =>
      classifyEnvironmentScan(['48 NOENV /System/Volumes/./Data/Users/u/x'], [row(48)], { uid: me, since: turnStart }),
    ).toThrow(/incomplete/);
    expect(
      classifyEnvironmentScan(['47 NOENV /System/Library/CoreServices/x'], [row(47)], { uid: me, since: turnStart }),
    ).toEqual([]);
  });
});

describe('classifyEnvironmentScan: an app the user launched (macOS)', () => {
  const home = '/Users/u';
  const trustAll = (bundle: string) => bundle.length > 0;

  it.each([
    [
      'in /Applications',
      '40 NOENV /Applications/Mail Helper.app/Contents/MacOS/Mail Helper',
      undefined,
      '/Applications/Mail Helper.app',
    ],
    [
      'in ~/Applications',
      '42 NOENV /Users/u/Applications/Tool.app/Contents/MacOS/Tool',
      undefined,
      '/Users/u/Applications/Tool.app',
    ],
    [
      'a helper bundle inside an app',
      '43 NOENV /Applications/A.app/Contents/Frameworks/A Helper.app/Contents/MacOS/A Helper',
      undefined,
      '/Applications/A.app/Contents/Frameworks/A Helper.app',
    ],
    [
      'unreadable, judged by its path',
      '44 ERR 1',
      '/Applications/Editor.app/Contents/MacOS/Editor',
      '/Applications/Editor.app',
    ],
  ])('an unreadable process of an app bundle whose signature verifies is skipped as user-launched — %s', (_label, line, path, bundle) => {
    const pid = Number(line.split(' ')[0]);
    const asked: string[] = [];
    const trustedApp = (b: string) => {
      asked.push(b);
      return true;
    };
    expect(
      classifyEnvironmentScan([line], [{ ...row(pid), path }], { uid: me, since: turnStart, home, trustedApp }),
    ).toEqual([]);
    expect(asked).toEqual([bundle]);
  });

  it('/System/Applications (sealed system volume) is an Apple program before any signature check', () => {
    const asked: string[] = [];
    const line = '41 NOENV /System/Applications/Notes.app/Contents/MacOS/Notes';
    expect(
      classifyEnvironmentScan([line], [row(41)], {
        uid: me,
        since: turnStart,
        home,
        trustedApp: (b) => asked.push(b) > 0,
      }),
    ).toEqual([]);
    expect(asked).toEqual([]);
  });

  it('a bundle-shaped path alone is not enough: unverified (or no verifier), the scan is incomplete', () => {
    const line = '45 NOENV /Applications/X.app/Contents/MacOS/x';
    expect(() => classifyEnvironmentScan([line], [row(45)], { uid: me, since: turnStart, home })).toThrow(/incomplete/);
    expect(() =>
      classifyEnvironmentScan([line], [row(45)], { uid: me, since: turnStart, home, trustedApp: () => false }),
    ).toThrow(/incomplete/);
  });

  it.each([
    ['outside the Applications folders', '46 NOENV /tmp/work/X.app/Contents/MacOS/x'],
    ['climbing out of them', '47 NOENV /Applications/../tmp/X.app/Contents/MacOS/x'],
    ['not the bundle executable', '48 NOENV /Applications/X.app/Contents/Resources/tool'],
    ['not a bundle at all', '49 NOENV /Applications/tools/daemon'],
  ])('a verified signature does not excuse a process %s', (_label, line) => {
    const pid = Number(line.split(' ')[0]);
    expect(() =>
      classifyEnvironmentScan([line], [row(pid)], { uid: me, since: turnStart, home, trustedApp: trustAll }),
    ).toThrow(/incomplete/);
  });

  it('is a macOS rule: on Linux an unreadable process at such a path is not excused', () => {
    expect(() =>
      classifyEnvironmentScan(['50 ERR 13'], [{ ...row(50), path: '/Applications/A.app/Contents/MacOS/A' }], {
        uid: me,
        since: turnStart,
        platform: 'linux',
        home,
        trustedApp: trustAll,
      }),
    ).toThrow(/incomplete/);
  });
});

describe.runIf(process.platform === 'darwin')('isTrustedAppBundle (codesign on the bundle)', () => {
  it('a fake bundle around a copied signed binary fails — bare, with an Info.plist, and ad-hoc signed as a whole', async () => {
    const { execFileSync } = await import('node:child_process');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rn1-fake-app-'));
    try {
      const bundle = path.join(root, 'Fake.app');
      fs.mkdirSync(path.join(bundle, 'Contents', 'MacOS'), { recursive: true });
      fs.copyFileSync('/bin/ls', path.join(bundle, 'Contents', 'MacOS', 'ls'));
      expect(await isTrustedAppBundle(bundle)).toBe(false);
      fs.writeFileSync(
        path.join(bundle, 'Contents', 'Info.plist'),
        '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleExecutable</key><string>ls</string><key>CFBundleIdentifier</key><string>x.fake</string></dict></plist>',
      );
      fs.utimesSync(bundle, new Date(), new Date(Date.now() + 1_000));
      expect(await isTrustedAppBundle(bundle)).toBe(false);
      execFileSync('/usr/bin/codesign', ['-f', '-s', '-', '-o', 'runtime', '--deep', bundle], { stdio: 'ignore' });
      fs.utimesSync(bundle, new Date(), new Date(Date.now() + 2_000));
      expect(await isTrustedAppBundle(bundle)).toBe(false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);

  it('verifiedAppBundles: only bundles whose check passes, for unreadable same-user orphans of the turn', async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rn1-home-')));
    try {
      const fake = path.join(root, 'Applications', 'Fake.app');
      fs.mkdirSync(path.join(fake, 'Contents', 'MacOS'), { recursive: true });
      fs.copyFileSync('/bin/ls', path.join(fake, 'Contents', 'MacOS', 'ls'));
      const calculator = '/System/Applications/Calculator.app';
      const lines = [`80 NOENV ${fake}/Contents/MacOS/ls`, `81 NOENV ${calculator}/Contents/MacOS/Calculator`];
      const verified = await verifiedAppBundles(lines, [row(80), row(81)], {
        uid: me,
        since: turnStart,
        home: root,
        deadline: Date.now() + 30_000,
      });
      expect(verified.has(fake)).toBe(false);
      expect(verified.has(calculator)).toBe(fs.existsSync(calculator));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);

  it('a trusted verdict is not kept: a resource-only change afterwards fails the next check', async () => {
    const { execFileSync } = await import('node:child_process');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rn1-resealed-app-'));
    try {
      const bundle = path.join(root, 'Sealed.app');
      fs.mkdirSync(path.join(bundle, 'Contents', 'MacOS'), { recursive: true });
      fs.mkdirSync(path.join(bundle, 'Contents', 'Resources'), { recursive: true });
      fs.copyFileSync('/bin/ls', path.join(bundle, 'Contents', 'MacOS', 'ls'));
      fs.writeFileSync(path.join(bundle, 'Contents', 'Resources', 'data.txt'), 'one');
      fs.writeFileSync(
        path.join(bundle, 'Contents', 'Info.plist'),
        '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleExecutable</key><string>ls</string><key>CFBundleIdentifier</key><string>x.sealed</string></dict></plist>',
      );
      execFileSync('/usr/bin/codesign', ['-f', '-s', '-', '--deep', bundle], { stdio: 'ignore' });
      // A requirement this ad-hoc bundle meets stands in for an Apple-anchored one.
      const requirement = 'identifier "x.sealed"';
      expect(await isTrustedAppBundle(bundle, requirement)).toBe(true);
      fs.writeFileSync(path.join(bundle, 'Contents', 'Resources', 'data.txt'), 'two!');
      expect(await isTrustedAppBundle(bundle, requirement)).toBe(false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);

  it.runIf(fs.existsSync('/System/Applications/Calculator.app'))(
    "an Apple-signed app's bundle verifies",
    async () => {
      expect(await isTrustedAppBundle('/System/Applications/Calculator.app')).toBe(true);
    },
    60_000,
  );
});

describe('procArgsVerdict (KERN_PROCARGS2 against the marker)', () => {
  const needle = 'SOMA_NODE_TURN=abc';
  const buffer = (argc: number, rest: string) => Buffer.concat([Buffer.from([argc, 0, 0, 0]), Buffer.from(rest)]);

  it('an empty argv[0] does not make the marker look like an argument', () => {
    expect(procArgsVerdict(buffer(1, '/opt/d\0\0\0\0\0SOMA_NODE_TURN=abc\0A=1\0\0'), needle)).toEqual({
      exec: '/opt/d',
      verdict: 'HAS',
    });
  });

  it('the marker anywhere after the executable counts (argv or env); only the exact token does', () => {
    expect(procArgsVerdict(buffer(2, '/opt/d\0\0d\0SOMA_NODE_TURN=abc\0A=1\0'), needle).verdict).toBe('HAS');
    expect(procArgsVerdict(buffer(1, '/opt/d\0\0d\0SOMA_NODE_TURN=abcd\0A=1\0'), needle).verdict).toBe('NO');
    expect(procArgsVerdict(buffer(1, '/opt/d\0\0d\0XSOMA_NODE_TURN=abc\0A=1\0'), needle).verdict).toBe('NO');
  });

  it('a buffer whose environment the kernel withheld is NOENV', () => {
    expect(procArgsVerdict(buffer(2, '/opt/d\0\0\0d\0x\0'), needle)).toEqual({ exec: '/opt/d', verdict: 'NOENV' });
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
  it('finds the marker in a child whose argv[0] is empty', async () => {
    const { spawn } = await import('node:child_process');
    const turnStartedAt = Date.now();
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], {
      argv0: '',
      stdio: 'ignore',
      // The marker first: an argument walk that took the empty argv[0] for padding would take the marker for it.
      env: { SOMA_NODE_TURN: 'empty-argv0-marker', ...process.env },
    });
    try {
      await new Promise((resolve) => setTimeout(resolve, 300));
      const found = await markedProcesses('SOMA_NODE_TURN', 'empty-argv0-marker', { since: turnStartedAt });
      if (await environmentVisible(child.pid as number, 'SOMA_NODE_TURN=empty-argv0-marker')) {
        expect(found).toContain(child.pid);
      } else {
        expect(found).not.toContain(child.pid);
      }
    } finally {
      child.kill('SIGKILL');
    }
  }, 30_000);

  it('a child whose executable path carries a newline is read correctly (found, or failing the scan when hidden)', async () => {
    const { execFileSync } = await import('node:child_process');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rn1-nl-exe-'));
    const exe = path.join(root, 'tool\nname');
    fs.symlinkSync(process.execPath, exe);
    const turnStartedAt = Date.now();
    // Orphaned at once (its shell leaves), carrying the marker.
    const pid = Number(
      execFileSync('/bin/sh', ['-c', '"$0" -e "setTimeout(() => {}, 20000)" >/dev/null 2>&1 & echo $!', exe], {
        encoding: 'utf8',
        env: { ...process.env, SOMA_NODE_TURN: 'newline-exe-marker' },
      }).trim(),
    );
    try {
      await new Promise((resolve) => setTimeout(resolve, 500));
      const scan = markedProcesses('SOMA_NODE_TURN', 'newline-exe-marker', { since: turnStartedAt });
      if (await environmentVisible(pid, 'SOMA_NODE_TURN=newline-exe-marker')) {
        expect(await scan).toContain(pid);
      } else {
        await expect(scan).rejects.toThrow(new RegExp(`pid ${pid}`));
      }
    } finally {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Gone.
      }
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);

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
