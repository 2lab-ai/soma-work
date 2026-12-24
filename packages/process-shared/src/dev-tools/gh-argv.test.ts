import { describe, expect, it } from 'vitest';
import {
  classifyGhArgv,
  GH_ARGV_GH_VERSION,
  GH_COMMAND_TABLE,
  GH_GRAPHQL_MUTATIONS,
  GH_NEVER_FLAGS,
  GH_REST_WRITE_RULES,
  type GhArgvResult,
  ghPrCreateBody,
  ghPrMergeTarget,
} from './gh-argv.js';

// Table tests for the dev-tools `gh` argv allowlist (spec decision 5). The base corpus is the deleted
// devops-broker classifier's (gh-policy.test.ts); owner-scoped rows are rewritten for "no owner
// restriction, -R still required", and the broker's approval-card rows are gone with the card.

const R = ['-R', 'acme/widgets'];

type Expect = 'read' | 'write' | `deny:${string}`;

function outcome(result: GhArgvResult): Expect {
  return result.ok ? result.kind : `deny:${result.code}`;
}

function check(args: unknown, expected: Expect): GhArgvResult {
  const result = classifyGhArgv(args);
  const label = Array.isArray(args) ? args.join(' ').slice(0, 200) : String(args);
  expect(outcome(result), `${label} -> ${result.ok ? result.summary : result.reason}`).toBe(expected);
  if (result.ok) {
    expect(result.summary.length).toBeGreaterThan(0);
  } else {
    // One short sentence for the model: no line breaks, bounded, ends with a period.
    expect(result.reason).toMatch(/^[^\n\r\u2028\u2029]{1,300}$/);
    expect(result.reason.endsWith('.')).toBe(true);
  }
  return result;
}

function reasonOf(args: unknown): string {
  const result = classifyGhArgv(args);
  if (result.ok) throw new Error(`expected a refusal for ${JSON.stringify(args)}`);
  return result.reason;
}

// ── Spec trace scenarios ─────────────────────────────────

describe('gh-argv: spec trace scenarios', () => {
  it('S1: resolveReviewThread through gh api graphql is a write', () => {
    const result = check(
      [
        'api',
        'graphql',
        '-f',
        'query=mutation($id:ID!){resolveReviewThread(input:{threadId:$id}){thread{isResolved}}}',
        '-f',
        'id=PRRT_x',
      ],
      'write',
    );
    expect(result).toMatchObject({ ok: true, kind: 'write' });
    if (result.ok) expect(result.summary).toContain('resolveReviewThread');
  });

  it('S2: mergePullRequest through gh api graphql is refused and points at gh pr merge', () => {
    check(
      ['api', 'graphql', '-f', 'query=mutation{mergePullRequest(input:{pullRequestId:"x"}){clientMutationId}}'],
      'deny:graphql-mutation-not-allowlisted',
    );
    expect(
      reasonOf([
        'api',
        'graphql',
        '-f',
        'query=mutation{mergePullRequest(input:{pullRequestId:"x"}){clientMutationId}}',
      ]),
    ).toMatch(/mergePullRequest.*gh pr merge.*--match-head-commit/);
  });

  it('S3: --body-file is refused', () => {
    check(['issue', 'create', '-R', 'o/r', '--body-file', '/etc/passwd'], 'deny:flag-never-allowed');
    expect(reasonOf(['issue', 'create', '-R', 'o/r', '--body-file', '/etc/passwd'])).toMatch(/--body/);
  });
});

// ── Allowlist shape ──────────────────────────────────────

describe('gh-argv: the allowlist is exactly spec decision 5', () => {
  const READ = [
    'pr view',
    'pr list',
    'pr diff',
    'pr checks',
    'pr status',
    'issue view',
    'issue list',
    'issue status',
    'repo view',
    'repo list',
    'run view',
    'run list',
    'run watch',
    'workflow view',
    'workflow list',
    'release view',
    'release list',
    'label list',
    'search repos',
    'search issues',
    'search prs',
    'search code',
    'search commits',
    'cache list',
    'ruleset list',
    'ruleset view',
    'ruleset check',
    'variable list',
    'variable get',
  ];
  const WRITE = [
    'pr create',
    'pr merge',
    'pr comment',
    'pr review',
    'pr edit',
    'pr close',
    'pr reopen',
    'pr ready',
    'issue create',
    'issue comment',
    'issue edit',
    'issue close',
    'issue reopen',
    'label create',
    'label edit',
  ];

  function tableEntries(kind: 'read' | 'write'): string[] {
    const out: string[] = [];
    for (const [command, entry] of Object.entries(GH_COMMAND_TABLE)) {
      for (const [subcommand, spec] of Object.entries(entry)) {
        if (spec.kind === kind) out.push(`${command} ${subcommand}`);
      }
    }
    return out.sort();
  }

  it('read subcommands', () => {
    expect(tableEntries('read')).toEqual([...READ].sort());
  });

  it('write subcommands', () => {
    expect(tableEntries('write')).toEqual([...WRITE].sort());
  });

  it('top-level commands (plus api, which has its own rules)', () => {
    expect([...Object.keys(GH_COMMAND_TABLE), 'api'].sort()).toEqual(
      [
        'pr',
        'issue',
        'repo',
        'run',
        'workflow',
        'release',
        'label',
        'search',
        'cache',
        'ruleset',
        'variable',
        'api',
      ].sort(),
    );
  });

  it('the GraphQL mutation allowlist is the v1 list', () => {
    expect([...GH_GRAPHQL_MUTATIONS].sort()).toEqual(
      [
        'resolveReviewThread',
        'unresolveReviewThread',
        'addPullRequestReviewThreadReply',
        'addPullRequestReviewThread',
        'addPullRequestReview',
        'submitPullRequestReview',
        'addComment',
        'updateIssueComment',
        'updatePullRequestReviewComment',
        'minimizeComment',
        'unminimizeComment',
        'addReaction',
        'removeReaction',
        'addLabelsToLabelable',
        'removeLabelsFromLabelable',
        'markPullRequestReadyForReview',
        'convertPullRequestToDraft',
        'requestReviews',
      ].sort(),
    );
  });

  it('the REST write allowlist is the v1 rows', () => {
    expect(GH_REST_WRITE_RULES.map((rule) => `${rule.method} ${rule.path}`).sort()).toEqual(
      [
        'POST repos/{owner}/{repo}/pulls/{n}/comments/{id}/replies',
        'POST repos/{owner}/{repo}/pulls/{n}/comments',
        'POST repos/{owner}/{repo}/pulls/{n}/reviews',
        'POST repos/{owner}/{repo}/pulls/{n}/reviews/{id}/events',
        'POST repos/{owner}/{repo}/pulls/{n}/requested_reviewers',
        'POST repos/{owner}/{repo}/issues/{n}/comments',
        'PATCH repos/{owner}/{repo}/issues/comments/{id}',
        'PATCH repos/{owner}/{repo}/pulls/comments/{id}',
        'POST repos/{owner}/{repo}/issues/{n}/labels',
        'DELETE repos/{owner}/{repo}/issues/{n}/labels',
        'DELETE repos/{owner}/{repo}/issues/{n}/labels/{name}',
        'POST repos/{owner}/{repo}/issues/comments/{id}/reactions',
        'POST repos/{owner}/{repo}/pulls/comments/{id}/reactions',
        'POST repos/{owner}/{repo}/issues/{n}/reactions',
      ].sort(),
    );
  });

  it('pins the gh version the flag tables were read from', () => {
    expect(GH_ARGV_GH_VERSION).toBe('2.104.0');
  });

  it('has no wildcard command, subcommand or flag, and every subcommand carries a flag table', () => {
    for (const [command, entry] of Object.entries(GH_COMMAND_TABLE)) {
      expect(command).not.toMatch(/[*?]/);
      for (const [subcommand, spec] of Object.entries(entry)) {
        expect(subcommand).not.toMatch(/[*?]/);
        expect(Array.isArray(spec.flags), `${command} ${subcommand}`).toBe(true);
        for (const flag of spec.flags) {
          expect(flag.long).toMatch(/^[a-z][a-z-]*$/);
          if (flag.short !== undefined) expect(flag.short).toMatch(/^[A-Za-z]$/);
        }
        expect(spec.positionals.min).toBeLessThanOrEqual(spec.positionals.max);
      }
    }
    check(['pr', '*', ...R], 'deny:subcommand-not-allowed');
    check(['*', 'list'], 'deny:command-not-allowed');
  });

  it('no table flag uses a name that is refused everywhere', () => {
    const neverLong = new Set(GH_NEVER_FLAGS.map((flag) => flag.long));
    const neverShortEverywhere = new Set(
      GH_NEVER_FLAGS.filter((flag) => flag.short !== undefined && flag.scope === 'all').map((flag) => flag.short),
    );
    for (const [command, entry] of Object.entries(GH_COMMAND_TABLE)) {
      for (const [subcommand, spec] of Object.entries(entry)) {
        for (const flag of spec.flags) {
          expect(neverLong.has(flag.long), `${command} ${subcommand} --${flag.long}`).toBe(false);
          if (flag.short !== undefined) {
            expect(neverShortEverywhere.has(flag.short), `${command} ${subcommand} -${flag.short}`).toBe(false);
          }
        }
      }
    }
  });

  it('deep-freezes the tables', () => {
    expect(Object.isFrozen(GH_COMMAND_TABLE)).toBe(true);
    for (const entry of Object.values(GH_COMMAND_TABLE)) {
      expect(Object.isFrozen(entry)).toBe(true);
      for (const spec of Object.values(entry)) {
        expect(Object.isFrozen(spec)).toBe(true);
        expect(Object.isFrozen(spec.flags)).toBe(true);
        for (const flag of spec.flags) expect(Object.isFrozen(flag)).toBe(true);
      }
    }
    expect(Object.isFrozen(GH_REST_WRITE_RULES)).toBe(true);
    expect(Object.isFrozen(GH_GRAPHQL_MUTATIONS)).toBe(true);
    expect(Object.isFrozen(GH_NEVER_FLAGS)).toBe(true);
    const table = GH_COMMAND_TABLE as unknown as Record<string, Record<string, Record<string, unknown>>>;
    expect(() => {
      table.pr.list.kind = 'write';
    }).toThrow(TypeError);
    expect(() => {
      table.auth = {};
    }).toThrow(TypeError);
    expect(() => {
      (GH_GRAPHQL_MUTATIONS as unknown as string[]).push('mergePullRequest');
    }).toThrow(TypeError);
    check(['pr', 'list', ...R], 'read');
  });
});

// ── Allowed rows ─────────────────────────────────────────

