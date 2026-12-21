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

/** `<config home>/systemd/user/soma-agent.service` — `~/.config` unless the user manager names another. */
export function systemdUnitPath(userHome: string, configHome = path.join(userHome, '.config')): string {
  return path.join(configHome, 'systemd', 'user', SYSTEMD_UNIT);
}

/**
 * Where the user's systemd units go (review R2 of #1616): the user manager's own XDG_CONFIG_HOME (show-environment) —
 * the one it reads units from — else this process's, else `~/.config`. Only an absolute path counts.
 */
export function userConfigHome(
  run: RunCommand,
  env: Readonly<Record<string, string | undefined>> | undefined,
  userHome: string,
): string {
  const shown = run('systemctl', ['--user', 'show-environment']);
  const fromManager = shown.status === 0 ? shown.stdout.match(/^XDG_CONFIG_HOME=(.+)$/m)?.[1] : undefined;
  for (const candidate of [fromManager, env?.XDG_CONFIG_HOME]) {
    if (candidate && path.isAbsolute(candidate)) return candidate;
  }
  return path.join(userHome, '.config');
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
/** One shell word, single-quoted. */
function shellWord(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * The crontab line: the start command run by `/bin/sh` itself — a crontab may set SHELL= to bash, zsh or anything
 * (review R2 of #1616).
 */
export function cronLine(start: string): string {
  return `@reboot /bin/sh -c ${shellWord(start)} ${CRON_MARKER}`;
}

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
function systemdControl(options: {
  readonly userHome: string;
  readonly run: RunCommand;
  readonly env?: Readonly<Record<string, string | undefined>>;
}): ServiceControl {
  const unit = systemdUnitPath(options.userHome, userConfigHome(options.run, options.env, options.userHome));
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
    pids: () => {
      if (!installed()) return [];
      const args = ['show', '--property=MainPID', '--value', SYSTEMD_UNIT];
      const result = systemctl(options.run, ...args);
      if (result.status !== 0) throw unreachable(args, result);
      const pid = Number(result.stdout.trim());
      return Number.isInteger(pid) && pid > 0 ? [pid] : [];
    },
    copies: () => (installed() && !['inactive', 'failed', 'unknown'].includes(state()) ? 1 : 0),
    // Enabled: started by the user manager on its own (review R2 of #1616 — a unit that runs but is disabled is not).
    enabled: () => {
      if (!installed()) return false;
      const args = ['is-enabled', SYSTEMD_UNIT];
      const result = systemctl(options.run, ...args);
      const said = result.stdout.trim();
      if (!/^[a-z-]+$/.test(said)) throw unreachable(args, result);
      return said === 'enabled';
    },
    runs: (agentFile) => {
      try {
        const execStart = fs
          .readFileSync(unit, 'utf8')
          .split('\n')
          .find((line) => line.startsWith('ExecStart='));
        return execStart?.includes(unitWord(agentFile)) ?? false;
      } catch {
        return false;
      }
    },
    check: () => {
      if (installed()) state();
    },
    stop: () => {
      if (!installed()) return;
      const args = ['disable', '--now', SYSTEMD_UNIT];
      const result = systemctl(options.run, ...args);
      // Only "the unit is not there" counts as stopped — never a bus error that also says "No such file or directory"
      // (review R3 of #1616).
      if (result.status !== 0 && !/Unit( file)? \S+ (does not exist|not loaded)/i.test(result.stderr + result.stdout)) {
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
/**
 * RN-10a (#1675) — the pid the user's systemd runs the agent unit as (its MainPID), or none: not installed, not running,
 * or systemctl cannot be asked. An agent restarting into a new bundle exits only when this names it (systemd restarts
 * it); otherwise it starts the new bundle itself.
 */
export function systemdUnitPids(options: {
  readonly userHome: string;
  readonly run: RunCommand;
  readonly env?: Readonly<Record<string, string | undefined>>;
}): readonly number[] {
  try {
    return systemdControl(options).pids();
  } catch {
    return [];
  }
}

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
  /** The agent's active line(s): an @reboot line with the marker — a commented-out one is not (review R3 of #1616). */
  const ownLines = (): string[] => {
    const lines = readCrontab(options.run);
    return lines === 'absent' ? [] : lines.filter((line) => /^\s*@reboot\s/.test(line) && line.includes(CRON_MARKER));
  };
  return {
    kind: 'cron',
    definition: 'crontab',
    installed: () => ownLines().length > 0,
    loaded: () => pid() !== undefined,
    pids: () => {
      const running = pid();
      return running === undefined ? [] : [running];
    },
    copies: () => (pid() === undefined ? 0 : 1),
    enabled: () => ownLines().length > 0,
    // The line as it was written: the path quoted for the start command, that command quoted for /bin/sh -c.
    runs: (agentFile) => {
      const quoted = cronWord(agentFile).replace(/'/g, `'\\''`);
      return ownLines().some((line) => line.includes(quoted));
    },
    check: () => {
      readCrontab(options.run);
    },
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
  readonly env?: Readonly<Record<string, string | undefined>>;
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
  /** The environment (XDG_CONFIG_HOME, where the user's systemd units go when the manager does not say). */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** The login name, for the `loginctl enable-linger` an administrator may have to run. */
  readonly userName?: string;
  /** How long the started agent has to take the agent home's lock (ms; default 20 s). */
  readonly startWaitMs?: number;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** How much of each log a failure message shows at most (bytes) — read from the end, however long the log. */
const LOG_TAIL_BYTES = 4096;

/** The last lines of the agent's logs, for a message about an agent that did not start (review R2 of #1616: bounded). */
function logTail(paths: AgentPaths): string {
  const parts: string[] = [];
  for (const name of ['agent.err.log', 'agent.out.log']) {
    let fd: number | undefined;
    try {
      fd = fs.openSync(path.join(paths.logs, name), 'r');
      const size = fs.fstatSync(fd).size;
      const length = Math.min(size, LOG_TAIL_BYTES);
      const buffer = Buffer.alloc(length);
      fs.readSync(fd, buffer, 0, length, size - length);
      const lines = buffer.toString('utf8').trimEnd().split('\n').slice(-10).join('\n').slice(-LOG_TAIL_BYTES);
      if (lines) parts.push(`${name}:\n${lines}`);
    } catch {
      // Not there.
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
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
  const pidFile = cronPidPath(options.paths);
  // Rendered when cron is used: a path that cannot go in a crontab line (a %) does not stop a systemd install.
  const start = () => cronStartCommand(spec, pidFile);
  const cronPid = () => {
    try {
      const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
      return Number.isInteger(pid) && pid > 0 ? pid : undefined;
    } catch {
      return undefined;
    }
  };
  /** The agent from cron's own start command, confirmed holding the home's lock. */
  const startFromCron = async (how: string) => {
    fs.rmSync(pidFile, { force: true });
    const started = options.run('/bin/sh', ['-c', start()]);
    if (started.status !== 0) {
      throw new ServiceError(
        `starting the agent with nohup failed (${started.status}): ${(started.stderr || started.stdout).trim() || 'no output'}`,
      );
    }
    await confirmStarted(options, cronPid, how);
  };
  if (hasUserSystemd(options.run)) {
    const unit = systemd.definition;
    // What a failed switch puts back (review R2 of #1616, J4): the cron line and agent, the earlier unit.
    const cronLineBefore = cron.installed() ? readCrontab(options.run) : undefined;
    const cronWasRunning = cron.loaded();
    let unitBefore: string | undefined;
    try {
      unitBefore = fs.readFileSync(unit, 'utf8');
    } catch {
      unitBefore = undefined;
    }
    // Whether this run replaced the unit file: only then is there an earlier one to put back (review R4 of #1616).
    let unitWritten = false;
    try {
      if (cronLineBefore !== undefined || cronWasRunning) {
        await stopService(cron, options.sleep);
        cron.remove();
      }
      const version = systemdVersion(options.run);
      const appendLogs = version === undefined || version >= 240;
      fs.mkdirSync(path.dirname(unit), { recursive: true });
      writeFileAtomic(unit, renderSystemdUnit(spec, { appendLogs }), 0o644);
      unitWritten = true;
      for (const args of [['daemon-reload'], ['enable', SYSTEMD_UNIT], ['restart', SYSTEMD_UNIT]]) {
        const result = systemctl(options.run, ...args);
        if (result.status !== 0) {
          throw new ServiceError(
            `systemctl --user ${args.join(' ')} failed (${result.status}): ${(result.stderr || result.stdout).trim() || 'no output'}`,
          );
        }
      }
      await confirmStarted(
        options,
        () => (systemd.loaded() ? systemd.pids()[0] : undefined),
        'systemctl --user restart',
      );
      const notes = [ensureLinger(options)];
      if (!appendLogs)
        notes.push(
          `systemd ${version} cannot append to files: the agent's output is in journalctl --user -u soma-agent`,
        );
      return { kind: 'systemd', definition: unit, notes };
    } catch (error) {
      // Any failure after the earlier agent may have been stopped — a unit that cannot be written (EACCES) as much as a
      // systemctl that failed — runs the same recovery (review R3 of #1616).
      const after: string[] = [];
      // The unit as it was: the earlier one back, or none — only when this run replaced it, and a failure here never
      // keeps the earlier agent from starting again below (review R4 of #1616).
      if (unitWritten) {
        try {
          if (unitBefore === undefined) {
            systemctl(options.run, 'disable', '--now', SYSTEMD_UNIT);
            fs.rmSync(unit, { force: true });
          } else {
            writeFileAtomic(unit, unitBefore, 0o644);
          }
          systemctl(options.run, 'daemon-reload');
        } catch (restore) {
          after.push(`its systemd unit could not be put back (${(restore as Error).message})`);
        }
      }
      // A switch away from cron that failed: its line back, and the agent it ran running again — started from its
      // own command (there may be no saved line: one deleted while the agent ran), and confirmed holding the lock.
      if (cronLineBefore !== undefined && cronLineBefore !== 'absent') {
        try {
          const now = readCrontab(options.run);
          if (now !== 'absent') {
            writeCrontab(options.run, [
              ...now.filter((l) => !l.includes(CRON_MARKER)),
              ...cronLineBefore.filter((l) => l.includes(CRON_MARKER)),
            ]);
          }
        } catch (restore) {
          after.push(`its crontab line could not be put back (${(restore as Error).message})`);
        }
      }
      if (cronWasRunning) {
        try {
          await startFromCron('starting the earlier agent again');
          after.push('the earlier agent runs again');
        } catch (restart) {
          after.push(`the earlier agent could not be started again: ${(restart as Error).message}`);
        }
      }
      const said = (error as Error)?.message ?? String(error);
      if (after.length > 0) throw new ServiceError(`${said}; ${after.join('; ')}`);
      throw error instanceof ServiceError ? error : new ServiceError(said);
    }
  }
  if (readCrontab(options.run) === 'absent') {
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
  // The crontab read again right before it is written, and only the agent's line changed (review R2 of #1616, J3):
  // a line the user added while the old agent stopped stays.
  const lines = readCrontab(options.run);
  if (lines === 'absent') throw new ServiceError('crontab went away while the earlier agent stopped');
  writeCrontab(options.run, [...lines.filter((l) => !l.includes(CRON_MARKER)), cronLine(start())]);
  await startFromCron('the nohup start');
  return {
    kind: 'cron',
    definition: 'crontab',
    notes: [
      'no systemd user manager here: the agent was started with nohup now, and cron starts it at every boot (@reboot); it is not restarted after a crash until the next boot or `soma-agent install-service`',
    ],
  };
}
