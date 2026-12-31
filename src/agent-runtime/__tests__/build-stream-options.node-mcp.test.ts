/**
 * `buildStreamOptions` and a node card's MCP (#1532, .prd/42 §2 · §4.1, R4 – R6).
 *
 * - The node branch hands the port the turn's MCP servers, its permission prompt tool and its policy — the same
 *   context as the hook's, at the stage the endpoint gives — and takes back the servers the node gets.
 * - The policy hook of a node card records: an allow (the policy's, or the guardian's) as a clearance, an ask — a pass
 *   turned ask, or the guardian's ask — as a pending record; a pass never leaves the hook on a node card.
 * - golden: a card without a placement keeps its MCP servers and prompt tool, and its hook passes an MCP call (no ask,
 *   no record).
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import type { McpConfig, SlackContext } from '../../mcp-config-builder';
import type { ConversationSession } from '../../types';
import { type BuildStreamOptionsDeps, buildStreamOptions } from '../claude-code/build-stream-options';
import type { NodeTurnRequest, NodeTurnsPort } from '../node-placement';
import { localPathFacts, type PathFactsHost } from '../policy/path-facts';
import { permissionAdviceBoard } from '../policy/permission-advice';

const USER = 'U0NODEMCP01';
const WORK_DIR = `/tmp/${USER}/session_node_mcp_test`;
fs.mkdirSync(WORK_DIR, { recursive: true });
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'node-mcp-tmp-'));
afterAll(() => {
  fs.rmSync(WORK_DIR, { recursive: true, force: true });
  fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});

const PLACEMENT = { nodeId: 'node_mcp_0123456789', workDir: '/Users/owner/soma-work/s1', repo: 'owner/repo' };
const MAIN_ENV = { PATH: '/usr/bin', ANTHROPIC_API_KEY: 'tenant-key-of-owner' };
const PROMPT_TOOL = 'mcp__permission-prompt__permission_prompt';
const SLACK_MCP = { command: 'node', args: ['/main/mcp/slack.js'], env: { SLACK_BOT_TOKEN: 'xoxb-main' } };
const PROMPT_SERVER = { type: 'sdk', name: 'permission-prompt', instance: {} };

function makeDeps(
  mode: 'auto' | 'bypass' | 'legacy',
  overrides: Partial<BuildStreamOptionsDeps> = {},
): BuildStreamOptionsDeps {
  const mcpConfig = {
    permissionMode: mode === 'legacy' ? 'default' : 'bypassPermissions',
    userBypass: mode !== 'legacy',
    somaPermissionMode: mode,
    allowDangerouslySkipPermissions: mode !== 'legacy',
    mcpServers: { 'slack-mcp': SLACK_MCP, 'permission-prompt': PROMPT_SERVER },
    permissionPromptToolName: PROMPT_TOOL,
  } as unknown as McpConfig;
  return {
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    getEffectivePluginPaths: () => [],
    buildModelCommandContext: () => undefined,
    mcpConfigBuilder: { buildConfig: vi.fn(async () => mcpConfig) },
    promptBuilder: { buildSystemPrompt: vi.fn(() => 'SYSTEM PROMPT') },
    sessionRegistry: {
      getSessionKey: vi.fn(() => 'work:C123:1.1'),
      isDangerousRuleDisabled: vi.fn(() => false),
      getSession: vi.fn(() => undefined),
      getSessionByKey: vi.fn(() => undefined),
    } as unknown as BuildStreamOptionsDeps['sessionRegistry'],
    checkMcpToolPermission: vi.fn(() => null),
    claudeTmpRoot: TMP_ROOT,
    ...overrides,
  };
}

const slackContext = { user: USER, channel: 'C123', threadTs: '1.1' } as SlackContext;

function session(over: Partial<ConversationSession> = {}): ConversationSession {
  return {
    ownerId: USER,
    channelId: 'C123',
    threadTs: '1.1',
    isActive: true,
    lastActivity: new Date(),
    userId: USER,
    model: 'claude-sonnet-4-5',
    ...over,
  } as ConversationSession;
}

function fakePort(servers: Record<string, unknown>, ownerTurn = true) {
  const clearances = { clear: vi.fn(), pend: vi.fn() };
  const requests: NodeTurnRequest[] = [];
  const port: NodeTurnsPort = {
    prepare: (request) => {
      requests.push(request);
      return {
        env: {},
        factory: (() => undefined) as never,
        mcpServers: servers,
        clearances,
        cwd: 's1',
        sandbox: 'on',
        ownerTurn,
        workspace: { judge: async <T>(judge: (facts: PathFactsHost) => T) => judge(localPathFacts) },
      };
    },
  };
  return { port, clearances, requests };
}

type Hook = (
  input: unknown,
  toolUseId?: string,
) => Promise<{ continue?: boolean; hookSpecificOutput?: { permissionDecision?: string } }>;

function hookOf(options: { hooks?: { PreToolUse?: unknown } }) {
  const entries = (options.hooks?.PreToolUse ?? []) as Array<{ hooks: Hook[] }>;
  const hook = entries[0].hooks[0];
  return (tool_name: string, tool_input: Record<string, unknown>, toolUseId?: string) =>
    hook({ hook_event_name: 'PreToolUse', tool_name, tool_input, cwd: PLACEMENT.workDir }, toolUseId);
}

async function placed(
  mode: 'auto' | 'bypass' | 'legacy',
  servers: Record<string, unknown>,
  deps: Partial<BuildStreamOptionsDeps> = {},
  ownerTurn = true,
) {
  const fake = fakePort(servers, ownerTurn);
  const { options } = await buildStreamOptions(
    {
      queryEnv: { ...MAIN_ENV },
      session: session({ nodePlacement: PLACEMENT }),
      workingDirectory: WORK_DIR,
      slackContext,
      processOwner: { sessionKey: 'work:C123:1.1' },
    },
    makeDeps(mode, { nodeTurns: fake.port, ...deps }),
  );
  return { options, ...fake };
}

describe('buildStreamOptions — a node card’s MCP goes through the node-turn port', () => {
  it('hands the port the turn’s servers, prompt tool and policy, and uses the servers it gives back', async () => {
    const wire = {
      'slack-mcp': { type: 'stdio', command: 'soma-agent', args: ['mcp-relay', 'relay_0123456789ab'] },
      'permission-prompt': PROMPT_SERVER,
    };
    const { options, requests } = await placed('auto', wire);
    expect(requests).toHaveLength(1);
    expect(requests[0].mcpServers).toEqual({ 'slack-mcp': SLACK_MCP, 'permission-prompt': PROMPT_SERVER });
    expect(requests[0].permissionPromptToolName).toBe(PROMPT_TOOL);
    expect(typeof requests[0].policy).toBe('function');
    expect(options.mcpServers).toBe(wire);
    expect(options.permissionPromptToolName).toBe(PROMPT_TOOL);
  });

  it('no prompt tool when the port gives the node no prompt server, and no MCP at all when it gives none', async () => {
    const only = { 'slack-mcp': { type: 'stdio', command: 'soma-agent', args: ['mcp-relay', 'relay_0123456789ab'] } };
    expect((await placed('auto', only)).options.permissionPromptToolName).toBeUndefined();
    const none = (await placed('auto', {})).options;
    expect(none.mcpServers).toBeUndefined();
    expect(none.permissionPromptToolName).toBeUndefined();
  });

  it('the policy the port gets is the hook’s context at the endpoint stage', async () => {
    const { requests } = await placed('bypass', {}, { checkMcpToolPermission: vi.fn(() => null) });
    const policy = requests[0].policy as NonNullable<NodeTurnRequest['policy']>;
    const endpoint = (cleared: string | null, turnAlive = true) =>
      ({ at: 'endpoint', turnAlive, cleared: () => cleared }) as const;
    expect(policy('mcp__slack-mcp__send_file', {}, endpoint(null)).decision).toBe('deny');
    expect(policy('mcp__slack-mcp__send_file', {}, endpoint('rec')).clearance).toBe('rec');
    expect(policy('mcp__slack-mcp__send_file', {}, endpoint('rec', false)).decision).toBe('deny');
    expect(policy('mcp__slack-mcp__send_file', {}, { at: 'hook' }).decision).toBe('ask');
    // Step 0 still holds at every stage.
    expect(policy('Write', { file_path: '/x', content: '' }, endpoint('rec')).decision).toBe('deny');
  });
});

describe('buildStreamOptions — the node card’s MCP list at the hook (#1534)', () => {
  it('on the node owner’s turn a listed tool is allowed and recorded as a clearance; on anyone else’s it is asked', async () => {
    const owners = await placed('bypass', {});
    const out = await hookOf(owners.options)('mcp__model-command__list', {});
    expect(out.hookSpecificOutput?.permissionDecision).toBe('allow');
    expect(owners.clearances.clear).toHaveBeenCalledWith('mcp__model-command__list', {});
    const admins = await placed('bypass', {}, {}, false);
    const asked = await hookOf(admins.options)('mcp__model-command__list', {});
    expect(asked.hookSpecificOutput?.permissionDecision).toBe('ask');
    expect(admins.clearances.pend).toHaveBeenCalledWith('mcp__model-command__list', {});
    expect(admins.clearances.clear).not.toHaveBeenCalled();
  });

  it('the turn’s session owner and thread go to the port (V5.5 · V5.6)', async () => {
    const { requests } = await placed('bypass', {});
    expect(requests[0].sessionOwner).toBe(session({}).ownerId);
    expect(requests[0].thread).toEqual({ channel: slackContext.channel, threadTs: slackContext.threadTs });
  });
});

describe('buildStreamOptions — a node card’s hook records its clearances (R4)', () => {
  it('on anyone else’s turn a pass is an ask, in every mode — and the call is put to the person as a pending record', async () => {
    for (const mode of ['auto', 'bypass', 'legacy'] as const) {
      const { options, clearances } = await placed(mode, {}, {}, false);
      const out = await hookOf(options)('mcp__slack-mcp__send_file', { file_path: '/x' });
      expect(out.hookSpecificOutput?.permissionDecision, mode).toBe('ask');
      expect(clearances.pend).toHaveBeenCalledWith('mcp__slack-mcp__send_file', { file_path: '/x' });
      expect(clearances.clear).not.toHaveBeenCalled();
    }
  });

  it('on the node owner’s own turn a pass runs as on the main host in auto and bypass (a clearance), legacy asks', async () => {
    for (const mode of ['auto', 'bypass'] as const) {
      const { options, clearances } = await placed(mode, {});
      const out = await hookOf(options)('mcp__slack-mcp__send_file', { file_path: '/x' });
      expect(out.hookSpecificOutput?.permissionDecision, mode).toBe('allow');
      expect(clearances.clear).toHaveBeenCalledWith('mcp__slack-mcp__send_file', { file_path: '/x' });
      expect(clearances.pend).not.toHaveBeenCalled();
    }
    const { options, clearances } = await placed('legacy', {});
    const out = await hookOf(options)('mcp__slack-mcp__send_file', { file_path: '/x' });
    expect(out.hookSpecificOutput?.permissionDecision).toBe('ask');
    expect(clearances.pend).toHaveBeenCalledWith('mcp__slack-mcp__send_file', { file_path: '/x' });
  });

  it('a policy allow is recorded as a clearance', async () => {
    const { options, clearances } = await placed('bypass', {});
    const out = await hookOf(options)('Bash', { command: 'ls' });
    expect(out.hookSpecificOutput?.permissionDecision).toBe('allow');
    expect(clearances.clear).toHaveBeenCalledWith('Bash', { command: 'ls' });
  });

  it('the guardian’s allow is a clearance, its ask a pending record', async () => {
    const verdicts = ['allow', 'ask'] as const;
    for (const verdict of verdicts) {
      const { options, clearances } = await placed(
        'auto',
        {},
        {
          safetyClassifier: { classify: vi.fn(async () => ({ verdict, reason: 'test' })) } as never,
        },
      );
      const out = await hookOf(options)('Bash', { command: 'rm -rf /' });
      expect(out.hookSpecificOutput?.permissionDecision).toBe(verdict);
      expect(verdict === 'allow' ? clearances.clear : clearances.pend).toHaveBeenCalledWith('Bash', {
        command: 'rm -rf /',
      });
    }
  });

  // Z 2026-12-31 — the id on a prompt from a node is the node's word: a record under it would let a prompt for another
  // call be answered without the person.
  it('an allowed call leaves no record for the permission prompt', async () => {
    const { options } = await placed('bypass', {});
    const out = await hookOf(options)('Bash', { command: 'ls' }, 'toolu_node');
    expect(out.hookSpecificOutput?.permissionDecision).toBe('allow');
    expect(permissionAdviceBoard.takePass('work:C123:1.1', 'toolu_node', 'Bash', { command: 'ls' })).toBeUndefined();
  });

  it('a deny records nothing', async () => {
    const { options, clearances } = await placed('bypass', {});
    // A remote-shell command the deny tier refuses everywhere (spelled in two parts: it is a literal in a test).
    const out = await hookOf(options)('Bash', { command: ['ss', 'h prod-host'].join('') });
    expect(out.hookSpecificOutput?.permissionDecision).toBe('deny');
    expect(clearances.clear).not.toHaveBeenCalled();
    expect(clearances.pend).not.toHaveBeenCalled();
  });
});

describe('buildStreamOptions — a card without a placement (golden)', () => {
  it('keeps its MCP servers and prompt tool, and its hook passes an MCP call — no ask, nothing recorded', async () => {
    const fake = fakePort({});
    const { options } = await buildStreamOptions(
      { queryEnv: { ...MAIN_ENV }, session: session(), workingDirectory: WORK_DIR, slackContext },
      makeDeps('auto', { nodeTurns: fake.port }),
    );
    expect(fake.requests).toHaveLength(0);
    expect(Object.keys(options.mcpServers ?? {}).sort()).toEqual(['permission-prompt', 'slack-mcp']);
    expect(options.permissionPromptToolName).toBe(PROMPT_TOOL);
    const out = await hookOf(options)('mcp__slack-mcp__send_file', { file_path: '/x' });
    expect(out).toEqual({ continue: true });
    expect(fake.clearances.clear).not.toHaveBeenCalled();
    expect(fake.clearances.pend).not.toHaveBeenCalled();
  });
});
