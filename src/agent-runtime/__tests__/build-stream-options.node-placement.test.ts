/**
 * `buildStreamOptions` and a card placed on a node (#1531, .prd/42 §1 · §2, R14 · R15 · R17).
 *
 * - golden: a card without a placement gets the options and the local spawner it got before — the node-turn port is
 *   never asked, whether or not the host has one;
 * - a placed card on a host without the port (every production host until RN-5) does not run at all — never locally;
 * - a placed card with the port runs on the node: the node's folder (relative to its work root, #1533), the env the
 *   port cut (no main credential), the port's remote spawner, and only the options that mean something there — no MCP
 *   server (RN-4b relays its own), no plugin path, no main path; the system prompt and the node's sandbox profile (RN-4c,
 *   `build-stream-options.node-profile.test.ts`); the policy hook refuses Write, Edit and NotebookEdit (R15);
 * - the main host makes no folder for it.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { RESUME_WINDOW_MS } from '@soma/remote-node/turn-link';
import { afterAll, describe, expect, it, vi } from 'vitest';
import type { McpConfig, SlackContext } from '../../mcp-config-builder';
import type { ConversationSession } from '../../types';
import { type BuildStreamOptionsDeps, buildStreamOptions } from '../claude-code/build-stream-options';
import { NODE_TURN_HOOK_TIMEOUT_S, type NodeTurnsPort, NodeTurnUnavailableError } from '../node-placement';
import { localPathFacts, noPathFacts, type PathFactsHost } from '../policy/path-facts';

const USER = 'U0PLACED01';
const WORK_DIR = `/tmp/${USER}/session_node_placement_test`;
fs.mkdirSync(WORK_DIR, { recursive: true });
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'node-placement-tmp-'));
afterAll(() => {
  fs.rmSync(WORK_DIR, { recursive: true, force: true });
  fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});

const PLACEMENT = { nodeId: 'node_0123456789abcdef', workDir: '/Users/owner/soma-work/s1', repo: 'owner/repo' };
const MAIN_ENV = { PATH: '/usr/bin', ANTHROPIC_API_KEY: 'tenant-key-of-owner', DATA_DIR: '/main/data' };

function makeMcpConfig(): McpConfig {
  return {
    permissionMode: 'bypassPermissions',
    userBypass: true,
    somaPermissionMode: 'auto',
    allowDangerouslySkipPermissions: true,
    allowedTools: ['Bash', 'Read'],
    mcpServers: { 'slack-mcp': { command: 'node', args: ['/main/mcp/slack.js'], env: { SLACK_BOT_TOKEN: 'xoxb' } } },
    permissionPromptToolName: 'mcp__permission-prompt__permission_prompt',
  } as McpConfig;
}

function makeDeps(overrides: Partial<BuildStreamOptionsDeps> = {}): BuildStreamOptionsDeps {
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  return {
    logger,
    getEffectivePluginPaths: () => [{ type: 'local', path: '/main/plugins/zworkflow' }],
    buildModelCommandContext: () => undefined,
    mcpConfigBuilder: { buildConfig: vi.fn(async () => makeMcpConfig()) },
    compactHookBuilder: undefined,
    promptBuilder: { buildSystemPrompt: vi.fn(() => 'SYSTEM PROMPT') },
    sessionRegistry: {
      getSessionKey: vi.fn(() => 'work:C123:1700000000.0002'),
      isDangerousRuleDisabled: vi.fn(() => false),
      getSession: vi.fn(() => undefined),
      getSessionByKey: vi.fn(() => undefined),
    } as unknown as BuildStreamOptionsDeps['sessionRegistry'],
    checkMcpToolPermission: vi.fn(() => null),
    claudeTmpRoot: TMP_ROOT,
    ...overrides,
  };
}

const slackContext = { user: USER, channel: 'C123', threadTs: '1700000000.0002' } as SlackContext;

function session(over: Partial<ConversationSession> = {}): ConversationSession {
  return {
    ownerId: USER,
    channelId: 'C123',
    threadTs: '1700000000.0002',
    isActive: true,
    lastActivity: new Date(),
    userId: USER,
    model: 'claude-sonnet-4-5',
    ...over,
  } as ConversationSession;
}

function fakePort() {
  const factory = vi.fn(() => {
    throw new Error('the test does not spawn');
  });
  const port: NodeTurnsPort & { prepare: ReturnType<typeof vi.fn> } = {
    prepare: vi.fn(() => ({
      env: { DISABLE_AUTO_COMPACT: '1' },
      factory: factory as never,
      mcpServers: {},
      clearances: { clear: vi.fn(), pend: vi.fn() },
      cwd: 's1',
      sandbox: 'on' as const,
      ownerTurn: true,
      workspace: { judge: async <T>(judge: (facts: PathFactsHost) => T) => judge(localPathFacts) },
    })),
  };
  return { port, factory };
}

type Hook = (
  input: unknown,
) => Promise<{ hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string } }>;

describe('buildStreamOptions — a card without a placement (golden)', () => {
  it('the node-turn port is never asked, and the options are what they were without it', async () => {
    const { port } = fakePort();
    const input = () => ({ queryEnv: { ...MAIN_ENV }, session: session(), workingDirectory: WORK_DIR, slackContext });
    // A first build makes the host folders a build makes (per-owner records then appear in the deny lists).
    await buildStreamOptions(input(), makeDeps());
    const without = await buildStreamOptions(input(), makeDeps());
    const withPort = await buildStreamOptions(input(), makeDeps({ nodeTurns: port }));
    expect(port.prepare).not.toHaveBeenCalled();
    const shape = (o: Record<string, unknown>) =>
      JSON.parse(
        JSON.stringify(o, (_k, v) => (typeof v === 'function' ? '[fn]' : v instanceof AbortController ? '[ac]' : v)),
      );
    expect(shape(withPort.options as Record<string, unknown>)).toEqual(
      shape(without.options as Record<string, unknown>),
    );
    expect(withPort.options.cwd).toBe(WORK_DIR);
    expect(withPort.options.mcpServers).toBeDefined();
  });
});

describe('buildStreamOptions — a card placed on a node', () => {
  it('without the node-turn port (no dispatch on this host) the turn does not start — never on the main host', async () => {
    await expect(
      buildStreamOptions(
        {
          queryEnv: { ...MAIN_ENV },
          session: session({ nodePlacement: PLACEMENT }),
          workingDirectory: WORK_DIR,
          slackContext,
        },
        makeDeps(),
      ),
    ).rejects.toBeInstanceOf(NodeTurnUnavailableError);
  });

  it('a damaged placement does not start either', async () => {
    const { port } = fakePort();
    await expect(
      buildStreamOptions(
        {
          queryEnv: { ...MAIN_ENV },
          session: session({ nodePlacement: { nodeId: 7 } as never }),
          workingDirectory: WORK_DIR,
          slackContext,
        },
        makeDeps({ nodeTurns: port }),
      ),
    ).rejects.toBeInstanceOf(NodeTurnUnavailableError);
    expect(port.prepare).not.toHaveBeenCalled();
  });

  // Review round 1 of #1549 (P1 ② b): the incident branch returns the local spawner before the node branch — a placed
  // card that is also an incident session would run on the main host. A combination the node branch does not support
  // is refused, never run locally.
  it('a placed card that is also an incident session is refused — not run on the main host', async () => {
    const { port, factory } = fakePort();
    const incidentRequest = {
      version: 1,
      incident_id: 'host:devbox-a-dev',
      lifecycle_id: 'lc-0001',
      attempt_id: 'att-0001',
      channel_id: 'C0EAGLEINC',
      parent_ts: '1757600000.000100',
      env: 'dev2',
      summary: 'disk full',
    };
    const built = buildStreamOptions(
      {
        queryEnv: { ...MAIN_ENV },
        session: session({ nodePlacement: PLACEMENT, incidentRequest } as never),
        workingDirectory: WORK_DIR,
        slackContext,
        processOwner: { sessionKey: 'work:C123:1700000000.0002' },
      },
      // With what the incident branch needs, so nothing but the placement could stop it.
      makeDeps({ nodeTurns: port, getIncidentEvidenceConfig: () => ({ baseUrl: 'https://eagle.internal' }) }),
    );
    await expect(built).rejects.toBeInstanceOf(NodeTurnUnavailableError);
    await expect(built).rejects.toThrow(/incident/);
    // No options, so no spawner of either kind: nothing starts, here or on the node.
    expect(port.prepare).not.toHaveBeenCalled();
    expect(factory).not.toHaveBeenCalled();
  });

  it('runs on the node: its folder, the cut env, the remote spawner, and nothing that only means something here', async () => {
    const { port, factory } = fakePort();
    const placed = session({ nodePlacement: PLACEMENT, sessionId: 'sdk-session-1' });
    const missing = path.join(TMP_ROOT, 'main-folder-for-a-node-card');
    const { options } = await buildStreamOptions(
      {
        queryEnv: { ...MAIN_ENV },
        session: placed,
        workingDirectory: missing,
        slackContext,
        processOwner: { sessionKey: 'work:C123:1700000000.0002' },
      },
      makeDeps({ nodeTurns: port }),
    );
    expect(port.prepare).toHaveBeenCalledTimes(1);
    const request = port.prepare.mock.calls[0][0];
    expect(request).toMatchObject({
      sessionKey: 'work:C123:1700000000.0002',
      placement: PLACEMENT,
      model: 'claude-sonnet-4-5',
    });
    // The main env the port cuts from: the turn's own (with its credential) — the port decides what crosses.
    expect(request.mainEnv.ANTHROPIC_API_KEY).toBe('tenant-key-of-owner');
    // #1533: the folder relative to the node's work root, as the port gave it — no node path on the wire.
    expect(options.cwd).toBe('s1');
    expect(options.env).toEqual({ DISABLE_AUTO_COMPACT: '1' });
    expect(options.resume).toBe('sdk-session-1');
    expect(options.model).toBe('claude-sonnet-4-5');
    expect(options.mcpServers).toBeUndefined();
    // #1533: the plugins go to the node by hash (the port's), project settings from the node's own root, its sandbox.
    expect(options.plugins).toEqual([]);
    expect(options.settingSources).toEqual(['project']);
    expect(options.sandbox?.enabled).toBe(true);
    // #1533 (RN-4a deviation 3): the system prompt goes too — on the CLI's stdin, not as a path.
    expect(options.systemPrompt).toBe('SYSTEM PROMPT');
    expect(options.additionalDirectories).toBeUndefined();
    expect((options as { projectConfigRoot?: unknown }).projectConfigRoot).toBeUndefined();
    expect(options.permissionPromptToolName).toBeUndefined();
    // Nothing in the options names a main path or credential.
    const text = JSON.stringify(options, (_k, v) => (typeof v === 'function' ? undefined : v));
    expect(text).not.toContain('/main/');
    expect(text).not.toContain('tenant-key-of-owner');
    expect(text).not.toContain('xoxb');
    // The main host made no folder for it.
    expect(fs.existsSync(missing)).toBe(false);
    // The spawner is the port's.
    expect(() =>
      options.spawnClaudeCodeProcess?.({
        command: 'c',
        args: [],
        cwd: PLACEMENT.workDir,
        env: {},
        signal: new AbortController().signal,
      }),
    ).toThrow('the test does not spawn');
    expect(factory).toHaveBeenCalledTimes(1);
  });

  // RN-10b (review round 1 of #1679, note) — the CLI's wait for a hook answer outlasts the resume window: a hook call
  // caught in a connection drop is answered after the re-attach, or the CLI is ended at the window — it never times
  // out and goes ahead without the main side's verdict.
  it('its policy hook’s timeout outlasts the resume window (a drop never lets a tool through unjudged)', async () => {
    const { port } = fakePort();
    const { options } = await buildStreamOptions(
      {
        queryEnv: { ...MAIN_ENV },
        session: session({ nodePlacement: PLACEMENT }),
        workingDirectory: WORK_DIR,
        slackContext,
      },
      makeDeps({ nodeTurns: port }),
    );
    const entries = options.hooks?.PreToolUse ?? [];
    expect(entries.length).toBeGreaterThan(0);
    for (const entry of entries) {
      expect(entry.onFailure).toBe('block');
      expect(entry.timeout).toBe(NODE_TURN_HOOK_TIMEOUT_S);
      expect(entry.timeout).toBeGreaterThan(RESUME_WINDOW_MS / 1000 + 60);
    }
  });

  it('its policy hook judges Write, Edit and NotebookEdit by the node write boundary (#1534, D7), and lets a read through', async () => {
    const { port } = fakePort();
    const { options } = await buildStreamOptions(
      {
        queryEnv: { ...MAIN_ENV },
        session: session({ nodePlacement: PLACEMENT }),
        workingDirectory: WORK_DIR,
        slackContext,
      },
      makeDeps({ nodeTurns: port }),
    );
    const entries = (options.hooks?.PreToolUse ?? []) as Array<{ hooks: Hook[] }>;
    const hook = entries[0].hooks[0];
    const call = (tool_name: string, tool_input: Record<string, unknown>) =>
      hook({ hook_event_name: 'PreToolUse', tool_name, tool_input, cwd: PLACEMENT.workDir });
    // The port's workspace answers with this host's file system, where the node's folder is a path that does not
    // exist: inside it, the writers pass; outside it, the boundary refuses them.
    for (const [tool, input] of [
      ['Write', { file_path: `${PLACEMENT.workDir}/a.txt`, content: 'x' }],
      ['Edit', { file_path: `${PLACEMENT.workDir}/a.txt`, old_string: 'a', new_string: 'b' }],
      ['NotebookEdit', { notebook_path: `${PLACEMENT.workDir}/n.ipynb`, cell_id: 'c', new_source: 'x' }],
    ] as const) {
      expect((await call(tool, input)).hookSpecificOutput?.permissionDecision, tool).toBe('allow');
      const outside = {
        ...input,
        [tool === 'NotebookEdit' ? 'notebook_path' : 'file_path']: '/Users/owner/elsewhere.txt',
      };
      const out = await call(tool, outside);
      expect(out.hookSpecificOutput?.permissionDecision, tool).toBe('deny');
      expect(out.hookSpecificOutput?.permissionDecisionReason, tool).toMatch(/lands outside/);
    }
    expect(
      (await call('Read', { file_path: `${PLACEMENT.workDir}/a.txt` })).hookSpecificOutput?.permissionDecision,
    ).toBe('allow');
  });

  /**
   * Review round 1 of #1564: the hook judges a path relative to the card's folder where it lands on the node (astra P1 —
   * `ctx.pathCwd`), the node agent's home closed for every speaker (grok · astra P1).
   */
  it('its policy hook judges a relative path from the card’s folder on the node, for every speaker', async () => {
    for (const ownerTurn of [true, false]) {
      const { port } = fakePort();
      const agentHomeFacts: PathFactsHost = {
        ...localPathFacts,
        agentHome: () => ({ home: ['/Users/owner/.soma-agent'], reachable: ['/Users/owner/.soma-agent/plugins'] }),
      };
      port.prepare.mockImplementation(() => ({
        env: { DISABLE_AUTO_COMPACT: '1' },
        factory: (() => {
          throw new Error('the test does not spawn');
        }) as never,
        mcpServers: {},
        clearances: { clear: vi.fn(), pend: vi.fn() },
        cwd: 's1',
        sandbox: 'on' as const,
        ownerTurn,
        workspace: { judge: async <T>(judge: (facts: PathFactsHost) => T) => judge(agentHomeFacts) },
      }));
      const card = session({ nodePlacement: PLACEMENT });
      const { options } = await buildStreamOptions(
        { queryEnv: { ...MAIN_ENV }, session: card, slackContext },
        makeDeps({ nodeTurns: port }),
      );
      const hook = ((options.hooks?.PreToolUse ?? []) as Array<{ hooks: Hook[] }>)[0].hooks[0];
      const out = await hook({
        hook_event_name: 'PreToolUse',
        tool_name: 'Read',
        tool_input: { file_path: '../../.soma-agent/credentials.json' },
        cwd: PLACEMENT.workDir,
      });
      expect(out.hookSpecificOutput?.permissionDecision).toBe('deny');
      expect(out.hookSpecificOutput?.permissionDecisionReason).toMatch(/node agent/);
    }
  });

  it('without the node’s path facts (no answer), its policy hook refuses the writers', async () => {
    const { port } = fakePort();
    port.prepare.mockImplementation(() => ({
      env: { DISABLE_AUTO_COMPACT: '1' },
      factory: (() => {
        throw new Error('the test does not spawn');
      }) as never,
      mcpServers: {},
      clearances: { clear: vi.fn(), pend: vi.fn() },
      cwd: 's1',
      sandbox: 'on' as const,
      ownerTurn: true,
      workspace: {
        judge: async <T>(judge: (facts: PathFactsHost) => T) => judge(noPathFacts('the node did not answer')),
      },
    }));
    const { options } = await buildStreamOptions(
      { queryEnv: { ...MAIN_ENV }, session: session({ nodePlacement: PLACEMENT }), slackContext },
      makeDeps({ nodeTurns: port }),
    );
    const hook = ((options.hooks?.PreToolUse ?? []) as Array<{ hooks: Hook[] }>)[0].hooks[0];
    const out = await hook({
      hook_event_name: 'PreToolUse',
      tool_name: 'Write',
      tool_input: { file_path: `${PLACEMENT.workDir}/a.txt`, content: 'x' },
      cwd: PLACEMENT.workDir,
    });
    expect(out.hookSpecificOutput?.permissionDecision).toBe('deny');
    expect(out.hookSpecificOutput?.permissionDecisionReason).toMatch(/the node's answer/);
  });
});
