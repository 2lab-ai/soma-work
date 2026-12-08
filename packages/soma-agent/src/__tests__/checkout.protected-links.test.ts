/**
 * RN-9 (#1540, review K7') — the node's protected places (startup files, launch folders, logins) are judged by where they
 * lead too: an rc file linked into a dotfiles checkout makes that checkout refused at every spawn, naming the target; a
 * root inside where a login folder leads is refused; a root merely holding a target is not.
 */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { protectedLeftOf } from '@soma/remote-node/protected-places';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  checkNodeCheckout,
  MAX_PROTECTED_FOLDER_ENTRIES,
  type NodeCheckoutPlaces,
  PROTECTED_WALK_MS,
  protectedLinkTargets,
} from '../checkout';

let base: string;
let home: string;
let places: NodeCheckoutPlaces;
let root: string;
let dotfiles: string;
let other: string;

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, stdio: 'ignore' });

/** Whether the temporary volume tells `A` from `a`. */
function caseSensitive(): boolean {
  const probe = fs.mkdtempSync(path.join(os.tmpdir(), 'rn9-case-'));
  try {
    fs.writeFileSync(path.join(probe, 'A'), '');
    return !fs.existsSync(path.join(probe, 'a'));
  } finally {
    fs.rmSync(probe, { recursive: true, force: true });
  }
}

beforeAll(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rn9-protected-links-')));
  home = path.join(base, 'home');
  fs.mkdirSync(path.join(home, '.soma-agent'), { recursive: true });
  fs.mkdirSync(path.join(home, 'soma-work'), { recursive: true });
  places = { home, agentHome: path.join(home, '.soma-agent'), workRoot: path.join(home, 'soma-work') };
  root = path.join(home, 'src');
  dotfiles = path.join(root, 'dotfiles');
  other = path.join(root, 'other');
  for (const repo of [dotfiles, other]) {
    fs.mkdirSync(repo, { recursive: true });
    git(repo, 'init', '-q');
  }
  fs.mkdirSync(path.join(dotfiles, 'zsh'));
  fs.writeFileSync(path.join(dotfiles, 'zsh', 'zshrc'), '# rc\n');
  // The owner's shell rc file is a link into his dotfiles checkout.
  fs.symlinkSync(path.join(dotfiles, 'zsh', 'zshrc'), path.join(home, '.zshrc'));
  // A LaunchAgent plist linked in, not there yet (a turn could make it).
  fs.mkdirSync(path.join(home, 'Library', 'LaunchAgents'), { recursive: true });
  fs.symlinkSync(path.join(dotfiles, 'agents', 'x.plist'), path.join(home, 'Library', 'LaunchAgents', 'x.plist'));
});
afterAll(() => fs.rmSync(base, { recursive: true, force: true }));

