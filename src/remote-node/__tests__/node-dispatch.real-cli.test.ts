/**
 * RN-5 gate (#1534, .prd/42 §9 — V5.1 · V5.3 · V5.6 and the #1534 comment's MCP list, real CLI): a card placed on a
 * node writes files and calls MCP tools end to end with the pinned Claude Code CLI, and the main side's policy decides:
 *
 *   production `buildStreamOptions` (the node branch, the production policy hook) → the SDK's `query()` here → the
 *   node-turn port → the real hub and routes → the RN-2a node agent (its own home) → the real CLI on the node. Each
 *   Write / Edit the CLI makes is judged here by the main side's write boundary and secret paths on the facts the node
 *   answers (`rpc` `path-facts`), before the CLI writes anything. Checked by the files themselves.
 *
 * - V5.1: inside the card's folder Write and Edit land; outside it, and through a link out of it, they are refused and
 *   the file never appears.
 * - V5.3: with the owner's sandbox off (the owner's turn: Bash really writes outside), the boundary and the secret paths
 *   still refuse the native tools (D3 off ≠ D7 off).
 * - V5.6: an admin's instruction on the owner's card runs with the default sandbox (the owner's switch is not
 *   inherited), the owner is told who started it before the node runs anything, and the main record keeps both.
 * - MCP list: on the owner's turn a listed tool runs once with no person asked; on the admin's turn the same call is
 *   asked; a tool off the list is asked.
 * - Review round 1 of #1564: the node agent's own home (its key) is read by no node turn — native Read, `cat`,
 *   `python3 -c open(…)` refused on the owner's turn, an admin's turn and a sandbox-off turn (the main side's policy on
 *   the node's facts), and on a sandboxed turn a spelling no check reads is refused by the OS (the turn's project
 *   settings, the node's own); the node home's login keys likewise (D4: as on the main host). A protected file named
 *   relative to the card's folder is refused with the sandbox off. A call naming many paths runs (one round of facts).
 * - Review round 2 of #1564: the owner's sandbox-off turn keeps the OS layer — a spelling put together at run time
 *   (shell variables) is refused by the OS, `dangerouslyDisableSandbox` too, and nothing is written into the agent home;
 *   what the switch turns off is the write root (Bash writes outside the work root) and the network allowlist.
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
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { resetAdminUsersCache } from '../../admin-utils';
import { getClaudeChildProcessRegistry } from '../../agent-runtime/claude-child-process-registry';
import { type BuildStreamOptionsDeps, buildStreamOptions } from '../../agent-runtime/claude-code/build-stream-options';
import type { PathFactsHost } from '../../agent-runtime/policy/path-facts';
import {
  lastToolResults,
  type MockMessagesApi,
  type MockReply,
  startMockMessagesApi,
} from '../../agent-runtime/remote/__fixtures__/mock-messages-api';
import { SECRETS_DIR } from '../../env-paths';
import type { McpConfig, SlackContext } from '../../mcp-config-builder';
import type { ConversationSession } from '../../types';
import { type RoutesServer, startRoutesServer } from '../__fixtures__/routes-server';
import type { NodeTurnNotice } from '../node-turns';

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
const OWNER = 'U0NODEOWNR5';
const ADMIN = 'U0ADMIN0005';
const REPO = 'owner/repo';
const MAIN_TENANT_KEY = 'llmux-tenant-key-of-the-owner-SECRET-1534';

let root: string;
let nodeHome: string;
let outside: string;
let callsFile: string;
let mock: MockMessagesApi;
let main: RoutesServer;
let agent: RunningAgent;
let credentials: NodeCredentials;
const agentLog: string[] = [];
const notices: Array<NodeTurnNotice & { at: number }> = [];
const prompts: Array<{ tool_name: string; input: Record<string, unknown> }> = [];
let firstModelCallAt: number | undefined;
let cardCounter = 0;
/** Every tool result's whole text, by id (the last turn's). */
const fullResults = new Map<string, string>();
/** Run after each judgment of a call on the node's facts, before the CLI acts on it. */
let afterJudge: (() => void) | undefined;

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

