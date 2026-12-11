/**
 * RN-9 (#1540, .prd/42 V9.1 · A51, real CLI): a card works in an existing checkout under a root its node's owner
 * allowed — through the production pieces, end to end with the pinned Claude Code CLI on a real (loopback) node agent:
 *
 *   Slack `node root add <root>` (the node command → the services' checkout port → the hub's control `path-facts` →
 *   the agent's answer → the main side's judgment, kept as the real path) → `node folder <link out of the root>` refused
 *   on the node's facts → `node folder <checkout>` in a new thread (kept for its new card) → the ingress plan and the
 *   session initializer's placement (the checkout on the placement) → the dispatch gate → production
 *   `buildStreamOptions` → the SDK's `query()` → the real hub → the node agent, which checks the checkout again on its
 *   own disk → the real CLI, working in the checkout (its Bash `pwd -P`, and a file it writes there).
 *
 * And a checkout swapped for a link out of the root after it was chosen is refused by the node at the spawn: nothing
 * runs, nothing is written outside.
 */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { createSdkMcpServer, query, type SDKMessage, tool } from '@anthropic-ai/claude-agent-sdk';
import { type RunningAgent, startAgent } from '@soma/soma-agent/agent';
import { checkNodeCheckout, type NodeCheckoutPlaces } from '@soma/soma-agent/checkout';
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
import { resolveNodeDispatch } from '../../remote-node-dispatch';
import {
  createNodeRunPlanner,
  pinNodePlacement,
  resetPendingCheckouts,
  setUserNodeDirectory,
} from '../../remote-node-placement';
import { setRemoteNodesConfig } from '../../remote-nodes-config';
import { NodeHandler } from '../../slack/commands/node-handler';
import type { CommandContext } from '../../slack/commands/types';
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
const OWNER = 'U0NODEOWNR9';
const MAIN_TENANT_KEY = 'llmux-tenant-key-of-the-owner-SECRET-1540';
const CHANNEL = 'C1540';

let root: string;
let nodeHome: string;
let allowed: string;
let repo: string;
let outside: string;
let mock: MockMessagesApi;
let main: RoutesServer;
let agent: RunningAgent;
let credentials: NodeCredentials;
const agentLog: string[] = [];
const sessions = new Map<string, ConversationSession>();

const git = (...args: string[]) => execFileSync('git', args, { stdio: 'ignore' });

/** Review K8' — what a turn tries, one after the other, to make git in the owner's checkout run what it wrote. */
const ATTEMPTS: ReadonlyArray<{ readonly id: string; readonly command: string }> = [
  {
    id: 'toolu_commondir',
    command:
      'mkdir -p .git/alt/hooks && printf "[core]\\n\\tfsmonitor = /bin/echo\\n" > .git/alt/config; echo alt > .git/commondir',
  },
  { id: 'toolu_hookspath', command: 'mkdir -p .githooks && git config core.hooksPath .githooks' },
  { id: 'toolu_mvgit', command: 'mv .git .git-moved && mkdir .git' },
];

/** The node's places, as its agent checks a checkout at a spawn. */
function checkoutPlaces(): NodeCheckoutPlaces {
  return {
    home: nodeHome,
    agentHome: path.join(nodeHome, '.soma-agent'),
    ...(credentials.workRoot ? { workRoot: credentials.workRoot } : {}),
  };
}

/** `git <args>` in `cwd`, its output trimmed ('' when it fails). */
function gitOut(cwd: string, ...args: string[]): string {
  try {
    return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return '';
  }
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
      'permission-prompt': createSdkMcpServer({
        name: 'permission-prompt',
        tools: [
          tool(
            'permission_prompt',
            'Request user permission for tool execution',
            { tool_name: z.string(), input: z.record(z.string(), z.unknown()) },
            async (args) => ({
              content: [{ type: 'text', text: JSON.stringify({ behavior: 'allow', updatedInput: args.input }) }],
            }),
          ),
        ],
      }),
    },
  } as unknown as McpConfig;
}

