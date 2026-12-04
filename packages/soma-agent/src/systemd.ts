/**
 * The agent as a service on Linux (#1610), with no administrator rights:
 *
 *   systemd   a `systemd --user` unit, `~/.config/systemd/user/soma-agent.service` — enabled (starts with the user's
 *             manager), restarted after any exit (`Restart=always`) while the credentials exist
 *             (`ConditionPathExists`: a revoked node deleted them and is not started again; its exit code is not
 *             restarted either), logs appended to `~/.soma-agent/logs/agent.{out,err}.log`. Lingering
 *             (`loginctl enable-linger`) keeps the user's manager — and the agent — running after logout and starts
 *             it at boot; when it cannot be turned on, the install says so and what an administrator runs.
 *   cron      no user systemd (a container, a minimal system): an `@reboot` line in the user's crontab, and the agent
 *             started now with nohup. Its pid goes to `logs/service.pid`; it is not restarted after a crash until
 *             the next boot or `install-service`.
 *
 * Every command runs through the injected runner, so none of it touches the machine in tests.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { agentLockHolder } from './cli-processes';
import { EXIT_REVOKED } from './exit-codes';
import { makeDir, writeFileAtomic } from './fs-util';
import type { InstallOptions } from './launchd';
import type { AgentPaths } from './paths';
import {
  type AgentServiceSpec,
  agentServiceSpec,
  anyOf,
  type RunCommand,
  requireRegisteredHome,
  type ServiceControl,
  ServiceError,
  stopService,
} from './service';

/** The unit's name in the user's systemd manager. */
export const SYSTEMD_UNIT = 'soma-agent.service';

/** The comment that marks the agent's line in the user's crontab. */
export const CRON_MARKER = '# soma-agent (ai.2lab.soma-agent)';

/** `~/.config/systemd/user/soma-agent.service`. */
export function systemdUnitPath(userHome: string): string {
  return path.join(userHome, '.config', 'systemd', 'user', SYSTEMD_UNIT);
}

/** Where the cron mode keeps the pid of the agent it started. */
export function cronPidPath(paths: AgentPaths): string {
  return path.join(paths.logs, 'service.pid');
}

/** Whether `value` holds a control character (a line break above all): it would end a unit or crontab line. */
function hasControl(value: string): boolean {
  return [...value].some((char) => char.charCodeAt(0) < 0x20 || char.charCodeAt(0) === 0x7f);
}

/**
 * A value as one systemd word: double-quoted, `\` and `"` escaped, `%` (a specifier) doubled — and `$` doubled where
 * systemd expands variables (`ExecStart=`), not in `Environment=`, which expands none (review R1 of #1616).
 */
function unitWord(value: string, expandsVariables = true): string {
  if (hasControl(value)) throw new ServiceError(`a control character cannot go in the unit: ${JSON.stringify(value)}`);
  const quoted = value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%');
  return `"${expandsVariables ? quoted.replace(/\$/g, '$$$$') : quoted}"`;
}

/** A path for a setting that takes the rest of the line (no quoting there): only `%` is special. */
function unitPath(value: string): string {
  if (hasControl(value)) throw new ServiceError(`a control character cannot go in the unit: ${JSON.stringify(value)}`);
  return value.replace(/%/g, '%%');
}

/**
 * The unit. `appendLogs`: output appended to the agent's log files (`append:` needs systemd 240 or newer — RHEL 8 ships
 * 239); without it, the journal keeps it (`journalctl --user -u soma-agent`).
 */
