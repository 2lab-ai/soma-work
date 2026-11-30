import { describe, expect, it } from 'vitest';
import { classifyEnvironmentScan, markedProcesses, parseProcArgs } from '../process-tree';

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
      expect(await markedProcesses('SOMA_NODE_TURN', 'empty-arg-marker', { since: turnStartedAt })).toContain(
        child.pid,
      );
    } finally {
      child.kill('SIGKILL');
    }
  }, 30_000);
});

describe.runIf(process.platform === 'darwin')('capability probe diagnostics (CI log)', () => {
  it('prints what the probe sees on this machine', async () => {
    const { execFileSync } = await import('node:child_process');
    const { canReadEnvironments } = await import('../process-tree');
    let codesign = 'n/a';
    try {
      codesign = execFileSync('codesign', ['-dv', '--verbose=4', process.execPath], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      codesign = String((error as { stderr?: string }).stderr ?? error)
        .split('\n')
        .filter((l) => /flags|Runtime/.test(l))
        .join(' ');
    }
    let perl = '';
    try {
      perl = execFileSync(
        'perl',
        [
          '-e',
          'my $mib = pack("i3", 1, 49, $ARGV[0] + 0); my $size = pack("Q", 0); my $r = syscall(202, $mib, 3, 0, $size, 0, 0); print "r=$r errno=", ($! + 0), " size=", unpack("Q", $size), "\\n";',
          String(process.pid),
        ],
        { encoding: 'utf8' },
      ).trim();
    } catch (error) {
      perl = `perl failed: ${(error as Error).message}`;
    }
    console.log(
      `[rn1-diag] canReadEnvironments=${canReadEnvironments()} perl-sysctl: ${perl} codesign: ${codesign.replace(/\s+/g, ' ').slice(0, 300)}`,
    );
    expect(true).toBe(true);
  });
});
