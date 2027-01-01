/**
 * A node turn's MCP on the main side (#1532, .prd/42 §2 · §3 · §5, R6 · R10 — V4b.3 and the wiring of V4b.1 · V4b.4):
 * the main side's own servers run in the bot (the node's CLI is told their names), the external ones it keeps are relayed
 * (the node gets `soma-agent mcp-relay <relayId>`, nothing of theirs), so the spawn frame — env and `--mcp-config` — carries no forbidden key and no main secret value, and the wire guard knows
 * those values (a frame that did carry one is not sent); the relay's `mcp` frames and the file bridge's `rpc` calls ride
 * the turn's one data connection; the turn's end ends its records and servers, what they are doing included. A turn without the policy gets no server.
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { SpawnOptions } from '@anthropic-ai/claude-agent-sdk';
import { createSdkMcpServer } from '@anthropic-ai/claude-agent-sdk';
import type { FrameChannel } from '@soma/remote-node/channel';
import { type Frame, type SpawnFrame, toWireData } from '@soma/remote-node/frames';
import { isForbiddenWireEnvKey } from '@soma/remote-node/wire-env';
import { inspectSpawnFrame } from '@soma/remote-node/wire-guard';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NodeTurnPolicy } from '../../agent-runtime/node-placement';
import { evaluateToolPolicy } from '../../agent-runtime/policy/tool-policy';
import { RemoteSpawnRefusedError } from '../../agent-runtime/remote/remote-claude-process';
import { createInternalMcpServer } from '../../internal-mcp-servers';
import { LAUNCH_SCRIPT } from '../../sandbox/mcp-launch-dir';
import { slackFiles } from '../../test-utils/slack-files';
import { channelPair, type RecordingChannel } from '../__fixtures__/channel-pair';
import { type CallClearance, TURN_ENDED_MESSAGE } from '../call-clearance';
import { GitCredentials } from '../git-credentials';
import type { RelayedServerClient } from '../mcp-relay';
import { createNodeTurns } from '../node-turns';
import type { GateTransport } from '../sdk-mcp-gate';
import { TurnTokens } from '../turn-tokens';

const SESSION = 'work:C1:1.1';
const PLACEMENT = { nodeId: 'node_a', workDir: '/Users/owner/soma-work/session-1', repo: 'owner/repo' };
const MAIN_ENV: Record<string, string> = {
  PATH: '/usr/bin:/bin',
  HOME: '/main/home-SECRET',
  ANTHROPIC_BASE_URL: 'http://127.0.0.1:3456',
  ANTHROPIC_API_KEY: 'owner-tenant-key-SECRET-1532',
  DISABLE_AUTO_COMPACT: '1',
};
/** The values the main side fills into its servers: none may cross. */
const SERVER_SECRETS = {
  github: 'ghs_installation_token_SECRET_1532_01',
  slack: 'xoxb-bot-token-SECRET-1532-02',
  bearer: 'Bearer remote-api-key-SECRET-1532-03',
  context: '{"user":"U0OWNER","channel":"C1","threadTs":"1.1","SECRET":"ctx-1532-04"}',
};

function mcpServers(): Record<string, unknown> {
  return {
    github: {
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-github'],
      env: { GITHUB_PERSONAL_ACCESS_TOKEN: SERVER_SECRETS.github },
    },
    // The main side's own, as its builder makes them: the session may upload from one folder there.
    'slack-mcp': createInternalMcpServer(
      'slack-mcp',
      {
        SLACK_BOT_TOKEN: SERVER_SECRETS.slack,
        SLACK_MCP_CONTEXT: SERVER_SECRETS.context,
        SOMA_UPLOAD_ROOTS: JSON.stringify([path.join(dataDir, 'uploads')]),
      },
      { jobOutput: () => ({ id: 'j1', job: 'report', owner: 'U0OWNER', channels: ['C0TEAM'] }) },
    ),
    'remote-api': {
      type: 'http',
      url: 'https://mcp.example.test/mcp',
      headers: { Authorization: SERVER_SECRETS.bearer },
    },
    'model-command': createInternalMcpServer('model-command', { SOMA_DATA_DIR: dataDir }),
    context7: { command: 'npx', args: ['-y', '@upstash/context7-mcp'] },
    'permission-prompt': createSdkMcpServer({ name: 'permission-prompt', tools: [] }),
  };
}

