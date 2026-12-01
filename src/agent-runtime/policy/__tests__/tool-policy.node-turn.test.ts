/**
 * The node-turn case of `evaluateToolPolicy` (#1531, .prd/42 §7 · §8, R15 — V4a.6 unit half; #1534 RN-5, D7): a turn
 * placed on a node without a write boundary for the node's files (`ctx.checkNativeWrite` — RN-5 judges the node's facts
 * there) is refused Write, Edit and NotebookEdit — in every mode, for admins too, before any allow. With the boundary,
 * the boundary decides, as on the main host (`tool-policy.node-write.test.ts`). Everything else decides as before; a
 * turn not on a node is unchanged.
 */
import { describe, expect, it } from 'vitest';
import {
  evaluateToolPolicy,
  NODE_TURN_REFUSED_TOOLS,
  NODE_TURN_WRITE_DENY_MESSAGE,
  type ToolPolicyContext,
} from '../tool-policy';

const USER = 'U0NODEOWNER';
const FILE = '/Users/owner/soma-work/session-1/a.txt';
/** A remote-shell command the deny tier refuses everywhere (spelled in two parts: it is a literal in a test). */
const REMOTE_SHELL = ['ss', 'h prod-host'].join('');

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
const onNode = (over: Partial<ToolPolicyContext> = {}) => ctx({ nodeTurn: { nodeId: 'node_a' }, ...over });

const WRITES: Array<[string, Record<string, unknown>]> = [
  ['Write', { file_path: FILE, content: 'x' }],
  ['Edit', { file_path: FILE, old_string: 'a', new_string: 'b' }],
  ['NotebookEdit', { notebook_path: '/Users/owner/soma-work/session-1/n.ipynb', cell_id: 'c1', new_source: 'x' }],
];

describe('evaluateToolPolicy — a turn placed on a node (R15)', () => {
  it('names exactly the three native file writers', () => {
    expect([...NODE_TURN_REFUSED_TOOLS]).toEqual(['Write', 'Edit', 'NotebookEdit']);
  });

  it('without a write boundary, refuses each of them in every mode, admins included, and tells the model why', () => {
    for (const mode of ['bypass', 'auto', 'legacy'] as const) {
      for (const isAdmin of [false, true]) {
        for (const [tool, input] of WRITES) {
          const r = evaluateToolPolicy(tool, input, onNode({ mode, isAdmin }));
          expect(r.decision, `${mode}/${isAdmin}/${tool}`).toBe('deny');
          expect(r.reason.startsWith('node-turn: ')).toBe(true);
          expect(r.denyMessage).toBe(NODE_TURN_WRITE_DENY_MESSAGE);
        }
      }
    }
  });

  it('with a write boundary (RN-5), the boundary decides: it allows the path, the mode allows the writer', () => {
    const r = evaluateToolPolicy('Write', { file_path: FILE, content: 'x' }, onNode({ checkNativeWrite: () => null }));
    expect(r.decision).toBe('allow');
    const refused = evaluateToolPolicy(
      'Write',
      { file_path: FILE, content: 'x' },
      onNode({ checkNativeWrite: () => 'Write to x lands outside', isAdmin: true }),
    );
    expect(refused).toMatchObject({ decision: 'deny', reason: 'write-boundary: Write to x lands outside' });
  });

  it('the refusal no longer points the model at Bash (#1550): it says the change cannot be made here', () => {
    expect(NODE_TURN_WRITE_DENY_MESSAGE).not.toMatch(/Bash|shell/);
    expect(NODE_TURN_WRITE_DENY_MESSAGE).toMatch(/Do not retry/);
  });

  it('leaves the other tools to the pipeline as before', () => {
    expect(evaluateToolPolicy('Read', { file_path: FILE }, onNode()).decision).toBe('allow');
    expect(evaluateToolPolicy('Bash', { command: 'git status' }, onNode()).decision).toBe('allow');
    expect(evaluateToolPolicy('Bash', { command: REMOTE_SHELL }, onNode()).decision).toBe('deny');
    expect(evaluateToolPolicy('Bash', { command: 'git status' }, onNode({ mode: 'legacy' })).decision).toBe('pass');
  });

  it('a turn not on a node is unchanged: the writers are decided as before', () => {
    for (const [tool, input] of WRITES) {
      expect(evaluateToolPolicy(tool, input, ctx()).decision, tool).toBe('allow');
      expect(evaluateToolPolicy(tool, input, ctx({ mode: 'legacy' })).decision, tool).toBe('pass');
    }
  });
});
