/**
 * The node-card case of `evaluateToolPolicy` (#1532, .prd/42 §4.1, R4 · R5 — V4b.5): on a node card, at the hook a
 * `pass` is an `ask` (legacy, auto and bypass alike); at a node endpoint a call runs only when the turn is alive and
 * the tiers did not deny it, and either a clearance record of it exists (the allow then names it — even when the tiers
 * allow) or the tiers allow it outright; `pass`, `ask` and `classify` without a record are denied. A card not on a node,
 * or a node turn without a stage, is decided exactly as before. No allow comes from anywhere but the tiers or a record.
 */
import { describe, expect, it } from 'vitest';
import {
  evaluateToolPolicy,
  NODE_CARD_NO_CLEARANCE_MESSAGE,
  NODE_CARD_TURN_ENDED_MESSAGE,
  type NodeTurnStage,
  type ToolPolicyContext,
  type ToolPolicyResult,
} from '../tool-policy';

const USER = 'U0NODEOWNER';
const MCP_TOOL = 'mcp__model-command__run';
const EVIDENCE_TOOL = 'mcp__incident-evidence__read';
/** A remote-shell command the deny tier refuses everywhere (spelled in two parts: it is a literal in a test). */
const REMOTE_SHELL = ['ss', 'h prod-host'].join('');
/** A Bash command auto mode hands to the classifier (a dangerous-rule hit). */
const DANGEROUS = 'rm -rf /';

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
const HOOK: NodeTurnStage = { at: 'hook' };
const endpoint = (cleared: string | null, turnAlive = true): NodeTurnStage => ({
  at: 'endpoint',
  turnAlive,
  cleared: () => cleared,
});
const onNode = (stage: NodeTurnStage | undefined, over: Partial<ToolPolicyContext> = {}) =>
  ctx({ nodeTurn: { nodeId: 'node_a', ...(stage ? { stage } : {}) }, ...over });
/** The tiers' result alone: the same context without the node. */
const tiers = (tool: string, input: Record<string, unknown>, over: Partial<ToolPolicyContext> = {}) =>
  evaluateToolPolicy(tool, input, ctx(over));

describe('evaluateToolPolicy — the node-card case at the hook (V4b.5)', () => {
  it('asks instead of passing, in legacy, auto and bypass alike', () => {
    for (const mode of ['legacy', 'auto', 'bypass'] as const) {
      expect(tiers(MCP_TOOL, {}, { mode }).decision).toBe('pass');
      const r = evaluateToolPolicy(MCP_TOOL, { a: 1 }, onNode(HOOK, { mode }));
      expect(r.decision, mode).toBe('ask');
      expect(r.reason).toMatch(/^node-card: /);
      expect(r.clearance).toBeUndefined();
    }
  });

  it('leaves every other decision as the tiers made it (allow, deny, classify)', () => {
    const allow = evaluateToolPolicy('Bash', { command: 'ls' }, onNode(HOOK, { mode: 'bypass' }));
    expect(allow).toEqual(tiers('Bash', { command: 'ls' }, { mode: 'bypass' }));
    expect(allow.decision).toBe('allow');
    const deny = evaluateToolPolicy('Bash', { command: REMOTE_SHELL }, onNode(HOOK));
    expect(deny.decision).toBe('deny');
    expect(deny).toEqual(tiers('Bash', { command: REMOTE_SHELL }));
    const classify = evaluateToolPolicy('Bash', { command: DANGEROUS }, onNode(HOOK, { mode: 'auto' }));
    expect(classify.decision).toBe('classify');
    // The native writers stay refused (step 0, #1531).
    expect(evaluateToolPolicy('Write', { file_path: '/w/a', content: '' }, onNode(HOOK)).decision).toBe('deny');
  });
});

