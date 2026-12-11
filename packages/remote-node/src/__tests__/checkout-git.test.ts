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
  includes: [],
  programs: [],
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
    // Review R3 R2 · R3 — the includes and the programs, strictly.
    ['no includes', JSON.stringify({ ...PLAIN, includes: undefined })],
    ['no programs', JSON.stringify({ ...PLAIN, programs: undefined })],
    ['a program placed relatively', JSON.stringify({ ...PLAIN, programs: [{ key: 'core.pager', places: ['less'] }] })],
    ['an include with neither places nor a reason', JSON.stringify({ ...PLAIN, includes: [{ key: 'include.path' }] })],
    ['an include placed nowhere', JSON.stringify({ ...PLAIN, includes: [{ key: 'include.path', places: [] }] })],
    ['an include placed relatively', JSON.stringify({ ...PLAIN, includes: [{ key: 'include.path', places: ['x'] }] })],
    ['an include with a control character', JSON.stringify({ ...PLAIN, includes: [{ key: 'a\nb', places: ['/x'] }] })],
    [
      'too many includes',
      JSON.stringify({
        ...PLAIN,
        includes: Array.from({ length: 65 }, () => ({ key: 'include.path', places: ['/x'] })),
      }),
    ],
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

  // Review R3 R2 — an include is judged where it leads whether git read it or not: a missing or empty file a turn may
  // write is made or filled at will.
  it('review R3 R2: an include leading where a turn writes, or one not placed for certain, is a problem naming its key', () => {
    const missing = { key: 'include.path', places: [`${REPO}/missing.gitconfig`] };
    expect(checkoutGitProblem(REPO, { ...PLAIN, includes: [missing] })).toMatch(/include\.path.*missing\.gitconfig/);
    const conditional = { key: 'includeif.onbranch:x.path', places: ['/n/link', '/tmp/x.gitconfig'] };
    expect(checkoutGitProblem(REPO, { ...PLAIN, includes: [conditional] }, ['/tmp'])).toMatch(
      /includeif\.onbranch:x\.path/,
    );
    const unsure = { key: 'include.path', unsure: "it names another user's home" };
    expect(checkoutGitProblem(REPO, { ...PLAIN, includes: [unsure] })).toMatch(/include\.path.*certain.*another user/);
    const shared = { key: 'include.path', places: ['/n/home/.gitconfig.local'] };
    expect(checkoutGitProblem(REPO, { ...PLAIN, includes: [shared] }, ['/tmp'])).toBeUndefined();
    // The wire carries them as they are.
    const query = decodePathFactsQuery(encodePathFactsQuery({ paths: [], gitSetup: REPO }));
    const setup: CheckoutGitSetup = { ...PLAIN, includes: [missing, unsure] };
    expect(decodePathFactsAnswer(encodePathFactsAnswer(query, { paths: [], gitSetup: setup }), query).gitSetup).toEqual(
      setup,
    );
  });

  // Review R3 R3 — a program the owner's configuration makes git run is judged where git finds it.
  it('review R3 R3: a configured program where a turn writes, or one not placed for certain, is a problem naming its key', () => {
    const tracked = { key: 'filter.fmt.clean', places: [`${REPO}/tools/clean.sh`] };
    expect(checkoutGitProblem(REPO, { ...PLAIN, programs: [tracked] })).toMatch(/filter\.fmt\.clean.*tools\/clean\.sh/);
    const earlier = { key: 'core.pager', places: ['/tmp/bin/less', '/usr/bin/less'] };
    expect(checkoutGitProblem(REPO, { ...PLAIN, programs: [earlier] }, ['/tmp'])).toMatch(
      /core\.pager.*\/tmp\/bin\/less/,
    );
    const launcher = { key: 'alias.go', unsure: 'its sh runs what its arguments name' };
    expect(checkoutGitProblem(REPO, { ...PLAIN, programs: [launcher] })).toMatch(/alias\.go.*certain.*sh/);
    const system = { key: 'credential.helper', places: ['/usr/libexec/git-core/git-credential-osxkeychain'] };
    expect(checkoutGitProblem(REPO, { ...PLAIN, programs: [system] }, ['/tmp'])).toBeUndefined();
    const query = decodePathFactsQuery(encodePathFactsQuery({ paths: [], gitSetup: REPO }));
    const setup: CheckoutGitSetup = { ...PLAIN, programs: [tracked, launcher] };
    expect(decodePathFactsAnswer(encodePathFactsAnswer(query, { paths: [], gitSetup: setup }), query).gitSetup).toEqual(
      setup,
    );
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
