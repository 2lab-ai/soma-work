import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  checkRules,
  GithubAccountError,
  githubSection,
  removeGithubAccount,
  setGithubAccount,
} from '../github-accounts';

/**
 * The GitHub account section writer (dev-tools `gh` `account`): one key of `server-tools` rewritten, and never over an
 * edit someone made between the read and the write — the permission map's compare-and-write, tested on its own here.
 */

const CONFIG = {
  'server-tools': {
    permission: { db_query: 'read' },
    reviewer: {
      github: {
        token: { $secret: 'github-reviewer' },
        repos: ['octo/app'],
        approveWhen: { authors: [], bases: ['main'] },
      },
    },
  },
};

describe('github-accounts — the config write', () => {
  let root: string;
  let configFile: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'github-accounts-'));
    configFile = path.join(root, 'config.json');
    fs.writeFileSync(configFile, `${JSON.stringify(CONFIG, null, 2)}\n`);
  });
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  const section = () =>
    githubSection('other', checkRules({ repos: ['octo/lib'], approveBases: ['main'] }), 'github-other');

  it('a file someone changed between the read and the write is left as they wrote it (409) — set', () => {
    const theirs = `${JSON.stringify({ 'server-tools': { permission: { logs: 'read' } } }, null, 2)}\n`;
    let thrown: unknown;
    try {
      setGithubAccount(
        configFile,
        'other',
        section(),
        { replace: false },
        { beforeWrite: () => fs.writeFileSync(configFile, theirs) },
      );
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(GithubAccountError);
    expect((thrown as GithubAccountError).statusCode).toBe(409);
    expect(fs.readFileSync(configFile, 'utf-8')).toBe(theirs);
  });

  it('a file someone changed between the read and the write is left as they wrote it (409) — remove', () => {
    const theirs = `${JSON.stringify({ ...CONFIG, extra: true }, null, 2)}\n`;
    expect(() =>
      removeGithubAccount(configFile, 'reviewer', { beforeWrite: () => fs.writeFileSync(configFile, theirs) }),
    ).toThrow(GithubAccountError);
    expect(fs.readFileSync(configFile, 'utf-8')).toBe(theirs);
  });

  it('without a concurrent edit, only server-tools.<name> changes', () => {
    expect(setGithubAccount(configFile, 'other', section(), { replace: false })).toEqual({ created: true });
    const after = JSON.parse(fs.readFileSync(configFile, 'utf-8'));
    expect(after['server-tools'].permission).toEqual(CONFIG['server-tools'].permission);
    expect(after['server-tools'].reviewer).toEqual(CONFIG['server-tools'].reviewer);
    expect(after['server-tools'].other.github.token).toEqual({ $secret: 'github-other' });
    expect(removeGithubAccount(configFile, 'other').tokenSecret).toBe('github-other');
    expect(JSON.parse(fs.readFileSync(configFile, 'utf-8'))).toEqual(CONFIG);
  });

  it('a required check keeps its spaces and commas; a login or branch with a space, a check with a line break is refused', () => {
    expect(
      checkRules({
        repos: ['octo/app'],
        approveBases: ['release,1'],
        requiredChecks: [' Build and test ', 'test (ubuntu-latest, 22)'],
      }),
    ).toMatchObject({ approveBases: ['release,1'], requiredChecks: ['Build and test', 'test (ubuntu-latest, 22)'] });
    expect(() => checkRules({ repos: ['octo/app'], approveBases: ['main dev'] })).toThrow(GithubAccountError);
    expect(() => checkRules({ repos: ['octo/app'], approveBases: ['main'], requiredChecks: ['a\nb'] })).toThrow(
      GithubAccountError,
    );
  });

  it('a name the section does not own is a new account, not an inherited property', () => {
    for (const name of ['constructor', 'toString', 'hasOwnProperty']) {
      expect(setGithubAccount(configFile, name, section(), { replace: false })).toEqual({ created: true });
    }
    expect(() => removeGithubAccount(configFile, 'valueOf')).toThrow(GithubAccountError);
  });
});
