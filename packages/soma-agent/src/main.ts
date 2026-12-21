/**
 * The `soma-agent` commands (#1528), with every effect of the outside world passed in (`CliIo`) — the environment,
 * the user's home and uid, the platform, output, and the command runner for launchctl / systemctl / crontab — so the
 * commands run the same in tests.
 * `cli.ts` is the only place that reads the real process.
 */

import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { type RunningAgent, startAgent } from './agent';
import { type Command, parseArgs, USAGE, UsageError } from './args';
import { CliCacheError, createCliCache, DEFAULT_REGISTRY } from './cli-cache';
import { agentLockHolder } from './cli-processes';
import { CredentialsError, readCredentials } from './credentials';
import { EXIT_FAILURE, EXIT_NOT_REGISTERED, EXIT_OK, EXIT_UPDATE_RESTART, EXIT_USAGE } from './exit-codes';
import { installService, type RunCommand, ServiceError, uninstallService } from './launchd';
import { missingSandboxPackages, sandboxWarning } from './linux-sandbox';
import { runMcpRelay } from './mcp-relay';
import { NodeConfigError, nodeCliEnv, readNodeConfig } from './node-env';
import { AgentHomeError } from './ownership';
import { type AgentPaths, agentPaths, defaultAgentHome } from './paths';
import { RegistrationError, registerNode } from './register';
import { restartMode, type SupervisedChild, superviseRestart } from './restart';
import {
  applyUpdate,
  type BootDecision,
  bootGuard,
  checkBundleWith,
  fetchBundle,
  restorePrevious,
  rollbackTrial,
  takeUpdateReport,
  trialPassed,
  updatePaths,
} from './self-update';
import { servicePlatform } from './service';
import { collectStatus, formatStatus } from './status';
import { cronPidPath, installLinuxService } from './systemd';
import { AGENT_VERSION } from './version';

export interface CliIo {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly userHome: string;
  readonly uid: number;
  /** `process.platform`: which service keeps the agent running (launchd on macOS; systemd or cron on Linux). */
  readonly platform: NodeJS.Platform;
  /** The node executable and this script — what the service runs. */
  readonly execPath: string;
  readonly scriptPath: string;
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
  readonly run: RunCommand;
  /** Called with the running agent, so the caller can stop it on a signal. */
  readonly onAgent?: (agent: RunningAgent) => void;
  /** The process's stdin (`mcp-relay` reads the CLI's messages from it). */
  readonly stdin?: NodeJS.ReadableStream;
  /** RN-10a (#1675) — this process and its parent (how it comes back after an update: `restart.ts`). */
  readonly pid?: number;
  readonly ppid?: number;
  /** RN-10a — how the cron/nohup mode starts the new bundle (default: detached, stdio inherited). */
  readonly spawnAgent?: (
    command: readonly string[],
    env: Readonly<Record<string, string | undefined>>,
  ) => SupervisedChild | undefined;
}

const KNOWN_ERRORS = [
  UsageError,
  RegistrationError,
  CliCacheError,
  CredentialsError,
  NodeConfigError,
  ServiceError,
  AgentHomeError,
];

