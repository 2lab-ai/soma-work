/** `agent place` of a project's task: refused with the reason, and nothing about the card changes. */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { resetAdminUsersCache } from '../../../admin-utils';
import { createRemoteNodeServices, type RemoteNodeServices } from '../../../remote-node/services';
import { setRemoteNodesConfig } from '../../../remote-nodes-config';
import { openTestVault, type TestVault } from '../../../test-utils/project-vault';
import type { ConversationSession } from '../../../types';
import { AgentPlaceHandler } from '../agent-place-handler';
import type { CommandContext } from '../types';

const ADMIN = 'U0ADMIN01';
const REFUSAL = '프로젝트 작업은 봇 서버에서만 실행합니다. 노드에 배치할 수 없습니다.';

let t: TestVault;
let dataDir: string;
let services: RemoteNodeServices;
let nodeId: string;
let card: ConversationSession;
const save = vi.fn();
const say = vi.fn();

beforeEach(() => {
  t = openTestVault();
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-place-project-'));
  services = createRemoteNodeServices({ dataDir });
  vi.stubEnv('ADMIN_USERS', ADMIN);
  resetAdminUsersCache();
  setRemoteNodesConfig({ registration: true, dispatch: true, publicUrl: 'https://soma.example.com' });
  nodeId = services.registry.add({
    owner: ADMIN,
    name: 'owner-mac',
    os: 'darwin',
    arch: 'arm64',
    cores: 8,
    memBytes: 1,
    workRoot: '/Users/owner/soma-work',
    publicKey: 'MCowBQYDK2VwAyEA'.padEnd(60, 'A'),
  }).id;
  card = {
    taskId: 'task-1',
    ownerId: ADMIN,
    userId: ADMIN,
    channelId: 'C1',
    threadTs: '1.1',
    isActive: true,
    lastActivity: new Date(),
    sessionId: 'main-cli-session-1',
  } as ConversationSession;
  save.mockReset();
  say.mockReset().mockResolvedValue({ ts: '2.2' });
});
afterEach(() => {
  services.hub.close();
  setRemoteNodesConfig({ registration: false });
  vi.unstubAllEnvs();
  resetAdminUsersCache();
  t.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

async function place(load: () => Promise<RemoteNodeServices> = async () => services): Promise<string> {
  const handler = new AgentPlaceHandler({
    services: load,
    sessions: { get: () => card, keyOf: (channel, threadTs) => `${channel}-${threadTs}`, save },
  });
  const context: CommandContext = { user: ADMIN, channel: 'C1', threadTs: '1.1', text: `agent place ${nodeId}`, say };
  expect(await handler.execute(context)).toEqual({ handled: true });
  expect(say).toHaveBeenCalledTimes(1);
  return String(say.mock.calls[0][0].text);
}

function expectUntouched(): void {
  expect(card.nodePlacement).toBeUndefined();
  expect(card.sessionId).toBe('main-cli-session-1');
  expect(save).not.toHaveBeenCalled();
  expect(fs.existsSync(path.join(dataDir, 'remote-node-audit.jsonl'))).toBe(false);
}

it('a project’s task is refused with the reason and stays where it is', async () => {
  t.join(t.project(ADMIN), 'task-1');
  expect(await place()).toBe(REFUSAL);
  expectUntouched();
});

it('so is a task of a deleted project, and one whose project cannot be told', async () => {
  const project = t.project(ADMIN);
  t.join(project, 'task-1');
  expect(t.vault.delete(project.id)).toBe(true);
  expect(await place()).toBe(REFUSAL);
  say.mockClear();
  t.breakVault();
  expect(await place()).toBe(REFUSAL);
  expectUntouched();
});

it('a task that joins while the node services load is refused as well', async () => {
  const project = t.project(ADMIN);
  const text = await place(async () => {
    t.join(project, 'task-1');
    return services;
  });
  expect(text).toBe(REFUSAL);
  expectUntouched();
});

it('an ordinary task of someone who has projects is placed as before', async () => {
  t.join(t.project(ADMIN), 'task-other');
  expect(await place()).toContain('owner-mac');
  expect(card.nodePlacement).toMatchObject({ nodeId, placedBy: ADMIN });
  expect(save).toHaveBeenCalledTimes(1);
});
