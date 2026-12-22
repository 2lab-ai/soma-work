/**
 * RN-3 (#1535, .prd/42 §9 V3.2, real CLI): a person whose default run location is their own (loopback) node starts a
 * new card there from its first turn — through the production pieces, end to end with the pinned Claude Code CLI:
 *
 *   the ingress plan (`createNodeRunPlanner().plan` — the default node, online: `routeContext.nodeRun`, outside the
 *   limit) → the session initializer's step (`placeNewCard` — the owner's own card on the owner's own node, the card's
 *   folder under the node's work root) → the dispatch gate (`resolveNodeDispatch` — the owner's own placement, both
 *   switches on: the services' port) → production `buildStreamOptions` → the SDK's `query()` → the real hub and routes
 *   → the RN-2a node agent → the real CLI on the node.
 *
 * The first turn's Bash `pwd` answers the card's folder on the node (made there; nothing of it on the main side), and
 * the CLI's first open pins the card to the node (R17).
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
import { resolveNodeDispatch } from '../../remote-node-dispatch';
import {
  bindPendingPlacementRepo,
  createNodeRunPlanner,
  type PlacementRepoSource,
  pinNodePlacement,
  setUserNodeDirectory,
} from '../../remote-node-placement';
import { setRemoteNodesConfig } from '../../remote-nodes-config';
import type { ConversationSession } from '../../types';
import { CARD_GIT_SCRIPT, withoutXcrunCacheNoise } from '../__fixtures__/card-git-script';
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
const MAIN_TENANT_KEY = 'llmux-tenant-key-of-the-owner-SECRET-1535';
const SESSION_KEY = 'C1535:20.0';
/** #1646 — the token the main side's (fake) GitHub App mints for the card's repository. */
const M1_GIT_TOKEN = 'ghs_m1_node_card_token_0123456789abcdef';

let root: string;
let nodeHome: string;
let mock: MockMessagesApi;
let main: RoutesServer;
let agent: RunningAgent;
let credentials: NodeCredentials;
const agentLog: string[] = [];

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

