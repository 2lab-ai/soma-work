/**
 * RN-8 gate (#1539, .prd/42 §9 — V8.1, the mirror half of A50): a node card's conversation is mirrored on the main host
 * with the pinned CLI, end to end — production `buildStreamOptions` (the node branch) → the Agent SDK's `query()` here →
 * the node-turn port → the real hub and routes → the node agent (this process, its own home and CLI config folder) →
 * the pinned Claude Code CLI → back. Only the model is stood in.
 *
 * - After a turn, the main side's copy is proven and byte for byte the session file the CLI wrote on the node; the
 *   readers read it (the node card's transcript source is the mirror).
 * - The next turn resumes the same session on the node (the CLI keeps its session id): the node goes on from what the
 *   main side holds, and the copy is proven again, byte for byte.
 * - While a turn runs — and so after a main restart in the middle of one — the copy is not proven: nothing reads it.
 */
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { query, type SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { findTranscriptPath } from '@soma/slack/pipeline/transcript-sanitizer';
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
import { readCardTranscript, setNodeCardMirror, transcriptSourceOf } from '../../remote-node-transcripts';
import { readTranscriptText } from '../../session/context-rollback';
import type { ConversationSession } from '../../types';
import { type RoutesServer, startRoutesServer } from '../__fixtures__/routes-server';
import { type ConversationMirror, createConversationMirror } from '../conversation-mirror';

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
const OWNER = 'U0NODEOWNR8';
const TENANT_KEY = 'llmux-tenant-key-of-the-owner-1539';

let root: string;
let nodeHome: string;
let nodeConfigDir: string;
let dataDir: string;
let mock: MockMessagesApi;
let main: RoutesServer;
let agent: RunningAgent;
let credentials: NodeCredentials;
let mirror: ConversationMirror;
const agentLog: string[] = [];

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
      getSessionKey: () => 'work:C1539:1.1',
      isDangerousRuleDisabled: () => false,
      getSession: () => undefined,
      getSessionByKey: () => undefined,
    } as unknown as BuildStreamOptionsDeps['sessionRegistry'],
    checkMcpToolPermission: () => null,
    claudeTmpRoot: path.join(root, 'main-claude-tmp'),
    nodeTurns: main.services.nodeTurns,
  };
}

interface Card {
  readonly session: ConversationSession;
  readonly sessionKey: string;
  readonly workDir: string;
}

function testCard(n: number): Card {
  const workDir = path.join(credentials.workRoot, `card-${n}`);
  const session = {
    ownerId: OWNER,
    userId: OWNER,
    channelId: 'C1539',
    threadTs: `1.${n}`,
    isActive: true,
    lastActivity: new Date(),
    model: MODEL,
    nodePlacement: { nodeId: credentials.nodeId, workDir },
  } as ConversationSession;
  return { session, sessionKey: `work:C1539:1.${n}`, workDir };
}

