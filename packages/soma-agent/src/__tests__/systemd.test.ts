/**
 * The agent's service on Linux (#1610): a `systemd --user` unit when the user has a systemd manager (lingering turned
 * on when allowed), else an `@reboot` crontab line and a nohup start now; `status` and `uninstall` see either. No
 * systemctl, loginctl or crontab runs here: a recording runner stands in. The nohup start command itself runs for real
 * under /bin/sh, with a stand-in program, so its quoting is what a shell reads.
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type AgentLock, acquireAgentLock, processStartTime } from '../cli-processes';
import { writeCredentials } from '../credentials';
import { uninstallService } from '../launchd';
import { missingSandboxPackages, sandboxWarning } from '../linux-sandbox';
import { type CliIo, main } from '../main';
import { markAgentHome } from '../ownership';
import { type AgentPaths, agentPaths } from '../paths';
import { agentServiceSpec, type RunCommand, ServiceError } from '../service';
import { collectStatus, formatStatus } from '../status';
import {
  CRON_MARKER,
  cronLine,
  cronPidPath,
  cronStartCommand,
  installLinuxService,
  renderSystemdUnit,
  systemdUnitPath,
} from '../systemd';

let root: string;
let userHome: string;

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'soma-agent-systemd-')));
  userHome = path.join(root, 'home');
  fs.mkdirSync(userHome);
});
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function registered(paths: AgentPaths = agentPaths(path.join(userHome, '.soma-agent'))): AgentPaths {
  fs.mkdirSync(path.join(userHome, 'soma-work'), { recursive: true, mode: 0o700 });
  fs.mkdirSync(paths.home, { recursive: true, mode: 0o700 });
  markAgentHome(paths, true);
  writeCredentials(paths, {
    version: 1,
    nodeId: 'node_abc',
    url: 'https://soma.example.com',
    name: 'linux box',
    workRoot: path.join(userHome, 'soma-work'),
    publicKey: 'pub',
    privateKey: 'priv',
    registeredAt: '2026-12-04T00:00:00.000Z',
  });
  return paths;
}

const PROGRAM = ['/usr/bin/node', '/home/me/.soma-agent/bin/soma-agent.mjs', 'run'];

/**
 * The agent a service starts, stood in for by this test process: it holds the agent home's lock (as the real agent
 * does once it runs) while "running", and lets it go when stopped. Never a real signal: `kill` goes to the stand-in.
 */
function standInAgent(paths: AgentPaths) {
  let lock: AgentLock | undefined;
  const self = { pid: process.pid, startedAt: processStartTime(process.pid) as string };
  return {
    pid: process.pid,
    start(cron: boolean) {
      if (!lock) lock = acquireAgentLock(paths.run, { self });
      if (cron) fs.writeFileSync(cronPidPath(paths), `${process.pid}\n`);
    },
    stop() {
      lock?.release();
      lock = undefined;
    },
    running: () => lock !== undefined,
  };
}
type StandIn = ReturnType<typeof standInAgent>;

/**
 * systemctl / loginctl / crontab / kill stood in for. `systemd`: the user has a manager (true), has none (false), or
 * has one this session cannot reach (`unreachable`); a restart starts the agent; `linger` is the current setting and
 * whether enabling it is allowed; the crontab lives in `crontab` (undefined: none; `missing`: no crontab program;
 * `unreadable`: it cannot be read). The agent (default: the stand-in for the default home; null: none ever starts)
 * starts on `systemctl restart` and on the nohup start, and stops on `disable` or a `kill` of its pid.
 */
function linuxBox(options: {
  systemd: boolean | 'unreachable';
  linger?: 'yes' | 'no';
  lingerAllowed?: boolean;
  crontab?: string[] | 'missing' | 'unreadable';
  systemdVersion?: number;
  agent?: StandIn | null;
  /** What `systemctl --user is-enabled` says (default enabled). */
  enabled?: boolean;
  /** Lines the user manager's environment has besides PATH (show-environment). */
  managerEnv?: string;
  /** The unit's MainPID (default: the stand-in agent's). */
  mainPid?: number;
  /** `systemctl --user restart` fails. */
  restartFails?: boolean;
  /** Called when an agent is signalled (the user edits their crontab meanwhile …). */
  onKill?: () => void;
  /** `systemctl --user disable` fails with this message. */
  disableFails?: string;
}) {
  const calls: string[][] = [];
  let active = false;
  let linger = options.linger ?? 'no';
  let crontab: string[] | undefined = Array.isArray(options.crontab) ? options.crontab : undefined;
  const agent =
    options.agent === null
      ? undefined
      : (options.agent ?? standInAgent(agentPaths(path.join(userHome, '.soma-agent'))));
  const run: RunCommand = (command, args) => {
    calls.push([command, ...args]);
    const ok = (stdout = '') => ({ status: 0, stdout, stderr: '' });
    if (command === 'systemctl') {
      if (args[0] === '--version') return ok(`systemd ${options.systemdVersion ?? 252} (252.22-1)\n+PAM +AUDIT\n`);
      if (options.systemd === 'unreachable')
        return { status: 1, stdout: '', stderr: 'Failed to connect to bus: No such file or directory' };
      if (!options.systemd) return { status: 1, stdout: '', stderr: 'System has not been booted with systemd' };
      const verb = args[1];
      if (verb === 'show-environment') return ok(`PATH=/usr/bin\n${options.managerEnv ?? ''}`);
      if (verb === 'is-enabled')
        return options.enabled === false ? { status: 1, stdout: 'disabled\n', stderr: '' } : ok('enabled\n');
      if (verb === 'restart' && options.restartFails)
        return { status: 1, stdout: '', stderr: 'Job for soma-agent.service failed' };
      if (verb === 'restart') {
        active = true;
        agent?.start(false);
      }
      if (verb === 'disable' && options.disableFails) return { status: 1, stdout: '', stderr: options.disableFails };
      if (verb === 'disable') {
        active = false;
        agent?.stop();
      }
      if (verb === 'is-active') return active ? ok('active\n') : { status: 3, stdout: 'inactive\n', stderr: '' };
      if (verb === 'show') return ok(active ? `${options.mainPid ?? agent?.pid ?? 4242}\n` : '0\n');
      return ok();
    }
    if (command === 'loginctl') {
      if (args[0] === 'show-user') return ok(`${linger}\n`);
      if (args[0] === 'enable-linger') {
        if (options.lingerAllowed === false) return { status: 1, stdout: '', stderr: 'Access denied' };
        linger = 'yes';
        return ok();
      }
    }
    if (command === 'crontab') {
      if (options.crontab === 'missing') return { status: 127, stdout: '', stderr: 'crontab: not found' };
      if (options.crontab === 'unreadable')
        return { status: 1, stdout: '', stderr: 'crontab: cannot open your crontab: Permission denied' };
      if (args[0] === '-l') {
        return crontab ? ok(`${crontab.join('\n')}\n`) : { status: 1, stdout: '', stderr: 'no crontab for me' };
      }
      if (args[0] === '-r') {
        crontab = undefined;
        return ok();
      }
      crontab = fs.readFileSync(args[0], 'utf8').split('\n').filter(Boolean);
      return ok();
    }
    if (command === '/bin/sh') {
      agent?.start(true);
      return ok();
    }
    if (command === 'kill') {
      if (agent && args[1] === String(agent.pid)) agent.stop();
      options.onKill?.();
      return ok();
    }
    return { status: 127, stdout: '', stderr: `unexpected ${command}` };
  };
  return {
    calls,
    run,
    crontab: () => crontab,
    setCrontab: (lines: string[]) => {
      crontab = lines;
    },
    active: () => active,
    linger: () => linger,
    agent,
  };
}