async function execute(command: Command, io: CliIo, boot: BootDecision = { kind: 'normal' }): Promise<number> {
  const paths = agentPaths(defaultAgentHome(io.env, io.userHome));
  switch (command.name) {
    case 'help':
      io.stdout(USAGE);
      return EXIT_OK;
    case 'version':
      io.stdout(`soma-agent ${AGENT_VERSION}\n`);
      return EXIT_OK;
    case 'register': {
      // The token from the command line, else from SOMA_AGENT_TOKEN (review R1 of #1616: what the installer uses — an
      // argument shows in `ps` to every user of the machine, an environment variable to this user only).
      const token = command.token ?? io.env.SOMA_AGENT_TOKEN;
      if (!token) {
        io.stderr(`soma-agent: register needs --token <registration token> or SOMA_AGENT_TOKEN\n\n${USAGE}`);
        return EXIT_USAGE;
      }
      const credentials = await registerNode({
        url: command.url,
        token,
        name: command.nodeName,
        workRoot: command.workRoot,
        paths,
        userHome: io.userHome,
      });
      io.stdout(
        `registered as ${credentials.nodeId} with ${credentials.url}\n` +
          `work root ${credentials.workRoot}\nnext: soma-agent install-service\n`,
      );
      return EXIT_OK;
    }
    case 'run': {
      const update = updatePaths(paths.home);
      const bundle = bundleSha256(io.scriptPath);
      // RN-10a — the boot guard already ran (`main`, before the arguments were read).
      if (boot.kind === 'trial') io.stdout(`${new Date().toISOString()} running agent ${boot.version} on trial\n`);
      const credentials = readCredentials(paths);
      if (!credentials) {
        io.stderr('soma-agent: this machine is not registered (soma-agent register --url <main> --token <token>)\n');
        return EXIT_NOT_REGISTERED;
      }
      const config = readNodeConfig(paths);
      const sandbox = sandboxWarning(missingSandboxPackages(io.platform, io.env.PATH));
      if (sandbox) io.stderr(`soma-agent: ${sandbox}\n`);
      const agent = startAgent({
        paths,
        credentials,
        cliCache: createCliCache({ dir: paths.cliCache, registry: config.registry ?? DEFAULT_REGISTRY }),
        cliEnv: nodeCliEnv(io.env, config),
        log: (line) => io.stdout(`${new Date().toISOString()} ${line}\n`),
        // A turn's CLI starts `soma-agent mcp-relay <id>`: this very program (#1532).
        selfCommand: [io.execPath, io.scriptPath],
        ...(bundle ? { bundleSha256: bundle } : {}),
        // RN-10a — its own update: only an agent that can read the bundle it runs (else offers are `not-installed`).
        ...(bundle
          ? {
              selfUpdate: {
                apply: (offer, signal) =>
                  applyUpdate(offer, signal, {
                    paths: update,
                    running: io.scriptPath,
                    runningSha256: bundle,
                    runningVersion: AGENT_VERSION,
                    mainUrl: credentials.url,
                    fetchBundle: (url, maxBytes, s) => fetchBundle(url, maxBytes, s),
                    checkBundle: checkBundleWith(io.execPath, io.env),
                  }),
                ...(boot.kind === 'trial' ? { trialDeadlineAt: boot.deadlineAt } : {}),
                accepted: () => trialPassed(update, bundle),
                rollback: () => rollbackTrial(update, bundle),
                takeReport: () => takeUpdateReport(update),
              },
            }
          : {}),
      });
      io.onAgent?.(agent);
      const code = await agent.done;
      return code === EXIT_UPDATE_RESTART ? restartAfterUpdate(io, paths) : code;
    }
    case 'install-service': {
      if (!readCredentials(paths)) {
        io.stderr('soma-agent: this machine is not registered (soma-agent register --url <main> --token <token>)\n');
        return EXIT_NOT_REGISTERED;
      }
      const service = {
        paths,
        userHome: io.userHome,
        uid: io.uid,
        programArguments: [io.execPath, io.scriptPath, 'run'],
        environment: (io.env.PATH ? { PATH: io.env.PATH } : {}) as Readonly<Record<string, string>>,
        run: io.run,
      };
      if (servicePlatform(io.platform) === 'darwin') {
        const { plistPath, domain } = await installService(service);
        io.stdout(`installed ${plistPath}\nloaded into ${domain} (launchd, no sudo); logs in ${paths.logs}\n`);
        if (domain.startsWith('user/')) {
          io.stdout(
            'no login session here (a remote login), so it runs in the user domain: it runs now, and after a restart it starts at the next login on this Mac. A login on the Mac itself without a restart loads a second copy (it waits on this one): running the install line again keeps one\n',
          );
        }
        return EXIT_OK;
      }
      const installed = await installLinuxService({ ...service, userName: io.env.USER ?? io.env.LOGNAME, env: io.env });
      io.stdout(
        `installed ${installed.definition}\nstarted with ${installed.kind === 'systemd' ? 'systemd --user' : 'cron @reboot + nohup'} (no sudo); logs in ${paths.logs}\n`,
      );
      for (const note of installed.notes) io.stdout(`${note}\n`);
      return EXIT_OK;
    }
    case 'uninstall': {
      const result = await uninstallService({
        paths,
        userHome: io.userHome,
        uid: io.uid,
        run: io.run,
        removeWorkRoot: command.removeWorkRoot,
        platform: servicePlatform(io.platform),
        env: io.env,
      });
      for (const removed of result.removed) io.stdout(`removed ${removed}\n`);
      if (result.workRootKept) io.stdout(`kept the work root ${result.workRootKept} (--remove-work-root deletes it)\n`);
      return EXIT_OK;
    }
    case 'mcp-relay':
      if (!io.stdin) {
        io.stderr('soma-agent mcp-relay: no stdin\n');
        return EXIT_FAILURE;
      }
      return runMcpRelay(command.relayId, { env: io.env, stdin: io.stdin, write: io.stdout, stderr: io.stderr });
    case 'status': {
      const report = collectStatus({
        paths,
        userHome: io.userHome,
        uid: io.uid,
        run: io.run,
        platform: servicePlatform(io.platform),
        missingSandbox: missingSandboxPackages(io.platform, io.env.PATH),
        env: io.env,
      });
      io.stdout(command.json ? `${JSON.stringify(report, null, 2)}\n` : formatStatus(report));
      return EXIT_OK;
    }
  }
}

