/**
 * `soma-agent status` (#1528): is this machine registered (node id, main host, work root), is the agent running and
 * connected (from the running agent's `state.json`, checked against the live process), is the launchd service
 * installed and loaded, and which CLI versions are cached.
 */
import * as fs from 'node:fs';
import type { AgentStateFile, ConnectionState } from './agent';
import { createCliCache } from './cli-cache';
import { isSameProcess } from './cli-processes';
import { readCredentials } from './credentials';
import { readJsonFile } from './fs-util';
import { isServiceLoaded, type RunCommand } from './launchd';
import { type AgentPaths, launchAgentPlistPath, SERVICE_LABEL } from './paths';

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
  };
  readonly service: {
    readonly label: string;
    readonly plistPath: string;
    readonly installed: boolean;
    readonly loaded: boolean;
  };
  readonly cliCache: ReadonlyArray<{ readonly sdkVersion: string; readonly cliVersion?: string }>;
}

function readState(paths: AgentPaths): AgentStateFile | undefined {
  try {
    const value = readJsonFile(paths.state) as AgentStateFile | undefined;
    return value?.version === 1 && typeof value.pid === 'number' ? value : undefined;
  } catch {
    return undefined;
  }
}

export function collectStatus(options: {
  readonly paths: AgentPaths;
  readonly userHome: string;
  readonly uid: number;
  readonly run: RunCommand;
}): AgentStatusReport {
  const credentials = readCredentials(options.paths);
  const state = readState(options.paths);
  const live =
    state !== undefined &&
    state.connection !== 'stopped' &&
    state.connection !== 'revoked' &&
    isSameProcess(state.pid, state.processStartedAt);
  const plistPath = launchAgentPlistPath(options.userHome);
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
        }
      : { running: false },
    service: {
      label: SERVICE_LABEL,
      plistPath,
      installed: fs.existsSync(plistPath),
      loaded: isServiceLoaded(options.uid, options.run),
    },
    cliCache: createCliCache({ dir: options.paths.cliCache }).cached(),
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
    `service     ${report.service.label}: ${report.service.installed ? 'installed' : 'not installed'}, ${report.service.loaded ? 'loaded' : 'not loaded'}`,
  );
  lines.push(
    `CLI cache   ${
      report.cliCache.length === 0
        ? 'empty'
        : report.cliCache.map((entry) => `SDK ${entry.sdkVersion} → CLI ${entry.cliVersion ?? '?'}`).join(', ')
    }`,
  );
  return `${lines.join('\n')}\n`;
}