export function renderSystemdUnit(spec: AgentServiceSpec, options: { readonly appendLogs?: boolean } = {}): string {
  const env = Object.keys(spec.environment)
    .sort()
    .map((key) => `Environment=${unitWord(`${key}=${spec.environment[key]}`, false)}`);
  const logs =
    options.appendLogs === false
      ? []
      : [`StandardOutput=append:${unitPath(spec.stdoutPath)}`, `StandardError=append:${unitPath(spec.stderrPath)}`];
  return [
    '[Unit]',
    'Description=soma-agent: soma-work remote execution node',
    `ConditionPathExists=${unitPath(spec.keepAlivePath)}`,
    '',
    '[Service]',
    'Type=simple',
    `ExecStart=${spec.programArguments.map((arg) => unitWord(arg)).join(' ')}`,
    `WorkingDirectory=${unitPath(spec.workingDirectory)}`,
    ...env,
    'Restart=always',
    'RestartSec=5',
    `RestartPreventExitStatus=${EXIT_REVOKED}`,
    ...logs,
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n');
}

/** A value as one shell word for the crontab line (single-quoted); `%` and line breaks cannot go in a crontab. */
function cronWord(value: string): string {
  if (value.includes('%') || hasControl(value)) {
    throw new ServiceError(`a % or a control character cannot go in a crontab line: ${JSON.stringify(value)}`);
  }
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** The shell command that starts the agent in the background and writes its pid (the crontab line runs it at boot). */
export function cronStartCommand(spec: AgentServiceSpec, pidFile: string): string {
  const env = Object.keys(spec.environment)
    .sort()
    .map((key) => {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new ServiceError(`not an environment name: ${key}`);
      return `${key}=${cronWord(spec.environment[key])}`;
    });
  return [
    `cd ${cronWord(spec.workingDirectory)} || exit 1;`,
    ...env,
    'nohup',
    ...spec.programArguments.map(cronWord),
    `>>${cronWord(spec.stdoutPath)} 2>>${cronWord(spec.stderrPath)} </dev/null &`,
    `echo $! >${cronWord(pidFile)}`,
  ].join(' ');
}

/** Whether this user has a systemd manager to talk to (no: a container, a minimal system, no login session bus). */
export function hasUserSystemd(run: RunCommand): boolean {
  return run('systemctl', ['--user', 'show-environment']).status === 0;
}

function systemctl(run: RunCommand, ...args: string[]) {
  return run('systemctl', ['--user', ...args]);
}

/** The systemd version (`systemctl --version`), or undefined when it cannot be told. */
function systemdVersion(run: RunCommand): number | undefined {
  const match = run('systemctl', ['--version']).stdout.match(/^systemd (\d+)/m);
  return match ? Number(match[1]) : undefined;
}

/** The states `systemctl is-active` names: anything else (an empty answer, a bus error) says the manager was not reached. */
const UNIT_STATES = new Set([
  'active',
  'reloading',
  'inactive',
  'failed',
  'activating',
  'deactivating',
  'maintenance',
  'refreshing',
  'unknown',
]);

function unreachable(
  args: readonly string[],
  result: { status: number; stdout: string; stderr: string },
): ServiceError {
  return new ServiceError(
    `cannot reach the systemd user manager (systemctl --user ${args.join(' ')}: ${(result.stderr || result.stdout).trim() || `exit ${result.status}`}): ` +
      'the agent it runs may still be running — run this from a login session of this user (or with XDG_RUNTIME_DIR=/run/user/<uid>); nothing was changed',
  );
}

/**
 * The unit as `status`, `uninstall` and a switch to cron see it. Only an installed unit is asked about; a manager that
 * cannot be reached is an error, never "not running" (review R1 of #1616): a stop that did not happen must not let the
 * unit be removed or a second agent be started.
 */
function systemdControl(options: { readonly userHome: string; readonly run: RunCommand }): ServiceControl {
  const unit = systemdUnitPath(options.userHome);
  const installed = () => fs.existsSync(unit);
  const state = (): string => {
    const args = ['is-active', SYSTEMD_UNIT];
    const result = systemctl(options.run, ...args);
    const said = result.stdout.trim();
    if (!UNIT_STATES.has(said)) throw unreachable(args, result);
    return said;
  };
  return {
    kind: 'systemd',
    definition: unit,
    installed,
    loaded: () => installed() && !['inactive', 'failed', 'unknown'].includes(state()),
    pid: () => {
      if (!installed()) return undefined;
      const args = ['show', '--property=MainPID', '--value', SYSTEMD_UNIT];
      const result = systemctl(options.run, ...args);
      if (result.status !== 0) throw unreachable(args, result);
      const pid = Number(result.stdout.trim());
      return Number.isInteger(pid) && pid > 0 ? pid : undefined;
    },
    stop: () => {
      if (!installed()) return;
      const args = ['disable', '--now', SYSTEMD_UNIT];
      const result = systemctl(options.run, ...args);
      if (result.status !== 0 && !/not loaded|does not exist|No such file/i.test(result.stderr + result.stdout)) {
        throw unreachable(args, result);
      }
    },
    remove: () => {
      if (!installed()) return [];
      fs.rmSync(unit, { force: true });
      systemctl(options.run, 'daemon-reload');
      return [unit];
    },
  };
}

/**
 * The user's crontab: its lines (none: an empty list), `absent` when there is no crontab program — or a throw when it
 * is there but cannot be read: an unread crontab is not an empty one (review R1 of #1616).
 */
function readCrontab(run: RunCommand): string[] | 'absent' {
  const result = run('crontab', ['-l']);
  if (result.status === 0) return result.stdout.split('\n').filter((line) => line !== '');
  if (/no crontab/i.test(result.stderr + result.stdout)) return [];
  if (result.status === 127) return 'absent';
  throw new ServiceError(
    `cannot read the crontab (crontab -l: ${(result.stderr || result.stdout).trim() || `exit ${result.status}`}): its soma-agent line cannot be checked; nothing was changed`,
  );
}

/** Install `lines` as the user's crontab (through a 0600 file: the runner has no stdin); none removes it. */
function writeCrontab(run: RunCommand, lines: readonly string[]): void {
  if (lines.length === 0) {
    const result = run('crontab', ['-r']);
    if (result.status !== 0 && !/no crontab/i.test(result.stderr + result.stdout)) {
      throw new ServiceError(`crontab -r failed (${result.status}): ${(result.stderr || result.stdout).trim()}`);
    }
    return;
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'soma-agent-crontab-'));
  try {
    const file = path.join(dir, 'crontab');
    fs.writeFileSync(file, `${lines.join('\n')}\n`, { mode: 0o600 });
    const result = run('crontab', [file]);
    if (result.status !== 0) {
      throw new ServiceError(
        `crontab failed (${result.status}): ${(result.stderr || result.stdout).trim() || 'no output'}`,
      );
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function cronControl(options: { readonly paths: AgentPaths; readonly run: RunCommand }): ServiceControl {
  const pidFile = cronPidPath(options.paths);
  /** The pid the cron mode wrote — only while it is the agent that holds this home's lock (a reused pid is not). */
  const pid = (): number | undefined => {
    let written: number;
    try {
      written = Number(fs.readFileSync(pidFile, 'utf8').trim());
    } catch {
      return undefined;
    }
    if (!Number.isInteger(written) || written <= 0) return undefined;
    const holder = agentLockHolder(options.paths.run);
    return holder?.state === 'alive' && holder.owner.pid === written ? written : undefined;
  };
  return {
    kind: 'cron',
    definition: 'crontab',
    installed: () => {
      const lines = readCrontab(options.run);
      return lines !== 'absent' && lines.some((line) => line.includes(CRON_MARKER));
    },
    loaded: () => pid() !== undefined,
    pid,
    stop: () => {
      const running = pid();
      if (running !== undefined) options.run('kill', ['-TERM', String(running)]);
    },
    remove: () => {
      const lines = readCrontab(options.run);
      if (lines === 'absent' || !lines.some((line) => line.includes(CRON_MARKER))) return [];
      writeCrontab(
        options.run,
        lines.filter((line) => !line.includes(CRON_MARKER)),
      );
      return [`crontab line ${CRON_MARKER}`];
    },
  };
}

/**
 * The agent's service on Linux as `status` and `uninstall` see it: the systemd unit and the crontab line, either or
 * both (an install that moved from one to the other). Its kind is the one installed — else the one an install would
 * use here.
 */
export function linuxServiceControl(options: {
  readonly paths: AgentPaths;
  readonly userHome: string;
  readonly run: RunCommand;
}): ServiceControl {
  const systemd = systemdControl(options);
  const cron = cronControl(options);
  const cronInstalled = () => {
    try {
      return cron.installed();
    } catch {
      return false; // Unreadable: its kind is told by the rest; status reports the error, uninstall refuses on it.
    }
  };
  const kind = systemd.installed()
    ? 'systemd'
    : cronInstalled()
      ? 'cron'
      : hasUserSystemd(options.run)
        ? 'systemd'
        : 'cron';
  return anyOf(kind, kind === 'systemd' ? systemd.definition : cron.definition, [systemd, cron]);
}

export interface LinuxInstallOptions extends InstallOptions {
  /** The login name, for the `loginctl enable-linger` an administrator may have to run. */
  readonly userName?: string;
  /** How long the started agent has to take the agent home's lock (ms; default 20 s). */
  readonly startWaitMs?: number;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** The last lines of the agent's logs, for a message about an agent that did not start. */
function logTail(paths: AgentPaths): string {
  const parts: string[] = [];
  for (const name of ['agent.err.log', 'agent.out.log']) {
    try {
      const lines = fs.readFileSync(path.join(paths.logs, name), 'utf8').trimEnd().split('\n').slice(-10).join('\n');
      if (lines) parts.push(`${name}:\n${lines}`);
    } catch {
      // Not there.
    }
  }
  return parts.length > 0 ? `\n${parts.join('\n')}` : '';
}

/**
 * Wait (bounded) until the agent the service started holds this home's lock — the agent `expected` names (its pid),
 * alive. A start command that answered 0 proves nothing: the agent may have exited at once (review R1 of #1616).
 */
async function confirmStarted(
  options: LinuxInstallOptions,
  expected: () => number | undefined,
  how: string,
): Promise<void> {
  const sleep = options.sleep ?? defaultSleep;
  const waitMs = options.startWaitMs ?? 20_000;
  const deadline = Date.now() + waitMs;
  for (;;) {
    const pid = expected();
    let holder: ReturnType<typeof agentLockHolder>;
    try {
      holder = agentLockHolder(options.paths.run);
    } catch {
      holder = undefined; // Being written: looked at again.
    }
    if (pid !== undefined && holder?.state === 'alive' && holder.owner.pid === pid) return;
    if (Date.now() > deadline) {
      throw new ServiceError(
        `${how}: the agent did not start (no running agent holds ${options.paths.run} after ${Math.round(waitMs / 1000)} s)${logTail(options.paths)}`,
      );
    }
    await sleep(200);
  }
}

export interface LinuxInstall {
  readonly kind: 'systemd' | 'cron';
  /** The unit file, or `crontab`. */
  readonly definition: string;
  /** What the owner should know (lingering, no restart after a crash …). */
  readonly notes: readonly string[];
}

/** Lingering on for this user (it keeps the user's manager running after logout, and starts it at boot). */
function ensureLinger(options: LinuxInstallOptions): string {
  // (`uid` is the user's; `loginctl show-user` takes it as well as a name.)
  const shown = options.run('loginctl', ['show-user', String(options.uid), '--property=Linger', '--value']);
  if (shown.status === 0 && shown.stdout.trim() === 'yes')
    return 'lingering is on: it keeps running after you log out, and starts at boot';
  const enabled = options.run('loginctl', ['enable-linger']);
  if (enabled.status === 0) return 'turned lingering on: it keeps running after you log out, and starts at boot';
  const said = (enabled.stderr || enabled.stdout).trim();
  return (
    `could not turn lingering on${said ? ` (${said})` : ''}: the agent stops when you log out and starts at your next login — ` +
    `an administrator can run: sudo loginctl enable-linger ${options.userName ?? '<your user name>'}`
  );
}

/**
 * Install and start the agent's service on Linux: the `systemd --user` unit when this user has a systemd manager,
 * else the `@reboot` crontab line plus a nohup start now. A service of the other kind an earlier install left is
 * stopped and removed first (one agent per home). The node must be registered.
 */
export async function installLinuxService(options: LinuxInstallOptions): Promise<LinuxInstall> {
  requireRegisteredHome(options.paths);
  makeDir(options.paths.logs, 0o700);
  const spec = agentServiceSpec(options);
  const systemd = systemdControl(options);
  const cron = cronControl(options);
  if (hasUserSystemd(options.run)) {
    if (cron.installed() || cron.loaded()) {
      await stopService(cron, options.sleep);
      cron.remove();
    }
    const unit = systemdUnitPath(options.userHome);
    const version = systemdVersion(options.run);
    const appendLogs = version === undefined || version >= 240;
    fs.mkdirSync(path.dirname(unit), { recursive: true });
    writeFileAtomic(unit, renderSystemdUnit(spec, { appendLogs }), 0o644);
    for (const args of [['daemon-reload'], ['enable', SYSTEMD_UNIT], ['restart', SYSTEMD_UNIT]]) {
      const result = systemctl(options.run, ...args);
      if (result.status !== 0) {
        throw new ServiceError(
          `systemctl --user ${args.join(' ')} failed (${result.status}): ${(result.stderr || result.stdout).trim() || 'no output'}`,
        );
      }
    }
    await confirmStarted(options, () => (systemd.loaded() ? systemd.pid() : undefined), 'systemctl --user restart');
    const notes = [ensureLinger(options)];
    if (!appendLogs)
      notes.push(`systemd ${version} cannot append to files: the agent's output is in journalctl --user -u soma-agent`);
    return { kind: 'systemd', definition: unit, notes };
  }
  const lines = readCrontab(options.run);
  if (lines === 'absent') {
    throw new ServiceError(
      'this machine has neither a systemd user manager (systemctl --user) nor crontab: install cron (or log in with a systemd session), then run install-service again',
    );
  }
  // A unit an earlier install left: stopped for sure first (a manager this session cannot reach stops the switch).
  if (systemd.installed()) {
    await stopService(systemd, options.sleep);
    systemd.remove();
  }
  // The agent an earlier cron install started: stopped first, so the new one takes the home.
  await stopService(cron, options.sleep);
  const pidFile = cronPidPath(options.paths);
  const start = cronStartCommand(spec, pidFile);
  fs.rmSync(pidFile, { force: true });
  writeCrontab(options.run, [...lines.filter((l) => !l.includes(CRON_MARKER)), `@reboot ${start} ${CRON_MARKER}`]);
  const started = options.run('/bin/sh', ['-c', start]);
  if (started.status !== 0) {
    throw new ServiceError(
      `starting the agent with nohup failed (${started.status}): ${(started.stderr || started.stdout).trim() || 'no output'}`,
    );
  }
  await confirmStarted(
    options,
    () => {
      try {
        const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
        return Number.isInteger(pid) && pid > 0 ? pid : undefined;
      } catch {
        return undefined;
      }
    },
    'the nohup start',
  );
  return {
    kind: 'cron',
    definition: 'crontab',
    notes: [
      'no systemd user manager here: the agent was started with nohup now, and cron starts it at every boot (@reboot); it is not restarted after a crash until the next boot or `soma-agent install-service`',
    ],
  };
}
