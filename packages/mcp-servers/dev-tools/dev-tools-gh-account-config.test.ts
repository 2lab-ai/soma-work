/**
 * A `github` section whose `approveWhen` or `mergeWhen` is `null` (.prd/44 §1.3): the one config check refuses the
 * section with words that name the server and the key, as for any other malformed field — not a raw TypeError — and
 * nothing reaches GitHub. Through the dev-tools `gh` account path here; `gh_pr` has the same test.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Fetch } from '@soma/process-shared/env-github/env-github.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createGhTool } from './dev-tools-mcp-server';

const SHA = '0123456789abcdef0123456789abcdef01234567';
const ACCOUNT = 'acme-staging';
const APPROVE = [
  'api',
  '-X',
  'POST',
  'repos/acme/app/pulls/12/reviews',
  '-f',
  'event=APPROVE',
  '-f',
  `commit_id=${SHA}`,
];
const MERGE = ['pr', 'merge', '12', '-R', 'acme/app', '--match-head-commit', SHA, '--squash'];

let root: string;
let configFile: string;

function writeGithub(over: Record<string, unknown>): void {
  fs.writeFileSync(
    configFile,
    JSON.stringify({
      'server-tools': {
        [ACCOUNT]: {
          envUser: 'env:acme-staging',
          github: {
            token: { $secret: 'gh-env' },
            repos: ['acme/app'],
            approveWhen: { authors: ['soma-bot[bot]'], bases: ['develop'] },
            mergeWhen: { authors: ['soma-bot[bot]'], bases: ['develop'] },
            mergeMethods: ['squash'],
            ...over,
          },
        },
      },
    }),
  );
}

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dev-tools-gh-account-config-')));
  configFile = path.join(root, 'config.json');
  fs.mkdirSync(path.join(root, 'secrets'), { mode: 0o700 });
  fs.writeFileSync(path.join(root, 'secrets', 'gh-env'), 'tok-env-config-test\n', { mode: 0o600 });
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

function call(args: string[]) {
  const calls: string[] = [];
  const fetch: Fetch = async (url) => {
    calls.push(url);
    return { ok: false, status: 404, json: async () => ({ message: 'Not Found' }) };
  };
  const tool = createGhTool({
    env: {
      SOMA_CONFIG_FILE: configFile,
      SOMA_SECRETS_DIR: path.join(root, 'secrets'),
      SOMA_AUDIT_DIR: path.join(root, 'audit'),
      SOMA_REQUESTER: 'U123',
    },
    // The account path never runs gh: a missing binary would fail any call that tried.
    ghBin: { ok: true, path: path.join(root, 'no-gh') },
    tmpRoot: root,
    fetch,
  });
  return { result: tool.call({ account: ACCOUNT, args }), calls };
}

describe('dev-tools gh account: a null condition section', () => {
  it.each([
    ['approveWhen', APPROVE],
    ['mergeWhen', MERGE],
  ] as const)('%s: null is refused as "must be an object", fetch 0', async (key, args) => {
    writeGithub({ [key]: null });
    const { result, calls } = call([...args]);
    const out = await result;
    expect(out.isError).toBe(true);
    expect(out.content).toEqual([{ type: 'text', text: `Server ${ACCOUNT}: github.${key} must be an object` }]);
    expect(calls).toEqual([]);
    expect(fs.existsSync(path.join(root, 'audit'))).toBe(false);
  });

  it('the other key null refuses the whole section too, whichever form is called', async () => {
    writeGithub({ mergeWhen: null });
    const out = await call([...APPROVE]).result;
    expect(out.content).toEqual([{ type: 'text', text: `Server ${ACCOUNT}: github.mergeWhen must be an object` }]);
  });
});