describe('gh-argv: one allowed row per subcommand', () => {
  const rows: Array<[string[], 'read' | 'write']> = [
    [['pr', 'view', '12', ...R, '--json', 'title,body', '--jq', '.title'], 'read'],
    [['pr', 'view', '12', ...R, '--comments'], 'read'],
    [['pr', 'list', ...R, '--state', 'open', '--label', 'bug', '--limit', '200', '--json', 'number'], 'read'],
    [['pr', 'diff', '12', ...R, '--name-only'], 'read'],
    [['pr', 'checks', '12', ...R, '--required'], 'read'],
    [['pr', 'status', ...R], 'read'],
    [['issue', 'view', '3', ...R, '--comments'], 'read'],
    [['issue', 'list', ...R, '--author', 'alice', '--search', 'is:open label:bug'], 'read'],
    [['issue', 'status', ...R], 'read'],
    [['repo', 'view', 'acme/widgets', '--json', 'name'], 'read'],
    [['repo', 'list', 'acme', '--limit', '50'], 'read'],
    [['repo', 'list'], 'read'],
    [['run', 'view', '123456789', ...R, '--log-failed'], 'read'],
    [['run', 'view', ...R, '--job', '987654', '--log'], 'read'],
    [['run', 'list', ...R, '--workflow', 'ci.yml', '--status', 'failure', '--event', 'push'], 'read'],
    [['run', 'watch', '123456789', ...R, '--compact', '--interval', '10'], 'read'],
    [['workflow', 'view', 'ci.yml', ...R, '--yaml'], 'read'],
    [['workflow', 'list', ...R, '--all'], 'read'],
    [['release', 'view', 'v1.2.3', ...R], 'read'],
    [['release', 'view', ...R], 'read'],
    [['release', 'list', ...R, '--exclude-drafts', '--order', 'asc'], 'read'],
    [['label', 'list', ...R, '--search', 'bug'], 'read'],
    [['search', 'repos', 'topic:cli', '--owner', 'acme'], 'read'],
    [['search', 'repos', 'topic:cli'], 'read'],
    [['search', 'issues', 'flaky', 'test', ...R, '--state', 'open'], 'read'],
    [['search', 'issues', 'repo:octo-org/app', 'is:open'], 'read'],
    [['search', 'prs', '--owner', 'octo-org', '--author', 'alice', '--merged'], 'read'],
    [['search', 'code', 'TODO', ...R], 'read'],
    [['search', 'code', 'TODO'], 'read'],
    [['search', 'commits', 'fix', '--owner', 'acme', '--author', 'alice'], 'read'],
    [['cache', 'list', ...R, '--order', 'asc'], 'read'],
    [['ruleset', 'list', ...R], 'read'],
    [['ruleset', 'list', '--org', 'acme'], 'read'],
    [['ruleset', 'view', '42', ...R], 'read'],
    [['ruleset', 'check', 'main', ...R], 'read'],
    [['variable', 'list', ...R], 'read'],
    [['variable', 'list', ...R, '--env', 'production'], 'read'],
    [['variable', 'get', 'APP_MODE', '--org', 'acme'], 'read'],
    [['pr', 'create', ...R, '--head', 'feature/x', '--title', 'Add x', '--body', 'Closes #7'], 'write'],
    [['pr', 'merge', '12', ...R, '--match-head-commit', 'a'.repeat(40), '--squash'], 'write'],
    [['pr', 'comment', '12', ...R, '--body', '@alice please take a look\n- item'], 'write'],
    [['pr', 'review', '12', ...R, '--approve', '--body', 'LGTM'], 'write'],
    [['pr', 'review', '12', ...R, '--comment', '--body', 'see inline'], 'write'],
    [['pr', 'edit', '12', ...R, '--add-label', 'bug', '--add-reviewer', 'alice'], 'write'],
    [['pr', 'close', '12', ...R, '--comment', 'superseded'], 'write'],
    [['pr', 'reopen', '12', ...R], 'write'],
    [['pr', 'ready', '12', ...R, '--undo'], 'write'],
    [['issue', 'create', ...R, '--title', 'Bug', '--body', 'Steps', '--label', 'bug,triage'], 'write'],
    [['issue', 'comment', '3', ...R, '--body', 'thanks'], 'write'],
    [['issue', 'edit', '3', ...R, '--remove-label', 'triage'], 'write'],
    [['issue', 'close', '3', ...R, '--reason', 'not planned'], 'write'],
    [['issue', 'reopen', '3', ...R], 'write'],
    [['label', 'create', 'bug', ...R, '--color', 'd73a4a', '--description', 'Something is broken'], 'write'],
    [['label', 'edit', 'bug', ...R, '--name', 'defect'], 'write'],
  ];

  it.each(rows)('%j -> %s', (args, expected) => {
    check(args, expected);
  });

  it('owners are not restricted: any owner/name in -R is fine', () => {
    check(['pr', 'list', '-R', 'octo-org/app'], 'read');
    check(['issue', 'comment', '1', '-R', 'Some-Other/Repo.js', '--body', 'x'], 'write');
    check(['repo', 'view', 'octo-org/app'], 'read');
  });

  it('the summary names the command and target, never the body', () => {
    const result = check(['issue', 'comment', '3', ...R, '--body', 'SECRET-BODY-TEXT'], 'write');
    if (!result.ok) throw new Error('unreachable');
    expect(result.summary).toContain('issue comment');
    expect(result.summary).toContain('acme/widgets');
    expect(result.summary).not.toContain('SECRET-BODY-TEXT');
  });
});

// ── Refused commands and subcommands ─────────────────────

describe('gh-argv: commands that are never allowed', () => {
  const rows: Array<[string[], Expect]> = [
    [['auth', 'token'], 'deny:command-not-allowed'],
    [['auth', 'status'], 'deny:command-not-allowed'],
    [['extension', 'exec', 'x'], 'deny:command-not-allowed'],
    [['ext', 'list'], 'deny:command-not-allowed'],
    [['alias', 'set', 'x', 'y'], 'deny:command-not-allowed'],
    [['config', 'get', 'oauth_token'], 'deny:command-not-allowed'],
    [['codespace', 'ssh'], 'deny:command-not-allowed'],
    [['cs', 'ssh'], 'deny:command-not-allowed'],
    [['ssh-key', 'list'], 'deny:command-not-allowed'],
    [['gpg-key', 'list'], 'deny:command-not-allowed'],
    [['gist', 'view', '1'], 'deny:command-not-allowed'],
    [['browse', ...R], 'deny:command-not-allowed'],
    [['attestation', 'verify', 'x'], 'deny:command-not-allowed'],
    [['completion', '-s', 'bash'], 'deny:command-not-allowed'],
    [['secret', 'list', ...R], 'deny:command-not-allowed'],
    [['org', 'list'], 'deny:command-not-allowed'],
    [['project', 'list', '--owner', 'acme'], 'deny:command-not-allowed'],
    [['project', 'create', '--owner', 'acme', '--title', 'x'], 'deny:command-not-allowed'],
    [['project', 'item-add', '1', '--owner', 'acme'], 'deny:command-not-allowed'],
    [['repo', 'create', 'acme/new'], 'deny:subcommand-not-allowed'],
    [['repo', 'delete', 'acme/widgets', '--yes'], 'deny:subcommand-not-allowed'],
    [['repo', 'edit', 'acme/widgets', '--visibility', 'public'], 'deny:subcommand-not-allowed'],
    [['repo', 'rename', 'x', ...R], 'deny:subcommand-not-allowed'],
    [['repo', 'archive', 'acme/widgets'], 'deny:subcommand-not-allowed'],
    [['repo', 'unarchive', 'acme/widgets'], 'deny:subcommand-not-allowed'],
    [['repo', 'fork', 'acme/widgets'], 'deny:subcommand-not-allowed'],
    [['repo', 'clone', 'acme/widgets'], 'deny:subcommand-not-allowed'],
    [['repo', 'sync', ...R], 'deny:subcommand-not-allowed'],
    [['repo', 'set-default', 'acme/widgets'], 'deny:subcommand-not-allowed'],
    [['repo', 'deploy-key', 'list', ...R], 'deny:subcommand-not-allowed'],
    [['run', 'download', '1', ...R], 'deny:subcommand-not-allowed'],
    [['release', 'create', 'v1', './f', ...R], 'deny:subcommand-not-allowed'],
    [['release', 'create', 'v1', ...R], 'deny:subcommand-not-allowed'],
    [['release', 'upload', 'v1', 'f', ...R], 'deny:subcommand-not-allowed'],
    [['release', 'download', 'v1', ...R], 'deny:subcommand-not-allowed'],
    [['release', 'delete', 'v1', ...R], 'deny:subcommand-not-allowed'],
    [['release', 'delete-asset', 'v1', 'a.tgz', ...R], 'deny:subcommand-not-allowed'],
    [['release', 'edit', 'v1', ...R, '--notes', 'x'], 'deny:subcommand-not-allowed'],
    [['pr', 'checkout', '1', ...R], 'deny:subcommand-not-allowed'],
    // gh's alias of `pr create`: the table names each subcommand once.
    [['pr', 'new', ...R, '--title', 't', '--body', 'b', '--head', 'feature/x'], 'deny:subcommand-not-allowed'],
    [['pr', 'merge', '12', ...R, '--squash'], 'deny:flag-required'],
    [['workflow', 'run', 'ci.yml', ...R, '--ref', 'main'], 'deny:subcommand-not-allowed'],
    [['workflow', 'enable', 'ci.yml', ...R], 'deny:subcommand-not-allowed'],
    [['workflow', 'disable', 'ci.yml', ...R], 'deny:subcommand-not-allowed'],
    [['variable', 'set', 'APP_MODE', ...R, '--body', 'fast'], 'deny:subcommand-not-allowed'],
    [['variable', 'delete', 'APP_MODE', ...R], 'deny:subcommand-not-allowed'],
    [['cache', 'delete', '1234', ...R], 'deny:subcommand-not-allowed'],
    [['label', 'delete', 'bug', ...R], 'deny:subcommand-not-allowed'],
    [['issue', 'delete', '3', ...R], 'deny:subcommand-not-allowed'],
    [['issue', 'transfer', '3', 'acme/other', ...R], 'deny:subcommand-not-allowed'],
    [['issue', 'pin', '3', ...R], 'deny:subcommand-not-allowed'],
    [['issue', 'unpin', '3', ...R], 'deny:subcommand-not-allowed'],
    [['issue', 'lock', '3', ...R], 'deny:subcommand-not-allowed'],
    [['issue', 'unlock', '3', ...R], 'deny:subcommand-not-allowed'],
    [['issue', 'develop', '3', ...R], 'deny:subcommand-not-allowed'],
    [['run', 'rerun', '123456789', ...R], 'deny:subcommand-not-allowed'],
    [['run', 'cancel', '123456789', ...R], 'deny:subcommand-not-allowed'],
    [['run', 'rerun', '123456789', ...R, '--failed'], 'deny:subcommand-not-allowed'],
    [['run', 'rerun', ...R, '--job', '987654'], 'deny:subcommand-not-allowed'],
    // gh 2.104.0 top-level commands outside the allowlist
    [['agent-task', 'list'], 'deny:command-not-allowed'],
    [['co', '1'], 'deny:command-not-allowed'],
    [['copilot'], 'deny:command-not-allowed'],
    [['discussion', 'list', ...R], 'deny:command-not-allowed'],
    [['licenses'], 'deny:command-not-allowed'],
    [['preview', 'prompter'], 'deny:command-not-allowed'],
    [['skill', 'list'], 'deny:command-not-allowed'],
    [['status'], 'deny:command-not-allowed'],
    [['status', '--org', 'acme'], 'deny:command-not-allowed'],
    // shapes that are not a command
    [['gh', 'pr', 'list', ...R], 'deny:command-not-allowed'],
    [['--version'], 'deny:command-not-allowed'],
    [['pr'], 'deny:subcommand-not-allowed'],
    [['pr', 'ls', ...R], 'deny:subcommand-not-allowed'],
    [['pr', '-R', 'acme/widgets', 'list'], 'deny:subcommand-not-allowed'],
    [['__proto__', 'list'], 'deny:command-not-allowed'],
    [['toString'], 'deny:command-not-allowed'],
    [['pr', 'constructor', ...R], 'deny:subcommand-not-allowed'],
    [['issue', '__proto__', ...R], 'deny:subcommand-not-allowed'],
  ];

  it.each(rows)('%j -> %s', (args, expected) => {
    check(args, expected);
  });

  it('auth says the tool always runs as the bot', () => {
    expect(reasonOf(['auth', 'token'])).toMatch(/bot/);
  });
});

// ── pr create ────────────────────────────────────────────

