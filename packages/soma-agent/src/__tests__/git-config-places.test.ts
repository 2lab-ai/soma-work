/**
 * RN-9 (#1540, review R3 R3) — the first word of a configured shell command, as the shell reads it: one plain program,
 * or why not for certain (then the checkout is refused, naming the key).
 */
import { describe, expect, it } from 'vitest';
import { firstWord, parseGitConfigList, programPlaces } from '../git-config-places';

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
