/**
 * RN-10a (#1675) — after an update (or a rollback) the agent comes back from the bundle now in place, whichever way it
 * is kept running (`restart.ts`):
 *
 *   launchd   the plist's KeepAlive starts it again after any exit — the agent exits (`EXIT_UPDATE_RESTART`) only when
 *             launchd says it runs this very process (`launchctl print` → pid)
 *   systemd   `Restart=always` (all but the revoked code) — the unit's MainPID is this process
 *   cron      nobody restarts it (nohup, `@reboot`): the agent starts the bundle itself, detached, writes its pid where
 *             `status` · `uninstall` look (`logs/service.pid`), and stays as its supervisor through the trial — starting
 *             it again after a crash, as systemd would, until it is online (or the trial is over)
 *   supervised  a process that supervisor started exits like a service-managed one: the supervisor starts it again
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EXIT_ALREADY_RUNNING, EXIT_FAILURE, EXIT_OK, EXIT_REVOKED, EXIT_UPDATE_RESTART } from '../exit-codes';
import { type RestartModeInput, restartMode, SUPERVISOR_ENV, type SupervisedChild, superviseRestart } from '../restart';
import type { RunCommand } from '../service';

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'soma-restart-'));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const noRun: RunCommand = () => ({ status: 1, stdout: '', stderr: 'not here' });

function launchctlSays(pid: number | undefined): RunCommand {
  return (command, args) => {
    if (command !== 'launchctl' || args[0] !== 'print') return { status: 1, stdout: '', stderr: '' };
    if (pid === undefined || !String(args[1]).startsWith('gui/')) return { status: 113, stdout: '', stderr: '' };
    return { status: 0, stdout: `gui/501/ai.2lab.soma-agent = {\n\tstate = running\n\tpid = ${pid}\n}\n`, stderr: '' };
  };
}

function systemctlSays(pid: number): RunCommand {
  return (command, args) => {
    if (command !== 'systemctl') return { status: 1, stdout: '', stderr: '' };
    if (args.includes('show-environment')) return { status: 0, stdout: '', stderr: '' };
    if (args.includes('MainPID') || args.includes('--property=MainPID')) {
      return { status: 0, stdout: `${pid}\n`, stderr: '' };
    }
    return { status: 0, stdout: 'active\n', stderr: '' };
  };
}

function input(over: Partial<RestartModeInput>): RestartModeInput {
  return {
    platform: 'darwin',
    uid: 501,
    pid: 4242,
    ppid: 1,
    env: {},
    userHome: dir,
    run: noRun,
    ...over,
  };
}

describe('RN-10a — how the agent comes back (restartMode)', () => {
  it('launchd runs this very process: exit, KeepAlive starts the new bundle', () => {
    expect(restartMode(input({ run: launchctlSays(4242) }))).toBe('service');
  });

  it('launchd runs another copy, or none (a run by hand): start it itself', () => {
    expect(restartMode(input({ run: launchctlSays(999) }))).toBe('reexec');
    expect(restartMode(input({ run: launchctlSays(undefined) }))).toBe('reexec');
  });

  it('systemd: the unit’s MainPID is this process — exit, Restart=always starts the new bundle', () => {
    const unitDir = path.join(dir, '.config', 'systemd', 'user');
    fs.mkdirSync(unitDir, { recursive: true });
    fs.writeFileSync(path.join(unitDir, 'soma-agent.service'), '[Service]\n');
    expect(restartMode(input({ platform: 'linux', run: systemctlSays(4242) }))).toBe('service');
    expect(restartMode(input({ platform: 'linux', run: systemctlSays(7) }))).toBe('reexec');
  });

  it('cron (no systemd unit, nohup): start it itself', () => {
    expect(restartMode(input({ platform: 'linux', run: noRun }))).toBe('reexec');
  });

  it('started by an agent supervising the restart (its parent): exit, the supervisor starts it again', () => {
    expect(restartMode(input({ platform: 'linux', ppid: 77, env: { [SUPERVISOR_ENV]: '77' } }))).toBe('service');
    // That supervisor gone (reparented): on its own again.
    expect(restartMode(input({ platform: 'linux', ppid: 1, env: { [SUPERVISOR_ENV]: '77' } }))).toBe('reexec');
  });
});

interface FakeChild extends SupervisedChild {
  exit(code: number | null): void;
  detached: boolean;
}

function fakeSpawner(): {
  spawn: (command: readonly string[], env: Readonly<Record<string, string | undefined>>) => SupervisedChild | undefined;
  children: FakeChild[];
  commands: Array<{ command: readonly string[]; env: Readonly<Record<string, string | undefined>> }>;
} {
  const children: FakeChild[] = [];
  const commands: Array<{ command: readonly string[]; env: Readonly<Record<string, string | undefined>> }> = [];
  let nextPid = 5000;
  return {
    children,
    commands,
    spawn: (command, env) => {
      commands.push({ command, env });
      let resolve: (code: number | null) => void = () => undefined;
      const exited = new Promise<number | null>((r) => {
        resolve = r;
      });
      const child: FakeChild = {
        pid: nextPid++,
        exited,
        detached: false,
        exit: (code) => resolve(code),
        detach: () => {
          child.detached = true;
        },
      };
      children.push(child);
      return child;
    },
  };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

describe('RN-10a — the cron/nohup mode starts the new bundle itself (superviseRestart)', () => {
  const command = ['/usr/bin/node', '/home/me/.soma-agent/bin/soma-agent.mjs', 'run'] as const;

  it('starts it detached with its own pid as the supervisor, writes the pid file, and leaves once it is online', async () => {
    const pidFile = path.join(dir, 'service.pid');
    const spawner = fakeSpawner();
    let online = false;
    const done = superviseRestart({
      command,
      env: { PATH: '/usr/bin', SOMA_AGENT_HOME: '/home/me/.soma-agent' },
      pidFile,
      selfPid: 4242,
      isOnline: (pid) => online && pid === spawner.children[0]?.pid,
      spawn: spawner.spawn,
      sleep: tick,
      log: () => undefined,
    });
    await tick();
    expect(spawner.commands[0]).toEqual({
      command,
      env: { PATH: '/usr/bin', SOMA_AGENT_HOME: '/home/me/.soma-agent', [SUPERVISOR_ENV]: '4242' },
    });
    expect(fs.readFileSync(pidFile, 'utf8').trim()).toBe(String(spawner.children[0].pid));
    online = true;
    expect(await done).toBe(EXIT_OK);
    expect(spawner.children).toHaveLength(1);
    expect(spawner.children[0].detached).toBe(true);
  });

  it('a start that dies before it is online (or rolls back) is started again — the bundle in place decides', async () => {
    const pidFile = path.join(dir, 'service.pid');
    const spawner = fakeSpawner();
    let onlinePid = -1;
    const done = superviseRestart({
      command,
      env: {},
      pidFile,
      selfPid: 4242,
      isOnline: (pid) => pid === onlinePid,
      spawn: spawner.spawn,
      sleep: tick,
      log: () => undefined,
    });
    await tick();
    spawner.children[0].exit(EXIT_FAILURE);
    await new Promise((r) => setTimeout(r, 5));
    spawner.children[1].exit(EXIT_UPDATE_RESTART);
    await new Promise((r) => setTimeout(r, 5));
    expect(spawner.children).toHaveLength(3);
    expect(fs.readFileSync(pidFile, 'utf8').trim()).toBe(String(spawner.children[2].pid));
    onlinePid = spawner.children[2].pid;
    expect(await done).toBe(EXIT_OK);
  });

  it('an exit nobody would restart (stopped, revoked, another agent runs) ends the supervision', async () => {
    for (const code of [EXIT_OK, EXIT_REVOKED, EXIT_ALREADY_RUNNING]) {
      const spawner = fakeSpawner();
      const done = superviseRestart({
        command,
        env: {},
        pidFile: path.join(dir, 'service.pid'),
        selfPid: 4242,
        isOnline: () => false,
        spawn: spawner.spawn,
        sleep: tick,
        log: () => undefined,
      });
      await tick();
      spawner.children[0].exit(code);
      expect(await done).toBe(EXIT_OK);
      expect(spawner.children).toHaveLength(1);
    }
  });

  it('gives up after a bounded number of starts', async () => {
    const spawner = fakeSpawner();
    const done = superviseRestart({
      command,
      env: {},
      pidFile: path.join(dir, 'service.pid'),
      selfPid: 4242,
      isOnline: () => false,
      spawn: (c, e) => {
        const child = spawner.spawn(c, e) as FakeChild;
        setTimeout(() => child.exit(EXIT_FAILURE), 1);
        return child;
      },
      sleep: tick,
      log: () => undefined,
      maxStarts: 4,
    });
    expect(await done).toBe(EXIT_FAILURE);
    expect(spawner.children).toHaveLength(4);
  });

  it('a process that cannot be started at all: restart-failed to the caller (undefined spawn)', async () => {
    const done = superviseRestart({
      command,
      env: {},
      pidFile: path.join(dir, 'service.pid'),
      selfPid: 4242,
      isOnline: () => false,
      spawn: () => undefined,
      sleep: tick,
      log: () => undefined,
    });
    expect(await done).toBe('not-started');
  });

  it('still running but not online when the trial window closes: left running (its own guard decides)', async () => {
    let clock = 0;
    const spawner = fakeSpawner();
    const done = superviseRestart({
      command,
      env: {},
      pidFile: path.join(dir, 'service.pid'),
      selfPid: 4242,
      isOnline: () => false,
      spawn: spawner.spawn,
      sleep: async () => {
        clock += 1_000;
        await tick();
      },
      now: () => clock,
      windowMs: 10_000,
      log: () => undefined,
    });
    expect(await done).toBe(EXIT_OK);
    expect(spawner.children).toHaveLength(1);
    expect(spawner.children[0].detached).toBe(true);
  });
});
