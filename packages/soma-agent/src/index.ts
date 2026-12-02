/**
 * `@soma/soma-agent` — the remote execution node agent (#1528, ADR 0004). It runs on the user's machine and loads
 * nothing of the main side: only `@soma/remote-node` (the shared wire) and `ws`. The command is `cli.ts`; these
 * exports are for tests and for the install path (RN-2b).
 */
export {
  type AgentOptions,
  type AgentTiming,
  CONTROL_LOSS_GRACE_MS,
  DEFAULT_AGENT_TIMING,
  type RunningAgent,
  startAgent,
} from './agent';
export { type CliCache, CliCacheError, createCliCache, installLocalCli, platformPackageName } from './cli-cache';
export { type NodeCredentials, readCredentials } from './credentials';
export * from './exit-codes';
export { renderLaunchAgentPlist } from './launchd';
export { main } from './main';
export { agentPaths, SERVICE_LABEL } from './paths';
export { registerNode } from './register';
export { AGENT_VERSION } from './version';