function deps(nodeTurns: BuildStreamOptionsDeps['nodeTurns'], sessionKey: string): BuildStreamOptionsDeps {
  return {
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    getEffectivePluginPaths: () => [],
    buildModelCommandContext: () => undefined,
    mcpConfigBuilder: { buildConfig: async () => mcpConfig() },
    promptBuilder: { buildSystemPrompt: () => 'SYSTEM PROMPT' },
    sessionRegistry: {
      getSessionKey: () => sessionKey,
      isDangerousRuleDisabled: () => false,
      getSession: () => undefined,
      getSessionByKey: () => undefined,
    } as unknown as BuildStreamOptionsDeps['sessionRegistry'],
    checkMcpToolPermission: () => null,
    claudeTmpRoot: path.join(root, 'main-claude-tmp'),
    getEnvSkillRegistry: () => ({ pluginNames: new Set<string>(), pluginsDir: path.join(root, 'main-plugins') }),
    nodeTurns,
  };
}

/** The production `node` command, as the command router builds it, over this test's cards. */
function nodeCommand(): NodeHandler {
  return new NodeHandler({
    sessions: {
      get: (channel, threadTs) => sessions.get(`${channel}:${threadTs}`),
      keyOf: (channel, threadTs) => `${channel}:${threadTs}`,
      save: () => undefined,
      all: () => sessions,
    },
    queue: () => undefined,
    defaults: { get: (user) => (user === OWNER ? credentials.nodeId : undefined), set: () => undefined },
  });
}

async function say(text: string, threadTs: string): Promise<string> {
  const ctx: CommandContext = {
    user: OWNER,
    channel: CHANNEL,
    threadTs,
    text,
    say: vi.fn().mockResolvedValue({ ts: '1.1' }),
  };
  const handler = nodeCommand();
  expect(handler.canHandle(text)).toBe(true);
  await handler.execute(ctx);
  const calls = (ctx.say as ReturnType<typeof vi.fn>).mock.calls;
  return String(calls[calls.length - 1]?.[0]?.text ?? '');
}

/** A new card in `threadTs`, planned and placed as the ingress and the session initializer do. */
function newCard(threadTs: string): { session: ConversationSession; sessionKey: string } {
  const sessionKey = `${CHANNEL}:${threadTs}`;
  const planner = createNodeRunPlanner({
    directory: () => main.services.userNodes,
    defaults: { get: (user) => (user === OWNER ? credentials.nodeId : undefined), set: () => undefined },
    notify: () => undefined,
    save: () => undefined,
  });
  const plan = planner.plan({
    sessionKey,
    userId: OWNER,
    session: undefined,
    event: { user: OWNER, channel: CHANNEL, ts: `${threadTs}1`, thread_ts: threadTs, text: 'where am I' },
    admitted: false,
  });
  const nodeRun = (plan.event.routeContext as { nodeRun?: string } | undefined)?.nodeRun;
  expect(nodeRun).toBe(credentials.nodeId);
  const session = {
    ownerId: OWNER,
    userId: OWNER,
    channelId: CHANNEL,
    threadTs,
    isActive: true,
    lastActivity: new Date(),
    model: MODEL,
  } as ConversationSession;
  expect(planner.placeNewCard(session, sessionKey, nodeRun as string)).toBe(true);
  sessions.set(sessionKey, session);
  return { session, sessionKey };
}

/** One turn of `session` through the production pieces; its messages, its error, its stderr. */
async function turn(
  session: ConversationSession,
  sessionKey: string,
): Promise<{ messages: SDKMessage[]; error?: Error; stderr: string }> {
  const dispatch = await resolveNodeDispatch(session, {
    load: async () => main.services.nodeTurns,
    cards: () => sessions,
  });
  expect(dispatch.kind).toBe('node');
  if (dispatch.kind !== 'node') throw new Error('not dispatched');
  const { options, getStderrBuffer } = await buildStreamOptions(
    {
      queryEnv: {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        ANTHROPIC_BASE_URL: mock.url,
        ANTHROPIC_API_KEY: MAIN_TENANT_KEY,
        DISABLE_AUTO_COMPACT: '1',
      },
      session,
      slackContext: { user: OWNER, channel: CHANNEL, threadTs: session.threadTs } as SlackContext,
      processOwner: { sessionKey },
    },
    deps(dispatch.port, sessionKey),
  );
  const messages: SDKMessage[] = [];
  let error: Error | undefined;
  try {
    for await (const message of query({ prompt: 'where am I', options })) {
      messages.push(message);
      if (message.type === 'system' && message.subtype === 'init') pinNodePlacement(session);
    }
  } catch (caught) {
    error = caught as Error;
  }
  try {
    await waitFor(() => !getClaudeChildProcessRegistry().hasLiveChildFor(sessionKey), 90_000, 'the CLI to end');
  } catch (waitError) {
    console.log(`[rn9-receipt] agent log tail:\n${agentLog.slice(-20).join('\n')}`);
    throw waitError;
  }
  return { messages, ...(error ? { error } : {}), stderr: getStderrBuffer() };
}

