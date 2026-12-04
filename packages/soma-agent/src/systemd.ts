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

/** A value as one systemd word: double-quoted, `\` and `"` escaped, `%` (a specifier) and `$` (a variable) doubled. */
function unitWord(value: string): string {
  if (hasControl(value)) throw new ServiceError(`a control character cannot go in the unit: ${JSON.stringify(value)}`);
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%').replace(/\$/g, '$$$$')}"`;
}

/** A path for a setting that takes the rest of the line (no quoting there): only `%` is special. */
function unitPath(value: string): string {
  if (hasControl(value)) throw new ServiceError(`a control character cannot go in the unit: ${JSON.stringify(value)}`);
  return value.replace(/%/g, '%%');
}

export function renderSystemdUnit(spec: AgentServiceSpec): string {
  const env = Object.keys(spec.environment)
    .sort()
    .map((key) => `Environment=${unitWord(`${key}=${spec.environment[key]}`)}`);
  return [
    '[Unit]',
    'Description=soma-agent: soma-work remote execution node',
    `ConditionPathExists=${unitPath(spec.keepAlivePath)}`,
    '',
    '[Service]',
    'Type=simple',
    `ExecStart=${spec.programArguments.map(unitWord).join(' ')}`,
    `WorkingDirectory=${unitPath(spec.workingDirectory)}`,
    ...env,
    'Restart=always',
    'RestartSec=5',
    `RestartPreventExitStatus=${EXIT_REVOKED}`,
    `StandardOutput=append:${unitPath(spec.stdoutPath)}`,
    `StandardError=append:${unitPath(spec.stderrPath)}`,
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

export function renderCronLine(spec: AgentServiceSpec, pidFile: string): string {
  return `@reboot ${cronStartCommand(spec, pidFile)} ${CRON_MARKER}`;
}

/** Whether this user has a systemd manager to talk to (no: a container, a minimal system, no login session bus). */
export function hasUserSystemd(run: RunCommand): boolean {
  return run('systemctl', ['--user', 'show-environment']).status === 0;
}

function systemctl(run: RunCommand, ...args: string[]) {
  return run('systemctl', ['--user', ...args]);
}

function systemdControl(options: { readonly userHome: string; readonly run: RunCommand }): ServiceControl {
  const unit = systemdUnitPath(options.userHome);
  return {
    kind: 'systemd',
    definition: unit,
    installed: () => fs.existsSync(unit),
    loaded: () => systemctl(options.run, 'is-active', '--quiet', SYSTEMD_UNIT).status === 0,
    pid: () => {
      const result = systemctl(options.run, 'show', '--property=MainPID', '--value', SYSTEMD_UNIT);
      const pid = Number(result.stdout.trim());
      return result.status === 0 && Number.isInteger(pid) && pid > 0 ? pid : undefined;
    },
    stop: () => {
      systemctl(options.run, 'disable', '--now', SYSTEMD_UNIT);
    },
    remove: () => {
      if (!fs.existsSync(unit)) return [];
      fs.rmSync(unit, { force: true });
      systemctl(options.run, 'daemon-reload');
      return [unit];
    },
  };
}

/** The user's crontab lines, or undefined when it cannot be read (no crontab program) — none is an empty list. */
function crontabLines(run: RunCommand): string[] | undefined {
  const result = run('crontab', ['-l']);
  if (result.status === 0) return result.stdout.split('\n').filter((line) => line !== '');
  return /no crontab/i.test(result.stderr + result.stdout) ? [] : undefined;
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
    installed: () => (crontabLines(options.run) ?? []).some((line) => line.includes(CRON_MARKER)),
    loaded: () => pid() !== undefined,
    pid,
    stop: () => {
      const running = pid();
      if (running !== undefined) options.run('kill', ['-TERM', String(running)]);
    },
    remove: () => {
      const lines = crontabLines(options.run);
      if (!lines?.some((line) => line.includes(CRON_MARKER))) return [];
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
  const kind = systemd.installed()
    ? 'systemd'
    : cron.installed()
      ? 'cron'
      : hasUserSystemd(options.run)
        ? 'systemd'
        : 'cron';
  return anyOf(kind, kind === 'systemd' ? systemd.definition : cron.definition, [systemd, cron]);
}

export interface LinuxInstallOptions {
  readonly paths: AgentPaths;
  readonly userHome: string;
  readonly uid: number;
  /** The login name, for the `loginctl enable-linger` an administrator may have to run. */
  readonly userName?: string;
  readonly programArguments: readonly string[];
  readonly environment: Readonly<Record<string, string>>;
  readonly run: RunCommand;
  readonly sleep?: (ms: number) => Promise<void>;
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
    const text = renderSystemdUnit(spec);
    fs.mkdirSync(path.dirname(unit), { recursive: true });
    writeFileAtomic(unit, text, 0o644);
    for (const args of [['daemon-reload'], ['enable', SYSTEMD_UNIT], ['restart', SYSTEMD_UNIT]]) {
      const result = systemctl(options.run, ...args);
      if (result.status !== 0) {
        throw new ServiceError(
          `systemctl --user ${args.join(' ')} failed (${result.status}): ${(result.stderr || result.stdout).trim() || 'no output'}`,
        );
      }
    }
    return { kind: 'systemd', definition: unit, notes: [ensureLinger(options)] };
  }
  const lines = crontabLines(options.run);
  if (lines === undefined) {
    throw new ServiceError(
      'this machine has neither a systemd user manager (systemctl --user) nor crontab: install cron (or log in with a systemd session), then run install-service again',
    );
  }
  if (systemd.installed()) {
    await stopService(systemd, options.sleep);
    systemd.remove();
  }
  // The agent an earlier cron install started: stopped first, so the new one takes the home.
  await stopService(cron, options.sleep);
  const pidFile = cronPidPath(options.paths);
  const line = renderCronLine(spec, pidFile);
  writeCrontab(options.run, [...lines.filter((l) => !l.includes(CRON_MARKER)), line]);
  const started = options.run('/bin/sh', ['-c', cronStartCommand(spec, pidFile)]);
  if (started.status !== 0) {
    throw new ServiceError(
      `starting the agent with nohup failed (${started.status}): ${(started.stderr || started.stdout).trim() || 'no output'}`,
    );
  }
  return {
    kind: 'cron',
    definition: 'crontab',
    notes: [
      'no systemd user manager here: the agent was started with nohup now, and cron starts it at every boot (@reboot); it is not restarted after a crash until the next boot or `soma-agent install-service`',
    ],
  };
}
