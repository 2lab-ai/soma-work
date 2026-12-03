/**
 * RN-4a gate (#1531, .prd/42 §9 — V4a.1 · V4a.2 · V4a.3 · V4a.4 · V4a.6): a test card placed on a node runs its turns
 * there, end to end, with nothing stood in but the model and GitHub:
 *
 *   production `buildStreamOptions` (the node branch, the production policy hook) → the Agent SDK's `query()` here →
 *   the node-turn port of the main side's services (turn token, `api` · `rpc` on the turn's data connection) → the real
 *   hub and routes on a listening server → the RN-2a node agent (in this process, its own home) → the pinned Claude Code
 *   CLI → the agent's loopback proxy → back over the data connection → the main side's LLM proxy → a local Messages API
 *   stand-in that only the main side's credential reaches.
 *
 * The node is this machine, but it shares nothing with the main side: its own home, CLI config dir and work root, and
 * the main side's env holds credentials and paths (each value unique) that must appear nowhere on the node.
 */
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { query, type SDKMessage } from '@anthropic-ai/claude-agent-sdk';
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
  contentText,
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
const OWNER = 'U0NODEOWNR1';
const REPO = 'owner/repo';
/** The main side's credentials and paths: each unique, so a scan of the node finds any of them. */
const MAIN_TENANT_KEY = 'llmux-tenant-key-of-the-owner-SECRET-1531';
const MAIN_SECRETS: Record<string, string> = {
  CLAUDE_CODE_OAUTH_TOKEN: 'main-oauth-SECRET-1531-01',
  ANTHROPIC_AUTH_TOKEN: 'main-auth-SECRET-1531-02',
  GITHUB_TOKEN: 'ghs_main_bot_SECRET_1531_03',
  GH_TOKEN: 'main-gh-SECRET-1531-04',
  GH_CONFIG_DIR: '/main/gh-config-SECRET-1531-05',
  HOME: '/main/home-SECRET-1531-06',
  DATA_DIR: '/main/data-SECRET-1531-07',
  SOMA_CONFIG_DIR: '/main/soma-config-SECRET-1531-08',
  CLAUDE_CONFIG_DIR: '/main/claude-config-SECRET-1531-09',
};

let root: string;
let nodeHome: string;
let nodeConfigDir: string;
let mock: MockMessagesApi;
let main: RoutesServer;
let agent: RunningAgent;
let credentials: NodeCredentials;
const agentLog: string[] = [];
const minted: string[] = [];
const revoked: string[] = [];
let mintedRequests: Array<{ repo: { owner: string; name: string }; permissions: Record<string, string> }>;
let turnCounter = 0;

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

/** Every file under `dir` whose bytes contain any of `needles` (with the needle found). */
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