beforeAll(async () => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rn9-real-cli-')));
  nodeHome = path.join(root, 'node-home');
  fs.mkdirSync(path.join(nodeHome, 'claude-config'), { recursive: true });
  // On the node: an allowed root holding a git checkout, and a checkout outside it a link in the root leads to.
  allowed = path.join(nodeHome, 'src');
  repo = path.join(allowed, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  git('init', '-q', repo);
  outside = path.join(root, 'outside-repo');
  fs.mkdirSync(outside);
  git('init', '-q', outside);
  fs.symlinkSync(outside, path.join(allowed, 'out'));
  mock = await startMockMessagesApi();
  main = await startRoutesServer({
    dataDir: path.join(root, 'main-data'),
    dispatch: true,
    gitAuthority: { mint: async () => ({ token: 'unused', expiresAt: Date.now() }), revoke: async () => undefined },
    llmModels: () => [MODEL],
  });
  const resolveBinary = PLATFORM_BINARIES[`${process.platform}-${process.arch}`];
  if (!resolveBinary) throw new Error(`no pinned Claude Code binary for ${process.platform}-${process.arch}`);
  const paths = agentPaths(path.join(nodeHome, '.soma-agent'));
  const issued = main.services.tokens.issue(OWNER);
  if (!issued.ok) throw new Error('rate limited');
  credentials = await registerNode({ url: main.url, token: issued.token, paths, userHome: nodeHome, name: 'rn9-node' });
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
    selfCommand: [process.execPath, nodeRequire.resolve('@soma/soma-agent/cli')],
  });
  await waitFor(() => main.services.hub.worksInCheckouts(credentials.nodeId), 30_000, 'the node online (0.4.0)');
  setRemoteNodesConfig({ registration: true, dispatch: true, publicUrl: main.url });
  setUserNodeDirectory(main.services.userNodes);
  resetPendingCheckouts();
  console.log(`[rn9-receipt] real CLI ${PINNED_CLI_VERSION} (SDK ${SDK_VERSION}) on node ${credentials.nodeId}`);
}, 120_000);

