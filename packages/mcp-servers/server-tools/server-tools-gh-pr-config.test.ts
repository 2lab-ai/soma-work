/**
 * `gh_pr` with a `github` section whose `approveWhen` or `mergeWhen` is `null` (.prd/44 §1.3): the one config check
 * refuses the section with words that name the server and the key, as for any other malformed field — not a raw
 * TypeError — and nothing reaches GitHub. The dev-tools `gh` account path has the same test.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Fetch } from '@soma/process-shared/env-github/env-github.js';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { serverToolsFor } from './__fixtures__/bound-tools.js';

/** The settings the bot gives this server. */
const ENV: Record<string, string | undefined> = {};
const { handleGhPr, resetConfigCache } = serverToolsFor(ENV);

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'server-tools-gh-pr-config-'));
const CONFIG_FILE = path.join(ROOT, 'config.json');
const SECRETS = path.join(ROOT, 'secrets');
const AUDIT = path.join(ROOT, 'data', 'env-audit');
const SHA = 'a'.repeat(40);

afterAll(() => fs.rmSync(ROOT, { recursive: true, force: true }));

function writeGithub(over: Record<string, unknown>): void {
  fs.writeFileSync(
    CONFIG_FILE,
    JSON.stringify({
      'server-tools': {
        dev2: {
          envUser: 'env:acme-dev2',
          ssh: { host: 'dev2' },
          github: {
            token: { $secret: 'gh-org-admin' },
            repos: ['acme/app'],
            approveWhen: { authors: ['soma-bot[bot]'], bases: ['develop'] },
            mergeWhen: { authors: ['soma-bot[bot]'], bases: ['develop'] },
            ...over,
          },
        },
      },
    }),
  );
  resetConfigCache();
}

beforeEach(() => {
  fs.mkdirSync(SECRETS, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(SECRETS, 'gh-org-admin'), 'tok-from-store\n', { mode: 0o600 });
  ENV.SOMA_CONFIG_FILE = CONFIG_FILE;
  ENV.SOMA_SECRETS_DIR = SECRETS;
  ENV.SOMA_AUDIT_DIR = AUDIT;
  ENV.SOMA_REQUESTER = 'U123';
});

afterEach(() => {
  for (const key of Object.keys(ENV)) delete ENV[key];
  fs.rmSync(path.join(ROOT, 'data'), { recursive: true, force: true });
});

function github() {
  const calls: string[] = [];
  const fetch: Fetch = async (url) => {
    calls.push(url);
    return { ok: false, status: 404, json: async () => ({ message: 'nope' }) };
  };
  return { fetch, calls };
}

describe('gh_pr: a null condition section', () => {
  it.each([
    ['approveWhen', 'approve'],
    ['mergeWhen', 'merge'],
  ] as const)('%s: null is refused as "must be an object", fetch 0, nothing audited', async (key, action) => {
    writeGithub({ [key]: null });
    const { fetch, calls } = github();
    await expect(
      handleGhPr({ server: 'dev2', action, repo: 'acme/app', pr: 7, sha: SHA, method: 'squash' }, fetch),
    ).rejects.toThrow(`Server dev2: github.${key} must be an object`);
    expect(calls).toEqual([]);
    expect(fs.existsSync(AUDIT)).toBe(false);
  });

  it('a view of a server whose section is refused is refused too, with the same words', async () => {
    writeGithub({ approveWhen: null });
    const { fetch, calls } = github();
    await expect(handleGhPr({ server: 'dev2', action: 'view', repo: 'acme/app', pr: 7 }, fetch)).rejects.toThrow(
      'Server dev2: github.approveWhen must be an object',
    );
    expect(calls).toEqual([]);
  });
});
