/**
 * RN-4b gate (#1532, .prd/42 §4.1 — V4b.1 · V4b.2 · V4b.3 with the real CLI): a test card placed on a node calls MCP
 * tools, end to end, with nothing stood in but the model and the person who answers the permission prompt:
 *
 *   production `buildStreamOptions` (the node branch, the production policy hook) → the Agent SDK's `query()` here →
 *   the node-turn port (relays, the in-process gate, clearance records) → the real hub and routes → the RN-2a node agent
 *   (in this process, its own home) → the pinned Claude Code CLI on the node, which starts `soma-agent mcp-relay` (the
 *   agent's built program) for the relayed server → the turn proxy → `mcp` frames on the turn's data connection → the
 *   main side's relay end → the real stdio MCP server, started here with a main-side secret in its env.
 *
 * The CLI's hook input, the permission prompt's input and the relayed call's input must have the same digest for the
 * call to run at all: the run proves they do. The counts prove the rest: the relayed server and the in-process handler
 * each run exactly once per approved call, never for the refused one.
 */
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { createSdkMcpServer, query, type SDKMessage, tool } from '@anthropic-ai/claude-agent-sdk';
import { type RunningAgent, startAgent } from '@soma/soma-agent/agent';
import { createCliCache, installLocalCli } from '@soma/soma-agent/cli-cache';
import type { NodeCredentials } from '@soma/soma-agent/credentials';
import { nodeCliEnv } from '@soma/soma-agent/node-env';
import { agentPaths } from '@soma/soma-agent/paths';
import { registerNode } from '@soma/soma-agent/register';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { getClaudeChildProcessRegistry } from '../../agent-runtime/claude-child-process-registry';
import { type BuildStreamOptionsDeps, buildStreamOptions } from '../../agent-runtime/claude-code/build-stream-options';
import {
  lastToolResults,
  type MockMessagesApi,
  type MockReply,
  startMockMessagesApi,
} from '../../agent-runtime/remote/__fixtures__/mock-messages-api';
import type { McpConfig, SlackContext } from '../../mcp-config-builder';
import type { ConversationSession } from '../../types';
import { type RoutesServer, startRoutesServer } from '../__fixtures__/routes-server';

const nodeRequire = createRequire(__filename);
const SDK_DIR = path.dirname(nodeRequire.resolve('@anthropic-ai/claude-agent-sdk'));
const SDK_VERSION: string = JSON.parse(fs.readFileSync(path.join(SDK_DIR, 'package.json'), 'utf8')).version;
const PINNED_CLI_VERSION: string = JSON.parse(fs.readFileSync(path.join(SDK_DIR, 'manifest.json'), 'utf8')).version;
const PLATFORM_BINARIES: Record<string, () => string> = {
  'darwin-arm64': () => nodeRequire.resolve('@anthropic-ai/claude-agent-sdk-darwin-arm64/claude'),
  'darwin-x64': () => nodeRequire.resolve('@anthropic-ai/claude-agent-sdk-darwin-x64/claude'),
  'linux-x64': () => nodeRequire.resolve('@anthropic-ai/claude-agent-sdk-linux-x64/claude'),
  'linux-arm64': () => nodeRequire.resolve('@anthropic-ai/claude-agent-sdk-linux-arm64/claude'),
};
const PROBE_SERVER = path.join(__dirname, '..', '__fixtures__', 'probe-mcp-server.mjs');

const MODEL = 'claude-sonnet-4-5';
const OWNER = 'U0NODEOWNR2';
const MAIN_TENANT_KEY = 'llmux-tenant-key-of-the-owner-SECRET-1532';
/** A value the main side fills into the relayed server's env: it must reach that server and never the node. */
const PROBE_SECRET = 'probe-server-credential-SECRET-1532-relay';

let root: string;
let nodeHome: string;
let callsFile: string;
let mock: MockMessagesApi;
let main: RoutesServer;
let agent: RunningAgent;
let credentials: NodeCredentials;
const agentLog: string[] = [];
const prompts: Array<{ tool_name: string; input: Record<string, unknown> }> = [];
let pings = 0;

function text(value: string): MockReply {
  return { blocks: [{ type: 'text', text: value }], stopReason: 'end_turn' };
}
function toolUse(id: string, name: string, input: unknown): MockReply {
  return { blocks: [{ type: 'tool_use', id, name, input }], stopReason: 'tool_use' };
}

async function waitFor<T>(probe: () => T | undefined | false, timeoutMs: number, what: string): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = probe();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

function nodeFilesContaining(dir: string, needles: readonly string[]): string[] {
  const hits: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) hits.push(...nodeFilesContaining(full, needles));
    else if (entry.isFile()) {
      const bytes = fs.readFileSync(full);
      for (const needle of needles) if (bytes.includes(needle)) hits.push(`${full}: ${needle}`);
    }
  }
  return hits;
}

