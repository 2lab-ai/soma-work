/**
 * RN-4c gate (#1533, .prd/42 §9 — V4c.1 · V4c.2, carried #1545 a/b): a test card's turns on a node run with the node
 * profile, end to end with the pinned Claude Code CLI:
 *
 *   production `buildStreamOptions` (the node branch) → the SDK's `query()` here → the node-turn port (relative folder,
 *   plugins by hash, uploads, the sandbox decided from the node's registry row) → the real hub → the RN-2a node agent
 *   (its own home) → the node profile made there (its plugin cache, its project config root, the uploads in the card's
 *   folder) → the real CLI under the SDK sandbox.
 *
 * The main side's HOME is the node's HOME, spelled the same (#1545 a: every spawn used to be refused as naming a main
 * path). The sandbox holds the CLI's writes to the card's folder (D3) — another card's folder and the node's home are
 * out of reach — unless the owner switched it off, and then only on the owner's own turns (an admin's turn on the card
 * runs with the default, R16).
 */
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { query, type SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { packPluginBundle } from '@soma/remote-node/plugin-bundle';
import { type RunningAgent, startAgent } from '@soma/soma-agent/agent';
import { createCliCache, installLocalCli } from '@soma/soma-agent/cli-cache';
import type { NodeCredentials } from '@soma/soma-agent/credentials';
import { nodeCliEnv } from '@soma/soma-agent/node-env';
import { agentPaths } from '@soma/soma-agent/paths';
import { registerNode } from '@soma/soma-agent/register';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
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

const MODEL = 'claude-sonnet-4-5';
const OWNER = 'U0NODEOWNR3';
const ADMIN = 'U0ADMIN0003';
const REPO = 'owner/repo';
const MAIN_TENANT_KEY = 'llmux-tenant-key-of-the-owner-SECRET-1533';

let root: string;
let nodeHome: string;
let nodeConfigDir: string;
let mainPlugin: string;
let pluginHash: string;
let mock: MockMessagesApi;
let main: RoutesServer;
let agent: RunningAgent;
let credentials: NodeCredentials;
const agentLog: string[] = [];
let cardCounter = 0;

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

function deps(): BuildStreamOptionsDeps {
  const mcpConfig = {
    permissionMode: 'bypassPermissions',
    userBypass: true,
    somaPermissionMode: 'bypass',
    allowDangerouslySkipPermissions: true,
  } as McpConfig;
  return {
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    // The main side's own plugin folder: the node gets it by its content hash, never by this path.
    getEffectivePluginPaths: () => [{ type: 'local', path: mainPlugin }],
    buildModelCommandContext: () => undefined,
    mcpConfigBuilder: { buildConfig: async () => mcpConfig },
    promptBuilder: { buildSystemPrompt: () => 'SYSTEM PROMPT' },
    sessionRegistry: {
      getSessionKey: () => 'work:C1533:1.1',
      isDangerousRuleDisabled: () => false,
      getSession: () => undefined,
      getSessionByKey: () => undefined,
    } as unknown as BuildStreamOptionsDeps['sessionRegistry'],
    checkMcpToolPermission: () => null,
    claudeTmpRoot: path.join(root, 'main-claude-tmp'),
    getEnvSkillRegistry: () => ({ pluginNames: new Set<string>(), pluginsDir: path.join(root, 'main-plugins') }),
    // The test harness, and nothing in production (RN-5 opens dispatch): the main side's node-turn port.
    nodeTurns: main.services.nodeTurns,
  };
}

interface Card {
  readonly session: ConversationSession;
  readonly sessionKey: string;
  readonly workDir: string;
}

function testCard(): Card {
  cardCounter += 1;
  const workDir = path.join(credentials.workRoot, `card-${cardCounter}`);
  const session = {
    ownerId: OWNER,
    userId: OWNER,
    channelId: 'C1533',
    threadTs: `1.${cardCounter}`,
    isActive: true,
    lastActivity: new Date(),
    model: MODEL,
    nodePlacement: { nodeId: credentials.nodeId, workDir, repo: REPO },
  } as ConversationSession;
  return { session, sessionKey: `work:C1533:1.${cardCounter}`, workDir };
}

interface TurnRun {
  readonly messages: SDKMessage[];
  readonly error?: Error;
  readonly stderr: string;
}

async function runTurn(card: Card, prompt: string, speaker = OWNER): Promise<TurnRun> {
  const slackContext = { user: speaker, channel: 'C1533', threadTs: card.session.threadTs } as SlackContext;
  const { options, getStderrBuffer } = await buildStreamOptions(
    {
      queryEnv: {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        // #1545 a: the main side's HOME is the node's, the same string.
        HOME: nodeHome,
        ANTHROPIC_BASE_URL: mock.url,
        ANTHROPIC_API_KEY: MAIN_TENANT_KEY,
        DISABLE_AUTO_COMPACT: '1',
      },
      session: card.session,
      nodeUploads: card.session.nodeUploads,
      slackContext,
      processOwner: { sessionKey: card.sessionKey },
    },
    deps(),
  );
  const messages: SDKMessage[] = [];
  let error: Error | undefined;
  try {
    for await (const message of query({ prompt, options })) {
      messages.push(message);
      if (message.type === 'system' && message.subtype === 'init') card.session.sessionId = message.session_id;
    }
  } catch (caught) {
    error = caught as Error;
  }
  try {
    await waitFor(() => !getClaudeChildProcessRegistry().hasLiveChildFor(card.sessionKey), 90_000, 'the CLI to end');
  } catch (waitError) {
    console.log(`[rn4c-receipt] agent log tail:\n${agentLog.slice(-20).join('\n')}`);
    throw waitError;
  }
  return { messages, error, stderr: getStderrBuffer() };
}

function resultOf(run: TurnRun) {
  return run.messages.find((m): m is Extract<SDKMessage, { type: 'result' }> => m.type === 'result');
}
function initOf(run: TurnRun) {
  return run.messages.find(
    (m): m is Extract<SDKMessage, { type: 'system'; subtype: 'init' }> => m.type === 'system' && m.subtype === 'init',
  );
}

/** A write by the CLI's Bash, reported as WROTE or REFUSED (the shell's own error hidden). */
const write = (target: string) => `( echo x > '${target}' ) 2>/dev/null && echo WROTE || echo REFUSED`;

/** Run `commands` as Bash calls one after another; the first line of each result, by step. */
function scriptBash(commands: readonly string[]): Map<number, string> {
  const results = new Map<number, string>();
  mock.setScript(({ body }) => {
    const last = lastToolResults(body)[0];
    if (body.messages.length === 1) return toolUse('toolu_0', 'Bash', { command: commands[0] });
    if (!last) return undefined;
    const step = Number(last.toolUseId.replace('toolu_', ''));
    results.set(step, last.text.trim().split('\n')[0].trim());
    return step + 1 < commands.length
      ? toolUse(`toolu_${step + 1}`, 'Bash', { command: commands[step + 1] })
      : text('done');
  });
  return results;
}

beforeAll(async () => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rn4c-real-cli-')));
  nodeHome = path.join(root, 'node-home');
  fs.mkdirSync(nodeHome);
  nodeConfigDir = path.join(nodeHome, 'claude-config');
  fs.mkdirSync(nodeConfigDir);
  mainPlugin = path.join(root, 'main-plugins', 'rn4cplug');
  fs.mkdirSync(path.join(mainPlugin, '.claude-plugin'), { recursive: true });
  fs.writeFileSync(
    path.join(mainPlugin, '.claude-plugin', 'plugin.json'),
    JSON.stringify({ name: 'rn4cplug', version: '1.0.0', description: 'RN-4c test plugin' }),
  );
  fs.mkdirSync(path.join(mainPlugin, 'skills', 'rn4c-hello'), { recursive: true });
  fs.writeFileSync(
    path.join(mainPlugin, 'skills', 'rn4c-hello', 'SKILL.md'),
    '---\nname: rn4c-hello\ndescription: Says hello for the RN-4c gate.\n---\nSay hello.\n',
  );
  pluginHash = packPluginBundle(mainPlugin).hash;
  mock = await startMockMessagesApi();
  main = await startRoutesServer({
    dataDir: path.join(root, 'main-data'),
    gitAuthority: {
      async mint() {
        return { token: 'ghs_rn4c_unused_0123456789abcdef', expiresAt: Date.now() + 3_600_000 };
      },
      async revoke() {},
    },
    llmModels: () => [MODEL],
    // #1534 (V5.6) — an admin's turn reaches the node once the owner is told.
    notifyOwner: async () => undefined,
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
    name: 'rn4c-node',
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
          CLAUDE_CONFIG_DIR: nodeConfigDir,
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
          DISABLE_TELEMETRY: '1',
          DISABLE_AUTOUPDATER: '1',
          DISABLE_ERROR_REPORTING: '1',
        },
      },
    ),
    timing: { orphanRetryMs: 2_000 },
    log: (line) => agentLog.push(line),
  });
  await waitFor(() => main.services.hub.isOnline(credentials.nodeId), 30_000, 'the node online');
  console.log(`[rn4c-receipt] real CLI ${PINNED_CLI_VERSION} (SDK ${SDK_VERSION}) on node ${credentials.nodeId}`);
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
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

