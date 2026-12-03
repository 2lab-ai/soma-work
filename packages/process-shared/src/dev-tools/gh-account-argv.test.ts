import { describe, expect, it } from 'vitest';
import { ACCOUNT_GH_FORMS, type AccountGhArgvResult, classifyAccountGhArgv, isAccountName } from './gh-account-argv.js';

// The dev-tools `gh` call with `account` (.prd/44 §1.2): an environment's GitHub account approves or merges one PR, in
// exactly two forms. The parsed `op` is everything the server acts on; any other argv is refused.

const SHA = '0123456789abcdef0123456789abcdef01234567';
const REVIEWS = 'repos/acme/app/pulls/12/reviews';
const APPROVE = ['api', '-X', 'POST', REVIEWS, '-f', 'event=APPROVE', '-f', `commit_id=${SHA}`];
const MERGE = ['pr', 'merge', '12', '-R', 'acme/app', '--match-head-commit', SHA, '--squash'];

function refusal(args: unknown): Extract<AccountGhArgvResult, { ok: false }> {
  const result = classifyAccountGhArgv(args);
  if (result.ok) throw new Error(`expected a refusal for ${JSON.stringify(args)}, got ${JSON.stringify(result.op)}`);
  // One line for the model, and it shows both forms.
  expect(result.reason).not.toMatch(/[\n\r\u2028\u2029]/);
  expect(result.reason).toContain(ACCOUNT_GH_FORMS);
  return result;
}

describe('isAccountName', () => {
  it('is a server name: a letter or digit, then up to 62 of letters, digits and . _ -', () => {
    for (const name of ['acme-staging', 'a', '7', 'Acme.Prod_2', `a${'b'.repeat(62)}`]) {
      expect(isAccountName(name), name).toBe(true);
    }
  });

  it('refuses anything else, with no trimming or case folding', () => {
    for (const value of [
      '',
      ' acme',
      'acme ',
      'a b',
      '-acme',
      '.acme',
      '_acme',
      'acme/prod',
      'acmé',
      `a${'b'.repeat(63)}`,
      1,
      null,
      undefined,
      {},
      ['acme'],
    ]) {
      expect(isAccountName(value), JSON.stringify(value)).toBe(false);
    }
  });
});

describe('classifyAccountGhArgv: the two forms', () => {
  it('approve: the reviews path, POST, event APPROVE and the commit, in any order', () => {
    const want = { op: 'approve', repo: 'acme/app', pr: 12, sha: SHA };
    for (const args of [
      APPROVE,
      ['api', REVIEWS, '--method', 'POST', '--raw-field', `commit_id=${SHA}`, '-f', 'event=APPROVE'],
      ['api', '-f', `commit_id=${SHA}`, '-f', 'event=APPROVE', REVIEWS, '-X', 'POST'],
    ]) {
      expect(classifyAccountGhArgv(args), args.join(' ')).toEqual({ ok: true, op: want });
    }
  });

  it('approve with a body: the text after the first =, verbatim', () => {
    expect(classifyAccountGhArgv([...APPROVE, '-f', 'body=a=b, --admin @file'])).toEqual({
      ok: true,
      op: { op: 'approve', repo: 'acme/app', pr: 12, sha: SHA, body: 'a=b, --admin @file' },
    });
    expect(classifyAccountGhArgv(['api', '--raw-field', 'body=', ...APPROVE.slice(1)])).toEqual({
      ok: true,
      op: { op: 'approve', repo: 'acme/app', pr: 12, sha: SHA, body: '' },
    });
  });

  it('merge: the number, the repository, the head SHA and one method, in any order', () => {
    expect(classifyAccountGhArgv(MERGE)).toEqual({
      ok: true,
      op: { op: 'merge', repo: 'acme/app', pr: 12, sha: SHA, method: 'squash' },
    });
    expect(
      classifyAccountGhArgv([
        'pr',
        'merge',
        '--rebase',
        '--repo',
        'Acme.Org/my_app-2',
        '--match-head-commit',
        SHA,
        '9',
      ]),
    ).toEqual({ ok: true, op: { op: 'merge', repo: 'Acme.Org/my_app-2', pr: 9, sha: SHA, method: 'rebase' } });
    expect(
      classifyAccountGhArgv(['pr', 'merge', '--match-head-commit', SHA, '--merge', '-R', 'acme/app', '999999999']),
    ).toEqual({ ok: true, op: { op: 'merge', repo: 'acme/app', pr: 999999999, sha: SHA, method: 'merge' } });
  });
});