describe('gh-argv: pr create', () => {
  const HEAD = ['--head', 'feature/x'];
  const TEXT = ['--title', 'Add x', '--body', 'Closes #7'];
  const FULL = ['pr', 'create', ...R, ...HEAD, ...TEXT];

  it('allows the forms that need no checkout, file, browser or prompt', () => {
    check(FULL, 'write');
    check([...FULL, '--base', 'main', '--draft'], 'write');
    check([...FULL, '--draft=false'], 'write');
    check([...FULL, '--label', 'bug,needs review', '--assignee', 'alice,@me', '--reviewer', 'bob,acme/core'], 'write');
    check(['pr', 'create', ...R, '-H', 'x', '-t', 'T', '-b', 'B', '-B', 'main', '-d', '-l', 'bug'], 'write');
    check(['pr', 'create', ...R, '-H', 'x', '-t', 'T', '-b', 'B', '-a', 'alice', '-r', 'bob'], 'write');
    check(['pr', 'create', '--repo=acme/widgets', '--head=x', '--title=T', '--body=line 1\nline 2'], 'write');
    // A fork's branch, as gh spells it.
    check(['pr', 'create', ...R, '--head', 'alice:feature/x', ...TEXT], 'write');
    // An empty body is a body: gh asks for nothing.
    check(['pr', 'create', ...R, ...HEAD, '--title', 'T', '--body', ''], 'write');
    const result = classifyGhArgv(FULL);
    expect(result.ok && result.summary).toBe('gh pr create acme/widgets');
  });

  it('needs -R, --head, --title and --body: without them gh reads the checkout or prompts', () => {
    check(['pr', 'create', ...HEAD, ...TEXT], 'deny:repo-required');
    check(['pr', 'create', ...R, ...TEXT], 'deny:flag-required');
    expect(reasonOf(['pr', 'create', ...R, ...TEXT])).toMatch(/--head.*pushed/);
    check(['pr', 'create', ...R, ...HEAD, '--body', 'b'], 'deny:flag-required');
    expect(reasonOf(['pr', 'create', ...R, ...HEAD, '--body', 'b'])).toMatch(/--title/);
    check(['pr', 'create', ...R, ...HEAD, '--title', 't'], 'deny:flag-required');
    expect(reasonOf(['pr', 'create', ...R, ...HEAD, '--title', 't'])).toMatch(/--body/);
  });

  const refused: Array<[string, string[], Expect]> = [
    ['--body-file', ['--body-file', 'body.md'], 'deny:flag-never-allowed'],
    ['--body-file=', ['--body-file=/etc/passwd'], 'deny:flag-never-allowed'],
    ['-F', ['-F', 'body.md'], 'deny:flag-never-allowed'],
    ['--template', ['--template', 'pull_request_template.md'], 'deny:flag-never-allowed'],
    ['-T', ['-T', 'pull_request_template.md'], 'deny:flag-not-allowed'],
    ['--attach', ['--attach', './login.png'], 'deny:flag-not-allowed'],
    ['--recover', ['--recover', 'state.json'], 'deny:flag-never-allowed'],
    ['--web', ['--web'], 'deny:flag-never-allowed'],
    ['-w', ['-w'], 'deny:flag-never-allowed'],
    ['--editor', ['--editor'], 'deny:flag-never-allowed'],
    ['-e', ['-e'], 'deny:flag-never-allowed'],
    ['--fill', ['--fill'], 'deny:flag-not-allowed'],
    ['-f', ['-f'], 'deny:flag-not-allowed'],
    ['--fill-first', ['--fill-first'], 'deny:flag-not-allowed'],
    ['--fill-verbose', ['--fill-verbose=true'], 'deny:flag-not-allowed'],
    ['--dry-run', ['--dry-run'], 'deny:flag-not-allowed'],
    ['--help', ['--help'], 'deny:flag-not-allowed'],
    ['a second --body', ['-b', 'Closes #7'], 'deny:flag-duplicate'],
    ['a positional', ['extra'], 'deny:positional-count'],
    ['--base that is not a branch', ['--base', '../main'], 'deny:flag-value-invalid'],
    ['--label over the cap', ['--label', Array.from({ length: 21 }, () => 'a').join(',')], 'deny:flag-value-invalid'],
    ['--assignee that is not a login', ['--assignee', 'a b'], 'deny:flag-value-invalid'],
    ['--reviewer that is not a login or team', ['--reviewer', 'a/b/c'], 'deny:flag-value-invalid'],
  ];
  it.each(refused)('refuses %s', (_label, extra, expected) => {
    check([...FULL, ...extra], expected);
  });

  it('refuses a body or title from stdin, and a head that is not a branch', () => {
    check(['pr', 'create', ...R, ...HEAD, '--title', 'T', '--body', '-'], 'deny:stdin-not-allowed');
    check(['pr', 'create', ...R, ...HEAD, '--title', '', '--body', 'b'], 'deny:flag-value-invalid');
    for (const head of ['', '-x', 'a..b', 'a b', 'x:', ':x', 'a/b:x', 'alice:a:b', 'alice:-x']) {
      check(['pr', 'create', ...R, `--head=${head}`, ...TEXT], 'deny:flag-value-invalid');
    }
  });

  describe('ghPrCreateBody: the body the call would send', () => {
    it('is the same for every spelling of --body', () => {
      for (const body of [['--body', 'Closes #7'], ['--body=Closes #7'], ['-b', 'Closes #7']]) {
        expect(ghPrCreateBody(['pr', 'create', ...R, ...HEAD, '--title', 'T', ...body])).toBe('Closes #7');
      }
    });

    it('is the --body value alone, not another argument that looks like one', () => {
      expect(ghPrCreateBody(['pr', 'create', ...R, ...HEAD, '--title', '--body=Closes #7', '--body', 'x'])).toBe('x');
      expect(ghPrCreateBody(['pr', 'create', ...R, ...HEAD, '--title', 'Closes #7', '--body', ''])).toBe('');
    });

    it('is empty when the check refuses the argv: a body it cannot vouch for counts as none', () => {
      expect(ghPrCreateBody(['pr', 'create', ...R, ...HEAD, '--title', 'T'])).toBe('');
      expect(ghPrCreateBody([...FULL, '--body-file', 'x'])).toBe('');
      expect(ghPrCreateBody([...FULL, '-b', 'Closes #8'])).toBe('');
      expect(ghPrCreateBody(['pr', 'create'])).toBe('');
    });

    it('is null for every other call', () => {
      for (const args of [
        ['pr', 'comment', '1', ...R, '--body', 'Closes #7'],
        ['issue', 'create', ...R, '--title', 't', '--body', 'b'],
        ['pr', 'view', '1', ...R],
        ['pr'],
        [],
        undefined,
        'pr create',
        { 0: 'pr', 1: 'create', length: 2 },
      ]) {
        expect(ghPrCreateBody(args), JSON.stringify(args)).toBeNull();
      }
    });
  });
});

// ── pr merge ─────────────────────────────────────────────

describe('gh-argv: pr merge', () => {
  const SHA = '0123456789abcdef0123456789abcdef01234567';
  const PIN = ['--match-head-commit', SHA];
  const FULL = ['pr', 'merge', '12', ...R, ...PIN, '--merge'];

  it('allows one PR, pinned to a full SHA, with one merge method', () => {
    for (const method of ['--merge', '--squash', '--rebase', '-m', '-s', '-r', '--squash=true']) {
      check(['pr', 'merge', '12', ...R, ...PIN, method], 'write');
    }
    check(['pr', 'merge', ...R, `--match-head-commit=${SHA}`, '--squash', '12'], 'write');
    check([...FULL, '--subject', 'Merge x (#12)', '--body', 'line 1\nline 2'], 'write');
    check([...FULL, '-t', 'Merge x', '-b', ''], 'write');
    const result = classifyGhArgv(FULL);
    expect(result.ok && result.summary).toBe('gh pr merge acme/widgets');
  });

  it('takes the PR as a URL only when it is in the -R repository: gh follows the URL and ignores -R', () => {
    const url = (value: string) => ['pr', 'merge', value, ...R, ...PIN, '--merge'];
    check(url('https://github.com/acme/widgets/pull/12'), 'write');
    check(url('https://github.com/Acme/Widgets/pull/12'), 'write');
    for (const other of [
      'https://github.com/acme/other/pull/12',
      'https://github.com/evil/widgets/pull/12',
      'https://github.com/acme/widgets/pull/12/files',
      'https://github.com/acme/widgets/pull/12?x=1',
      'https://github.com/acme/widgets/issues/12',
      'http://github.com/acme/widgets/pull/12',
      'https://ghe.example.test/acme/widgets/pull/12',
      'https://github.com/acme/widgets/pull/0',
      'feature/x',
      '#12',
      '0',
    ]) {
      check(url(other), 'deny:positional-invalid');
    }
    expect(reasonOf(url('https://github.com/acme/other/pull/12'))).toMatch(/-R/);
  });

  it('needs the PR, -R, the SHA and the method', () => {
    check(['pr', 'merge', ...R, ...PIN, '--merge'], 'deny:positional-count');
    check(['pr', 'merge', '12', '13', ...R, ...PIN, '--merge'], 'deny:positional-count');
    check(['pr', 'merge', '12', ...PIN, '--merge'], 'deny:repo-required');
    check(['pr', 'merge', '12', ...R, '--merge'], 'deny:flag-required');
    expect(reasonOf(['pr', 'merge', '12', ...R, '--merge'])).toMatch(/--match-head-commit.*checked/);
    check(['pr', 'merge', '12', ...R, ...PIN], 'deny:flag-required');
    expect(reasonOf(['pr', 'merge', '12', ...R, ...PIN])).toMatch(/exactly one of --merge, --squash, --rebase/);
  });

  it('takes the full lowercase SHA only: a short one is no pin', () => {
    for (const sha of [
      SHA.slice(0, 7),
      SHA.slice(0, 39),
      `${SHA}0`,
      SHA.toUpperCase(),
      'HEAD',
      'main',
      '',
      'g'.repeat(40),
    ]) {
      check(['pr', 'merge', '12', ...R, `--match-head-commit=${sha}`, '--merge'], 'deny:flag-value-invalid');
    }
    expect(reasonOf(['pr', 'merge', '12', ...R, '--match-head-commit', SHA.slice(0, 7), '--merge'])).toMatch(
      /full 40-character/,
    );
  });

  it('takes one method, on', () => {
    check(['pr', 'merge', '12', ...R, ...PIN, '--merge', '--squash'], 'deny:flag-required');
    check(['pr', 'merge', '12', ...R, ...PIN, '--merge', '--squash=false'], 'deny:flag-required');
    check(['pr', 'merge', '12', ...R, ...PIN, '--merge=false'], 'deny:flag-required');
    check(['pr', 'merge', '12', ...R, ...PIN, '--merge', '--merge'], 'deny:flag-duplicate');
  });

  const refused: Array<[string, string[], Expect]> = [
    ['--admin (bypasses branch protection)', ['--admin'], 'deny:flag-not-allowed'],
    ['--admin=false', ['--admin=false'], 'deny:flag-not-allowed'],
    ['--auto', ['--auto'], 'deny:flag-not-allowed'],
    ['--disable-auto', ['--disable-auto'], 'deny:flag-not-allowed'],
    ['--delete-branch', ['--delete-branch'], 'deny:flag-not-allowed'],
    ['-d', ['-d'], 'deny:flag-not-allowed'],
    ['--body-file', ['--body-file', 'body.md'], 'deny:flag-never-allowed'],
    ['-F', ['-F', 'body.md'], 'deny:flag-never-allowed'],
    ['--author-email', ['--author-email', 'x@example.com'], 'deny:flag-not-allowed'],
    ['-A', ['-A', 'x@example.com'], 'deny:flag-not-allowed'],
    ['--help', ['--help'], 'deny:flag-not-allowed'],
    ['a flag gh does not have today', ['--force'], 'deny:flag-not-allowed'],
    ['a body from stdin', ['--body', '-'], 'deny:stdin-not-allowed'],
    ['a second SHA', ['--match-head-commit', 'f'.repeat(40)], 'deny:flag-duplicate'],
    ['a two-line subject', ['--subject', 'a\nb'], 'deny:flag-value-invalid'],
    ['a second repository', ['--repo', 'acme/other'], 'deny:flag-duplicate'],
  ];
  it.each(refused)('refuses %s', (_label, extra, expected) => {
    check([...FULL, ...extra], expected);
  });

  describe('ghPrMergeTarget: the PR the call would merge', () => {
    const TARGET = { owner: 'acme', name: 'widgets', number: 12 };
    it('is the same for a number and a URL, wherever it stands', () => {
      expect(ghPrMergeTarget(FULL)).toEqual(TARGET);
      expect(ghPrMergeTarget(['pr', 'merge', ...R, ...PIN, '--merge', '--subject', '99', '12'])).toEqual(TARGET);
      expect(
        ghPrMergeTarget(['pr', 'merge', 'https://github.com/acme/widgets/pull/12', ...R, ...PIN, '--rebase']),
      ).toEqual(TARGET);
    });

    it('is null for a refused merge and for every other call', () => {
      for (const args of [
        ['pr', 'merge', '12', ...R, '--merge'],
        [...FULL, '--auto'],
        ['pr', 'view', '12', ...R],
        ['pr', 'comment', '12', ...R, '--body', 'gh pr merge 12'],
        [],
        undefined,
        'pr merge',
      ]) {
        expect(ghPrMergeTarget(args), JSON.stringify(args)).toBeNull();
      }
    });
  });
});

// ── Refused flags and values ─────────────────────────────