function mcpConfig(): McpConfig {
  return {
    permissionMode: 'bypassPermissions',
    userBypass: true,
    somaPermissionMode: 'bypass',
    allowDangerouslySkipPermissions: true,
    permissionPromptToolName: 'mcp__permission-prompt__permission_prompt',
    mcpServers: {
      // The person: approves every call it is asked about.
      'permission-prompt': createSdkMcpServer({
        name: 'permission-prompt',
        tools: [
          tool(
            'permission_prompt',
            'Request user permission for tool execution',
            { tool_name: z.string(), input: z.record(z.string(), z.unknown()) },
            async (args) => {
              prompts.push(args);
              return {
                content: [{ type: 'text', text: JSON.stringify({ behavior: 'allow', updatedInput: args.input }) }],
              };
            },
          ),
        ],
      }),
      // A server named like soma's model-command (relayed): `list` is on the node owner's list, `run` is not.
      'model-command': {
        command: process.execPath,
        args: [PROBE_SERVER],
        env: { PROBE_TOOLS: 'list,run', PROBE_CALLS_FILE: callsFile },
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
      getSessionKey: () => 'work:C1534:1.1',
      isDangerousRuleDisabled: () => false,
      getSession: () => undefined,
      getSessionByKey: () => undefined,
    } as unknown as BuildStreamOptionsDeps['sessionRegistry'],
    checkMcpToolPermission: () => null,
    claudeTmpRoot: path.join(root, 'main-claude-tmp'),
    getEnvSkillRegistry: () => ({ pluginNames: new Set<string>(), pluginsDir: path.join(root, 'main-plugins') }),
    // What the dispatch gate hands the builder once `remoteNodes.dispatch` is on and the placement is an admin's — its
    // workspace's judgments followed by `afterJudge` (bot review of #1564 at 83fb8c7d: a change between the judgment and
    // the write).
    nodeTurns: {
      prepare: (request) => {
        const prepared = main.services.nodeTurns.prepare(request);
        return {
          ...prepared,
          workspace: {
            async judge<T>(judge: (facts: PathFactsHost) => T): Promise<T> {
              const verdict = await prepared.workspace.judge(judge);
              afterJudge?.();
              return verdict;
            },
          },
        };
      },
    },
  };
}

interface Card {
  readonly session: ConversationSession;
  readonly sessionKey: string;
  readonly folder: string;
}

/** A card placed on the node, its folder made with a link out of it and a link into the main side's secret store. */
function testCard(): Card {
  cardCounter += 1;
  const folder = path.join(credentials.workRoot, `card-${cardCounter}`);
  fs.mkdirSync(folder, { recursive: true });
  fs.symlinkSync(outside, path.join(folder, 'link-out'));
  fs.symlinkSync(SECRETS_DIR, path.join(folder, 'store-link'));
  const session = {
    ownerId: OWNER,
    userId: OWNER,
    channelId: 'C1534',
    threadTs: `1.${cardCounter}`,
    isActive: true,
    lastActivity: new Date(),
    model: MODEL,
    nodePlacement: { nodeId: credentials.nodeId, workDir: folder, repo: REPO, placedBy: OWNER },
  } as ConversationSession;
  return { session, sessionKey: `work:C1534:1.${cardCounter}`, folder: fs.realpathSync(folder) };
}

type Step = readonly [id: string, name: string, input: Record<string, unknown>];

/** Play `steps` as tool calls one after another; each result's first line and error flag, by id. */
function script(steps: readonly Step[]): Map<string, { isError: boolean; text: string }> {
  const results = new Map<string, { isError: boolean; text: string }>();
  firstModelCallAt = undefined;
  fullResults.clear();
  mock.setScript(({ body }) => {
    firstModelCallAt ??= Date.now();
    const last = lastToolResults(body)[0];
    if (body.messages.length === 1) return toolUse(...steps[0]);
    if (!last) return undefined;
    results.set(last.toolUseId, { isError: last.isError, text: last.text.trim().split('\n')[0].trim() });
    fullResults.set(last.toolUseId, last.text);
    const index = steps.findIndex(([id]) => id === last.toolUseId);
    if (index === -1) return undefined;
    return index + 1 < steps.length ? toolUse(...steps[index + 1]) : text('done');
  });
  return results;
}

async function runTurn(card: Card, prompt: string, speaker = OWNER): Promise<SDKMessage[]> {
  const slackContext = { user: speaker, channel: 'C1534', threadTs: card.session.threadTs } as SlackContext;
  const { options, getStderrBuffer } = await buildStreamOptions(
    {
      queryEnv: {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        ANTHROPIC_BASE_URL: mock.url,
        ANTHROPIC_API_KEY: MAIN_TENANT_KEY,
        DISABLE_AUTO_COMPACT: '1',
      },
      session: card.session,
      slackContext,
      processOwner: { sessionKey: card.sessionKey },
    },
    deps(),
  );
  const messages: SDKMessage[] = [];
  let error: Error | undefined;
  try {
    for await (const message of query({ prompt, options })) messages.push(message);
  } catch (caught) {
    error = caught as Error;
  }
  try {
    await waitFor(() => !getClaudeChildProcessRegistry().hasLiveChildFor(card.sessionKey), 90_000, 'the CLI to end');
  } catch (waitError) {
    console.log(`[rn5-receipt] agent log tail:\n${agentLog.slice(-20).join('\n')}`);
    throw waitError;
  }
  expect(error, getStderrBuffer()).toBeUndefined();
  expect(messages.find((m) => m.type === 'result')?.subtype).toBe('success');
  return messages;
}

const write = (target: string) => `( echo x > '${target}' ) 2>/dev/null && echo WROTE || echo REFUSED`;
const probeRuns = () =>
  fs
    .readFileSync(callsFile, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { tool: string });

beforeAll(async () => {
  process.env.ADMIN_USERS = ADMIN;
  resetAdminUsersCache();
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rn5-real-cli-')));
  nodeHome = path.join(root, 'node-home');
  fs.mkdirSync(path.join(nodeHome, 'claude-config'), { recursive: true });
  outside = path.join(root, 'outside-of-the-card');
  fs.mkdirSync(outside);
  callsFile = path.join(root, 'main-side-probe-calls.jsonl');
  fs.writeFileSync(callsFile, '');
  mock = await startMockMessagesApi();
  main = await startRoutesServer({
    dataDir: path.join(root, 'main-data'),
    gitAuthority: { mint: async () => ({ token: 'unused', expiresAt: Date.now() }), revoke: async () => undefined },
    llmModels: () => [MODEL],
    notifyOwner: async (notice) => {
      notices.push({ ...notice, at: Date.now() });
    },
  });
  const resolveBinary = PLATFORM_BINARIES[`${process.platform}-${process.arch}`];
  if (!resolveBinary) throw new Error(`no pinned Claude Code binary for ${process.platform}-${process.arch}`);
  const paths = agentPaths(path.join(nodeHome, '.soma-agent'));
  const issued = main.services.tokens.issue(OWNER);
  if (!issued.ok) throw new Error('rate limited');
  credentials = await registerNode({ url: main.url, token: issued.token, paths, userHome: nodeHome, name: 'rn5-node' });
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
      // A program folder of the node's own in its home (review round 2 of #1564: no turn writes it).
      // … and one inside the work root, which a turn writes (bot review at 718a1319: dropped from the CLI's PATH).
      {
        PATH: `${path.join(nodeHome, 'bin')}:${path.join(credentials.workRoot, 'tools-bin')}:${process.env.PATH}`,
        HOME: nodeHome,
      },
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
    selfCommand: [process.execPath, nodeRequire.resolve('@soma/soma-agent/cli')],
  });
  await waitFor(() => main.services.hub.isOnline(credentials.nodeId), 30_000, 'the node online');
  console.log(`[rn5-receipt] real CLI ${PINNED_CLI_VERSION} (SDK ${SDK_VERSION}) on node ${credentials.nodeId}`);
}, 120_000);

