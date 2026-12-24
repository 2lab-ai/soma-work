/**
 * Review round 3 of #1648 (Y3) — a node card whose repository binding is still pending (its first node turn's save
 * failed, #1646 X3) gets the refusal that says so — "not bound yet, the next turn binds it" — and not the one for a card
 * with no repository ("start a new card, or ask an admin"). Through the real handoff: the session's placement →
 * `buildStreamOptions` (which checks the placement, `assertNodePlacement`) → the node-turn port (`createNodeTurns`) →
 * the turn's `git-credential` rpc → the git credential ledger.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { SpawnOptions } from '@anthropic-ai/claude-agent-sdk';
import type { FrameChannel } from '@soma/remote-node/channel';
import type { SpawnFrame } from '@soma/remote-node/frames';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type BuildStreamOptionsDeps, buildStreamOptions } from '../../agent-runtime/claude-code/build-stream-options';
import { NodeTurnUnavailableError } from '../../agent-runtime/node-placement';
import type { McpConfig, SlackContext } from '../../mcp-config-builder';
import type { ConversationSession, NodePlacement } from '../../types';
import { channelPair, type RecordingChannel } from '../__fixtures__/channel-pair';
import {
  GitCredentials,
  type GitTokenAuthority,
  NO_REPOSITORY_REASON,
  REPOSITORY_PENDING_REASON,
} from '../git-credentials';
import { createNodeTurns } from '../node-turns';
import { TurnTokens } from '../turn-tokens';

const OWNER = 'U0OWNER';
const SESSION_KEY = 'work:C1646:1700000000.0003';
const WORK_ROOT = '/Users/owner/soma-work';

let dataDir: string;
let tmpRoot: string;
let tokens: TurnTokens;
let authority: GitTokenAuthority & { mint: ReturnType<typeof vi.fn> };
let opened: Array<{ request: { sessionKey: string; turnId: string }; node: RecordingChannel }>;

beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'node-turns-repo-pending-'));
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'node-turns-repo-pending-tmp-'));
  tokens = new TurnTokens();
  authority = {
    mint: vi.fn(async () => ({ token: 'ghs_never_minted_here_0123456789', expiresAt: Date.now() + 3_600_000 })),
    revoke: vi.fn(async () => undefined),
  };
  opened = [];
});

afterEach(() => {
  fs.rmSync(dataDir, { recursive: true, force: true });
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

function nodeTurns() {
  return createNodeTurns({
    nodes: () => ({ owner: OWNER, workRoot: WORK_ROOT }),
    notifyOwner: async () => undefined,
    hub: {
      openChannel: (_nodeId: string, request: { sessionKey: string; turnId: string }): Promise<FrameChannel> => {
        const { main, node } = channelPair();
        opened.push({ request, node });
        return Promise.resolve(main);
      },
    },
    tokens,
    git: new GitCredentials({ dataDir, authority, isTurnLive: (b) => tokens.isLive(b) }),
    cliVersion: '2.1.321',
    sdkVersion: '0.3.1',
    models: () => ['claude-sonnet-4-5'],
    fetch: (async () => new Response('{}', { status: 200 })) as typeof fetch,
  });
}

function deps(port: ReturnType<typeof nodeTurns>): BuildStreamOptionsDeps {
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  return {
    logger,
    getEffectivePluginPaths: () => [],
    buildModelCommandContext: () => undefined,
    mcpConfigBuilder: {
      buildConfig: vi.fn(
        async () =>
          ({
            permissionMode: 'bypassPermissions',
            userBypass: true,
            somaPermissionMode: 'auto',
            allowDangerouslySkipPermissions: true,
            allowedTools: ['Bash'],
            mcpServers: {},
          }) as unknown as McpConfig,
      ),
    },
    compactHookBuilder: undefined,
    promptBuilder: { buildSystemPrompt: vi.fn(() => 'SYSTEM PROMPT') },
    sessionRegistry: {
      getSessionKey: vi.fn(() => SESSION_KEY),
      isDangerousRuleDisabled: vi.fn(() => false),
      getSession: vi.fn(() => undefined),
      getSessionByKey: vi.fn(() => undefined),
    } as unknown as BuildStreamOptionsDeps['sessionRegistry'],
    checkMcpToolPermission: vi.fn(() => null),
    claudeTmpRoot: tmpRoot,
    nodeTurns: port,
  };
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

/** The card's turn, as the handler builds it, asks the main side for a git credential: what the node hears back. */
async function pushRefusalFor(placement: NodePlacement): Promise<string> {
  const session = {
    ownerId: OWNER,
    userId: OWNER,
    channelId: 'C1646',
    threadTs: '1700000000.0003',
    isActive: true,
    lastActivity: new Date(),
    model: 'claude-sonnet-4-5',
    nodePlacement: placement,
  } as ConversationSession;
  const { options } = await buildStreamOptions(
    {
      queryEnv: {
        PATH: '/usr/bin:/bin',
        ANTHROPIC_BASE_URL: 'http://127.0.0.1:3456',
        ANTHROPIC_API_KEY: 'owner-tenant-key',
      },
      session,
      workingDirectory: path.join(tmpRoot, 'no-main-folder'),
      slackContext: { user: OWNER, channel: 'C1646', threadTs: '1700000000.0003' } as SlackContext,
      processOwner: { sessionKey: SESSION_KEY },
    },
    deps(nodeTurns()),
  );
  const spawn = options.spawnClaudeCodeProcess;
  if (!spawn) throw new Error('a node card’s options carry the node spawner');
  const spawnOptions: SpawnOptions = {
    command: '/main/only/claude',
    args: ['--output-format', 'stream-json'],
    cwd: options.cwd,
    env: (options.env ?? {}) as Record<string, string>,
    signal: new AbortController().signal,
  };
  spawn(spawnOptions);
  const turn = await waitFor(() => opened[0], 'the channel');
  const frame = (await waitFor(
    () => turn.node.received.find((f) => f.type === 'spawn'),
    'the spawn frame',
  )) as SpawnFrame;
  turn.node.send({
    ch: 'rpc',
    type: 'call',
    id: 1,
    method: 'git-credential',
    token: frame.turnToken as string,
    params: { protocol: 'https', host: 'github.com', path: '2lab-ai/soma-work.git' },
  });
  const answer = (await waitFor(
    () => turn.node.received.find((f) => 'ch' in f && f.ch === 'rpc' && (f as { id?: number }).id === 1),
    'the rpc answer',
  )) as { type: string; message?: string };
  expect(answer.type).toBe('fail');
  expect(authority.mint).not.toHaveBeenCalled();
  return answer.message ?? '';
}

const PLACED = { nodeId: 'node_a', workDir: `${WORK_ROOT}/session-1`, placedBy: OWNER };

describe('review round 3 of #1648 (Y3) — a pending repository binding reaches the push refusal', () => {
  it('pending (the first node turn’s save failed): “not bound yet — the next turn binds it”', async () => {
    expect(await pushRefusalFor({ ...PLACED, repoPending: true })).toBe(REPOSITORY_PENDING_REASON);
  });

  it('bound to no repository: “name one in the channel and start a new card, or ask an admin”', async () => {
    expect(await pushRefusalFor(PLACED)).toBe(NO_REPOSITORY_REASON);
  });

  it('a damaged pending mark is a damaged placement: the turn does not start', async () => {
    await expect(pushRefusalFor({ ...PLACED, repoPending: 'yes' } as unknown as NodePlacement)).rejects.toThrow(
      NodeTurnUnavailableError,
    );
    expect(opened).toEqual([]);
  });
});