describe('gh-argv: flags and values that are never allowed', () => {
  const rows: Array<[string, string[], Expect]> = [
    ['--web', ['pr', 'list', ...R, '--web'], 'deny:flag-never-allowed'],
    ['--web=true', ['pr', 'view', '1', ...R, '--web=true'], 'deny:flag-never-allowed'],
    ['--web=false', ['pr', 'view', '1', ...R, '--web=false'], 'deny:flag-never-allowed'],
    ['-w', ['issue', 'view', '1', ...R, '-w'], 'deny:flag-never-allowed'],
    ['-w on run list (its --workflow)', ['run', 'list', ...R, '-w', 'ci.yml'], 'deny:flag-never-allowed'],
    ['-w=true', ['issue', 'view', '1', ...R, '-w=true'], 'deny:flag-form'],
    ['--body-file', ['pr', 'comment', '1', ...R, '--body-file', 'notes.md'], 'deny:flag-never-allowed'],
    ['--body-file=', ['pr', 'comment', '1', ...R, '--body-file=notes.md'], 'deny:flag-never-allowed'],
    ['-F (body-file)', ['issue', 'comment', '1', ...R, '-F', 'notes.md'], 'deny:flag-never-allowed'],
    ['pr review -F', ['pr', 'review', '1', ...R, '--approve', '-F', 'notes.md'], 'deny:flag-never-allowed'],
    ['api --input', ['api', 'repos/acme/widgets/issues', '--input', 'body.json'], 'deny:flag-never-allowed'],
    ['api --input -', ['api', 'repos/acme/widgets/issues', '--input', '-'], 'deny:flag-never-allowed'],
    ['--template', ['pr', 'list', ...R, '--template', '{{.}}'], 'deny:flag-never-allowed'],
    ['api -t', ['api', 'user', '-t', '{{.}}'], 'deny:flag-never-allowed'],
    ['--recover', ['issue', 'create', ...R, '--recover', 'state.json'], 'deny:flag-never-allowed'],
    ['-O', ['pr', 'view', '1', ...R, '-O', 'out.txt'], 'deny:flag-never-allowed'],
    ['-O on cache list (its --order)', ['cache', 'list', ...R, '-O', 'asc'], 'deny:flag-never-allowed'],
    ['-O on release list (its --order)', ['release', 'list', ...R, '-O', 'asc'], 'deny:flag-never-allowed'],
    ['--output', ['run', 'view', '1', ...R, '--output', 'out.txt'], 'deny:flag-never-allowed'],
    ['-D', ['run', 'view', '1', ...R, '-D', 'out'], 'deny:flag-never-allowed'],
    ['--dir', ['run', 'view', '1', ...R, '--dir', 'out'], 'deny:flag-never-allowed'],
    ['--hostname', ['api', 'repos/acme/widgets', '--hostname', 'example.test'], 'deny:flag-never-allowed'],
    ['--cache', ['api', 'repos/acme/widgets', '--cache', '1h'], 'deny:flag-never-allowed'],
    ['--editor', ['issue', 'create', ...R, '--editor'], 'deny:flag-never-allowed'],
    ['-e', ['pr', 'comment', '1', ...R, '-e'], 'deny:flag-never-allowed'],
    ['-e on run list (its --event)', ['run', 'list', ...R, '-e', 'push'], 'deny:flag-never-allowed'],
    ['-e on variable list (its --env)', ['variable', 'list', ...R, '-e', 'production'], 'deny:flag-never-allowed'],
    ['--env-file', ['variable', 'list', ...R, '--env-file', '.env'], 'deny:flag-never-allowed'],
    ['--notes-file', ['release', 'view', 'v1', ...R, '--notes-file', 'notes.md'], 'deny:flag-never-allowed'],
    ['--attach (file flag)', ['pr', 'comment', '1', ...R, '--attach', 'img.png'], 'deny:flag-not-allowed'],
    ['value - (body)', ['pr', 'comment', '1', ...R, '--body', '-'], 'deny:stdin-not-allowed'],
    ['value - (inline)', ['issue', 'comment', '1', ...R, '--body=-'], 'deny:stdin-not-allowed'],
    ['positional -', ['pr', 'view', '-', ...R], 'deny:stdin-not-allowed'],
    ['api -f -', ['api', 'repos/acme/widgets/issues/1/comments', '-f', '-'], 'deny:stdin-not-allowed'],
    [
      'api -F k=@x',
      ['api', '-X', 'GET', 'repos/acme/widgets/issues', '-F', 'k=@secret.txt'],
      'deny:field-file-not-allowed',
    ],
    ['api -F k=@-', ['api', 'repos/acme/widgets/issues', '-F', 'k=@-'], 'deny:field-file-not-allowed'],
    ['api --field k=@x', ['api', 'repos/acme/widgets/issues', '--field', 'k=@x'], 'deny:field-file-not-allowed'],
    ['api --field=k=@x', ['api', 'repos/acme/widgets/issues', '--field=k=@x'], 'deny:field-file-not-allowed'],
    ['api -F body=@x', ['api', 'repos/acme/widgets/issues/1/comments', '-F', 'body=@x'], 'deny:field-file-not-allowed'],
    // -f sends `@query.graphql` as the literal query text, which does not parse.
    ['graphql query=@file', ['api', 'graphql', '-f', 'query=@query.graphql'], 'deny:graphql-parse-error'],
    [
      'graphql variable @',
      ['api', 'graphql', '-f', 'query={viewer{login}}', '-F', 'x=@f'],
      'deny:field-file-not-allowed',
    ],
    ['-H Authorization', ['api', 'repos/acme/widgets', '-H', 'Authorization: token x'], 'deny:header-not-allowed'],
    [
      '-H authorization lowercase',
      ['api', 'repos/acme/widgets', '-H', 'authorization:bearer x'],
      'deny:header-not-allowed',
    ],
    [
      '--header AUTHORIZATION',
      ['api', 'repos/acme/widgets', '--header', 'AUTHORIZATION: x'],
      'deny:header-not-allowed',
    ],
    ['-H X-GitHub-*', ['api', 'repos/acme/widgets', '-H', 'X-GitHub-Request-Id: 1'], 'deny:header-not-allowed'],
    [
      '-H X-GitHub-Api-Version',
      ['api', 'repos/acme/widgets', '-H', 'X-GitHub-Api-Version: 2022-11-28'],
      'deny:header-not-allowed',
    ],
    ['-H other', ['api', 'repos/acme/widgets', '-H', 'Cookie: a=b'], 'deny:header-not-allowed'],
    ['-R with host', ['pr', 'list', '-R', 'github.com/acme/widgets'], 'deny:repo-host-not-allowed'],
    ['--repo= with host', ['pr', 'list', '--repo=ghe.example.test/acme/widgets'], 'deny:repo-host-not-allowed'],
    ['search -R with host', ['search', 'code', 'x', '-R', 'github.com/acme/widgets'], 'deny:repo-host-not-allowed'],
    ['repo view with host', ['repo', 'view', 'github.com/acme/widgets'], 'deny:repo-host-not-allowed'],
    ['-R URL', ['pr', 'list', '-R', 'https://github.com/acme/widgets'], 'deny:flag-value-invalid'],
    ['-R not owner/name', ['pr', 'list', '-R', 'acme'], 'deny:flag-value-invalid'],
    ['pr close --delete-branch', ['pr', 'close', '1', ...R, '--delete-branch'], 'deny:flag-not-allowed'],
    ['pr checks --watch', ['pr', 'checks', '1', ...R, '--watch'], 'deny:flag-not-allowed'],
    ['run watch --exit-status', ['run', 'watch', '1', ...R, '--exit-status'], 'deny:flag-not-allowed'],
    ['run cancel --force', ['run', 'cancel', '1', ...R, '--force'], 'deny:subcommand-not-allowed'],
    ['pr comment --edit-last', ['pr', 'comment', '1', ...R, '--edit-last', '--body', 'x'], 'deny:flag-not-allowed'],
    ['pr comment --delete-last', ['pr', 'comment', '1', ...R, '--delete-last'], 'deny:flag-not-allowed'],
    ['api --verbose', ['api', 'user', '--verbose'], 'deny:flag-not-allowed'],
    ['api --preview', ['api', 'repos/acme/widgets', '-p', 'corsair'], 'deny:flag-not-allowed'],
    ['--help', ['pr', 'list', ...R, '--help'], 'deny:flag-not-allowed'],
  ];

  it.each(rows)('%s', (_label, args, expected) => {
    check(args, expected);
  });

  it('refusals name the alternative when there is one', () => {
    expect(reasonOf(['pr', 'list', ...R, '--web'])).toMatch(/--json|view|list/);
    expect(reasonOf(['issue', 'comment', '1', ...R, '-F', 'notes.md'])).toMatch(/--body/);
    expect(reasonOf(['api', 'repos/acme/widgets/issues', '--input', 'b.json'])).toMatch(/-f key=value/);
    expect(reasonOf(['pr', 'list', ...R, '--template', '{{.}}'])).toMatch(/--jq/);
    expect(reasonOf(['run', 'list', ...R, '-w', 'ci.yml'])).toMatch(/long flag/);
    expect(reasonOf(['api', 'repos/acme/widgets/issues', '-F', 'k=@x'])).toMatch(/with -f/);
    expect(reasonOf(['pr', 'list', '-R', 'github.com/acme/widgets'])).toMatch(/owner\/name/);
  });
});

// ── Argument schema (ported) ─────────────────────────────

describe('gh-argv: argument schema', () => {
  const rows: Array<[string, string[], Expect]> = [
    ['duplicate -R', ['pr', 'list', ...R, '-R', 'acme/other'], 'deny:flag-duplicate'],
    ['duplicate -R / --repo', ['pr', 'list', ...R, '--repo', 'acme/widgets'], 'deny:flag-duplicate'],
    ['duplicate --label', ['pr', 'list', ...R, '--label', 'a', '--label', 'b'], 'deny:flag-duplicate'],
    ['duplicate --body', ['pr', 'comment', '1', ...R, '--body', 'a', '-b', 'b'], 'deny:flag-duplicate'],
    ['duplicate bool', ['pr', 'review', '1', ...R, '--approve', '--approve'], 'deny:flag-duplicate'],
    ['api -f same key twice', ['api', '-X', 'GET', 'search/issues', '-f', 'q=a', '-f', 'q=b'], 'deny:flag-duplicate'],
    ['api -f and -F same key', ['api', '-X', 'GET', 'search/issues', '-f', 'q=a', '-F', 'q=b'], 'deny:flag-duplicate'],
    ['-XGET (attached short value)', ['api', '-XGET', 'user'], 'deny:flag-form'],
    ['-X=GET', ['api', '-X=GET', 'user'], 'deny:flag-form'],
    ['combined short bools', ['pr', 'review', '1', ...R, '-ab'], 'deny:flag-form'],
    ['-- end of flags', ['pr', 'view', ...R, '--', '1'], 'deny:flag-form'],
    ['bool with bogus inline value', ['pr', 'review', '1', ...R, '--approve=yes'], 'deny:flag-value-invalid'],
    ['missing value at end', ['pr', 'list', ...R, '--label'], 'deny:flag-value-missing'],
    ['pr URL positional', ['pr', 'view', 'https://github.com/octo-org/app/pull/1', ...R], 'deny:positional-invalid'],
    ['pr branch positional', ['pr', 'view', 'feature/x', ...R], 'deny:positional-invalid'],
    ['issue zero', ['issue', 'view', '0', ...R], 'deny:positional-invalid'],
    ['tag with slash', ['release', 'view', 'a/b', ...R], 'deny:positional-invalid'],
    ['tag ..', ['release', 'view', 'v1..2', ...R], 'deny:positional-invalid'],
    ['workflow path', ['workflow', 'view', '.github/workflows/ci.yml', ...R], 'deny:positional-invalid'],
    ['repo view without repo', ['repo', 'view'], 'deny:positional-count'],
    ['repo view with -R', ['repo', 'view', 'acme/widgets', ...R], 'deny:flag-not-allowed'],
    ['variable name with path', ['variable', 'get', '../X', ...R], 'deny:positional-invalid'],
    ['pr comment two numbers', ['pr', 'comment', '1', '2', ...R, '--body', 'x'], 'deny:positional-count'],
    ['pr list with positional', ['pr', 'list', 'extra', ...R], 'deny:positional-count'],
    ['issue view no number', ['issue', 'view', ...R], 'deny:positional-count'],
    ['run watch no id', ['run', 'watch', ...R], 'deny:positional-count'],
    ['--limit 201', ['pr', 'list', ...R, '--limit', '201'], 'deny:flag-value-invalid'],
    ['--limit 0', ['pr', 'list', ...R, '-L', '0'], 'deny:flag-value-invalid'],
    ['--limit not a number', ['pr', 'list', ...R, '--limit', '10e1'], 'deny:flag-value-invalid'],
    ['--state outside enum', ['pr', 'list', ...R, '--state', 'draft'], 'deny:flag-value-invalid'],
    ['--json with jq-ish value', ['pr', 'list', ...R, '--json', 'title|@sh'], 'deny:flag-value-invalid'],
    [
      '--jq over the length cap',
      ['pr', 'list', ...R, '--json', 'title', '--jq', `.${'a'.repeat(2000)}`],
      'deny:flag-value-invalid',
    ],
    // go-gh pkg/jq compiles with WithEnvironLoader(os.Environ): $ENV / env would print the token.
    ['--jq $ENV', ['pr', 'list', ...R, '--json', 'title', '--jq', '$ENV.GITHUB_TOKEN'], 'deny:flag-value-invalid'],
    [
      '--jq env',
      ['pr', 'list', ...R, '--json', 'title', '-q', 'env | .GITHUB_TOKEN | @base64'],
      'deny:flag-value-invalid',
    ],
    [
      'api --jq env in interpolation',
      ['api', 'repos/acme/widgets', '--jq', '"\\(env.GITHUB_TOKEN)"'],
      'deny:flag-value-invalid',
    ],
    ['--title with newline', ['issue', 'create', ...R, '--title', 'a\nb'], 'deny:flag-value-invalid'],
    ['--title with U+2028', ['issue', 'create', ...R, '--title', 'a\u2028b'], 'deny:flag-value-invalid'],
    ['NUL in body', ['issue', 'comment', '1', ...R, '--body', 'a\u0000b'], 'deny:argv-invalid'],
    ['pr list without -R', ['pr', 'list'], 'deny:repo-required'],
    ['issue create without -R', ['issue', 'create', '--title', 't'], 'deny:repo-required'],
    ['run watch without -R', ['run', 'watch', '1'], 'deny:repo-required'],
    ['variable list without scope', ['variable', 'list'], 'deny:repo-required'],
    ['variable list with -R and --org', ['variable', 'list', ...R, '--org', 'acme'], 'deny:repo-required'],
    ['search positional -repo: (a flag to pflag)', ['search', 'issues', '-repo:acme/widgets'], 'deny:flag-form'],
    ['subcommand alias ls', ['issue', 'ls', ...R], 'deny:subcommand-not-allowed'],
    ['ruleset alias rs', ['rs', 'list', ...R], 'deny:command-not-allowed'],
    ['__proto__ flag', ['pr', 'list', ...R, '--__proto__', 'x'], 'deny:flag-not-allowed'],
  ];

  it.each(rows)('%s', (_label, args, expected) => {
    check(args, expected);
  });

  it('accepts bool flags as --flag, --flag=true and --flag=false only', () => {
    check(['pr', 'ready', '1', ...R, '--undo'], 'write');
    check(['pr', 'ready', '1', ...R, '--undo=true'], 'write');
    check(['pr', 'ready', '1', ...R, '--undo=false'], 'write');
    check(['pr', 'ready', '1', ...R, '--undo=0'], 'deny:flag-value-invalid');
  });

  it('accepts a body that starts with a dash or mentions someone, and any unicode in it', () => {
    check(['pr', 'comment', '1', ...R, '--body', '- [ ] item'], 'write');
    check(['pr', 'comment', '1', ...R, '-b', '@alice ping'], 'write');
    check(['pr', 'comment', '1', ...R, '--body', 'line 1\n\tline 2\r\n'], 'write');
    check(['pr', 'comment', '1', ...R, '--body', '확인 부탁 \u{1F680} \u{1F468}\u200D\u{1F469}'], 'write');
    check(['issue', 'create', ...R, '--title', '로그인 오류 \u{1F468}\u200D\u{1F469}'], 'write');
  });
  it('ruleset check needs exactly one of a branch or --default (without either gh runs git)', () => {
    check(['ruleset', 'check', 'main', ...R], 'read');
    check(['ruleset', 'check', ...R, '--default'], 'read');
    check(['ruleset', 'check', ...R, '--default=true'], 'read');
    check(['ruleset', 'check', 'main', ...R, '--default=false'], 'read');
    for (const args of [
      ['ruleset', 'check', ...R],
      ['ruleset', 'check', ...R, '--default=false'],
      ['ruleset', 'check', 'main', ...R, '--default'],
    ]) {
      check(args, 'deny:target-required');
      const reason = reasonOf(args);
      expect(reason).toMatch(/branch/);
      expect(reason).toMatch(/--default/);
    }
  });
});

