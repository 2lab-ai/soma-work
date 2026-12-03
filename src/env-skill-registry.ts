/**
 * Environment skills — the skills of the deploy-time environment plugins.
 *
 * The fleet deploy installs a host's environment plugin (`src/deploy/apply-env-plugins.ts`) and
 * marks it in `config.json` `plugin.envPlugins`. Such a plugin carries the host's environment
 * values and policy (post-deploy QA targets, tracker states, test accounts, …), so its skills run
 * for a non-admin only on an admin's grant:
 *
 *   - the decision is step 6b of `evaluateToolPolicy` (the model's `Skill` tool), fed by
 *     {@link checkEnvSkillPermission}, and the same check in `SkillForceHandler` (`$plugin:skill`);
 *     an environment plugin's MCP tools are step 6d ({@link checkEnvPluginMcpAccess}): they run on
 *     the grant of any of that plugin's skills;
 *   - grants live in the single skill-grant store under `ENV_SKILL_GRANT_OWNER`
 *     (`user-skill-grants-store.ts`);
 *   - the ask is `requestEnvSkillPermission` (`slack/env-skill-permission-request.ts`) and the
 *     admins' answer `EnvSkillPermissionActionHandler`.
 *
 * Admins never reach this check: the policy and the force handler exempt them first.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { CONFIG_FILE, PLUGINS_DIR } from './env-paths';
import { envToolScope } from './env-tool-scope';
import {
  type Environment,
  environmentLabel,
  environmentOfServer,
  environmentOfSkill,
  environmentsOfPlugin,
  loadEnvironments,
} from './env-users';
import { Logger } from './logger';
import { isSafePathSegment } from './path-utils';
import { parsePluginRef } from './plugin/config-parser';
import {
  ENV_SKILL_GRANT_OWNER,
  type GrantScope,
  isEnvironmentToolUseAllowed,
  isEnvPluginUseAllowed,
  isEnvSkillUseAllowed,
  loadGrants,
} from './user-skill-grants-store';

const logger = new Logger('EnvSkillRegistry');

/**
 * The deny reason of a non-admin `Skill` call whose `skill` input is missing or not a string on a
 * host with environment plugins: it cannot be told apart from an environment skill, so it is denied
 * (fail closed). No admin is asked — there is no skill to name.
 */
export const ENV_SKILL_UNNAMED = '(no skill name)';

/** Which plugins are environment plugins, and where their skill files live. */
export interface EnvSkillRegistry {
  /** Plugin names (`name` of `name@marketplace`) from `plugin.envPlugins`. */
  pluginNames: ReadonlySet<string>;
  /** `PLUGINS_DIR` — `<pluginsDir>/<plugin>/skills/<skill>/SKILL.md`. */
  pluginsDir: string;
  /** The environments of `config.json` (env-access WU4, `env-users.ts`); none when absent. */
  environments?: readonly Environment[];
}

/**
 * The registry of this host: the plugin manager's `plugin.envPlugins`, or — when there is no plugin
 * manager (it failed to start) — the same list read from `config.json`, so a missing manager never
 * opens the gate while the plugin files still sit in `PLUGINS_DIR`.
 */
export function envSkillRegistry(
  pluginManager: { getEnvPluginNames(): ReadonlySet<string> } | undefined,
  pluginsDir: string = PLUGINS_DIR,
  configFile?: string,
): EnvSkillRegistry {
  const file = configFile ?? configPath();
  const pluginNames = pluginManager ? pluginManager.getEnvPluginNames() : envPluginNamesFromConfig(file);
  return { pluginNames, pluginsDir, environments: loadEnvironments(file) };
}

/** `CONFIG_FILE`, or '' when this process has none (an embedding that resolves no config path). */
function configPath(): string {
  try {
    return CONFIG_FILE ?? '';
  } catch {
    return '';
  }
}

