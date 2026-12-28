/**
 * RN-6 gate (#1537, .prd/42 §9 V6.1, real CLI): two cards placed on one node run at once with the pinned Claude Code
 * CLI, each turn's Bash holding a `sleep` (through a script in the card's folder: the CLI's Bash tool refuses a command
 * that starts with a long foreground `sleep` — "Blocked: sleep 25 followed by: …" — so the command names no `sleep`). Through the main side's node process host (`services.nodeProcesses` — the
 * dashboard's node source: `rpc` `processes` / `process-control` on each turn's own connection) to the RN-2a node
 * agent, which samples its turn's CLI tree with the shared sampler and signals on the node:
 *
 * - each card's tree is its own (its CLI, the Bash under it, the `sleep`), and the node is named as registered;
 * - pausing card A's `sleep` stops that process only (the real `ps` says `T`), card B's keeps running; resuming
 *   continues it;
 * - a start time that is not the process's, or a pid of the other card's tree asked for through this one: refused
 *   (`stale` / `not-found`) and no signal (the state does not move).
 */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { createSdkMcpServer, query, type SDKMessage, tool } from '@anthropic-ai/claude-agent-sdk';
import type { ProcessSample } from '@soma/common/process-sampler/types';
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
  contentText,
  lastToolResults,
  type MockMessagesApi,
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
const OWNER = 'U0NODEOWNR6';
const MAIN_TENANT_KEY = 'llmux-tenant-key-of-the-owner-SECRET-1537';
/** Long enough for the checks below; the turns end on their own once it is over. */
const SLEEP_SECONDS = 25;

let root: string;
let nodeHome: string;
let mock: MockMessagesApi;
let main: RoutesServer;
let agent: RunningAgent;
let credentials: NodeCredentials;
const agentLog: string[] = [];

