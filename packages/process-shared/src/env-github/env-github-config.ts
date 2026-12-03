/**
 * The one check of an environment's `github` section (.prd/44 §1.3), for every tool that acts with its token: server-tools
 * `gh_pr` · `gh_read` and the dev-tools `gh` account path. `entry` is the server's config entry with its `$secret`s
 * already resolved; the section is refused here, never half used.
 */

import type { EnvGithubConfig } from './env-github.js';

/** The `github` section of server `name`, or an `Error` that says what is wrong with it. */
export function loadEnvGithub(name: string, entry: unknown): EnvGithubConfig {
  const github = (entry as { github?: EnvGithubConfig } | null | undefined)?.github;
  if (!github || typeof github.token !== 'string' || !Array.isArray(github.repos)) {
    throw new Error(`Server ${name} has no github section (token and repos)`);
  }
  // A string where a list belongs would match by substring (`"bot"` in `"renovate[bot]"`): refuse the section.
  const isList = (v: unknown) => v === undefined || (Array.isArray(v) && v.every((x) => typeof x === 'string'));
  for (const key of ['approveWhen', 'mergeWhen'] as const) {
    const when = github[key] as Record<string, unknown> | null | undefined;
    if (when === undefined) continue;
    // `null` is not "no conditions": the key is there, malformed (and `null.authors` would throw a bare TypeError).
    if (when === null) throw new Error(`Server ${name}: github.${key} must be an object`);
    for (const field of ['authors', 'bases']) {
      if (typeof when !== 'object' || !isList(when[field])) {
        throw new Error(`Server ${name}: github.${key}.${field} must be a list`);
      }
    }
  }
  if (!isList(github.repos) || !isList(github.mergeMethods) || !isList(github.requiredChecks)) {
    throw new Error(`Server ${name}: github.repos, github.mergeMethods and github.requiredChecks must be lists`);
  }
  // trinity R6 (astra): the branches a commit must be on before gh_read hands out its content by SHA.
  const refName = /^(?!.*\.\.)[A-Za-z0-9._/-]+$/;
  if (
    github.readRefs !== undefined &&
    !(
      Array.isArray(github.readRefs) &&
      github.readRefs.length > 0 &&
      github.readRefs.every((r) => typeof r === 'string' && refName.test(r))
    )
  ) {
    throw new Error(`Server ${name}: github.readRefs must be a list of branch names`);
  }
  return github;
}