/** One turn of `card` through the production options builder and the real SDK, to its end on the node. */
async function runTurn(card: Card, prompt: string): Promise<{ messages: SDKMessage[]; error?: Error; stderr: string }> {
  const slackContext = { user: OWNER, channel: 'C1539', threadTs: card.session.threadTs } as SlackContext;
  const { options, getStderrBuffer } = await buildStreamOptions(
    {
      queryEnv: {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        ANTHROPIC_BASE_URL: mock.url,
        ANTHROPIC_API_KEY: TENANT_KEY,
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
  } catch (caught) {
    console.log(`[rn8-receipt] agent log tail:\n${agentLog.slice(-20).join('\n')}`);
    throw caught;
  }
  return { messages, error, stderr: getStderrBuffer() };
}

/** The CLI's own session file on the node. */
function nodeTranscript(sessionId: string): Buffer {
  const file = findTranscriptPath(sessionId, nodeConfigDir);
  if (!file) throw new Error(`no transcript of ${sessionId} on the node`);
  return fs.readFileSync(file);
}

beforeAll(async () => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rn8-real-cli-')));
  nodeHome = path.join(root, 'node-home');
  fs.mkdirSync(nodeHome);
  nodeConfigDir = path.join(nodeHome, 'claude-config');
  fs.mkdirSync(nodeConfigDir);
  dataDir = path.join(root, 'main-data');
  mock = await startMockMessagesApi();
  main = await startRoutesServer({
    dataDir,
    gitAuthority: { mint: vi.fn(), revoke: vi.fn(async () => undefined) } as never,
    llmModels: () => [MODEL],
    dispatch: true,
  });
  // Both switches on: the mirror is installed before any turn (as the daemon does at boot).
  const installed = await main.services.conversationMirror();
  if (!installed) throw new Error('the mirror did not load with both switches on');
  mirror = installed;
  setNodeCardMirror(mirror);

  const resolveBinary = PLATFORM_BINARIES[`${process.platform}-${process.arch}`];
  if (!resolveBinary) throw new Error(`no pinned Claude Code binary for ${process.platform}-${process.arch}`);
  const paths = agentPaths(path.join(nodeHome, '.soma-agent'));
  const issued = main.services.tokens.issue(OWNER);
  if (!issued.ok) throw new Error('rate limited');
  credentials = await registerNode({ url: main.url, token: issued.token, paths, userHome: nodeHome, name: 'rn8-node' });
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
  console.log(`[rn8-receipt] real CLI ${PINNED_CLI_VERSION} (SDK ${SDK_VERSION}) on node ${credentials.nodeId}`);
}, 120_000);

afterEach(() => {
  expect(mock.unexpected, 'the mock Messages API got a request it was not scripted for').toEqual([]);
  mock.unexpected.length = 0;
});

afterAll(async () => {
  setNodeCardMirror(undefined);
  await agent?.stop();
  await main?.close();
  await mock?.close();
  getClaudeChildProcessRegistry().resetForTests();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('a node card’s conversation mirrored on the main host (RN-8 gate, real CLI)', () => {
  it('V8.1 — after each turn the copy is proven and byte for byte the node’s; the next turn resumes it and goes on', async () => {
    const card = testCard(1);
    mock.setScript(({ body }) => {
      const results = lastToolResults(body);
      if (body.messages.length === 1) return toolUse('toolu_one', 'Bash', { command: 'echo first > first.txt' });
      if (results[0]?.toolUseId === 'toolu_one') return text('first turn done');
      if (results[0]?.toolUseId === 'toolu_two') return text('second turn done');
      if (body.messages.length > 1 && !results.length) return toolUse('toolu_two', 'Bash', { command: 'echo two' });
      return undefined;
    });
    const first = await runTurn(card, 'first');
    expect(first.error, first.stderr).toBeUndefined();
    const sid = card.session.sessionId as string;
    expect(sid).toMatch(/^[0-9a-f-]{36}$/);
    await waitFor(() => mirror.proven(credentials.nodeId, sid).complete, 30_000, 'the first turn’s mirror proven');
    const proof = mirror.proven(credentials.nodeId, sid);
    if (!proof.complete) throw new Error(proof.reason);
    const copy = fs.readFileSync(findTranscriptPath(sid, proof.configDir) as string);
    expect(copy.equals(nodeTranscript(sid)), 'the copy is byte for byte the node’s').toBe(true);
    expect(copy.toString()).toContain('first turn done');
    // The readers read it: the card's transcript source is the mirror, and the text is the node's.
    expect(transcriptSourceOf(card.session)).toMatchObject({ kind: 'mirror', configDir: proof.configDir });
    expect(readCardTranscript(card.session, readTranscriptText)).toBe(nodeTranscript(sid).toString());
    const firstSize = copy.length;

    const second = await runTurn(card, 'second');
    expect(second.error, second.stderr).toBeUndefined();
    // The CLI resumed the same session in place (no fork): the same file grew.
    expect(card.session.sessionId).toBe(sid);
    await waitFor(() => mirror.proven(credentials.nodeId, sid).complete, 30_000, 'the second turn’s mirror proven');
    const again = fs.readFileSync(findTranscriptPath(sid, proof.configDir) as string);
    expect(again.length).toBeGreaterThan(firstSize);
    expect(again.equals(nodeTranscript(sid)), 'the copy is byte for byte the node’s after the resume').toBe(true);
    expect(again.toString()).toContain('second turn done');
    console.log(`[rn8-receipt] session ${sid}: ${firstSize} → ${again.length} bytes mirrored, proven after each turn`);
  }, 240_000);

  it('A50 — while a turn runs (a main restart in the middle sees the same) the copy is not proven: nothing reads it', async () => {
    const card = testCard(2);
    fs.mkdirSync(card.workDir, { recursive: true });
    // The turn's command waits on a file the test writes: the turn is held open while the test looks.
    const gate = path.join(card.workDir, 'go');
    fs.writeFileSync(
      path.join(card.workDir, 'hold.sh'),
      `i=0; while [ ! -f go ] && [ $i -lt 600 ]; do sleep 0.1; i=$((i+1)); done; echo released\n`,
    );
    mock.setScript(({ body }) => {
      const results = lastToolResults(body);
      if (body.messages.length === 1) return toolUse('toolu_hold', 'Bash', { command: 'sh hold.sh' });
      if (results[0]?.toolUseId === 'toolu_hold') return text('held turn done');
      return undefined;
    });
    const callsBefore = mock.requests.length;
    const running = runTurn(card, 'hold');
    const sid = await waitFor(() => card.session.sessionId, 60_000, 'the session id');
    // The model asked for the held command: the turn is in the middle of it.
    await waitFor(() => mock.requests.length > callsBefore, 60_000, 'the turn’s first model call');
    // The turn is running: not proven here — and not by a fresh process reading the disk (a main restart).
    expect(mirror.proven(credentials.nodeId, sid)).toMatchObject({ complete: false });
    const restarted = createConversationMirror({ dataDir });
    expect(restarted.proven(credentials.nodeId, sid)).toMatchObject({ complete: false, reason: expect.any(String) });
    expect(transcriptSourceOf(card.session)).toMatchObject({ kind: 'unavailable' });
    expect(readCardTranscript(card.session, readTranscriptText)).toBeUndefined();
    fs.writeFileSync(gate, '');
    const run = await running;
    expect(run.error, run.stderr).toBeUndefined();
    await waitFor(() => mirror.proven(credentials.nodeId, sid).complete, 30_000, 'the mirror proven after the turn');
    const proof = mirror.proven(credentials.nodeId, sid);
    if (!proof.complete) throw new Error(proof.reason);
    expect(fs.readFileSync(findTranscriptPath(sid, proof.configDir) as string).equals(nodeTranscript(sid))).toBe(true);
  }, 240_000);
});
