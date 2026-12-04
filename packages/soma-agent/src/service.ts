/**
 * What keeps the agent running on this machine (#1528, #1610), whichever service manager that is — the part
 * `install-service`, `status` and `uninstall` share:
 *
 *   launchd   macOS: a user agent (`~/Library/LaunchAgents/ai.2lab.soma-agent.plist`) in `gui/<uid>`, or `user/<uid>`
 *             when there is no login session (a remote login) — `launchd.ts`
 *   systemd   Linux: a `systemd --user` unit (`~/.config/systemd/user/soma-agent.service`) — `systemd.ts`
 *   cron      Linux without a user systemd: an `@reboot` crontab line, started now with nohup — `systemd.ts`
 *
 * Every command these run goes through an injected runner, so they are testable without touching the machine.
 */

import * as path from 'node:path';
import { readCredentials } from './credentials';
import { AgentHomeError, requireAgentHome } from './ownership';
import { type AgentPaths, SERVICE_LABEL } from './paths';

export type RunCommand = (
  command: string,
  args: readonly string[],
) => { status: number; stdout: string; stderr: string };

export class ServiceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ServiceError';
  }
}

export type ServiceKind = 'launchd' | 'systemd' | 'cron';

/** The platforms the agent installs a service on. */
export type ServicePlatform = 'darwin' | 'linux';

/** One way the agent is kept running, as `status` and `uninstall` see it. */
export interface ServiceControl {
  readonly kind: ServiceKind;
  /** Where its definition is: the plist, the unit file, or `crontab`. */
  readonly definition: string;
  /** Its definition is in place. */
  installed(): boolean;
  /** It is loaded (launchd), active (systemd) or running (cron). */
  loaded(): boolean;
  /**
   * The pids of the agents it runs now — launchd: one per domain that has a process (two copies after a remote-login
   * install and a desktop login; review R2 of #1616: the lock holder is either).
   */
  pids(): readonly number[];
  /** How many copies are loaded (launchd: one per domain). */
  copies(): number;
  /** Starts with its manager by itself (systemd: `is-enabled`; launchd and cron: the definition is enough). */
  enabled(): boolean;
  /** Its definition runs this agent file (read as the manager reads it). */
  runs(agentFile: string): boolean;
  /** Throws when a part of it cannot be read — checked before anything is stopped or removed. */
  check(): void;
  /** Ask it to stop the agent and not start it again until installed again. */
  stop(): void;
  /** Remove its definition; what was removed. */
  remove(): string[];
}

/** Several ways at once (Linux: a unit and a crontab line an earlier install left) — as one. */
export function anyOf(kind: ServiceKind, definition: string, controls: readonly ServiceControl[]): ServiceControl {
  return {
    kind,
    definition,
    installed: () => controls.some((c) => c.installed()),
    loaded: () => controls.some((c) => c.loaded()),
    pids: () => controls.flatMap((c) => c.pids()),
    copies: () => controls.reduce((n, c) => n + c.copies(), 0),
    enabled: () => {
      const installed = controls.filter((c) => c.installed());
      return installed.length > 0 && installed.every((c) => c.enabled());
    },
    runs: (agentFile) => controls.some((c) => c.installed() && c.runs(agentFile)),
    check: () => {
      for (const c of controls) c.check();
    },
    stop: () => {
      for (const c of controls) c.stop();
    },
    remove: () => controls.flatMap((c) => c.remove()),
  };
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Stop the service and wait (up to `waitMs`) until it no longer runs the agent. */
export async function stopService(
  control: ServiceControl,
  sleep: (ms: number) => Promise<void> = defaultSleep,
  waitMs = 10_000,
): Promise<void> {
  control.stop();
  const deadline = Date.now() + waitMs;
  for (;;) {
    if (!control.loaded()) return;
    if (Date.now() > deadline) throw new ServiceError(`${control.kind} still runs soma-agent after it was stopped`);
    await sleep(200);
  }
}

/** The platform's service support, or a refusal that says what is supported. */
export function servicePlatform(platform: string): ServicePlatform {
  if (platform === 'darwin' || platform === 'linux') return platform;
  throw new ServiceError(
    `soma-agent runs as a service on macOS (launchd) and Linux (systemd --user, or cron) only; this machine is ${platform}`,
  );
}

/** What the service runs and how — the same for a launchd plist, a systemd unit and a crontab line. */
export interface AgentServiceSpec {
  readonly label: string;
  readonly programArguments: readonly string[];
  readonly environment: Readonly<Record<string, string>>;
  readonly workingDirectory: string;
  readonly stdoutPath: string;
  readonly stderrPath: string;
  /** The service keeps the agent alive while this file exists (the credentials: a revoked node deletes them). */
  readonly keepAlivePath: string;
}

export function agentServiceSpec(options: {
  readonly paths: AgentPaths;
  readonly programArguments: readonly string[];
  readonly environment: Readonly<Record<string, string>>;
}): AgentServiceSpec {
  return {
    label: SERVICE_LABEL,
    programArguments: options.programArguments,
    environment: { ...options.environment, SOMA_AGENT_HOME: options.paths.home },
    workingDirectory: options.paths.home,
    stdoutPath: path.join(options.paths.logs, 'agent.out.log'),
    stderrPath: path.join(options.paths.logs, 'agent.err.log'),
    keepAlivePath: options.paths.credentials,
  };
}

/** Throw {@link ServiceError} unless the agent home is the agent's and the node is registered. */
export function requireRegisteredHome(paths: AgentPaths): void {
  try {
    requireAgentHome(paths);
  } catch (error) {
    if (error instanceof AgentHomeError) throw new ServiceError(error.message);
    throw error;
  }
  if (!readCredentials(paths)) {
    throw new ServiceError('this machine is not registered: run `soma-agent register` first');
  }
}
