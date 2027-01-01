/**
 * The pending approval must be persisted BEFORE the Slack prompt is posted.
 *
 * The action handler only stores a click when the pending record exists and
 * the clicker is its requester (requester-only check). If the prompt is
 * visible before the record is written, a fast click lands in that window, is
 * rejected as "expired/unknown", and the request then times out to deny.
 */

import { sharedStore } from '@soma/process-shared/permission/shared-store.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createPermissionPromptHandler } from './permission-mcp-server.js';

describe('permission_prompt ordering', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('stores the pending approval before posting the prompt, and cleans up if posting fails', async () => {
    const server = createPermissionPromptHandler({
      slackToken: 'xoxb-ordering-test',
      slackContext: { channel: 'C1', threadTs: '1.000', user: 'U1' },
    });

    const calls: string[] = [];
    vi.spyOn(sharedStore, 'storePendingApproval').mockImplementation(async () => {
      calls.push('store');
    });
    const cleanup = vi.spyOn(sharedStore, 'cleanup').mockImplementation(async () => {
      calls.push('cleanup');
    });
    const messenger = (server as unknown as { messenger: { sendPermissionRequest: () => Promise<unknown> } }).messenger;
    vi.spyOn(messenger, 'sendPermissionRequest').mockImplementation(async () => {
      calls.push('post');
      throw new Error('slack down');
    });

    const result = await server.handleTool('permission_prompt', { tool_name: 'Bash', input: { command: 'ls' } });

    expect(calls).toEqual(['store', 'post', 'cleanup']);
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(JSON.parse((result.content[0] as { text: string }).text)).toMatchObject({ behavior: 'deny' });
  });

  it('says when its card is up: an answer given for the person is not taken before', async () => {
    const server = createPermissionPromptHandler({
      slackToken: 'xoxb-ordering-test',
      slackContext: { channel: 'C1', threadTs: '1.000', user: 'U1' },
    });
    const stored: (boolean | undefined)[] = [];
    vi.spyOn(sharedStore, 'storePendingApproval').mockImplementation(async (_id, { posted }) => {
      stored.push(posted);
    });
    vi.spyOn(sharedStore, 'waitForPermissionResponse').mockResolvedValue({ behavior: 'allow' });
    const messenger = (server as unknown as { messenger: { sendPermissionRequest: () => Promise<unknown> } }).messenger;
    vi.spyOn(messenger, 'sendPermissionRequest').mockImplementation(async () => {
      expect(stored).toEqual([false]);
      return {};
    });
    await server.handleTool('permission_prompt', { tool_name: 'Bash', input: { command: 'ls' } });
    expect(stored).toEqual([false, true]);
  });

  // SSOT 2026-10-24 D7 — the dashboard and the shared answer path accept only
  // records this server wrote. mcp-tool-permission grant requests share the
  // pending directory and must stay unanswerable by their own requester.
  it('stamps its pending approval as a permission prompt', async () => {
    const server = createPermissionPromptHandler({
      slackToken: 'xoxb-ordering-test',
      slackContext: { channel: 'C1', threadTs: '1.000', user: 'U1' },
    });

    const stored: unknown[] = [];
    vi.spyOn(sharedStore, 'storePendingApproval').mockImplementation(async (_id, approval) => {
      stored.push(approval);
    });
    vi.spyOn(sharedStore, 'cleanup').mockResolvedValue(undefined);
    const messenger = (server as unknown as { messenger: { sendPermissionRequest: () => Promise<unknown> } }).messenger;
    vi.spyOn(messenger, 'sendPermissionRequest').mockRejectedValue(new Error('slack down'));

    await server.handleTool('permission_prompt', { tool_name: 'Bash', input: { command: 'ls' } });

    expect(stored).toEqual([expect.objectContaining({ kind: 'tool_permission', tool_name: 'Bash', user: 'U1' })]);
  });
});
