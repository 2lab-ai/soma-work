/**
 * dev-tools split D2 (#1578, .prd/43 S8 · A7): `gh_read` and `gh_pr` keep working until they are removed, and each
 * answer gains one notice block that names the replacement. The first block is today's answer, byte for byte; an
 * error is today's error, with no notice.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@modelcontextprotocol/sdk/server/index.js', () => ({
  Server: class {
    setRequestHandler() {}
    connect() {}
  },
}));
vi.mock('@modelcontextprotocol/sdk/server/stdio.js', () => ({ StdioServerTransport: class {} }));
vi.mock('@modelcontextprotocol/sdk/types.js', () => ({
  CallToolRequestSchema: Symbol('CallToolRequestSchema'),
  ListToolsRequestSchema: Symbol('ListToolsRequestSchema'),
}));
vi.mock('@soma/process-shared/stderr-logger.js', () => ({
  StderrLogger: class {
    debug() {}
    info() {}
    warn() {}
    error() {}
  },
}));

import { ACCOUNT_GH_FORMS } from '@soma/process-shared/dev-tools/gh-account-argv.js';
import type { Fetch } from '@soma/process-shared/env-github/env-github.js';
import {
  handleGhPr,
  handleGhRead,
  loadConfig,
  resetConfigCache,
  ServerToolsMCPServer,
} from './server-tools-mcp-server.js';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'server-tools-gh-notice-'));
const CONFIG_FILE = path.join(ROOT, 'config.json');
const SECRETS = path.join(ROOT, 'secrets');
const AUDIT = path.join(ROOT, 'data', 'env-audit');
const SHA = 'a'.repeat(40);
const saved = { ...process.env };

const READ_NOTICE =
  'gh_read is going away: read with mcp__dev-tools__gh (the bot reads the same repositories), e.g. ' +
  '{"args": ["api", "repos/<owner>/<repo>/…"]}.';
const VIEW_NOTICE =
  'gh_pr is going away: use mcp__dev-tools__gh {"args": ["pr", "view", "<n>", "-R", "<owner>/<repo>", "--json", "…"]}.';
const WRITE_NOTICE = `gh_pr is going away: approve and merge with mcp__dev-tools__gh and account "<server>" — ${ACCOUNT_GH_FORMS}`;

// Today's first blocks (before D2), for the PR the fake GitHub below answers.
const READ_ANSWER =
  '{"path":"repos/acme/app/pulls/7","status":200,"truncated":false,"body":{"title":"T","state":"open","draft":false,' +
  `"user":{"login":"soma-bot[bot]"},"base":{"ref":"develop"},"head":{"sha":"${SHA}"}}}`;
const VIEW_ANSWER =
  '{"repo":"acme/app","number":7,"title":"T","state":"open","draft":false,"author":"soma-bot[bot]","base":"develop",' +
  `"headSha":"${SHA}","checks":{"total":1,"passed":1,"green":true,"pending":[],"failing":[],"required":["ci"],` +
  '"missing":[]}}';

afterAll(() => fs.rmSync(ROOT, { recursive: true, force: true }));

beforeEach(() => {
  fs.mkdirSync(SECRETS, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(SECRETS, 'gh-org-admin'), 'tok-from-store\n', { mode: 0o600 });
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
            approveWhen: { authors: ['soma-bot[bot]'], bases: ['develop'], requiredChecksGreen: true },
            mergeWhen: { authors: ['soma-bot[bot]'], bases: ['develop'] },
            requiredChecks: ['ci'],
          },
        },
      },
    }),
  );
  process.env.SOMA_CONFIG_FILE = CONFIG_FILE;
  process.env.SOMA_SECRETS_DIR = SECRETS;
  process.env.SOMA_AUDIT_DIR = AUDIT;
  process.env.SOMA_REQUESTER = 'U123';
  resetConfigCache();
  loadConfig();
});

afterEach(() => {
  process.env = { ...saved };
  vi.unstubAllGlobals();
  fs.rmSync(path.join(ROOT, 'data'), { recursive: true, force: true });
});

function github(prOver: Record<string, unknown> = {}): Fetch {
  return async (url, init) => {
    const p = url.replace('https://api.github.com', '');
    const json = (v: unknown, status = 200) => ({ ok: status < 400, status, json: async () => v });
    if (init.method === 'GET' && p === '/repos/acme/app/pulls/7') {
      return json({
        title: 'T',
        state: 'open',
        draft: false,
        user: { login: 'soma-bot[bot]' },
        base: { ref: 'develop' },
        head: { sha: SHA },
        ...prOver,
      });
    }
    if (p.includes('/check-runs'))
      return json({ total_count: 1, check_runs: [{ name: 'ci', status: 'completed', conclusion: 'success' }] });
    if (p.includes('/status?')) return json({ state: 'pending', total_count: 0, statuses: [] });
    if (init.method === 'POST' || init.method === 'PUT') return json({ id: 11, sha: 'c'.repeat(40) });
    return json({ message: 'nope' }, 404);
  };
}

const text = (t: string) => ({ type: 'text', text: t });

describe('gh_read and gh_pr: the answer is unchanged, with a notice after it (S8)', () => {
  it('gh_read', async () => {
    const out = await handleGhRead({ server: 'dev2', path: 'repos/acme/app/pulls/7' }, github());
    expect(out.content).toEqual([text(READ_ANSWER), text(READ_NOTICE)]);
  });

  it('gh_pr view', async () => {
    const out = await handleGhPr({ server: 'dev2', action: 'view', repo: 'acme/app', pr: 7 }, github());
    expect(out.content).toEqual([text(VIEW_ANSWER), text(VIEW_NOTICE)]);
  });

  it('gh_pr approve', async () => {
    const out = await handleGhPr({ server: 'dev2', action: 'approve', repo: 'acme/app', pr: 7, sha: SHA }, github());
    expect(out.content).toEqual([text(`approved acme/app#7 at ${SHA}`), text(WRITE_NOTICE)]);
  });

  it('gh_pr merge', async () => {
    const out = await handleGhPr({ server: 'dev2', action: 'merge', repo: 'acme/app', pr: 7, sha: SHA }, github());
    expect(out.content).toEqual([text(`merged acme/app#7 at ${SHA} as ${'c'.repeat(40)}`), text(WRITE_NOTICE)]);
  });

  it("the approve/merge notice shows both account forms, the dev-tools gh's own text", async () => {
    const out = await handleGhPr({ server: 'dev2', action: 'approve', repo: 'acme/app', pr: 7, sha: SHA }, github());
    const notice = out.content[1]?.text ?? '';
    expect(notice).toContain('mcp__dev-tools__gh and account "<server>"');
    expect(notice).toContain('"event=APPROVE","-f","commit_id=<head SHA>"');
    expect(notice).toContain('"--match-head-commit","<head SHA>","--squash"');
    expect(notice.endsWith(ACCOUNT_GH_FORMS)).toBe(true);
  });
});

describe("through the server's tool dispatch", () => {
  const server = new ServerToolsMCPServer();

  it('answers with both blocks', async () => {
    vi.stubGlobal('fetch', github());
    const out = await server.handleTool('gh_read', { server: 'dev2', path: 'repos/acme/app/pulls/7' });
    expect(out).toEqual({ content: [text(READ_ANSWER), text(READ_NOTICE)] });
  });

  // An error is thrown as today; the base server turns it into its one `Error: …` block, with no notice.
  it('throws today’s errors unchanged', async () => {
    vi.stubGlobal('fetch', github({ user: { login: 'someone' } }));
    await expect(
      server.handleTool('gh_pr', { server: 'dev2', action: 'approve', repo: 'acme/app', pr: 7, sha: SHA }),
    ).rejects.toThrow(/^not approved: author someone/);
    await expect(server.handleTool('gh_read', { server: 'dev2', path: 'repos/acme/app/hooks' })).rejects.toThrow(
      'hooks is not a part gh_read reads',
    );
  });
});

describe('the tool descriptions say the tools are going away', () => {
  const GH_READ_TODAY =
    "GET one path of a server's environment repository with the environment's own GitHub token (never shown): " +
    'commits, compare, pulls, issues, actions runs/jobs/workflows, check-runs, statuses, branches, contents, ' +
    'releases, tags, deployments. Returns {path, truncated, body} (body is the JSON answer, or its first ' +
    '200000 characters as text when truncated). Name `fields` to get only those parts back. Redirects are not ' +
    "followed. For deploy confirmation and QA. Admins, or a user the environment's admin approved.";
  const GH_PR_TODAY =
    "Act on one GitHub PR as a server's environment user, with that environment's own token (no model reads it). " +
    "view: the PR's state, author, base, head SHA and checks. approve: only when the environment's approveWhen " +
    'holds (author, base, all checks green) and `sha` is still the head. merge: only into one of the ' +
    "environment's mergeWhen bases, by a listed author, with all checks green, at `sha`. approve and merge " +
    'are audited. Admins only.';

  it('prefixes gh_read and gh_pr, and leaves the rest of each description as it was', async () => {
    const tools = new ServerToolsMCPServer().defineTools();
    const description = (name: string) => tools.find((t) => t.name === name)?.description;
    expect(description('gh_read')).toBe(
      `Going away — use mcp__dev-tools__gh (the bot reads the same repositories). ${GH_READ_TODAY}`,
    );
    expect(description('gh_pr')).toBe(
      `Going away — use mcp__dev-tools__gh (view as the bot; approve and merge with account). ${GH_PR_TODAY}`,
    );
  });
});
