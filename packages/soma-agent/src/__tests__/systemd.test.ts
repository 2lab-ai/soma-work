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
 * systemctl / loginctl / crontab stood in for. `systemd` says whether the user has a manager; the unit is active
 * after a restart; `linger` is the current setting and whether enabling it is allowed; the crontab lives in `crontab`
 * (undefined: none; `missing`: no crontab program).
 */
function linuxBox(options: {
  systemd: boolean;
  linger?: 'yes' | 'no';
  lingerAllowed?: boolean;
  crontab?: string[] | 'missing';
}) {
  const calls: string[][] = [];
  let active = false;
  let linger = options.linger ?? 'no';
  let crontab: string[] | undefined = options.crontab === 'missing' ? undefined : options.crontab;
  const run: RunCommand = (command, args) => {
    calls.push([command, ...args]);
    const ok = (stdout = '') => ({ status: 0, stdout, stderr: '' });
    if (command === 'systemctl') {
      if (!options.systemd) return { status: 1, stdout: '', stderr: 'Failed to connect to bus: No medium found' };
      const verb = args[1];
      if (verb === 'show-environment') return ok('PATH=/usr/bin\n');
      if (verb === 'restart') active = true;
      if (verb === 'disable') active = false;
      if (verb === 'is-active') return active ? ok() : { status: 3, stdout: '', stderr: '' };
      if (verb === 'show') return ok(active ? '4242\n' : '0\n');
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
    if (command === '/bin/sh') return ok();
    return { status: 127, stdout: '', stderr: `unexpected ${command}` };
  };
  return { calls, run, crontab: () => crontab, active: () => active, linger: () => linger };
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

  it('quotes what systemd would read otherwise: spaces, quotes, backslashes, % specifiers and $ variables', () => {
    const paths = agentPaths('/home/me/my "agent" 100%');
    const unit = renderSystemdUnit(
      agentServiceSpec({ paths, programArguments: ['/opt/a b/node', 'x\\y', 'run'], environment: { PATH: '/p$HOME' } }),
    );
    expect(unit).toContain('ExecStart="/opt/a b/node" "x\\\\y" "run"');
    expect(unit).toContain('Environment="PATH=/p$$HOME"');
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
      '--user show-environment',
      '--user daemon-reload',
      '--user enable soma-agent.service',
      '--user restart soma-agent.service',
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
    expect(box.crontab()).toEqual(['0 3 * * * /usr/bin/backup', `@reboot ${start} ${CRON_MARKER}`]);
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
    expect(report.service).toMatchObject({ kind: 'cron', definition: 'crontab', installed: true, loaded: false });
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