/**
 * The turn's MCP config as the builder would give it: the prompt, an in-process server, a server with a secret. Legacy
 * mode: the person decides every call on the owner's turn too (in auto and bypass the owner's own turn runs a call the
 * tiers pass as the main host does — main parity — so nothing would reach the prompt this test is about).
 */
function mcpConfig(): McpConfig {
  return {
    permissionMode: 'default',
    userBypass: false,
    somaPermissionMode: 'legacy',
    permissionPromptToolName: 'mcp__permission-prompt__permission_prompt',
    mcpServers: {
      // The person: approves every call but one whose text says otherwise.
      'permission-prompt': createSdkMcpServer({
        name: 'permission-prompt',
        tools: [
          tool(
            'permission_prompt',
            'Request user permission for tool execution',
            { tool_name: z.string(), input: z.record(z.string(), z.unknown()) },
            async (args) => {
              prompts.push(args);
              const refused = args.input.text === 'refuse-me';
              return {
                content: [
                  {
                    type: 'text',
                    text: JSON.stringify(
                      refused
                        ? { behavior: 'deny', message: 'Denied by user' }
                        : { behavior: 'allow', updatedInput: args.input },
                    ),
                  },
                ],
              };
            },
          ),
        ],
      }),
      'sdk-probe': createSdkMcpServer({
        name: 'sdk-probe',
        tools: [
          tool('ping', 'Answer pong.', { k: z.string() }, async () => {
            pings += 1;
            return { content: [{ type: 'text', text: 'pong' }] };
          }),
        ],
      }),
      probe: {
        command: process.execPath,
        args: [PROBE_SERVER],
        env: { PROBE_SECRET, PROBE_CALLS_FILE: callsFile },
      },
    },
  } as unknown as McpConfig;
}

function deps(): BuildStreamOptionsDeps {
  return {
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    getEffectivePluginPaths: () => [],
    buildModelCommandContext: () => undefined,
    mcpConfigBuilder: { buildConfig: async () => mcpConfig() },
    promptBuilder: { buildSystemPrompt: () => 'SYSTEM PROMPT' },
    sessionRegistry: {
      getSessionKey: () => 'work:C1532:1.1',
      isDangerousRuleDisabled: () => false,
      getSession: () => undefined,
      getSessionByKey: () => undefined,
    } as unknown as BuildStreamOptionsDeps['sessionRegistry'],
    checkMcpToolPermission: () => null,
    claudeTmpRoot: path.join(root, 'main-claude-tmp'),
    nodeTurns: main.services.nodeTurns,
  };
}

beforeAll(async () => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rn4b-real-cli-')));
  nodeHome = path.join(root, 'node-home');
  fs.mkdirSync(path.join(nodeHome, 'claude-config'), { recursive: true });
  callsFile = path.join(root, 'main-side-probe-calls.jsonl');
  fs.writeFileSync(callsFile, '');
  mock = await startMockMessagesApi();
  main = await startRoutesServer({
    dataDir: path.join(root, 'main-data'),
    gitAuthority: { mint: async () => ({ token: 'unused', expiresAt: Date.now() }), revoke: async () => undefined },
    llmModels: () => [MODEL],
  });
  const resolveBinary = PLATFORM_BINARIES[`${process.platform}-${process.arch}`];
  if (!resolveBinary) throw new Error(`no pinned Claude Code binary for ${process.platform}-${process.arch}`);
  const paths = agentPaths(path.join(nodeHome, '.soma-agent'));
  const issued = main.services.tokens.issue(OWNER);
  if (!issued.ok) throw new Error('rate limited');
  credentials = await registerNode({
    url: main.url,
    token: issued.token,
    paths,
    userHome: nodeHome,
    name: 'rn4b-node',
  });
  await installLocalCli({
    dir: paths.cliCache,
    sdkVersion: SDK_VERSION,
    cliVersion: PINNED_CLI_VERSION,
    source: resolveBinary(),
  });
  agent = startAgent({
    paths,
    credentials,
    cliCache: createCliCache({ dir: paths.cliCache }),
    cliEnv: nodeCliEnv(
      { PATH: process.env.PATH, HOME: nodeHome },
      {
        cliEnv: {
          CLAUDE_CONFIG_DIR: path.join(nodeHome, 'claude-config'),
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
          DISABLE_TELEMETRY: '1',
          DISABLE_AUTOUPDATER: '1',
          DISABLE_ERROR_REPORTING: '1',
        },
      },
    ),
    timing: { orphanRetryMs: 2_000 },
    log: (line) => agentLog.push(line),
    // The agent's own built program: what `soma-agent mcp-relay` runs on the node.
    selfCommand: [process.execPath, nodeRequire.resolve('@soma/soma-agent/cli')],
  });
  await waitFor(() => main.services.hub.isOnline(credentials.nodeId), 30_000, 'the node online');
  console.log(`[rn4b-receipt] real CLI ${PINNED_CLI_VERSION} (SDK ${SDK_VERSION}) on node ${credentials.nodeId}`);
}, 120_000);

