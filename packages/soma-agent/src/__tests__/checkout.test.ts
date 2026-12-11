/**
 * RN-9 (#1540, D6) — the node's own check of a card's chosen checkout, at every spawn, on its disk (never a check made
 * earlier, never the main side's): the allowed root is its own real path and none of the places a turn must not work in
 * (`/`, the home or above it, the agent's home — above, at or inside it — or anything overlapping the work root); the
 * checkout lies in that root, its real path is itself (no link on its way from the root), and it is the top of a git
 * checkout whose git folder is its own (`/usr/bin/git`, the RN-5 probe, async with a timeout).
 */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { checkNodeCheckout, type NodeCheckoutPlaces } from '../checkout';

let base: string;
let places: NodeCheckoutPlaces;
let root: string;
let repo: string;

const git = (...args: string[]) => execFileSync('git', args, { stdio: 'ignore' });

beforeAll(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rn9-checkout-')));
  const home = path.join(base, 'home');
  fs.mkdirSync(path.join(home, '.soma-agent'), { recursive: true });
  fs.mkdirSync(path.join(home, 'soma-work'), { recursive: true });
  places = {
    home,
    agentHome: path.join(home, '.soma-agent'),
    workRoot: path.join(home, 'soma-work'),
  };
  root = path.join(home, 'src');
  repo = path.join(root, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  git('init', '-q', repo);
});
afterAll(() => fs.rmSync(base, { recursive: true, force: true }));