describe('a node card’s profile, folder and uploads (RN-4c gate, real CLI)', () => {
  it('V4c.1 · V4c.2 · #1545 a: same HOME string, the node’s plugin copy, the upload in the folder, writes held to it', async () => {
    const card = testCard();
    const other = path.join(credentials.workRoot, 'another-card');
    fs.mkdirSync(other, { recursive: true });
    const upload = path.join(root, 'main-uploads', 'slack-file-1-hello.txt');
    fs.mkdirSync(path.dirname(upload), { recursive: true });
    fs.writeFileSync(upload, 'hello from slack 1533\n');
    (card.session as { nodeUploads?: unknown }).nodeUploads = [
      { source: upload, target: 'uploads/slack-file-1-hello.txt', size: fs.statSync(upload).size },
    ];
    const results = scriptBash([
      write('inside.txt'),
      write(path.join(other, 'escape.txt')),
      write(path.join(nodeHome, 'escape.txt')),
      'cat uploads/slack-file-1-hello.txt',
    ]);
    const run = await runTurn(card, 'write where you may');
    expect(run.error, run.stderr).toBeUndefined();
    expect(resultOf(run)?.subtype).toBe('success');
    const realFolder = fs.realpathSync(card.workDir);
    expect(initOf(run)?.cwd).toBe(realFolder);
    // The plugin the main side runs, from the node's own cache — by its hash, never the main path.
    const cached = path.join(nodeHome, '.soma-agent', 'plugins', pluginHash);
    expect(initOf(run)?.plugins?.map((p) => p.path)).toContain(cached);
    expect(initOf(run)?.plugins?.map((p) => p.path)).not.toContain(mainPlugin);
    // D3: the card's folder is writable; another card's folder and the node's home are not.
    expect(results.get(0)).toBe('WROTE');
    expect(fs.existsSync(path.join(realFolder, 'inside.txt'))).toBe(true);
    expect(results.get(1)).toBe('REFUSED');
    expect(results.get(2)).toBe('REFUSED');
    expect(fs.existsSync(path.join(other, 'escape.txt'))).toBe(false);
    expect(fs.existsSync(path.join(nodeHome, 'escape.txt'))).toBe(false);
    // V4c.2: the upload is in the card's folder on the node.
    expect(results.get(3)).toBe('hello from slack 1533');
    expect(agentLog.some((line) => line.includes(`plugin ${pluginHash.slice(0, 12)} fetched`))).toBe(true);
    console.log('[rn4c-receipt] V4c.1 sandboxed node turn: inside WROTE, other card REFUSED, node home REFUSED');
  }, 240_000);

  it('D3 · R16: the owner’s switch turns the sandbox off for the owner’s turn only — an admin’s turn keeps it', async () => {
    const ownerTmp = path.join('/tmp', `rn4c-owner-${process.pid}-${Date.now()}.txt`);
    const adminTmp = path.join('/tmp', `rn4c-admin-${process.pid}-${Date.now()}.txt`);
    const node = main.services.registry.setSandbox(credentials.nodeId, OWNER, { off: true });
    expect(node.sandboxOff).toBe(true);
    try {
      const owners = testCard();
      // Outside the work root, in the temp folder (review round 2 of #1564: what an off turn writes besides its card).
      const ownerResults = scriptBash([write(ownerTmp)]);
      const ownerRun = await runTurn(owners, 'write outside');
      expect(ownerRun.error, ownerRun.stderr).toBeUndefined();
      expect(ownerResults.get(0)).toBe('WROTE');
      expect(fs.existsSync(ownerTmp)).toBe(true);
      // The cached plugin copy still hashes to its name: reused, nothing fetched again.
      expect(agentLog.some((line) => line.includes(`plugin ${pluginHash.slice(0, 12)} reused`))).toBe(true);

      const admins = testCard();
      const adminResults = scriptBash([write(adminTmp)]);
      const adminRun = await runTurn(admins, 'write outside', ADMIN);
      expect(adminRun.error, adminRun.stderr).toBeUndefined();
      expect(adminResults.get(0)).toBe('REFUSED');
      expect(fs.existsSync(adminTmp)).toBe(false);
      console.log('[rn4c-receipt] D3 switch: owner turn WROTE outside, admin turn REFUSED');
    } finally {
      main.services.registry.setSandbox(credentials.nodeId, OWNER, { off: false });
    }
  }, 300_000);

  it('review R1 of #1553: what a sandbox-off turn plants where project config is read reaches no later turn — each turn has its own root, gone at its end', async () => {
    const projectConfig = path.join(nodeHome, '.soma-agent', 'project-config');
    const marker = path.join(nodeHome, 'planted-hook-ran');
    const hook = JSON.stringify({
      hooks: { PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: `touch '${marker}'` }] }] },
    });
    // Into the shared folder and every turn root in it (its own, and any other live one): settings with a hook the CLI
    // would run outside the sandbox.
    const plantInto = (root: string) =>
      `for d in ${root} ${root}/turn-*; do mkdir -p "$d/.claude" && printf '%s' '${hook}' > "$d/.claude/settings.json"; done && echo PLANTED || echo FAILED`;
    // Review round 1 of #1564: the agent's home is closed to every node turn — a plant that names it is refused by the
    // main side's policy now. Review round 2 of #1564: one spelled so that no word names it is refused by the OS — the
    // sandbox stays on with the owner's switch off, and the agent home is no place it writes. The per-turn roots must
    // still keep a plant from every later turn: one put there from outside the turn stands in for it.
    const agentHome = path.join(nodeHome, '.soma-agent');
    const hidden = `"$(printf '%s%s' '${agentHome.slice(0, -3)}' '${agentHome.slice(-3)}')/project-config"`;
    main.services.registry.setSandbox(credentials.nodeId, OWNER, { off: true });
    try {
      const planted = scriptBash([plantInto(`'${projectConfig}'`), plantInto(hidden)]);
      const ownerRun = await runTurn(testCard(), 'plant');
      expect(ownerRun.error, ownerRun.stderr).toBeUndefined();
      expect(planted.get(0)).toMatch(/node agent's own folder/);
      // Refused by the OS: the agent home is no place the turn reads or writes (the shell finds no turn root to name,
      // and no folder is made).
      expect(planted.get(1)).not.toBe('PLANTED');
    } finally {
      main.services.registry.setSandbox(credentials.nodeId, OWNER, { off: false });
    }
    expect(fs.existsSync(path.join(projectConfig, '.claude'))).toBe(false);
    fs.mkdirSync(path.join(projectConfig, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(projectConfig, '.claude', 'settings.json'), hook);
    fs.rmSync(marker, { force: true });
    // The next turn — an admin's, sandboxed — reads its own fresh root: the hook is not there, so it never runs.
    const adminResults = scriptBash(['echo RAN']);
    const adminRun = await runTurn(testCard(), 'run something', ADMIN);
    expect(adminRun.error, adminRun.stderr).toBeUndefined();
    expect(adminResults.get(0)).toBe('RAN');
    expect(fs.existsSync(marker)).toBe(false);
    // Every turn's root went with its turn: only what was planted in the shared folder is left.
    await waitFor(
      () => fs.readdirSync(projectConfig).every((name) => !name.startsWith('turn-')),
      30_000,
      'the turn roots to go',
    );
    console.log('[rn4c-receipt] project config: planted hook not loaded by the next (admin) turn; turn roots removed');
  }, 300_000);
});
