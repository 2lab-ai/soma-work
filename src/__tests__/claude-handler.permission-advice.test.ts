/**
 * SSOT 2026-11-02 T2 — the daemon's wiring: `ClaudeHandler` gives its config
 * builder what settles every permission prompt: the policy hook's record of the
 * call, else the advice it left (no second guardian call).
 */
import { describe, expect, it } from 'vitest';
import { permissionAdviceBoard } from '../agent-runtime/policy/permission-advice';
import { ClaudeHandler } from '../claude-handler';
import type { McpManager } from '../mcp-manager';

function settlerOf(handler: ClaudeHandler): ((r: unknown) => Promise<unknown>) | undefined {
  return (handler as unknown as { mcpConfigBuilder: { permissionSettler?: (r: unknown) => Promise<unknown> } })
    .mcpConfigBuilder.permissionSettler;
}

describe('ClaudeHandler — permission prompt wiring', () => {
  it('gives the config builder the settler, which hands over the advice the escalation left', async () => {
    const handler = new ClaudeHandler({ getPluginManager: () => null } as unknown as McpManager);
    const settle = settlerOf(handler);
    expect(settle).toBeTypeOf('function');
    const advice = { recommendation: 'deny' as const, summary: 's', risk: 'r' };
    permissionAdviceBoard.put('work:CADV:1.0', 'Bash', { command: 'rm -rf /' }, advice);
    await expect(
      settle?.({
        scope: 'work:CADV:1.0',
        mode: 'auto',
        user: 'U1',
        toolName: 'Bash',
        input: { command: 'rm -rf /' },
        ruleIds: [],
      }),
    ).resolves.toMatchObject({ decision: 'ask', advice });
  });

  // Z 2026-12-31 — bypass: a prompt the CLI raises for a call the hook allowed is answered here.
  it('answers a prompt for a call the policy hook allowed, by the mode of the turn', async () => {
    const handler = new ClaudeHandler({ getPluginManager: () => null } as unknown as McpManager);
    (handler as unknown as { safetyClassifierCache: unknown }).safetyClassifierCache = {
      classify: async () => ({ verdict: 'ask', reason: 'no guardian in this test' }),
    };
    const settle = settlerOf(handler);
    const call = {
      scope: 'work:CADV:2.0',
      user: 'U1',
      toolName: 'Bash',
      toolUseId: 'toolu_9',
      input: { command: 'rm -f *' },
      ruleIds: [],
    };
    permissionAdviceBoard.pass('work:CADV:2.0', 'toolu_9', 'Bash', call.input, { by: 'policy' });
    await expect(settle?.({ ...call, mode: 'bypass' })).resolves.toMatchObject({ decision: 'allow' });
    await expect(settle?.({ ...call, mode: 'bypass' })).resolves.toMatchObject({ decision: 'ask' });
  });
});
