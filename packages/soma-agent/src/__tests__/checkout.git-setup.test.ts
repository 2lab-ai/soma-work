/**
 * RN-9 (#1540, review K8') — the node's check at every spawn also reads the checkout's git setup with its own
 * `/usr/bin/git`: a checkout whose git would run something a turn can write — through a `commondir` to another git
 * folder, a `.git` file, a `core.hooksPath` in the checkout, a `core.fsmonitor` program, a configuration file included
 * from the checkout — is refused, naming why. A plain checkout (and `core.fsmonitor` as a boolean) is taken.
 */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { checkNodeCheckout, type NodeCheckoutPlaces } from '../checkout';
import { gitSetupOf } from '../path-facts';

let base: string;
let places: NodeCheckoutPlaces;
let root: string;
let n = 0;

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, stdio: 'ignore' });

/** A fresh checkout under the allowed root. */
function checkout(): string {
  n += 1;
  const repo = path.join(root, `repo-${n}`);
  fs.mkdirSync(repo, { recursive: true });
  git(repo, 'init', '-q');
  return repo;
}

beforeAll(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rn9-git-setup-')));
  const home = path.join(base, 'home');
  fs.mkdirSync(path.join(home, '.soma-agent'), { recursive: true });
  fs.mkdirSync(path.join(home, 'soma-work'), { recursive: true });
  places = { home, agentHome: path.join(home, '.soma-agent'), workRoot: path.join(home, 'soma-work') };
  root = path.join(home, 'src');
  fs.mkdirSync(root, { recursive: true });
});
afterAll(() => fs.rmSync(base, { recursive: true, force: true }));

