/**
 * RN-9 (#1540, review R3 R3) — the first word of a configured shell command, as the shell reads it: one plain program,
 * or why not for certain (then the checkout is refused, naming the key).
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { firstWord, parseGitConfigList, placesOf, programPlaces } from '../git-config-places';

describe('review R3 R3 — the program a configured command runs', () => {
  it.each([
    ['less -R', 'less'],
    ['  git-lfs clean -- %f', 'git-lfs'],
    ['"/Applications/Sublime Text.app/bin/subl" -w', '/Applications/Sublime Text.app/bin/subl'],
    ["'/opt/x y/tool'", '/opt/x y/tool'],
    ['/usr/bin/vim', '/usr/bin/vim'],
  ])('%j runs %j', (command, word) => {
    expect(firstWord(command)).toMatchObject({ word });
  });

  it.each([
    'a; b',
    'a && b',
    'a | b',
    'x $(y)',
    'x `y`',
    'x > y',
    'f() { :; }; f',
    '$EDITOR',
    'FOO=1 tool',
    '"$HOME/bin/x"',
    '"unclosed',
    '',
  ])('%j has no certain program', (command) => {
    expect(firstWord(command)).toHaveProperty('unsure');
  });

  it('a plain pipeline places each program; a quoted or nested one is not certain', () => {
    const entries = parseGitConfigList(
      'file:.git/config\0core.pager\ncat | /usr/bin/less -R\0file:.git/config\0pager.log\ncat | sh -c "x"\0',
    );
    const [pager, log] = programPlaces(entries, { cwd: '/n/repo', pathEnv: '/bin:/usr/bin' });
    expect(pager).toMatchObject({
      key: 'core.pager',
      places: expect.arrayContaining([expect.stringMatching(/\/less$/)]),
    });
    expect(log).toEqual({ key: 'pager.log', unsure: 'it is more than one plain command' });
  });

  it('a launcher, an interpreter and a valueless key: unsure, unsure, nothing to run', () => {
    const entries = parseGitConfigList(
      'file:.git/config\0core.editor\nenv EDITOR=x vi\0file:.git/config\0alias.t\n!python3 t.py\0file:.git/config\0pager.log\0',
    );
    expect(programPlaces(entries, { cwd: '/n/repo', pathEnv: '/usr/bin' })).toEqual([
      { key: 'core.editor', unsure: 'its env runs what its arguments name' },
      { key: 'alias.t', unsure: 'its python3 runs what its arguments name' },
    ]);
  });
});

// Review R4 L1 · L2 — a path is placed as the system resolves it, name by name: where it lands (a file not made yet:
// where it would be made) first, then each link on its way and each folder a `..` leaves (review R5 M1), a `..` applied
// where the link before it leads.
describe('review R4 L1 · L2 — placed as the system resolves it', () => {
  let base: string;
  let a: string;
  let b: string;
  let c: string;
  beforeAll(() => {
    base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rn9-places-')));
    [a, b, c] = ['a', 'b', 'c'].map((name) => path.join(base, name));
    for (const folder of [a, b, path.join(c, 'sub')]) fs.mkdirSync(folder, { recursive: true });
  });
  afterAll(() => fs.rmSync(base, { recursive: true, force: true }));

  it('L1: a chain of links to a file not made yet — each link, and where the file would be made', () => {
    fs.symlinkSync(path.join(b, 'hop'), path.join(a, 'inc'));
    fs.symlinkSync(path.join(c, 'later'), path.join(b, 'hop'));
    expect(placesOf(path.join(a, 'inc'))).toEqual({
      places: [path.join(c, 'later'), path.join(a, 'inc'), path.join(b, 'hop')],
    });
    // A relative link is taken from the folder it is in (and its `..` leaves that folder).
    fs.symlinkSync('../c/later2', path.join(a, 'rel'));
    expect(placesOf(path.join(a, 'rel'))).toEqual({ places: [path.join(c, 'later2'), path.join(a, 'rel'), a] });
  });

  it('L2: a `..` after a linked folder is applied where the link leads', () => {
    fs.symlinkSync(path.join(c, 'sub'), path.join(a, 'into'));
    // Review R5 M1 — with the folder the `..` leaves (swapped for a link, it would lead elsewhere).
    expect(placesOf(`${a}/into/../x`)).toEqual({
      places: [path.join(c, 'x'), path.join(a, 'into'), path.join(c, 'sub')],
    });
  });

  it('review R5 M1: each folder a `..` leaves is a place, a plain folder too', () => {
    expect(placesOf(`${c}/sub/../x`)).toEqual({ places: [path.join(c, 'x'), path.join(c, 'sub')] });
    expect(placesOf(`${c}/sub/../../c/y`)).toEqual({ places: [path.join(c, 'y'), path.join(c, 'sub'), c] });
  });

  it('a `..` after a name not there, or a link loop: not placed for certain', () => {
    expect(placesOf(`${a}/missing/../x`)).toHaveProperty('unsure');
    fs.symlinkSync(path.join(a, 'loop'), path.join(a, 'loop'));
    expect(placesOf(path.join(a, 'loop'))).toHaveProperty('unsure');
  });
});
