import { RELAY_ID } from '@soma/remote-node/frames';

/**
 * The grammar of `soma-agent` (#1528). Each command takes exactly its own flags, each at most once; anything else is a
 * usage error (no flag is silently ignored — `--sudo` is not a thing here).
 */
export type Command =
  | {
      readonly name: 'register';
      readonly url: string;
      /** On the command line — else (review R1 of #1616) `SOMA_AGENT_TOKEN`, which `ps` does not show other users. */
      readonly token?: string;
      readonly nodeName?: string;
      readonly workRoot?: string;
    }
  | { readonly name: 'run' }
  | { readonly name: 'install-service' }
  | { readonly name: 'uninstall'; readonly removeWorkRoot: boolean }
  | { readonly name: 'status'; readonly json: boolean }
  | { readonly name: 'mcp-relay'; readonly relayId: string }
  | { readonly name: 'help' }
  | { readonly name: 'version' };

export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UsageError';
  }
}

export const USAGE = `soma-agent — run soma-work turns on this machine

  soma-agent register --url <main origin> [--token <registration token>] [--name <name>] [--work-root <dir>]
      Make this machine's key, register it with the main host, keep the node id (~/.soma-agent/credentials.json).
      The token may come from SOMA_AGENT_TOKEN instead of --token (other users of the machine see arguments in ps).
  soma-agent install-service
      Install and start the agent's service, no sudo: macOS a launchd user agent
      (~/Library/LaunchAgents/ai.2lab.soma-agent.plist; gui/<uid>, else user/<uid> over a remote login);
      Linux a systemd --user unit (~/.config/systemd/user/soma-agent.service), else an @reboot crontab line.
  soma-agent status [--json]
      Registration, connection, service and cached CLI versions.
  soma-agent uninstall [--remove-work-root]
      Stop and remove the service, the credentials and the CLI cache. The work root stays unless asked.
  soma-agent run
      Run the agent in the foreground (what the service runs).
  soma-agent mcp-relay <relayId>
      (Started by a turn's CLI, not by hand.) A stdio MCP server that relays to the main host through this turn.
`;

/** Read `--flag value` pairs and bare `--switch`es; each at most once, nothing else. */
function flags(
  argv: readonly string[],
  valued: readonly string[],
  switches: readonly string[],
): { values: Map<string, string>; on: Set<string> } {
  const values = new Map<string, string>();
  const on = new Set<string>();
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (values.has(arg) || on.has(arg)) throw new UsageError(`${arg} given twice`);
    if (valued.includes(arg)) {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) throw new UsageError(`${arg} needs a value`);
      values.set(arg, value);
      i += 1;
    } else if (switches.includes(arg)) {
      on.add(arg);
    } else {
      throw new UsageError(`unknown argument ${JSON.stringify(arg)}`);
    }
  }
  return { values, on };
}

export function parseArgs(argv: readonly string[]): Command {
  const [command, ...rest] = argv;
  switch (command) {
    case undefined:
    case 'help':
    case '--help':
    case '-h':
      if (rest.length > 0) throw new UsageError('help takes no arguments');
      return { name: 'help' };
    case 'version':
    case '--version':
      if (rest.length > 0) throw new UsageError('version takes no arguments');
      return { name: 'version' };
    case 'register': {
      const { values } = flags(rest, ['--url', '--token', '--name', '--work-root'], []);
      const url = values.get('--url');
      const token = values.get('--token');
      if (!url) throw new UsageError('register needs --url <main origin>');
      const nodeName = values.get('--name');
      const workRoot = values.get('--work-root');
      return {
        name: 'register',
        url,
        ...(token !== undefined ? { token } : {}),
        ...(nodeName !== undefined ? { nodeName } : {}),
        ...(workRoot !== undefined ? { workRoot } : {}),
      };
    }
    case 'run':
    case 'install-service':
      flags(rest, [], []);
      return { name: command };
    case 'uninstall':
      return {
        name: 'uninstall',
        removeWorkRoot: flags(rest, [], ['--remove-work-root']).on.has('--remove-work-root'),
      };
    case 'status':
      return { name: 'status', json: flags(rest, [], ['--json']).on.has('--json') };
    case 'mcp-relay': {
      const [relayId, ...extra] = rest;
      if (relayId === undefined || !RELAY_ID.test(relayId) || extra.length > 0) {
        throw new UsageError('mcp-relay takes one relay id');
      }
      return { name: 'mcp-relay', relayId };
    }
    default:
      throw new UsageError(`unknown command ${JSON.stringify(command)}`);
  }
}