function deps(nodeTurns: BuildStreamOptionsDeps['nodeTurns']): BuildStreamOptionsDeps {
  return {
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    getEffectivePluginPaths: () => [],
    buildModelCommandContext: () => undefined,
    mcpConfigBuilder: { buildConfig: async () => mcpConfig() },
    promptBuilder: { buildSystemPrompt: () => 'SYSTEM PROMPT' },
    sessionRegistry: {
      getSessionKey: () => SESSION_KEY,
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

beforeAll(async () => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rn3-real-cli-')));
  nodeHome = path.join(root, 'node-home');
  fs.mkdirSync(path.join(nodeHome, 'claude-config'), { recursive: true });
  mock = await startMockMessagesApi();
  main = await startRoutesServer({
    dataDir: path.join(root, 'main-data'),
    dispatch: true,
    gitAuthority: {
      mint: async () => ({ token: M1_GIT_TOKEN, expiresAt: Date.now() + 3_600_000 }),
      revoke: async () => undefined,
    },
    llmModels: () => [MODEL],
  });
  const resolveBinary = PLATFORM_BINARIES[`${process.platform}-${process.arch}`];
  if (!resolveBinary) throw new Error(`no pinned Claude Code binary for ${process.platform}-${process.arch}`);
  const paths = agentPaths(path.join(nodeHome, '.soma-agent'));
  const issued = main.services.tokens.issue(OWNER);
  if (!issued.ok) throw new Error('rate limited');
  credentials = await registerNode({ url: main.url, token: issued.token, paths, userHome: nodeHome, name: 'rn3-node' });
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
  await waitFor(() => main.services.hub.isOnline(credentials.nodeId), 30_000, 'the node online');
  // Both switches on, and the daemon's node directory installed (what `src/index.ts` does at boot).
  setRemoteNodesConfig({ registration: true, dispatch: true, publicUrl: main.url });
  setUserNodeDirectory(main.services.userNodes);
  console.log(`[rn3-receipt] real CLI ${PINNED_CLI_VERSION} (SDK ${SDK_VERSION}) on node ${credentials.nodeId}`);
}, 120_000);

afterAll(async () => {
  setUserNodeDirectory(undefined);
  setRemoteNodesConfig({ registration: false });
  await agent?.stop();
  await main?.close();
  await mock?.close();
  getClaudeChildProcessRegistry().resetForTests();
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

describe('V3.2 — the default run location is my node: a new card runs there from its first turn (real CLI)', () => {
  it('planned at the gate, placed before the first turn, dispatched to the node, pinned by the CLI’s first open', async () => {
    const notices: string[] = [];
    const planner = createNodeRunPlanner({
      directory: () => main.services.userNodes,
      defaults: { get: (user) => (user === OWNER ? credentials.nodeId : undefined), set: () => undefined },
      notify: (_c, _t, text) => notices.push(text),
      save: () => undefined,
    });
    // The ingress gate: a new card (no session yet) of a person whose default is their online node.
    const plan = planner.plan({
      sessionKey: SESSION_KEY,
      userId: OWNER,
      session: undefined,
      event: { user: OWNER, channel: 'C1535', ts: '20.01', thread_ts: '20.0', text: 'where am I' },
      admitted: false,
    });
    expect(plan.offLimit).toBe(true);
    const nodeRun = (plan.event.routeContext as { nodeRun?: string } | undefined)?.nodeRun;
    expect(nodeRun).toBe(credentials.nodeId);

    // The session initializer's step before the first turn.
    const session = {
      ownerId: OWNER,
      userId: OWNER,
      channelId: 'C1535',
      threadTs: '20.0',
      isActive: true,
      lastActivity: new Date(),
      model: MODEL,
    } as ConversationSession;
    expect(planner.placeNewCard(session, SESSION_KEY, nodeRun as string)).toBe(true);
    const placement = session.nodePlacement;
    expect(placement).toMatchObject({ nodeId: credentials.nodeId, placedBy: OWNER });
    expect(placement?.workDir.startsWith(`${credentials.workRoot}/`)).toBe(true);
    expect(fs.existsSync(placement?.workDir as string)).toBe(false);

    // The dispatch gate: the owner's own placement, both switches on → the services' port.
    const dispatch = await resolveNodeDispatch(session, { load: async () => main.services.nodeTurns });
    expect(dispatch.kind).toBe('node');
    if (dispatch.kind !== 'node') return;

    let pwd: string | undefined;
    mock.setScript(({ body }) => {
      const last = lastToolResults(body)[0];
      if (body.messages.length === 1) return toolUse('toolu_pwd', 'Bash', { command: 'pwd -P' });
      if (last?.toolUseId === 'toolu_pwd') {
        pwd = last.text.trim().split('\n')[0].trim();
        return { blocks: [{ type: 'text', text: 'done' }], stopReason: 'end_turn' };
      }
      return undefined;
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
        slackContext: { user: OWNER, channel: 'C1535', threadTs: '20.0' } as SlackContext,
        processOwner: { sessionKey: SESSION_KEY },
      },
      deps(dispatch.port),
    );
    const messages: SDKMessage[] = [];
    let error: Error | undefined;
    try {
      for await (const message of query({ prompt: 'where am I', options })) {
        messages.push(message);
        // As the Claude handler does on the CLI's first open of a node turn.
        if (message.type === 'system' && message.subtype === 'init') pinNodePlacement(session);
      }
    } catch (caught) {
      error = caught as Error;
    }
    try {
      await waitFor(() => !getClaudeChildProcessRegistry().hasLiveChildFor(SESSION_KEY), 90_000, 'the CLI to end');
    } catch (waitError) {
      console.log(`[rn3-receipt] agent log tail:\n${agentLog.slice(-20).join('\n')}`);
      throw waitError;
    }
    expect(error, getStderrBuffer()).toBeUndefined();
    expect(messages.find((m) => m.type === 'result')?.subtype).toBe('success');
    // The first turn ran on the node, in the card's folder the node made under its work root.
    const folder = fs.realpathSync(placement?.workDir as string);
    expect(pwd).toBe(folder);
    expect(folder.startsWith(fs.realpathSync(credentials.workRoot))).toBe(true);
    expect(typeof session.nodePlacement?.pinnedAt).toBe('number');
    expect(notices).toEqual([]);
    console.log(`[rn3-receipt] V3.2 default node: first turn on the node — pwd=${pwd}, pinned`);
  }, 300_000);

  it('M1 A42 (#1646 · #1647): a card placed by `node default` in a channel mapped to a repository gets that repository’s token and clones, commits and pushes in its folder', async () => {
    const sessionKey = 'C1646:30.0';
    // The channel registry: this channel is mapped to one repository; the binding goes to the audit ledger first.
    const repoSource: PlacementRepoSource = {
      channelRepos: (channelId) => (channelId === 'C1646' ? ['owner/m1-repo'] : undefined),
      record: (binding) => main.services.audit({ action: 'card.repo', ...binding }),
    };
    const planner = createNodeRunPlanner({
      directory: () => main.services.userNodes,
      defaults: { get: (user) => (user === OWNER ? credentials.nodeId : undefined), set: () => undefined },
      notify: () => undefined,
      save: () => undefined,
      repoSource,
    });
    const session = {
      ownerId: OWNER,
      userId: OWNER,
      channelId: 'C1646',
      threadTs: '30.0',
      isActive: true,
      lastActivity: new Date(),
      model: MODEL,
    } as ConversationSession;
    expect(planner.placeNewCard(session, sessionKey, credentials.nodeId)).toBe(true);
    // Review round 3 of #1648 (Y2) — bound at the card's first node turn (as `ClaudeHandler` does before the options),
    // and used only once saved.
    expect(session.nodePlacement).toMatchObject({ nodeId: credentials.nodeId, repoPending: true, placedBy: OWNER });
    expect(bindPendingPlacementRepo(session, sessionKey, () => undefined, repoSource)).toBe(true);
    expect(session.nodePlacement).toMatchObject({ nodeId: credentials.nodeId, repo: 'owner/m1-repo', placedBy: OWNER });
    expect(session.nodePlacement?.repoPending).toBeUndefined();
    const dispatch = await resolveNodeDispatch(session, { load: async () => main.services.nodeTurns });
    expect(dispatch.kind).toBe('node');
    if (dispatch.kind !== 'node') return;

    // One Bash in the card's folder: the node's git asks the main side for the card's repository (#1646), then a bare
    // remote, a clone, a commit and a push there (#1647 — the node's git wrapper keeps the git folder inside the clone).
    const command = [
      "printf 'protocol=https\\nhost=github.com\\npath=owner/m1-repo.git\\n\\n' | git credential fill | sed -n 's/^password=/token=/p'",
      CARD_GIT_SCRIPT,
    ].join('\n');
    let output: string | undefined;
    mock.setScript(({ body }) => {
      const last = lastToolResults(body)[0];
      if (body.messages.length === 1) return toolUse('toolu_git', 'Bash', { command });
      if (last?.toolUseId === 'toolu_git') {
        output = last.text;
        return { blocks: [{ type: 'text', text: 'done' }], stopReason: 'end_turn' };
      }
      return undefined;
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
        slackContext: { user: OWNER, channel: 'C1646', threadTs: '30.0' } as SlackContext,
        processOwner: { sessionKey },
      },
      deps(dispatch.port),
    );
    const messages: SDKMessage[] = [];
    let error: Error | undefined;
    try {
      for await (const message of query({ prompt: 'clone, commit and push', options })) messages.push(message);
    } catch (caught) {
      error = caught as Error;
    }
    await waitFor(() => !getClaudeChildProcessRegistry().hasLiveChildFor(sessionKey), 90_000, 'the CLI to end');
    expect(error, getStderrBuffer()).toBeUndefined();
    expect(messages.find((m) => m.type === 'result')?.subtype).toBe('success');
    expect(output, 'the Bash tool ran').toBeDefined();
    expect(output).toContain(`token=${M1_GIT_TOKEN}`);
    // Without the xcrun cache lines macOS's /usr/bin/git shim prints under CLI 2.1.354's sandbox (it may not write its
    // cache in the per-user temp folder; git still runs) — only those lines; any other denial still fails here.
    expect(withoutXcrunCacheNoise(output)).not.toMatch(/Operation not permitted|could not lock config|cannot copy/);
    expect(output).toMatch(/pushed=[0-9a-f]{40}/);
    const folder = fs.realpathSync(session.nodePlacement?.workDir as string);
    const gitdir = /gitdir=(\S+)/.exec(output ?? '')?.[1] ?? '';
    expect(gitdir.startsWith(`${folder}/m1/.git-dir-`), gitdir).toBe(true);
    expect(output).toContain(`dotgitdir=${folder}/dot/.git-dir-`);
    console.log(`[rn3-receipt] M1 A42 on the node: ${output?.trim().replace(/\n/g, ' | ')}`);
  }, 300_000);
});
