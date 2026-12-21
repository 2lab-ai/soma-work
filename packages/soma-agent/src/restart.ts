/**
 * RN-10a (#1675) — how the agent comes back from the bundle now in place after an update (or a rollback), whichever way
 * it is kept running (`service.ts`):
 *
 *   launchd   the plist's KeepAlive starts it again after any exit (throttled to 10 s) — exit with
 *             `EXIT_UPDATE_RESTART` when `launchctl print` names this very process as the service's
 *   systemd   `Restart=always` starts it again (all exit codes but the revoked one) — exit when the unit's MainPID is
 *             this process
 *   cron      `@reboot` + nohup: nobody restarts it. The agent (its lock released, its CLIs ended) starts the bundle
 *             itself — detached, stdio inherited (the nohup log files), its pid in `logs/service.pid` where `status`
 *             and `uninstall` look — and stays as its supervisor through the trial: a start that dies before it is
 *             online is started again (as systemd would), so the new bundle's boot guard can count its starts and roll
 *             it back; it leaves once the started agent is online, or once the trial window is over
 *   supervised  a process that supervisor started (its parent, named in {@link SUPERVISOR_ENV}) exits like a service's
 *
 * Asking the service manager (never guessing from the environment) keeps a run by hand from being mistaken for a
 * service's: that one is started again by itself too.
 */
import { spawn as spawnProcess } from 'node:child_process';
import * as fs from 'node:fs';
import { EXIT_ALREADY_RUNNING, EXIT_FAILURE, EXIT_NOT_REGISTERED, EXIT_OK, EXIT_REVOKED } from './exit-codes';
import { servicePids } from './launchd';
import { TRIAL_DEADLINE_MS, TRIAL_MAX_BOOTS } from './self-update';
import type { RunCommand } from './service';
import { systemdUnitPids } from './systemd';

/** The supervisor's pid, in the environment of the agent it starts. */
export const SUPERVISOR_ENV = 'SOMA_AGENT_SUPERVISOR_PID';

export type RestartMode = 'service' | 'reexec';

export interface RestartModeInput {
  readonly platform: NodeJS.Platform;
  readonly uid: number;
  /** This process and its parent. */
  readonly pid: number;
  readonly ppid: number;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly userHome: string;
  readonly run: RunCommand;
}

/** Whether a service starts this process again when it exits (`service`), or it must start the new bundle itself. */
export function restartMode(input: RestartModeInput): RestartMode {
  if (input.env[SUPERVISOR_ENV] !== undefined && input.env[SUPERVISOR_ENV] === String(input.ppid)) return 'service';
  try {
    if (input.platform === 'darwin')
      return servicePids(input.uid, input.run).includes(input.pid) ? 'service' : 'reexec';
    if (input.platform === 'linux') {
      return systemdUnitPids({ userHome: input.userHome, run: input.run, env: input.env }).includes(input.pid)
        ? 'service'
        : 'reexec';
    }
  } catch {
    // Cannot be told: start it itself — a second copy loses the agent lock and exits; a missing one strands the node.
  }
  return 'reexec';
}

/** A started agent process. */
export interface SupervisedChild {
  readonly pid: number;
  /** Its exit code (null: killed by a signal, or it could not run). */
  readonly exited: Promise<number | null>;
  /** Let it run on after the supervisor exits. */
  detach(): void;
}

export interface SuperviseOptions {
  /** `[node, <home>/bin/soma-agent.mjs, 'run']`. */
  readonly command: readonly string[];
  readonly env: Readonly<Record<string, string | undefined>>;
  /** `logs/service.pid` (`cronPidPath`). */
  readonly pidFile: string;
  /** This process's pid (named to the child in {@link SUPERVISOR_ENV}). */
  readonly selfPid: number;
  /** Whether the agent `pid` is online (its `state.json`). */
  readonly isOnline: (pid: number) => boolean;
  readonly log: (line: string) => void;
  readonly spawn?: (
    command: readonly string[],
    env: Readonly<Record<string, string | undefined>>,
  ) => SupervisedChild | undefined;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
  /** Starts at most (each one the boot guard counts): one more than it rolls back after, and one for the old bundle. */
  readonly maxStarts?: number;
  /** How long it supervises (ms): the trial's deadline and a minute. */
  readonly windowMs?: number;
  /** Between a start's exit and the next start (ms) — systemd's RestartSec. */
  readonly restartDelayMs?: number;
  /** How often it looks whether the started agent is online (ms). */
  readonly pollMs?: number;
}

/** Start `command` detached, stdio inherited (the log files nohup opened), in its own session. */
export function spawnDetached(
  command: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
): SupervisedChild | undefined {
  try {
    const child = spawnProcess(command[0], command.slice(1), {
      detached: true,
      stdio: ['ignore', 'inherit', 'inherit'],
      env: env as NodeJS.ProcessEnv,
    });
    if (child.pid === undefined) return undefined;
    const exited = new Promise<number | null>((resolve) => {
      child.once('exit', (code) => resolve(code));
      child.once('error', () => resolve(null));
    });
    return { pid: child.pid, exited, detach: () => child.unref() };
  } catch {
    return undefined;
  }
}

/**
 * The cron/nohup restart: start the agent and supervise it through the trial (see the module comment). Resolves
 * `EXIT_OK` once it is online, or ended for good (stopped, revoked, not registered, another agent runs), or the window
 * is over with it still running; `EXIT_FAILURE` after {@link SuperviseOptions.maxStarts} starts; `not-started` when not
 * even the first one could be started (the caller puts the previous bundle back: `restart-failed`).
 */
export async function superviseRestart(options: SuperviseOptions): Promise<number | 'not-started'> {
  const spawn = options.spawn ?? spawnDetached;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = options.now ?? Date.now;
  const maxStarts = options.maxStarts ?? TRIAL_MAX_BOOTS + 2;
  const deadline = now() + (options.windowMs ?? TRIAL_DEADLINE_MS + 60_000);
  const env = { ...options.env, [SUPERVISOR_ENV]: String(options.selfPid) };
  for (let start = 1; start <= maxStarts; start++) {
    const child = spawn(options.command, env);
    if (!child) {
      options.log('restart: the agent could not be started');
      return start === 1 ? 'not-started' : EXIT_FAILURE;
    }
    try {
      fs.writeFileSync(options.pidFile, `${child.pid}\n`, { mode: 0o600 });
    } catch (error) {
      options.log(`restart: cannot write ${options.pidFile}: ${(error as Error).message}`);
    }
    let code: number | null | undefined;
    void child.exited.then((c) => {
      code = c;
    });
    for (;;) {
      if (code !== undefined) break;
      if (options.isOnline(child.pid) || now() > deadline) {
        child.detach();
        return EXIT_OK;
      }
      await sleep(options.pollMs ?? 500);
    }
    if (code === EXIT_OK || code === EXIT_REVOKED || code === EXIT_NOT_REGISTERED || code === EXIT_ALREADY_RUNNING) {
      return EXIT_OK;
    }
    options.log(`restart: the agent exited (${code ?? 'signal'}) before it was online; starting it again`);
    if (start < maxStarts) await sleep(options.restartDelayMs ?? 2_000);
  }
  options.log(`restart: the agent did not come up in ${maxStarts} starts; giving up`);
  return EXIT_FAILURE;
}
