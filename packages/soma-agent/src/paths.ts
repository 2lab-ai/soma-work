/**
 * Where the node agent keeps its files (#1528). Everything lives in one agent home, `~/.soma-agent` unless
 * `SOMA_AGENT_HOME` names another (read once, by the command entry — no module reads the environment itself):
 *
 *   credentials.json   node id, main origin, key pair, work root — 0600
 *   config.json        the node's own settings (CLI env, the LLM slot RN-4a fills, npm registry) — optional
 *   state.json         what the running agent reports: connection, since, channels
 *   cli/<sdkVersion>/claude   the Claude Code CLI cache
 *   run/               one record per turn (`turn-<runId>.json`: written before its data connection opens, then with
 *                      its CLI's pid + start time + turn marker), the turn results the main side has not acknowledged
 *                      (`ended-*.json`), the launch gate, the one-agent lock, and the turn proxy's git helper and
 *                      gh wrapper (`proxy-bin/`, #1531 — not `turn-*`: that prefix is the records')
 *   logs/              launchd's stdout/stderr
 *   owned.json         the marker that makes the folder the agent's own (`ownership.ts`) — written by register
 *
 * The folder itself is 0700, and the agent's alone: a folder that already holds someone else's files is refused. The work root (where session folders go) is separate: `~/soma-work` by default.
 */
import * as path from 'node:path';

export interface AgentPaths {
  readonly home: string;
  readonly credentials: string;
  readonly config: string;
  readonly state: string;
  readonly cliCache: string;
  readonly run: string;
  readonly logs: string;
}

export function agentPaths(home: string): AgentPaths {
  return {
    home,
    credentials: path.join(home, 'credentials.json'),
    config: path.join(home, 'config.json'),
    state: path.join(home, 'state.json'),
    cliCache: path.join(home, 'cli'),
    run: path.join(home, 'run'),
    logs: path.join(home, 'logs'),
  };
}

/** `~` and `~/…` against the user's home; anything else made absolute. */
export function expandHome(target: string, userHome: string): string {
  if (target === '~') return userHome;
  if (target.startsWith('~/')) return path.join(userHome, target.slice(2));
  return path.resolve(target);
}

/** The agent home: `SOMA_AGENT_HOME`, else `~/.soma-agent`. */
export function defaultAgentHome(env: Readonly<Record<string, string | undefined>>, userHome: string): string {
  const override = env.SOMA_AGENT_HOME;
  return override ? expandHome(override, userHome) : path.join(userHome, '.soma-agent');
}

export const DEFAULT_WORK_ROOT = '~/soma-work';

/** The launchd label of the user agent. */
export const SERVICE_LABEL = 'ai.2lab.soma-agent';

/** `~/Library/LaunchAgents/ai.2lab.soma-agent.plist` — a user agent, never a system daemon. */
export function launchAgentPlistPath(userHome: string): string {
  return path.join(userHome, 'Library', 'LaunchAgents', `${SERVICE_LABEL}.plist`);
}