describe('classifyAccountGhArgv: everything else is refused', () => {
  const swap = (args: string[], from: string, to: string[]) => {
    const i = args.indexOf(from);
    return [...args.slice(0, i), ...to, ...args.slice(i + 1)];
  };
  const refused: Array<[string, unknown]> = [
    // .prd/44 §8 S7
    ['pr review --approve', ['pr', 'review', '12', '-R', 'acme/app', '--approve']],
    ['pr merge --admin', [...MERGE, '--admin']],
    ['--repo=o/r', ['pr', 'merge', '12', '--repo=acme/app', '--match-head-commit', SHA, '--squash']],
    ['-Rofoo (glued)', ['pr', 'merge', '12', '-Racme/app', '--match-head-commit', SHA, '--squash']],
    ['-F', [...APPROVE, '-F', 'body=x']],
    ['--field', [...APPROVE, '--field', 'body=x']],
    ['-R o/a --repo o/b', [...MERGE, '--repo', 'acme/other']],
    ['-R twice, same value', [...MERGE, '-R', 'acme/app']],
    ['uppercase SHA (merge)', swap(MERGE, SHA, [SHA.toUpperCase()])],
    ['uppercase SHA (approve)', swap(APPROVE, `commit_id=${SHA}`, [`commit_id=${SHA.toUpperCase()}`])],
    ['a short SHA', swap(MERGE, SHA, [SHA.slice(0, 7)])],
    ['-f event=APPROVE --raw-field event=COMMENT', [...APPROVE, '--raw-field', 'event=COMMENT']],
    ['the same field twice', [...APPROVE, '-f', `commit_id=${SHA}`]],
    ['body twice', [...APPROVE, '-f', 'body=a', '-f', 'body=b']],
    ['--squash --merge', [...MERGE, '--merge']],
    ['-X twice', [...APPROVE, '--method', 'POST']],
    ['--input', [...APPROVE, '--input', 'review.json']],
    ['-H', [...APPROVE, '-H', 'Accept: application/json']],
    ['--hostname', [...APPROVE, '--hostname', 'github.example.test']],
    ['--paginate', [...APPROVE, '--paginate']],
    ['--', [...MERGE.slice(0, 2), '--', ...MERGE.slice(2)]],
    ['-', [...APPROVE, '-']],
    // reads
    ['pr view', ['pr', 'view', '12', '-R', 'acme/app']],
    ['api repos/o/r', ['api', 'repos/acme/app']],
    ['api GET of the reviews', ['api', REVIEWS]],
    ['api -X GET', swap(APPROVE, 'POST', ['GET'])],
    // the approve form, wrong
    ['-XPOST (glued)', ['api', '-XPOST', ...APPROVE.slice(3)]],
    ['--method=POST', ['api', '--method=POST', ...APPROVE.slice(3)]],
    ['-fevent=APPROVE (glued)', ['api', '-X', 'POST', REVIEWS, '-fevent=APPROVE', '-f', `commit_id=${SHA}`]],
    ['-X post', swap(APPROVE, 'POST', ['post'])],
    ['event=approve', swap(APPROVE, 'event=APPROVE', ['event=approve'])],
    ['event=REQUEST_CHANGES', swap(APPROVE, 'event=APPROVE', ['event=REQUEST_CHANGES'])],
    ['-f event (no =)', swap(APPROVE, 'event=APPROVE', ['event'])],
    ['-f =APPROVE (no name)', swap(APPROVE, 'event=APPROVE', ['=APPROVE'])],
    ['an unknown field', [...APPROVE, '-f', 'comments[][body]=x']],
    ['no method', ['api', REVIEWS, '-f', 'event=APPROVE', '-f', `commit_id=${SHA}`]],
    ['no event', ['api', '-X', 'POST', REVIEWS, '-f', `commit_id=${SHA}`]],
    ['no commit', ['api', '-X', 'POST', REVIEWS, '-f', 'event=APPROVE']],
    ['-R in the approve form', [...APPROVE, '-R', 'acme/app']],
    ['--squash in the approve form', [...APPROVE, '--squash']],
    ['a leading /', swap(APPROVE, REVIEWS, [`/${REVIEWS}`])],
    ['a trailing /', swap(APPROVE, REVIEWS, [`${REVIEWS}/`])],
    ['another route', swap(APPROVE, REVIEWS, ['repos/acme/app/pulls/12/comments'])],
    ['one review', swap(APPROVE, REVIEWS, ['repos/acme/app/pulls/12/reviews/5'])],
    ['a query', swap(APPROVE, REVIEWS, [`${REVIEWS}?per_page=1`])],
    ['.. in the path', swap(APPROVE, REVIEWS, ['repos/acme/..app/pulls/12/reviews'])],
    ['two paths', [...APPROVE, REVIEWS]],
    ['a graphql call', ['api', 'graphql', '-f', 'query=mutation{x}']],
    // the merge form, wrong
    ['PR 0', swap(MERGE, '12', ['0'])],
    ['PR 012', swap(MERGE, '12', ['012'])],
    // A PR number is 1-9 digits: env-github's prNumber refuses anything above 1e9, so the parser never hands it one.
    ['PR 10 digits', swap(MERGE, '12', ['1234567890'])],
    ['PR 1e9', swap(MERGE, '12', ['1000000000'])],
    ['PR 10 digits (approve path)', swap(APPROVE, REVIEWS, ['repos/acme/app/pulls/1234567890/reviews'])],
    ['PR 11 digits', swap(MERGE, '12', ['12345678901'])],
    ['PR a URL', swap(MERGE, '12', ['https://github.com/acme/app/pull/12'])],
    ['no PR', MERGE.filter((t) => t !== '12')],
    ['two PRs', [...MERGE, '13']],
    ['a three-segment repo', swap(MERGE, 'acme/app', ['github.com/acme/app'])],
    ['a one-segment repo', swap(MERGE, 'acme/app', ['app'])],
    ['.. in the repo', swap(MERGE, 'acme/app', ['acme/..'])],
    ['no repo', ['pr', 'merge', '12', '--match-head-commit', SHA, '--squash']],
    ['no SHA', ['pr', 'merge', '12', '-R', 'acme/app', '--squash']],
    ['no method', ['pr', 'merge', '12', '-R', 'acme/app', '--match-head-commit', SHA]],
    ['a value flag at the end', ['pr', 'merge', '12', '--squash', '--match-head-commit', SHA, '-R']],
    ['-X in the merge form', [...MERGE, '-X', 'POST']],
    ['-d', [...MERGE, '-d']],
    ['--auto', [...MERGE, '--auto']],
    ['-b', [...MERGE, '-b', 'text']],
    ['pr merge without a form', ['pr', 'merge']],
    // the argv itself
    ['a leading gh', ['gh', ...MERGE]],
    ['no args', []],
    ['not an array', 'pr merge 12'],
    ['undefined', undefined],
    ['a non-string token', ['pr', 'merge', 12, '-R', 'acme/app', '--match-head-commit', SHA, '--squash']],
    ['a NUL', ['pr', 'merge', '12\u0000', '-R', 'acme/app', '--match-head-commit', SHA, '--squash']],
    ['too many tokens', [...APPROVE, ...Array.from({ length: 100 }, () => '-f')]],
  ];

  it.each(refused)('%s', (_label, args) => {
    refusal(args);
  });

  it('a repository segment that is "." or ".." is refused (a URL would drop or climb it); dotted names stay', () => {
    for (const repo of ['./app', 'acme/.', '../app', 'acme/..', 'a..b/app']) {
      refusal(['api', '-X', 'POST', `repos/${repo}/pulls/12/reviews`, '-f', 'event=APPROVE', '-f', `commit_id=${SHA}`]);
      refusal(['pr', 'merge', '12', '-R', repo, '--match-head-commit', SHA, '--squash']);
    }
    for (const repo of ['acme/.github', 'acme/my.repo', '.acme/app']) {
      const merge = classifyAccountGhArgv(['pr', 'merge', '12', '-R', repo, '--match-head-commit', SHA, '--squash']);
      expect(merge.ok && merge.op.repo, repo).toBe(repo);
    }
  });

  it('a line break or line separator after any checked value is refused (the patterns match the whole value)', () => {
    for (const end of ['\n', '\r', '\r\n', ' ', ' ']) {
      expect(isAccountName(`acme-dev2${end}`), JSON.stringify(end)).toBe(false);
      refusal(['api', '-X', 'POST', `${REVIEWS}${end}`, '-f', 'event=APPROVE', '-f', `commit_id=${SHA}`]);
      refusal(['api', '-X', 'POST', REVIEWS, '-f', 'event=APPROVE', '-f', `commit_id=${SHA}${end}`]);
      refusal(['api', '-X', `POST${end}`, REVIEWS, '-f', 'event=APPROVE', '-f', `commit_id=${SHA}`]);
      refusal(['api', '-X', 'POST', REVIEWS, '-f', `event=APPROVE${end}`, '-f', `commit_id=${SHA}`]);
      refusal(['pr', 'merge', `12${end}`, '-R', 'acme/app', '--match-head-commit', SHA, '--squash']);
      refusal(['pr', 'merge', '12', '-R', `acme/app${end}`, '--match-head-commit', SHA, '--squash']);
      refusal(['pr', 'merge', '12', '-R', 'acme/app', '--match-head-commit', `${SHA}${end}`, '--squash']);
    }
  });

  it('names what went wrong before the forms', () => {
    expect(refusal([...MERGE, '--repo', 'acme/other']).code).toBe('flag-duplicate');
    expect(refusal(['pr', 'merge', '12', '-Racme/app', '--match-head-commit', SHA, '--squash']).code).toBe('flag-form');
    expect(refusal(['pr', 'view', '12', '-R', 'acme/app']).code).toBe('form-not-allowed');
    expect(refusal([...APPROVE, '--paginate']).code).toBe('token-not-allowed');
    expect(refusal(['pr', 'merge', '12', '--squash', '--match-head-commit', SHA, '-R']).code).toBe(
      'flag-value-missing',
    );
  });

  it('never throws: an argv that fails while being read is refused', () => {
    const hostile = new Proxy([], {
      get() {
        throw new Error('boom');
      },
    });
    expect(refusal(hostile).code).toBe('internal-error');
  });
});
