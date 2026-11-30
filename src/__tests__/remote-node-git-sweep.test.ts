/**
 * Review round 1 of #1549 (P1 ④, grok P2): the start's revocation of node turns' git tokens does not depend on the
 * registration switch. A main host restarted with `remoteNodes.registration` off still revokes every token a previous
 * run left live — it reads the ledger only, apart from the lazily loaded remote services. With no ledger on disk (a
 * host that never ran a node turn) nothing of the remote code is loaded.
 */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const loaded = vi.hoisted(() => new Set<string>());
vi.mock('../remote-node/git-credentials', async (importOriginal) => {
  loaded.add('git-credentials');
  return importOriginal();
});
// No GitHub App on this host (its config removed): revoking a token must not need it (review round 2 of #1549, P1 ④).
const app = vi.hoisted(() => ({ asked: 0 }));
vi.mock('../github-auth', () => ({
  getGitHubAppAuth: () => {
    app.asked += 1;
    return null;
  },
}));

import { NODE_GIT_TOKEN_LEDGER_FILE, sweepNodeGitTokensAtStart } from '../remote-node-git-sweep';
import { getRemoteNodesConfig, setRemoteNodesConfig } from '../remote-nodes-config';

let dataDir: string;
const authority = { mint: vi.fn(), revoke: vi.fn(async (_token: string) => undefined) };

function writeLedger(entries: Array<Record<string, unknown>>): void {
  fs.writeFileSync(path.join(dataDir, NODE_GIT_TOKEN_LEDGER_FILE), JSON.stringify({ version: 1, entries }));
}

function entry(n: number, issuedAt: number): Record<string, unknown> {
  const secret = `ghs_left_live_by_a_previous_run_${n}`;
  return {
    // As the ledger names a token: the first 16 hex digits of its SHA-256 (a usable entry is checked against it).
    id: createHash('sha256').update(secret).digest('hex').slice(0, 16),
    nodeId: 'node_a',
    sessionKey: 'work:C1:1.1',
    turnId: `turn-${n}`,
    repo: 'owner/repo',
    issuedAt,
    expiresAt: Date.now() + 3_600_000,
    state: 'live',
    secret,
  };
}

beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rn-git-sweep-'));
  loaded.clear();
  authority.revoke.mockClear();
  setRemoteNodesConfig({ registration: false });
});

afterEach(() => {
  fs.rmSync(dataDir, { recursive: true, force: true });
});

describe('the start’s git-token sweep (P1 ④, review round 1 of #1549)', () => {
  it('with the registration switch off, the tokens a previous run left live are revoked', async () => {
    expect(getRemoteNodesConfig().registration).toBe(false);
    writeLedger([entry(1, Date.now() - 60_000), entry(2, Date.now() - 30_000)]);
    expect(await sweepNodeGitTokensAtStart(dataDir, { authority })).toEqual({ revoked: 2, pending: 0 });
    expect(authority.revoke.mock.calls.map(([t]) => t)).toEqual([
      'ghs_left_live_by_a_previous_run_1',
      'ghs_left_live_by_a_previous_run_2',
    ]);
    const after = JSON.parse(fs.readFileSync(path.join(dataDir, NODE_GIT_TOKEN_LEDGER_FILE), 'utf8'));
    expect(after.entries.map((e: { state: string }) => e.state)).toEqual(['revoked', 'revoked']);
  });

  // Review round 2 of #1549 (P1 ④): `DELETE /installation/token` is authenticated by the token itself — the sweep and
  // its retries revoke with only what the ledger holds, after the App's configuration is gone.
  it('with no GitHub App configured, the default sweep still revokes the ledger’s tokens (by the tokens alone)', async () => {
    writeLedger([entry(1, Date.now() - 60_000)]);
    const calls: Array<{ url: string; method: string; authorization: string | null }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string | URL, init?: RequestInit) => {
        calls.push({
          url: String(url),
          method: init?.method ?? 'GET',
          authorization: new Headers(init?.headers).get('authorization'),
        });
        return new Response(null, { status: 204 });
      }),
    );
    try {
      expect(await sweepNodeGitTokensAtStart(dataDir)).toEqual({ revoked: 1, pending: 0 });
    } finally {
      vi.unstubAllGlobals();
    }
    expect(calls).toEqual([
      {
        url: 'https://api.github.com/installation/token',
        method: 'DELETE',
        authorization: 'Bearer ghs_left_live_by_a_previous_run_1',
      },
    ]);
    expect(app.asked).toBe(0);
    const after = JSON.parse(fs.readFileSync(path.join(dataDir, NODE_GIT_TOKEN_LEDGER_FILE), 'utf8'));
    expect(after.entries[0].state).toBe('revoked');
  });

  it('only a .bak left (a damaged or lost live file): it still sweeps', async () => {
    writeLedger([entry(1, Date.now() - 60_000)]);
    const file = path.join(dataDir, NODE_GIT_TOKEN_LEDGER_FILE);
    fs.renameSync(file, `${file}.bak`);
    expect(await sweepNodeGitTokensAtStart(dataDir, { authority })).toEqual({ revoked: 1, pending: 0 });
  });

  it('no ledger: nothing to sweep, and no remote code is loaded', async () => {
    expect(await sweepNodeGitTokensAtStart(dataDir, { authority })).toBeUndefined();
    expect(loaded.has('git-credentials')).toBe(false);
    expect(authority.revoke).not.toHaveBeenCalled();
  });

  it('the daemon runs it at every start, outside any registration-switch branch', () => {
    const file = path.join(__dirname, '..', 'index.ts');
    const source = fs.readFileSync(file, 'utf8');
    const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const calls: ts.CallExpression[] = [];
    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node) && node.expression.getText(tree) === 'sweepNodeGitTokensAtStart') calls.push(node);
      ts.forEachChild(node, visit);
    };
    visit(tree);
    expect(calls).toHaveLength(1);
    for (let at: ts.Node | undefined = calls[0].parent; at; at = at.parent) {
      if (ts.isIfStatement(at) || ts.isConditionalExpression(at)) {
        const condition = ts.isIfStatement(at) ? at.expression : at.condition;
        expect(condition.getText(tree)).not.toMatch(/registration|isNodeRegistrationOn|remoteNodes/i);
      }
    }
  });
});