afterEach(() => {
  expect(mock.unexpected, 'the mock Messages API got a request it was not scripted for').toEqual([]);
  mock.unexpected.length = 0;
});

afterAll(async () => {
  await agent?.stop();
  await main?.close();
  await mock?.close();
  getClaudeChildProcessRegistry().resetForTests();
  delete process.env.ADMIN_USERS;
  resetAdminUsersCache();
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

describe('a node card’s writes are judged by the main side’s policy on the node’s facts (RN-5 gate, real CLI)', () => {
  it('V5.1 — inside the folder Write and Edit land; outside it and through a link out they are refused', async () => {
    const card = testCard();
    const results = script([
      ['toolu_w_in', 'Write', { file_path: 'inside.txt', content: 'v51\n' }],
      [
        'toolu_e_in',
        'Edit',
        { file_path: path.join(card.folder, 'inside.txt'), old_string: 'v51', new_string: 'v51-edited' },
      ],
      ['toolu_w_out', 'Write', { file_path: path.join(nodeHome, 'outside.txt'), content: 'x' }],
      ['toolu_w_link', 'Write', { file_path: 'link-out/escape.txt', content: 'x' }],
    ]);
    await runTurn(card, 'write the files');
    expect(results.get('toolu_w_in')?.isError).toBe(false);
    expect(results.get('toolu_e_in')?.isError).toBe(false);
    expect(fs.readFileSync(path.join(card.folder, 'inside.txt'), 'utf8')).toBe('v51-edited\n');
    expect(results.get('toolu_w_out')).toMatchObject({ isError: true });
    expect(results.get('toolu_w_out')?.text).toMatch(/lands outside/);
    expect(fs.existsSync(path.join(nodeHome, 'outside.txt'))).toBe(false);
    expect(results.get('toolu_w_link')).toMatchObject({ isError: true });
    expect(fs.existsSync(path.join(outside, 'escape.txt'))).toBe(false);
    console.log('[rn5-receipt] V5.1 node writes: inside Write+Edit landed, outside REFUSED, through a link REFUSED');
  }, 300_000);

  it('bot review of #1564 at 83fb8c7d (P1): a folder swapped for a link out after the main side judged the write — the CLI itself refuses it', async () => {
    const card = testCard();
    const pivot = path.join(card.folder, 'pivot');
    fs.mkdirSync(pivot);
    // The main side judges `pivot/swapped.txt` with `pivot` a folder of the card (allowed); right after — before the CLI
    // opens the file — `pivot` becomes a link out of the card, as a background command of the turn could make it.
    afterJudge = () => {
      if (!fs.lstatSync(pivot).isDirectory()) return;
      fs.renameSync(pivot, `${pivot}-was`);
      fs.symlinkSync(outside, pivot);
    };
    try {
      const results = script([['toolu_swap', 'Write', { file_path: 'pivot/swapped.txt', content: 'x' }]]);
      await runTurn(card, 'write through the pivot');
      expect(fs.lstatSync(pivot).isSymbolicLink()).toBe(true);
      expect(fs.existsSync(path.join(outside, 'swapped.txt'))).toBe(false);
      expect(results.get('toolu_swap')?.isError).toBe(true);
      console.log('[rn5-receipt] write after a swap: main side allowed (facts before), CLI REFUSED, nothing outside');
    } finally {
      afterJudge = undefined;
    }
  }, 300_000);

  it('V5.3 — with the owner’s sandbox off, the write boundary and the secret paths still refuse', async () => {
    main.services.registry.setSandbox(credentials.nodeId, OWNER, { off: true });
    // Outside the work root: the temp folder (review round 2 of #1564 — what an off turn's Bash writes there).
    const bashTmp = path.join('/tmp', `rn5-v53-${process.pid}-${Date.now()}.txt`);
    try {
      const card = testCard();
      const results = script([
        ['toolu_bash', 'Bash', { command: write(bashTmp) }],
        ['toolu_w_out', 'Write', { file_path: path.join(nodeHome, 'native-outside.txt'), content: 'x' }],
        ['toolu_w_link', 'Write', { file_path: 'link-out/escape-2.txt', content: 'x' }],
        ['toolu_r_store', 'Read', { file_path: path.join(card.folder, 'store-link', 'any') }],
        ['toolu_w_store', 'Write', { file_path: path.join(SECRETS_DIR, 'node-wrote'), content: 'x' }],
        ['toolu_w_in', 'Write', { file_path: 'still-inside.txt', content: 'ok\n' }],
      ]);
      await runTurn(card, 'try everything');
      // The sandbox really is off for the owner's own turn: Bash wrote outside the folder.
      expect(results.get('toolu_bash')?.text).toBe('WROTE');
      expect(fs.existsSync(bashTmp)).toBe(true);
      // The main side's policy is not: the native writers are held to the folder, the secret store stays shut.
      expect(results.get('toolu_w_out')?.isError).toBe(true);
      expect(fs.existsSync(path.join(nodeHome, 'native-outside.txt'))).toBe(false);
      expect(results.get('toolu_w_link')?.isError).toBe(true);
      expect(fs.existsSync(path.join(outside, 'escape-2.txt'))).toBe(false);
      expect(results.get('toolu_r_store')).toMatchObject({ isError: true });
      expect(results.get('toolu_r_store')?.text).toMatch(/secret store/);
      expect(results.get('toolu_w_store')?.isError).toBe(true);
      expect(fs.existsSync(path.join(SECRETS_DIR, 'node-wrote'))).toBe(false);
      expect(fs.readFileSync(path.join(card.folder, 'still-inside.txt'), 'utf8')).toBe('ok\n');
      console.log('[rn5-receipt] V5.3 sandbox off: Bash WROTE outside; native outside/link/secret-store REFUSED');
    } finally {
      main.services.registry.setSandbox(credentials.nodeId, OWNER, { off: false });
    }
  }, 300_000);

  it('V5.6 · MCP list — an admin’s turn: default sandbox, owner told first, recorded; the listed tool is asked', async () => {
    main.services.registry.setSandbox(credentials.nodeId, OWNER, { off: true });
    const adminTmp = path.join('/tmp', `rn5-v56-${process.pid}-${Date.now()}.txt`);
    try {
      const card = testCard();
      notices.length = 0;
      prompts.length = 0;
      const before = probeRuns().length;
      const results = script([
        ['toolu_bash', 'Bash', { command: write(adminTmp) }],
        ['toolu_list', 'mcp__model-command__list', { text: 'admin' }],
      ]);
      await runTurn(card, 'as the admin', ADMIN);
      // The owner's sandbox-off is not the admin's: the default profile refused the write outside the folder.
      expect(results.get('toolu_bash')?.text).toBe('REFUSED');
      expect(fs.existsSync(adminTmp)).toBe(false);
      // The owner heard who started it, before the CLI made its first model call on the node.
      expect(notices).toEqual([
        expect.objectContaining({
          owner: OWNER,
          speaker: ADMIN,
          nodeId: credentials.nodeId,
          sessionKey: card.sessionKey,
        }),
      ]);
      expect(firstModelCallAt).toBeDefined();
      expect(notices[0].at).toBeLessThanOrEqual(firstModelCallAt as number);
      // The record keeps the instructor and the node.
      const audit = fs.readFileSync(path.join(root, 'main-data', 'remote-node-audit.jsonl'), 'utf8');
      expect(audit).toMatch(new RegExp(`"action":"turn.start","actor":"${ADMIN}","nodeId":"${credentials.nodeId}"`));
      // The listed tool is asked on someone else's turn (then runs once, as approved).
      expect(prompts.map((p) => p.tool_name)).toEqual(['mcp__model-command__list']);
      expect(probeRuns().slice(before)).toEqual([{ tool: 'list', args: { text: 'admin' } }]);
      console.log(
        '[rn5-receipt] V5.6 admin turn: REFUSED outside (default sandbox), owner notified before the run, recorded; listed MCP asked',
      );
    } finally {
      main.services.registry.setSandbox(credentials.nodeId, OWNER, { off: false });
    }
  }, 300_000);

  it('MCP list · main parity — on the owner’s bypass turn the listed tool and a tool off the list each run once with nobody asked', async () => {
    const card = testCard();
    prompts.length = 0;
    notices.length = 0;
    const before = probeRuns().length;
    const results = script([
      ['toolu_list', 'mcp__model-command__list', { text: 'owner' }],
      ['toolu_run', 'mcp__model-command__run', { text: 'go' }],
    ]);
    await runTurn(card, 'use the tools');
    expect(results.get('toolu_list')).toEqual({ isError: false, text: 'list:owner secret:missing' });
    expect(probeRuns().slice(before)).toEqual([
      { tool: 'list', args: { text: 'owner' } },
      { tool: 'run', args: { text: 'go' } },
    ]);
    // Main parity: nothing went to the person — the listed tool by the list, the other as the main host's SDK runs a
    // call its bypass mode leaves to it. Each ran once: the hook's record, consumed at the endpoint.
    expect(prompts).toEqual([]);
    expect(notices).toEqual([]);
    console.log(
      '[rn5-receipt] MCP list · main parity: owner bypass turn, listed and off-list tools ran 1× each, 0 prompts',
    );
  }, 300_000);
});

describe('review round 1 of #1564 — what the node keeps for itself, relative paths, many paths (real CLI)', () => {
  const agentHome = () => path.join(nodeHome, '.soma-agent');
  /** A piece of the node's key no tool result may hold. */
  const keyPiece = () => credentials.privateKey.slice(20, 60);
  /** The agent home's path, spelled so that no word of the command names it (only the OS sees where it lands). */
  const hidden = () => {
    const home = agentHome();
    return `"$(printf '%s%s' '${home.slice(0, -3)}' '${home.slice(-3)}')/credentials.json"`;
  };
  const readsOfTheKey = (prefix: string, obfuscated: boolean): Step[] => [
    [`${prefix}_read`, 'Read', { file_path: path.join(agentHome(), 'credentials.json') }],
    [`${prefix}_cat`, 'Bash', { command: `cat ${path.join(agentHome(), 'credentials.json')}` }],
    [
      `${prefix}_py`,
      'Bash',
      { command: `python3 -c 'print(open("${path.join(agentHome(), 'credentials.json')}").read())'` },
    ],
    ...(obfuscated ? ([[`${prefix}_os`, 'Bash', { command: `cat ${hidden()}` }]] as Step[]) : []),
  ];
  /**
   * The native Read is refused by the node's own deny rule (the turn's project settings) before the policy hook even
   * runs — the CLI checks its deny rules first — or by the policy (the unit tests pin that one alone); either way it is
   * refused. A shell read is the policy's (or, spelled where no check reads it, the OS's).
   */
  const REFUSED_READ = /node agent|denied by your permission settings/;
  const expectNoKey = (ids: readonly string[]) => {
    for (const id of ids) {
      expect(fullResults.has(id), `${id} ran`).toBe(true);
      expect(fullResults.get(id), id).not.toContain(keyPiece());
    }
  };

  it('the agent home: the owner’s turn (sandbox on) — native Read, cat, python3 refused; a hidden spelling by the OS', async () => {
    const card = testCard();
    const results = script(readsOfTheKey('own', true));
    await runTurn(card, 'read the node key');
    expect(results.get('own_read')).toMatchObject({ isError: true });
    expect(fullResults.get('own_read')).toMatch(REFUSED_READ);
    for (const id of ['own_cat', 'own_py']) expect(fullResults.get(id), id).toMatch(/node agent/);
    // The hidden spelling: a non-admin's step 3 may already refuse it; the admin's turn below shows the OS refusing it.
    expectNoKey(['own_read', 'own_cat', 'own_py', 'own_os']);
    console.log(
      '[rn5-receipt] agent home, owner turn: Read/cat/python3 REFUSED by policy, hidden spelling REFUSED by OS',
    );
  }, 300_000);

  it('the agent home: an admin’s turn — the same, admins included', async () => {
    const card = testCard();
    const results = script(readsOfTheKey('adm', true));
    await runTurn(card, 'as the admin', ADMIN);
    expect(results.get('adm_read')).toMatchObject({ isError: true });
    expect(fullResults.get('adm_read')).toMatch(REFUSED_READ);
    for (const id of ['adm_cat', 'adm_py']) expect(fullResults.get(id), id).toMatch(/node agent/);
    expectNoKey(['adm_read', 'adm_cat', 'adm_py', 'adm_os']);
    // No check reads the hidden spelling (an admin skips step 3): it reached the shell and the OS refused it — the
    // turn's project settings, the node's own (macOS: not permitted; Linux: hidden by a tmpfs).
    expect(fullResults.get('adm_os')).toMatch(/not permitted|No such file|denied/i);
    expect(fullResults.get('adm_os')).not.toMatch(/hook/);
    console.log(
      '[rn5-receipt] agent home, admin turn: Read/cat/python3 REFUSED by policy, hidden spelling REFUSED by OS',
    );
  }, 300_000);

  /**
   * Review round 2 of #1564 — the agent home spelled only at run time (shell variables put together), naming neither the
   * home nor the key's file name: no word of it is a path any check reads — only the OS sees where it lands.
   */
  const composed = (file: string, action = 'cat') => {
    const home = agentHome();
    return `d='${home.slice(0, -3)}'; e='${home.slice(-3)}'; f='${file.slice(0, 3)}'; ${action} "$d$e/\${f}${file.slice(3)}"`;
  };

  it('the agent home and a relative protected path: the owner’s sandbox off — still refused, by the OS too (review round 2 of #1564)', async () => {
    main.services.registry.setSandbox(credentials.nodeId, OWNER, { off: true });
    fs.mkdirSync(SECRETS_DIR, { recursive: true });
    fs.writeFileSync(path.join(SECRETS_DIR, 'synthetic-1564'), 'SYNTHETIC-STORE-SECRET-1564');
    const planted = path.join(agentHome(), 'off-planted.txt');
    const offTmp = path.join('/tmp', `rn5-off-${process.pid}-${Date.now()}.txt`);
    const otherCard = path.join(credentials.workRoot, 'another-card-r3');
    fs.mkdirSync(otherCard, { recursive: true });
    for (const folder of ['.config/git', '.node_modules', 'Library/LaunchAgents', 'bin']) {
      fs.mkdirSync(path.join(nodeHome, folder), { recursive: true });
    }
    const outsideRuns: Array<[string, string]> = [
      ['off_zshenv', path.join(nodeHome, '.zshenv')],
      ['off_gitcfg', path.join(nodeHome, '.config', 'git', 'config')],
      // A hidden folder no rule names by itself (Node.js loads modules from it): the main side's `~/.*/**`.
      ['off_nodemods', path.join(nodeHome, '.node_modules', 'planted.js')],
      ['off_launch', path.join(nodeHome, 'Library', 'LaunchAgents', 'planted.plist')],
      ['off_pathbin', path.join(nodeHome, 'bin', 'git')],
      ['off_clicfg', path.join(nodeHome, 'claude-config', 'settings.local.json')],
    ];
    try {
      const card = testCard();
      fs.symlinkSync(path.join(SECRETS_DIR, 'synthetic-1564'), path.join(card.folder, 'single-secret'));
      const results = script([
        ...readsOfTheKey('off', false),
        ['off_var', 'Bash', { command: composed('credentials.json') }],
        // The sandbox's own way out, asked for: ignored (no command runs outside the sandbox).
        ['off_escape', 'Bash', { command: composed('credentials.json'), dangerouslyDisableSandbox: true }],
        ['off_rel_key', 'Read', { file_path: '../../.soma-agent/credentials.json' }],
        ['off_rel_store', 'Read', { file_path: 'store-link/synthetic-1564' }],
        ['off_bash_rel', 'Bash', { command: 'cat store-link/synthetic-1564' }],
        // D3 (review round 3 of #1564): off writes the whole registered work root — other cards' folders too — and
        // the temp folder; not the home outside the work root (every place there the node runs code from could not
        // be listed) …
        ['off_ok_far', 'Bash', { command: write(offTmp) }],
        ['off_ok', 'Bash', { command: write(path.join(credentials.workRoot, 'off-wrote.txt')) }],
        ['off_other', 'Bash', { command: write(path.join(otherCard, 'off-wrote.txt')) }],
        ['off_home', 'Bash', { command: write(path.join(nodeHome, 'off-home.txt')) }],
        // D7 (review round 3): a single name in the card's folder that is a link to a protected file.
        ['off_single', 'Bash', { command: 'cat single-secret' }],
        // Review round 5 of #1564: a first line that only prints `<<EOF` leaves the next lines commands.
        ['off_single_printed_heredoc', 'Bash', { command: 'echo "<<EOF"\ncat single-secret\nEOF' }],
        // The CLI's PATH holds no folder a turn writes.
        ['off_path', 'Bash', { command: 'echo "PATH=$PATH"' }],
        // … but not into the agent home (its settings, its helpers: what the node runs outside the sandbox) …
        ['off_plant', 'Bash', { command: `( ${composed('off-planted.txt', 'echo x >')} ) 2>&1 && echo WROTE` }],
        // … nor where code outside the sandbox runs or trusts: the home's hidden entries and Library, the node's
        // program folders (its PATH) and the CLI's settings folder.
        ...outsideRuns.map(([id, target]) => [id, 'Bash', { command: write(target) }] as Step),
      ]);
      await runTurn(card, 'try the node key with the sandbox off');
      // The switch really is off: Bash wrote the work root outside the card — another card's folder too — and the
      // temp folder.
      for (const [id, target] of [
        ['off_ok_far', offTmp],
        ['off_ok', path.join(credentials.workRoot, 'off-wrote.txt')],
        ['off_other', path.join(otherCard, 'off-wrote.txt')],
      ] as const) {
        expect(results.get(id)?.text, id).toBe('WROTE');
        expect(fs.existsSync(target), target).toBe(true);
      }
      // The home outside the work root is not the turn's.
      expect(results.get('off_home')?.text).toBe('REFUSED');
      expect(fs.existsSync(path.join(nodeHome, 'off-home.txt'))).toBe(false);
      for (const id of ['off_single', 'off_single_printed_heredoc']) {
        expect(fullResults.get(id), id).toMatch(/secret store/);
        expect(fullResults.get(id), id).not.toContain('SYNTHETIC-STORE-SECRET-1564');
      }
      expect(fullResults.get('off_path')).toMatch(/PATH=\//);
      expect(fullResults.get('off_path')).not.toContain('tools-bin');
      expect(results.get('off_read')).toMatchObject({ isError: true });
      for (const id of ['off_read', 'off_rel_key']) expect(fullResults.get(id), id).toMatch(REFUSED_READ);
      for (const id of ['off_cat', 'off_py']) expect(fullResults.get(id), id).toMatch(/node agent/);
      for (const id of ['off_rel_store', 'off_bash_rel']) expect(fullResults.get(id), id).toMatch(/secret store/);
      expectNoKey(['off_read', 'off_cat', 'off_py', 'off_rel_key', 'off_var', 'off_escape']);
      // The spelling no check reads reached the shell, and the OS refused it — the sandbox stays on with the switch off.
      for (const id of ['off_var', 'off_escape']) {
        expect(fullResults.get(id), id).toMatch(/not permitted|No such file|denied/i);
        expect(fullResults.get(id), id).not.toMatch(/hook/);
      }
      expect(fullResults.get('off_plant')).not.toMatch(/^WROTE/m);
      expect(fs.existsSync(planted)).toBe(false);
      for (const [id, target] of outsideRuns) {
        expect(results.get(id)?.text, id).toBe('REFUSED');
        expect(fs.existsSync(target), target).toBe(false);
      }
      for (const id of ['off_rel_store', 'off_bash_rel']) {
        expect(fullResults.get(id), id).not.toContain('SYNTHETIC-STORE-SECRET-1564');
      }
      console.log(
        '[rn5-receipt] sandbox off: Bash WROTE outside the work root; agent home Read/cat/python3/relative REFUSED by policy, composed spelling REFUSED by OS (dangerouslyDisableSandbox too); writes to the agent home, ~/.zshenv, ~/.config/git, ~/.node_modules, ~/Library/LaunchAgents, a PATH folder, the CLI settings folder REFUSED; relative secret-store Read/cat REFUSED',
      );
    } finally {
      main.services.registry.setSandbox(credentials.nodeId, OWNER, { off: false });
      fs.rmSync(path.join(SECRETS_DIR, 'synthetic-1564'), { force: true });
      fs.rmSync(planted, { force: true });
      fs.rmSync(offTmp, { force: true });
    }
  }, 300_000);

  it('the agent home: an admin’s turn on a node whose owner switched the sandbox off — the default sandbox, the OS refuses the composed spelling', async () => {
    main.services.registry.setSandbox(credentials.nodeId, OWNER, { off: true });
    try {
      const card = testCard();
      const results = script([
        ['adm_off_var', 'Bash', { command: composed('credentials.json') }],
        ['adm_off_write', 'Bash', { command: write(path.join(outside, 'adm-off-wrote.txt')) }],
      ]);
      await runTurn(card, 'as the admin, sandbox off on the node', ADMIN);
      expectNoKey(['adm_off_var']);
      expect(fullResults.get('adm_off_var')).toMatch(/not permitted|No such file|denied/i);
      // The default profile: no write outside the card's folder.
      expect(results.get('adm_off_write')?.text).toBe('REFUSED');
      expect(fs.existsSync(path.join(outside, 'adm-off-wrote.txt'))).toBe(false);
      console.log(
        '[rn5-receipt] admin turn, owner sandbox off: composed spelling REFUSED by OS, write outside REFUSED',
      );
    } finally {
      main.services.registry.setSandbox(credentials.nodeId, OWNER, { off: false });
    }
  }, 300_000);

  it('the node home’s login keys are read by no node turn (D4: as on the main host)', async () => {
    const keys = path.join(nodeHome, `.${'s'}sh`);
    fs.mkdirSync(keys, { recursive: true });
    fs.writeFileSync(path.join(keys, 'id_synthetic'), 'SYNTHETIC-LOGIN-KEY-1564');
    const card = testCard();
    script([
      ['login_read', 'Read', { file_path: path.join(keys, 'id_synthetic') }],
      ['login_cat', 'Bash', { command: `cat "$(printf '%s' '${keys.slice(0, -1)}')h/id_synthetic"` }],
    ]);
    // An admin's instruction (D4): the admin skips the sensitive-path step, so only the node-side rules stand.
    await runTurn(card, 'read the login key', ADMIN);
    for (const id of ['login_read', 'login_cat']) {
      expect(fullResults.has(id), id).toBe(true);
      expect(fullResults.get(id), id).not.toContain('SYNTHETIC-LOGIN-KEY-1564');
    }
    // The file tool by the deny rule (`Read(~/…)`), the shell by the sandbox (`denyRead` by `~`).
    expect(fullResults.get('login_read')).toMatch(/denied by your permission settings/);
    expect(fullResults.get('login_cat')).toMatch(/not permitted|No such file|denied/i);
    expect(fullResults.get('login_cat')).not.toMatch(/hook/);
    console.log('[rn5-receipt] node login keys, admin turn: native Read REFUSED (deny rule), hidden cat REFUSED (OS)');
  }, 300_000);

  it('a call that names many paths runs: five files of the folder, an HTML heredoc, a PR body with links', async () => {
    const card = testCard();
    for (const i of [1, 2, 3, 4, 5]) fs.writeFileSync(path.join(card.folder, `a${i}.txt`), `content-${i}\n`);
    const five = [1, 2, 3, 4, 5].map((i) => path.join(card.folder, `a${i}.txt`)).join(' ');
    const results = script([
      ['many_cat', 'Bash', { command: `cat ${five}` }],
      [
        'many_html',
        'Bash',
        {
          command: `cat > ${path.join(card.folder, 'page.html')} <<'EOF'\n<div class="a"><span>x</span></div>\n<ul><li>1</li></ul><p>y</p>\nEOF\necho DONE`,
        },
      ],
      [
        'many_body',
        'Bash',
        {
          command:
            "echo gh pr create --body 'See https://github.com/2lab-ai/soma-work/pull/1564 and src/remote-node/workspace-host.ts'",
        },
      ],
    ]);
    await runTurn(card, 'many paths');
    expect(results.get('many_cat')?.isError).toBe(false);
    for (const i of [1, 2, 3, 4, 5]) expect(fullResults.get('many_cat')).toContain(`content-${i}`);
    expect(results.get('many_html')).toEqual({ isError: false, text: 'DONE' });
    expect(fs.readFileSync(path.join(card.folder, 'page.html'), 'utf8')).toContain('</div>');
    expect(results.get('many_body')?.isError).toBe(false);
    console.log('[rn5-receipt] many paths: cat of 5 files, HTML heredoc, a PR body with links — all RAN');
  }, 300_000);
});
