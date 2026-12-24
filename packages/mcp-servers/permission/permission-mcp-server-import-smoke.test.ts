import { describe, expect, it } from 'vitest';

describe('permission-mcp-server import smoke', () => {
  it('resolves SlackPermissionMessenger from process-shared/permission and constructs the server', async () => {
    const { createPermissionPromptHandler } = await import('./permission-mcp-server.js');
    const handler = createPermissionPromptHandler({
      slackToken: 'xoxb-smoke-test-token',
      slackContext: { channel: 'C1', user: 'U1' },
    });
    expect(typeof handler.handleTool).toBe('function');
  });

  it('exposes PermissionRuleSummary-shaped overridableRules path on buildRequestBlocks', async () => {
    const { SlackPermissionMessenger } = await import('@soma/process-shared/permission/slack-messenger.js');
    // WebClient is unused in buildRequestBlocks — pass a stub.
    const messenger = new SlackPermissionMessenger({} as never);
    const blocks = messenger.buildRequestBlocks('Bash', { command: 'rm -rf /' }, 'app-1', 'U1', [
      { id: 'rm-recursive', label: 'rm -rf', description: 'recursive delete' },
    ]);
    interface ActionsBlock {
      type: 'actions';
      elements: ReadonlyArray<{ action_id: string }>;
    }
    const actions = blocks.find((b: { type: string }): b is ActionsBlock => b.type === 'actions');
    expect(actions).toBeDefined();
    if (!actions) return;
    // 3 base buttons + override button when overridableRules is non-empty
    expect(actions.elements).toHaveLength(4);
    expect(actions.elements[3].action_id).toBe('approve_disable_rule_session');
  });
});
