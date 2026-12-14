/**
 * #1534 (RN-5) — a node card's file writes and MCP calls in `evaluateToolPolicy`, the one decision function
 * (rules/permission.md):
 *
 * - D7 / V5.1 · V5.3 (unit half): with the node's write boundary in the context (`checkNativeWrite`, judged on the
 *   node's facts) the native writers are decided by it — inside the card's folder the mode allows them, outside it they
 *   are refused — for admins too, whatever the node's sandbox (it is not in the context at all: D3 off ≠ D7 off). The
 *   secret paths (step 1b) take the node's facts (`ctx.pathFacts`).
 * - the #1534 comment (MCP explicit allow list): at the hook, a call the tiers `pass` on a tool of
 *   `NODE_CARD_MCP_ALLOW` is allowed on the node owner's own turn (`ownerTurn`) — no person asked; on anyone else's turn
 *   (an admin's instruction, D4) it is asked as before; a tool off the list is asked. At an endpoint the list allows
 *   nothing on its own: the call runs on the record the hook's allow made, once.
 */
import { describe, expect, it } from 'vitest';
import { type PathFactsHost, PathFactsUnknown } from '../path-facts';
import {
  evaluateToolPolicy,
  NODE_CARD_MCP_ALLOW,
  NODE_TURN_WRITE_DENY_MESSAGE,
  type ToolPolicyContext,
} from '../tool-policy';

const USER = 'U0NODEOWNER';
const CARD = '/Users/owner/soma-work/card-1';

function ctx(over: Partial<ToolPolicyContext> = {}): ToolPolicyContext {
  return {
    user: USER,
    isAdmin: false,
    mode: 'bypass',
    aborted: false,
    isDangerousRuleDisabled: () => false,
    checkMcpToolPermission: () => null,
    checkEnvSkillPermission: () => null,
    checkEnvPluginMcpPermission: () => null,
    ...over,
  };
}

/** The node's write boundary as the hook builds it: inside the card's folder, null; else a reason. */
const boundary = (toolName: string, input: Record<string, unknown>) => {
  const target = String(input.file_path ?? input.notebook_path ?? '');
  return target.startsWith(`${CARD}/`)
    ? null
    : `${toolName} to ${target} lands outside the session's writable directories (${CARD})`;
};

describe('a node card’s native writes are decided by the node write boundary (D7)', () => {
  const WRITES: Array<[string, Record<string, unknown>]> = [
    ['Write', { file_path: `${CARD}/a.txt`, content: 'x' }],
    ['Edit', { file_path: `${CARD}/a.txt`, old_string: 'a', new_string: 'b' }],
    ['NotebookEdit', { notebook_path: `${CARD}/n.ipynb`, cell_id: 'c1', new_source: 'x' }],
  ];
  const onNode = (over: Partial<ToolPolicyContext> = {}) =>
    ctx({
      nodeTurn: { nodeId: 'node_a', stage: { at: 'hook', ownerTurn: true } },
      checkNativeWrite: boundary,
      ...over,
    });

  it('inside the card’s folder: the mode decides (bypass and auto allow, legacy asks the person)', () => {
    for (const [tool, input] of WRITES) {
      for (const isAdmin of [false, true]) {
        expect(evaluateToolPolicy(tool, input, onNode({ isAdmin })).decision, `${tool}/${isAdmin}`).toBe('allow');
        expect(evaluateToolPolicy(tool, input, onNode({ isAdmin, mode: 'auto' })).decision).toBe('allow');
        expect(evaluateToolPolicy(tool, input, onNode({ isAdmin, mode: 'legacy' })).decision).toBe('ask');
      }
    }
  });

  it('outside it: refused in every mode, admins too, with the boundary’s reason', () => {
    for (const mode of ['bypass', 'auto', 'legacy'] as const) {
      for (const isAdmin of [false, true]) {
        const r = evaluateToolPolicy(
          'Write',
          { file_path: '/Users/owner/.zshrc', content: 'x' },
          onNode({ mode, isAdmin }),
        );
        expect(r.decision, `${mode}/${isAdmin}`).toBe('deny');
        expect(r.reason).toMatch(/^write-boundary: .*lands outside/);
        expect(r.denyMessage).toMatch(/lands outside/);
      }
    }
  });

  it('without the boundary (no facts could be had), the writers are refused — never allowed', () => {
    const r = evaluateToolPolicy('Write', { file_path: `${CARD}/a.txt` }, onNode({ checkNativeWrite: undefined }));
    expect(r).toMatchObject({ decision: 'deny', denyMessage: NODE_TURN_WRITE_DENY_MESSAGE });
  });

  it('the secret paths take the node’s facts (step 1b): without them, a read is refused, not judged on this host', () => {
    const unknown = (): never => {
      throw new PathFactsUnknown('no answer for this path');
    };
    const facts: PathFactsHost = {
      lstat: unknown,
      stat: unknown,
      readlink: unknown,
      realpath: unknown,
      realpathLoose: unknown,
      gitRepository: () => ({ repository: 'no' }),
      homedir: () => '/Users/owner',
      agentHome: () => ({ home: ['/Users/owner/.soma-agent'], reachable: [] }),
    };
    // Facts the node did not give: the read is refused rather than judged on this host.
    const r = evaluateToolPolicy('Read', { file_path: `${CARD}/store/token` }, onNode({ pathFacts: facts }));
    expect(r.decision).toBe('deny');
    expect(r.reason).toMatch(/^devops-secret: /);
  });
});