describe('evaluateToolPolicy — the node owner’s own turn runs as on the main host (main parity)', () => {
  const OWNER_HOOK: NodeTurnStage = { at: 'hook', ownerTurn: true };
  /** Tools the tiers pass in auto and bypass: an MCP call, a skill, the writers outside the native list. */
  const PASSED = [MCP_TOOL, 'mcp__slack-mcp__send_thread_message', 'mcp__server-tools__db_query', 'Skill', 'Artifact'];

  it('auto and bypass: a call the tiers pass is allowed at the hook, as the main host’s SDK runs it unasked', () => {
    for (const mode of ['auto', 'bypass'] as const) {
      for (const isAdmin of [false, true]) {
        for (const tool of PASSED) {
          expect(tiers(tool, {}, { mode, isAdmin }).decision, `${mode}/${tool}`).toBe('pass');
          const r = evaluateToolPolicy(tool, {}, onNode(OWNER_HOOK, { mode, isAdmin }));
          expect(r, `${mode}/${isAdmin}/${tool}`).toEqual({
            decision: 'allow',
            reason: `node-card: ${tool} on node node_a runs as on the main host (${mode}, the node owner’s own turn)`,
          });
        }
      }
    }
  });

  it('legacy: the owner is asked, as the SDK asks every call on the main host', () => {
    for (const tool of PASSED) {
      expect(evaluateToolPolicy(tool, {}, onNode(OWNER_HOOK, { mode: 'legacy' })).decision, tool).toBe('ask');
    }
  });

  it('anyone else’s turn (an admin’s instruction, R16) is asked in every mode — the node owner never borrows it', () => {
    for (const mode of ['legacy', 'auto', 'bypass'] as const) {
      for (const stage of [HOOK, { at: 'hook', ownerTurn: false } as const]) {
        for (const isAdmin of [false, true]) {
          const r = evaluateToolPolicy(MCP_TOOL, {}, onNode(stage, { mode, isAdmin }));
          expect(r.decision, `${mode}/${isAdmin}`).toBe('ask');
        }
      }
    }
  });

  it('the tiers still decide first on the owner’s turn: their deny and classify stand', () => {
    const denied = onNode(OWNER_HOOK, { checkMcpToolPermission: () => 'no grant' });
    expect(evaluateToolPolicy(MCP_TOOL, {}, denied)).toEqual(
      tiers(MCP_TOOL, {}, { checkMcpToolPermission: () => 'no grant' }),
    );
    expect(evaluateToolPolicy(MCP_TOOL, {}, denied).decision).toBe('deny');
    const classify = evaluateToolPolicy('Bash', { command: DANGEROUS }, onNode(OWNER_HOOK, { mode: 'auto' }));
    expect(classify.decision).toBe('classify');
    expect(evaluateToolPolicy('Write', { file_path: '/w/a', content: '' }, onNode(OWNER_HOOK)).decision).toBe('deny');
  });

  it('an endpoint is unchanged: without the hook’s record the call is refused, on the owner’s turn too', () => {
    for (const mode of ['auto', 'bypass'] as const) {
      expect(evaluateToolPolicy(MCP_TOOL, {}, onNode(endpoint(null), { mode })).decision).toBe('deny');
      expect(evaluateToolPolicy(MCP_TOOL, {}, onNode(endpoint('rec-1'), { mode }))).toMatchObject({
        decision: 'allow',
        clearance: 'rec-1',
      });
    }
  });
});

describe('evaluateToolPolicy — the node-card case at an endpoint (V4b.5)', () => {
  it('a clearance record makes an allow that names it — even when the tiers allow outright', () => {
    for (const mode of ['legacy', 'auto', 'bypass'] as const) {
      const r = evaluateToolPolicy(MCP_TOOL, { a: 1 }, onNode(endpoint('rec-1'), { mode }));
      expect(r).toEqual({ decision: 'allow', reason: 'node-card: cleared by record rec-1', clearance: 'rec-1' });
    }
    const incident = { incidentReadOnly: { allowedMcpTools: [EVIDENCE_TOOL] } };
    expect(tiers(EVIDENCE_TOOL, {}, incident).decision).toBe('allow');
    const r = evaluateToolPolicy(EVIDENCE_TOOL, {}, onNode(endpoint('rec-2'), incident));
    expect(r.decision).toBe('allow');
    expect(r.clearance).toBe('rec-2');
  });

  it('without a record, only the tiers’ allow is an allow (and names no record)', () => {
    const incident = { incidentReadOnly: { allowedMcpTools: [EVIDENCE_TOOL] } };
    const r = evaluateToolPolicy(EVIDENCE_TOOL, {}, onNode(endpoint(null), incident));
    expect(r).toEqual(tiers(EVIDENCE_TOOL, {}, incident));
    expect(r.decision).toBe('allow');
    expect(r.clearance).toBeUndefined();
  });

  it('without a record, pass and classify are denied — in every mode', () => {
    for (const mode of ['legacy', 'auto', 'bypass'] as const) {
      const r = evaluateToolPolicy(MCP_TOOL, {}, onNode(endpoint(null), { mode }));
      expect(r.decision, mode).toBe('deny');
      expect(r.reason).toBe(`node-card: no clearance for ${MCP_TOOL} on node node_a (policy: pass)`);
      expect(r.denyMessage).toBe(NODE_CARD_NO_CLEARANCE_MESSAGE);
    }
    const classify = evaluateToolPolicy('Bash', { command: DANGEROUS }, onNode(endpoint(null), { mode: 'auto' }));
    expect(classify.decision).toBe('deny');
    expect(classify.reason).toMatch(/\(policy: classify\)$/);
  });

  it('the tiers’ deny wins over a record', () => {
    const r = evaluateToolPolicy(MCP_TOOL, {}, onNode(endpoint('rec-1'), { checkMcpToolPermission: () => 'no grant' }));
    expect(r.decision).toBe('deny');
    expect(r.reason).toBe('mcp-permission: no grant');
    expect(r.clearance).toBeUndefined();
  });

  it('a turn that has ended runs nothing — not with a record, not with the tiers’ allow', () => {
    const incident = { incidentReadOnly: { allowedMcpTools: [EVIDENCE_TOOL] } };
    for (const cleared of ['rec-1', null]) {
      const r = evaluateToolPolicy(EVIDENCE_TOOL, {}, onNode(endpoint(cleared, false), incident));
      expect(r.decision).toBe('deny');
      expect(r.reason).toBe('node-card: the turn on node node_a has ended');
      expect(r.denyMessage).toBe(NODE_CARD_TURN_ENDED_MESSAGE);
    }
  });

  it('asks the lookup about exactly the call being judged', () => {
    const seen: Array<[string, Record<string, unknown>]> = [];
    const stage: NodeTurnStage = {
      at: 'endpoint',
      turnAlive: true,
      cleared: (tool, input) => {
        seen.push([tool, input]);
        return null;
      },
    };
    evaluateToolPolicy(MCP_TOOL, { q: 'x' }, onNode(stage));
    expect(seen).toEqual([[MCP_TOOL, { q: 'x' }]]);
  });
});

