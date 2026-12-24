/** A cancelled call stops waiting. The request it made lives on: an admin can still answer it, by the same buttons. */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { sharedStore } from '@soma/process-shared/permission/shared-store.js';
import { afterEach, expect, it, vi } from 'vitest';
import { McpToolPermissionMcpServer } from './mcp-tool-permission-mcp-server.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-grant-cancel-'));

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

it('a cancelled request keeps its record and its buttons', async () => {
  const config = path.join(dir, 'config.json');
  fs.writeFileSync(
    config,
    JSON.stringify({ 'server-tools': { permission: { list: 'read' }, dev: { ssh: { host: 'dev.example.test' } } } }),
  );
  const store = vi.spyOn(sharedStore, 'storePendingApproval').mockResolvedValue();
  const drop = vi.spyOn(sharedStore, 'deletePendingApproval').mockResolvedValue();
  const server = new McpToolPermissionMcpServer({
    SOMA_DATA_DIR: dir,
    SOMA_CONFIG_FILE: config,
    SLACK_BOT_TOKEN: 'test-token',
    ADMIN_USERS: 'U0ADMIN',
    SLACK_CONTEXT: JSON.stringify({ channel: 'C1', threadTs: '1.1', user: 'U0ALICE' }),
  });
  const chat = {
    postMessage: vi.fn(async (args: { channel: string }) => ({ ok: true, channel: args.channel, ts: '9.9' })),
    update: vi.fn(async () => ({ ok: true })),
  };
  (server as unknown as { slack: unknown }).slack = { chat };

  const abort = new AbortController();
  const call = server.handleTool(
    'request_permission',
    { server: 'server-tools', level: 'read', duration: '1h' },
    { signal: abort.signal },
  );
  const ended = expect(call).rejects.toThrow('turn over');
  // Asked: the admin's copy and the line in the thread.
  await vi.waitFor(() => expect(chat.postMessage).toHaveBeenCalledTimes(2));
  abort.abort(new Error('turn over'));
  await ended;

  expect(store).toHaveBeenCalled();
  expect(drop).not.toHaveBeenCalled();
  expect(chat.update).not.toHaveBeenCalled();
});
