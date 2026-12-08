/**
 * RN-7 gate (#1538, .prd/42 §9 — V7.1, R9 · R21): a node card's code changes, PR heads and files are read from its node
 * — after its turn has ended, with no turn alive — end to end with the pinned Claude Code CLI:
 *
 *   the card's folder on the node holds the owner's checkout (a commit, a work branch on a GitHub remote — made on the
 *   node's disk beforehand: the node's sandbox refuses a turn's write into `.git/config` and `.git/hooks`, so a turn
 *   cannot `git init`) → the real CLI's Bash, in that folder (sandboxed), makes an uncommitted change → the turn ends →
 *   the main side's reader (`services.nodeCardReads()` — this host has both remote-node switches on) asks the RN-2a
 *   agent over the real hub's control connection → the node runs the shared checkout reader on its own disk → the main
 *   side's collect writes the same document a main card gets.
 *
 * What it proves: the known diff (`-two` → `+TWO`) and commit, the work branch and its remote (what the PR reconcile asks
 * GitHub with), the file's exact bytes — and the refusals: a path out of the card's folder (refused here, the node never
 * asked), a link in the folder to another card's file (refused by the node), another owner's card (refused here), and
 * an offline node ("노드 오프라인", never "no changes").
 */
import { execFileSync } from 'node:child_process';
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
import { NodeOfflineError, NodeReadRefusedError } from '../../agent-runtime/node-placement';
import {
  lastToolResults,
  type MockMessagesApi,
  type MockReply,
  startMockMessagesApi,
} from '../../agent-runtime/remote/__fixtures__/mock-messages-api';
import { createCodeChangesService } from '../../code-changes/service';
import { CodeChangesStore } from '../../code-changes/store';
import type { McpConfig, SlackContext } from '../../mcp-config-builder';
import type { ConversationSession } from '../../types';
import { type RoutesServer, startRoutesServer } from '../__fixtures__/routes-server';
import { type NodeCardReads, nodeCardCollect } from '../node-reads';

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
const OWNER = 'U0NODEOWNR7';
const REPO = 'owner/repo';
const MAIN_TENANT_KEY = 'llmux-tenant-key-of-the-owner-SECRET-1538';

let root: string;
let nodeHome: string;
let nodeConfigDir: string;
let mock: MockMessagesApi;
let main: RoutesServer;
let agent: RunningAgent;
let credentials: NodeCredentials;
let nodeCardReads: NodeCardReads;
const agentLog: string[] = [];
const SECRET = 'another card’s secret 1538';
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
    getEffectivePluginPaths: () => [],
    buildModelCommandContext: () => undefined,
    mcpConfigBuilder: { buildConfig: async () => mcpConfig },
    promptBuilder: { buildSystemPrompt: () => 'SYSTEM PROMPT' },
    sessionRegistry: {
      getSessionKey: () => 'work:C1538:1.1',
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
    channelId: 'C1538',
    threadTs: `1.${cardCounter}`,
    isActive: true,
    lastActivity: new Date(),
    model: MODEL,
    nodePlacement: { nodeId: credentials.nodeId, workDir, repo: REPO },
  } as ConversationSession;
  return { session, sessionKey: `work:C1538:1.${cardCounter}`, workDir };
}

interface TurnRun {
  readonly messages: SDKMessage[];
  readonly error?: Error;
  readonly stderr: string;
}

async function runTurn(card: Card, prompt: string, speaker = OWNER): Promise<TurnRun> {
  const slackContext = { user: speaker, channel: 'C1538', threadTs: card.session.threadTs } as SlackContext;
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
    console.log(`[rn7-receipt] agent log tail:\n${agentLog.slice(-20).join('\n')}`);
    throw waitError;
  }
  return { messages, error, stderr: getStderrBuffer() };
}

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
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rn7-real-cli-')));
  nodeHome = path.join(root, 'node-home');
  fs.mkdirSync(nodeHome);
  nodeConfigDir = path.join(nodeHome, 'claude-config');
  fs.mkdirSync(nodeConfigDir);
  mock = await startMockMessagesApi();
  main = await startRoutesServer({
    dataDir: path.join(root, 'main-data'),
    gitAuthority: {
      async mint() {
        return { token: 'ghs_rn7_unused_0123456789abcdef', expiresAt: Date.now() + 3_600_000 };
      },
      async revoke() {},
    },
    llmModels: () => [MODEL],
    // #1534 (V5.6) — an admin's turn reaches the node once the owner is told.
    notifyOwner: async () => undefined,
    // Both remote-node switches on: the node card reads exist (RN-7 — with dispatch off there are none).
    dispatch: true,
  });
  const reads = await main.services.nodeCardReads();
  if (!reads) throw new Error('both switches are on, yet the services have no node card reads');
  nodeCardReads = reads;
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
    name: 'rn7-node',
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
  console.log(`[rn7-receipt] real CLI ${PINNED_CLI_VERSION} (SDK ${SDK_VERSION}) on node ${credentials.nodeId}`);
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