// ── jq filters ───────────────────────────────────────────

describe('gh-argv: --jq may not read the environment, and only the builtins count', () => {
  // go-gh pkg/jq compiles every filter with gojq.WithEnvironLoader(os.Environ): the `env` builtin and
  // `$ENV` would print gh's environment, token included.
  const jq = (filter: string) => ['api', 'repos/acme/widgets', '--jq', filter];

  it.each([
    'env',
    'env.GITHUB_TOKEN',
    'env | .GITHUB_TOKEN',
    'env|.GITHUB_TOKEN|@base64',
    '$ENV',
    '$ENV.GITHUB_TOKEN',
    '$ ENV.GITHUB_TOKEN',
    '"\\(env)"',
    '"\\(env.GITHUB_TOKEN)"',
    '"a \\("b" + (env | tostring)) c"',
    '@sh "\\($ENV.GITHUB_TOKEN)"',
    '[env]',
    '{x: env}',
    '{$ENV}',
    '.a | env',
    '. env',
    '..env',
    'foo::env',
    'def f: env; f',
    '.x # env would be a comment',
    // A comment ends at the line break; a lexer that read its quote as a string would hide `env`.
    '.x # "\nenv # "',
    '"unterminated',
    '"\\(env',
  ])('refused: %s', (filter) => {
    check(jq(filter), 'deny:flag-value-invalid');
  });

  it.each([
    '.env',
    '.config.env',
    '.[0].env',
    '.["env"]',
    'test("env")',
    'select(.name == "env")',
    '.environment',
    '[.[] | .env]',
    '. as $env | $env',
    '"\\(.env) and \\(.name)"',
    '"a\\\\(env)"',
    '"say \\"env\\""',
    'map(select(.key | startswith("ENV")))',
    '{total: .total_count, n: (.workflow_runs|length)}',
    '.commit.message|split("\\n")[0]',
  ])('allowed: %s', (filter) => {
    check(jq(filter), 'read');
  });
});

// ── raw fields ───────────────────────────────────────────

describe('gh-argv: -f values are text, -F values may read a file', () => {
  // gh 2.104.0 pkg/cmd/api/fields.go: RawFields are parsed with isMagic=false, and only
  // magicFieldValue (typed -F fields) reads `@path` through ReadUserFile.
  it('a -f value may start with @, for REST and GraphQL', () => {
    check(['api', 'repos/acme/widgets/issues/1/comments', '-f', 'body=@alice thanks'], 'write');
    check(['api', 'repos/acme/widgets/issues/1/comments', '--raw-field', 'body=@x'], 'write');
    check(['api', 'repos/acme/widgets/issues/1/comments', '--raw-field=body=@-'], 'write');
    check(['api', '-X', 'GET', 'repos/acme/widgets/issues', '-f', 'creator=@me'], 'read');
    check(
      [
        'api',
        'graphql',
        '-f',
        'query=mutation($b:String!){addComment(input:{subjectId:"I",body:$b}){clientMutationId}}',
        '-f',
        'b=@alice',
      ],
      'write',
    );
  });

  it('a -F value starting with @ is still refused, and says -f is the way to send it as text', () => {
    for (const args of [
      ['api', 'repos/acme/widgets/issues/1/comments', '-F', 'body=@x'],
      ['api', 'repos/acme/widgets/issues/1/comments', '--field', 'body=@alice thanks'],
      ['api', 'graphql', '-f', 'query={viewer{login}}', '-F', 'b=@alice'],
    ]) {
      check(args, 'deny:field-file-not-allowed');
      expect(reasonOf(args)).toMatch(/-f/);
    }
  });
});

// ── gh api REST ──────────────────────────────────────────