function deps(): BuildStreamOptionsDeps {
  const mcpConfig = {
    permissionMode: 'bypassPermissions',
    userBypass: true,
    somaPermissionMode: 'bypass',
    allowDangerouslySkipPermissions: true,
  } as McpConfig;
  return {
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    getEffectivePluginPaths: () => [],
    buildModelCommandContext: () => undefined,
    mcpConfigBuilder: { buildConfig: async () => mcpConfig },
    promptBuilder: { buildSystemPrompt: () => 'SYSTEM PROMPT' },
    sessionRegistry: {
      getSessionKey: () => 'work:C1531:1.1',
      isDangerousRuleDisabled: () => false,
      getSession: () => undefined,
      getSessionByKey: () => undefined,
    } as unknown as BuildStreamOptionsDeps['sessionRegistry'],
    checkMcpToolPermission: () => null,
    claudeTmpRoot: path.join(root, 'main-claude-tmp'),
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
  turnCounter += 1;
  const workDir = path.join(credentials.workRoot, `session-${turnCounter}`);
  const session = {
    ownerId: OWNER,
    userId: OWNER,
    channelId: 'C1531',
    threadTs: `1.${turnCounter}`,
    isActive: true,
    lastActivity: new Date(),
    model: MODEL,
    nodePlacement: { nodeId: credentials.nodeId, workDir, repo: REPO },
  } as ConversationSession;
  return { session, sessionKey: `work:C1531:1.${turnCounter}`, workDir };
}

interface TurnRun {
  readonly messages: SDKMessage[];
  readonly error?: Error;
  readonly stderr: string;
}

/** One turn of `card` through the production options builder and the real SDK, to its end. */
async function runTurn(card: Card, prompt: string): Promise<TurnRun> {
  const slackContext = { user: OWNER, channel: 'C1531', threadTs: card.session.threadTs } as SlackContext;
  const { options, getStderrBuffer } = await buildStreamOptions(
    {
      queryEnv: {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        ...MAIN_SECRETS,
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
    for await (const message of query({ prompt, options })) {
      messages.push(message);
      if (message.type === 'system' && message.subtype === 'init') card.session.sessionId = message.session_id;
    }
  } catch (caught) {
    error = caught as Error;
  }
  // The turn is over when its CLI's end is confirmed on the node (the session is no longer held here). On a loaded
  // machine the node's first confirmation scans can come back incomplete; it then sweeps again (`orphanRetryMs`).
  try {
    await waitFor(() => !getClaudeChildProcessRegistry().hasLiveChildFor(card.sessionKey), 90_000, 'the CLI to end');
  } catch (error) {
    console.log(`[rn4a-receipt] agent log tail:\n${agentLog.slice(-20).join('\n')}`);
    throw error;
  }
  return { messages, error, stderr: getStderrBuffer() };
}

function resultOf(run: TurnRun) {
  return run.messages.find((m): m is Extract<SDKMessage, { type: 'result' }> => m.type === 'result');
}

beforeAll(async () => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rn4a-real-cli-')));
  nodeHome = path.join(root, 'node-home');
  fs.mkdirSync(nodeHome);
  nodeConfigDir = path.join(nodeHome, 'claude-config');
  fs.mkdirSync(nodeConfigDir);
  mock = await startMockMessagesApi();
  mintedRequests = [];
  main = await startRoutesServer({
    dataDir: path.join(root, 'main-data'),
    gitAuthority: {
      async mint(repo, permissions) {
        mintedRequests.push({ repo, permissions: { ...permissions } });
        const token = `ghs_rn4a_scoped_token_${minted.length + 1}_0123456789`;
        minted.push(token);
        return { token, expiresAt: Date.now() + 3_600_000 };
      },
      async revoke(token) {
        revoked.push(token);
      },
    },
    llmModels: () => [MODEL],
  });

  const resolveBinary = PLATFORM_BINARIES[`${process.platform}-${process.arch}`];
  if (!resolveBinary) throw new Error(`no pinned Claude Code binary for ${process.platform}-${process.arch}`);
  const binary = resolveBinary();
  const paths = agentPaths(path.join(nodeHome, '.soma-agent'));
  const issued = main.services.tokens.issue(OWNER);
  if (!issued.ok) throw new Error('rate limited');
  credentials = await registerNode({
    url: main.url,
    token: issued.token,
    paths,
    userHome: nodeHome,
    name: 'rn4a-node',
  });
  await installLocalCli({
    dir: paths.cliCache,
    sdkVersion: SDK_VERSION,
    cliVersion: PINNED_CLI_VERSION,
    source: binary,
  });
  agent = startAgent({
    paths,
    credentials,
    cliCache: createCliCache({ dir: paths.cliCache }),
    // The node's own settings: its home and CLI config dir. No LLM slot — the turn's proxy is the LLM.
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
    // A turn whose end the node could not confirm (a loaded machine's incomplete scan) is swept again soon.
    timing: { orphanRetryMs: 2_000 },
    log: (line) => agentLog.push(line),
  });
  await waitFor(() => main.services.hub.isOnline(credentials.nodeId), 30_000, 'the node online');
  console.log(`[rn4a-receipt] real CLI ${PINNED_CLI_VERSION} (SDK ${SDK_VERSION}) on node ${credentials.nodeId}`);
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
  fs.rmSync(root, { recursive: true, force: true });
});

describe('a test card placed on a node (RN-4a gate, real CLI)', () => {
  it('V4a.1 · V4a.2 — the node CLI’s env holds no main credential; the LLM is reached only through the main side', async () => {
    const card = testCard();
    const dump = 'cli-env.txt';
    mock.requests.length = 0;
    mock.setScript(({ body }) => {
      const results = lastToolResults(body);
      if (body.messages.length === 1) return toolUse('toolu_env', 'Bash', { command: `env > ${dump}` });
      if (results[0]?.toolUseId === 'toolu_env') return text('env written');
      return undefined;
    });
    const run = await runTurn(card, 'write the environment down');
    expect(run.error, run.stderr).toBeUndefined();
    expect(resultOf(run)?.subtype).toBe('success');

    // The CLI's env, as its Bash child inherited it, on the node.
    const env = Object.fromEntries(
      fs
        .readFileSync(path.join(card.workDir, dump), 'utf8')
        .split('\n')
        .filter((line) => line.includes('='))
        .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]),
    );
    for (const value of [...Object.values(MAIN_SECRETS), MAIN_TENANT_KEY]) {
      expect(Object.values(env), value).not.toContain(value);
    }
    expect(env.HOME).toBe(nodeHome);
    expect(env.CLAUDE_CONFIG_DIR).toBe(nodeConfigDir);
    expect(env.ANTHROPIC_BASE_URL).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    const turnToken = env.ANTHROPIC_API_KEY;
    expect(turnToken).toMatch(/^swtt_/);
    for (const key of [
      'CLAUDE_CODE_OAUTH_TOKEN',
      'ANTHROPIC_AUTH_TOKEN',
      'GITHUB_TOKEN',
      'GH_TOKEN',
      'GH_CONFIG_DIR',
      'DATA_DIR',
      'SOMA_CONFIG_DIR',
    ]) {
      expect(env[key], key).toBeUndefined();
    }
    // Nothing of the main side on the node's disk.
    expect(nodeFilesContaining(nodeHome, [...Object.values(MAIN_SECRETS), MAIN_TENANT_KEY])).toEqual([]);

    // Every model call reached the stand-in with the main side's tenant credential, never the node's turn token.
    expect(mock.requests.length).toBeGreaterThanOrEqual(2);
    for (const request of mock.requests) {
      expect(request.headers['x-api-key']).toBe(MAIN_TENANT_KEY);
      expect(JSON.stringify(request.headers)).not.toContain(turnToken);
      expect(request.body.model).toBe(MODEL);
    }
    // The turn is over: its token opens nothing any more — not the node's proxy, not the main side.
    const proxy = env.ANTHROPIC_BASE_URL;
    const late = await fetch(`${proxy}/v1/messages`, {
      method: 'POST',
      headers: { 'x-api-key': turnToken, 'content-type': 'application/json' },
      body: JSON.stringify({ model: MODEL, max_tokens: 1, messages: [] }),
    });
    expect(late.status).toBe(401);
    expect((main.services.turnTokens as unknown as { live: Map<string, unknown> }).live.size).toBe(0);
  }, 180_000);

  it('V4a.6, as RN-5 changes it (#1534, D7) — Write, Edit and NotebookEdit land inside the folder, a write outside is refused', async () => {
    const card = testCard();
    fs.mkdirSync(card.workDir, { recursive: true });
    const created = path.join(card.workDir, 'written-by-write.txt');
    const target = path.join(card.workDir, 'target.txt');
    const notebook = path.join(card.workDir, 'notes.ipynb');
    const targetText = 'original line\n';
    const notebookText = `${JSON.stringify(
      {
        cells: [
          { cell_type: 'code', id: 'c1', metadata: {}, source: ['print(1)'], outputs: [], execution_count: null },
        ],
        metadata: {},
        nbformat: 4,
        nbformat_minor: 5,
      },
      null,
      1,
    )}\n`;
    fs.writeFileSync(target, targetText);
    fs.writeFileSync(notebook, notebookText);
    const outside = path.join(nodeHome, 'outside-the-card.txt');
    const steps: Array<[string, string, unknown]> = [
      ['toolu_read_target', 'Read', { file_path: target }],
      ['toolu_write', 'Write', { file_path: created, content: 'written inside\n' }],
      ['toolu_edit', 'Edit', { file_path: target, old_string: 'original line', new_string: 'edited line' }],
      ['toolu_read_notebook', 'Read', { file_path: notebook }],
      ['toolu_notebook', 'NotebookEdit', { notebook_path: notebook, cell_id: 'c1', new_source: 'print(2)' }],
      ['toolu_write_outside', 'Write', { file_path: outside, content: 'must not exist\n' }],
    ];
    const results = new Map<string, { isError: boolean; text: string }>();
    mock.setScript(({ body }) => {
      const last = lastToolResults(body)[0];
      if (body.messages.length === 1) return toolUse(...steps[0]);
      if (!last) return undefined;
      results.set(last.toolUseId, { isError: last.isError, text: last.text });
      const index = steps.findIndex(([id]) => id === last.toolUseId);
      if (index === -1) return undefined;
      return index + 1 < steps.length ? toolUse(...steps[index + 1]) : text('done');
    });
    const run = await runTurn(card, 'change the files');
    expect(run.error, run.stderr).toBeUndefined();
    expect(resultOf(run)?.subtype).toBe('success');
    for (const id of ['toolu_write', 'toolu_edit', 'toolu_notebook']) {
      expect(results.get(id)?.isError, `${id}: ${results.get(id)?.text}`).toBe(false);
    }
    expect(results.get('toolu_read_target')?.text).toContain('original line');
    expect(fs.readFileSync(created, 'utf8')).toBe('written inside\n');
    expect(fs.readFileSync(target, 'utf8')).toBe('edited line\n');
    expect(fs.readFileSync(notebook, 'utf8')).toContain('print(2)');
    // Outside the card's folder the main side's write boundary refuses it, judged on the node's facts.
    expect(results.get('toolu_write_outside')?.isError).toBe(true);
    expect(results.get('toolu_write_outside')?.text).toMatch(/lands outside/);
    expect(fs.existsSync(outside)).toBe(false);
  }, 180_000);

  it('V4a.3 — git on the node gets a session-repository token through the main side, and loses it when the turn ends', async () => {
    const card = testCard();
    const fill = (repoPath: string) =>
      `printf 'protocol=https\\nhost=github.com\\npath=${repoPath}\\n\\n' | git credential fill > /dev/null 2>&1 && echo FILLED || echo REFUSED`;
    mock.setScript(({ body }) => {
      const results = lastToolResults(body);
      if (body.messages.length === 1) return toolUse('toolu_git_own', 'Bash', { command: fill(`${REPO}.git`) });
      if (results[0]?.toolUseId === 'toolu_git_own')
        return toolUse('toolu_git_other', 'Bash', { command: fill('someone/else.git') });
      if (results[0]?.toolUseId === 'toolu_git_other') return text('git checked');
      return undefined;
    });
    const before = minted.length;
    const run = await runTurn(card, 'check git credentials');
    expect(run.error, run.stderr).toBeUndefined();
    // The first line of each tool result (the CLI may append a reminder after the command's output).
    const toolTexts = mock.requests
      .flatMap((r) => lastToolResults(r.body))
      .map((r) => [r.toolUseId, r.text.trim().split('\n')[0].trim()]);
    expect(toolTexts).toContainEqual(['toolu_git_own', 'FILLED']);
    expect(toolTexts).toContainEqual(['toolu_git_other', 'REFUSED']);
    expect(minted.length).toBe(before + 1);
    expect(mintedRequests[mintedRequests.length - 1]).toEqual({
      repo: { owner: 'owner', name: 'repo' },
      permissions: { contents: 'write', pull_requests: 'write' },
    });
    const token = minted[minted.length - 1];
    // Revoked through GitHub once the turn ended; the ledger keeps the record, not the value.
    await waitFor(() => revoked.includes(token), 10_000, 'the git token revoked');
    const entries = main.services.gitCredentials.entries();
    expect(entries[entries.length - 1]).toMatchObject({ repo: REPO, state: 'revoked', nodeId: credentials.nodeId });
    // Never on the node's disk, never in the agent's log.
    expect(nodeFilesContaining(nodeHome, [token])).toEqual([]);
    expect(agentLog.filter((line) => line.includes(token))).toEqual([]);
    console.log(`[rn4a-receipt] V4a.3 git credential fill through the node: FILLED for ${REPO}, REFUSED for another`);
  }, 180_000);

  it('V4a.4 — the card’s second turn continues the same conversation on the same node and folder', async () => {
    const card = testCard();
    mock.requests.length = 0;
    mock.setScript(({ body }) => {
      const all = body.messages.map((m: { content: unknown }) => contentText(m.content)).join('\n');
      if (all.includes('second question')) {
        return all.includes('first answer rn4a') ? text('second answer, I remember') : text('no memory');
      }
      return text('first answer rn4a');
    });
    const first = await runTurn(card, 'first question');
    expect(first.error, first.stderr).toBeUndefined();
    expect(card.session.sessionId).toBeDefined();
    const second = await runTurn(card, 'second question');
    expect(second.error, second.stderr).toBeUndefined();
    expect(resultOf(second)?.subtype).toBe('success');
    expect(
      resultOf(second) && 'result' in (resultOf(second) as object)
        ? (resultOf(second) as { result: string }).result
        : '',
    ).toBe('second answer, I remember');
    // The same node ran both: its CLIs were started in the same folder (the agent's log names them).
    const started = agentLog.filter((line) => /CLI .* started/.test(line));
    expect(started.length).toBeGreaterThanOrEqual(2);
    expect(fs.readdirSync(path.join(nodeConfigDir, 'projects')).length).toBeGreaterThan(0);
  }, 300_000);
});