const policy: NodeTurnPolicy = (tool, input, stage) =>
  evaluateToolPolicy(tool, input, {
    user: 'U0OWNER',
    isAdmin: false,
    mode: 'bypass',
    aborted: false,
    isDangerousRuleDisabled: () => false,
    checkMcpToolPermission: () => null,
    checkEnvSkillPermission: () => null,
    checkEnvPluginMcpPermission: () => null,
    nodeTurn: { nodeId: PLACEMENT.nodeId, stage },
  });

let dataDir: string;
let tokens: TurnTokens;
let opened: Array<{ request: { turnId: string }; node: RecordingChannel }>;
let relayCalls: Array<{ server: string; name: string; args: Record<string, unknown>; env: unknown }>;
let relayCloses: number;

beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'node-turns-mcp-'));
  tokens = new TurnTokens();
  opened = [];
  relayCalls = [];
  relayCloses = 0;
});

afterEach(() => {
  fs.rmSync(dataDir, { recursive: true, force: true });
});

function nodeTurns() {
  return createNodeTurns({
    // #1533 — the node's registry row: its owner and work root (the card's folder goes relative to it).
    nodes: () => ({ owner: 'U0OWNER', workRoot: '/Users/owner/soma-work' }),
    notifyOwner: async () => undefined,
    hub: {
      openChannel: (_nodeId: string, request: { sessionKey: string; turnId: string }): Promise<FrameChannel> => {
        const { main, node } = channelPair();
        opened.push({ request, node });
        return Promise.resolve(main);
      },
    },
    tokens,
    git: new GitCredentials({
      dataDir,
      authority: { mint: vi.fn(), revoke: vi.fn() } as never,
      isTurnLive: (b) => tokens.isLive(b),
    }),
    cliVersion: '2.1.321',
    sdkVersion: '0.3.1',
    models: () => ['claude-sonnet-4-5'],
    connectRelay:
      () =>
      async (relay): Promise<RelayedServerClient> => ({
        listTools: async () => [{ name: 'send_file' }],
        callTool: async (name, args) => {
          relayCalls.push({ server: relay.server, name, args, env: relay.config.env });
          return { content: [{ type: 'text', text: `ok ${name}` }] };
        },
        close: async () => {
          relayCloses += 1;
        },
      }),
  });
}

/** The SDK's spawn arguments for these servers: `--mcp-config` with each server's config, as the SDK writes it. */
function sdkArgs(servers: Record<string, unknown>): string[] {
  const wire = Object.fromEntries(
    Object.entries(servers).map(([name, config]) => {
      const c = config as Record<string, unknown>;
      return [name, c.type === 'sdk' ? { type: 'sdk', name } : c];
    }),
  );
  return ['--output-format', 'stream-json', '--mcp-config', JSON.stringify({ mcpServers: wire })];
}

function spawnOptions(env: Record<string, string>, args: string[]): SpawnOptions {
  return { command: '/main/only/claude', args, cwd: PLACEMENT.workDir, env, signal: new AbortController().signal };
}

