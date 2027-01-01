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
import { TURN_TEMP_ROOTS } from '@soma/soma-agent/node-env';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { PLUGINS_DIR } from '../../env-paths';
import type { McpConfig, SlackContext } from '../../mcp-config-builder';
import { DEV_DOMAIN_ALLOWLIST } from '../../sandbox/dev-domain-allowlist';
import { MCP_LAUNCH_DIR } from '../../sandbox/mcp-launch-dir';
import type { ConversationSession } from '../../types';
import { userSettingsStore } from '../../user-settings-store';
import { type BuildStreamOptionsDeps, buildStreamOptions } from '../claude-code/build-stream-options';
import {
  type NodeTurnRequest,
  type NodeTurnsPort,
  NodeTurnUnavailableError,
  type PreparedNodeTurn,
} from '../node-placement';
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

function port(sandbox: 'on' | 'off', ownerTurn = true) {
  const prepare = vi.fn(
    (_request: NodeTurnRequest): PreparedNodeTurn => ({
      ownerTurn,
      env: { DISABLE_AUTO_COMPACT: '1' },
      factory: (() => {
        throw new Error('no spawn here');
      }) as never,
      mcpServers: {},
      clearances: { clear: vi.fn(), pend: vi.fn() },
      cwd: 's1',
      workRoot: '/Users/owner/soma-work',
      sandbox,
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

async function build(
  p: ReturnType<typeof port>,
  s = session(),
  context: SlackContext = slackContext,
  plugins: Array<{ type: 'local'; path: string }> = PLUGINS,
) {
  return buildStreamOptions(
    {
      queryEnv: { ...MAIN_ENV },
      session: s,
      nodeUploads: s.nodeUploads, // as the turn has them, from its start
      workingDirectory: '/tmp/never-made-for-a-node-card',
      slackContext: context,
      processOwner: { sessionKey: 'work:C123:1700000000.0003' },
    },
    { ...deps(p), getEffectivePluginPaths: () => plugins },
  );
}

/** A plugin folder (outside the plugin cache unless `inCache`), with the MCP servers given. */
function pluginWith(name: string, servers: Record<string, unknown>, inCache = false): string {
  const root = inCache
    ? path.join(PLUGINS_DIR, 'node-profile-test', name)
    : path.join(TMP_ROOT, 'plugins-outside-cache', name);
  fs.mkdirSync(path.join(root, '.claude-plugin'), { recursive: true });
  fs.writeFileSync(path.join(root, '.claude-plugin', 'plugin.json'), JSON.stringify({ name }));
  fs.writeFileSync(path.join(root, '.mcp.json'), JSON.stringify({ mcpServers: servers }));
  return root;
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
    // No write root beyond the working folder (the CLI's own default), and no host path anywhere in it: the node
    // home's logins are named by `~` alone (review round 1 of #1564 — D4, as on the main host), which the node's CLI
    // expands to its own home.
    expect(options.sandbox?.filesystem?.allowWrite).toBeUndefined();
    const { filesystem, ...rest } = options.sandbox ?? {};
    expect(JSON.stringify(rest)).not.toContain('/');
    expect(Object.keys(filesystem ?? {})).toEqual(['denyRead']);
    expect(filesystem?.denyRead).toEqual(expect.arrayContaining(['~/.config/gh', '~/.aws']));
    // On a node that also runs the bot, the bot's own GitHub login: the turn's git has a helper of its own.
    expect(filesystem?.denyRead).toContain('~/.soma-work-git-credential');
    for (const entry of filesystem?.denyRead ?? []) expect(entry).toMatch(/^~\/\.[^/]/);
    // The file tools read none of them either — sandbox on or off. Bot review of #1564 at 83fb8c7d (P1): and the CLI's
    // own file writers write only its working folder (the card's) — held in the writer itself, where the file is opened,
    // not only by the main side's judgment of the node's facts a moment before.
    expect(options.settings).toEqual({
      permissions: {
        deny: expect.arrayContaining([
          'Read(~/.config/gh)',
          'Read(~/.config/gh/**)',
          'Read(~/.soma-work-git-credential)',
        ]),
        blockWritesOutsideWorkingDirectories: true,
      },
    });
    // The node's git helper and gh wrapper reach its loopback turn proxy from inside the sandbox.
    expect(options.sandbox?.network?.allowedDomains).toEqual([...DEV_DOMAIN_ALLOWLIST, '127.0.0.1']);
    expect(options.sandbox?.network?.strictAllowlist).toBe(true);
    // … which the sandbox lets a command reach only with local binding allowed (the real-CLI git test, V4a.3).
    expect(options.sandbox?.network?.allowLocalBinding).toBe(true);
  });

  it('the owner’s switch (as the port applies it) frees that turn’s writes and network — its commands stay in the sandbox (review round 2 of #1564)', async () => {
    const { options } = await build(port('off'));
    // D3 turns off the write root (and the network allowlist), not the OS layer: the sandbox stays on, so what it
    // denies reading — the node home's logins here, the agent home by the node's own project settings — no command
    // reads, however it spells the path. No command leaves it: `dangerouslyDisableSandbox` is ignored, none excluded.
    expect(options.sandbox).toMatchObject({
      enabled: true,
      autoAllowBashIfSandboxed: true,
      failIfUnavailable: true,
      allowUnsandboxedCommands: false,
    });
    expect(options.sandbox?.excludedCommands).toBeUndefined();
    // Review round 3 of #1564 (D3): the card's folder (the CLI's own default), the node's whole registered work root
    // (the port's, a node path — named relative to the card's folder the CLI did not take it: measured) and the temp
    // folder; not the rest of the disk.
    expect(options.sandbox?.filesystem?.allowWrite).toEqual(['/Users/owner/soma-work', ...TURN_TEMP_ROOTS]);
    expect(TURN_TEMP_ROOTS).toEqual(['/tmp', '/private/tmp']);
    expect(options.sandbox?.filesystem?.denyWrite).toBeUndefined();
    expect(options.sandbox?.filesystem?.disabled).toBeUndefined();
    expect(options.sandbox?.filesystem?.denyRead).toEqual(
      expect.arrayContaining(['~/.config/gh', '~/.aws', '~/.soma-work-git-credential']),
    );
    for (const entry of options.sandbox?.filesystem?.denyRead ?? []) expect(entry).toMatch(/^~\/\.[^/]/);
    // Every domain (the allowlist is off with the sandbox), the node's loopback turn proxy included.
    expect(options.sandbox?.network?.allowedDomains).toEqual(['*']);
    expect(options.sandbox?.network?.strictAllowlist).toBeUndefined();
    expect(options.sandbox?.network?.allowLocalBinding).toBe(true);
    expect(options.sandbox?.network?.allowAllUnixSockets).toBeUndefined();
    // No main path in it.
    const { filesystem, ...rest } = options.sandbox ?? {};
    expect(JSON.stringify(rest)).not.toContain('/');
    // Review round 1 of #1564: the node home's logins stay closed to the file tools.
    expect(options.settings).toEqual({
      permissions: { deny: expect.arrayContaining(['Read(~/.aws/**)']), blockWritesOutsideWorkingDirectories: true },
    });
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

  // Bot review of #1768 at d774c3ff.
  it('… the turn’s own, never what another turn has staged there meanwhile', async () => {
    const p = port('on');
    const own = [{ source: '/main/a.png', target: 'uploads/a.png', size: 3 }];
    const next = [{ source: '/main/b.png', target: 'uploads/b.png', size: 4 }];
    for (const nodeUploads of [own, undefined]) {
      const s = session({ nodeUploads: next } as Partial<ConversationSession>);
      await buildStreamOptions(
        {
          queryEnv: { ...MAIN_ENV },
          session: s,
          ...(nodeUploads ? { nodeUploads } : {}),
          slackContext,
          processOwner: { sessionKey: 'work:C123:1700000000.0003' },
        },
        { ...deps(p), getEffectivePluginPaths: () => PLUGINS },
      );
      expect(s.nodeUploads).toBe(next);
    }
    expect(p.prepare.mock.calls.map(([request]) => request.uploads ?? [])).toEqual([own, []]);
  });

  it('bot review of #1553 (P1): a turn whose preparation fails keeps its uploads for the next try', async () => {
    const failing = {
      prepare: vi.fn(() => {
        throw new NodeTurnUnavailableError('배치된 노드가 등록부에 없습니다');
      }),
    };
    const uploads = [{ source: '/main/data/U0PROFILE1/uploads/slack-file-1-a.png', target: 'uploads/a.png', size: 3 }];
    const s = session({ nodeUploads: uploads } as Partial<ConversationSession>);
    await expect(build(failing as unknown as ReturnType<typeof port>, s)).rejects.toBeInstanceOf(
      NodeTurnUnavailableError,
    );
    expect((s as { nodeUploads?: unknown }).nodeUploads).toEqual(uploads);
    const p = port('on');
    await build(p, s);
    expect(p.prepare.mock.calls[0][0].uploads).toEqual(uploads);
    expect((s as { nodeUploads?: unknown }).nodeUploads).toBeUndefined();
  });

  it('review R1 of #1553: a turn whose speaker is not known (a host injection, a dashboard send with no signed-in actor) names no speaker — the port keeps the sandbox on', async () => {
    const p = port('on');
    await build(p, session(), { ...slackContext, actorUnknown: true } as SlackContext);
    expect(p.prepare.mock.calls[0][0].speaker).toBeUndefined();
  });

  it('main parity: the speaker’s main sandbox-off setting goes to the port (it applies it on the owner’s own turn)', async () => {
    const off = vi.spyOn(userSettingsStore, 'getUserSandboxDisabled').mockReturnValue(true);
    try {
      const p = port('off');
      await build(p);
      expect(p.prepare.mock.calls[0][0].speakerSandboxOff).toBe(true);
    } finally {
      off.mockRestore();
    }
    const on = vi.spyOn(userSettingsStore, 'getUserSandboxDisabled').mockReturnValue(false);
    try {
      const p = port('on');
      await build(p);
      expect(p.prepare.mock.calls[0][0].speakerSandboxOff).toBeUndefined();
    } finally {
      on.mockRestore();
    }
  });

  it('review R1 of #1553 (P2): a turn that is not the node owner’s keeps the default network allowlist, whatever its speaker set', async () => {
    const off = vi.spyOn(userSettingsStore, 'getUserNetworkDisabled').mockReturnValue(true);
    try {
      const { options: admin } = await build(port('on', false));
      expect(admin.sandbox?.network?.allowedDomains).toEqual([...DEV_DOMAIN_ALLOWLIST, '127.0.0.1']);
      expect(admin.sandbox?.network?.strictAllowlist).toBe(true);
      // The owner's own turn: the owner's network switch applies.
      const { options: own } = await build(port('on', true));
      expect(own.sandbox?.network?.allowedDomains).toEqual(['*']);
    } finally {
      off.mockRestore();
    }
  });

  it('review R1 of #1553: the plugin MCP boundary holds on a node turn — a plugin whose stdio servers cannot be started from / has its MCP off', async () => {
    const stdio = pluginWith('stdio-outside', { s: { command: 'npx', args: ['-y', 'some-server'] } });
    const http = pluginWith('http-only', { h: { type: 'http', url: 'https://mcp.example/mcp' } });
    const cached = pluginWith('stdio-cached', { c: { command: 'uvx', args: ['tool'] } }, true);
    const p = port('on');
    try {
      await build(p, session(), slackContext, [
        { type: 'local', path: stdio },
        { type: 'local', path: http },
        { type: 'local', path: cached },
      ]);
      const request = p.prepare.mock.calls[0][0];
      expect(request.pluginDirs).toEqual([stdio, http, cached]);
      // Outside the plugin cache its config cannot be wrapped: no server of it starts on the node.
      expect(request.mcpOffPluginDirs).toEqual([stdio]);
      // In the cache: wrapped to start from / (the node's) before it is bundled — the bytes the node gets say so.
      const wrapped = JSON.parse(fs.readFileSync(path.join(cached, '.mcp.json'), 'utf8')).mcpServers.c;
      expect(wrapped.command).toBe('/bin/sh');
      expect(wrapped.args).toContain(MCP_LAUNCH_DIR);
      expect(wrapped.args.slice(-2)).toEqual(['uvx', 'tool']);
    } finally {
      fs.rmSync(path.join(PLUGINS_DIR, 'node-profile-test'), { recursive: true, force: true });
    }
  });
});
