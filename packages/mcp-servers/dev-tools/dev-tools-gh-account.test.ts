/**
 * dev-tools `gh` with `account` (.prd/43 S2–S7, .prd/44 §1.4): an environment's GitHub account approves or merges one
 * PR. The call never reaches gh: the argv is parsed into an op, the account is the `github` section of that server-tools
 * server (only its `$secret`s resolved), and the op runs through the same approve/merge code and audit ledger as
 * server-tools `gh_pr`, recorded as `dev-tools.gh`. Without `account` nothing changes: gh runs as the bot.
 *
 * GitHub is a fake (an injected fetch); gh is a fake that records every run, so a test can tell it never ran.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import {
  ACCOUNT_GH_FORMS,
  ACCOUNT_NAME_REASON,
  classifyAccountGhArgv,
} from '@soma/process-shared/dev-tools/gh-account-argv.js';
import type { Fetch, HttpResponse } from '@soma/process-shared/env-github/env-github.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createGhTool, GH_TOOL, NO_BOT_IDENTITY } from './dev-tools-mcp-server';

// The fake gh and the live-server test start real node processes; on a loaded host one start can take seconds.
vi.setConfig({ testTimeout: 45_000 });

const ENV_TOKEN = 'tok-env-from-store-5d2';
const BOT_TOKEN = ['ghs', 'BotTok3n'.repeat(5)].join('_');
const SHA = '0123456789abcdef0123456789abcdef01234567';
const OTHER = 'f'.repeat(40);
const ACCOUNT = 'acme-staging';
const REVIEWS = 'repos/acme/app/pulls/12/reviews';
const APPROVE = ['api', '-X', 'POST', REVIEWS, '-f', 'event=APPROVE', '-f', `commit_id=${SHA}`];
const MERGE = ['pr', 'merge', '12', '-R', 'acme/app', '--match-head-commit', SHA, '--squash'];

let root: string;
let marker: string;
let configFile: string;
let secrets: string;
let audit: string;

/** The `github` section of the account, as config.json holds it (the token a `$secret`). */
function githubSection(over: Record<string, unknown> = {}) {
  return {
    token: { $secret: 'gh-env' },
    repos: ['acme/app'],
    approveWhen: { authors: ['soma-bot[bot]'], bases: ['develop'] },
    mergeWhen: { authors: ['soma-bot[bot]'], bases: ['develop'] },
    mergeMethods: ['squash'],
    requiredChecks: ['ci'],
    ...over,
  };
}

function writeConfig(github: Record<string, unknown> = githubSection()) {
  fs.writeFileSync(
    configFile,
    JSON.stringify({
      'server-tools': {
        [ACCOUNT]: {
          envUser: 'env:acme-staging',
          ssh: { host: 'staging-host' },
          // Another section's secret is not in the store: only the github section's are resolved here.
          databases: { main: { type: 'mysql', password: { $secret: 'db-not-in-store' } } },
          github,
        },
        nogh: { ssh: { host: 'other-host' } },
        // A token written into config.json is never used.
        plain: { github: { ...githubSection(), token: ENV_TOKEN } },
        unstored: { github: githubSection({ token: { $secret: 'gh-not-in-store' } }) },
        // The reserved key is tool permission config, not a server.
        permission: { github: githubSection() },
      },
    }),
  );
}

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dev-tools-gh-account-')));
  marker = path.join(root, 'spawned');
  configFile = path.join(root, 'config.json');
  secrets = path.join(root, 'secrets');
  audit = path.join(root, 'data', 'env-audit');
  fs.mkdirSync(secrets, { mode: 0o700 });
  fs.writeFileSync(path.join(secrets, 'gh-env'), `${ENV_TOKEN}\n`, { mode: 0o600 });
  writeConfig();
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

/** A fake gh: records its argv in `marker`, prints its environment as JSON. */
function fakeGh(): string {
  const bin = path.join(root, 'gh');
  fs.writeFileSync(
    bin,
    `#!${process.execPath}
const fs = require('node:fs');
fs.appendFileSync(${JSON.stringify(marker)}, JSON.stringify(process.argv.slice(2)) + '\\n');
if (process.argv[2] === '--version') { process.stdout.write('gh version 2.104.0\\n'); process.exit(0); }
process.stdout.write(JSON.stringify({ env: process.env }));
`,
    { mode: 0o755 },
  );
  return bin;
}

/** gh runs for tool calls (a server's startup `--version` probe not counted). */
function spawned(): number {
  if (!fs.existsSync(marker)) return 0;
  return fs
    .readFileSync(marker, 'utf8')
    .split('\n')
    .filter(Boolean)
    .filter((line) => line !== '["--version"]').length;
}