describe('the systemd user unit', () => {
  it('runs the agent with its env and folder, restarts it always, but not once revoked or without credentials', () => {
    const paths = agentPaths('/home/me/.soma-agent');
    const unit = renderSystemdUnit(
      agentServiceSpec({ paths, programArguments: PROGRAM, environment: { PATH: '/usr/bin:/bin' } }),
    );
    expect(unit).toBe(
      [
        '[Unit]',
        'Description=soma-agent: soma-work remote execution node',
        'ConditionPathExists=/home/me/.soma-agent/credentials.json',
        '',
        '[Service]',
        'Type=simple',
        'ExecStart="/usr/bin/node" "/home/me/.soma-agent/bin/soma-agent.mjs" "run"',
        'WorkingDirectory=/home/me/.soma-agent',
        'Environment="PATH=/usr/bin:/bin"',
        'Environment="SOMA_AGENT_HOME=/home/me/.soma-agent"',
        'Restart=always',
        'RestartSec=5',
        'RestartPreventExitStatus=3',
        'StandardOutput=append:/home/me/.soma-agent/logs/agent.out.log',
        'StandardError=append:/home/me/.soma-agent/logs/agent.err.log',
        '',
        '[Install]',
        'WantedBy=default.target',
        '',
      ].join('\n'),
    );
  });

  it('quotes what systemd would read otherwise: spaces, quotes, backslashes, % specifiers; $ only in ExecStart', () => {
    const paths = agentPaths('/home/me/my "agent" 100%');
    const unit = renderSystemdUnit(
      agentServiceSpec({ paths, programArguments: ['/opt/a b/node', 'x\\y', 'run'], environment: { PATH: '/p$HOME' } }),
    );
    expect(unit).toContain('ExecStart="/opt/a b/node" "x\\\\y" "run"');
    // Environment= expands no variables: a literal $ stays one (review R1 of #1616); ExecStart= would expand it.
    expect(unit).toContain('Environment="PATH=/p$HOME"');
    expect(unit).toContain('Environment="SOMA_AGENT_HOME=/home/me/my \\"agent\\" 100%%"');
    expect(unit).toContain('WorkingDirectory=/home/me/my "agent" 100%%');
  });

  it('refuses a line break in any value', () => {
    const paths = agentPaths('/home/me/.soma-agent');
    expect(() =>
      renderSystemdUnit(
        agentServiceSpec({ paths, programArguments: PROGRAM, environment: { PATH: '/a\nExecStart=/x' } }),
      ),
    ).toThrow(ServiceError);
  });
});

describe('review R1 of #1616: what the unit says, as systemd reads it', () => {
  it('an agent home with a $ in it: SOMA_AGENT_HOME, the folder and the condition all name that very folder', () => {
    const paths = agentPaths('/srv/agent$cache');
    const unit = renderSystemdUnit(
      agentServiceSpec({ paths, programArguments: ['/usr/bin/node', '/srv/a$b.mjs', 'run'], environment: {} }),
    );
    expect(unit).toContain('Environment="SOMA_AGENT_HOME=/srv/agent$cache"');
    expect(unit).toContain('WorkingDirectory=/srv/agent$cache');
    expect(unit).toContain('ConditionPathExists=/srv/agent$cache/credentials.json');
    expect(unit).toContain('ExecStart="/usr/bin/node" "/srv/a$$b.mjs" "run"');
  });

  it('systemd older than 240 (RHEL 8) has no append: output — the logs go to the journal', () => {
    const paths = agentPaths('/home/me/.soma-agent');
    const unit = renderSystemdUnit(agentServiceSpec({ paths, programArguments: PROGRAM, environment: {} }), {
      appendLogs: false,
    });
    expect(unit).not.toMatch(/StandardOutput|StandardError/);
  });
});