describe('RN-9 — the node checks a chosen checkout on its own disk', () => {
  it('takes the top of a git checkout inside an allowed root: its real path', async () => {
    expect(await checkNodeCheckout({ root, path: repo }, places)).toMatchObject({ path: repo });
  });

  it('takes the allowed root itself when it is the checkout', async () => {
    expect(await checkNodeCheckout({ root: repo, path: repo }, places)).toMatchObject({ path: repo });
  });

  it('refuses a checkout reached through a link inside the root (a link on its way)', async () => {
    const linked = path.join(root, 'via');
    fs.symlinkSync(repo, linked);
    const answer = await checkNodeCheckout({ root, path: linked }, places);
    expect(answer).toMatchObject({ problem: expect.stringMatching(/link/) });
  });

  it('refuses a link out of the root, however it is spelled', async () => {
    const outside = path.join(base, 'outside-repo');
    fs.mkdirSync(outside);
    git('init', '-q', outside);
    const out = path.join(root, 'out');
    fs.symlinkSync(outside, out);
    expect(await checkNodeCheckout({ root, path: out }, places)).toMatchObject({ problem: expect.any(String) });
  });

  it('refuses a checkout under a step that is a link', async () => {
    const realDir = path.join(root, 'real-dir');
    fs.mkdirSync(path.join(realDir, 'r2'), { recursive: true });
    git('init', '-q', path.join(realDir, 'r2'));
    fs.symlinkSync(realDir, path.join(root, 'link-dir'));
    const answer = await checkNodeCheckout({ root, path: path.join(root, 'link-dir', 'r2') }, places);
    expect(answer).toMatchObject({ problem: expect.stringMatching(/link/) });
  });

  it('refuses a root that is a link, or that a link leads to', async () => {
    const alias = path.join(places.home, 'alias');
    fs.symlinkSync(root, alias);
    expect(await checkNodeCheckout({ root: alias, path: path.join(alias, 'repo') }, places)).toMatchObject({
      problem: expect.stringMatching(/root/),
    });
  });

  it('refuses a folder that is no git checkout, and one below a checkout’s top', async () => {
    const plain = path.join(root, 'plain');
    fs.mkdirSync(plain);
    expect(await checkNodeCheckout({ root, path: plain }, places)).toMatchObject({
      problem: expect.stringMatching(/git/),
    });
    const sub = path.join(repo, 'sub');
    fs.mkdirSync(sub);
    expect(await checkNodeCheckout({ root, path: sub }, places)).toMatchObject({
      problem: expect.stringMatching(/top/),
    });
  });

  it('refuses a linked worktree: its git folder lies outside it', async () => {
    const withCommit = path.join(root, 'main-repo');
    fs.mkdirSync(withCommit);
    git('init', '-q', withCommit);
    git('-C', withCommit, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'x');
    const tree = path.join(root, 'tree');
    git('-C', withCommit, 'worktree', 'add', '-q', tree);
    expect(await checkNodeCheckout({ root, path: tree }, places)).toMatchObject({
      problem: expect.stringMatching(/git folder/),
    });
  });

  it('refuses a missing folder and a file', async () => {
    expect(await checkNodeCheckout({ root, path: path.join(root, 'nope') }, places)).toMatchObject({
      problem: expect.any(String),
    });
    fs.writeFileSync(path.join(root, 'file'), 'x');
    expect(await checkNodeCheckout({ root, path: path.join(root, 'file') }, places)).toMatchObject({
      problem: expect.any(String),
    });
  });

  it.each([
    ['the home', () => places.home],
    ['above the home', () => path.dirname(places.home)],
    ['the agent home', () => places.agentHome],
    ['inside the agent home', () => path.join(places.agentHome, 'plugins')],
    ['the work root', () => places.workRoot as string],
    ['inside the work root', () => path.join(places.workRoot as string, 'card')],
  ])('refuses a root at %s', async (_what, rootOf) => {
    const at = rootOf();
    fs.mkdirSync(at, { recursive: true });
    expect(await checkNodeCheckout({ root: at, path: at }, places)).toMatchObject({ problem: expect.any(String) });
  });

  it.each([
    ['the login keys folder', '.ssh'],
    ['a folder holding the gh login', '.config'],
    ['a folder holding LaunchAgents', 'Library'],
    ['a folder inside LaunchAgents', 'Library/LaunchAgents/x'],
  ])('review K7: refuses a root at %s of the home (a place the node runs or trusts outside the sandbox)', async (_what, rel) => {
    const at = path.join(places.home as string, rel);
    fs.mkdirSync(at, { recursive: true });
    expect(await checkNodeCheckout({ root: at, path: at }, places)).toMatchObject({
      problem: expect.stringMatching(/startup|credential|protected/),
    });
  });

  it('refuses a root that holds the work root', async () => {
    const holder = path.join(base, 'holder');
    fs.mkdirSync(path.join(holder, 'work'), { recursive: true });
    const r = path.join(holder, 'r');
    fs.mkdirSync(r);
    git('init', '-q', r);
    const answer = await checkNodeCheckout(
      { root: holder, path: r },
      { ...places, workRoot: path.join(holder, 'work') },
    );
    expect(answer).toMatchObject({ problem: expect.stringMatching(/work root/) });
  });

  it('review P3-1 · R3 R6: answers the folder it checked and its .git by what they are (device, inode)', async () => {
    const answer = await checkNodeCheckout({ root, path: repo }, places);
    const stat = fs.lstatSync(repo);
    const dotGit = fs.lstatSync(path.join(repo, '.git'));
    expect(answer).toEqual({ path: repo, dev: stat.dev, ino: stat.ino, gitDev: dotGit.dev, gitIno: dotGit.ino });
  });

  // Review R3 R6 — a `.git` put in place of the checked one (a copy: another folder, the same content) while git looks
  // is not the one the answer is about.
  it('review R3 R6: the checkout’s .git replaced by another folder while git looks at it is refused', async () => {
    const swapped = path.join(root, 'git-swapped');
    fs.mkdirSync(swapped);
    git('init', '-q', swapped);
    const dotGit = path.join(swapped, '.git');
    const answer = await checkNodeCheckout(
      { root, path: swapped },
      {
        ...places,
        git: async (cwd) => {
          fs.renameSync(dotGit, `${dotGit}.moved`);
          fs.cpSync(`${dotGit}.moved`, dotGit, { recursive: true });
          return { repository: 'yes', top: cwd, common: `${cwd}/.git` };
        },
      },
    );
    expect(answer).toMatchObject({ problem: expect.stringMatching(/\.git changed/) });
  });

  it('review P3-1: the checkout replaced by another real folder while git looks at it is refused', async () => {
    const swapped = path.join(root, 'swapped');
    fs.mkdirSync(swapped);
    git('init', '-q', swapped);
    const answer = await checkNodeCheckout(
      { root, path: swapped },
      {
        ...places,
        git: async (cwd) => {
          fs.renameSync(swapped, `${swapped}.moved`);
          fs.mkdirSync(swapped);
          return { repository: 'yes', top: cwd, common: `${cwd}/.git` };
        },
      },
    );
    expect(answer).toMatchObject({ problem: expect.stringMatching(/changed/) });
  });

  it('a git probe that does not answer in time refuses (fail closed)', async () => {
    const answer = await checkNodeCheckout(
      { root, path: repo },
      { ...places, git: () => Promise.resolve({ repository: 'unknown', reason: 'timed out' }) },
    );
    expect(answer).toMatchObject({ problem: expect.stringMatching(/git/) });
  });

  it('refuses a malformed checkout outright', async () => {
    expect(await checkNodeCheckout({ root: '/', path: '/x' }, places)).toMatchObject({ problem: expect.any(String) });
    expect(await checkNodeCheckout({ root, path: `${root}/../x` }, places)).toMatchObject({
      problem: expect.any(String),
    });
  });
});