/** A bot config dir the host serves. */
function botConfigDir(): string {
  const dir = path.join(root, 'bot-gh');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dir, 'hosts.yml'), `github.com:\n    oauth_token: ${BOT_TOKEN}\n`, { mode: 0o600 });
  return dir;
}

/** The server's environment as the host would start it for the account path. No bot config dir unless asked. */
function serverEnv(extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH,
    SOMA_CONFIG_FILE: configFile,
    SOMA_SECRETS_DIR: secrets,
    SOMA_AUDIT_DIR: audit,
    SOMA_REQUESTER: 'U123',
    ...extra,
  };
}

interface Call {
  method: string;
  path: string;
  auth: string;
  body?: string;
}

/**
 * A fake GitHub where acme/app#12 is open at SHA into develop, by the bot, with `ci` green. `pr` overrides the PR,
 * `checks` the check runs; `reread` is the PR the second and later reads see (a push in between).
 */
function github(options: { pr?: Record<string, unknown>; checks?: unknown[]; reread?: Record<string, unknown> } = {}) {
  const calls: Call[] = [];
  let reads = 0;
  const fetch: Fetch = async (url, init) => {
    const p = url.replace('https://api.github.com', '');
    calls.push({ method: init.method, path: p, auth: init.headers.Authorization, body: init.body });
    const json = (v: unknown, status = 200): HttpResponse => ({ ok: status < 400, status, json: async () => v });
    if (init.method === 'GET' && p === '/repos/acme/app/pulls/12') {
      reads++;
      return json({
        title: 'T',
        state: 'open',
        draft: false,
        user: { login: 'soma-bot[bot]' },
        base: { ref: 'develop' },
        head: { sha: SHA },
        ...options.pr,
        ...(reads > 1 ? options.reread : {}),
      });
    }
    if (p.includes('/check-runs')) {
      const runs = options.checks ?? [{ name: 'ci', status: 'completed', conclusion: 'success' }];
      return json({ total_count: runs.length, check_runs: runs });
    }
    if (p.includes('/status?')) return json({ state: 'pending', total_count: 0, statuses: [] });
    if (init.method === 'POST' || init.method === 'PUT') return json({ id: 11, sha: 'c'.repeat(40) });
    return json({ message: 'Not Found' }, 404);
  };
  return { fetch, calls, writes: () => calls.filter((c) => c.method !== 'GET') };
}

function tool(env: NodeJS.ProcessEnv, fetch: Fetch) {
  return createGhTool({ env, ghBin: { ok: true, path: fakeGh() }, tmpRoot: root, fetch });
}

function text(result: { content: Array<{ type: string; text?: string }> }): string {
  const first = result.content[0];
  return first && first.type === 'text' ? (first.text ?? '') : '';
}