describe('gh-argv: gh api REST', () => {
  it('GET is a read on any path; the method follows gh (explicit -X wins, else POST when a field is present)', () => {
    check(['api', 'repos/acme/widgets/pulls'], 'read');
    check(['api', '/repos/acme/widgets/pulls?state=all&per_page=100', '--paginate'], 'read');
    check(['api', '-X', 'GET', 'repos/acme/widgets/issues', '-f', 'state=all', '-F', 'per_page=50'], 'read');
    check(['api', '-X', 'GET', 'repos/acme/widgets/actions/runs', '-f', 'branch=deploy/dev'], 'read');
    check(['api', 'repos/acme/widgets', '--jq', '.full_name'], 'read');
    check(['api', 'rate_limit', '-i'], 'read');
    check(['api', 'repos/acme/widgets/issues', '-H', 'Accept: application/vnd.github.raw+json'], 'read');
    check(['api', 'repos/acme/widgets/pulls', '--paginate', '--slurp', '--silent'], 'read');
    check(['api', '-X', 'get', 'user'], 'deny:flag-value-invalid');
    check(['api', '-X', 'HEAD', 'repos/acme/widgets'], 'deny:flag-value-invalid');
    check(['api'], 'deny:positional-count');
    check(['api', 'repos/acme/widgets', 'extra'], 'deny:positional-count');
  });

  it('reads any owner and any path head outside the credential list', () => {
    for (const path of [
      'repos/octo-org/app/pulls/1/files',
      'orgs/octo-org',
      'orgs/octo-org/repos',
      'repositories/123',
      'organizations/456/repos',
      'users/alice/repos',
      'search/issues?q=is:open',
      'gists',
      'notifications',
      'meta',
      'teams/1/members',
      'apps/some-app',
    ]) {
      check(['api', path], 'read');
    }
  });

  it('the summary carries the method and path but not the query string or field values', () => {
    const result = check(['api', '-X', 'GET', 'search/issues?q=SECRETQ', '-f', 'x=SECRETF'], 'read');
    if (!result.ok) throw new Error('unreachable');
    expect(result.summary).toMatch(/GET \/search\/issues/);
    expect(result.summary).not.toMatch(/SECRET/);
  });

  it('denies credential paths for every method', () => {
    const rows = [
      'repos/acme/widgets/actions/secrets',
      'repos/acme/widgets/actions/secrets/public-key',
      'repos/acme/widgets/dependabot/secrets',
      'repos/acme/widgets/environments/prod/secrets',
      'orgs/acme/actions/secrets',
      'user/codespaces/secrets',
      'user',
      'user/emails',
      'user/repos',
      'user/keys',
      'user/gpg_keys',
      'user/ssh_signing_keys',
      'users/alice/keys',
      'users/alice/gpg_keys',
      'authorizations',
      'repos/acme/widgets/keys',
      'repos/acme/widgets/hooks',
      'orgs/acme/hooks',
      'orgs/acme/personal-access-tokens',
      'orgs/acme/personal-access-token-requests',
      'orgs/acme/credential-authorizations',
      'repos/acme/widgets/actions/runners/registration-token',
      'repos/acme/widgets/actions/runners/remove-token',
      'app',
      'app/installations',
      'app/installations/1/access_tokens',
      'installation/repositories',
      'repos/acme/widgets/installation',
      'orgs/acme/installation',
      'applications/1/token',
      'applications/1/tokens/abc',
      'repos/acme/widgets/codespaces',
      'orgs/acme/codespaces',
      'repos/acme/widgets/secret-scanning/alerts',
      'repos/acme/widgets/secret-scanning/alerts/1/locations',
      'orgs/acme/secret-scanning/alerts',
      'enterprises/acme-ent/secret-scanning/alerts',
      'orgs/acme/private-registries',
      'orgs/acme/private-registries/public-key',
      'repos/acme/widgets/actions/Secrets',
      'repos/acme/widgets/Secret-Scanning/alerts',
      'User/emails',
    ];
    for (const path of rows) {
      check(['api', path], 'deny:api-credential-path');
      check(['api', '-X', 'PUT', path, '-f', 'a=b'], 'deny:api-credential-path');
    }
  });

  it('owner, repo and user names in their own path positions are not credential segments', () => {
    check(['api', 'repos/acme/app/pulls'], 'read');
    check(['api', 'repos/hooks/keys/pulls'], 'read');
    check(['api', 'repos/tokens/installation/issues/1/comments', '-f', 'body=x'], 'write');
    check(['api', 'orgs/secrets'], 'read');
    check(['api', 'orgs/app/repos'], 'read');
    check(['api', 'users/app/repos'], 'read');
    check(['api', 'repos/acme/app/hooks'], 'deny:api-credential-path');
    check(['api', 'users/app/keys'], 'deny:api-credential-path');
  });

  it('file paths, refs and names under repos/{o}/{r}/ are user data, not credential segments', () => {
    const reads = [
      // everything after contents is a file path
      'repos/a/b/contents/src/app/main.ts',
      'repos/a/b/contents/hooks/x',
      'repos/a/b/contents/secrets/keys/tokens.md?ref=main',
      // the ref after branches, commits, compare, tags, git/ref(s), git/matching-refs, git/trees (may span segments)
      'repos/a/b/branches/keys',
      'repos/a/b/branches/release/app/protection',
      'repos/a/b/commits/app',
      'repos/a/b/commits/hooks/status',
      'repos/a/b/compare/keys',
      'repos/a/b/tags/app',
      'repos/a/b/releases/tags/app',
      'repos/a/b/git/ref/heads/app',
      'repos/a/b/git/refs/heads/feature/hooks',
      'repos/a/b/git/matching-refs/heads/secrets',
      'repos/a/b/git/trees/app?recursive=1',
      'repos/a/b/readme/app',
      // the one name after labels, environments, variables
      'repos/a/b/labels/app',
      'repos/a/b/issues/1/labels/keys',
      'repos/a/b/environments/app',
      'repos/a/b/environments/app/variables',
      'repos/a/b/actions/variables/APP',
      'repos/a/b/environments/prod/variables/tokens',
    ];
    for (const path of reads) {
      check(['api', path], 'read');
      check(['api', '-X', 'GET', path], 'read');
    }
    const refused = [
      'repos/a/b/hooks',
      'repos/a/b/hooks/1/deliveries',
      'repos/a/b/actions/secrets',
      'repos/a/b/environments/prod/secrets',
      'repos/a/b/environments/app/secrets/public-key',
      'repos/a/b/keys',
      'repos/a/b/installation',
      'repos/a/b/codespaces',
      'repos/a/b/secret-scanning/alerts',
      'repos/a/b/labels/app/hooks',
      'repos/a/b/git/blobs/hooks',
      'orgs/a/hooks',
      'orgs/a/actions/variables/app',
      'users/a/keys',
    ];
    for (const path of refused) check(['api', path], 'deny:api-credential-path');
  });
  it('the data-tail and name-skip areas count only as API areas, never in the owner or repository slot', () => {
    // `git/<area>/…` is a data tail only when `git` is the area right after repos/{o}/{r}/.
    check(['api', 'repos/o/git/refs/hooks'], 'deny:api-credential-path');
    check(['api', 'repos/o/git/trees/keys'], 'deny:api-credential-path');
    check(['api', 'repos/git/refs/hooks'], 'deny:api-credential-path');
    check(['api', 'repos/o/r/git/refs/heads/hooks'], 'read');
    check(['api', 'repos/o/git/git/refs/heads/hooks'], 'read');
    check(['api', 'repos/o/r/labels/git/refs/hooks'], 'deny:api-credential-path');
    // An owner or repository named like a data-tail or name-skip area is just a name.
    for (const path of [
      'repos/contents/r/hooks',
      'repos/o/contents/hooks',
      'repos/o/labels/hooks',
      'repos/o/environments/hooks',
      'repos/o/variables/keys',
      'repos/branches/commits/secrets',
      'repos/o/tags/actions/secrets',
      'repos/o/readme/installation',
    ]) {
      check(['api', path], 'deny:api-credential-path');
    }
  });

  it('organization secrets and the per-product secret stores are credential paths', () => {
    for (const path of [
      'repos/o/r/actions/organization-secrets',
      'repos/o/r/dependabot/organization-secrets',
      'repos/o/r/codespaces/organization-secrets',
      'repos/o/r/actions/Organization-Secrets',
      'repos/o/r/dependabot/secrets',
      'repos/o/r/dependabot/secrets/public-key',
      'repos/o/r/codespaces/secrets',
      'repos/o/r/codespaces/secrets/public-key',
    ]) {
      check(['api', path], 'deny:api-credential-path');
      check(['api', '-X', 'PUT', path, '-f', 'encrypted_value=x'], 'deny:api-credential-path');
    }
  });

  it('a label named like a credential area still matches the label write rows', () => {
    check(['api', '-X', 'DELETE', 'repos/acme/widgets/issues/3/labels/app'], 'write');
    check(['api', '-X', 'DELETE', 'repos/acme/widgets/issues/3/labels/hooks'], 'write');
    check(
      ['api', '-X', 'PUT', 'repos/acme/widgets/contents/app/x.ts', '-f', 'message=m'],
      'deny:api-rest-write-not-allowlisted',
    );
  });

  const C = 'repos/acme/widgets/compare';
  const A = '0123456789abcdef0123456789abcdef01234567';
  const B = 'fedcba9876543210fedcba9876543210fedcba98';
  const pathRows: Array<[string, string[], Expect]> = [
    ['compare full SHAs', ['api', `${C}/${A}...${B}`], 'read'],
    ['compare leading /', ['api', `/${C}/${A}...${B}`], 'read'],
    ['compare --jq', ['api', `${C}/${A}...${B}`, '--jq', '.status'], 'read'],
    ['compare paged', ['api', `${C}/${A}...${B}?per_page=100&page=2`], 'read'],
    ['compare short SHAs', ['api', `${C}/0123abc...fedc987`], 'read'],
    ['compare branch names', ['api', `${C}/main...dev`], 'deny:api-path-invalid'],
    ['compare two dots', ['api', `${C}/${A}..${B}`], 'deny:api-path-invalid'],
    ['compare four dots', ['api', `${C}/${A}....${B}`], 'deny:api-path-invalid'],
    ['compare uppercase hex', ['api', `${C}/${A.toUpperCase()}...${B}`], 'deny:api-path-invalid'],
    ['compare 6-hex', ['api', `${C}/012345...fedcba`], 'deny:api-path-invalid'],
    ['compare extra segment', ['api', `${C}/${A}...${B}/x`], 'deny:api-path-invalid'],
    ['compare ..', ['api', `${C}/..`], 'deny:api-path-invalid'],
    ['range outside compare', ['api', `repos/acme/widgets/commits/${A}...${B}`], 'deny:api-path-invalid'],
    ['compare 41-hex', ['api', `${C}/${A}f...${B}`], 'deny:api-path-invalid'],
    ['compare encoded query', ['api', `${C}/${A}...${B}?page=%32`], 'deny:api-path-invalid'],
    ['compare -X POST', ['api', '-X', 'POST', `${C}/${A}...${B}`], 'deny:api-rest-write-not-allowlisted'],
    ['full URL', ['api', 'https://api.github.com/repos/acme/widgets'], 'deny:api-path-invalid'],
    ['other scheme', ['api', 'http://example.test/x'], 'deny:api-path-invalid'],
    ['..', ['api', 'repos/acme/widgets/../../orgs/octo-org'], 'deny:api-path-invalid'],
    ['%2F', ['api', 'repos/acme/widgets%2F..%2Fother'], 'deny:api-path-invalid'],
    ['//', ['api', 'repos//acme/widgets'], 'deny:api-path-invalid'],
    ['leading //', ['api', '//repos/acme/widgets'], 'deny:api-path-invalid'],
    ['trailing /', ['api', 'repos/acme/widgets/'], 'deny:api-path-invalid'],
    ['bare /', ['api', '/'], 'deny:api-path-invalid'],
    ['dot segment', ['api', 'repos/acme/./widgets'], 'deny:api-path-invalid'],
    ['{owner}', ['api', 'repos/{owner}/{repo}/issues'], 'deny:api-path-invalid'],
    [':owner', ['api', 'repos/:owner/:repo/issues'], 'deny:api-path-invalid'],
    ['path in query', ['api', 'repos/acme/widgets?next=/orgs/octo-org'], 'deny:api-path-invalid'],
    ['placeholder in query', ['api', 'repos/acme/widgets/issues?creator=:owner'], 'deny:api-path-invalid'],
    ['empty query', ['api', 'repos/acme/widgets?'], 'deny:api-path-invalid'],
    ['second ?', ['api', 'repos/acme/widgets?a=b?c'], 'deny:api-path-invalid'],
    ['#', ['api', 'repos/acme/widgets#x'], 'deny:api-path-invalid'],
    ['backslash', ['api', 'repos\\acme\\widgets'], 'deny:api-path-invalid'],
    ['whitespace', ['api', 'repos/acme/widgets /x'], 'deny:api-path-invalid'],
  ];

  it.each(pathRows)('%s', (_label, args, expected) => {
    check(args, expected);
  });

  const WRITE_OK: Array<[string, string[]]> = [
    ['reply to a review comment', ['api', 'repos/acme/widgets/pulls/3/comments/77/replies', '-f', 'body=done']],
    [
      'new review comment',
      [
        'api',
        'repos/acme/widgets/pulls/3/comments',
        '-f',
        'body=nit',
        '-f',
        `commit_id=${'a'.repeat(40)}`,
        '-f',
        'path=src/a.ts',
        '-F',
        'line=12',
        '-f',
        'side=RIGHT',
        '-F',
        'start_line=10',
        '-f',
        'start_side=RIGHT',
        '-f',
        'subject_type=line',
      ],
    ],
    ['reply via in_reply_to', ['api', 'repos/acme/widgets/pulls/3/comments', '-f', 'body=ok', '-F', 'in_reply_to=77']],
    [
      'review with two inline comments',
      [
        'api',
        'repos/acme/widgets/pulls/3/reviews',
        '-f',
        'event=COMMENT',
        '-f',
        'body=see inline',
        '-f',
        'comments[][path]=src/a.ts',
        '-F',
        'comments[][line]=3',
        '-f',
        'comments[][body]=nit',
        '-f',
        'comments[][path]=src/b.ts',
        '-F',
        'comments[][line]=9',
        '-f',
        'comments[][body]=typo',
      ],
    ],
    [
      'submit a pending review',
      ['api', 'repos/acme/widgets/pulls/3/reviews/9/events', '-f', 'event=COMMENT', '-f', 'body=x'],
    ],
    [
      'request reviewers',
      [
        'api',
        'repos/acme/widgets/pulls/3/requested_reviewers',
        '-f',
        'reviewers[]=alice',
        '-f',
        'reviewers[]=bob',
        '-f',
        'team_reviewers[]=core',
      ],
    ],
    ['issue comment', ['api', 'repos/acme/widgets/issues/3/comments', '-f', 'body=thanks']],
    ['edit an issue comment', ['api', '-X', 'PATCH', 'repos/acme/widgets/issues/comments/5', '-f', 'body=edited']],
    ['edit a review comment', ['api', '-X', 'PATCH', 'repos/acme/widgets/pulls/comments/5', '-f', 'body=edited']],
    ['add labels', ['api', 'repos/acme/widgets/issues/3/labels', '-f', 'labels[]=bug', '-f', 'labels[]=triage']],
    ['remove one label', ['api', '-X', 'DELETE', 'repos/acme/widgets/issues/3/labels/bug']],
    ['remove all labels', ['api', '-X', 'DELETE', 'repos/acme/widgets/issues/3/labels']],
    ['react to an issue comment', ['api', 'repos/acme/widgets/issues/comments/5/reactions', '-f', 'content=+1']],
    ['react to a review comment', ['api', 'repos/acme/widgets/pulls/comments/5/reactions', '-f', 'content=heart']],
    ['react to an issue', ['api', 'repos/acme/widgets/issues/3/reactions', '-f', 'content=rocket']],
    ['explicit -X POST', ['api', '-X', 'POST', '/repos/acme/widgets/issues/3/comments', '-f', 'body=x']],
  ];

  it.each(WRITE_OK)('REST write allowed: %s', (_label, args) => {
    check(args, 'write');
  });

  const WRITE_DENIED: Array<[string, string[], Expect]> = [
    [
      'PUT merge',
      ['api', '-X', 'PUT', 'repos/acme/widgets/pulls/1/merge', '-f', 'merge_method=squash'],
      'deny:api-rest-write-not-allowlisted',
    ],
    [
      'POST pulls (create)',
      ['api', 'repos/acme/widgets/pulls', '-f', 'title=x', '-f', 'head=a', '-f', 'base=main'],
      'deny:api-rest-write-not-allowlisted',
    ],
    [
      'POST git/refs',
      ['api', 'repos/acme/widgets/git/refs', '-f', 'ref=refs/heads/x', '-f', `sha=${'a'.repeat(40)}`],
      'deny:api-rest-write-not-allowlisted',
    ],
    [
      'PATCH git/refs',
      ['api', '-X', 'PATCH', 'repos/acme/widgets/git/refs/heads/main', '-F', 'force=true'],
      'deny:api-rest-write-not-allowlisted',
    ],
    [
      'DELETE git/refs',
      ['api', '-X', 'DELETE', 'repos/acme/widgets/git/refs/heads/x'],
      'deny:api-rest-write-not-allowlisted',
    ],
    [
      'PUT contents',
      ['api', '-X', 'PUT', 'repos/acme/widgets/contents/README.md', '-f', 'message=x', '-f', 'content=eA=='],
      'deny:api-rest-write-not-allowlisted',
    ],
    [
      'POST dispatches',
      ['api', 'repos/acme/widgets/dispatches', '-f', 'event_type=x'],
      'deny:api-rest-write-not-allowlisted',
    ],
    [
      'workflow dispatch',
      ['api', 'repos/acme/widgets/actions/workflows/ci.yml/dispatches', '-f', 'ref=main'],
      'deny:api-rest-write-not-allowlisted',
    ],
    ['POST rulesets', ['api', 'repos/acme/widgets/rulesets', '-f', 'name=x'], 'deny:api-rest-write-not-allowlisted'],
    [
      'branch protection',
      ['api', '-X', 'PUT', 'repos/acme/widgets/branches/main/protection', '-F', 'enforce_admins=true'],
      'deny:api-rest-write-not-allowlisted',
    ],
    [
      'DELETE branch protection',
      ['api', '-X', 'DELETE', 'repos/acme/widgets/branches/main/protection'],
      'deny:api-rest-write-not-allowlisted',
    ],
    [
      'collaborators',
      ['api', '-X', 'PUT', 'repos/acme/widgets/collaborators/alice', '-f', 'permission=push'],
      'deny:api-rest-write-not-allowlisted',
    ],
    [
      'org membership',
      ['api', '-X', 'PUT', 'orgs/acme/memberships/alice', '-f', 'role=member'],
      'deny:api-rest-write-not-allowlisted',
    ],
    [
      'repo PATCH',
      ['api', '-X', 'PATCH', 'repos/acme/widgets', '-f', 'private=false'],
      'deny:api-rest-write-not-allowlisted',
    ],
    ['repo DELETE', ['api', '-X', 'DELETE', 'repos/acme/widgets'], 'deny:api-rest-write-not-allowlisted'],
    [
      'repo transfer',
      ['api', '-X', 'POST', 'repos/acme/widgets/transfer', '-f', 'new_owner=alice'],
      'deny:api-rest-write-not-allowlisted',
    ],
    [
      'issue PATCH (close via REST)',
      ['api', '-X', 'PATCH', 'repos/acme/widgets/issues/3', '-f', 'state=closed'],
      'deny:api-rest-write-not-allowlisted',
    ],
    [
      'replace labels',
      ['api', '-X', 'PUT', 'repos/acme/widgets/issues/3/labels', '-f', 'labels[]=bug'],
      'deny:api-rest-write-not-allowlisted',
    ],
    [
      'DELETE a comment',
      ['api', '-X', 'DELETE', 'repos/acme/widgets/issues/comments/5'],
      'deny:api-rest-write-not-allowlisted',
    ],
    [
      'edit comment without -X (POST)',
      ['api', 'repos/acme/widgets/issues/comments/5', '-f', 'body=x'],
      'deny:api-rest-write-not-allowlisted',
    ],
    [
      'non-numeric comment id',
      ['api', 'repos/acme/widgets/issues/comments/abc/reactions', '-f', 'content=+1'],
      'deny:api-rest-write-not-allowlisted',
    ],
    [
      'non-numeric issue number',
      ['api', 'repos/acme/widgets/issues/x/comments', '-f', 'body=x'],
      'deny:api-rest-write-not-allowlisted',
    ],
    [
      'comments/{id} is not issues/{n}',
      ['api', 'repos/acme/widgets/issues/comments/comments', '-f', 'body=x'],
      'deny:api-rest-write-not-allowlisted',
    ],
    [
      'row with an extra segment',
      ['api', 'repos/acme/widgets/issues/3/labels/bug/x', '-f', 'labels[]=bug'],
      'deny:api-rest-write-not-allowlisted',
    ],
    ['user starred', ['api', '-X', 'PUT', 'user/starred/acme/widgets'], 'deny:api-credential-path'],
    ['DELETE gist', ['api', '-X', 'DELETE', 'gists/abc123'], 'deny:api-rest-write-not-allowlisted'],
    [
      'field outside the row',
      ['api', 'repos/acme/widgets/issues/3/comments', '-f', 'body=x', '-f', 'title=y'],
      'deny:api-field-not-allowlisted',
    ],
    [
      'field outside the row (array)',
      ['api', 'repos/acme/widgets/issues/3/labels', '-f', 'assignees[]=alice'],
      'deny:api-field-not-allowlisted',
    ],
    [
      'DELETE label with a field',
      ['api', '-X', 'DELETE', 'repos/acme/widgets/issues/3/labels/bug', '-f', 'x=y'],
      'deny:api-field-not-allowlisted',
    ],
    [
      'scalar field twice',
      ['api', 'repos/acme/widgets/issues/3/comments', '-f', 'body=x', '-f', 'body=y'],
      'deny:flag-duplicate',
    ],
    [
      'typed placeholder value',
      ['api', 'repos/acme/widgets/issues/3/comments', '-F', 'body={owner}'],
      'deny:flag-value-invalid',
    ],
    ['field without =', ['api', 'repos/acme/widgets/issues/3/labels', '-f', 'labels[]'], 'deny:flag-value-invalid'],
  ];

  it.each(WRITE_DENIED)('REST write refused: %s', (_label, args, expected) => {
    check(args, expected);
  });

  it('a read written with fields but without -X GET is a POST, and the refusal says how to read', () => {
    check(['api', 'repos/acme/widgets/issues', '-f', 'state=all'], 'deny:api-rest-write-not-allowlisted');
    expect(reasonOf(['api', 'repos/acme/widgets/issues', '-f', 'state=all'])).toMatch(/-X GET/);
    expect(reasonOf(['api', '-X', 'POST', 'repos/acme/widgets/issues', '-f', 'state=all'])).not.toMatch(/-X GET/);
  });
});

