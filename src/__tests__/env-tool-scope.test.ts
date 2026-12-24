import * as fs from 'node:fs';
import * as path from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { DATA_DIR } from '../env-paths';
import { checkEnvironmentToolAccess } from '../env-skill-registry';
import {
  DEV_TOOLS_GH_ACCOUNT_ADMIN_ONLY,
  envToolScope,
  githubMcpToolOf,
  PHONE_CALL_ADMIN_ONLY,
  PHONE_CALLS_ADMIN_ONLY,
} from '../env-tool-scope';
import type { Environment } from '../env-users';
import { checkSecretAccess, secretsForCall } from '../secrets/secret-access';
import { ADMIN_ONLY_SERVER_TOOLS } from '../server-tools-admin/catalog';
import { grantEnvironment, grantSecret } from '../user-skill-grants-store';

/**
 * One function turns a call into "which server-tools server it acts on, and what of it" (.prd/43 decision 7, .prd/44
 * §2.2): server-tools by `server`, dev-tools `gh` by `account`, phone by `line`. The environment gate and the secret
 * table read the server and the section from it, so a dev-tools account call is judged on the same server and grants
 * as the server-tools call it stands for.
 */

const SHA = '0123456789abcdef0123456789abcdef01234567';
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

describe('envToolScope', () => {
  it('server-tools: the server it names, and the admin-only text of the catalog', () => {
    expect(envToolScope('mcp__server-tools__gh_pr', { server: 'dev2', action: 'approve' })).toEqual({
      tool: 'gh_pr',
      server: 'dev2',
      adminOnly: ADMIN_ONLY_SERVER_TOOLS.get('mcp__server-tools__gh_pr'),
    });
    expect(envToolScope('mcp__server-tools__db_query', { server: 'dev2' })).toEqual({
      tool: 'db_query',
      server: 'dev2',
    });
    // No server named, or not a string: no server, the tool still known.
    expect(envToolScope('mcp__server-tools__list', {})).toEqual({ tool: 'list' });
    expect(envToolScope('mcp__server-tools__ssh_exec', { server: 3 })).toEqual({
      tool: 'ssh_exec',
      adminOnly: ADMIN_ONLY_SERVER_TOOLS.get('mcp__server-tools__ssh_exec'),
    });
    expect(envToolScope('mcp__server-tools__logs', undefined)).toEqual({ tool: 'logs' });
  });

  it('dev-tools gh with an account key: that server, always admin-only, its github section', () => {
    expect(envToolScope('mcp__dev-tools__gh', { account: 'acme-dev2', args: APPROVE })).toEqual({
      tool: 'gh',
      server: 'acme-dev2',
      adminOnly: DEV_TOOLS_GH_ACCOUNT_ADMIN_ONLY,
      clause: 'github',
    });
    expect(DEV_TOOLS_GH_ACCOUNT_ADMIN_ONLY).toBe(
      "gh with an account acts with an environment's own GitHub token and is for admins only.",
    );
    // A key whose value is not a string names no server, and stays admin-only.
    for (const account of [null, 1, undefined, { name: 'x' }]) {
      expect(envToolScope('mcp__dev-tools__gh', { account, args: APPROVE })).toEqual({
        tool: 'gh',
        adminOnly: DEV_TOOLS_GH_ACCOUNT_ADMIN_ONLY,
        clause: 'github',
      });
    }
  });

  it('dev-tools gh without an account key, or with an inherited one: not an environment call', () => {
    expect(envToolScope('mcp__dev-tools__gh', { args: ['pr', 'view', '1', '-R', 'acme/app'] })).toBeUndefined();
    expect(envToolScope('mcp__dev-tools__gh', undefined)).toBeUndefined();
    expect(envToolScope('mcp__dev-tools__gh', Object.create({ account: 'acme-dev2' }))).toBeUndefined();
  });

  it('phone call and calls: the line, admin-only by name; only call uses the phone section', () => {
    expect(envToolScope('mcp__phone__call', { line: 'acme-dev2', to: '010', purpose: 'x' })).toEqual({
      tool: 'call',
      server: 'acme-dev2',
      adminOnly: PHONE_CALL_ADMIN_ONLY,
      clause: 'phone',
    });
    expect(envToolScope('mcp__phone__calls', { line: 'acme-dev2' })).toEqual({
      tool: 'calls',
      server: 'acme-dev2',
      adminOnly: PHONE_CALLS_ADMIN_ONLY,
    });
    expect(envToolScope('mcp__phone__call', {})).toEqual({
      tool: 'call',
      adminOnly: PHONE_CALL_ADMIN_ONLY,
      clause: 'phone',
    });
    expect(envToolScope('mcp__phone__calls', { line: 7 })).toEqual({
      tool: 'calls',
      adminOnly: PHONE_CALLS_ADMIN_ONLY,
    });
  });

  it('any other tool is not an environment call', () => {
    for (const tool of [
      'mcp__github__get_issue',
      'mcp__dev-tools__gh2',
      'mcp__dev-tools__GH',
      'mcp__phone__call2',
      'mcp__phone__',
      'mcp__plugin_x_phone__call',
      'Bash',
      '',
    ]) {
      expect(envToolScope(tool, { server: 'dev2', account: 'dev2', line: 'dev2' }), tool).toBeUndefined();
    }
  });
});