/** `plugin.envPlugins` of `configFile`, as plugin names; empty when there is none. */
export function envPluginNamesFromConfig(configFile: string): ReadonlySet<string> {
  const names = new Set<string>();
  if (!configFile || !fs.existsSync(configFile)) return names;
  try {
    const raw = JSON.parse(fs.readFileSync(configFile, 'utf-8')) as { plugin?: { envPlugins?: unknown } };
    const refs = raw?.plugin?.envPlugins;
    if (Array.isArray(refs)) {
      for (const ref of refs) {
        const parsed = typeof ref === 'string' ? parsePluginRef(ref) : null;
        if (parsed) names.add(parsed.pluginName);
      }
    }
  } catch (error) {
    logger.warn('config.json unreadable while resolving environment plugins', {
      error: (error as Error)?.message ?? String(error),
    });
  }
  return names;
}

/**
 * Reads PLUGINS_DIR without the admitted-names allow-list (`plugin/admitted-plugin-names`) the
 * readers that serve skills apply: this module only gates. Requiring admission here would turn a
 * bare name of an environment plugin's leftover skill into "not an environment skill" — an open
 * gate — while serving it is already refused where skills are read.
 */
function skillFileExists(registry: EnvSkillRegistry, plugin: string, skill: string): boolean {
  try {
    return fs.existsSync(path.join(registry.pluginsDir, plugin, 'skills', skill, 'SKILL.md'));
  } catch {
    return false;
  }
}

/**
 * The canonical `plugin:skill` key when `skillId` names an environment skill, else null.
 *
 *   - `plugin:skill` — an environment skill whenever `plugin` is an environment plugin, whether or
 *     not the file exists (a name the SDK cannot resolve stays denied rather than slipping past).
 *   - a bare `skill` — an environment skill when an environment plugin ships a skill of that name
 *     (the first such plugin, in name order).
 */
export function resolveEnvSkillKey(skillId: string, registry: EnvSkillRegistry): string | null {
  if (registry.pluginNames.size === 0) return null;
  const id = skillId.trim();
  if (!id) return null;
  const colon = id.indexOf(':');
  if (colon >= 0) {
    const plugin = id.slice(0, colon);
    const skill = id.slice(colon + 1);
    return registry.pluginNames.has(plugin) ? `${plugin}:${skill}` : null;
  }
  if (!isSafePathSegment(id)) return null;
  for (const plugin of [...registry.pluginNames].sort()) {
    if (isSafePathSegment(plugin) && skillFileExists(registry, plugin, id)) return `${plugin}:${id}`;
  }
  return null;
}

/** Does the environment skill `skillKey` (`plugin:skill`) still exist on disk? */
export function envSkillExists(skillKey: string, registry: EnvSkillRegistry): boolean {
  const colon = skillKey.indexOf(':');
  if (colon < 0) return false;
  const plugin = skillKey.slice(0, colon);
  const skill = skillKey.slice(colon + 1);
  if (!registry.pluginNames.has(plugin) || !isSafePathSegment(plugin) || !isSafePathSegment(skill)) return false;
  return skillFileExists(registry, plugin, skill);
}

/**
 * May the requester run the environment skill `skillKey` — on a grant of it, of all environment skills, or of the
 * environment it belongs to (env-access WU4)? The one check every caller uses: the policy, `$plugin:skill`, the
 * skill files and the dashboard.
 */
export function envSkillAllowed(
  skillKey: string,
  requesterId: string,
  scope: GrantScope | undefined,
  environments: readonly Environment[],
): boolean {
  return isEnvSkillUseAllowed(skillKey, requesterId, scope, environmentOfSkill(skillKey, environments)?.id);
}

/**
 * `ctx.checkEnvSkillPermission` for a non-admin `requesterId` in `scope`'s thread: the environment
 * skill key when `skillId` names an environment skill the requester holds no grant for (step 6b
 * denies it with that reason), else null.
 */
export function checkEnvSkillPermission(
  skillId: string,
  requesterId: string,
  scope: GrantScope,
  registry: EnvSkillRegistry,
): string | null {
  const key = resolveEnvSkillKey(skillId, registry);
  if (key === null) return null;
  return envSkillAllowed(key, requesterId, scope, registry.environments ?? []) ? null : key;
}

/** The prefix the SDK gives every MCP tool of a plugin's server — policy step 6d tests the same one. */
const PLUGIN_MCP_TOOL_PREFIX = 'mcp__plugin_';