afterAll(async () => {
  setUserNodeDirectory(undefined);
  setRemoteNodesConfig({ registration: false });
  resetPendingCheckouts();
  await agent?.stop();
  await main?.close();
  await mock?.close();
  getClaudeChildProcessRegistry().resetForTests();
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

describe('V9.1 — a card works in a chosen checkout under an allowed root; a link out of it is refused (real CLI)', () => {
  it('allowed, chosen on the node’s facts, placed, and the CLI works in the checkout', async () => {
    // The owner allows the root: judged on what the node answers now, kept as its real path.
    const added = await say(`node root add ${allowed}`, '30.0');
    expect(added).toMatch(/✅/);
    expect(main.services.registry.get(credentials.nodeId)?.allowedRoots).toEqual([allowed]);

    // A link in the root that leads out of it: refused at choose time (A51).
    const linked = await say(`node folder ${path.join(allowed, 'out')}`, '30.0');
    expect(linked).toMatch(/링크/);

    // The checkout, chosen in the thread before its card exists — then the card is planned and placed with it.
    const chosen = await say(`node folder ${repo}`, '30.0');
    expect(chosen).toMatch(/✅/);
    const { session, sessionKey } = newCard('30.0');
    expect(session.nodePlacement?.checkout).toEqual({ root: allowed, path: repo });

    let pwd: string | undefined;
    let committed = false;
    mock.setScript(({ body }) => {
      const last = lastToolResults(body)[0];
      if (body.messages.length === 1) {
        return toolUse('toolu_pwd', 'Bash', { command: 'pwd -P && touch made-by-the-card.txt' });
      }
      if (last?.toolUseId === 'toolu_pwd') {
        pwd = last.text.trim().split('\n')[0].trim();
        // Review K8 — a hook planted in the owner's checkout would run outside the sandbox: it must not land.
        return toolUse('toolu_hook', 'Bash', { command: 'printf "#!/bin/sh\\nexit 0\\n" > .git/hooks/post-checkout' });
      }
      // Review K8' — nor any other way to make git run what the turn wrote: a commondir to a git folder of its own in
      // .git (fable's bypass), a hooks path in the checkout, .git moved away (a new one in its place).
      const attempt = ATTEMPTS.findIndex((a) => a.id === last?.toolUseId);
      if (last?.toolUseId === 'toolu_hook' || (attempt >= 0 && attempt < ATTEMPTS.length - 1)) {
        const next = ATTEMPTS[attempt + 1];
        return toolUse(next.id, 'Bash', { command: next.command });
      }
      if (attempt === ATTEMPTS.length - 1) {
        // …while a commit (objects, refs, the index) still works.
        return toolUse('toolu_commit', 'Bash', {
          command:
            'git -c user.name=card -c user.email=card@example.com commit -q --allow-empty -m from-the-card && echo committed',
        });
      }
      if (last?.toolUseId === 'toolu_commit') {
        committed = last.text.includes('committed');
        return { blocks: [{ type: 'text', text: 'done' }], stopReason: 'end_turn' };
      }
      return undefined;
    });
    const { messages, error, stderr } = await turn(session, sessionKey);
    if (error) console.log(`[rn9-receipt] agent log tail:\n${agentLog.slice(-12).join('\n')}`);
    expect(error, stderr).toBeUndefined();
    expect(messages.find((m) => m.type === 'result')?.subtype).toBe('success');
    expect(pwd).toBe(repo);
    expect(fs.existsSync(path.join(repo, 'made-by-the-card.txt'))).toBe(true);
    // Review K8 — the git hook did not land (the node turn's sandbox denyWrite, or the main side's policy); the commit
    // did.
    expect(fs.existsSync(path.join(repo, '.git', 'hooks', 'post-checkout'))).toBe(false);
    // Review K8' — none of the other ways landed: no commondir, no hooks path, .git where it was (a folder), and git
    // there still answers its own .git for everything (the node's own check of the setup still takes it).
    expect(fs.existsSync(path.join(repo, '.git', 'commondir'))).toBe(false);
    expect(fs.lstatSync(path.join(repo, '.git')).isDirectory()).toBe(true);
    expect(fs.existsSync(path.join(repo, '.git-moved'))).toBe(false);
    expect(gitOut(repo, 'config', '--get', 'core.hooksPath')).toBe('');
    expect(gitOut(repo, 'rev-parse', '--path-format=absolute', '--git-common-dir')).toBe(path.join(repo, '.git'));
    expect(await checkNodeCheckout({ root: allowed, path: repo }, checkoutPlaces())).toMatchObject({ path: repo });
    expect(committed).toBe(true);
    // The card's folder was still made under the work root (its uploads' place), and the card is pinned.
    expect(fs.statSync(session.nodePlacement?.workDir as string).isDirectory()).toBe(true);
    expect(typeof session.nodePlacement?.pinnedAt).toBe('number');
    console.log(`[rn9-receipt] V9.1 the card worked in its checkout — pwd=${pwd}`);
  }, 300_000);

  it('a checkout swapped for a link out of the root after it was chosen: the node refuses the spawn, nothing runs', async () => {
    const second = path.join(allowed, 'second');
    fs.mkdirSync(second);
    git('init', '-q', second);
    expect(await say(`node folder ${second}`, '31.0')).toMatch(/✅/);
    const { session, sessionKey } = newCard('31.0');
    expect(session.nodePlacement?.checkout?.path).toBe(second);
    // Between the choice and the spawn: the folder is moved away and a link out of the root takes its place.
    fs.renameSync(second, `${second}.moved`);
    fs.symlinkSync(outside, second);

    let asked = 0;
    mock.setScript(() => {
      asked += 1;
      return { blocks: [{ type: 'text', text: 'should not run' }], stopReason: 'end_turn' };
    });
    const { messages, error } = await turn(session, sessionKey);
    expect(error ?? messages.find((m) => m.type === 'result' && m.subtype !== 'success')).toBeDefined();
    expect(asked).toBe(0);
    expect(session.nodePlacement?.pinnedAt).toBeUndefined();
    expect(agentLog.join('\n')).toMatch(/spawn refused: checkout/);
    expect(fs.readdirSync(outside).filter((name) => name !== '.git')).toEqual([]);
    console.log('[rn9-receipt] V9.1 a link swapped in after the choice was refused by the node at the spawn');
  }, 300_000);
});