const ledger = () => {
  const file = path.join(audit, 'env-audit.jsonl');
  return fs.existsSync(file)
    ? fs
        .readFileSync(file, 'utf8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l))
    : [];
};

describe('dev-tools gh account: the tool definition', () => {
  it('takes an optional account and says what it does, and that a review without it is the bot’s own', () => {
    expect(GH_TOOL.inputSchema.required).toEqual(['args']);
    const account = (GH_TOOL.inputSchema.properties as Record<string, { type: string; description: string }>).account;
    expect(account.type).toBe('string');
    expect(account.description).toContain(ACCOUNT_GH_FORMS);
    expect(account.description).toContain(
      "A review sent without `account` is the bot's own review (no conditions, no ledger).",
    );
    expect(GH_TOOL.description).toMatch(/account/);
  });
});

describe('dev-tools gh account: S2 approve · S3 merge', () => {
  it('S2: approves pinned to the SHA with the environment token, ledger intent and done as dev-tools.gh, no gh', async () => {
    const gh = github();
    const result = await tool(serverEnv(), gh.fetch).call({ account: ACCOUNT, args: [...APPROVE, '-f', 'body=ok'] });
    expect(result.isError).toBeFalsy();
    expect(text(result)).toBe(`approved acme/app#12 at ${SHA}`);
    const review = gh.writes();
    expect(review).toHaveLength(1);
    expect(review[0]).toMatchObject({ method: 'POST', path: '/repos/acme/app/pulls/12/reviews' });
    expect(JSON.parse(review[0].body ?? '{}')).toMatchObject({ event: 'APPROVE', commit_id: SHA });
    expect(JSON.parse(review[0].body ?? '{}').body).toMatch(/^ok\n\n/);
    expect(gh.calls.every((c) => c.auth === `Bearer ${ENV_TOKEN}`)).toBe(true);
    expect(ledger().map((r) => [r.tool, r.phase, r.server, r.envUser, r.requester, r.action, r.detail.sha])).toEqual([
      ['dev-tools.gh', 'intent', ACCOUNT, 'env:acme-staging', 'U123', 'approve', SHA],
      ['dev-tools.gh', 'done', ACCOUNT, 'env:acme-staging', 'U123', 'approve', SHA],
    ]);
    expect(spawned()).toBe(0);
  });

  it('S3: merges at the SHA after reading head and base once more, ledger intent and done, no gh', async () => {
    const gh = github();
    const result = await tool(serverEnv(), gh.fetch).call({ account: ACCOUNT, args: MERGE });
    expect(result.isError).toBeFalsy();
    expect(text(result)).toBe(`merged acme/app#12 at ${SHA} as ${'c'.repeat(40)}`);
    const put = gh.calls.findIndex((c) => c.method === 'PUT');
    expect(gh.calls[put]).toMatchObject({ path: '/repos/acme/app/pulls/12/merge' });
    expect(JSON.parse(gh.calls[put].body ?? '{}')).toEqual({ sha: SHA, merge_method: 'squash' });
    expect(gh.calls[put - 1]).toMatchObject({ method: 'GET', path: '/repos/acme/app/pulls/12' });
    expect(ledger().map((r) => [r.tool, r.phase, r.action, r.detail.method])).toEqual([
      ['dev-tools.gh', 'intent', 'merge', 'squash'],
      ['dev-tools.gh', 'done', 'merge', 'squash'],
    ]);
    expect(spawned()).toBe(0);
  });

  it('S3: a push between the look and the merge is caught by the re-read: no merge, recorded failed', async () => {
    const gh = github({ reread: { head: { sha: OTHER } } });
    const result = await tool(serverEnv(), gh.fetch).call({ account: ACCOUNT, args: MERGE });
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/the PR changed since the look/);
    expect(gh.writes()).toEqual([]);
    expect(ledger().map((r) => [r.tool, r.phase])).toEqual([
      ['dev-tools.gh', 'intent'],
      ['dev-tools.gh', 'failed'],
    ]);
  });

  it('works without a bot identity: the account path does not need the bot config dir', async () => {
    const gh = github();
    const env = serverEnv();
    expect(env.SOMA_DEV_TOOLS_GH_CONFIG_DIR).toBeUndefined();
    const result = await tool(env, gh.fetch).call({ account: ACCOUNT, args: APPROVE });
    expect(text(result)).toBe(`approved acme/app#12 at ${SHA}`);
    const bot = await tool(env, gh.fetch).call({ args: ['pr', 'view', '12', '-R', 'acme/app'] });
    expect(bot).toMatchObject({ isError: true, content: [{ type: 'text', text: NO_BOT_IDENTITY }] });
    expect(spawned()).toBe(0);
  });
});