describe('install-service on Linux', { timeout: 30_000 }, () => {
  it('with a systemd user manager: writes the unit, reloads, enables and (re)starts it, turns lingering on', async () => {
    const paths = registered();
    const box = linuxBox({ systemd: true, linger: 'no' });
    const result = await installLinuxService({
      paths,
      userHome,
      uid: 1000,
      userName: 'me',
      programArguments: PROGRAM,
      environment: { PATH: '/usr/bin:/bin' },
      run: box.run,
    });
    const unit = systemdUnitPath(userHome);
    expect(unit).toBe(path.join(userHome, '.config', 'systemd', 'user', 'soma-agent.service'));
    expect(result).toMatchObject({ kind: 'systemd', definition: unit });
    expect(fs.readFileSync(unit, 'utf8')).toBe(
      renderSystemdUnit(agentServiceSpec({ paths, programArguments: PROGRAM, environment: { PATH: '/usr/bin:/bin' } })),
    );
    expect(fs.statSync(unit).mode & 0o777).toBe(0o644);
    expect(fs.statSync(paths.logs).mode & 0o777).toBe(0o700);
    const systemctl = box.calls.filter(([c]) => c === 'systemctl').map((c) => c.slice(1).join(' '));
    expect(systemctl).toEqual([
      '--user show-environment', // where the unit goes: the manager's XDG_CONFIG_HOME (review R2 of #1616)
      '--user show-environment',
      '--version',
      '--user daemon-reload',
      '--user enable soma-agent.service',
      '--user restart soma-agent.service',
      // The start confirmed (review R1 of #1616): active, and its main pid is the agent that holds the home's lock.
      '--user is-active soma-agent.service',
      '--user show --property=MainPID --value soma-agent.service',
    ]);
    expect(box.active()).toBe(true);
    expect(box.linger()).toBe('yes');
    expect(result.notes.join('\n')).toMatch(/turned lingering on/);
    // No privilege anywhere, and nothing written to the crontab.
    for (const call of box.calls) expect(call[0]).not.toBe('sudo');
    expect(box.calls.filter(([c, a]) => c === 'crontab' && a !== '-l')).toEqual([]);
  });

  it('lingering already on: left alone', async () => {
    const box = linuxBox({ systemd: true, linger: 'yes' });
    const result = await installLinuxService({
      paths: registered(),
      userHome,
      uid: 1000,
      programArguments: PROGRAM,
      environment: {},
      run: box.run,
    });
    expect(box.calls.filter(([c, a]) => c === 'loginctl' && a === 'enable-linger')).toEqual([]);
    expect(result.notes.join('\n')).toMatch(/lingering is on/);
  });

  it('lingering not allowed: installed all the same, and the note says what an administrator runs', async () => {
    const box = linuxBox({ systemd: true, linger: 'no', lingerAllowed: false });
    const result = await installLinuxService({
      paths: registered(),
      userHome,
      uid: 1000,
      userName: 'me',
      programArguments: PROGRAM,
      environment: {},
      run: box.run,
    });
    expect(box.active()).toBe(true);
    expect(result.notes.join('\n')).toContain('sudo loginctl enable-linger me');
    expect(result.notes.join('\n')).toMatch(/stops when you log out/);
  });

  it('a systemctl step that fails is reported', async () => {
    const paths = registered();
    const box = linuxBox({ systemd: true });
    const run: RunCommand = (command, args) =>
      command === 'systemctl' && args[1] === 'restart'
        ? { status: 1, stdout: '', stderr: 'Job for soma-agent.service failed' }
        : box.run(command, args);
    const error = await installLinuxService({
      paths,
      userHome,
      uid: 1000,
      programArguments: PROGRAM,
      environment: {},
      run,
    }).catch((e) => e);
    expect(error).toBeInstanceOf(ServiceError);
    expect(error.message).toMatch(/restart soma-agent.service failed.*Job for soma-agent.service failed/);
  });

  it('no systemd user manager: an @reboot line joins the crontab (others kept, an earlier one replaced) and the agent starts now', async () => {
    const paths = registered();
    const box = linuxBox({ systemd: false, crontab: ['0 3 * * * /usr/bin/backup', `@reboot old ${CRON_MARKER}`] });
    const result = await installLinuxService({
      paths,
      userHome,
      uid: 1000,
      programArguments: PROGRAM,
      environment: { PATH: '/usr/bin:/bin' },
      run: box.run,
    });
    expect(result).toMatchObject({ kind: 'cron', definition: 'crontab' });
    const spec = agentServiceSpec({ paths, programArguments: PROGRAM, environment: { PATH: '/usr/bin:/bin' } });
    const start = cronStartCommand(spec, cronPidPath(paths));
    expect(box.crontab()).toEqual(['0 3 * * * /usr/bin/backup', cronLine(start)]);
    expect(box.calls).toContainEqual(['/bin/sh', '-c', start]);
    expect(result.notes.join('\n')).toMatch(/nohup.*@reboot/);
    expect(fs.existsSync(systemdUnitPath(userHome))).toBe(false);
  });

  it('neither systemd nor crontab: refused, saying what to install', async () => {
    const box = linuxBox({ systemd: false, crontab: 'missing' });
    const error = await installLinuxService({
      paths: registered(),
      userHome,
      uid: 1000,
      programArguments: PROGRAM,
      environment: {},
      run: box.run,
    }).catch((e) => e);
    expect(error).toBeInstanceOf(ServiceError);
    expect(error.message).toMatch(/neither a systemd user manager.*nor crontab/);
  });

  it('a % in a path cannot go in a crontab line: refused before anything is written', async () => {
    const paths = registered(agentPaths(path.join(userHome, 'agent 100%')));
    const box = linuxBox({ systemd: false });
    const error = await installLinuxService({
      paths,
      userHome,
      uid: 1000,
      programArguments: PROGRAM,
      environment: {},
      run: box.run,
    }).catch((e) => e);
    expect(error).toBeInstanceOf(ServiceError);
    expect(box.crontab()).toBeUndefined();
  });
});