/**
 * The environment plugins an MCP tool may belong to, in name order. The SDK starts a plugin's MCP
 * servers for every session and names their tools `mcp__plugin_<plugin>_<server>__<tool>`, the
 * plugin name as is (hyphens kept). A plugin name may itself contain `_`, so
 * `mcp__plugin_abc_def_srv__t` is plugin `abc` (server `def_srv`) or plugin `abc_def` (server `srv`):
 * every environment plugin whose `mcp__plugin_<plugin>_` starts the name is returned, and the caller
 * requires a grant for each. A non-environment plugin named `<environment plugin>_…` therefore has
 * its tools gated too (fail closed); a look-alike such as `<environment plugin>-…` does not.
 */
export function envPluginsOfMcpTool(toolName: string, registry: EnvSkillRegistry): string[] {
  if (registry.pluginNames.size === 0 || !toolName.startsWith(PLUGIN_MCP_TOOL_PREFIX)) return [];
  return [...registry.pluginNames]
    .filter((plugin) => plugin.length > 0 && toolName.startsWith(`${PLUGIN_MCP_TOOL_PREFIX}${plugin}_`))
    .sort();
}

/**
 * `ctx.checkEnvPluginMcpPermission` (policy step 6d) for a non-admin `requesterId` in `scope`'s
 * thread: the environment plugin an MCP tool belongs to when the requester holds no grant for it —
 * none of all environment skills, of any of its skills, or of any of its skills in this thread —
 * else null. An ambiguous name ({@link envPluginsOfMcpTool}) needs a grant for every plugin it may be.
 */
export function checkEnvPluginMcpAccess(
  toolName: string,
  requesterId: string,
  scope: GrantScope,
  registry: EnvSkillRegistry,
): string | null {
  for (const plugin of envPluginsOfMcpTool(toolName, registry)) {
    const environments = environmentsOfPlugin(plugin, registry.environments ?? []).map((env) => env.id);
    if (!isEnvPluginUseAllowed(plugin, requesterId, scope, environments)) return plugin;
  }
  return null;
}

/**
 * The environment gate on server-tools (env-access WU4, #1212), for a non-admin `requesterId` in `scope`'s
 * thread. A call that acts on a server an environment acts as — a server-tools call by `server`, a dev-tools `gh`
 * call by `account`, a phone call by `line` ({@link envToolScope}, #1578) — runs on that environment's grant — the
 * whole environment, or one of its skills, always or in this thread — and on nothing else: then this returns null
 * (allowed, admin-only tools included) or the deny reason. A call that names no environment's server is not this
 * gate's: `undefined`, and the other step-4 rules decide.
 */
export function checkEnvironmentToolAccess(
  toolName: string,
  toolInput: Record<string, unknown> | undefined,
  requesterId: string,
  scope: GrantScope,
  environments: readonly Environment[],
): string | null | undefined {
  if (environments.length === 0) return undefined;
  const server = envToolScope(toolName, toolInput)?.server;
  if (server === undefined) return undefined;
  const environment = environmentOfServer(server, environments);
  if (!environment) return undefined;
  const owns = (key: string) => environmentOfSkill(key, environments)?.id === environment.id;
  if (isEnvironmentToolUseAllowed(environment, requesterId, scope, owns)) return null;
  const label = environmentLabel(environment.id);
  const skills = environment.skills.length > 0 ? ` (its skills: ${environment.skills.join(', ')})` : '';
  return `${server} belongs to environment ${label}: an admin must allow you this environment or one of its skills${skills}.`;
}

/** `PLUGINS_DIR` as written and as the OS resolves it (symbolic links followed). */
function pluginRoots(registry: EnvSkillRegistry): string[] {
  const roots = new Set([path.resolve(registry.pluginsDir)]);
  try {
    roots.add(fs.realpathSync(registry.pluginsDir));
  } catch {
    // PLUGINS_DIR may not exist (tests, dev) — the lexical root is enough then.
  }
  return [...roots];
}

/**
 * The directories of the environment plugins and of their backups, as written and resolved — the
 * OS-level read deny list a non-admin's sandboxed Bash gets (every shell spelling, symbolic link
 * and wildcard included, which a text check cannot see).
 */