describe('the environment gate reads the server from the scope', () => {
  const thread = { channel: 'C1', threadTs: '171.2' };
  const dev2: Environment = { id: 'env:acme-dev2', servers: ['acme-dev2'], skills: [] };

  beforeEach(() => {
    fs.rmSync(path.join(DATA_DIR, 'env-skill-grants.json'), { force: true });
  });

  it('gh with account on an environment server is gated like gh_pr on it, with the same words', () => {
    const gh = checkEnvironmentToolAccess(
      'mcp__dev-tools__gh',
      { account: 'acme-dev2', args: APPROVE },
      'UENVSCOPE1',
      thread,
      [dev2],
    );
    const ghPr = checkEnvironmentToolAccess(
      'mcp__server-tools__gh_pr',
      { server: 'acme-dev2', action: 'approve' },
      'UENVSCOPE1',
      thread,
      [dev2],
    );
    expect(gh).toMatch(/acme-dev2 belongs to environment acme-dev2/);
    expect(gh).toBe(ghPr);
    grantEnvironment('env:acme-dev2', 'UENVSCOPE1');
    expect(
      checkEnvironmentToolAccess('mcp__dev-tools__gh', { account: 'acme-dev2', args: APPROVE }, 'UENVSCOPE1', thread, [
        dev2,
      ]),
    ).toBeNull();
  });

  it('not an environment server, no account, or no string: not this gate’s call', () => {
    const call = (tool: string, input: Record<string, unknown>) =>
      checkEnvironmentToolAccess(tool, input, 'UENVSCOPE2', thread, [dev2]);
    expect(call('mcp__dev-tools__gh', { account: 'other', args: APPROVE })).toBeUndefined();
    expect(call('mcp__dev-tools__gh', { args: APPROVE })).toBeUndefined();
    expect(call('mcp__dev-tools__gh', { account: null, args: APPROVE })).toBeUndefined();
    expect(call('mcp__phone__calls', {})).toBeUndefined();
    // phone: the line names the server.
    expect(call('mcp__phone__call', { line: 'acme-dev2' })).toMatch(/acme-dev2 belongs to environment/);
    expect(call('mcp__phone__calls', { line: 'acme-dev2' })).toMatch(/acme-dev2 belongs to environment/);
  });
});