/** RN-10a — another live agent holds this agent home's lock (this process will not run: its start is not a boot). */
function anotherAgentRuns(paths: AgentPaths, pid: number): boolean {
  try {
    const holder = agentLockHolder(paths.run);
    return holder?.state === 'alive' && holder.owner.pid !== pid;
  } catch {
    return false;
  }
}

/** RN-10a — whether the agent `pid` runs this home and is online (its `state.json`). */
function stateOnline(paths: AgentPaths, pid: number): boolean {
  try {
    const state = JSON.parse(fs.readFileSync(paths.state, 'utf8')) as { pid?: unknown; connection?: unknown };
    return state.pid === pid && state.connection === 'online';
  } catch {
    return false;
  }
}

/**
 * RN-10a (#1675) — come back from the bundle now in place (`restart.ts`): exit with the restart code when a service
 * (launchd, systemd, or the supervising agent) starts this process again; else start it here and supervise the start.
 */
async function restartAfterUpdate(io: CliIo, paths: AgentPaths): Promise<number> {
  const pid = io.pid ?? process.pid;
  const mode = restartMode({
    platform: io.platform,
    uid: io.uid,
    pid,
    ppid: io.ppid ?? process.ppid,
    env: io.env,
    userHome: io.userHome,
    run: io.run,
  });
  if (mode === 'service') return EXIT_UPDATE_RESTART;
  const update = updatePaths(paths.home);
  const log = (line: string) => io.stdout(`${new Date().toISOString()} ${line}\n`);
  log(`restart: no service starts this agent again; starting ${update.bundle}`);
  try {
    fs.mkdirSync(paths.logs, { recursive: true, mode: 0o700 });
  } catch {
    // The pid file is then not written; the start goes on.
  }
  const result = await superviseRestart({
    command: [io.execPath, update.bundle, 'run'],
    env: io.env,
    pidFile: cronPidPath(paths),
    selfPid: pid,
    isOnline: (child) => stateOnline(paths, child),
    log,
    ...(io.spawnAgent ? { spawn: io.spawnAgent } : {}),
  });
  if (result === 'not-started') {
    // Not even started: the previous bundle goes back (the next boot runs it) and the failure is kept to report.
    restorePrevious(update, 'restart-failed');
    io.stderr('soma-agent: the agent could not be started again; the previous bundle is back for the next start\n');
    return EXIT_FAILURE;
  }
  return result;
}

/** The sha256 of the file this agent runs from (the installed bundle), or undefined when it cannot be read. */
function bundleSha256(file: string): string | undefined {
  try {
    return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  } catch {
    return undefined;
  }
}

/** Run one `soma-agent` command; resolves with its exit code. */
/**
 * RN-10a (#1675; review round 1 of #1678) — the boot guard of `run`, the first thing it does — before its arguments are
 * read: a start of a bundle on trial counts (so a new bundle that fails anywhere after this — a usage error, a throw,
 * a crash — uses up its starts), and past its starts or its time the previous bundle goes back. Not counted while
 * another agent holds this home (a second copy launchd retries would use the new bundle's starts up). Never throws.
 */
function guardBoot(io: CliIo): BootDecision {
  try {
    const paths = agentPaths(defaultAgentHome(io.env, io.userHome));
    if (anotherAgentRuns(paths, io.pid ?? process.pid)) return { kind: 'normal' };
    return bootGuard(updatePaths(paths.home), bundleSha256(io.scriptPath));
  } catch {
    return { kind: 'normal' };
  }
}

export async function main(argv: readonly string[], io: CliIo): Promise<number> {
  const boot: BootDecision = argv[0] === 'run' ? guardBoot(io) : { kind: 'normal' };
  if (boot.kind === 'rolled-back') {
    io.stderr(
      'soma-agent: the new agent bundle did not reach the main host; the previous one is back — restarting into it\n',
    );
    try {
      return await restartAfterUpdate(io, agentPaths(defaultAgentHome(io.env, io.userHome)));
    } catch (error) {
      io.stderr(`soma-agent: restarting failed: ${(error as Error)?.message}\n`);
      return EXIT_FAILURE;
    }
  }
  let command: Command;
  try {
    command = parseArgs(argv);
  } catch (error) {
    io.stderr(`soma-agent: ${(error as Error).message}\n\n${USAGE}`);
    return EXIT_USAGE;
  }
  try {
    return await execute(command, io, boot);
  } catch (error) {
    const known = KNOWN_ERRORS.some((type) => error instanceof type);
    io.stderr(
      `soma-agent: ${known ? (error as Error).message : `unexpected ${(error as Error)?.name ?? 'error'}: ${(error as Error)?.message}`}\n`,
    );
    return EXIT_FAILURE;
  }
}