describe('evaluateToolPolicy — the node-card case changes nothing elsewhere', () => {
  it('a card not on a node, and a node turn without a stage, are decided as before', () => {
    for (const mode of ['legacy', 'auto', 'bypass'] as const) {
      expect(evaluateToolPolicy(MCP_TOOL, {}, ctx({ mode })).decision).toBe('pass');
      expect(evaluateToolPolicy(MCP_TOOL, {}, onNode(undefined, { mode })).decision).toBe('pass');
    }
  });
});

describe('no allow outside the policy (rules/permission.md check 1, V4b.5)', () => {
  it('every node-card allow is the tiers’ allow or names the record it came from', () => {
    const tools: Array<[string, Record<string, unknown>]> = [
      [MCP_TOOL, {}],
      [EVIDENCE_TOOL, {}],
      ['Bash', { command: 'ls' }],
      ['Bash', { command: DANGEROUS }],
      ['Bash', { command: REMOTE_SHELL }],
      ['Read', { file_path: '/w/a' }],
      ['Skill', { skill: 'x' }],
    ];
    const contexts: Array<Partial<ToolPolicyContext>> = [
      {},
      { isAdmin: true },
      { checkMcpToolPermission: () => 'no grant' },
      { incidentReadOnly: { allowedMcpTools: [EVIDENCE_TOOL] } },
    ];
    const stages: NodeTurnStage[] = [
      HOOK,
      endpoint(null),
      endpoint('rec-9'),
      endpoint('rec-9', false),
      endpoint(null, false),
    ];
    let checked = 0;
    for (const mode of ['legacy', 'auto', 'bypass'] as const) {
      for (const over of contexts) {
        for (const [tool, input] of tools) {
          const base: ToolPolicyResult = tiers(tool, input, { mode, ...over });
          for (const stage of stages) {
            const r = evaluateToolPolicy(tool, input, onNode(stage, { mode, ...over }));
            checked += 1;
            if (stage.at === 'hook') {
              expect(r.decision).not.toBe('pass');
              expect(r.decision === 'ask' ? base.decision === 'pass' : r.decision === base.decision).toBe(true);
              continue;
            }
            expect(['allow', 'deny']).toContain(r.decision);
            if (r.decision === 'allow') {
              expect(base.decision).not.toBe('deny');
              expect(stage.turnAlive).toBe(true);
              const fromRecord = r.clearance !== undefined && r.clearance === stage.cleared(tool, input);
              expect(fromRecord || (r.clearance === undefined && base.decision === 'allow')).toBe(true);
            }
          }
        }
      }
    }
    expect(checked).toBe(3 * contexts.length * tools.length * stages.length);
  });
});