// ── Refusals with one place to go ────────────────────────

describe('gh-argv: a refusal with one place to go names it, on every surface', () => {
  const DISPATCH =
    "a workflow dispatch can't be undone, so run it where the permission prompt asks first (a Bash gh in an admin session)";
  const RELEASE =
    "a release change can't be undone, so run it where the permission prompt asks first (a Bash gh in an admin session)";
  const MERGE =
    'merge with gh pr merge (the PR number, -R, --match-head-commit <full SHA> and one of --merge, --squash, --rebase)';
  const CREATE_PR = 'open the PR with gh pr create (-R, --head, --title and --body)';
  const RERUN = 'can redeploy, so run it where the permission prompt asks first (a Bash gh in an admin session)';
  const CANCEL =
    'can leave a deploy half done, so run it where the permission prompt asks first (a Bash gh in an admin session)';
  const ALL = [DISPATCH, RELEASE, MERGE, CREATE_PR, RERUN, CANCEL];
  const mutation = (field: string) => [
    'api',
    'graphql',
    '-f',
    `query=mutation{${field}(input:{pullRequestId:"x"}){clientMutationId}}`,
  ];

  /** The reason holds `alternative` and none of the other alternatives. */
  function expectOnly(args: string[], alternative: string): string {
    const reason = reasonOf(args);
    expect(reason, JSON.stringify(args)).toContain(alternative);
    for (const other of ALL.filter((candidate) => candidate !== alternative)) {
      expect(reason, JSON.stringify(args)).not.toContain(other);
    }
    return reason;
  }

  it('the gh commands read exactly as specified', () => {
    expect(reasonOf(['workflow', 'run', 'ci.yml', ...R, '--ref', 'main'])).toBe(
      `gh workflow run is not available here: ${DISPATCH}.`,
    );
    for (const sub of ['create', 'upload', 'edit', 'delete', 'delete-asset']) {
      expect(reasonOf(['release', sub, 'v1', ...R])).toBe(`gh release ${sub} is not available here: ${RELEASE}.`);
    }
    expect(reasonOf(['release', 'download', 'v1', ...R])).toBe(
      'gh release download is not available here: it writes files; read release details with gh release view.',
    );
  });

  it('workflow dispatch: the command and its REST equivalents', () => {
    expectOnly(['workflow', 'run', 'ci.yml', ...R], DISPATCH);
    expectOnly(['api', 'repos/acme/widgets/actions/workflows/ci.yml/dispatches', '-f', 'ref=main'], DISPATCH);
    expectOnly(
      ['api', '-X', 'POST', 'repos/acme/widgets/actions/workflows/1234/dispatches', '-f', 'ref=main'],
      DISPATCH,
    );
    expectOnly(['api', 'repos/acme/widgets/dispatches', '-f', 'event_type=deploy'], DISPATCH);
  });

  it('releases: the commands and their REST equivalents', () => {
    for (const sub of ['create', 'upload', 'edit', 'delete', 'delete-asset'])
      expectOnly(['release', sub, 'v1', ...R], RELEASE);
    expectOnly(['api', 'repos/acme/widgets/releases', '-f', 'tag_name=v1'], RELEASE);
    expectOnly(['api', '-X', 'PATCH', 'repos/acme/widgets/releases/1', '-F', 'draft=false'], RELEASE);
    expectOnly(['api', '-X', 'DELETE', 'repos/acme/widgets/releases/1'], RELEASE);
    expectOnly(['api', '-X', 'DELETE', 'repos/acme/widgets/releases/assets/2'], RELEASE);
  });

  it('merges: REST and GraphQL point at the command', () => {
    expectOnly(['api', '-X', 'PUT', 'repos/acme/widgets/pulls/1/merge', '-f', 'merge_method=squash'], MERGE);
    expectOnly(['api', 'repos/acme/widgets/merges', '-f', 'base=main', '-f', 'head=feature'], MERGE);
    for (const field of ['mergePullRequest', 'enablePullRequestAutoMerge', 'mergeBranch', 'enqueuePullRequest']) {
      expectOnly(mutation(field), MERGE);
    }
    expectOnly(['api', 'graphql', '-f', 'query=mutation{ok: mergePullRequest(input:{}){clientMutationId}}'], MERGE);
  });

  it('PR creation: REST and GraphQL point at the command', () => {
    expectOnly(
      ['api', '-X', 'POST', 'repos/acme/widgets/pulls', '-f', 'title=x', '-f', 'head=a', '-f', 'base=main'],
      CREATE_PR,
    );
    expectOnly(mutation('createPullRequest'), CREATE_PR);
  });

  it('an implied POST also says how to read, and an explicit one does not', () => {
    expect(expectOnly(['api', 'repos/acme/widgets/pulls', '-f', 'state=open'], CREATE_PR)).toMatch(/add -X GET/);
    expect(expectOnly(['api', 'repos/acme/widgets/releases', '-f', 'per_page=100'], RELEASE)).toMatch(/add -X GET/);
    expect(reasonOf(['api', '-X', 'POST', 'repos/acme/widgets/pulls', '-f', 'title=x'])).not.toMatch(/-X GET/);
  });

  it('re-running a run: the command, REST and GraphQL', () => {
    const exact = `gh run rerun is not available here: re-running a run ${RERUN}.`;
    expect(reasonOf(['run', 'rerun', '123456789', ...R])).toBe(exact);
    expect(reasonOf(['run', 'rerun', '123456789', ...R, '--failed'])).toBe(exact);
    expect(reasonOf(['run', 'rerun', ...R, '--job', '987654', '--debug'])).toBe(exact);
    expectOnly(['run', 'rerun', '123456789', ...R], RERUN);
    for (const path of [
      'repos/acme/widgets/actions/runs/123456789/rerun',
      'repos/acme/widgets/actions/runs/123456789/rerun-failed-jobs',
      'repos/acme/widgets/actions/jobs/987654/rerun',
      'repos/acme/widgets/check-suites/55/rerequest',
      'repos/acme/widgets/check-runs/66/rerequest',
    ]) {
      check(['api', '-X', 'POST', path], 'deny:api-rest-write-not-allowlisted');
      expect(reasonOf(['api', '-X', 'POST', path])).toMatch(/re-running a run can redeploy/);
      expectOnly(['api', '-X', 'POST', path], RERUN);
      expectOnly(['api', path, '-F', 'enable_debug_logging=true'], RERUN);
    }
    expectOnly(
      [
        'api',
        'graphql',
        '-f',
        'query=mutation{rerequestCheckSuite(input:{repositoryId:"R",checkSuiteId:"S"}){clientMutationId}}',
      ],
      RERUN,
    );
    check(['run', 'view', '123456789', ...R], 'read');
  });

  it('cancelling a run: the command and REST', () => {
    const exact = `gh run cancel is not available here: cancelling a run ${CANCEL}.`;
    expect(reasonOf(['run', 'cancel', '123456789', ...R])).toBe(exact);
    expect(reasonOf(['run', 'cancel', '123456789', ...R, '--force'])).toBe(exact);
    expectOnly(['run', 'cancel', '123456789', ...R], CANCEL);
    for (const path of [
      'repos/acme/widgets/actions/runs/123456789/cancel',
      'repos/acme/widgets/actions/runs/123456789/force-cancel',
    ]) {
      check(['api', '-X', 'POST', path], 'deny:api-rest-write-not-allowlisted');
      expect(reasonOf(['api', '-X', 'POST', path])).toMatch(/cancelling a run can leave a deploy half done/);
      expectOnly(['api', '-X', 'POST', path], CANCEL);
    }
    check(['run', 'view', '123456789', ...R], 'read');
    check(['run', 'watch', '123456789', ...R], 'read');
    check(['api', 'repos/acme/widgets/actions/runs/123456789'], 'read');
  });

  it('refusals without one place to go name none of these', () => {
    for (const args of [
      ['workflow', 'enable', 'ci.yml', ...R],
      ['label', 'delete', 'bug', ...R],
      ['api', '-X', 'DELETE', 'repos/acme/widgets/git/refs/heads/x'],
      ['api', '-X', 'PATCH', 'repos/acme/widgets/pulls/1', '-f', 'state=closed'],
      ['api', 'repos/acme/widgets/pulls/1/merge/x', '-f', 'a=b'],
      mutation('deleteIssue'),
      mutation('disablePullRequestAutoMerge'),
    ]) {
      const reason = reasonOf(args);
      for (const alternative of ALL) expect(reason, JSON.stringify(args)).not.toContain(alternative);
    }
  });
});

// ── gh api graphql ───────────────────────────────────────