export function envPluginDirectories(registry: EnvSkillRegistry): string[] {
  const dirs: string[] = [];
  for (const root of pluginRoots(registry)) {
    for (const plugin of registry.pluginNames) {
      if (!isSafePathSegment(plugin)) continue;
      dirs.push(path.join(root, plugin), path.join(root, '.backups', plugin));
    }
  }
  return [...new Set(dirs)];
}

/** The sandbox `denyRead` entries for a non-admin `requesterId`: none with the all-environment-skills grant. */
export function envSkillSandboxDenyRead(registry: EnvSkillRegistry, requesterId: string): string[] {
  if (registry.pluginNames.size === 0) return [];
  if (loadGrants(ENV_SKILL_GRANT_OWNER).allowAll.includes(requesterId)) return [];
  return envPluginDirectories(registry);
}

/**
 * The skill directories of environment plugins that `requesterId` holds a grant for in `scope` — what the
 * file tools may read there once reads outside the working directories are refused. Empty with the
 * all-environment-skills grant: the whole plugins are open then (no read deny is set for them).
 */
export function envSkillReadableSkillDirs(
  registry: EnvSkillRegistry,
  requesterId: string,
  scope: GrantScope | undefined,
): string[] {
  if (registry.pluginNames.size === 0) return [];
  if (loadGrants(ENV_SKILL_GRANT_OWNER).allowAll.includes(requesterId)) return [];
  const dirs: string[] = [];
  for (const root of pluginRoots(registry)) {
    for (const plugin of registry.pluginNames) {
      if (!isSafePathSegment(plugin)) continue;
      const skillsDir = path.join(root, plugin, 'skills');
      let skills: string[];
      try {
        skills = fs.readdirSync(skillsDir);
      } catch {
        continue;
      }
      for (const skill of skills) {
        if (!isSafePathSegment(skill)) continue;
        if (envSkillAllowed(`${plugin}:${skill}`, requesterId, scope, registry.environments ?? [])) {
          dirs.push(path.join(skillsDir, skill));
        }
      }
    }
  }
  return [...new Set(dirs)];
}

/**
 * Where a path sits relative to the environment plugins: inside a skill's directory
 * (`plugin:skill`), elsewhere in an environment plugin or its backups (the plugin name), or outside
 * them (null). A relative path resolves against `cwd`; an existing path is also checked as the OS
 * resolves it, so a symbolic link elsewhere cannot point into a plugin. With `scan` (a recursive
 * Grep or Glob), `PLUGINS_DIR` itself or any directory above it reaches every plugin: the first
 * environment plugin is returned.
 */
function classifyEnvPath(target: string, registry: EnvSkillRegistry, cwd?: string, scan = false): string | null {
  const lexical = path.resolve(cwd ?? '/', target);
  const spellings = [lexical];
  try {
    spellings.push(fs.realpathSync(lexical));
  } catch {
    // A path that does not exist yet (or cannot be resolved) is checked as written.
  }
  const roots = pluginRoots(registry);
  for (const resolved of spellings) {
    for (const root of roots) {
      if (scan && (root === resolved || root.startsWith(`${resolved}${path.sep}`) || resolved === path.sep)) {
        return [...registry.pluginNames].sort()[0] ?? null;
      }
      if (resolved !== root && !resolved.startsWith(`${root}${path.sep}`)) continue;
      const parts = path.relative(root, resolved).split(path.sep);
      // `.backups/<plugin>/...` holds old copies of a plugin: treat it as the plugin itself.
      const plugin = parts[0] === '.backups' ? parts[1] : parts[0];
      if (!plugin || !registry.pluginNames.has(plugin)) continue;
      if (parts[0] !== '.backups' && parts[1] === 'skills' && parts[2]) return `${plugin}:${parts[2]}`;
      return plugin;
    }
  }
  return null;
}