describe("review K8' — the checkout's git setup, read by the node at every spawn", () => {
  it('a plain checkout is taken; its setup is its own .git', async () => {
    const repo = checkout();
    expect(await checkNodeCheckout({ root, path: repo }, places)).toMatchObject({ path: repo });
    const setup = await gitSetupOf(repo, 5_000);
    expect(setup).toMatchObject({
      state: 'read',
      dotGit: 'directory',
      gitDir: `${repo}/.git`,
      common: `${repo}/.git`,
      pointers: [],
      hooks: `${repo}/.git/hooks`,
    });
  });

  it('a commondir to another git folder inside .git (its own config and hooks — the bypass fable showed) is refused', async () => {
    const repo = checkout();
    const other = checkout();
    // `.git/alt`: a whole git folder (config, hooks) inside the checkout's own, outside the names the sandbox denies.
    fs.cpSync(path.join(other, '.git'), path.join(repo, '.git', 'alt'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.git', 'commondir'), 'alt\n');
    const setup = await gitSetupOf(repo, 5_000);
    expect(setup).toMatchObject({ state: 'read', common: `${repo}/.git/alt`, pointers: ['commondir'] });
    const answer = await checkNodeCheckout({ root, path: repo }, places);
    expect(answer).toMatchObject({ problem: expect.stringMatching(/common folder/) });
  });

  it('a gitdir pointer inside .git is refused', async () => {
    const repo = checkout();
    fs.writeFileSync(path.join(repo, '.git', 'gitdir'), `${repo}/.git\n`);
    const answer = await checkNodeCheckout({ root, path: repo }, places);
    expect(answer).toMatchObject({ problem: expect.stringMatching(/gitdir/) });
  });

  it('a .git file naming a git folder elsewhere is refused', async () => {
    const repo = checkout();
    const moved = path.join(base, `moved-git-${n}`);
    fs.renameSync(path.join(repo, '.git'), moved);
    fs.writeFileSync(path.join(repo, '.git'), `gitdir: ${moved}\n`);
    const answer = await checkNodeCheckout({ root, path: repo }, places);
    expect(answer).toMatchObject({ problem: expect.stringMatching(/\.git|git folder/) });
  });

  it('core.hooksPath to a folder in the checkout (a tracked one) is refused', async () => {
    const repo = checkout();
    git(repo, 'config', 'core.hooksPath', '.githooks');
    const answer = await checkNodeCheckout({ root, path: repo }, places);
    expect(answer).toMatchObject({ problem: expect.stringMatching(/hooks/) });
  });

  it('core.hooksPath to a folder outside anything a turn writes is taken', async () => {
    const repo = checkout();
    const hooks = path.join(base, 'shared-hooks');
    fs.mkdirSync(hooks, { recursive: true });
    git(repo, 'config', 'core.hooksPath', hooks);
    expect(await checkNodeCheckout({ root, path: repo }, places)).toMatchObject({ path: repo });
  });

  it('core.fsmonitor naming a program is refused; as a boolean it is taken', async () => {
    const repo = checkout();
    git(repo, 'config', 'core.fsmonitor', './watch.sh');
    expect(await checkNodeCheckout({ root, path: repo }, places)).toMatchObject({
      problem: expect.stringMatching(/fsmonitor/),
    });
    git(repo, 'config', 'core.fsmonitor', 'false');
    expect(await checkNodeCheckout({ root, path: repo }, places)).toMatchObject({ path: repo });
  });

  it('a configuration file included from inside the checkout is refused', async () => {
    const repo = checkout();
    fs.writeFileSync(path.join(repo, 'shared.gitconfig'), '[user]\n\tname = x\n');
    git(repo, 'config', 'include.path', '../shared.gitconfig');
    const answer = await checkNodeCheckout({ root, path: repo }, places);
    expect(answer).toMatchObject({ problem: expect.stringMatching(/configuration/) });
  });

  // Review R3 R2 — an include is judged where it leads, whether git read it or not: a missing or empty file in a place a
  // turn writes is made or filled at will; an `includeIf` whatever its condition (a turn can change the branch).
  it('review R3 R2: an include of a missing file in the checkout is refused, naming the key', async () => {
    const repo = checkout();
    git(repo, 'config', 'include.path', '../missing.gitconfig');
    expect(await checkNodeCheckout({ root, path: repo }, places)).toMatchObject({
      problem: expect.stringMatching(/include\.path.*missing\.gitconfig/),
    });
  });

  it('review R3 R2: an include of an empty file in the checkout is refused', async () => {
    const repo = checkout();
    fs.writeFileSync(path.join(repo, 'empty.gitconfig'), '');
    git(repo, 'config', 'include.path', '../empty.gitconfig');
    expect(await checkNodeCheckout({ root, path: repo }, places)).toMatchObject({
      problem: expect.stringMatching(/include\.path.*empty\.gitconfig/),
    });
  });

  it('review R3 R2: an includeIf into the checkout is refused, its condition met or not', async () => {
    const repo = checkout();
    git(repo, 'config', 'includeIf.onbranch:never-there.path', '../cond.gitconfig');
    expect(await checkNodeCheckout({ root, path: repo }, places)).toMatchObject({
      problem: expect.stringMatching(/includeif\.onbranch:never-there\.path/),
    });
  });

  it('review R3 R2: `~/` is the home (outside every written place: taken); another user’s home is refused', async () => {
    const repo = checkout();
    git(repo, 'config', 'include.path', '~/shared.gitconfig');
    expect(await checkNodeCheckout({ root, path: repo }, places)).toMatchObject({ path: repo });
    expect(await gitSetupOf(repo, 5_000, { home: places.home })).toMatchObject({
      includes: [{ key: 'include.path', places: [path.join(places.home as string, 'shared.gitconfig')] }],
    });
    git(repo, 'config', 'include.path', '~/src/x.gitconfig');
    expect(await checkNodeCheckout({ root, path: repo }, places)).toMatchObject({
      problem: expect.stringMatching(/include\.path/),
    });
    git(repo, 'config', '--replace-all', 'include.path', '~nobody/x.gitconfig');
    expect(await checkNodeCheckout({ root, path: repo }, places)).toMatchObject({
      problem: expect.stringMatching(/include\.path.*another user/),
    });
  });

  // Review R3 R3 — what the owner's own configuration makes git run, judged where git finds it: a helper tracked in the
  // checkout (a turn rewrites it), a PATH folder a turn writes ahead of the real program, a value with no certain program.
  it('review R3 R3: a filter whose helper is tracked in the checkout is refused, naming the key', async () => {
    const repo = checkout();
    fs.mkdirSync(path.join(repo, 'tools'));
    fs.writeFileSync(path.join(repo, 'tools', 'clean.sh'), '#!/bin/sh\ncat\n', { mode: 0o755 });
    git(repo, 'config', 'filter.fmt.clean', 'tools/clean.sh %f');
    expect(await checkNodeCheckout({ root, path: repo }, places)).toMatchObject({
      problem: expect.stringMatching(/filter\.fmt\.clean.*tools\/clean\.sh/),
    });
    git(repo, 'config', 'filter.fmt.clean', `${repo}/tools/clean.sh`);
    expect(await checkNodeCheckout({ root, path: repo }, places)).toMatchObject({
      problem: expect.stringMatching(/filter\.fmt\.clean/),
    });
    git(repo, 'config', 'filter.fmt.clean', 'cat');
    expect(await checkNodeCheckout({ root, path: repo }, places)).toMatchObject({ path: repo });
  });

  it('review R3 R3: an alias `!./script` is refused; a plain git alias is not a program', async () => {
    const repo = checkout();
    git(repo, 'config', 'alias.st', 'status -s');
    expect(await checkNodeCheckout({ root, path: repo }, places)).toMatchObject({ path: repo });
    git(repo, 'config', 'alias.go', '!./script');
    expect(await checkNodeCheckout({ root, path: repo }, places)).toMatchObject({
      problem: expect.stringMatching(/alias\.go.*script/),
    });
  });

  it('review R3 R3: a PATH folder a turn writes, searched before the program, is refused; the system’s is taken', async () => {
    const repo = checkout();
    git(repo, 'config', 'core.pager', 'less -R');
    const bin = path.join(root, 'bin');
    // Only the checkout's own config is read here: the host's global or system config may name programs of its own (a
    // CI runner's `filter.lfs.*` → `git-lfs`, not in `/usr/bin:/bin`), which this very rule refuses first.
    const saved = { global: process.env.GIT_CONFIG_GLOBAL, noSystem: process.env.GIT_CONFIG_NOSYSTEM };
    process.env.GIT_CONFIG_GLOBAL = '/dev/null';
    process.env.GIT_CONFIG_NOSYSTEM = '1';
    try {
      expect(
        await checkNodeCheckout({ root, path: repo }, { ...places, programPath: `${bin}:/usr/bin:/bin` }),
      ).toMatchObject({
        problem: expect.stringMatching(new RegExp(`core\\.pager.*${bin}/less`)),
      });
      expect(await checkNodeCheckout({ root, path: repo }, { ...places, programPath: '/usr/bin:/bin' })).toMatchObject({
        path: repo,
      });
    } finally {
      for (const [key, value] of [
        ['GIT_CONFIG_GLOBAL', saved.global],
        ['GIT_CONFIG_NOSYSTEM', saved.noSystem],
      ] as const) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it('review R3 R3: a value with no certain program (a launcher, more than one command) is refused, naming the key', async () => {
    const repo = checkout();
    git(repo, 'config', 'core.editor', 'sh ./edit.sh');
    expect(await checkNodeCheckout({ root, path: repo }, places)).toMatchObject({
      problem: expect.stringMatching(/core\.editor.*certain/),
    });
    git(repo, 'config', '--unset', 'core.editor');
    // A plain pipeline: each of its programs is placed — one in the checkout refuses.
    git(repo, 'config', 'core.pager', 'cat | ./fmt');
    expect(await checkNodeCheckout({ root, path: repo }, places)).toMatchObject({
      problem: expect.stringMatching(/core\.pager.*fmt/),
    });
    git(repo, 'config', 'core.pager', 'cat | less -R');
    expect(await checkNodeCheckout({ root, path: repo }, places)).toMatchObject({ path: repo });
    git(repo, 'config', 'diff.x.textconv', 'cat $(pwd)/conv');
    expect(await checkNodeCheckout({ root, path: repo }, places)).toMatchObject({
      problem: expect.stringMatching(/diff\.x\.textconv.*certain/),
    });
  });

  it('review R3 R3: a credential helper by its short name is git’s own (taken); one run from the checkout is refused', async () => {
    const repo = checkout();
    git(repo, 'config', 'credential.helper', 'store');
    expect(await checkNodeCheckout({ root, path: repo }, places)).toMatchObject({ path: repo });
    git(repo, 'config', 'credential.https://example.com.helper', '!./helper');
    expect(await checkNodeCheckout({ root, path: repo }, places)).toMatchObject({
      problem: expect.stringMatching(/credential\.https:\/\/example\.com\.helper/),
    });
  });

  // Review R4 L1 · L2 — an include or a program is placed as the system resolves it: a link outside the checkout to a file
  // not made yet inside it is placed where that file would be made (a turn makes it), and a `..` after a linked folder is
  // taken from where the link leads, not collapsed first.
  it('review R4 L1: an include or a filter through an outside link to a file not made yet in the checkout is refused', async () => {
    const repo = checkout();
    const outside = path.join(base, 'outside-l1');
    fs.mkdirSync(outside, { recursive: true });
    fs.symlinkSync(path.join(repo, 'later.gitconfig'), path.join(outside, 'inc.gitconfig'));
    git(repo, 'config', 'include.path', path.join(outside, 'inc.gitconfig'));
    const include = await checkNodeCheckout({ root, path: repo }, places);
    expect(include).toMatchObject({ problem: expect.stringContaining("git's include.path") });
    expect(include).toMatchObject({ problem: expect.stringContaining(path.join(repo, 'later.gitconfig')) });
    git(repo, 'config', '--unset', 'include.path');
    fs.symlinkSync(path.join(repo, 'later.sh'), path.join(outside, 'clean.sh'));
    git(repo, 'config', 'filter.fmt.clean', path.join(outside, 'clean.sh'));
    const filter = await checkNodeCheckout({ root, path: repo }, places);
    expect(filter).toMatchObject({ problem: expect.stringContaining("git's filter.fmt.clean") });
    expect(filter).toMatchObject({ problem: expect.stringContaining(path.join(repo, 'later.sh')) });
  });

  it('review R4 L2: a `..` after a linked folder leads where the system takes it — an include and a filter into the checkout are refused', async () => {
    const repo = checkout();
    fs.mkdirSync(path.join(repo, 'sub'));
    fs.writeFileSync(path.join(repo, 'tool.sh'), '#!/bin/sh\ncat\n', { mode: 0o755 });
    const outside = path.join(base, 'outside-l2');
    fs.mkdirSync(outside, { recursive: true });
    fs.symlinkSync(path.join(repo, 'sub'), path.join(outside, 'into'));
    // Collapsed first, `<outside>/into/../x` is `<outside>/x`; the system reads `<repo>/x`.
    git(repo, 'config', 'include.path', `${outside}/into/../x.gitconfig`);
    const include = await checkNodeCheckout({ root, path: repo }, places);
    expect(include).toMatchObject({ problem: expect.stringContaining("git's include.path") });
    expect(include).toMatchObject({ problem: expect.stringContaining(path.join(repo, 'x.gitconfig')) });
    git(repo, 'config', '--unset', 'include.path');
    git(repo, 'config', 'filter.fmt.clean', `${outside}/into/../tool.sh`);
    const filter = await checkNodeCheckout({ root, path: repo }, places);
    expect(filter).toMatchObject({ problem: expect.stringContaining("git's filter.fmt.clean") });
    expect(filter).toMatchObject({ problem: expect.stringContaining(path.join(repo, 'tool.sh')) });
  });

  // Review R5 M1 — a folder a `..` leaves is where the path goes through: an ordinary folder in the checkout climbed back
  // out of to a file outside is one a turn could swap for a link, changing the file git reads.
  it('review R5 M1: an include through a folder in the checkout and back out with `..` is refused, naming the folder', async () => {
    const repo = checkout();
    fs.mkdirSync(path.join(repo, 'sub'));
    const trusted = path.join(base, 'trusted-m1');
    fs.mkdirSync(trusted, { recursive: true });
    fs.writeFileSync(path.join(trusted, 't.gitconfig'), '[user]\n\tname = x\n');
    // <repo>/sub → <repo> → <root> → <home> → <base>: the file is outside every written place.
    git(repo, 'config', 'include.path', `${repo}/sub/../../../../trusted-m1/t.gitconfig`);
    const answer = await checkNodeCheckout({ root, path: repo }, places);
    expect(answer).toMatchObject({ problem: expect.stringContaining("git's include.path") });
    expect(answer).toMatchObject({ problem: expect.stringContaining(path.join(repo, 'sub')) });
    // The same file named straight: taken.
    git(repo, 'config', 'include.path', path.join(trusted, 't.gitconfig'));
    expect(await checkNodeCheckout({ root, path: repo }, places)).toMatchObject({ path: repo });
  });

  it('.git/config as a link to a file in the checkout is refused', async () => {
    const repo = checkout();
    fs.renameSync(path.join(repo, '.git', 'config'), path.join(repo, 'config.tracked'));
    fs.symlinkSync(path.join(repo, 'config.tracked'), path.join(repo, '.git', 'config'));
    const answer = await checkNodeCheckout({ root, path: repo }, places);
    expect(answer).toMatchObject({ problem: expect.stringMatching(/configuration/) });
  });

  it('a setup probe that cannot answer refuses (fail closed)', async () => {
    const repo = checkout();
    const answer = await checkNodeCheckout(
      { root, path: repo },
      { ...places, gitSetup: async () => ({ state: 'unknown', reason: 'timed out' }) },
    );
    expect(answer).toMatchObject({ problem: expect.stringMatching(/timed out/) });
  });
});