describe('gh-argv: gh api graphql', () => {
  const gql = (query: string, ...rest: string[]) => ['api', 'graphql', '-f', `query=${query}`, ...rest];

  it('query and operationName are plain fields: a bracketed second query never rides along', () => {
    const smuggled = 'mutation{deleteRef(input:{refId:"x"}){clientMutationId}}';
    const rows: string[][] = [
      ['api', 'graphql', '-f', 'query=query{viewer{login}}', '-f', `query[]=${smuggled}`],
      ['api', 'graphql', '-f', 'query=query{viewer{login}}', '-F', `query[]=${smuggled}`],
      ['api', 'graphql', '-f', 'query=query{viewer{login}}', '-f', `query[x]=${smuggled}`],
      ['api', 'graphql', '-f', `query[]=${smuggled}`],
      ['api', 'graphql', '-f', 'query[]=query{viewer{login}}'],
      ['api', 'graphql', '-f', 'query=query A{viewer{login}}', '-f', 'operationName[]=A'],
      ['api', 'graphql', '-f', 'query=query A{viewer{login}}', '-f', 'operationName[x]=A'],
      ['api', 'graphql', '-f', 'query=query A{viewer{login}}', '-F', 'operationName[]=A'],
    ];
    for (const args of rows) {
      check(args, 'deny:graphql-request-invalid');
      expect(reasonOf(args)).toMatch(/query and operationName/);
    }
    // Repeating the plain names is still a duplicate.
    check(
      ['api', 'graphql', '-f', 'query=query A{a}', '-f', 'operationName=A', '-F', 'operationName=A'],
      'deny:flag-duplicate',
    );
    // Other names are GraphQL variables (gh nests them under "variables"), including look-alikes.
    check(gql('query($variables:String){viewer{login}}', '-f', 'variables=x'), 'read');
    check(gql('{viewer{login}}', '-f', 'queryText=x', '-f', 'Query=y', '-f', 'operationNames[]=z'), 'read');
    check(gql('query A{viewer{login}}', '-f', 'operationName=A'), 'read');
  });

  it('a query-only document is a read', () => {
    check(gql('{viewer{login}}'), 'read');
    check(
      gql(
        'query($o:String!,$r:String!){repository(owner:$o,name:$r){pullRequest(number:1){id}}}',
        '-f',
        'o=acme',
        '-f',
        'r=widgets',
      ),
      'read',
    );
    check(gql('query Q { a } fragment F on X { b } query P { ...F }'), 'read');
    check(
      gql(
        'query($endCursor:String){viewer{repositories(first:100,after:$endCursor){pageInfo{hasNextPage endCursor}}}}',
        '--paginate',
        '--slurp',
      ),
      'read',
    );
    check(gql('{viewer{login}}', '--jq', '.data.viewer.login'), 'read');
  });

  it('every allowlisted mutation is a write', () => {
    for (const name of GH_GRAPHQL_MUTATIONS) {
      check(gql(`mutation{${name}(input:{}){clientMutationId}}`), 'write');
    }
  });

  it('takes the query from --raw-field and --raw-field=, and variables from -F', () => {
    check(
      [
        'api',
        'graphql',
        '--raw-field',
        'query=mutation($id:ID!){resolveReviewThread(input:{threadId:$id}){thread{id}}}',
        '-F',
        'id=PRRT_x',
      ],
      'write',
    );
    check(['api', 'graphql', '--raw-field=query={viewer{login}}'], 'read');
    check(['api', '-X', 'POST', 'graphql', '-f', 'query={viewer{login}}'], 'read');
    check(gql('query Q{viewer{login}}', '-f', 'operationName=Q'), 'read');
  });

  it('several allowed mutations and queries in one document are one write', () => {
    const result = check(
      gql(
        'mutation A{resolveReviewThread(input:{}){clientMutationId} x: addComment(input:{}){clientMutationId}} query B{viewer{login}}',
        '-f',
        'operationName=A',
      ),
      'write',
    );
    if (result.ok) expect(result.summary).toMatch(/resolveReviewThread.*addComment/);
  });

  const rows: Array<[string, string[], Expect]> = [
    [
      'mergePullRequest',
      gql('mutation{mergePullRequest(input:{pullRequestId:"x"}){clientMutationId}}'),
      'deny:graphql-mutation-not-allowlisted',
    ],
    [
      'alias to mergePullRequest',
      gql('mutation{a: mergePullRequest(input:{pullRequestId:"x"}){clientMutationId}}'),
      'deny:graphql-mutation-not-allowlisted',
    ],
    [
      'allowed alias name over a refused field',
      gql('mutation{resolveReviewThread: mergePullRequest(input:{}){clientMutationId}}'),
      'deny:graphql-mutation-not-allowlisted',
    ],
    [
      'allowed then refused',
      gql('mutation{addComment(input:{}){clientMutationId} deleteRepository: deleteIssue(input:{}){clientMutationId}}'),
      'deny:graphql-mutation-not-allowlisted',
    ],
    [
      'refused in a second operation',
      gql('query A{viewer{login}} mutation B{createPullRequest(input:{}){clientMutationId}}'),
      'deny:graphql-mutation-not-allowlisted',
    ],
    [
      'enablePullRequestAutoMerge',
      gql('mutation{enablePullRequestAutoMerge(input:{}){clientMutationId}}'),
      'deny:graphql-mutation-not-allowlisted',
    ],
    ['__typename at the mutation root', gql('mutation{__typename}'), 'deny:graphql-mutation-not-allowlisted'],
    ['constructor', gql('mutation{constructor}'), 'deny:graphql-mutation-not-allowlisted'],
    ['__proto__', gql('mutation{__proto__}'), 'deny:graphql-mutation-not-allowlisted'],
    ['toString', gql('mutation{toString}'), 'deny:graphql-mutation-not-allowlisted'],
    [
      'fragment spread at the root',
      gql('mutation{...F} fragment F on Mutation{resolveReviewThread(input:{}){clientMutationId}}'),
      'deny:graphql-mutation-root-fragment',
    ],
    [
      'inline fragment at the root',
      gql('mutation{... on Mutation{mergePullRequest(input:{}){clientMutationId}}}'),
      'deny:graphql-mutation-root-fragment',
    ],
    [
      'inline fragment at the root (allowed inside)',
      gql('mutation{... {addComment(input:{}){clientMutationId}}}'),
      'deny:graphql-mutation-root-fragment',
    ],
    ['subscription', gql('subscription{x}'), 'deny:graphql-subscription'],
    ['parse error', gql('mutation{'), 'deny:graphql-parse-error'],
    ['parse error (garbage)', gql('this is not graphql'), 'deny:graphql-parse-error'],
    ['empty query', gql(''), 'deny:graphql-parse-error'],
    ['type definition', gql('type T{a:Int}'), 'deny:graphql-definition-not-allowed'],
    ['schema extension', gql('extend schema @x'), 'deny:graphql-definition-not-allowed'],
    ['only a fragment', gql('fragment F on X{a}'), 'deny:graphql-definition-not-allowed'],
    ['no query field', ['api', 'graphql', '-f', 'id=PRRT_x'], 'deny:graphql-request-invalid'],
    ['no fields at all', ['api', 'graphql'], 'deny:graphql-request-invalid'],
    ['query via -F', ['api', 'graphql', '-F', 'query=query Q { viewer { login } }'], 'deny:graphql-request-invalid'],
    // -F fills {word} placeholders, so a compact query sent with -F is already refused as a value.
    ['compact query via -F', ['api', 'graphql', '-F', 'query={viewer{login}}'], 'deny:flag-value-invalid'],
    [
      'two queries',
      [
        'api',
        'graphql',
        '-f',
        'query={viewer{login}}',
        '-f',
        'query=mutation{mergePullRequest(input:{}){clientMutationId}}',
      ],
      'deny:flag-duplicate',
    ],
    ['query via -f and -F', ['api', 'graphql', '-f', 'query={viewer{login}}', '-F', 'query=x'], 'deny:flag-duplicate'],
    [
      'two operationNames',
      [...gql('query A{a} query B{b}'), '-f', 'operationName=A', '-f', 'operationName=B'],
      'deny:flag-duplicate',
    ],
    [
      '/graphql',
      ['api', '/graphql', '-f', 'query=mutation{mergePullRequest(input:{}){clientMutationId}}'],
      'deny:graphql-request-invalid',
    ],
    [
      '/graphql GET',
      ['api', '/graphql', '-X', 'GET', '-f', 'query=mutation{mergePullRequest(input:{}){clientMutationId}}'],
      'deny:graphql-request-invalid',
    ],
    ['GraphQL', ['api', 'GraphQL', '-f', 'query={viewer{login}}'], 'deny:graphql-request-invalid'],
    ['graphql?x', ['api', 'graphql?x=1', '-f', 'query={viewer{login}}'], 'deny:graphql-request-invalid'],
    ['graphql/x', ['api', 'graphql/x'], 'deny:graphql-request-invalid'],
    ['-X GET graphql', ['api', '-X', 'GET', 'graphql', '-f', 'query={viewer{login}}'], 'deny:graphql-request-invalid'],
    ['-X PUT graphql', ['api', '-X', 'PUT', 'graphql', '-f', 'query={viewer{login}}'], 'deny:graphql-request-invalid'],
    [
      'mutation with --paginate',
      gql('mutation{addComment(input:{}){clientMutationId}}', '--paginate'),
      'deny:graphql-request-invalid',
    ],
    ['bad variable key', gql('{viewer{login}}', '-f', 'a.b=1'), 'deny:flag-value-invalid'],
    ['typed variable placeholder', gql('{viewer{login}}', '-F', 'o={owner}'), 'deny:flag-value-invalid'],
  ];

  it.each(rows)('%s', (_label, args, expected) => {
    check(args, expected);
  });

  it('a 64 KiB nested query is refused, not thrown', () => {
    const depth = 32_000;
    const query = `${'{a'.repeat(depth)}${'}'.repeat(depth)}`.slice(0, 65_000);
    let result: GhArgvResult | undefined;
    expect(() => {
      result = classifyGhArgv(['api', 'graphql', '-f', `query=${query}`]);
    }).not.toThrow();
    expect(result?.ok).toBe(false);
  });

  it('the summary names the mutations and never the query text or variables', () => {
    const result = check(
      gql('mutation{addComment(input:{body:"SECRET-TEXT"}){clientMutationId}}', '-f', 'v=SECRET-VAR'),
      'write',
    );
    if (!result.ok) throw new Error('unreachable');
    expect(result.summary).toContain('addComment');
    expect(result.summary).not.toContain('SECRET');
  });
});

// ── argv shape, hygiene, never throws ────────────────────

describe('gh-argv: argv shape and robustness', () => {
  it('denies non-array, empty, oversized and malformed argv', () => {
    for (const bad of [undefined, null, 42, 'pr list', {}, { length: 1, 0: 'pr' }, true, Symbol('x'), () => ['pr']]) {
      check(bad, 'deny:argv-invalid');
    }
    check([], 'deny:argv-invalid');
    check(['pr', 'list', ...R, ...Array.from({ length: 97 }, () => '--draft')], 'deny:argv-invalid');
    expect(outcome(classifyGhArgv(['pr', 'list', ...R, ...Array.from({ length: 96 }, () => '--draft')]))).not.toBe(
      'deny:argv-invalid',
    );
    check(['pr', 'list', 1], 'deny:argv-invalid');
    check(['pr', null, ...R], 'deny:argv-invalid');
    check(new Array(3), 'deny:argv-invalid');
    check(['issue', 'comment', '1', ...R, '--body', 'x'.repeat(65_537)], 'deny:argv-invalid');
    expect(outcome(classifyGhArgv(['issue', 'comment', '1', ...R, '--body', 'x'.repeat(65_536)]))).toBe('write');
    check(['pr', 'list', ...R, '--label', 'a\u0000b'], 'deny:argv-invalid');
  });

  it('an argv that throws on access denies instead of throwing', () => {
    const hostile = new Proxy(['pr', 'list', ...R], {
      get(target, key, receiver) {
        if (key === '0') throw new Error('boom');
        return Reflect.get(target, key, receiver);
      },
    });
    let result: GhArgvResult | undefined;
    expect(() => {
      result = classifyGhArgv(hostile);
    }).not.toThrow();
    expect(result).toMatchObject({ ok: false, code: 'internal-error' });
  });

  it('echoes at most a short, escaped piece of the input in a reason', () => {
    const huge = `--${'x'.repeat(60_000)}\nsecond line`;
    const reason = reasonOf(['pr', 'list', ...R, huge]);
    expect(reason.length).toBeLessThan(300);
    expect(reason).not.toMatch(/\n/);
    const unicode = reasonOf(['pr', 'list', ...R, '--a\u2028b']);
    expect(unicode).not.toMatch(/[\u2028\u2029]/);
    const positional = reasonOf(['pr', 'view', `${'9'.repeat(30_000)}x`, ...R]);
    expect(positional.length).toBeLessThan(300);
  });

  it('never throws on a seeded random corpus', () => {
    const pool: unknown[] = [
      'pr',
      'issue',
      'api',
      'graphql',
      'search',
      'repo',
      'run',
      'list',
      'view',
      'create',
      'comment',
      'code',
      'watch',
      '-R',
      'acme/widgets',
      'github.com/acme/widgets',
      '--repo',
      '-f',
      '-F',
      '-X',
      'GET',
      'POST',
      'PATCH',
      'DELETE',
      'repos/acme/widgets',
      'repos/acme/widgets/issues/1/comments',
      'repos/acme/widgets/issues/1/labels',
      'query={viewer{login}}',
      'query=mutation{addComment(input:{}){clientMutationId}}',
      'query=mutation{mergePullRequest(input:{}){clientMutationId}}',
      'query=mutation{',
      'query=@f',
      'labels[]=bug',
      'body=x',
      '--jq',
      '.',
      '--json',
      'title',
      '--body',
      '-',
      '--',
      '--limit',
      '201',
      '1',
      '__proto__',
      'constructor',
      '=',
      '--owner',
      'acme',
      '\u2028',
      '',
      'a=b',
      '@x',
      '{owner}',
      '--web',
      '-w',
      '-e',
      '--draft=true',
      '-q',
      'env',
      '-H',
      'Authorization: x',
      '--paginate',
      42,
      null,
      undefined,
      {},
    ];
    let seed = 0x2f6e2b1;
    const next = () => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed;
    };
    for (let i = 0; i < 3000; i++) {
      const args = Array.from({ length: next() % 10 }, () => pool[next() % pool.length]);
      let result: GhArgvResult | undefined;
      expect(() => {
        result = classifyGhArgv(args);
      }, JSON.stringify(args)).not.toThrow();
      if (result === undefined) throw new Error('unreachable');
      if (result.ok) {
        expect(['read', 'write']).toContain(result.kind);
        expect(typeof result.summary).toBe('string');
      } else {
        expect(typeof result.code).toBe('string');
        expect(result.reason).toMatch(/^[^\n\r\u2028\u2029]{1,300}$/);
      }
    }
  });

  it('never throws on random strings', () => {
    let seed = 0x1badb002;
    const next = () => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed;
    };
    const alphabet = 'ab-=@/.{}()$:!?#%\\ \n\u0000\u2028graphqlmutation';
    for (let i = 0; i < 500; i++) {
      const head = ['api', 'pr', 'issue', 'search'][next() % 4];
      const args = [
        head,
        ...Array.from({ length: next() % 6 }, () =>
          Array.from({ length: next() % 12 }, () => alphabet[next() % alphabet.length]).join(''),
        ),
      ];
      expect(() => classifyGhArgv(args), JSON.stringify(args)).not.toThrow();
    }
  });
});
