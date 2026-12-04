/**
 * `soma-agent status` (#1528): is this machine registered (node id, main host, work root), is the agent running and
 * connected (from the running agent's `state.json`, checked against the live process), is its service (launchd on
 * macOS; the systemd user unit or the crontab line on Linux, #1610) installed and loaded, and which CLI versions are
 * cached.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import type { AgentStateFile, ConnectionState } from './agent';
import { createCliCache } from './cli-cache';
import { isSameProcess } from './cli-processes';
import { readCredentials } from './credentials';
import { readJsonFile } from './fs-util';
import { serviceControlFor } from './launchd';
import { type HomeState, homeProblem, inspectAgentHome, ownedPathProblem } from './ownership';
import { type AgentPaths, SERVICE_LABEL } from './paths';
import type { RunCommand, ServiceKind, ServicePlatform } from './service';

export interface AgentStatusReport {
  readonly registered: boolean;
  readonly nodeId?: string;
  readonly name?: string;
  readonly url?: string;
  readonly workRoot?: string;
  readonly agent: {
    readonly running: boolean;
    readonly pid?: number;
    readonly connection?: ConnectionState;
    readonly since?: string;
    readonly channels?: number;
    readonly lastError?: string;
    /** Review R1 of #1616 — the bundle the running agent was started from (its sha256), when it says. */
    readonly bundleSha256?: string;
  };
  readonly service: {
    readonly label: string;
    /** launchd (macOS), systemd (a `systemd --user` unit) or cron (an `@reboot` crontab line) — #1610. */
    readonly kind: ServiceKind;
    /** The plist, the unit file, or `crontab`. */
    readonly definition: string;
    readonly installed: boolean;
    readonly loaded: boolean;
    /**
     * Review R2 of #1616 — what the installer needs to call a machine complete: how many copies are loaded (launchd: two
     * after a remote-login install and a desktop login), whether the manager starts it by itself (systemd: enabled),
     * whether its definition runs the installed agent file (`<home>/bin/soma-agent.mjs`), and (systemd) lingering.
     */
    readonly copies: number;
    readonly enabled: boolean;
    readonly runsAgent: boolean;
    readonly linger?: string;
    /** Why installed / loaded could not be told (a user manager this session cannot reach, an unreadable crontab). */
    readonly problem?: string;
  };
  readonly cliCache: ReadonlyArray<{ readonly sdkVersion: string; readonly cliVersion?: string }>;
  /** Linux (#1610): the packages the CLI's sandbox needs that are missing (`linux-sandbox.ts`) — absent elsewhere. */
  readonly sandboxMissing?: readonly string[];
  /**
   * Review R1 of #1616 (I5) — the agent home as the agent judges it (`ownership.ts`): `agent` (its own), `missing`,
   * `empty`, `foreign` (someone else's files), `damaged` (a marker that is not the agent's). The installer replaces
   * nothing in a home that is not the agent's, or whose `homeProblem` is set (a path of the agent's that links out).
   */
  readonly homeKind: 'agent' | 'missing' | 'empty' | 'foreign' | 'damaged';
  readonly homeProblem?: string;
}

function readState(paths: AgentPaths): AgentStateFile | undefined {
  try {
    const value = readJsonFile(paths.state) as AgentStateFile | undefined;
    return value?.version === 1 && typeof value.pid === 'number' ? value : undefined;
  } catch {
    return undefined;
  }
}

/** The home as the agent judges it — never a throw: what cannot be read is `damaged`, with why. */
function judgeHome(paths: AgentPaths): Pick<AgentStatusReport, 'homeKind' | 'homeProblem'> {
  let state: HomeState;
  try {
    state = inspectAgentHome(paths);
  } catch (error) {
    return { homeKind: 'damaged', homeProblem: (error as Error).message };
  }
  if (state.kind === 'damaged' || state.kind === 'foreign') {
    return { homeKind: state.kind, homeProblem: homeProblem(paths, state) };
  }
  if (state.kind !== 'agent') return { homeKind: state.kind };
  const problem = ownedPathProblem(paths);
  return problem ? { homeKind: 'agent', homeProblem: problem } : { homeKind: 'agent' };
}

