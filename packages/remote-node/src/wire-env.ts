/**
 * Env keys that never cross to a node (#1526, plan v3 §C) — the node executor's own check, behind the main side's
 * allowlist (`src/agent-runtime/remote/wire-env.ts`). A node takes its LLM endpoint and key, its home, its config dir
 * and its PATH from its own configuration; whatever the main side holds for those stays on the main side.
 *
 * Matched without regard to letter case, so a differently cased spelling of a forbidden name is forbidden too.
 */

/** Forbidden by name: the main side's credentials and the paths that only mean something there. */
export const FORBIDDEN_WIRE_ENV_KEYS: ReadonlySet<string> = new Set([
  'CLAUDE_CODE_OAUTH_TOKEN',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_BASE_URL',
  'GITHUB_TOKEN',
  'GH_TOKEN',
  'GH_CONFIG_DIR',
  'HOME',
  'PATH',
  'DATA_DIR',
  'SOMA_CONFIG_DIR',
  'SOMAWORK_HOME',
  'CLAUDE_CONFIG_DIR',
  'CLAUDE_CODE_TMPDIR',
]);

/** Forbidden by prefix: every soma setting, and every Anthropic endpoint/credential/header setting (the node's own). */
export const FORBIDDEN_WIRE_ENV_PREFIXES: readonly string[] = ['SOMA_', 'ANTHROPIC_'];

/**
 * A name that holds a credential by its shape — `GITHUB_PERSONAL_ACCESS_TOKEN`, `AWS_SECRET_ACCESS_KEY`,
 * `NPM_TOKEN`, `DB_PASSWORD`, `X_API_KEY` … A word boundary on both sides: `MAX_THINKING_TOKENS` is not one.
 */
const SECRET_NAME = /(^|_)(TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|ACCESS_KEY|PRIVATE_KEY|CREDENTIALS?)(_|$)/;

/** Whether an env name holds a credential (the forbidden credentials by name, or any name shaped like one). */
export function isSecretEnvKey(key: string): boolean {
  const upper = key.toUpperCase();
  return SECRET_NAME.test(upper) || upper === 'CLAUDE_CODE_OAUTH_TOKEN' || upper === 'ANTHROPIC_AUTH_TOKEN';
}

export function isForbiddenWireEnvKey(key: string): boolean {
  const upper = key.toUpperCase();
  return (
    FORBIDDEN_WIRE_ENV_KEYS.has(upper) ||
    FORBIDDEN_WIRE_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix)) ||
    isSecretEnvKey(upper)
  );
}

/** A copy of `env` without forbidden keys and without unset values. */
export function dropForbiddenEnv(env: Readonly<Record<string, string | undefined>>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined || isForbiddenWireEnvKey(key)) continue;
    out[key] = value;
  }
  return out;
}