/** Bash words that may name a path inside an environment plugin (text-level, like the sensitive-path check). */
function envPathsInCommand(command: string, registry: EnvSkillRegistry): string[] {
  const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const roots = new Set([path.resolve(registry.pluginsDir)]);
  try {
    roots.add(fs.realpathSync(registry.pluginsDir));
  } catch {
    // PLUGINS_DIR may not exist (tests, dev).
  }
  // The plugin directory spelled as this host's PLUGINS_DIR (or its .backups), or as any
  // `…/plugins/<plugin>` / `….backups/<plugin>` path — the directory layout, never the bare name.
  const prefixes = [
    ...[...roots].map((root) => `${escape(root)}/(?:\\.backups/)?`),
    `(?:^|[\\s'"=])(?:[^\\s'"|;&]*/)?(?:plugins|\\.backups)/`,
  ];
  const found: string[] = [];
  for (const plugin of registry.pluginNames) {
    const re = new RegExp(`(?:${prefixes.join('|')})${escape(plugin)}(?=$|[/\\s'"|;&])(?:/skills/([\\w.-]+))?`, 'g');
    for (const m of command.matchAll(re)) {
      const key = m[1] && !m[0].includes('.backups/') ? `${plugin}:${m[1]}` : plugin;
      if (!found.includes(key)) found.push(key);
    }
  }
  return found;
}

/**
 * `ctx.checkEnvSkillPermission` (step 6b) for a non-admin `requesterId` in `scope`'s thread: the deny
 * reason when the call reaches an environment plugin the requester holds no grant for, else null.
 *
 *   - `Skill` — the named skill ({@link checkEnvSkillPermission}); a missing or non-string `skill`
 *     input is denied with {@link ENV_SKILL_UNNAMED} while the host has environment plugins.
 *   - `Read` / `Glob` / `Grep` / `Bash` — a path inside `<plugin>/skills/<skill>/` needs that skill's
 *     grant (reason `plugin:skill`); any other path of the plugin, or of its backups, needs the
 *     all-environment-skills grant (reason: the plugin name, for which no admin is asked).
 */
export function checkEnvSkillAccess(
  toolName: string,
  toolInput: Record<string, unknown>,
  requesterId: string,
  scope: GrantScope,
  registry: EnvSkillRegistry,
  cwd?: string,
): string | null {
  if (registry.pluginNames.size === 0) return null;
  const str = (v: unknown): string | undefined => (typeof v === 'string' && v.length > 0 ? v : undefined);
  // The SDK resolves a relative path against the session's working directory, else the process's.
  cwd = cwd ?? process.cwd();

  if (toolName === 'Skill') {
    const skill = str(toolInput.skill);
    if (skill === undefined || !skill.trim()) return ENV_SKILL_UNNAMED;
    return checkEnvSkillPermission(skill, requesterId, scope, registry);
  }

  // Writing an environment plugin's files is never granted: a grant lets the requester run a skill,
  // not rewrite what an admin will run next.
  if (toolName === 'Write' || toolName === 'Edit' || toolName === 'NotebookEdit') {
    const p = str(toolInput.file_path) ?? str(toolInput.notebook_path);
    const hit = p ? classifyEnvPath(p, registry, cwd) : null;
    return hit === null ? null : hit.split(':')[0];
  }

  const targets: string[] = [];
  const add = (hit: string | null) => {
    if (hit !== null) targets.push(hit);
  };
  switch (toolName) {
    case 'Read': {
      const p = str(toolInput.file_path);
      if (p) add(classifyEnvPath(p, registry, cwd));
      break;
    }
    case 'Grep': {
      // Without a path Grep searches the session's working directory.
      add(classifyEnvPath(str(toolInput.path) ?? cwd, registry, cwd, true));
      break;
    }
    case 'Glob': {
      const pattern = str(toolInput.pattern) ?? '';
      const base = str(toolInput.path) ?? cwd;
      // A glob's wildcard segment never names a directory: classify the part before the first one,
      // as a scan (it may reach every plugin below it).
      const literal = path.resolve(base, pattern).split(/[*?[{]/)[0] || '/';
      add(classifyEnvPath(literal, registry, cwd, /[*?[{]/.test(pattern)));
      break;
    }
    case 'Bash': {
      const command = str(toolInput.command);
      if (command) targets.push(...envPathsInCommand(command, registry));
      break;
    }
    default:
      return null;
  }

  const allowAll = targets.length > 0 && loadGrants(ENV_SKILL_GRANT_OWNER).allowAll.includes(requesterId);
  for (const target of targets) {
    if (allowAll) continue;
    if (target.includes(':') && envSkillAllowed(target, requesterId, scope, registry.environments ?? [])) continue;
    return target;
  }
  return null;
}