describe('dev-tools gh account: S4 · S4a conditions', () => {
  const cases: Array<[string, { pr?: Record<string, unknown>; checks?: unknown[] }, string[], RegExp]> = [
    ['the SHA is not the head', {}, [...APPROVE.slice(0, -1), `commit_id=${OTHER}`], /^not approved: head is /],
    [
      'a check is red',
      { checks: [{ name: 'ci', status: 'completed', conclusion: 'failure' }] },
      APPROVE,
      /^not approved: checks are not all green/,
    ],
    [
      'a check is unfinished',
      { checks: [{ name: 'ci', status: 'in_progress', conclusion: null }] },
      MERGE,
      /^not merged: checks are not all green/,
    ],
    ['the author is not listed', { pr: { user: { login: 'someone' } } }, APPROVE, /^not approved: author someone /],
    ['the base is not listed', { pr: { base: { ref: 'main' } } }, MERGE, /^not merged: base main /],
    ['the method is not listed', {}, [...MERGE.slice(0, -1), '--rebase'], /^not merged: merge method rebase /],
    ['a draft', { pr: { draft: true } }, APPROVE, /^not approved: PR is a draft/],
  ];

  // The server has no notion of an admin: whoever the requester is, the account's conditions hold.
  for (const requester of ['env:acme-staging', 'U0ADMIN1']) {
    it.each(
      cases,
    )(`%s (requester ${requester}): refused, no write, no ledger row, no gh`, async (_l, fake, args, why) => {
      const gh = github(fake);
      const result = await tool(serverEnv({ SOMA_REQUESTER: requester }), gh.fetch).call({ account: ACCOUNT, args });
      expect(result.isError).toBe(true);
      expect(text(result)).toMatch(why);
      expect(gh.writes()).toEqual([]);
      expect(ledger()).toEqual([]);
      expect(spawned()).toBe(0);
    });
  }

  it('a repository the account does not list: refused before any GitHub call', async () => {
    const gh = github();
    const args = ['pr', 'merge', '12', '-R', 'acme/other', '--match-head-commit', SHA, '--squash'];
    const result = await tool(serverEnv(), gh.fetch).call({ account: ACCOUNT, args });
    expect(result.isError).toBe(true);
    expect(text(result)).toBe("acme/other is not one of this environment's repositories");
    expect(gh.calls).toEqual([]);
    expect(ledger()).toEqual([]);
  });

  it('no requester, or no audit ledger: nothing is written', async () => {
    const one = github();
    const noRequester = await tool(serverEnv({ SOMA_REQUESTER: undefined }), one.fetch).call({
      account: ACCOUNT,
      args: APPROVE,
    });
    expect(text(noRequester)).toBe('not approved: the session has no requester to record');
    const two = github();
    const noLedger = await tool(serverEnv({ SOMA_AUDIT_DIR: undefined }), two.fetch).call({
      account: ACCOUNT,
      args: MERGE,
    });
    expect(text(noLedger)).toBe('not merged: the audit ledger is not configured (SOMA_AUDIT_DIR)');
    expect([...one.writes(), ...two.writes()]).toEqual([]);
    expect(ledger()).toEqual([]);
  });
});

describe('dev-tools gh account: S6a · S6b · S7 refused before anything runs', () => {
  // With a bot identity served too: a refused account call must not fall back to the bot.
  const env = () => serverEnv({ SOMA_DEV_TOOLS_GH_CONFIG_DIR: botConfigDir() });

  it.each([
    ['empty', ''],
    ['a number', 1],
    ['null', null],
    ['undefined', undefined],
    ['a space inside', 'acme staging'],
    ['a leading space', ` ${ACCOUNT}`],
    ['a leading dot', '.acme'],
  ])('S6a %s: the name refusal, fetch 0, gh 0', async (_label, account) => {
    const gh = github();
    const result = await tool(env(), gh.fetch).call({ account, args: APPROVE });
    expect(result).toMatchObject({ isError: true, content: [{ type: 'text', text: ACCOUNT_NAME_REASON }] });
    expect(gh.calls).toEqual([]);
    expect(spawned()).toBe(0);
  });

  it.each([
    ['no such server', 'acme-prod'],
    ['the name in another case', 'ACME-STAGING'],
    ['a server without a github section', 'nogh'],
    ['a github section whose token is written into config.json', 'plain'],
    ['the reserved permission key', 'permission'],
    ['an inherited object key', 'constructor'],
    ['another inherited key', 'toString'],
  ])('S6b %s: "no GitHub account <name>", fetch 0, gh 0', async (_label, account) => {
    const gh = github();
    const result = await tool(env(), gh.fetch).call({ account, args: APPROVE });
    expect(result).toMatchObject({ isError: true, content: [{ type: 'text', text: `no GitHub account ${account}` }] });
    expect(gh.calls).toEqual([]);
    expect(spawned()).toBe(0);
  });

  it('S6b with no config at all, or an unreadable one', async () => {
    const gh = github();
    const none = await tool(serverEnv({ SOMA_CONFIG_FILE: undefined }), gh.fetch).call({
      account: ACCOUNT,
      args: APPROVE,
    });
    expect(text(none)).toBe(`no GitHub account ${ACCOUNT}`);
    const missing = await tool(serverEnv({ SOMA_CONFIG_FILE: path.join(root, 'nope.json') }), gh.fetch).call({
      account: ACCOUNT,
      args: APPROVE,
    });
    expect(text(missing)).toBe(`no GitHub account ${ACCOUNT}`);
    fs.writeFileSync(configFile, `{"server-tools": {"${ACCOUNT}": {"github": {"token": "${ENV_TOKEN}"`);
    const broken = await tool(serverEnv(), gh.fetch).call({ account: ACCOUNT, args: APPROVE });
    expect(text(broken)).toBe(`no GitHub account ${ACCOUNT}: the config could not be read`);
    expect(text(broken)).not.toContain(ENV_TOKEN);
    expect(gh.calls).toEqual([]);
    expect(spawned()).toBe(0);
  });

  it('a github token that is not in the secret store: refused without naming the secret, fetch 0', async () => {
    const gh = github();
    const result = await tool(env(), gh.fetch).call({ account: 'unstored', args: APPROVE });
    expect(text(result)).toBe('no GitHub account unstored: its token could not be read from the secret store');
    expect(gh.calls).toEqual([]);
  });

  it.each([
    ['pr review --approve', ['pr', 'review', '12', '-R', 'acme/app', '--approve']],
    ['pr merge --admin', [...MERGE, '--admin']],
    ['--repo=o/r', ['pr', 'merge', '12', '--repo=acme/app', '--match-head-commit', SHA, '--squash']],
    ['-F', [...APPROVE, '-F', 'body=@/etc/passwd']],
    ['-R o/a --repo o/b', [...MERGE, '--repo', 'acme/other']],
    ['an uppercase SHA', [...MERGE.slice(0, -2), SHA.toUpperCase(), '--squash']],
    ['a read', ['pr', 'view', '12', '-R', 'acme/app']],
    ['an api read', ['api', 'repos/acme/app']],
    ['no args', undefined],
  ])('S7 %s: the classifier reason with both forms, fetch 0, gh 0', async (_label, args) => {
    const gh = github();
    const result = await tool(env(), gh.fetch).call({ account: ACCOUNT, args });
    const verdict = classifyAccountGhArgv(args);
    expect(verdict.ok).toBe(false);
    if (verdict.ok) return;
    expect(result).toMatchObject({ isError: true, content: [{ type: 'text', text: verdict.reason }] });
    expect(text(result)).toContain(ACCOUNT_GH_FORMS);
    expect(gh.calls).toEqual([]);
    expect(spawned()).toBe(0);
  });

  it('a section that fails gh_pr’s check is refused with gh_pr’s words: a string where a list belongs', async () => {
    writeConfig(githubSection({ approveWhen: { authors: 'soma-bot[bot]', bases: ['develop'] } }));
    const gh = github();
    const result = await tool(env(), gh.fetch).call({ account: ACCOUNT, args: APPROVE });
    expect(text(result)).toBe(`Server ${ACCOUNT}: github.approveWhen.authors must be a list`);
    expect(gh.calls).toEqual([]);
    expect(spawned()).toBe(0);
  });
});