/** The Agent SDK's side of an in-process server: what it delivers, and what the server answers, by request id. */
class SdkSide implements GateTransport {
  private readonly answers = new Map<number, (result: unknown) => void>();
  private nextId = 0;
  onmessage?: (message: unknown) => void;
  onclose?: () => void;
  onerror?: (error: Error) => void;
  async start() {}
  async close() {}
  async send(message: unknown) {
    const { id, result, error } = message as { id: number; result?: unknown; error?: unknown };
    this.answers.get(id)?.(result ?? { error });
  }
  call(name: string, args: Record<string, unknown>): Promise<unknown> {
    const id = ++this.nextId;
    return new Promise((resolve) => {
      this.answers.set(id, resolve);
      this.onmessage?.({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
    });
  }
}

async function waitFor<T>(probe: () => T | undefined | false, what: string, ms = 5_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = probe();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

describe('a node turn’s MCP servers (V4b.3)', () => {
  it('relays the external servers it fills, keeps in-process ones — its own — (gated), and passes on only what carries nothing of ours', () => {
    const prepared = nodeTurns().prepare({
      sessionOwner: 'U0OWNER',
      sessionKey: SESSION,
      placement: PLACEMENT,
      mainEnv: MAIN_ENV,
      mcpServers: mcpServers(),
      permissionPromptToolName: 'mcp__permission-prompt__permission_prompt',
      policy,
    });
    const servers = prepared.mcpServers as Record<string, Record<string, unknown>>;
    // Every stdio server the node starts, starts from / (review round 4 of #1564).
    const fromRoot = ['-c', LAUNCH_SCRIPT, 'mcp-launch', '/'];
    for (const name of ['github', 'remote-api']) {
      expect(servers[name], name).toEqual({
        type: 'stdio',
        command: '/bin/sh',
        args: [...fromRoot, 'soma-agent', 'mcp-relay', expect.stringMatching(/^[A-Za-z0-9_-]{16}$/)],
      });
    }
    const ids = ['github', 'remote-api'].map((n) => (servers[n].args as string[]).slice(-1)[0]);
    expect(new Set(ids).size).toBe(2);
    expect(servers.context7).toEqual({ command: '/bin/sh', args: [...fromRoot, 'npx', '-y', '@upstash/context7-mcp'] });
    for (const name of ['permission-prompt', 'slack-mcp', 'model-command'])
      expect(servers[name].type, name).toBe('sdk');
  });

  it('the spawn frame — env and --mcp-config — holds no forbidden key and no main secret value', async () => {
    const prepared = nodeTurns().prepare({
      sessionOwner: 'U0OWNER',
      sessionKey: SESSION,
      placement: PLACEMENT,
      mainEnv: MAIN_ENV,
      mcpServers: mcpServers(),
      policy,
    });
    prepared.factory(spawnOptions(prepared.env, sdkArgs(prepared.mcpServers)));
    const turn = await waitFor(() => opened[0], 'the channel');
    const spawn = (await waitFor(() => turn.node.received.find((f) => f.type === 'spawn'), 'spawn')) as SpawnFrame;
    const raw = JSON.stringify(spawn);
    for (const value of [...Object.values(SERVER_SECRETS), MAIN_ENV.ANTHROPIC_API_KEY, MAIN_ENV.HOME]) {
      expect(raw).not.toContain(value);
    }
    for (const key of Object.keys(spawn.env)) expect(isForbiddenWireEnvKey(key), key).toBe(false);
    const config = JSON.parse(spawn.args[spawn.args.indexOf('--mcp-config') + 1]) as {
      mcpServers: Record<string, Record<string, unknown>>;
    };
    for (const [name, server] of Object.entries(config.mcpServers)) {
      expect(server.env, name).toBeUndefined();
      expect(server.headers, name).toBeUndefined();
    }
    // The guard's own structural check, as the node runs it: nothing to find.
    expect(inspectSpawnFrame(spawn, { secretValues: Object.values(SERVER_SECRETS) })).toEqual([]);
  });

  // Review round 1 of #1564 (astra P1): `--token=-…` — a credential flag's value that starts with `-` — kept the server
  // on the node, value and all. Now it is relayed, and the final spawn frame holds nothing of the value.
  it('a credential flag whose value starts with - is relayed: the spawn frame holds none of the value', async () => {
    const VALUE = '-abcSECRET1534xyz-dash-led';
    const prepared = nodeTurns().prepare({
      sessionOwner: 'U0OWNER',
      sessionKey: SESSION,
      placement: PLACEMENT,
      mainEnv: MAIN_ENV,
      mcpServers: { dashed: { command: 'x-mcp', args: [`--token=${VALUE}`] } },
      policy,
    });
    const servers = prepared.mcpServers as Record<string, Record<string, unknown>>;
    expect((servers.dashed.args as string[]).slice(4, 6)).toEqual(['soma-agent', 'mcp-relay']);
    prepared.factory(spawnOptions(prepared.env, sdkArgs(prepared.mcpServers)));
    const turn = await waitFor(() => opened[0], 'the channel');
    const spawn = (await waitFor(() => turn.node.received.find((f) => f.type === 'spawn'), 'spawn')) as SpawnFrame;
    const raw = JSON.stringify(spawn);
    expect(raw).not.toContain(VALUE);
    expect(raw).not.toContain('abcSECRET1534xyz');
  });

  it('the wire guard knows the relayed servers’ values: a frame that carried one is not sent', () => {
    const prepared = nodeTurns().prepare({
      sessionOwner: 'U0OWNER',
      sessionKey: SESSION,
      placement: PLACEMENT,
      mainEnv: MAIN_ENV,
      mcpServers: mcpServers(),
      policy,
    });
    // The servers as they were, unrelayed — what a builder bug would put on the wire.
    const leaking = { ...prepared.mcpServers, github: { command: 'x', args: [SERVER_SECRETS.github] } };
    expect(() => prepared.factory(spawnOptions(prepared.env, sdkArgs(leaking)))).toThrow(RemoteSpawnRefusedError);
    expect(opened).toHaveLength(0);
  });

  it('every header value and every credential-named env value of a relayed server is a secret of the whole frame (review rounds 1–2, P1)', () => {
    const bareKey = SERVER_SECRETS.bearer.slice('Bearer '.length);
    // A server the node runs as it is, holding what one of the relayed servers carries — in its args, in the CLI's env.
    const leaks: Array<[string, (servers: Record<string, unknown>, env: Record<string, string>) => void]> = [
      [
        'an Authorization header value in another server’s args',
        (s) => {
          s.context7 = { command: 'npx', args: ['-y', '@upstash/context7-mcp', '--auth', SERVER_SECRETS.bearer] };
        },
      ],
      [
        'the credential of an Authorization header in another server’s args',
        (s) => {
          s.context7 = { command: 'npx', args: ['-y', '@upstash/context7-mcp', '--api-key', bareKey] };
        },
      ],
      [
        'a credential-named env value (the github token) in another server’s args',
        (s) => {
          s.context7 = { command: 'npx', args: ['-y', '@upstash/context7-mcp', SERVER_SECRETS.github] };
        },
      ],
      [
        'a credential one of the main side’s own servers was given, in another server’s args',
        (s) => {
          s.context7 = { command: 'npx', args: ['-y', '@upstash/context7-mcp', SERVER_SECRETS.slack] };
        },
      ],
      [
        'an Authorization header value in the CLI’s env',
        (_s, env) => {
          // A key the wire env lets through (the guard reads the env as it goes).
          env.CLAUDE_CODE_STREAM_CLOSE_TIMEOUT = SERVER_SECRETS.bearer;
        },
      ],
    ];
    for (const [what, leak] of leaks) {
      opened = [];
      const servers = mcpServers();
      servers['other-api'] = {
        type: 'http',
        url: 'https://other.example.test/mcp',
        headers: { Cookie: 'session=cookie-SECRET-1532-05' },
      };
      const prepared = nodeTurns().prepare({
        sessionOwner: 'U0OWNER',
        sessionKey: SESSION,
        placement: PLACEMENT,
        mainEnv: MAIN_ENV,
        mcpServers: servers,
        policy,
      });
      const wire = { ...prepared.mcpServers } as Record<string, unknown>;
      const env = { ...prepared.env } as Record<string, string>;
      leak(wire, env);
      expect(() => prepared.factory(spawnOptions(env, sdkArgs(wire))), what).toThrow(RemoteSpawnRefusedError);
      expect(opened, what).toHaveLength(0);
    }
    // A Cookie header's value, too.
    const servers = mcpServers();
    servers['other-api'] = {
      type: 'http',
      url: 'https://other.example.test/mcp',
      headers: { Cookie: 'session=cookie-SECRET-1532-05' },
    };
    const prepared = nodeTurns().prepare({
      sessionOwner: 'U0OWNER',
      sessionKey: SESSION,
      placement: PLACEMENT,
      mainEnv: MAIN_ENV,
      mcpServers: servers,
      policy,
    });
    const wire = { ...prepared.mcpServers, context7: { command: 'x', args: ['session=cookie-SECRET-1532-05'] } };
    expect(() => prepared.factory(spawnOptions(prepared.env, sdkArgs(wire)))).toThrow(RemoteSpawnRefusedError);
    expect(opened).toHaveLength(0);
  });

  it('without the turn’s policy no MCP server reaches the node', () => {
    const prepared = nodeTurns().prepare({
      sessionOwner: 'U0OWNER',
      sessionKey: SESSION,
      placement: PLACEMENT,
      mainEnv: MAIN_ENV,
      mcpServers: mcpServers(),
    });
    expect(prepared.mcpServers).toEqual({});
  });
});

describe('a node turn’s relay and file bridge on the data connection (V4b.1 · V4b.4 wiring)', () => {
  async function startTurn() {
    const prepared = nodeTurns().prepare({
      sessionOwner: 'U0OWNER',
      sessionKey: SESSION,
      placement: PLACEMENT,
      mainEnv: MAIN_ENV,
      mcpServers: mcpServers(),
      policy,
    });
    const servers = prepared.mcpServers as Record<string, { args: string[] }>;
    const child = prepared.factory(spawnOptions(prepared.env, sdkArgs(prepared.mcpServers)));
    // The test ends the turn by closing the connection under the CLI: that is the process's error, expected here.
    (child as unknown as { on(event: 'error', listener: () => void): void }).on('error', () => undefined);
    const turn = await waitFor(() => opened[0], 'the channel');
    const spawn = (await waitFor(() => turn.node.received.find((f) => f.type === 'spawn'), 'spawn')) as SpawnFrame;
    const relayOf = (name: string) => servers[name].args.slice(-1)[0];
    return { prepared, turn, spawn, relayOf, clearance: prepared.clearances as CallClearance };
  }

  /** The node's agent answers the main side's file-read calls with `text` — `before` it does, if given. */
  function serveFile(
    turn: { node: RecordingChannel },
    nodeFile: string,
    token: string | undefined,
    before?: () => void,
  ) {
    turn.node.onFrame((frame: Frame) => {
      if ('ch' in frame && frame.ch === 'rpc' && frame.type === 'call') {
        expect(frame).toMatchObject({ method: 'file-read', token, params: { path: nodeFile } });
        before?.();
        turn.node.send({
          ch: 'rpc',
          type: 'result',
          id: frame.id,
          result: { size: '5', data: toWireData(Buffer.from('hello')), eof: '1' },
        });
      }
    });
  }

  /** slack-mcp, connected as the SDK connects it, with a Slack that writes down what it is sent. */
  async function slackSide(prepared: { mcpServers: Record<string, unknown> }) {
    const { instance } = prepared.mcpServers['slack-mcp'] as {
      instance: {
        connect(t: GateTransport): Promise<void>;
        slack: { files: unknown };
        env: Record<string, string>;
      };
    };
    const { files, taken: uploads } = await slackFiles();
    instance.slack.files = files;
    const side = new SdkSide();
    void instance.connect(side);
    return { side, uploads, instance };
  }

  it('a cleared slack-mcp upload brings the node’s file over the same connection and runs once on the copy', async () => {
    const { prepared, turn, spawn, clearance } = await startTurn();
    const nodeFile = `${PLACEMENT.workDir}/out/report.txt`;
    const args = { file_path: nodeFile, title: 'report' };
    clearance.clear('mcp__slack-mcp__send_file', args);
    serveFile(turn, nodeFile, spawn.turnToken);
    const { side, uploads, instance } = await slackSide(prepared);
    const answer = await side.call('send_file', args);
    expect(answer, JSON.stringify(answer)).not.toMatchObject({ isError: true });
    // The real server took the copy — its folder is among the ones this turn may upload from — and sent the bytes.
    expect(uploads).toHaveLength(1);
    expect(String(uploads[0].file)).toBe('hello');
    expect(uploads[0].filename).toBe('report.txt');
    const roots = JSON.parse(instance.env.SOMA_UPLOAD_ROOTS) as string[];
    expect(roots).toHaveLength(2);
    expect(fs.existsSync(roots[1])).toBe(true);
    // Once: a replay finds no clearance.
    expect(await side.call('send_file', args)).toMatchObject({ isError: true });
    expect(uploads).toHaveLength(1);
    // The turn ends: its records and its copies go.
    turn.node.close('done');
    await waitFor(() => !clearance.alive, 'the turn end');
    await waitFor(() => !fs.existsSync(roots[1]), 'the copies removed');
  });

  it('a cron job’s message takes its text from the node’s file, over the same connection', async () => {
    const { prepared, turn, spawn, clearance } = await startTurn();
    const nodeFile = `${PLACEMENT.workDir}/out/feed.txt`;
    const args = { channel: 'C0TEAM', text_file: nodeFile };
    clearance.clear('mcp__slack-mcp__post_channel_message', args);
    serveFile(turn, nodeFile, spawn.turnToken);
    const { side, instance } = await slackSide(prepared);
    const posted: unknown[] = [];
    // The parts of its two clients, as `slackSide` does: the gate gives the server itself no other fields.
    const { slack, poster } = instance as unknown as Record<'slack' | 'poster', Record<string, unknown>>;
    slack.users = { info: async () => ({ user: {} }) };
    slack.conversations = { info: async () => ({ channel: { is_private: false } }) };
    slack.chat = { getPermalink: async () => ({}) };
    poster.chat = { postMessage: async (message: unknown) => ({ ts: String(posted.push(message)) }) };
    const answer = await side.call('post_channel_message', args);
    expect(answer, JSON.stringify(answer)).not.toMatchObject({ isError: true });
    expect(posted).toEqual([expect.objectContaining({ channel: 'C0TEAM', text: 'hello' })]);
  });

  it('an upload whose turn ends while the node’s file comes over sends nothing', async () => {
    const { prepared, turn, spawn, clearance } = await startTurn();
    const nodeFile = `${PLACEMENT.workDir}/out/report.txt`;
    clearance.clear('mcp__slack-mcp__send_file', { file_path: nodeFile });
    serveFile(turn, nodeFile, spawn.turnToken, () => clearance.end());
    const { side, uploads } = await slackSide(prepared);
    const answer = await side.call('send_file', { file_path: nodeFile });
    expect(answer).toMatchObject({ isError: true, content: [{ text: TURN_ENDED_MESSAGE }] });
    expect(uploads).toHaveLength(0);
  });

  it('one of the main side’s own servers runs nothing nobody cleared', async () => {
    const { prepared } = await startTurn();
    const { side, uploads } = await slackSide(prepared);
    expect(await side.call('send_file', { file_path: `${PLACEMENT.workDir}/a` })).toMatchObject({ isError: true });
    expect(uploads).toHaveLength(0);
  });

  it('a node’s rpc call for a method only the main side calls (file-read) is refused — no git token is asked for (review round 1, P2)', async () => {
    const issue = vi.spyOn(GitCredentials.prototype, 'issue');
    try {
      const { turn, spawn } = await startTurn();
      turn.node.send({
        ch: 'rpc',
        type: 'call',
        id: 41,
        method: 'file-read',
        token: spawn.turnToken as string,
        params: { path: '/etc/hosts', offset: '0', length: '10' },
      });
      const answer = await waitFor(
        () => turn.node.received.find((f) => 'ch' in f && f.ch === 'rpc' && f.id === 41),
        'the rpc answer',
      );
      expect(answer).toMatchObject({ type: 'fail', message: expect.stringMatching(/file-read/) });
      expect(issue).not.toHaveBeenCalled();
    } finally {
      issue.mockRestore();
    }
  });

  it('a cleared relayed call runs once on the main side with the server’s own config, and its server closes with the turn', async () => {
    const { turn, spawn, relayOf, clearance } = await startTurn();
    clearance.clear('mcp__github__get_issue', { n: 1 });
    turn.node.send({
      ch: 'mcp',
      type: 'request',
      id: 1,
      relayId: relayOf('github'),
      token: spawn.turnToken as string,
      message: JSON.stringify({
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: { name: 'get_issue', arguments: { n: 1 } },
      }),
    });
    const answer = await waitFor(
      () => turn.node.received.find((f) => 'ch' in f && f.ch === 'mcp' && f.type === 'response'),
      'the relay answer',
    );
    expect(JSON.parse((answer as { message: string }).message)).toMatchObject({
      id: 7,
      result: { content: [{ text: 'ok get_issue' }] },
    });
    expect(relayCalls).toEqual([
      expect.objectContaining({ server: 'github', env: { GITHUB_PERSONAL_ACCESS_TOKEN: SERVER_SECRETS.github } }),
    ]);
    turn.node.close('done');
    await waitFor(() => relayCloses === 1, 'the relayed server closed');
  });

  it('a relayed call nobody cleared runs nothing', async () => {
    const { turn, spawn, relayOf } = await startTurn();
    turn.node.send({
      ch: 'mcp',
      type: 'request',
      id: 1,
      relayId: relayOf('github'),
      token: spawn.turnToken as string,
      message: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'run', arguments: {} } }),
    });
    const answer = await waitFor(() => turn.node.received.find((f) => 'ch' in f && f.ch === 'mcp'), 'the relay answer');
    expect(JSON.parse((answer as { message: string }).message).result.isError).toBe(true);
    expect(relayCalls).toHaveLength(0);
  });
});