describe('the node card’s MCP explicit allow list (#1534 comment)', () => {
  const listed = NODE_CARD_MCP_ALLOW[0];
  const hook = (ownerTurn: boolean, over: Partial<ToolPolicyContext> = {}) =>
    ctx({ nodeTurn: { nodeId: 'node_a', stage: { at: 'hook', ownerTurn } }, ...over });

  it('is narrow: read-only tools of soma’s own servers, by exact name', () => {
    expect(NODE_CARD_MCP_ALLOW.length).toBeGreaterThan(0);
    for (const name of NODE_CARD_MCP_ALLOW) {
      expect(name).toMatch(/^mcp__[a-z-]+__[a-z_]+$/);
      expect(name).toMatch(/__(get_|list|check_|cron_list|cron_history|queue_list)/);
    }
    // Nothing that sends, changes, runs a command or reaches a host.
    for (const name of NODE_CARD_MCP_ALLOW) {
      expect(name).not.toMatch(
        /send|create|delete|update|run|exec|query|enter|done|cancel|try|request|revoke|login|phone|gh_/,
      );
    }
  });

  // Review round 1 of #1564 (astra P2): a listed tool returns the speaker's own data only — an admin's `cron_list` is
  // every user's jobs and `queue_list` the whole host's queue, so neither is on the list.
  it('holds no tool that answers with more than the speaker’s own data', () => {
    expect(NODE_CARD_MCP_ALLOW).not.toContain('mcp__cron__cron_list');
    expect(NODE_CARD_MCP_ALLOW).not.toContain('mcp__work-queue__queue_list');
    expect([...NODE_CARD_MCP_ALLOW].sort()).toEqual(
      [
        'mcp__slack-mcp__get_thread_messages',
        'mcp__model-command__list',
        'mcp__cron__cron_history',
        'mcp__mcp-tool-permission__check_permission',
      ].sort(),
    );
  });

  it('on the node owner’s own turn, a listed tool the tiers pass is allowed — in legacy, auto and bypass', () => {
    for (const mode of ['legacy', 'auto', 'bypass'] as const) {
      const r = evaluateToolPolicy(listed, {}, hook(true, { mode }));
      expect(r.decision, mode).toBe('allow');
      expect(r.reason).toMatch(/node-card: .* on the node owner’s list/);
    }
  });

  it('on anyone else’s turn (an admin’s instruction, D4) the same call is asked', () => {
    for (const isAdmin of [false, true]) {
      expect(evaluateToolPolicy(listed, {}, hook(false, { isAdmin })).decision).toBe('ask');
    }
  });

  it('a tool off the list is asked on the owner’s legacy turn (in auto and bypass the owner’s turn runs it, main parity)', () => {
    const legacy = { mode: 'legacy' } as const;
    expect(evaluateToolPolicy('mcp__model-command__run', { commandId: 'X' }, hook(true, legacy)).decision).toBe('ask');
    expect(evaluateToolPolicy('mcp__slack-mcp__send_thread_message', { text: 'x' }, hook(true, legacy)).decision).toBe(
      'ask',
    );
    // Near misses of a listed name are off the list.
    expect(evaluateToolPolicy(`${listed}x`, {}, hook(true, legacy)).decision).toBe('ask');
    expect(evaluateToolPolicy(listed.toUpperCase(), {}, hook(true, legacy)).decision).toBe('ask');
    for (const mode of ['auto', 'bypass'] as const) {
      const r = evaluateToolPolicy('mcp__slack-mcp__send_thread_message', { text: 'x' }, hook(true, { mode }));
      expect(r.decision, mode).toBe('allow');
      expect(r.reason).toMatch(/runs as on the main host/);
    }
  });

  it('the tiers’ deny still wins over the list (a revoked grant, a plan not started)', () => {
    const denied = hook(true, { checkMcpToolPermission: () => 'no grant' });
    expect(evaluateToolPolicy(listed, {}, denied).decision).toBe('deny');
    const planning = hook(true, { checkPlanPending: () => 'plan not started' });
    expect(evaluateToolPolicy(listed, {}, planning).decision).toBe('deny');
  });

  it('at an endpoint the list allows nothing without the hook’s record', () => {
    const endpoint = (cleared: string | null) =>
      ctx({ nodeTurn: { nodeId: 'node_a', stage: { at: 'endpoint', turnAlive: true, cleared: () => cleared } } });
    expect(evaluateToolPolicy(listed, {}, endpoint(null)).decision).toBe('deny');
    expect(evaluateToolPolicy(listed, {}, endpoint('rec_1'))).toMatchObject({ decision: 'allow', clearance: 'rec_1' });
  });
});
