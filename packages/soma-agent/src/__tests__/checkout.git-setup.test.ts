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
