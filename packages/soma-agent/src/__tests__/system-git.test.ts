/**
 * Review R1 of #1611 (F3) — the git a node reads checkouts with comes from the system folders, first first, and only
 * when its real path stays inside its own root: a link out of it (to a folder a turn may write) is not taken.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SYSTEM_GIT_CANDIDATES, systemGit } from '../system-git';

let root: string;
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'system-git-')));
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

function program(at: string): string {
  fs.mkdirSync(path.dirname(at), { recursive: true });
  fs.writeFileSync(at, '#!/bin/sh\n', { mode: 0o755 });
  return at;
}

describe('systemGit', () => {
  it('Homebrew’s first, then /usr/local, then Apple’s', () => {
    expect(SYSTEM_GIT_CANDIDATES.map(([p]) => p)).toEqual([
      '/opt/homebrew/bin/git',
      '/usr/local/bin/git',
      '/usr/bin/git',
    ]);
  });

  it('takes the first that is an executable file inside its root — a link within the root (a Cellar) is fine', () => {
    const brew = path.join(root, 'brew');
    const cellar = program(path.join(brew, 'Cellar', 'git', '2.0', 'bin', 'git'));
    fs.mkdirSync(path.join(brew, 'bin'));
    fs.symlinkSync(cellar, path.join(brew, 'bin', 'git'));
    const apple = program(path.join(root, 'usr', 'bin', 'git'));
    expect(
      systemGit([
        [path.join(brew, 'bin', 'git'), brew],
        [apple, path.join(root, 'usr', 'bin')],
      ]),
    ).toBe(cellar);
  });

  it('skips one that is missing, not executable, or a link out of its root (where a turn may write)', () => {
    const brew = path.join(root, 'brew');
    fs.mkdirSync(path.join(brew, 'bin'), { recursive: true });
    const planted = program(path.join(root, 'work', 'card-1', 'git'));
    fs.symlinkSync(planted, path.join(brew, 'bin', 'git'));
    const local = path.join(root, 'local');
    fs.mkdirSync(path.join(local, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(local, 'bin', 'git'), 'not executable', { mode: 0o644 });
    const apple = program(path.join(root, 'usr', 'bin', 'git'));
    const candidates: Array<[string, string]> = [
      [path.join(root, 'none', 'bin', 'git'), path.join(root, 'none')],
      [path.join(brew, 'bin', 'git'), brew],
      [path.join(local, 'bin', 'git'), local],
      [apple, path.join(root, 'usr', 'bin')],
    ];
    expect(systemGit(candidates)).toBe(apple);
    expect(systemGit(candidates.slice(0, 3))).toBeUndefined();
  });
});
