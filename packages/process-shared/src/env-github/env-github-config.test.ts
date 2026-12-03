/**
 * The one loader of an environment's `github` section (.prd/44 §1.3): server-tools `gh_pr` · `gh_read` and the dev-tools
 * `gh` account path check a section the same way and refuse it with the same words.
 */

import { describe, expect, it } from 'vitest';
import { loadEnvGithub } from './env-github-config.js';

const section = (over: Record<string, unknown> = {}) => ({
  token: 'tok-resolved',
  repos: ['acme/app'],
  approveWhen: { authors: ['soma-bot[bot]'], bases: ['develop'] },
  mergeWhen: { authors: ['soma-bot[bot]'], bases: ['develop'] },
  mergeMethods: ['squash'],
  requiredChecks: ['ci'],
  ...over,
});

describe('loadEnvGithub', () => {
  it('returns the section itself when it holds', () => {
    const github = section({ readRefs: ['main', 'release/1.x'] });
    expect(loadEnvGithub('staging', { ssh: { host: 'x' }, github })).toBe(github);
    expect(loadEnvGithub('staging', { github: { token: 't', repos: [] } })).toEqual({ token: 't', repos: [] });
  });

  it('a server without a section, a token or a repos list has no github section', () => {
    for (const entry of [
      undefined,
      null,
      'x',
      {},
      { github: null },
      { github: section({ token: { $secret: 'gh' } }) },
      { github: section({ repos: 'acme/app' }) },
    ]) {
      expect(() => loadEnvGithub('staging', entry)).toThrow('Server staging has no github section (token and repos)');
    }
  });

  it('a string where a condition list belongs is refused: it would match by substring', () => {
    expect(() =>
      loadEnvGithub('staging', { github: section({ approveWhen: { authors: 'soma-bot[bot]', bases: ['develop'] } }) }),
    ).toThrow('Server staging: github.approveWhen.authors must be a list');
    expect(() =>
      loadEnvGithub('staging', { github: section({ mergeWhen: { authors: ['soma-bot[bot]'], bases: 'develop' } }) }),
    ).toThrow('Server staging: github.mergeWhen.bases must be a list');
    expect(() => loadEnvGithub('staging', { github: section({ approveWhen: 'always' }) })).toThrow(
      'Server staging: github.approveWhen.authors must be a list',
    );
    expect(() => loadEnvGithub('staging', { github: section({ approveWhen: { authors: [1] } }) })).toThrow(
      'Server staging: github.approveWhen.authors must be a list',
    );
  });

  it('repos, mergeMethods and requiredChecks must be lists of strings', () => {
    for (const over of [{ repos: ['acme/app', 7] }, { mergeMethods: 'squash' }, { requiredChecks: 'ci' }]) {
      expect(() => loadEnvGithub('staging', { github: section(over) })).toThrow(
        'Server staging: github.repos, github.mergeMethods and github.requiredChecks must be lists',
      );
    }
  });

  it('readRefs, when set, is a non-empty list of branch names', () => {
    for (const readRefs of [[], 'main', ['a..b'], ['main', 3], ['with space']]) {
      expect(() => loadEnvGithub('staging', { github: section({ readRefs }) })).toThrow(
        'Server staging: github.readRefs must be a list of branch names',
      );
    }
  });
});
