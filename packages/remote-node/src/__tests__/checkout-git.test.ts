/**
 * RN-9 (#1540, review K8') — the checkout's git setup on the wire (strict both ways) and the one rule both sides judge
 * it by.
 */
import { describe, expect, it } from 'vitest';
import { type CheckoutGitSetup, checkoutGitProblem, decodeCheckoutGitSetup } from '../checkout-git';
import {
  decodePathFactsAnswer,
  decodePathFactsQuery,
  encodePathFactsAnswer,
  encodePathFactsQuery,
} from '../path-facts';

const REPO = '/n/src/repo';
const PLAIN: CheckoutGitSetup = {
  state: 'read',
  dotGit: 'directory',
  gitDir: `${REPO}/.git`,
  common: `${REPO}/.git`,
  pointers: [],
  hooks: `${REPO}/.git/hooks`,
  configFiles: [`${REPO}/.git/config`, '/n/home/.gitconfig'],
};

describe("review K8' — the git setup answer", () => {
  it('goes over the wire as asked and comes back the same', () => {
    const query = decodePathFactsQuery(encodePathFactsQuery({ paths: [], gitSetup: REPO }));
    expect(query).toEqual({ paths: [], gitSetup: REPO });
    const answer = encodePathFactsAnswer(query, { paths: [], gitSetup: PLAIN });
    expect(decodePathFactsAnswer(answer, query).gitSetup).toEqual(PLAIN);
  });

  it.each([
    ['a missing answer', undefined],
    ['an unknown key', JSON.stringify({ ...PLAIN, extra: 1 })],
    ['a relative hooks folder', JSON.stringify({ ...PLAIN, hooks: '.githooks' })],
    ['an unnormalised path', JSON.stringify({ ...PLAIN, gitDir: `${REPO}/x/../.git` })],
    ['an unknown pointer', JSON.stringify({ ...PLAIN, pointers: ['alternates'] })],
    [
      'too many configuration files',
      JSON.stringify({ ...PLAIN, configFiles: Array.from({ length: 17 }, (_, i) => `/c${i}`) }),
    ],
    ['a numeric fsmonitor', JSON.stringify({ ...PLAIN, fsmonitor: 1 })],
  ])('refuses %s', (_what, text) => {
    expect(() => decodeCheckoutGitSetup(text)).toThrow();
  });

  it('an answer that leaves the git setup out is incomplete', () => {
    const query = { paths: [], gitSetup: REPO };
    expect(() => decodePathFactsAnswer({}, query)).toThrow(/incomplete/);
  });
});

describe("review K8' — the rule", () => {
  it('a plain checkout passes', () => {
    expect(checkoutGitProblem(REPO, PLAIN)).toBeUndefined();
  });

  it.each<[string, Partial<Extract<CheckoutGitSetup, { state: 'read' }>>]>([
    ['the git folder elsewhere', { gitDir: '/n/elsewhere/.git' }],
    ['the common folder inside .git', { common: `${REPO}/.git/alt` }],
    ['a commondir pointer', { pointers: ['commondir'] }],
    ['a .git link', { dotGit: 'symlink' }],
    ['no .git', { dotGit: 'missing' }],
    ['hooks in the checkout', { hooks: `${REPO}/tools/hooks` }],
    ['a program as fsmonitor', { fsmonitor: '/n/src/repo/watch' }],
    ['config.worktree is its own, a tracked file is not', { configFiles: [`${REPO}/.gitconfig`] }],
  ])('%s is a problem', (_what, change) => {
    expect(checkoutGitProblem(REPO, { ...PLAIN, ...change } as CheckoutGitSetup)).toEqual(expect.any(String));
  });

  it.each(['true', 'false', 'yes', 'off', '0', '1', ''])('fsmonitor %j (a boolean: git’s own, or off) passes', (v) => {
    expect(checkoutGitProblem(REPO, { ...PLAIN, fsmonitor: v })).toBeUndefined();
  });

  it('a valueless fsmonitor (true) passes; hooks outside but inside another writable place do not', () => {
    expect(checkoutGitProblem(REPO, { ...PLAIN, fsmonitor: true })).toBeUndefined();
    expect(checkoutGitProblem(REPO, { ...PLAIN, hooks: '/tmp/h' }, ['/tmp'])).toMatch(/hooks/);
    expect(checkoutGitProblem(REPO, { ...PLAIN, hooks: '/n/home/.hooks' }, ['/tmp'])).toBeUndefined();
  });
});