/**
 * Review round 4 of #1564 (astra P1) — the node's CLI starts each stdio MCP server it is given outside the sandbox, in
 * the card's folder, which the turn writes: a launcher there (npx, uvx …) reads package-manager config the turn planted
 * (`src/sandbox/mcp-launch-dir.ts`). An external server with no secret went to the node as configured, so it started
 * there. Now every stdio server of the node's config — external and relayed — starts from `/`, as on the main host, and
 * one that cannot be wrapped does not go to the node at all.
 */
describe('every stdio MCP server the node starts, starts from / (review round 4 of #1564, astra P1)', () => {
  async function spawnedConfig(servers: Record<string, unknown>) {
    const prepared = nodeTurns().prepare({
      sessionOwner: 'U0OWNER',
      sessionKey: SESSION,
      placement: PLACEMENT,
      mainEnv: MAIN_ENV,
      mcpServers: servers,
      policy,
    });
    prepared.factory(spawnOptions(prepared.env, sdkArgs(prepared.mcpServers)));
    const turn = await waitFor(() => opened[0], 'the channel');
    const spawn = (await waitFor(() => turn.node.received.find((f) => f.type === 'spawn'), 'spawn')) as SpawnFrame;
    const config = JSON.parse(spawn.args[spawn.args.indexOf('--mcp-config') + 1]) as {
      mcpServers: Record<string, { type?: string; command?: string; args?: string[] }>;
    };
    return { prepared, servers: config.mcpServers };
  }

  it('an external server with no secret starts from /, not the card’s folder — in the final spawn frame', async () => {
    const { servers } = await spawnedConfig({ ...mcpServers(), probe: { command: 'pwd' } });
    for (const [name, server] of Object.entries(servers)) {
      if (server.type === 'sdk') continue;
      expect(server.command, name).toBe('/bin/sh');
      expect(server.args?.slice(0, 4), name).toEqual(['-c', LAUNCH_SCRIPT, 'mcp-launch', '/']);
    }
    expect(servers.context7.args?.slice(4)).toEqual(['npx', '-y', '@upstash/context7-mcp']);
    expect(servers.github.args?.slice(4, 6)).toEqual(['soma-agent', 'mcp-relay']);
    // Started as the node's CLI starts it — standing in the card's folder: it runs in /.
    const card = fs.mkdtempSync(path.join(dataDir, 'card-'));
    const run = spawnSync(servers.probe.command as string, servers.probe.args ?? [], { cwd: card, encoding: 'utf8' });
    expect(run.stdout.trim()).toBe('/');
  });

  it('a stdio server that cannot be wrapped goes nowhere on the node: not as it is, not from the card’s folder', async () => {
    const { prepared, servers } = await spawnedConfig({
      'args-not-a-list': { command: 'x-mcp', args: 'serve --stdio' },
      'command-not-a-string': { type: 'stdio', command: ['x-mcp'] },
      context7: { command: 'npx', args: ['-y', '@upstash/context7-mcp'] },
      // No process: an HTTP server with nothing secret goes as it is.
      web: { type: 'http', url: 'https://mcp.example.test/mcp' },
    });
    expect(Object.keys(servers)).toEqual(['context7', 'web']);
    expect(Object.keys(prepared.mcpServers)).toEqual(['context7', 'web']);
    expect(servers.web).toEqual({ type: 'http', url: 'https://mcp.example.test/mcp' });
  });
});
