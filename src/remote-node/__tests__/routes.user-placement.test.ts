/**
 * #1535 (RN-3) — the settings page 노드 tab's user surfaces, on a real listening server, only with both switches on:
 *
 *   GET  /api/remote-nodes                       + `placement: {defaultNode}` and, per node, `mine` · `sandboxOff`
 *   PUT  /api/remote-nodes/default-location      {nodeId | null} — my default run location: my own live node, or main
 *   POST /api/remote-nodes/:id/sandbox           {off} — the node's owner only (an admin in admin mode neither)
 *
 * With dispatch off (registration only) none of it exists: the list is as it was, the two writes are 404 (golden).
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { generateNodeKeyPair } from '@soma/remote-node/node-auth';
import { afterEach, describe, expect, it } from 'vitest';
import { type RoutesServer, startRoutesServer } from '../__fixtures__/routes-server';

type Json = Record<string, any>;

const OWNER = 'U0OWNER1535';
const OTHER = 'U0OTHER1535';
const ADMIN = 'U0ADMIN1535';

let main: RoutesServer | undefined;
let defaults: Record<string, string>;

async function start(dispatch: boolean): Promise<RoutesServer> {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rn3-routes-'));
  defaults = {};
  main = await startRoutesServer({
    dataDir,
    dispatch,
    runLocation: {
      get: (user) => defaults[user],
      set: (user, nodeId) => {
        if (nodeId) defaults[user] = nodeId;
        else delete defaults[user];
      },
    },
  });
  return main;
}

afterEach(async () => {
  await main?.close();
  main = undefined;
});

function addNode(server: RoutesServer, owner: string, name: string) {
  return server.services.registry.add({
    owner,
    name,
    os: 'darwin',
    arch: 'arm64',
    cores: 8,
    memBytes: 1,
    workRoot: `/Users/${owner}/soma-work`,
    publicKey: generateNodeKeyPair().publicKey,
  });
}

async function api(
  server: RoutesServer,
  method: string,
  url: string,
  as: { user?: string; admin?: boolean; mode?: boolean } = {},
  body?: unknown,
): Promise<{ status: number; body: Json }> {
  const headers: Record<string, string> = { 'x-csrf-token': 'good' };
  if (as.user) headers['x-test-user'] = as.user;
  if (as.admin) headers['x-test-admin'] = 'yes';
  if (as.mode) headers['x-admin-mode'] = 'on';
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(`${server.url}${url}`, {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: (await res.json().catch(() => null)) as Json };
}

describe('dispatch off (registration only): golden', () => {
  it('the list is as it was; the default and the sandbox routes do not exist', async () => {
    const server = await start(false);
    const node = addNode(server, OWNER, 'owner-mac');
    const list = await api(server, 'GET', '/api/remote-nodes', { user: OWNER });
    expect(list.status).toBe(200);
    expect(list.body.placement).toBeUndefined();
    expect(list.body.nodes[0].sandboxOff).toBeUndefined();
    expect(
      (await api(server, 'PUT', '/api/remote-nodes/default-location', { user: OWNER }, { nodeId: node.id })).status,
    ).toBe(404);
    expect(
      (await api(server, 'POST', `/api/remote-nodes/${node.id}/sandbox`, { user: OWNER }, { off: true })).status,
    ).toBe(404);
    expect(server.services.registry.get(node.id)?.sandboxOff).toBeUndefined();
  });
});

describe('both switches on', () => {
  it('the list says my default run location and, per node, whether it is mine and its sandbox', async () => {
    const server = await start(true);
    const node = addNode(server, OWNER, 'owner-mac');
    defaults[OWNER] = node.id;
    const list = await api(server, 'GET', '/api/remote-nodes', { user: OWNER });
    expect(list.body.placement).toEqual({ defaultNode: node.id });
    expect(list.body.nodes[0]).toMatchObject({ id: node.id, mine: true, sandboxOff: false });
  });

  it('my default: my own live node, or main — never someone else’s node', async () => {
    const server = await start(true);
    const mine = addNode(server, OWNER, 'owner-mac');
    const theirs = addNode(server, OTHER, 'other-mac');
    expect(
      (await api(server, 'PUT', '/api/remote-nodes/default-location', { user: OWNER }, { nodeId: mine.id })).status,
    ).toBe(200);
    expect(defaults[OWNER]).toBe(mine.id);
    const refused = await api(
      server,
      'PUT',
      '/api/remote-nodes/default-location',
      { user: OWNER },
      { nodeId: theirs.id },
    );
    expect(refused.status).toBeGreaterThanOrEqual(400);
    expect(defaults[OWNER]).toBe(mine.id);
    expect(
      (await api(server, 'PUT', '/api/remote-nodes/default-location', { user: OWNER }, { nodeId: null })).status,
    ).toBe(200);
    expect(defaults[OWNER]).toBeUndefined();
  });

  it('the sandbox switch: the owner only — an admin in admin mode and anyone else are refused', async () => {
    const server = await start(true);
    const node = addNode(server, OWNER, 'owner-mac');
    const admin = await api(
      server,
      'POST',
      `/api/remote-nodes/${node.id}/sandbox`,
      { user: ADMIN, admin: true, mode: true },
      { off: true },
    );
    expect(admin.status).toBe(403);
    const other = await api(server, 'POST', `/api/remote-nodes/${node.id}/sandbox`, { user: OTHER }, { off: true });
    expect(other.status).toBe(403);
    expect(server.services.registry.get(node.id)?.sandboxOff).toBeUndefined();
    const owner = await api(server, 'POST', `/api/remote-nodes/${node.id}/sandbox`, { user: OWNER }, { off: true });
    expect(owner.status).toBe(200);
    expect(server.services.registry.get(node.id)?.sandboxOff).toBe(true);
    const back = await api(server, 'POST', `/api/remote-nodes/${node.id}/sandbox`, { user: OWNER }, { off: false });
    expect(back.status).toBe(200);
    expect(server.services.registry.get(node.id)?.sandboxOff).toBeUndefined();
  });
});

describe('#1642 — the list says what the node cards use on each node (the dashboard’s 기타 노드 가용량 tile)', () => {
  it('dispatch on: every listed node has its usage — zero when nothing runs there, the live cards’ sums when they do', async () => {
    const server = await start(true);
    const mine = addNode(server, OWNER, 'owner-mac');
    const idle = await api(server, 'GET', '/api/remote-nodes', { user: OWNER });
    expect(idle.status).toBe(200);
    expect(idle.body.nodes[0].usage).toEqual({ cards: 0, processCount: 0, cpuPercent: 0, rssBytes: 0, unread: 0 });
    const busy = { cards: 2, processCount: 7, cpuPercent: 123.456, rssBytes: 5e8, unread: 1 };
    (server.services as { nodeProcesses: unknown }).nodeProcesses = async () => ({
      usageByNode: () => new Map([[mine.id, busy]]),
    });
    const list = await api(server, 'GET', '/api/remote-nodes', { user: OWNER });
    expect(list.body.nodes[0].usage).toEqual({
      cards: 2,
      processCount: 7,
      cpuPercent: 123.5,
      rssBytes: 5e8,
      unread: 1,
    });
  });

  it('dispatch on: a failing process source leaves the list up, without usage', async () => {
    const server = await start(true);
    addNode(server, OWNER, 'owner-mac');
    (server.services as { nodeProcesses: unknown }).nodeProcesses = async () => {
      throw new Error('not loaded');
    };
    const list = await api(server, 'GET', '/api/remote-nodes', { user: OWNER });
    expect(list.status).toBe(200);
    expect(list.body.nodes[0].usage).toBeUndefined();
  });

  it('dispatch off: no usage (golden)', async () => {
    const server = await start(false);
    addNode(server, OWNER, 'owner-mac');
    const list = await api(server, 'GET', '/api/remote-nodes', { user: OWNER });
    expect(list.body.nodes[0].usage).toBeUndefined();
  });
});
