/**
 * Review round 1 of #1549 (P1 ④, grok P2): the start's revocation of node turns' git tokens does not depend on the
 * registration switch. A main host restarted with `remoteNodes.registration` off still revokes every token a previous
 * run left live — it reads the ledger only, apart from the lazily loaded remote services. With no ledger on disk (a
 * host that never ran a node turn) nothing of the remote code is loaded.
 */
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

import { getRemoteNodesConfig, setRemoteNodesConfig } from '../remote-nodes-config';
import { NODE_GIT_TOKEN_LEDGER_FILE, sweepNodeGitTokensAtStart } from '../remote-node-git-sweep';

let dataDir: string;
const authority = { mint: vi.fn(), revoke: vi.fn(async (_token: string) => undefined) };

function writeLedger(entries: Array<Record<string, unknown>>): void {
  fs.writeFileSync(path.join(dataDir, NODE_GIT_TOKEN_LEDGER_FILE), JSON.stringify({ version: 1, entries }));
}

function entry(n: number, issuedAt: number): Record<string, unknown> {
  return {
    id: `000000000000000${n}`,
    nodeId: 'node_a',
    sessionKey: 'work:C1:1.1',
    turnId: `turn-${n}`,
    repo: 'owner/repo',
    issuedAt,
    expiresAt: Date.now() + 3_600_000,
    state: 'live',
    secret: `ghs_left_live_by_a_previous_run_${n}`,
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
