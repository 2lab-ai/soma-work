/**
 * RN-6 (#1537, review round 1 — astra): the node cards' process source exists only with both remote-node switches on.
 * The web server builds the services with registration alone; with `dispatch` off there is no `nodeProcesses` (no
 * node card's turn to read, nothing to install on the dashboard — a switch off changes nothing).
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GitTokenAuthority } from '../git-credentials';
import { NodeProcessHost } from '../node-processes';
import { createRemoteNodeServices } from '../services';

let dataDir: string;
const authority: GitTokenAuthority = { mint: vi.fn(), revoke: vi.fn(async () => undefined) } as never;

beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rn-services-procs-'));
});

afterEach(async () => {
  const { setRemoteNodesConfig } = await import('../../remote-nodes-config');
  setRemoteNodesConfig({ registration: false, publicUrl: '' });
  fs.rmSync(dataDir, { recursive: true, force: true });
});

describe('remote node services — the node cards’ process source', () => {
  it('registration alone (dispatch off): no node process source', async () => {
    const { setRemoteNodesConfig } = await import('../../remote-nodes-config');
    setRemoteNodesConfig({ registration: true, publicUrl: 'https://soma.example' });
    const services = createRemoteNodeServices({ dataDir, gitAuthority: authority });
    expect(services.nodeProcesses).toBeUndefined();
    services.gitCredentials.close();
  });

  it('both switches on: the node process source', async () => {
    const { setRemoteNodesConfig } = await import('../../remote-nodes-config');
    setRemoteNodesConfig({ registration: true, publicUrl: 'https://soma.example', dispatch: true });
    const services = createRemoteNodeServices({ dataDir, gitAuthority: authority });
    expect(services.nodeProcesses).toBeInstanceOf(NodeProcessHost);
    services.gitCredentials.close();
    // A test host that turns dispatch on for itself (the routes fixture) gets it the same way.
    setRemoteNodesConfig({ registration: false, publicUrl: '' });
    const own = createRemoteNodeServices({ dataDir, gitAuthority: authority, dispatch: true });
    expect(own.nodeProcesses).toBeInstanceOf(NodeProcessHost);
    own.gitCredentials.close();
  });
});