describe('dev-tools gh without account: the bot path', () => {
  it('gh runs as the bot and its environment carries no SOMA_* variable', async () => {
    const gh = github();
    const result = await tool(serverEnv({ SOMA_DEV_TOOLS_GH_CONFIG_DIR: botConfigDir() }), gh.fetch).call({
      args: ['pr', 'view', '12', '-R', 'acme/app'],
    });
    expect(result.isError).toBe(false);
    const child = JSON.parse(JSON.parse(text(result)).stdout).env as Record<string, string>;
    expect(Object.keys(child).filter((k) => k.startsWith('SOMA_'))).toEqual([]);
    expect(JSON.stringify(child)).not.toContain(ENV_TOKEN);
    expect(gh.calls).toEqual([]);
    expect(ledger()).toEqual([]);
    expect(spawned()).toBe(1);
  });
});

describe('dev-tools gh account: the server process', () => {
  const wrapper = path.resolve(__dirname, '../fixtures/mcp-server-wrapper.cjs');
  const transports: StdioClientTransport[] = [];
  afterEach(async () => {
    await Promise.allSettled(transports.splice(0).map((transport) => transport.close()));
  });

  it('starts without a bot config dir, lists account in the schema, and refuses an unknown account', async () => {
    const bin = fakeGh();
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ['--import', 'tsx', wrapper],
      cwd: path.resolve(__dirname, '../../..'),
      env: { ...serverEnv({ SOMA_GH_BIN: bin, HOME: root }), MCP_ENTRYPOINT_TARGET: 'dev-tools' } as Record<
        string,
        string
      >,
      stderr: 'pipe',
    });
    transports.push(transport);
    const client = new Client({ name: 'dev-tools-account-test', version: '1.0.0' });
    await client.connect(transport, { timeout: 30_000 });
    const listed = await client.listTools(undefined, { timeout: 30_000 });
    expect(Object.keys(listed.tools[0].inputSchema.properties ?? {})).toEqual(['args', 'account']);
    const result = (await client.callTool(
      { name: 'gh', arguments: { account: 'acme-prod', args: APPROVE } },
      undefined,
      { timeout: 30_000 },
    )) as { content: Array<{ type: string; text?: string }>; isError?: boolean };
    expect(result.isError).toBe(true);
    expect(text(result)).toBe('no GitHub account acme-prod');
    expect(spawned()).toBe(0);
  });
});
