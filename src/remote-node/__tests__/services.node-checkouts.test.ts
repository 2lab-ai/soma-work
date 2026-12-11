/**
 * RN-9 (#1540, D6-a · D6-b) — the services' checkout port (`userNodes.checkouts`), as the Slack `node` command and the
 * settings 노드 tab reach it: a root is allowed only by the node's owner (an admin neither — nothing is asked of the
 * node for anyone else), only after the node's facts say it may be (the stored value is its real path), and each change
 * is on the audit ledger. A card's checkout is judged against the node's allowed roots on the node's facts.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { GitFact } from '@soma/remote-node/path-facts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { memoryNode } from '../__fixtures__/memory-node';
import { REMOTE_NODE_AUDIT_FILE } from '../audit';
import type { GitTokenAuthority } from '../git-credentials';
import { createRemoteNodeServices, type RemoteNodeServices } from '../services';

const HOME = '/node/home';
const SRC = `${HOME}/src`;
const REPO = `${SRC}/repo`;
const GIT: Record<string, GitFact> = { [REPO]: { repository: 'yes', top: REPO, common: `${REPO}/.git` } };

let dataDir: string;
let services: RemoteNodeServices;
let nodeId: string;
let asked: number;

beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rn9-services-'));
  const authority: GitTokenAuthority = { mint: vi.fn(), revoke: vi.fn(async () => undefined) } as never;
  services = createRemoteNodeServices({ dataDir, gitAuthority: authority });
  nodeId = services.registry.add({
    owner: 'U_OWNER',
    name: 'owner-mac',
    os: 'darwin',
    arch: 'arm64',
    cores: 8,
    memBytes: 1024,
    workRoot: `${HOME}/soma-work`,
    publicKey: 'cHVibGlj',
  }).id;
  const node = memoryNode(
    {
      '/node': { kind: 'directory' },
      [HOME]: { kind: 'directory' },
      [`${HOME}/.soma-agent`]: { kind: 'directory' },
      [`${HOME}/soma-work`]: { kind: 'directory' },
      [SRC]: { kind: 'directory' },
      [REPO]: { kind: 'directory' },
      [`${HOME}/other`]: { kind: 'directory' },
      [`${HOME}/alias`]: { kind: 'symlink', target: SRC },
    },
    { home: HOME, git: GIT },
  );
  asked = 0;
  vi.spyOn(services.hub, 'isOnline').mockReturnValue(true);
  vi.spyOn(services.hub, 'worksInCheckouts').mockReturnValue(true);
  vi.spyOn(services.hub, 'pathFacts').mockImplementation(async (_id, params) => {
    asked += 1;
    return node.answer(params);
  });
});
afterEach(() => {
  services.gitCredentials.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const audit = () =>
  fs
    .readFileSync(path.join(dataDir, REMOTE_NODE_AUDIT_FILE), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));

describe('RN-9 — the services’ checkout port', () => {
  it('the owner allows a root: judged on the node’s facts, stored as its real path, on the ledger', async () => {
    const checkouts = services.userNodes.checkouts;
    if (!checkouts) throw new Error('the services have a checkout port');
    expect(await checkouts.addRoot(nodeId, 'U_OWNER', `${SRC}/`)).toMatchObject({ ok: true, root: SRC });
    expect(services.registry.get(nodeId)?.allowedRoots).toEqual([SRC]);
    expect(audit().slice(-1)[0]).toMatchObject({ action: 'node.root-add', actor: 'U_OWNER', nodeId, reason: SRC });
    // A link is refused, naming the real path; nothing more is stored.
    expect(await checkouts.addRoot(nodeId, 'U_OWNER', `${HOME}/alias`)).toMatchObject({
      ok: false,
      reason: expect.stringContaining(SRC),
    });
    expect(services.registry.get(nodeId)?.allowedRoots).toEqual([SRC]);
  });

  it('nobody else allows or removes one — an admin neither — and the node is not even asked', async () => {
    const checkouts = services.userNodes.checkouts;
    if (!checkouts) throw new Error('the services have a checkout port');
    expect(await checkouts.addRoot(nodeId, 'U_ADMIN', SRC)).toMatchObject({ ok: false, reason: /주인/ });
    expect(asked).toBe(0);
    await checkouts.addRoot(nodeId, 'U_OWNER', SRC);
    expect(checkouts.removeRoot(nodeId, 'U_ADMIN', SRC)).toMatchObject({ ok: false, reason: /주인/ });
    expect(services.registry.get(nodeId)?.allowedRoots).toEqual([SRC]);
  });

  it('the owner removes one (on the ledger); a root the node does not have is refused', async () => {
    const checkouts = services.userNodes.checkouts;
    if (!checkouts) throw new Error('the services have a checkout port');
    await checkouts.addRoot(nodeId, 'U_OWNER', SRC);
    expect(checkouts.removeRoot(nodeId, 'U_OWNER', `${HOME}/other`)).toMatchObject({ ok: false });
    expect(checkouts.removeRoot(nodeId, 'U_OWNER', SRC)).toMatchObject({ ok: true });
    expect(services.registry.get(nodeId)?.allowedRoots).toBeUndefined();
    expect(audit().slice(-1)[0]).toMatchObject({ action: 'node.root-remove', actor: 'U_OWNER', nodeId, reason: SRC });
  });

  it('review P3-3: the audit ledger cannot be written — no root is added or removed', async () => {
    const checkouts = services.userNodes.checkouts;
    if (!checkouts) throw new Error('the services have a checkout port');
    await checkouts.addRoot(nodeId, 'U_OWNER', SRC);
    // The ledger's place taken by a folder: the next append fails.
    const ledger = path.join(dataDir, REMOTE_NODE_AUDIT_FILE);
    fs.rmSync(ledger, { force: true });
    fs.mkdirSync(ledger);
    expect(await checkouts.addRoot(nodeId, 'U_OWNER', `${HOME}/other`)).toMatchObject({ ok: false, reason: /기록/ });
    expect(checkouts.removeRoot(nodeId, 'U_OWNER', SRC)).toMatchObject({ ok: false, reason: /기록/ });
    expect(services.registry.get(nodeId)?.allowedRoots).toEqual([SRC]);
    expect(checkouts.record?.({ actor: 'U_OWNER', nodeId, session: 'C1:1.1', path: REPO })).toBe(false);
  });

  it('a checkout is judged against the row’s allowed roots, on the node’s facts', async () => {
    const checkouts = services.userNodes.checkouts;
    if (!checkouts) throw new Error('the services have a checkout port');
    expect(await checkouts.check(nodeId, REPO)).toMatchObject({ ok: false, reason: /허용 루트/ });
    await checkouts.addRoot(nodeId, 'U_OWNER', SRC);
    expect(await checkouts.check(nodeId, REPO)).toEqual({ ok: true, checkout: { root: SRC, path: REPO } });
    expect(checkouts.works(nodeId)).toBe(true);
  });
});
