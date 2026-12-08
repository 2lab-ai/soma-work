/**
 * RN-9 (#1540, review K7') — the node's protected places (startup files, launch folders, logins) are judged by where they
 * lead too: an rc file linked into a dotfiles checkout makes that checkout refused at every spawn, naming the target; a
 * root inside where a login folder leads is refused; a root merely holding a target is not.
 */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { checkNodeCheckout, type NodeCheckoutPlaces, protectedLinkTargets } from '../checkout';

let base: string;
let home: string;
let places: NodeCheckoutPlaces;
let root: string;
let dotfiles: string;
let other: string;

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, stdio: 'ignore' });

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
    const targets = await protectedLinkTargets(home);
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
