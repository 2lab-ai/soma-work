/**
 * Review round 1 of #1549 (P1 ② a): a card placed on a node stays placed through the archive. Terminated (archived)
 * and then revived from the dashboard, it is still a node card — its next turn asks the node-turn port, never runs on
 * the main host. The archive keeps the placement as the session held it (a damaged one too: the options builder
 * refuses it, fail closed).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { type BuildStreamOptionsDeps, buildStreamOptions } from '../agent-runtime/claude-code/build-stream-options';
import type { NodeTurnsPort } from '../agent-runtime/node-placement';
import { localPathFacts, type PathFactsHost } from '../agent-runtime/policy/path-facts';
import type { McpConfig, SlackContext } from '../mcp-config-builder';
import { getArchiveStore, SessionArchiveStore } from '../session-archive';
import { SessionRegistry } from '../session-registry';

const OWNER = 'U0ARCHIVED1';
const PLACEMENT = { nodeId: 'node_0123456789abcdef', workDir: '/Users/owner/soma-work/s1', repo: 'owner/repo' };

function deps(port: NodeTurnsPort): BuildStreamOptionsDeps {
  return {
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    getEffectivePluginPaths: () => [],
    buildModelCommandContext: () => undefined,
    mcpConfigBuilder: {
      buildConfig: vi.fn(
        async () => ({ permissionMode: 'default', userBypass: false, somaPermissionMode: 'legacy' }) as McpConfig,
      ),
    },
    promptBuilder: { buildSystemPrompt: () => 'PROMPT' },
    sessionRegistry: {
      getSessionKey: () => 'work:C1549:2.1',
      isDangerousRuleDisabled: () => false,
      getSession: () => undefined,
      getSessionByKey: () => undefined,
    } as unknown as BuildStreamOptionsDeps['sessionRegistry'],
    checkMcpToolPermission: () => null,
    claudeTmpRoot: fs.mkdtempSync(path.join(os.tmpdir(), 'archive-node-tmp-')),
    nodeTurns: port,
  };
}

describe('a node card through archive and revive (P1 ② a, review round 1 of #1549)', () => {
  it('the archive keeps the placement; the revived card’s next turn goes to the node', async () => {
    const registry = new SessionRegistry();
    const session = registry.createSession(OWNER, 'Owner', 'C1549', '2.1');
    session.sessionId = 'sdk-session-archived';
    session.nodePlacement = PLACEMENT;
    const key = registry.getSessionKey('C1549', '2.1');
    expect(registry.terminateSession(key)).toBe(true);

    const archived = getArchiveStore().latest(key);
    expect(archived?.nodePlacement).toEqual(PLACEMENT);

    const cwd = `/tmp/${OWNER}/session_archived_node_card`;
    expect(registry.restoreArchivedSession(archived!, cwd)).toMatchObject({ ok: true, revived: true });
    const revived = registry.getSession('C1549', '2.1');
    expect(revived?.nodePlacement).toEqual(PLACEMENT);

    const prepare = vi.fn((_request: unknown) => ({
      env: {},
      factory: (() => undefined) as never,
      mcpServers: {},
      clearances: { clear: () => undefined, pend: () => undefined },
      // #1533 — the folder relative to the node's work root, as the port gives it.
      cwd: 'soma-work/session-revived',
      sandbox: 'on' as const,
      ownerTurn: true,
      workspace: { judge: async <T>(judge: (facts: PathFactsHost) => T) => judge(localPathFacts) },
    }));
    const { options } = await buildStreamOptions(
      {
        queryEnv: { ANTHROPIC_API_KEY: 'owner-tenant-key' },
        session: revived,
        workingDirectory: cwd,
        slackContext: { user: OWNER, channel: 'C1549', threadTs: '2.1' } as SlackContext,
        processOwner: { sessionKey: key },
      },
      deps({ prepare }),
    );
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(prepare.mock.calls[0][0]).toMatchObject({ sessionKey: key, placement: PLACEMENT });
    expect(options.cwd).toBe('soma-work/session-revived');
  });

  it('a damaged placement is archived as it was (the revived card still refuses to run on the main host)', () => {
    const registry = new SessionRegistry();
    const session = registry.createSession(OWNER, 'Owner', 'C1549', '2.2');
    (session as unknown as { nodePlacement: unknown }).nodePlacement = { nodeId: 7 };
    const key = registry.getSessionKey('C1549', '2.2');
    registry.terminateSession(key);
    expect(getArchiveStore().latest(key)?.nodePlacement).toEqual({ nodeId: 7 });
  });
});

/**
 * Review R3 of #1553: a thread keeps every archive of its key. A node card's conversation closed, then another
 * conversation of the same thread closed after it: each conversation still finds its own archive (the 변경점 routes ask
 * by conversation id whether the card was a node card) — the thread's newest one is the other conversation's.
 */
describe('the archive of one conversation among a thread’s archives (review R3 of #1553)', () => {
  it('finds each conversation’s own newest archive; the thread’s newest stays the latest', () => {
    const store = new SessionArchiveStore(fs.mkdtempSync(path.join(os.tmpdir(), 'archive-by-conv-')));
    const key = 'C1553:3.1';
    const base = { ownerId: OWNER, channelId: 'C1553', threadTs: '3.1', lastActivity: new Date(0) };
    const now = vi.spyOn(Date, 'now');
    try {
      now.mockReturnValue(1_700_000_000_000);
      store.archive({ ...base, conversationId: 'conv-a', nodePlacement: PLACEMENT } as any, key, 'terminated');
      now.mockReturnValue(1_700_000_001_000);
      store.archive({ ...base, conversationId: 'conv-b' } as any, key, 'terminated');
    } finally {
      now.mockRestore();
    }
    expect(store.latest(key)?.conversationId).toBe('conv-b');
    expect(store.latestOfConversation(key, 'conv-a')).toMatchObject({
      conversationId: 'conv-a',
      nodePlacement: PLACEMENT,
    });
    expect(store.latestOfConversation(key, 'conv-b')?.nodePlacement).toBeUndefined();
    expect(store.latestOfConversation(key, 'conv-c')).toBeNull();
    expect(store.latestOfConversation('C1553:9.9', 'conv-a')).toBeNull();
  });
});