export function collectStatus(options: {
  readonly paths: AgentPaths;
  readonly userHome: string;
  readonly uid: number;
  readonly run: RunCommand;
  /** Which service runs the agent here: launchd on macOS (the default), systemd or cron on Linux. */
  readonly platform?: ServicePlatform;
  /** Linux: what the CLI's sandbox lacks here. */
  readonly missingSandbox?: readonly string[];
  /** The environment (Linux: XDG_CONFIG_HOME). */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** The agent file the service should run (default `<home>/bin/soma-agent.mjs`, where the installer puts it). */
  readonly agentFile?: string;
}): AgentStatusReport {
  const credentials = readCredentials(options.paths);
  const state = readState(options.paths);
  const live =
    state !== undefined &&
    state.connection !== 'stopped' &&
    state.connection !== 'revoked' &&
    isSameProcess(state.pid, state.processStartedAt);
  const service = serviceControlFor(options);
  let installed = false;
  let loaded = false;
  let copies = 0;
  let enabled = false;
  let runsAgent = false;
  let linger: string | undefined;
  let problem: string | undefined;
  try {
    installed = service.installed();
    loaded = service.loaded();
    copies = service.copies();
    enabled = installed && service.enabled();
    // As written and as the file system resolves it: the service runs the agent by its real path (review R3 of #1616 —
    // a home reached through a link).
    const agentFile = options.agentFile ?? path.join(options.paths.home, 'bin', 'soma-agent.mjs');
    let realFile = agentFile;
    try {
      realFile = fs.realpathSync(agentFile);
    } catch {
      // Not there: as written.
    }
    runsAgent = installed && (service.runs(agentFile) || (realFile !== agentFile && service.runs(realFile)));
    if (service.kind === 'systemd') {
      const shown = options.run('loginctl', ['show-user', String(options.uid), '--property=Linger', '--value']);
      if (shown.status === 0) linger = shown.stdout.trim();
    }
  } catch (error) {
    problem = (error as Error).message;
  }
  return {
    registered: credentials !== undefined,
    ...(credentials
      ? { nodeId: credentials.nodeId, name: credentials.name, url: credentials.url, workRoot: credentials.workRoot }
      : {}),
    agent: state
      ? {
          running: live,
          ...(live ? { pid: state.pid } : {}),
          connection: state.connection,
          since: state.since,
          channels: live ? state.channels : 0,
          ...(state.lastError ? { lastError: state.lastError } : {}),
          ...(live && state.bundleSha256 ? { bundleSha256: state.bundleSha256 } : {}),
        }
      : { running: false },
    service: {
      label: SERVICE_LABEL,
      kind: service.kind,
      definition: service.definition,
      installed,
      loaded,
      copies,
      enabled,
      runsAgent,
      ...(linger ? { linger } : {}),
      ...(problem ? { problem } : {}),
    },
    cliCache: createCliCache({ dir: options.paths.cliCache }).cached(),
    ...(options.platform === 'linux' ? { sandboxMissing: options.missingSandbox ?? [] } : {}),
    ...judgeHome(options.paths),
  };
}

export function formatStatus(report: AgentStatusReport): string {
  const lines: string[] = [];
  if (report.registered) {
    lines.push(`node        ${report.nodeId} (${report.name})`);
    lines.push(`main host   ${report.url}`);
    lines.push(`work root   ${report.workRoot}`);
  } else {
    lines.push('node        not registered (soma-agent register --url <main> --token <token>)');
  }
  const agent = report.agent;
  if (agent.running) {
    lines.push(
      `agent       running (pid ${agent.pid}), ${agent.connection} since ${agent.since}, ${agent.channels} channel(s)`,
    );
  } else {
    lines.push(`agent       not running${agent.connection ? ` (last: ${agent.connection} since ${agent.since})` : ''}`);
  }
  if (agent.lastError) lines.push(`last error  ${agent.lastError}`);
  lines.push(
    `service     ${report.service.label} (${report.service.kind}, ${report.service.definition}): ${report.service.installed ? 'installed' : 'not installed'}, ${report.service.loaded ? 'loaded' : 'not loaded'}${report.service.copies > 1 ? ` (${report.service.copies} copies — run the install line again)` : ''}${report.service.installed && !report.service.enabled ? ', not enabled' : ''}${report.service.linger ? `, lingering ${report.service.linger}` : ''}`,
  );
  if (report.service.problem) lines.push(`            ${report.service.problem}`);
  lines.push(
    `CLI cache   ${
      report.cliCache.length === 0
        ? 'empty'
        : report.cliCache.map((entry) => `SDK ${entry.sdkVersion} → CLI ${entry.cliVersion ?? '?'}`).join(', ')
    }`,
  );
  if (report.sandboxMissing !== undefined) {
    lines.push(
      `sandbox     ${report.sandboxMissing.length === 0 ? 'bubblewrap and socat on PATH' : `missing ${report.sandboxMissing.join(', ')} — no command of a turn runs until installed`}`,
    );
  }
  return `${lines.join('\n')}\n`;
}