describe('the secret table reads the section from the scope', () => {
  const SECTION = {
    permission: { github: { token: { $secret: 'never-a-server' } } },
    'acme-dev2': {
      envUser: 'env:acme-dev2',
      ssh: { host: 'dev2' },
      databases: { app: { type: 'mysql', password: { $secret: 'dev2-db-app' } } },
      github: { repos: ['acme/app'], token: { $secret: 'gh-org-admin' } },
      phone: { apiKey: { $secret: 'phone-key' } },
    },
    nogh: { ssh: { host: 'x' }, databases: { app: { password: { $secret: 'nogh-db' } } } },
  };

  it('gh with account uses the github secrets of that server — the same as gh_pr on it', () => {
    const gh = secretsForCall(SECTION, 'mcp__dev-tools__gh', { account: 'acme-dev2', args: APPROVE });
    expect(gh).toEqual(['gh-org-admin']);
    expect(gh).toEqual(secretsForCall(SECTION, 'mcp__server-tools__gh_pr', { server: 'acme-dev2', action: 'approve' }));
  });

  it('phone call uses the phone section; phone calls uses none, so a secret grant never opens it', () => {
    expect(secretsForCall(SECTION, 'mcp__phone__call', { line: 'acme-dev2', to: '010' })).toEqual(['phone-key']);
    expect(secretsForCall(SECTION, 'mcp__phone__calls', { line: 'acme-dev2' })).toEqual([]);
  });

  it('no such server, no section, the reserved key, an inherited key, no account: no secret', () => {
    for (const account of ['other', 'nogh', 'permission', 'constructor', 'toString']) {
      expect(secretsForCall(SECTION, 'mcp__dev-tools__gh', { account, args: APPROVE }), account).toEqual([]);
    }
    expect(secretsForCall(SECTION, 'mcp__dev-tools__gh', { args: APPROVE })).toEqual([]);
    expect(secretsForCall(SECTION, 'mcp__dev-tools__gh', { account: 1, args: APPROVE })).toEqual([]);
    expect(secretsForCall(SECTION, 'mcp__phone__call', { line: 'nogh' })).toEqual([]);
    expect(secretsForCall(SECTION, 'mcp__github__get_issue', { server: 'acme-dev2' })).toEqual([]);
  });

  it('checkSecretAccess: gh with account is covered by the github secret grant, like gh_pr', () => {
    const input = { account: 'acme-dev2', args: APPROVE };
    expect(checkSecretAccess('mcp__dev-tools__gh', input, 'USECSCOPE1', undefined, SECTION)).toEqual({
      kind: 'missing',
      names: ['gh-org-admin'],
    });
    grantSecret('gh-org-admin', 'USECSCOPE1');
    expect(checkSecretAccess('mcp__dev-tools__gh', input, 'USECSCOPE1', undefined, SECTION)).toEqual({
      kind: 'covered',
    });
    expect(checkSecretAccess('mcp__phone__calls', { line: 'acme-dev2' }, 'USECSCOPE1', undefined, SECTION)).toEqual({
      kind: 'none',
    });
  });
});

describe('githubMcpToolOf — whose grant gate a gh call as the bot follows', () => {
  const GH = 'mcp__dev-tools__gh';
  const R = ['-R', 'acme/widgets'];
  const merge = ['pr', 'merge', '12', ...R, '--match-head-commit', 'a'.repeat(40), '--squash'];

  it('a merge and a PR create are the github server’s tools by another name', () => {
    expect(githubMcpToolOf(GH, { args: merge })).toBe('mcp__github__merge_pull_request');
    expect(githubMcpToolOf(GH, { args: ['pr', 'create', ...R, '--head', 'x', '--title', 't', '--body', 'b'] })).toBe(
      'mcp__github__create_pull_request',
    );
  });

  it('nothing else is: another gh call, a call with an account, another tool, no input', () => {
    expect(githubMcpToolOf(GH, { args: ['pr', 'view', '12', ...R] })).toBeUndefined();
    expect(githubMcpToolOf(GH, { args: merge, account: 'acme-dev2' })).toBeUndefined();
    expect(githubMcpToolOf('mcp__dev-tools__gh2', { args: merge })).toBeUndefined();
    expect(githubMcpToolOf(GH, {})).toBeUndefined();
    expect(githubMcpToolOf(GH, undefined)).toBeUndefined();
  });
});
