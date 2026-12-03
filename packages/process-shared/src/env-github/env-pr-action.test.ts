/**
 * The approve and merge half of an environment's PR actions (.prd/44 §1.4), shared by server-tools `gh_pr` and the
 * dev-tools `gh` account path. The two callers differ only in the ledger's `tool` value and the tool name an error
 * without its own message carries; everything else is `gh_pr`'s (its own tests cover the rules).
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { EnvGithubConfig, Fetch, HttpResponse } from './env-github.js';
import { type EnvPrActionRequest, runEnvPrAction } from './env-pr-action.js';

const SHA = 'a'.repeat(40);
const GITHUB: EnvGithubConfig = {
  token: 'tok-env',
  repos: ['acme/app'],
  approveWhen: { authors: ['soma-bot[bot]'], bases: ['develop'] },
  mergeWhen: { authors: ['soma-bot[bot]'], bases: ['develop'] },
  mergeMethods: ['merge', 'squash'],
  requiredChecks: ['ci'],
};

let dir: string;
beforeEach(() => {
  dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'env-pr-action-')), 'env-audit');
});
afterEach(() => fs.rmSync(path.dirname(dir), { recursive: true, force: true }));

const ledger = () => {
  const file = path.join(dir, 'env-audit.jsonl');
  return fs.existsSync(file)
    ? fs
        .readFileSync(file, 'utf8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l))
    : [];
};

/** A GitHub where PR acme/app#7 is open at SHA into develop, by the bot, with `ci` green. */
function github(writeAnswer?: () => HttpResponse) {
  const calls: { method: string; path: string; body?: string }[] = [];
  const fetch: Fetch = async (url, init) => {
    const p = url.replace('https://api.github.com', '');
    calls.push({ method: init.method, path: p, body: init.body });
    const json = (v: unknown, status = 200): HttpResponse => ({ ok: status < 400, status, json: async () => v });
    if (init.method !== 'GET') return writeAnswer ? writeAnswer() : json({ id: 11, sha: 'c'.repeat(40) });
    if (p === '/repos/acme/app/pulls/7') {
      return json({
        state: 'open',
        draft: false,
        user: { login: 'soma-bot[bot]' },
        base: { ref: 'develop' },
        head: { sha: SHA },
      });
    }
    if (p.includes('/check-runs'))
      return json({ total_count: 1, check_runs: [{ name: 'ci', status: 'completed', conclusion: 'success' }] });
    return json({ state: 'pending', total_count: 0, statuses: [] });
  };
  return { fetch, calls };
}

function request(fetch: Fetch, over: Partial<EnvPrActionRequest> = {}): EnvPrActionRequest {
  return {
    env: { name: 'staging', envUser: 'env:acme-staging', github: GITHUB },
    op: { op: 'approve', repo: 'acme/app', pr: 7, sha: SHA },
    fetch,
    auditTool: 'dev-tools.gh',
    label: 'gh',
    requester: 'U123',
    auditDir: dir,
    ...over,
  };
}

describe('runEnvPrAction', () => {
  it('approves at the SHA and writes intent and done under the caller’s tool name', async () => {
    const { fetch, calls } = github();
    await expect(runEnvPrAction(request(fetch, { body: 'looks right' }))).resolves.toBe(
      `approved acme/app#7 at ${SHA}`,
    );
    const review = JSON.parse(calls.find((c) => c.method === 'POST')?.body ?? '{}');
    expect(review).toMatchObject({ event: 'APPROVE', commit_id: SHA });
    expect(review.body).toMatch(/^looks right\n\n<!-- soma-env-approval /);
    expect(ledger().map((r) => [r.tool, r.phase, r.server, r.envUser, r.requester, r.action])).toEqual([
      ['dev-tools.gh', 'intent', 'staging', 'env:acme-staging', 'U123', 'approve'],
      ['dev-tools.gh', 'done', 'staging', 'env:acme-staging', 'U123', 'approve'],
    ]);
  });

  it('a blank body gets the default review text; no envUser, no envUser in the ledger', async () => {
    const { fetch, calls } = github();
    await runEnvPrAction(request(fetch, { env: { name: 'staging', github: GITHUB }, body: '  ' }));
    expect(JSON.parse(calls.find((c) => c.method === 'POST')?.body ?? '{}').body).toMatch(
      /^Approved by environment user\.\n\n/,
    );
    expect(ledger().every((r) => !('envUser' in r))).toBe(true);
  });

  it('merges with the method asked, after reading head and base once more', async () => {
    const { fetch, calls } = github();
    const op = { op: 'merge' as const, repo: 'acme/app', pr: 7, sha: SHA, method: 'squash' };
    await expect(runEnvPrAction(request(fetch, { op }))).resolves.toBe(
      `merged acme/app#7 at ${SHA} as ${'c'.repeat(40)}`,
    );
    const put = calls.findIndex((c) => c.method === 'PUT');
    expect(calls[put - 1]).toMatchObject({ method: 'GET', path: '/repos/acme/app/pulls/7' });
    expect(JSON.parse(calls[put].body ?? '{}')).toEqual({ sha: SHA, merge_method: 'squash' });
    expect(ledger().map((r) => [r.phase, r.detail.method])).toEqual([
      ['intent', 'squash'],
      ['done', 'squash'],
    ]);
  });

  it('an error with no message of its own names the caller’s tool, before and during the write', async () => {
    const broken = (): HttpResponse => ({
      ok: true,
      get status(): number {
        throw new TypeError('broken answer');
      },
      json: async () => ({}),
    });
    const write = github(broken);
    await expect(runEnvPrAction(request(write.fetch))).rejects.toThrow(/^gh failed on staging$/);
    expect(ledger().map((r) => [r.phase, r.detail.error])).toEqual([
      ['intent', undefined],
      ['failed', 'gh failed on staging'],
    ]);
    const read: Fetch = async () => broken();
    await expect(runEnvPrAction(request(read, { label: 'gh_pr' }))).rejects.toThrow(/^gh_pr failed on staging$/);
  });

  it('no requester or no ledger: nothing is written', async () => {
    const one = github();
    await expect(runEnvPrAction(request(one.fetch, { requester: undefined }))).rejects.toThrow(
      'not approved: the session has no requester to record',
    );
    const two = github();
    const op = { op: 'merge' as const, repo: 'acme/app', pr: 7, sha: SHA, method: 'merge' };
    await expect(runEnvPrAction(request(two.fetch, { op, auditDir: undefined }))).rejects.toThrow(
      'not merged: the audit ledger is not configured (SOMA_AUDIT_DIR)',
    );
    expect([...one.calls, ...two.calls].every((c) => c.method === 'GET')).toBe(true);
    expect(ledger()).toEqual([]);
  });
});