describe("review K7' — where the protected places lead", () => {
  it('names the targets: an rc file link, and a link directly inside a launch folder (even one not there yet)', async () => {
    const { targets, unseen } = await protectedLinkTargets(home);
    expect(unseen).toEqual([]);
    expect(targets).toContain(path.join(dotfiles, 'zsh', 'zshrc'));
    expect(targets).toContain(path.join(dotfiles, 'agents', 'x.plist'));
    expect(targets.some((t) => t.startsWith(other))).toBe(false);
  });

  it('the dotfiles checkout is refused at the spawn, naming where the rc file leads; another checkout is taken', async () => {
    expect(await checkNodeCheckout({ root, path: dotfiles }, places)).toMatchObject({
      problem: expect.stringContaining(path.join(dotfiles, 'zsh', 'zshrc')),
    });
    expect(await checkNodeCheckout({ root, path: other }, places)).toMatchObject({ path: other });
  });

  // Review R3 R5 — startup reads subfolders too (fish `conf.d` and `functions`, shell `*.d` folders): links there are
  // followed, down to three levels; a folder too big (or a look too long) to walk is not fully seen and refuses.
  it('review R3 R5: a link in fish’s conf.d leads into a checkout — it is named and that checkout refused', async () => {
    const fishHome = path.join(base, 'home-fish');
    fs.mkdirSync(path.join(fishHome, '.soma-agent'), { recursive: true });
    const fishRoot = path.join(fishHome, 'src');
    const fishRepo = path.join(fishRoot, 'fishrc');
    fs.mkdirSync(path.join(fishRepo, 'conf'), { recursive: true });
    git(fishRepo, 'init', '-q');
    fs.writeFileSync(path.join(fishRepo, 'conf', 'x.fish'), '# conf\n');
    fs.mkdirSync(path.join(fishHome, '.config', 'fish', 'conf.d'), { recursive: true });
    fs.symlinkSync(path.join(fishRepo, 'conf', 'x.fish'), path.join(fishHome, '.config', 'fish', 'conf.d', 'x.fish'));
    const { targets, unseen } = await protectedLinkTargets(fishHome);
    expect(unseen).toEqual([]);
    expect(targets).toContain(path.join(fishRepo, 'conf', 'x.fish'));
    expect(
      await checkNodeCheckout(
        { root: fishRoot, path: fishRepo },
        { home: fishHome, agentHome: path.join(fishHome, '.soma-agent') },
      ),
    ).toMatchObject({ problem: expect.stringContaining(path.join(fishRepo, 'conf', 'x.fish')) });
  });

  // Review R4 L3 — a walked folder that is itself a link to a folder (fish's `conf.d` linked into a dotfiles folder) is
  // walked where it leads, within the same budget; a linked folder leading back is walked once.
  it('review R4 L3: fish’s conf.d linked to a folder elsewhere — its links are followed and the checkout they reach refused', async () => {
    const lHome = path.join(base, 'home-fish-linked');
    fs.mkdirSync(path.join(lHome, '.soma-agent'), { recursive: true });
    const lRoot = path.join(lHome, 'src');
    const lRepo = path.join(lRoot, 'target');
    fs.mkdirSync(lRepo, { recursive: true });
    git(lRepo, 'init', '-q');
    fs.writeFileSync(path.join(lRepo, 't.fish'), '# conf\n');
    const dots = path.join(base, 'dots-l3', 'conf.d');
    fs.mkdirSync(dots, { recursive: true });
    fs.symlinkSync(path.join(lRepo, 't.fish'), path.join(dots, 't.fish'));
    fs.mkdirSync(path.join(lHome, '.config', 'fish'), { recursive: true });
    fs.symlinkSync(dots, path.join(lHome, '.config', 'fish', 'conf.d'));
    const { targets, unseen } = await protectedLinkTargets(lHome);
    expect(unseen).toEqual([]);
    expect(targets).toContain(dots);
    expect(targets).toContain(path.join(lRepo, 't.fish'));
    expect(
      await checkNodeCheckout(
        { root: lRoot, path: lRepo },
        { home: lHome, agentHome: path.join(lHome, '.soma-agent') },
      ),
    ).toMatchObject({ problem: expect.stringContaining(path.join(lRepo, 't.fish')) });
  });

  // Review R5 M2 — every link on the way is where it leads through: a conf.d link that passes through a link inside a
  // checkout (a turn re-points it) and ends at a folder outside it makes that checkout refused, naming that link.
  it('review R5 M2: fish’s conf.d through a link in a checkout to a folder outside — the checkout is refused, naming the link', async () => {
    const mHome = path.join(base, 'home-fish-hop');
    fs.mkdirSync(path.join(mHome, '.soma-agent'), { recursive: true });
    const mRoot = path.join(mHome, 'src');
    const mRepo = path.join(mRoot, 'hop');
    fs.mkdirSync(mRepo, { recursive: true });
    git(mRepo, 'init', '-q');
    const trusted = path.join(base, 'trusted-m2', 'conf.d');
    fs.mkdirSync(trusted, { recursive: true });
    fs.writeFileSync(path.join(trusted, 'ok.fish'), '# conf\n');
    fs.symlinkSync(trusted, path.join(mRepo, 'l'));
    fs.mkdirSync(path.join(mHome, '.config', 'fish'), { recursive: true });
    fs.symlinkSync(path.join(mRepo, 'l'), path.join(mHome, '.config', 'fish', 'conf.d'));
    const { targets, unseen } = await protectedLinkTargets(mHome);
    expect(unseen).toEqual([]);
    expect(targets).toContain(trusted);
    expect(targets).toContain(path.join(mRepo, 'l'));
    expect(
      await checkNodeCheckout(
        { root: mRoot, path: mRepo },
        { home: mHome, agentHome: path.join(mHome, '.soma-agent') },
      ),
    ).toMatchObject({ problem: expect.stringContaining(path.join(mRepo, 'l')) });
  });

  it('review R5 M2: a relative link climbing out of the home is not a reason to refuse what is under the home', async () => {
    const sHome = path.join(base, 'home-stow');
    fs.mkdirSync(path.join(sHome, '.soma-agent'), { recursive: true });
    const dots = path.join(base, 'dots-stow');
    fs.mkdirSync(dots, { recursive: true });
    fs.writeFileSync(path.join(dots, 'zshrc'), '# rc\n');
    fs.symlinkSync('../dots-stow/zshrc', path.join(sHome, '.zshrc'));
    const sRoot = path.join(sHome, 'src');
    const sRepo = path.join(sRoot, 'r');
    fs.mkdirSync(sRepo, { recursive: true });
    git(sRepo, 'init', '-q');
    const { targets, unseen, left } = await protectedLinkTargets(sHome);
    expect(unseen).toEqual([]);
    expect(targets).toContain(path.join(dots, 'zshrc'));
    expect(targets).not.toContain(sHome);
    // Review R6 N1 — the home a `..` leaves is reported like any folder (nothing is dropped by its spelling); it lies
    // strictly inside no root or checkout, so it refuses none.
    expect(left).toContain(sHome);
    expect(
      await checkNodeCheckout(
        { root: sRoot, path: sRepo },
        { home: sHome, agentHome: path.join(sHome, '.soma-agent') },
      ),
    ).toMatchObject({ path: sRepo });
  });

  // Review R6 N2 — a folder a `..` leaves refuses only a root or checkout it lies strictly inside (a turn there swaps it
  // for a link); a root or checkout at or beneath it cannot replace it.
  it('review R6 N2: `.zshrc -> ~/src/../dotfiles/zshrc` refuses neither the root ~/src nor a checkout under it', async () => {
    const nHome = path.join(base, 'home-n2');
    fs.mkdirSync(path.join(nHome, '.soma-agent'), { recursive: true });
    fs.mkdirSync(path.join(nHome, 'dotfiles'), { recursive: true });
    fs.writeFileSync(path.join(nHome, 'dotfiles', 'zshrc'), '# rc\n');
    const nRoot = path.join(nHome, 'src');
    const nRepo = path.join(nRoot, 'project');
    fs.mkdirSync(nRepo, { recursive: true });
    git(nRepo, 'init', '-q');
    fs.symlinkSync(`${nRoot}/../dotfiles/zshrc`, path.join(nHome, '.zshrc'));
    const links = await protectedLinkTargets(nHome);
    expect(links.left).toContain(nRoot);
    expect(links.targets).not.toContain(nRoot);
    const nPlaces = { home: nHome, agentHome: path.join(nHome, '.soma-agent') };
    expect(await checkNodeCheckout({ root: nRoot, path: nRepo }, nPlaces)).toMatchObject({ path: nRepo });
    expect(await checkNodeCheckout({ root: nRepo, path: nRepo }, nPlaces)).toMatchObject({ path: nRepo });
  });

  it('review R6 N2: a folder a `..` leaves strictly inside a checkout or root refuses it, naming the folder', async () => {
    const nHome = path.join(base, 'home-n2-in');
    fs.mkdirSync(path.join(nHome, '.soma-agent'), { recursive: true });
    fs.mkdirSync(path.join(nHome, 'dotfiles'), { recursive: true });
    fs.writeFileSync(path.join(nHome, 'dotfiles', 'zshrc'), '# rc\n');
    const nRoot = path.join(nHome, 'src');
    const nRepo = path.join(nRoot, 'project');
    fs.mkdirSync(path.join(nRepo, 'sub'), { recursive: true });
    git(nRepo, 'init', '-q');
    // <project>/sub → <project> → <src> → <home>: through two folders a turn in <project> or <src> could swap.
    fs.symlinkSync(`${nRepo}/sub/../../../dotfiles/zshrc`, path.join(nHome, '.zshrc'));
    const nPlaces = { home: nHome, agentHome: path.join(nHome, '.soma-agent') };
    expect(await checkNodeCheckout({ root: nRepo, path: nRepo }, nPlaces)).toMatchObject({
      problem: expect.stringContaining(path.join(nRepo, 'sub')),
    });
    expect(await checkNodeCheckout({ root: nRoot, path: nRepo }, nPlaces)).toMatchObject({
      problem: expect.stringContaining(nRepo),
    });
  });

  // Review R6 N1 — on a case-sensitive volume `users/alex` is not the home `Users/alex`: a folder a `..` leaves there is
  // reported and refuses the checkout it lies in. (Run where the temporary volume is case-sensitive; the judgement of the
  // same layout is checked everywhere.)
  it('review R6 N1: a folder spelled like the home in another case is no home — it refuses the checkout it lies in', () => {
    expect(protectedLeftOf('/Volumes/C/users', ['/Volumes/C/users/alex'])).toBe('/Volumes/C/users/alex');
    expect(protectedLeftOf('/Volumes/C/users', ['/Volumes/C/Users/alex'])).toBeUndefined();
  });

  it.runIf(caseSensitive())('review R6 N1: on a case-sensitive volume, the layout itself', async () => {
    const volume = path.join(base, 'cs');
    const csHome = path.join(volume, 'Users', 'alex');
    const csRepo = path.join(volume, 'users');
    fs.mkdirSync(path.join(csHome, '.soma-agent'), { recursive: true });
    fs.mkdirSync(path.join(csRepo, 'alex'), { recursive: true });
    fs.mkdirSync(path.join(volume, 'dots'), { recursive: true });
    fs.writeFileSync(path.join(volume, 'dots', 'zshrc'), '# rc\n');
    fs.symlinkSync(`${csRepo}/alex/../../dots/zshrc`, path.join(csHome, '.zshrc'));
    const { left } = await protectedLinkTargets(csHome);
    expect(left).toContain(path.join(csRepo, 'alex'));
    expect(protectedLeftOf(csRepo, left)).toBeDefined();
  });

  it('review R4 L3: a linked folder leading back up is walked once — the place is fully seen', async () => {
    const cHome = path.join(base, 'home-fish-cycle');
    fs.mkdirSync(path.join(cHome, '.soma-agent'), { recursive: true });
    const confD = path.join(cHome, '.config', 'fish', 'conf.d');
    fs.mkdirSync(confD, { recursive: true });
    fs.symlinkSync('..', path.join(confD, 'up'));
    fs.symlinkSync(confD, path.join(confD, 'self'));
    const { targets, unseen } = await protectedLinkTargets(cHome);
    expect(unseen).toEqual([]);
    expect(targets).toContain(path.join(cHome, '.config', 'fish'));
  });

  it('review R3 R5: a protected folder too big, or a look too long, is not fully seen — every checkout refused, naming it', async () => {
    const bigHome = path.join(base, 'home-big');
    fs.mkdirSync(path.join(bigHome, '.soma-agent'), { recursive: true });
    const functions = path.join(bigHome, '.config', 'fish', 'functions');
    fs.mkdirSync(functions, { recursive: true });
    for (let i = 0; i <= MAX_PROTECTED_FOLDER_ENTRIES; i += 1) fs.writeFileSync(path.join(functions, `f${i}.fish`), '');
    expect((await protectedLinkTargets(bigHome)).unseen).toEqual([path.join(bigHome, '.config', 'fish')]);
    const bigRoot = path.join(bigHome, 'src');
    const bigRepo = path.join(bigRoot, 'r');
    fs.mkdirSync(bigRepo, { recursive: true });
    git(bigRepo, 'init', '-q');
    expect(
      await checkNodeCheckout(
        { root: bigRoot, path: bigRepo },
        { home: bigHome, agentHome: path.join(bigHome, '.soma-agent') },
      ),
    ).toMatchObject({ problem: expect.stringContaining(path.join(bigHome, '.config', 'fish')) });
    // A clock past the limit at every look: the place being walked is not fully seen.
    let t = 0;
    const late = await protectedLinkTargets(home, {
      now: () => {
        t += 2 * PROTECTED_WALK_MS;
        return t;
      },
    });
    expect(late.unseen).toContain(path.join(home, 'Library', 'LaunchAgents'));
  });

  it('a root inside where a protected place leads is refused', async () => {
    const keys = path.join(base, 'keys-repo');
    fs.mkdirSync(keys);
    git(keys, 'init', '-q');
    const linkedHome = path.join(base, 'home2');
    fs.mkdirSync(path.join(linkedHome, '.soma-agent'), { recursive: true });
    fs.symlinkSync(base, path.join(linkedHome, '.gnupg'));
    const answer = await checkNodeCheckout(
      { root: keys, path: keys },
      { home: linkedHome, agentHome: path.join(linkedHome, '.soma-agent') },
    );
    expect(answer).toMatchObject({ problem: expect.stringMatching(/allowed root lies in/) });
  });
});