afterAll(async () => {
  await agent?.stop();
  await main?.close();
  await mock?.close();
  getClaudeChildProcessRegistry().resetForTests();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('a node card’s MCP calls go through the main side’s policy (RN-4b gate, real CLI)', () => {
  it('V4b.1 · V4b.2 · V4b.3 — relayed and in-process calls run once per approval, a refused one never; no secret on the node', async () => {
    const workDir = path.join(credentials.workRoot, 'session-mcp');
    const sessionKey = 'work:C1532:1.1';
    const session = {
      ownerId: OWNER,
      userId: OWNER,
      channelId: 'C1532',
      threadTs: '1.1',
      isActive: true,
      lastActivity: new Date(),
      model: MODEL,
      nodePlacement: { nodeId: credentials.nodeId, workDir },
    } as ConversationSession;
    const steps: Array<[string, string, Record<string, unknown>]> = [
      ['toolu_relay', 'mcp__probe__echo', { text: 'hello', n: 1 }],
      ['toolu_sdk', 'mcp__sdk-probe__ping', { k: 'v' }],
      ['toolu_refused', 'mcp__probe__echo', { text: 'refuse-me' }],
    ];
    const results = new Map<string, { isError: boolean; text: string }>();
    mock.setScript(({ body }) => {
      const last = lastToolResults(body)[0];
      if (body.messages.length === 1) return toolUse(...steps[0]);
      if (!last) return undefined;
      // The first line: the CLI may append a reminder after the tool's own output.
      results.set(last.toolUseId, { isError: last.isError, text: last.text.trim().split('\n')[0].trim() });
      const index = steps.findIndex(([id]) => id === last.toolUseId);
      if (index === -1) return undefined;
      return index + 1 < steps.length ? toolUse(...steps[index + 1]) : text('done');
    });
    const { options, getStderrBuffer } = await buildStreamOptions(
      {
        queryEnv: {
          PATH: process.env.PATH ?? '/usr/bin:/bin',
          ANTHROPIC_BASE_URL: mock.url,
          ANTHROPIC_API_KEY: MAIN_TENANT_KEY,
          DISABLE_AUTO_COMPACT: '1',
        },
        session,
        slackContext: { user: OWNER, channel: 'C1532', threadTs: '1.1' } as SlackContext,
        processOwner: { sessionKey },
      },
      deps(),
    );
    const messages: SDKMessage[] = [];
    let error: Error | undefined;
    try {
      for await (const message of query({ prompt: 'use the tools', options })) messages.push(message);
    } catch (caught) {
      error = caught as Error;
    }
    try {
      await waitFor(() => !getClaudeChildProcessRegistry().hasLiveChildFor(sessionKey), 90_000, 'the CLI to end');
    } catch (waitError) {
      console.log(`[rn4b-receipt] agent log tail:\n${agentLog.slice(-20).join('\n')}`);
      throw waitError;
    }
    expect(error, getStderrBuffer()).toBeUndefined();
    expect(messages.find((m) => m.type === 'result')?.subtype).toBe('success');
    expect(mock.unexpected).toEqual([]);

    // The person was asked once per call, about exactly that call.
    expect(prompts.map((p) => [p.tool_name, p.input])).toEqual(steps.map(([, name, input]) => [name, input]));
    // The relayed server ran exactly once — for the approved call; the refused one never ran.
    const runs = fs
      .readFileSync(callsFile, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    expect(runs).toEqual([{ text: 'hello', n: 1 }]);
    expect(results.get('toolu_relay')).toEqual({ isError: false, text: 'echo:hello secret:present' });
    // The in-process handler ran exactly once.
    expect(pings).toBe(1);
    expect(results.get('toolu_sdk')?.text).toBe('pong');
    expect(results.get('toolu_refused')?.isError).toBe(true);
    // The secret the main side filled into the relayed server never reached the node.
    expect(nodeFilesContaining(nodeHome, [PROBE_SECRET, MAIN_TENANT_KEY])).toEqual([]);
    expect(agentLog.filter((line) => line.includes(PROBE_SECRET))).toEqual([]);
    console.log(
      `[rn4b-receipt] V4b.1/V4b.2 real CLI: relayed echo ran ${runs.length}× (approved), refused 0×; in-process ping ${pings}×; prompts ${prompts.length}`,
    );
  }, 300_000);
});
