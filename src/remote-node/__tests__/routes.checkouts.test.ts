/**
 * RN-9 (#1540, D6-a) — the settings 노드 tab's allowed roots, on a real listening server, only with both switches on:
 *
 *   GET  /api/remote-nodes                     + per node of mine: `allowedRoots` · `checkouts` (its agent works in them)
 *   POST /api/remote-nodes/:id/roots           {root} — the owner allows a root (judged on the node's facts)
 *   POST /api/remote-nodes/:id/roots/remove    {root} — the owner takes one back
 *
 * The node's owner only — an admin in admin mode neither (R16), and the node is not even asked for anyone else. With
 * dispatch off (registration only) none of it exists: the list is as it was, the writes are 404 (golden).
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { generateNodeKeyPair } from '@soma/remote-node/node-auth';
import type { GitFact } from '@soma/remote-node/path-facts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { memoryNode } from '../__fixtures__/memory-node';
import { type RoutesServer, startRoutesServer } from '../__fixtures__/routes-server';

// biome-ignore lint/suspicious/noExplicitAny: JSON answers, read structurally.
type Json = Record<string, any>;

const OWNER = 'U0OWNER1540';
const ADMIN = 'U0ADMIN1540';
const HOME = '/Users/U0OWNER1540';
const SRC = `${HOME}/src`;

let main: RoutesServer | undefined;
let asked: number;

async function start(dispatch: boolean): Promise<RoutesServer> {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rn9-routes-'));
  main = await startRoutesServer({ dataDir, dispatch, runLocation: { get: () => undefined, set: () => undefined } });
  const node = memoryNode(
    {
      '/Users': { kind: 'directory' },
      [HOME]: { kind: 'directory' },
      [`${HOME}/.soma-agent`]: { kind: 'directory' },
      [`${HOME}/soma-work`]: { kind: 'directory' },
      [SRC]: { kind: 'directory' },
      [`${HOME}/alias`]: { kind: 'symlink', target: SRC },
    },
    { home: HOME, git: {} as Record<string, GitFact> },
  );
  asked = 0;
  vi.spyOn(main.services.hub, 'isOnline').mockReturnValue(true);
  vi.spyOn(main.services.hub, 'worksInCheckouts').mockReturnValue(true);
  vi.spyOn(main.services.hub, 'pathFacts').mockImplementation(async (_id, params) => {
    asked += 1;
    return node.answer(params);
  });
  return main;
}

afterEach(async () => {
  await main?.close();
  main = undefined;
});

function addNode(server: RoutesServer, owner: string) {
  return server.services.registry.add({
    owner,
    name: 'owner-mac',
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

describe('RN-9 — the 노드 tab’s allowed roots', () => {
  it('the owner adds a root (its real path kept) and removes it; the list shows mine with whether its agent works in them', async () => {
    const server = await start(true);
    const node = addNode(server, OWNER);
    const added = await api(server, 'POST', `/api/remote-nodes/${node.id}/roots`, { user: OWNER }, { root: `${SRC}/` });
    expect(added).toMatchObject({ status: 200, body: { ok: true, root: SRC, allowedRoots: [SRC] } });
    const listed = await api(server, 'GET', '/api/remote-nodes', { user: OWNER });
    expect(listed.body.nodes[0]).toMatchObject({ allowedRoots: [SRC], checkouts: true });
    const removed = await api(
      server,
      'POST',
      `/api/remote-nodes/${node.id}/roots/remove`,
      { user: OWNER },
      { root: SRC },
    );
    expect(removed).toMatchObject({ status: 200, body: { ok: true, allowedRoots: [] } });
  });

  it('a root the node’s facts refuse (a link): 422 with the reason, nothing kept', async () => {
    const server = await start(true);
    const node = addNode(server, OWNER);
    const refused = await api(
      server,
      'POST',
      `/api/remote-nodes/${node.id}/roots`,
      { user: OWNER },
      { root: `${HOME}/alias` },
    );
    expect(refused.status).toBe(422);
    expect(refused.body.error).toContain(SRC);
    expect(server.services.registry.get(node.id)?.allowedRoots).toBeUndefined();
  });

  it('an admin in admin mode neither adds nor removes a root of someone else’s node — the node is not asked', async () => {
    const server = await start(true);
    const node = addNode(server, OWNER);
    const add = await api(
      server,
      'POST',
      `/api/remote-nodes/${node.id}/roots`,
      { user: ADMIN, admin: true, mode: true },
      { root: SRC },
    );
    expect(add.status).toBe(403);
    const remove = await api(
      server,
      'POST',
      `/api/remote-nodes/${node.id}/roots/remove`,
      { user: ADMIN, admin: true, mode: true },
      { root: SRC },
    );
    expect(remove.status).toBe(403);
    expect(asked).toBe(0);
    // And someone else's row in the admin's list names no roots.
    const listed = await api(server, 'GET', '/api/remote-nodes', { user: ADMIN, admin: true, mode: true });
    expect(listed.body.nodes[0]).not.toHaveProperty('allowedRoots');
  });

  it('a body without a root is 400; an unknown node 404', async () => {
    const server = await start(true);
    const node = addNode(server, OWNER);
    expect((await api(server, 'POST', `/api/remote-nodes/${node.id}/roots`, { user: OWNER }, { root: 7 })).status).toBe(
      400,
    );
    expect(
      (await api(server, 'POST', '/api/remote-nodes/node_0000000000000000/roots', { user: OWNER }, { root: SRC }))
        .status,
    ).toBe(404);
  });

  it('dispatch off: no roots in the list, the writes are 404', async () => {
    const server = await start(false);
    const node = addNode(server, OWNER);
    const listed = await api(server, 'GET', '/api/remote-nodes', { user: OWNER });
    expect(listed.body.nodes[0]).not.toHaveProperty('allowedRoots');
    expect(
      (await api(server, 'POST', `/api/remote-nodes/${node.id}/roots`, { user: OWNER }, { root: SRC })).status,
    ).toBe(404);
    expect(asked).toBe(0);
  });
});
