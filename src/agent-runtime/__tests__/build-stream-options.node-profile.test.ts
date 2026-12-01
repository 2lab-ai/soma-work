/**
 * `buildStreamOptions` and the node profile (#1533, RN-4c, V4c.1 unit): a node card's options name no path of the main
 * host — its folder goes relative to the node's work root (the port's), its plugins go to the port by their main paths
 * (the node gets them by content hash and puts its own paths in), project settings come from a root the node makes —
 * and the sandbox is the node profile's (D3): on by default, writes held to the card's folder, off only where the port
 * says the owner's switch applies. The turn's uploads go to the port once.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import type { McpConfig, SlackContext } from '../../mcp-config-builder';
import { DEV_DOMAIN_ALLOWLIST } from '../../sandbox/dev-domain-allowlist';
import type { ConversationSession } from '../../types';
import { type BuildStreamOptionsDeps, buildStreamOptions } from '../claude-code/build-stream-options';
import type { NodeTurnRequest, NodeTurnsPort, PreparedNodeTurn } from '../node-placement';
import { localPathFacts, type PathFactsHost } from '../policy/path-facts';

const USER = 'U0PROFILE1';
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'node-profile-opts-'));
afterAll(() => fs.rmSync(TMP_ROOT, { recursive: true, force: true }));

const PLACEMENT = { nodeId: 'node_0123456789abcdef', workDir: '/Users/owner/soma-work/s1', repo: 'owner/repo' };
const MAIN_ENV = { PATH: '/usr/bin', ANTHROPIC_API_KEY: 'tenant-key-of-owner', DATA_DIR: '/main/data' };
const PLUGINS = [
  { type: 'local' as const, path: '/main/plugins/zworkflow' },
  { type: 'local' as const, path: '/main/plugins/envplug' },
];

function deps(port: NodeTurnsPort): BuildStreamOptionsDeps {
  return {
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    getEffectivePluginPaths: () => PLUGINS,
    buildModelCommandContext: () => undefined,
    mcpConfigBuilder: {
      buildConfig: vi.fn(
        async () =>
          ({
            permissionMode: 'bypassPermissions',
            userBypass: true,
            somaPermissionMode: 'bypass',
            allowDangerouslySkipPermissions: true,
          }) as McpConfig,
      ),
    },
    promptBuilder: { buildSystemPrompt: vi.fn(() => 'SYSTEM PROMPT') },
    sessionRegistry: {
      getSessionKey: vi.fn(() => 'work:C123:1700000000.0003'),
      isDangerousRuleDisabled: vi.fn(() => false),
      getSession: vi.fn(() => undefined),
      getSessionByKey: vi.fn(() => undefined),
    } as unknown as BuildStreamOptionsDeps['sessionRegistry'],
    checkMcpToolPermission: vi.fn(() => null),
    claudeTmpRoot: TMP_ROOT,
    // The environment plugins stay on the main host: their skills are granted per person there.
    getEnvSkillRegistry: () => ({ pluginNames: new Set(['envplug']), pluginsDir: '/main/plugins' }),
    nodeTurns: port,
  };
}

function port(sandbox: 'on' | 'off') {
  const prepare = vi.fn(
    (_request: NodeTurnRequest): PreparedNodeTurn => ({
      env: { DISABLE_AUTO_COMPACT: '1' },
      factory: (() => {
        throw new Error('no spawn here');
      }) as never,
      mcpServers: {},
      clearances: { clear: vi.fn(), pend: vi.fn() },
      cwd: 's1',
      sandbox,
      ownerTurn: true,
      workspace: { judge: async <T>(judge: (facts: PathFactsHost) => T) => judge(localPathFacts) },
    }),
  );
  return { prepare };
}

const slackContext = { user: USER, channel: 'C123', threadTs: '1700000000.0003' } as SlackContext;
function session(over: Partial<ConversationSession> = {}): ConversationSession {
  return {
    ownerId: USER,
    channelId: 'C123',
    threadTs: '1700000000.0003',
    isActive: true,
    lastActivity: new Date(),
    userId: USER,
    model: 'claude-sonnet-4-5',
    nodePlacement: PLACEMENT,
    ...over,
  } as ConversationSession;
}

async function build(p: ReturnType<typeof port>, s = session()) {
  return buildStreamOptions(
    {
      queryEnv: { ...MAIN_ENV },
      session: s,
      workingDirectory: '/tmp/never-made-for-a-node-card',
      slackContext,
      processOwner: { sessionKey: 'work:C123:1700000000.0003' },
    },
    deps(p),
  );
}

describe('buildStreamOptions — the node profile (V4c.1)', () => {
  it('the options name no main path: the folder relative to the node’s work root, no plugin path, the node’s project settings', async () => {
    const p = port('on');
    const { options } = await build(p);
    expect(options.cwd).toBe('s1');
    expect(options.plugins).toEqual([]);
    expect(options.settingSources).toEqual(['project']);
    expect((options as { projectConfigRoot?: string }).projectConfigRoot).toBeUndefined();
    const text = JSON.stringify(options, (_k, v) => (typeof v === 'function' ? undefined : v));
    expect(text).not.toContain('/main/');
    expect(text).not.toContain(PLACEMENT.workDir);
    // The plugins go to the port by their main paths (it bundles them); environment plugins stay here.
    const request = p.prepare.mock.calls[0][0];
    expect(request.pluginDirs).toEqual(['/main/plugins/zworkflow']);
    expect(request.speaker).toBe(USER);
  });

  it('D3: the sandbox is on by default — writes held to the card’s folder, no unsandboxed command, fail closed', async () => {
    const { options } = await build(port('on'));
    expect(options.sandbox).toMatchObject({
      enabled: true,
      autoAllowBashIfSandboxed: true,
      failIfUnavailable: true,
      allowUnsandboxedCommands: false,
    });
    // No write root beyond the working folder (the CLI's own default), and no host path anywhere in it.
    expect(options.sandbox?.filesystem?.allowWrite).toBeUndefined();
    expect(JSON.stringify(options.sandbox)).not.toContain('/');
    // The node's git helper and gh wrapper reach its loopback turn proxy from inside the sandbox.
    expect(options.sandbox?.network?.allowedDomains).toEqual([...DEV_DOMAIN_ALLOWLIST, '127.0.0.1']);
    expect(options.sandbox?.network?.strictAllowlist).toBe(true);
    // … which the sandbox lets a command reach only with local binding allowed (the real-CLI git test, V4a.3).
    expect(options.sandbox?.network?.allowLocalBinding).toBe(true);
  });

  it('the owner’s switch (as the port applies it) turns the sandbox off for that turn', async () => {
    const { options } = await build(port('off'));
    expect(options.sandbox).toBeUndefined();
  });

  it('V4c.2: the turn’s uploads go to the port once, then the session holds none', async () => {
    const p = port('on');
    const uploads = [{ source: '/main/data/U0PROFILE1/uploads/slack-file-1-a.png', target: 'uploads/a.png', size: 3 }];
    const s = session({ nodeUploads: uploads } as Partial<ConversationSession>);
    await build(p, s);
    expect(p.prepare.mock.calls[0][0].uploads).toEqual(uploads);
    expect((s as { nodeUploads?: unknown }).nodeUploads).toBeUndefined();
    await build(p, s);
    expect(p.prepare.mock.calls[1][0].uploads ?? []).toEqual([]);
  });
});
