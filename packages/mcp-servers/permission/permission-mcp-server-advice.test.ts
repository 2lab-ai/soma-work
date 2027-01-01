/**
 * SSOT 2026-11-02 T2 — the prompt tool has the call settled BEFORE it writes the
 * prompt and posts the card. `allow` answers the CLI at once: no record, no card.
 * `ask` stores the AI's advice on the pending approval (so the dashboard shows
 * the same advice) and posts the card in its colour. A settler that fails never
 * answers for the person: the card goes out with no advice.
 */

import { sharedStore } from '@soma/process-shared/permission/shared-store.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createPermissionPromptHandler, type PermissionPromptSettler } from './permission-mcp-server.js';

const DENY = { recommendation: 'deny' as const, summary: '홈 폴더를 지웁니다', risk: '되돌릴 수 없습니다' };

function setup(settle: PermissionPromptSettler) {
  const handler = createPermissionPromptHandler({
    slackToken: 'xoxb-advice-test',
    slackContext: { channel: 'C1', threadTs: '1.000', user: 'U1' },
    settle,
  });
  const order: string[] = [];
  const stored: any[] = [];
  vi.spyOn(sharedStore, 'storePendingApproval').mockImplementation(async (_id, approval) => {
    order.push('store');
    stored.push(approval);
  });
  vi.spyOn(sharedStore, 'cleanup').mockResolvedValue(undefined);
  vi.spyOn(sharedStore, 'waitForPermissionResponse').mockResolvedValue({ behavior: 'deny', message: 'Denied by user' });
  const messenger = (handler as unknown as { messenger: any }).messenger;
  const send = vi.spyOn(messenger, 'sendPermissionRequest').mockImplementation(async () => {
    order.push('post');
    return { ts: '2.000', channel: 'C1' };
  });
  vi.spyOn(handler as any, 'deletePermissionMessage').mockResolvedValue(undefined);
  return { handler, order, stored, send };
}

afterEach(() => vi.restoreAllMocks());

describe('permission_prompt — AI advice', () => {
  it('asks for the advice first, stores it, and posts the card with it', async () => {
    const settle = vi.fn<PermissionPromptSettler>();
    const { handler, order, stored, send } = setup(settle);
    settle.mockImplementation(async () => {
      order.push('advice');
      return { decision: 'ask', advice: DENY };
    });

    await handler.handleTool('permission_prompt', { tool_name: 'Bash', input: { command: 'rm -rf ~' } });

    // Once more when the card is up (`PendingApproval.posted`).
    expect(order).toEqual(['advice', 'store', 'post', 'store']);
    expect(settle).toHaveBeenCalledWith(expect.objectContaining({ toolName: 'Bash', input: { command: 'rm -rf ~' } }));
    expect(stored[0].advice).toEqual(DENY);
    const [, blocks, , advice] = send.mock.calls[0] as unknown as [unknown, unknown[], string, unknown];
    expect(advice).toEqual(DENY);
    expect(JSON.stringify(blocks)).toContain('🔴');
  });

  it('posts the card with no advice when the settler throws', async () => {
    const { handler, stored, send } = setup(async () => {
      throw new Error('guardian down');
    });
    await handler.handleTool('permission_prompt', { tool_name: 'Bash', input: { command: 'ls' } });
    expect(stored[0].advice).toBeUndefined();
    expect(send).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(send.mock.calls[0][1])).toContain('AI 추천 없음');
  });

  // Z 2026-12-31 — bypass, and a call the AI judged safe in auto mode: nothing is asked and nothing is shown.
  it('answers a settled call at once: no record, no card, no wait', async () => {
    const settle = vi.fn<PermissionPromptSettler>(async () => ({ decision: 'allow' }));
    const { handler, order, send } = setup(settle);
    const result = await handler.handleTool('permission_prompt', {
      tool_name: 'Bash',
      input: { command: 'rm -f *' },
      tool_use_id: 'toolu_1',
    });
    expect(JSON.parse((result.content[0] as { text: string }).text)).toMatchObject({ behavior: 'allow' });
    expect(settle).toHaveBeenCalledWith(expect.objectContaining({ toolName: 'Bash', toolUseId: 'toolu_1' }));
    expect(order).toEqual([]);
    expect(send).not.toHaveBeenCalled();
    expect(sharedStore.waitForPermissionResponse).not.toHaveBeenCalled();
  });
});
