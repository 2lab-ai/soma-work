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
import { CredentialsError, readCredentials } from './credentials';
import { EXIT_FAILURE, EXIT_NOT_REGISTERED, EXIT_OK, EXIT_USAGE } from './exit-codes';
import { installService, type RunCommand, ServiceError, uninstallService } from './launchd';
import { missingSandboxPackages, sandboxWarning } from './linux-sandbox';
import { runMcpRelay } from './mcp-relay';
import { NodeConfigError, nodeCliEnv, readNodeConfig } from './node-env';
import { AgentHomeError } from './ownership';
import { agentPaths, defaultAgentHome } from './paths';
import { RegistrationError, registerNode } from './register';
import { servicePlatform } from './service';
import { collectStatus, formatStatus } from './status';
import { installLinuxService } from './systemd';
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

async function execute(command: Command, io: CliIo): Promise<number> {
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
      const credentials = readCredentials(paths);
      if (!credentials) {
        io.stderr('soma-agent: this machine is not registered (soma-agent register --url <main> --token <token>)\n');
        return EXIT_NOT_REGISTERED;
      }
      const config = readNodeConfig(paths);
      const bundle = bundleSha256(io.scriptPath);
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
      });
      io.onAgent?.(agent);
      return agent.done;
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

/** The sha256 of the file this agent runs from (the installed bundle), or undefined when it cannot be read. */
function bundleSha256(file: string): string | undefined {
  try {
    return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  } catch {
    return undefined;
  }
}

/** Run one `soma-agent` command; resolves with its exit code. */
export async function main(argv: readonly string[], io: CliIo): Promise<number> {
  let command: Command;
  try {
    command = parseArgs(argv);
  } catch (error) {
    io.stderr(`soma-agent: ${(error as Error).message}\n\n${USAGE}`);
    return EXIT_USAGE;
  }
  try {
    return await execute(command, io);
  } catch (error) {
    const known = KNOWN_ERRORS.some((type) => error instanceof type);
    io.stderr(
      `soma-agent: ${known ? (error as Error).message : `unexpected ${(error as Error)?.name ?? 'error'}: ${(error as Error)?.message}`}\n`,
    );
    return EXIT_FAILURE;
  }
}