describe('a node card’s code changes, PR heads and files, read from its node (RN-7 gate, real CLI)', () => {
  it('V7.1: the known diff, branch and file, read after the turn — the out-of-folder, another card’s link, another owner’s card and an offline node refused', async () => {
    const card = testCard();
    const other = path.join(credentials.workRoot, 'another-card');
    fs.mkdirSync(other, { recursive: true });
    fs.writeFileSync(path.join(other, 'secret.txt'), SECRET);
    // The owner's checkout in the card's folder, on the node's disk (a turn cannot `git init` under the node's sandbox).
    const repoDir = path.join(card.workDir, 'repo');
    fs.mkdirSync(repoDir, { recursive: true });
    const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
    const gitc = (args: string[]) =>
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: repoDir, env: gitEnv });
    gitc(['init', '-q', '-b', 'main']);
    fs.writeFileSync(path.join(repoDir, 'a.txt'), 'one\ntwo\n');
    gitc(['add', 'a.txt']);
    gitc(['commit', '-q', '-m', 'init']);
    gitc(['checkout', '-q', '-b', 'feat/rn7']);
    gitc(['remote', 'add', 'origin', 'https://github.com/owner/repo.git']);
    // The turn's change, made by the real CLI's Bash in the card's folder.
    const results = scriptBash([['cd repo', "printf 'one\\nTWO\\n' > a.txt", 'echo MADE'].join(' && ')]);
    const run = await runTurn(card, 'change a.txt');
    expect(run.error, run.stderr).toBeUndefined();
    expect(results.get(0)).toBe('MADE');
    const folder = fs.realpathSync(card.workDir);
    const head = execFileSync('git', ['-C', path.join(folder, 'repo'), 'rev-parse', 'HEAD'])
      .toString()
      .trim();
    // The turn is over: nothing of it is alive on either side.
    expect(getClaudeChildProcessRegistry().hasLiveChildFor(card.sessionKey)).toBe(false);

    const reader = nodeCardReads(card.session);
    expect(reader.online()).toBe(true);
    // The collect a turn end runs, through the node: the same document a main card gets.
    const store = new CodeChangesStore(path.join(root, 'main-data', 'code-changes'));
    const sessions = new Map([
      [card.sessionKey, { ...card.session, conversationId: 'conv-rn7', startedAt: Date.now() - 600_000 }],
    ]);
    const service = createCodeChangesService({
      getSessionByKey: (key) => sessions.get(key),
      allSessions: () => sessions.entries(),
      persist: () => undefined,
      pushCard: () => undefined,
      store,
      collect: { fetchPullDetail: async () => undefined, fetchPullFiles: async () => undefined },
      scheduler: { delayMs: 0, minIntervalMs: 0 },
      nodeCard: (session) => nodeCardCollect(nodeCardReads(session)),
    });
    expect(await service.refresh('conv-rn7', 60_000)).toBe(true);
    const doc = store.read('conv-rn7');
    expect(doc?.checkouts).toHaveLength(1);
    const checkout = doc?.checkouts[0];
    expect(checkout).toMatchObject({ repo: 'owner/repo', dir: 'repo', branch: 'feat/rn7', head });
    expect(checkout?.uncommitted.files).toEqual([
      expect.objectContaining({ path: 'a.txt', status: 'modified', additions: 1, deletions: 1 }),
    ]);
    expect(checkout?.uncommitted.files[0].patch).toContain('-two');
    expect(checkout?.uncommitted.files[0].patch).toContain('+TWO');
    expect(checkout?.committed.commits.map((c) => c.subject)).toEqual(['init']);
    // The PR reconcile's question: which work branch, on which GitHub repository, at which commit.
    expect(await reader.findCheckouts()).toEqual([
      { dir: path.posix.join(card.workDir, 'repo'), owner: 'owner', name: 'repo', branch: 'feat/rn7', sha: head },
    ]);
    expect(await reader.containsCommit(path.posix.join(card.workDir, 'repo'), head)).toBe(true);
    // The file, exactly as the node has it.
    expect((await reader.readFile('repo/a.txt')).toString()).toBe('one\nTWO\n');
    console.log(
      `[rn7-receipt] V7.1 node read after the turn: ${checkout?.repo} ${checkout?.branch} a.txt -two/+TWO, file bytes match`,
    );

    // Out of the card's folder: refused here, before the node is asked.
    await expect(reader.readFile('../another-card/secret.txt')).rejects.toThrow(NodeReadRefusedError);
    // A link in the card's folder to another card's file (planted as a turn's command could): the node refuses it.
    fs.symlinkSync(path.join(other, 'secret.txt'), path.join(folder, 'leak.txt'));
    const leak = await reader.readFile('leak.txt').catch((error: Error) => error);
    expect(leak).toBeInstanceOf(NodeReadRefusedError);
    expect(String((leak as Error).message)).not.toContain(SECRET);
    // Another owner's card on this person's node: refused before anything is asked.
    expect(() => nodeCardReads({ ...card.session, ownerId: 'U0SOMEONE01' })).toThrow(NodeReadRefusedError);
    console.log('[rn7-receipt] V7.1 refusals: out-of-folder path, link to another card, another owner’s card');

    // Offline: said as such, and the collect writes nothing (the last read stands).
    await agent.stop();
    await waitFor(() => !main.services.hub.isOnline(credentials.nodeId), 30_000, 'the node offline');
    expect(reader.online()).toBe(false);
    const offline = await reader.readFile('repo/a.txt').catch((error: Error) => error);
    expect(offline).toBeInstanceOf(NodeOfflineError);
    expect((offline as Error).message).toBe('노드 오프라인');
    expect(await service.refresh('conv-rn7', 1_000)).toBe('node-offline');
    expect(store.read('conv-rn7')?.updatedAt).toBe(doc?.updatedAt);
    console.log('[rn7-receipt] offline node: 노드 오프라인, the last read stands');
  }, 300_000);
});