describe('the nohup start command, run by a real /bin/sh', { timeout: 30_000 }, () => {
  it('starts the program in its folder with its env, in the background, and writes its pid — paths with spaces and quotes intact', async () => {
    const odd = path.join(root, "it's a folder");
    const paths = agentPaths(path.join(odd, 'home'));
    fs.mkdirSync(paths.logs, { recursive: true });
    const program = path.join(odd, 'fake node');
    const seen = path.join(odd, 'seen.txt');
    fs.writeFileSync(
      program,
      `#!/bin/sh\nprintf '%s|%s|%s|%s\\n' "$*" "$PWD" "$SOMA_AGENT_HOME" "$PATH" > '${seen.replace(/'/g, `'\\''`)}'\n`,
      { mode: 0o755 },
    );
    const spec = agentServiceSpec({
      paths,
      programArguments: [program, '/x/soma-agent.mjs', 'run'],
      environment: { PATH: '/usr/bin:/bin' },
    });
    const pidFile = cronPidPath(paths);
    const result = spawnSync('/bin/sh', ['-c', cronStartCommand(spec, pidFile)], { encoding: 'utf8', timeout: 10_000 });
    expect(result.status).toBe(0);
    // In the background: on a loaded machine it may take a while to start.
    for (let i = 0; i < 750 && !fs.existsSync(seen); i += 1) await new Promise((r) => setTimeout(r, 20));
    expect(fs.readFileSync(seen, 'utf8')).toBe(
      `/x/soma-agent.mjs run|${fs.realpathSync(paths.home)}|${paths.home}|/usr/bin:/bin\n`,
    );
    expect(Number(fs.readFileSync(pidFile, 'utf8').trim())).toBeGreaterThan(0);
  });
});

describe('status and uninstall on Linux', { timeout: 30_000 }, () => {
  it('status reports the systemd unit, installed and active', async () => {
    const paths = registered();
    const box = linuxBox({ systemd: true });
    await installLinuxService({ paths, userHome, uid: 1000, programArguments: PROGRAM, environment: {}, run: box.run });
    const report = collectStatus({ paths, userHome, uid: 1000, run: box.run, platform: 'linux' });
    expect(report.service).toMatchObject({
      kind: 'systemd',
      definition: systemdUnitPath(userHome),
      installed: true,
      loaded: true,
    });
  });

  it('status reports the crontab line', async () => {
    const paths = registered();
    const box = linuxBox({ systemd: false });
    await installLinuxService({ paths, userHome, uid: 1000, programArguments: PROGRAM, environment: {}, run: box.run });
    const report = collectStatus({ paths, userHome, uid: 1000, run: box.run, platform: 'linux' });
    // The agent the nohup start ran holds the home's lock (review R1 of #1616: the start is confirmed).
    expect(report.service).toMatchObject({ kind: 'cron', definition: 'crontab', installed: true, loaded: true });
  });

  it('uninstall stops and disables the unit, removes it and reloads; the work root stays', async () => {
    const paths = registered();
    const box = linuxBox({ systemd: true });
    await installLinuxService({ paths, userHome, uid: 1000, programArguments: PROGRAM, environment: {}, run: box.run });
    box.calls.length = 0;
    const result = await uninstallService({
      paths,
      userHome,
      uid: 1000,
      run: box.run,
      platform: 'linux',
      sleep: async () => undefined,
    });
    expect(box.calls).toContainEqual(['systemctl', '--user', 'disable', '--now', 'soma-agent.service']);
    expect(box.calls).toContainEqual(['systemctl', '--user', 'daemon-reload']);
    expect(box.active()).toBe(false);
    expect(fs.existsSync(systemdUnitPath(userHome))).toBe(false);
    expect(result.removed).toContain(systemdUnitPath(userHome));
    expect(fs.existsSync(paths.home)).toBe(false);
    expect(result.workRootKept).toBe(path.join(userHome, 'soma-work'));
  });

  it('uninstall removes the crontab line and only that line', async () => {
    const paths = registered();
    const box = linuxBox({ systemd: false, crontab: ['0 3 * * * /usr/bin/backup'] });
    await installLinuxService({ paths, userHome, uid: 1000, programArguments: PROGRAM, environment: {}, run: box.run });
    await uninstallService({
      paths,
      userHome,
      uid: 1000,
      run: box.run,
      platform: 'linux',
      sleep: async () => undefined,
    });
    expect(box.crontab()).toEqual(['0 3 * * * /usr/bin/backup']);
    expect(fs.existsSync(paths.home)).toBe(false);
  });

  it('uninstall of the only crontab line removes the crontab', async () => {
    const paths = registered();
    const box = linuxBox({ systemd: false });
    await installLinuxService({ paths, userHome, uid: 1000, programArguments: PROGRAM, environment: {}, run: box.run });
    await uninstallService({
      paths,
      userHome,
      uid: 1000,
      run: box.run,
      platform: 'linux',
      sleep: async () => undefined,
    });
    expect(box.crontab()).toBeUndefined();
    expect(box.calls).toContainEqual(['crontab', '-r']);
  });
});

describe('the soma-agent command picks the service by platform', { timeout: 30_000 }, () => {
  function io(platform: NodeJS.Platform, run: RunCommand, out: string[], err: string[]): CliIo {
    return {
      env: { SOMA_AGENT_HOME: path.join(userHome, '.soma-agent'), PATH: '/usr/bin:/bin', USER: 'me' },
      userHome,
      uid: 1000,
      platform,
      execPath: '/usr/bin/node',
      scriptPath: '/home/me/.soma-agent/bin/soma-agent.mjs',
      stdout: (text) => out.push(text),
      stderr: (text) => err.push(text),
      run,
    };
  }

  it('Linux: install-service says which mode it used', async () => {
    registered();
    const box = linuxBox({ systemd: true, linger: 'no', lingerAllowed: false });
    const out: string[] = [];
    const err: string[] = [];
    expect(await main(['install-service'], io('linux', box.run, out, err))).toBe(0);
    expect(err).toEqual([]);
    expect(out.join('')).toContain(`installed ${systemdUnitPath(userHome)}`);
    expect(out.join('')).toContain('started with systemd --user');
    expect(out.join('')).toContain('sudo loginctl enable-linger me');
  });

  it('macOS over a remote login: install-service says it went into user/<uid>', async () => {
    registered();
    const run: RunCommand = (_command, args) =>
      args[0] === 'bootstrap' && args[1].startsWith('gui/')
        ? { status: 125, stdout: '', stderr: 'Bootstrap failed: 125: Domain does not support specified action' }
        : args[0] === 'bootstrap'
          ? { status: 0, stdout: '', stderr: '' }
          : { status: 113, stdout: '', stderr: '' };
    const out: string[] = [];
    expect(await main(['install-service'], io('darwin', run, out, []))).toBe(0);
    expect(out.join('')).toContain('loaded into user/1000');
    expect(out.join('')).toMatch(/no login session here/);
  });

  it('any other platform: a clear refusal, nothing written', async () => {
    registered();
    const err: string[] = [];
    expect(
      await main(
        ['install-service'],
        io('win32', () => ({ status: 1, stdout: '', stderr: '' }), [], err),
      ),
    ).toBe(1);
    expect(err.join('')).toMatch(/macOS \(launchd\) and Linux \(systemd --user, or cron\) only; this machine is win32/);
    expect(fs.existsSync(path.join(userHome, 'Library'))).toBe(false);
    expect(fs.existsSync(path.join(userHome, '.config'))).toBe(false);
  });
});

describe('the CLI sandbox on Linux: bubblewrap and socat (#1610)', () => {
  function binWith(...programs: string[]): string {
    const dir = fs.mkdtempSync(path.join(root, 'bin-'));
    for (const program of programs) fs.writeFileSync(path.join(dir, program), '#!/bin/sh\n', { mode: 0o755 });
    return dir;
  }

  it('Linux without them: both named, with the package that brings each; with them, nothing', () => {
    expect(missingSandboxPackages('linux', binWith())).toEqual(['bubblewrap', 'socat']);
    expect(missingSandboxPackages('linux', binWith('bwrap'))).toEqual(['socat']);
    expect(missingSandboxPackages('linux', binWith('bwrap', 'socat'))).toEqual([]);
    expect(sandboxWarning(['bubblewrap', 'socat'])).toMatch(
      /needs bubblewrap and socat.*apt-get install -y bubblewrap socat/,
    );
    expect(sandboxWarning([])).toBeUndefined();
  });

  it('macOS needs neither', () => {
    expect(missingSandboxPackages('darwin', binWith())).toEqual([]);
  });

  it('status on Linux reports what is missing; on macOS there is no sandbox line', () => {
    const paths = registered();
    const box = linuxBox({ systemd: true });
    const linux = collectStatus({
      paths,
      userHome,
      uid: 1000,
      run: box.run,
      platform: 'linux',
      missingSandbox: ['socat'],
    });
    expect(linux.sandboxMissing).toEqual(['socat']);
    expect(formatStatus(linux)).toMatch(/^sandbox {5}missing socat/m);
    const mac = collectStatus({ paths, userHome, uid: 501, run: () => ({ status: 113, stdout: '', stderr: '' }) });
    expect(mac.sandboxMissing).toBeUndefined();
    expect(formatStatus(mac)).not.toMatch(/^sandbox/m);
  });
});

describe('review R1 of #1616: a started service is confirmed, an unreachable one is not taken as stopped', {
  timeout: 30_000,
}, () => {
  const quick = { startWaitMs: 400, sleep: (ms: number) => new Promise<void>((r) => setTimeout(r, ms)) };

  it('cron: the nohup start “succeeded” but no agent runs — install-service fails and shows the log', async () => {
    const paths = registered();
    fs.mkdirSync(paths.logs, { recursive: true });
    fs.writeFileSync(path.join(paths.logs, 'agent.err.log'), 'node: cannot open the bundle\n');
    const box = linuxBox({ systemd: false, agent: null });
    const error = await installLinuxService({
      paths,
      userHome,
      uid: 1000,
      programArguments: PROGRAM,
      environment: {},
      run: box.run,
      ...quick,
    }).catch((e) => e);
    expect(error).toBeInstanceOf(ServiceError);
    expect(error.message).toMatch(/did not start/);
    expect(error.message).toContain('node: cannot open the bundle');
  });

  it('cron: the agent the nohup start ran holds the lock — confirmed', async () => {
    const paths = registered();
    const box = linuxBox({ systemd: false });
    const result = await installLinuxService({
      paths,
      userHome,
      uid: 1000,
      programArguments: PROGRAM,
      environment: {},
      run: box.run,
      ...quick,
    });
    expect(result.kind).toBe('cron');
    expect(box.agent?.running()).toBe(true);
  });

  it('systemd: restart answered 0 but the agent never took the lock — install-service fails', async () => {
    const paths = registered();
    const box = linuxBox({ systemd: true, agent: null });
    const error = await installLinuxService({
      paths,
      userHome,
      uid: 1000,
      programArguments: PROGRAM,
      environment: {},
      run: box.run,
      ...quick,
    }).catch((e) => e);
    expect(error).toBeInstanceOf(ServiceError);
    expect(error.message).toMatch(/did not start/);
  });

  it('a unit installed, its user manager unreachable from this session: refused — the unit stays, no crontab line, nothing started', async () => {
    const paths = registered();
    const unit = systemdUnitPath(userHome);
    fs.mkdirSync(path.dirname(unit), { recursive: true });
    fs.writeFileSync(unit, '[Unit] the running one\n');
    const box = linuxBox({ systemd: 'unreachable' });
    const error = await installLinuxService({
      paths,
      userHome,
      uid: 1000,
      programArguments: PROGRAM,
      environment: {},
      run: box.run,
      ...quick,
    }).catch((e) => e);
    expect(error).toBeInstanceOf(ServiceError);
    expect(error.message).toMatch(/cannot reach the systemd user manager/);
    expect(fs.readFileSync(unit, 'utf8')).toBe('[Unit] the running one\n');
    expect(box.crontab()).toBeUndefined();
    expect(box.calls.filter(([c]) => c === '/bin/sh')).toEqual([]);
  });

  it('…and status says it cannot tell, instead of “not loaded”', () => {
    const paths = registered();
    const unit = systemdUnitPath(userHome);
    fs.mkdirSync(path.dirname(unit), { recursive: true });
    fs.writeFileSync(unit, '[Unit]\n');
    const report = collectStatus({
      paths,
      userHome,
      uid: 1000,
      run: linuxBox({ systemd: 'unreachable' }).run,
      platform: 'linux',
    });
    expect(report.service.loaded).toBe(false);
    expect(report.service.problem).toMatch(/cannot reach the systemd user manager/);
    expect(formatStatus(report)).toMatch(/cannot reach the systemd user manager/);
  });

  it('…and uninstall refuses before removing anything', async () => {
    const paths = registered();
    const unit = systemdUnitPath(userHome);
    fs.mkdirSync(path.dirname(unit), { recursive: true });
    fs.writeFileSync(unit, '[Unit]\n');
    const box = linuxBox({ systemd: 'unreachable' });
    const error = await uninstallService({
      paths,
      userHome,
      uid: 1000,
      run: box.run,
      platform: 'linux',
      sleep: async () => undefined,
    }).catch((e) => e);
    expect(error).toBeInstanceOf(ServiceError);
    expect(fs.existsSync(unit)).toBe(true);
    expect(fs.existsSync(paths.credentials)).toBe(true);
  });

  it('a crontab that cannot be read is not an empty one: uninstall refuses and keeps the home', async () => {
    const paths = registered();
    const box = linuxBox({ systemd: false, crontab: 'unreadable' });
    const error = await uninstallService({
      paths,
      userHome,
      uid: 1000,
      run: box.run,
      platform: 'linux',
      sleep: async () => undefined,
    }).catch((e) => e);
    expect(error).toBeInstanceOf(ServiceError);
    expect(error.message).toMatch(/cannot read the crontab/);
    expect(fs.existsSync(paths.credentials)).toBe(true);
  });

  it('…and install-service refuses too, instead of writing a crontab of one line', async () => {
    const paths = registered();
    const box = linuxBox({ systemd: false, crontab: 'unreadable' });
    const error = await installLinuxService({
      paths,
      userHome,
      uid: 1000,
      programArguments: PROGRAM,
      environment: {},
      run: box.run,
      ...quick,
    }).catch((e) => e);
    expect(error).toBeInstanceOf(ServiceError);
    expect(error.message).toMatch(/cannot read the crontab/);
    expect(box.calls.filter(([c, a]) => c === 'crontab' && a !== '-l')).toEqual([]);
  });

  it('systemd 239: the unit leaves output to the journal, and the note says where to look', async () => {
    const paths = registered();
    const box = linuxBox({ systemd: true, systemdVersion: 239, linger: 'yes' });
    const result = await installLinuxService({
      paths,
      userHome,
      uid: 1000,
      programArguments: PROGRAM,
      environment: {},
      run: box.run,
      ...quick,
    });
    expect(fs.readFileSync(systemdUnitPath(userHome), 'utf8')).not.toMatch(/StandardOutput/);
    expect(result.notes.join('\n')).toContain('journalctl --user -u soma-agent');
  });

  it('uninstall of a live cron-run agent: TERM to that agent, its lock waited for, then the home goes', async () => {
    const paths = registered();
    const box = linuxBox({ systemd: false });
    await installLinuxService({
      paths,
      userHome,
      uid: 1000,
      programArguments: PROGRAM,
      environment: {},
      run: box.run,
      ...quick,
    });
    expect(box.agent?.running()).toBe(true);
    await uninstallService({
      paths,
      userHome,
      uid: 1000,
      run: box.run,
      platform: 'linux',
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    });
    expect(box.calls).toContainEqual(['kill', '-TERM', String(process.pid)]);
    expect(box.agent?.running()).toBe(false);
    expect(fs.existsSync(paths.home)).toBe(false);
  });

  it('a pid file naming a live process that is not the agent (a reused pid): no signal goes to it', async () => {
    const paths = registered();
    const other = spawnSync('/bin/sh', ['-c', 'sleep 30 >/dev/null 2>&1 & echo $!'], { encoding: 'utf8' });
    const pid = Number(other.stdout.trim());
    try {
      fs.mkdirSync(paths.logs, { recursive: true });
      fs.writeFileSync(cronPidPath(paths), `${pid}\n`);
      const box = linuxBox({ systemd: false, crontab: [`@reboot x ${CRON_MARKER}`], agent: null });
      await uninstallService({
        paths,
        userHome,
        uid: 1000,
        run: box.run,
        platform: 'linux',
        sleep: async () => undefined,
      });
      expect(box.calls.filter(([c]) => c === 'kill')).toEqual([]);
      expect(fs.existsSync(paths.home)).toBe(false);
    } finally {
      process.kill(pid, 'SIGKILL');
    }
  });
});

// Review R1 of #1616 (I5, I6): what status --json tells the installer before it replaces anything in the agent home,
// and whether the agent that runs is the bundle on disk.
describe('status: the home as the agent judges it, and the bundle the running agent came from', () => {
  const run: RunCommand = () => ({ status: 113, stdout: '', stderr: '' });

  it('a registered home is the agent’s; a marker that is not the agent’s, or files without one, are not — and say why', () => {
    const paths = registered();
    expect(collectStatus({ paths, userHome, uid: 501, run })).toMatchObject({ homeKind: 'agent' });
    fs.writeFileSync(path.join(paths.home, 'owned.json'), '{"not":"the agent marker"}\n');
    const damaged = collectStatus({ paths, userHome, uid: 501, run });
    expect(damaged.homeKind).toBe('damaged');
    expect(damaged.homeProblem).toMatch(/not the agent's marker/);
    const other = agentPaths(path.join(root, 'someone-else'));
    fs.mkdirSync(other.home);
    fs.writeFileSync(path.join(other.home, 'notes.txt'), 'mine\n');
    expect(collectStatus({ paths: other, userHome, uid: 501, run })).toMatchObject({ homeKind: 'foreign' });
    expect(collectStatus({ paths: agentPaths(path.join(root, 'nowhere')), userHome, uid: 501, run }).homeKind).toBe(
      'missing',
    );
  });

  it('an agent path that is a link out of the home: the home is the agent’s but has a problem', () => {
    const paths = registered();
    const outside = path.join(root, 'outside');
    fs.mkdirSync(outside);
    fs.symlinkSync(outside, paths.run);
    const report = collectStatus({ paths, userHome, uid: 501, run });
    expect(report.homeKind).toBe('agent');
    expect(report.homeProblem).toMatch(/is a link/);
  });

  it('the running agent’s bundleSha256 from its state.json', () => {
    const paths = registered();
    fs.writeFileSync(
      paths.state,
      JSON.stringify({
        version: 1,
        pid: process.pid,
        processStartedAt: processStartTime(process.pid),
        nodeId: 'node_abc',
        connection: 'online',
        since: new Date().toISOString(),
        channels: 0,
        bundleSha256: 'c'.repeat(64),
      }),
    );
    const report = collectStatus({ paths, userHome, uid: 501, run });
    expect(report.agent).toMatchObject({ running: true, bundleSha256: 'c'.repeat(64) });
  });
});

// Review R2 of #1616.
describe('review R2 of #1616: the Linux service, as the installer and uninstall need it', { timeout: 30_000 }, () => {
  const quick = { startWaitMs: 400, sleep: (ms: number) => new Promise<void>((r) => setTimeout(r, ms)) };

  it('J5: a unit that runs but is not enabled is reported so, with the lingering state', async () => {
    const paths = registered();
    const box = linuxBox({ systemd: true, linger: 'yes', enabled: false });
    await installLinuxService({
      paths,
      userHome,
      uid: 1000,
      programArguments: PROGRAM,
      environment: {},
      run: box.run,
      ...quick,
    });
    const report = collectStatus({ paths, userHome, uid: 1000, run: box.run, platform: 'linux' });
    expect(report.service).toMatchObject({
      kind: 'systemd',
      installed: true,
      loaded: true,
      enabled: false,
      linger: 'yes',
      copies: 1,
    });
  });

  it('J5: runs() — the unit and the @reboot line name this agent file, whatever its characters', async () => {
    const paths = registered();
    const agentJs = path.join(userHome, "my $agent's 100%", 'soma-agent.mjs');
    const systemd = linuxBox({ systemd: true, linger: 'yes' });
    await installLinuxService({
      paths,
      userHome,
      uid: 1000,
      programArguments: ['/usr/bin/node', agentJs, 'run'],
      environment: {},
      run: systemd.run,
      ...quick,
    });
    const status = (run: RunCommand) =>
      collectStatus({ paths, userHome, uid: 1000, run, platform: 'linux', agentFile: agentJs });
    expect(status(systemd.run).service.runsAgent).toBe(true);
    expect(
      collectStatus({ paths, userHome, uid: 1000, run: systemd.run, platform: 'linux', agentFile: '/other.mjs' })
        .service.runsAgent,
    ).toBe(false);
  });

  it('J5: …and the @reboot line (a quote in the path)', async () => {
    const paths = registered();
    const agentJs = path.join(userHome, "it's", 'soma-agent.mjs');
    const cron = linuxBox({ systemd: false });
    await installLinuxService({
      paths,
      userHome,
      uid: 1000,
      programArguments: ['/usr/bin/node', agentJs, 'run'],
      environment: {},
      run: cron.run,
      ...quick,
    });
    expect(
      collectStatus({ paths, userHome, uid: 1000, run: cron.run, platform: 'linux', agentFile: agentJs }).service
        .runsAgent,
    ).toBe(true);
    expect(
      collectStatus({ paths, userHome, uid: 1000, run: cron.run, platform: 'linux', agentFile: '/other.mjs' }).service
        .runsAgent,
    ).toBe(false);
  });

  it('bot R2: the @reboot payload runs under /bin/sh, whatever SHELL the crontab sets', async () => {
    const paths = registered();
    const box = linuxBox({ systemd: false });
    await installLinuxService({
      paths,
      userHome,
      uid: 1000,
      programArguments: PROGRAM,
      environment: {},
      run: box.run,
      ...quick,
    });
    const line = (box.crontab() ?? []).find((l) => l.includes(CRON_MARKER)) as string;
    expect(line.startsWith("@reboot /bin/sh -c '")).toBe(true);
  });

  it('bot R2: confirmStarted — a lock held by another pid than the unit’s main process is not the service’s agent', async () => {
    const paths = registered();
    const box = linuxBox({ systemd: true, mainPid: 4242 });
    const error = await installLinuxService({
      paths,
      userHome,
      uid: 1000,
      programArguments: PROGRAM,
      environment: {},
      run: box.run,
      ...quick,
    }).catch((e) => e);
    expect(error).toBeInstanceOf(ServiceError);
    expect(error.message).toMatch(/did not start/);
  });

  it('bot R2: the user manager’s XDG_CONFIG_HOME places the unit; status and uninstall find it there', async () => {
    const paths = registered();
    const xdg = path.join(root, 'xdg');
    const box = linuxBox({ systemd: true, linger: 'yes', managerEnv: `XDG_CONFIG_HOME=${xdg}\n` });
    const result = await installLinuxService({
      paths,
      userHome,
      uid: 1000,
      programArguments: PROGRAM,
      environment: {},
      run: box.run,
      ...quick,
    });
    expect(result.definition).toBe(path.join(xdg, 'systemd', 'user', 'soma-agent.service'));
    expect(fs.existsSync(result.definition)).toBe(true);
    expect(collectStatus({ paths, userHome, uid: 1000, run: box.run, platform: 'linux' }).service).toMatchObject({
      definition: result.definition,
      installed: true,
    });
    await uninstallService({
      paths,
      userHome,
      uid: 1000,
      run: box.run,
      platform: 'linux',
      sleep: async () => undefined,
    });
    expect(fs.existsSync(result.definition)).toBe(false);
  });

  it('J3: a crontab line the user adds while the old cron agent stops is kept — only the agent’s line changes', async () => {
    const paths = registered();
    let box: ReturnType<typeof linuxBox> | undefined;
    box = linuxBox({
      systemd: false,
      crontab: ['0 3 * * * /usr/bin/backup'],
      onKill: () => box?.setCrontab([...(box.crontab() ?? []), '*/5 * * * * mine, added meanwhile']),
    });
    await installLinuxService({
      paths,
      userHome,
      uid: 1000,
      programArguments: PROGRAM,
      environment: {},
      run: box.run,
      ...quick,
    });
    // A second install: the agent the first one started is stopped (the user edits meanwhile), then the line written.
    await installLinuxService({
      paths,
      userHome,
      uid: 1000,
      programArguments: PROGRAM,
      environment: {},
      run: box.run,
      ...quick,
    });
    const lines = box.crontab() ?? [];
    expect(lines.filter((l) => !l.includes(CRON_MARKER))).toEqual([
      '0 3 * * * /usr/bin/backup',
      '*/5 * * * * mine, added meanwhile',
    ]);
    expect(lines.filter((l) => l.includes(CRON_MARKER))).toHaveLength(1);
  });

  it('J4: a live cron agent with its @reboot line gone, the switch to systemd fails: that agent is started again and confirmed', async () => {
    const paths = registered();
    const box = linuxBox({ systemd: true, restartFails: true });
    fs.mkdirSync(paths.logs, { recursive: true });
    box.agent?.start(true); // the cron-run agent, its line gone
    const error = await installLinuxService({
      paths,
      userHome,
      uid: 1000,
      programArguments: PROGRAM,
      environment: {},
      run: box.run,
      ...quick,
    }).catch((e) => e);
    expect(error).toBeInstanceOf(ServiceError);
    expect(error.message).toMatch(/restart soma-agent.service failed/);
    expect(error.message).toMatch(/the earlier agent runs again/);
    expect(box.calls).toContainEqual(['kill', '-TERM', String(process.pid)]);
    expect(box.calls.filter(([c]) => c === '/bin/sh')).toHaveLength(1);
    expect(box.agent?.running()).toBe(true);
  });

  it('bot R2: a unit installed and a crontab that cannot be read — uninstall refuses before stopping or removing either', async () => {
    const paths = registered();
    const unit = systemdUnitPath(userHome);
    fs.mkdirSync(path.dirname(unit), { recursive: true });
    fs.writeFileSync(unit, '[Unit]\n');
    const box = linuxBox({ systemd: true, crontab: 'unreadable' });
    const error = await uninstallService({
      paths,
      userHome,
      uid: 1000,
      run: box.run,
      platform: 'linux',
      sleep: async () => undefined,
    }).catch((e) => e);
    expect(error).toBeInstanceOf(ServiceError);
    expect(fs.existsSync(unit)).toBe(true);
    expect(box.calls.filter(([c, , verb]) => c === 'systemctl' && verb === 'disable')).toEqual([]);
  });

  it('bot R2: the log tail in a failure is bounded, however long the log', async () => {
    const paths = registered();
    fs.mkdirSync(paths.logs, { recursive: true });
    fs.writeFileSync(path.join(paths.logs, 'agent.err.log'), `${'x'.repeat(1 << 20)}\nthe last line\n`);
    const box = linuxBox({ systemd: false, agent: null });
    const error = await installLinuxService({
      paths,
      userHome,
      uid: 1000,
      programArguments: PROGRAM,
      environment: {},
      run: box.run,
      ...quick,
    }).catch((e) => e);
    expect(error.message).toContain('the last line');
    expect(error.message.length).toBeLessThan(16_384);
  });
});

// Review R3 of #1616.
describe('review R3 of #1616', { timeout: 30_000 }, () => {
  const quick = { startWaitMs: 400, sleep: (ms: number) => new Promise<void>((r) => setTimeout(r, ms)) };

  it('K2: the unit cannot be written (EACCES) after the cron agent was stopped — its line back, the agent started again, confirmed', async () => {
    const paths = registered();
    fs.mkdirSync(paths.logs, { recursive: true });
    const box = linuxBox({ systemd: true });
    const spec = agentServiceSpec({ paths, programArguments: PROGRAM, environment: {} });
    const line = cronLine(cronStartCommand(spec, cronPidPath(paths)));
    box.setCrontab(['0 3 * * * /usr/bin/backup', line]);
    box.agent?.start(true);
    const unitDir = path.dirname(systemdUnitPath(userHome));
    fs.mkdirSync(unitDir, { recursive: true });
    fs.chmodSync(unitDir, 0o500);
    try {
      const error = await installLinuxService({
        paths,
        userHome,
        uid: 1000,
        programArguments: PROGRAM,
        environment: {},
        run: box.run,
        ...quick,
      }).catch((e) => e);
      expect(error).toBeInstanceOf(ServiceError);
      expect(error.message).toMatch(/EACCES|permission denied/i);
      expect(error.message).toMatch(/the earlier agent runs again/);
    } finally {
      fs.chmodSync(unitDir, 0o700);
    }
    expect(box.crontab()).toEqual(['0 3 * * * /usr/bin/backup', line]);
    expect(box.agent?.running()).toBe(true);
    expect(box.calls).toContainEqual(['kill', '-TERM', String(process.pid)]);
  });

  it('K2 (review R4 of #1616): an earlier unit in a folder that cannot be written — the unit is left as it was, and the cron agent is started again all the same', async () => {
    const paths = registered();
    fs.mkdirSync(paths.logs, { recursive: true });
    const box = linuxBox({ systemd: true });
    // The cron agent runs, its @reboot line was deleted meanwhile: only its own start command can bring it back.
    box.setCrontab(['0 3 * * * /usr/bin/backup']);
    box.agent?.start(true);
    const unitFile = systemdUnitPath(userHome);
    const unitDir = path.dirname(unitFile);
    fs.mkdirSync(unitDir, { recursive: true });
    fs.writeFileSync(unitFile, '# an earlier unit\n');
    fs.chmodSync(unitDir, 0o500);
    try {
      const error = await installLinuxService({
        paths,
        userHome,
        uid: 1000,
        programArguments: PROGRAM,
        environment: {},
        run: box.run,
        ...quick,
      }).catch((e) => e);
      expect(error).toBeInstanceOf(ServiceError);
      expect(error.message).toMatch(/EACCES|permission denied/i);
      expect(error.message).toMatch(/the earlier agent runs again/);
    } finally {
      fs.chmodSync(unitDir, 0o700);
    }
    expect(fs.readFileSync(unitFile, 'utf8')).toBe('# an earlier unit\n');
    expect(box.agent?.running()).toBe(true);
    expect(box.crontab()).toEqual(['0 3 * * * /usr/bin/backup']);
  });

  it('K3: a commented-out @reboot line carrying the marker is not the service — not installed, not enabled, not running the agent', () => {
    const paths = registered();
    const spec = agentServiceSpec({ paths, programArguments: PROGRAM, environment: {} });
    const box = linuxBox({
      systemd: false,
      crontab: [`# ${cronLine(cronStartCommand(spec, cronPidPath(paths)))}`],
      agent: null,
    });
    const report = collectStatus({
      paths,
      userHome,
      uid: 1000,
      run: box.run,
      platform: 'linux',
      agentFile: PROGRAM[1],
    });
    expect(report.service).toMatchObject({ kind: 'cron', installed: false, enabled: false, runsAgent: false });
  });

  it('K3: …and an install replaces it with one active line', async () => {
    const paths = registered();
    const spec = agentServiceSpec({ paths, programArguments: PROGRAM, environment: {} });
    const box = linuxBox({ systemd: false, crontab: [`# ${cronLine(cronStartCommand(spec, cronPidPath(paths)))}`] });
    await installLinuxService({
      paths,
      userHome,
      uid: 1000,
      programArguments: PROGRAM,
      environment: {},
      run: box.run,
      ...quick,
    });
    const own = (box.crontab() ?? []).filter((l) => l.includes(CRON_MARKER));
    expect(own).toHaveLength(1);
    expect(own[0].startsWith('@reboot ')).toBe(true);
  });

  it('a home reached through a link: the definition names the real path (the agent runs from it) — still this agent', async () => {
    const realHome = path.join(root, 'real-home');
    fs.mkdirSync(realHome);
    const linked = path.join(root, 'linked-home');
    fs.symlinkSync(realHome, linked);
    const paths = registered(agentPaths(path.join(linked, '.soma-agent')));
    const agentJs = path.join(paths.home, 'bin', 'soma-agent.mjs');
    fs.mkdirSync(path.dirname(agentJs), { recursive: true });
    fs.writeFileSync(agentJs, '// the agent\n');
    const box = linuxBox({ systemd: true, linger: 'yes', agent: standInAgent(paths) });
    await installLinuxService({
      paths,
      userHome,
      uid: 1000,
      programArguments: ['/usr/bin/node', fs.realpathSync(agentJs), 'run'],
      environment: {},
      run: box.run,
      ...quick,
    });
    expect(collectStatus({ paths, userHome, uid: 1000, run: box.run, platform: 'linux' }).service.runsAgent).toBe(true);
  });

  it('a failed disable that is a bus error (“No such file or directory”) is not “the unit is gone”: uninstall refuses, the unit stays', async () => {
    const paths = registered();
    const box = linuxBox({ systemd: true, linger: 'yes' });
    await installLinuxService({
      paths,
      userHome,
      uid: 1000,
      programArguments: PROGRAM,
      environment: {},
      run: box.run,
      ...quick,
    });
    const failing = linuxBox({
      systemd: true,
      disableFails: 'Failed to connect to bus: No such file or directory',
      agent: box.agent,
    });
    const run: RunCommand = (command, args) =>
      command === 'systemctl' && args[1] === 'disable' ? failing.run(command, args) : box.run(command, args);
    const error = await uninstallService({
      paths,
      userHome,
      uid: 1000,
      run,
      platform: 'linux',
      sleep: async () => undefined,
    }).catch((e) => e);
    expect(error).toBeInstanceOf(ServiceError);
    // Said at once, as what it is — not "still runs after it was stopped" ten seconds later.
    expect(error.message).toMatch(/cannot reach the systemd user manager/);
    expect(fs.existsSync(systemdUnitPath(userHome))).toBe(true);
    expect(fs.existsSync(paths.credentials)).toBe(true);
  });
});