async function waitFor<T>(
  probe: () => T | undefined | false | Promise<T | undefined | false>,
  ms: number,
  what: string,
) {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await probe();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out after ${ms} ms waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

/** The real `ps` state letters of a pid on this machine (the node is this machine). */
function stat(pid: number): string {
  try {
    return execFileSync('ps', ['-o', 'stat=', '-p', String(pid)], {
      encoding: 'utf8',
      env: { LC_ALL: 'C', PATH: '/bin:/usr/bin' },
    }).trim();
  } catch {
    return '';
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

function deps(sessionKey: string): BuildStreamOptionsDeps {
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
    // What the dispatch gate hands the builder once the switches are on and the placement is the owner's.
    nodeTurns: main.services.nodeTurns,
  };
}

interface Card {
  readonly name: 'A' | 'B';
  readonly session: ConversationSession;
  readonly sessionKey: string;
}

function placedCard(name: 'A' | 'B'): Card {
  const folder = path.join(credentials.workRoot, `card-${name}`);
  fs.mkdirSync(folder, { recursive: true });
  // What the turn's Bash runs: a `sleep` the node's tree shows by name, held by a script the CLI does not read as one.
  fs.writeFileSync(path.join(folder, 'hold.sh'), `sleep ${SLEEP_SECONDS}\n`);
  const session = {
    ownerId: OWNER,
    userId: OWNER,
    channelId: 'C1537',
    threadTs: `6.${name}`,
    isActive: true,
    lastActivity: new Date(),
    model: MODEL,
    nodePlacement: { nodeId: credentials.nodeId, workDir: folder, placedBy: OWNER },
  } as ConversationSession;
  return { name, session, sessionKey: `work:C1537:6.${name}` };
}

async function runTurn(card: Card): Promise<{ messages: SDKMessage[]; error?: Error; stderr: () => string }> {
  const { options, getStderrBuffer } = await buildStreamOptions(
    {
      queryEnv: {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        ANTHROPIC_BASE_URL: mock.url,
        ANTHROPIC_API_KEY: MAIN_TENANT_KEY,
        DISABLE_AUTO_COMPACT: '1',
      },
      session: card.session,
      slackContext: { user: OWNER, channel: 'C1537', threadTs: card.session.threadTs } as SlackContext,
      processOwner: { sessionKey: card.sessionKey },
    },
    deps(card.sessionKey),
  );
  const messages: SDKMessage[] = [];
  try {
    for await (const message of query({ prompt: `card ${card.name}: hold a sleep`, options })) messages.push(message);
    return { messages, stderr: getStderrBuffer };
  } catch (caught) {
    return { messages, error: caught as Error, stderr: getStderrBuffer };
  }
}

beforeAll(async () => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rn6-real-cli-')));
  nodeHome = path.join(root, 'node-home');
  fs.mkdirSync(path.join(nodeHome, 'claude-config'), { recursive: true });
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
  credentials = await registerNode({ url: main.url, token: issued.token, paths, userHome: nodeHome, name: 'rn6-node' });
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
  console.log(`[rn6-receipt] real CLI ${PINNED_CLI_VERSION} (SDK ${SDK_VERSION}) on node ${credentials.nodeId}`);
}, 120_000);

afterAll(async () => {
  await agent?.stop();
  await main?.close();
  await mock?.close();
  getClaudeChildProcessRegistry().resetForTests();
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

describe('V6.1 — of two node cards, only the chosen card’s tree is paused and resumed (real CLI)', () => {
  it('pause and resume reach the chosen card’s process on the node only; a wrong identity sends no signal', async () => {
    const a = placedCard('A');
    const b = placedCard('B');
    /** Each card's Bash result as the CLI reported it (its next request): the turn's `sleep` is over by then. */
    const toolResults = new Map<'a' | 'b', { isError: boolean; text: string }>();
    mock.setScript(({ body }) => {
      const first = contentText(body.messages[0]?.content);
      const card = first.includes('card A') ? 'a' : first.includes('card B') ? 'b' : undefined;
      if (!card) return undefined;
      if (body.messages.length === 1) {
        return {
          blocks: [
            {
              type: 'tool_use',
              id: `toolu_sleep_${card}`,
              name: 'Bash',
              input: { command: `sh ./hold.sh && echo slept-${card}`, timeout: 120_000 },
            },
          ],
          stopReason: 'tool_use',
        };
      }
      const last = lastToolResults(body)[0];
      if (last?.toolUseId === `toolu_sleep_${card}`) {
        toolResults.set(card, { isError: last.isError, text: last.text });
        return { blocks: [{ type: 'text', text: 'done' }], stopReason: 'end_turn' };
      }
      return undefined;
    });

    /** Each card's turn once it settled: a turn over before its sleep was seen fails the wait at once. */
    const settled = new Map<string, Awaited<ReturnType<typeof runTurn>>>();
    const turns = [a, b].map((card) =>
      runTurn(card).then((turn) => {
        settled.set(card.name, turn);
        return turn;
      }),
    );
    /** Every pid this test asked to pause: continued below whatever the checks found. */
    const touched = new Set<number>();
    let failure: unknown;
    const host = await main.services.nodeProcesses();
    // Both switches are on for this host (`dispatch: true`): the node process source exists.
    if (!host) throw new Error('no node process source with both switches on');
    /** Every process read the waits made, in order (printed when the test fails): when, how long, what came back. */
    const reads: string[] = [];
    const testStart = Date.now();
    const sleepOf = async (card: Card): Promise<ProcessSample | undefined> => {
      const asked = Date.now();
      const stamp = () => `+${asked - testStart}ms ${card.name} (${Date.now() - asked}ms)`;
      const snap = await host.fresh(card.sessionKey, 0).catch((error: Error) => {
        reads.push(`${stamp()} failed: ${error.message}`);
        return null;
      });
      if (snap) {
        const tree = snap.sessions[0]?.processes.map((p) => `${p.pid}<${p.ppid} ${p.name} ${p.state}`) ?? [];
        reads.push(`${stamp()} ok: ${tree.length ? tree.join(', ') : 'no tree (its CLI is not running)'}`);
      } else if (!reads[reads.length - 1]?.includes(' failed: ')) {
        reads.push(`${stamp()} no live node turn for the card yet`);
      }
      // hold.sh's own `sleep`: the launch gate the CLI starts behind sleeps too.
      const seen = snap?.sessions[0]?.processes ?? [];
      const found = seen.find(
        (p) => p.name === 'sleep' && seen.some((q) => q.pid === p.ppid && q.name.includes('hold.sh')),
      );
      const over = settled.get(card.name);
      if (!found && over) {
        throw new Error(
          `card ${card.name}'s turn ended before its sleep was seen: ${over.error ? over.error.message : `result ${over.messages.find((m) => m.type === 'result')?.subtype ?? 'none'}`}`,
        );
      }
      // The turn's Bash already came back: no `sleep` is coming — fail now, with what the CLI said.
      const back = toolResults.get(card.name === 'A' ? 'a' : 'b');
      if (!found && back) {
        throw new Error(
          `card ${card.name}'s Bash came back before its sleep was seen (${back.isError ? 'error' : 'ok'}): ${back.text.slice(0, 400)}`,
        );
      }
      return found;
    };
    try {
      const sleepA = await waitFor(() => sleepOf(a), 90_000, 'card A’s sleep on the node');
      const sleepB = await waitFor(() => sleepOf(b), 90_000, 'card B’s sleep on the node');
      const snapA = await host.fresh(a.sessionKey, 0);
      expect(snapA?.node.nodeId).toBe(credentials.nodeId);
      expect(host.nameOf(credentials.nodeId)).toBe('rn6-node');
      const treeA = snapA?.sessions[0]?.processes ?? [];
      expect(treeA[0]?.role).toBe('root');
      // Each card's tree is its own: B's sleep is not in A's, A's not in B's.
      expect(treeA.some((p) => p.pid === sleepB.pid)).toBe(false);
      expect((await host.fresh(b.sessionKey, 0))?.sessions[0]?.processes.some((p) => p.pid === sleepA.pid)).toBe(false);

      // A start time that is not the process's: refused, no signal.
      expect(
        await host.control({
          sessionKey: a.sessionKey,
          pid: sleepA.pid,
          startToken: 'Mon Jan 1 00:00:00 2001',
          action: 'pause',
        }),
      ).toEqual({ ok: false, reason: 'stale' });
      // Card B's process asked for through card A: not in A's tree, no signal.
      expect(
        await host.control({
          sessionKey: a.sessionKey,
          pid: sleepB.pid,
          startToken: sleepB.startToken,
          action: 'pause',
        }),
      ).toEqual({ ok: false, reason: 'not-found' });
      expect(stat(sleepA.pid)).not.toMatch(/^T/);
      expect(stat(sleepB.pid)).not.toMatch(/^T/);

      // Pause card A's sleep: that process stops, card B's does not.
      touched.add(sleepA.pid);
      const paused = await host.control({
        sessionKey: a.sessionKey,
        pid: sleepA.pid,
        startToken: sleepA.startToken,
        action: 'pause',
      });
      expect(paused).toMatchObject({ ok: true, pid: sleepA.pid, state: 'stopped' });
      expect(stat(sleepA.pid)).toMatch(/^T/);
      expect(stat(sleepB.pid)).not.toMatch(/^T/);
      expect((await host.fresh(a.sessionKey, 0))?.sessions[0]?.stoppedCount).toBeGreaterThanOrEqual(1);
      expect((await host.fresh(b.sessionKey, 0))?.sessions[0]?.stoppedCount).toBe(0);

      // Resume: it runs again.
      const resumed = await host.control({
        sessionKey: a.sessionKey,
        pid: sleepA.pid,
        startToken: sleepA.startToken,
        action: 'resume',
      });
      expect(resumed).toMatchObject({ ok: true, pid: sleepA.pid });
      expect(stat(sleepA.pid)).not.toMatch(/^T/);
      console.log(
        `[rn6-receipt] V6.1: card A sleep pid ${sleepA.pid} paused (T) and resumed; card B sleep pid ${sleepB.pid} never stopped; stale/other-card refused with no signal`,
      );
    } catch (error) {
      failure = error;
    }
    // Whatever happened above, nothing of the test stays stopped: the turns must end.
    for (const pid of touched) {
      try {
        process.kill(pid, 'SIGCONT');
      } catch {
        // Gone already.
      }
    }
    const done = await Promise.all(turns);
    await waitFor(
      () =>
        !getClaudeChildProcessRegistry().hasLiveChildFor(a.sessionKey) &&
        !getClaudeChildProcessRegistry().hasLiveChildFor(b.sessionKey),
      90_000,
      'both CLIs to end',
    ).catch((waitError: Error) => {
      console.log(`[rn6-receipt] agent log tail:\n${agentLog.slice(-30).join('\n')}`);
      failure ??= waitError;
    });
    if (failure) {
      console.log(
        [
          '[rn6-receipt] V6.1 failed — what the test saw:',
          `  Bash results: ${JSON.stringify(Object.fromEntries(toolResults))}`,
          `  process reads (${reads.length}):`,
          ...(reads.length > 80 ? [...reads.slice(0, 20), '    …', ...reads.slice(-60)] : reads).map((r) => `    ${r}`),
          ...done.map(
            (turn, i) =>
              `  turn ${i === 0 ? 'A' : 'B'}: ${turn.error ? `error ${turn.error.message}` : 'no error'}; result ${
                turn.messages.find((m) => m.type === 'result')?.subtype ?? 'none'
              }; stderr tail ${JSON.stringify(turn.stderr().slice(-600))}`,
          ),
          '  agent log tail:',
          ...agentLog.slice(-60).map((line) => `    ${line}`),
        ].join('\n'),
      );
      throw failure;
    }
    for (const turn of done) {
      expect(turn.error, turn.stderr()).toBeUndefined();
      expect(turn.messages.find((m) => m.type === 'result')?.subtype).toBe('success');
    }
    // The turns are over: their cards have no live node turn, so no tree.
    expect(await host.fresh(a.sessionKey, 0)).toBeNull();
  }, 300_000);
});
