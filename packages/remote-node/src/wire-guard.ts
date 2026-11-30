/**
 * The whole `spawn` frame checked before it crosses (#1526): not only its env, but the CLI arguments and the folder
 * too. The SDK packs more than flags into the arguments — `--mcp-config` carries every MCP server's `env` and
 * `headers`, `--settings` an `env` the CLI applies to itself — so a credential the env allowlist kept home could still
 * ride along there. A frame with any finding is not sent: the spawn fails instead (fail closed). The node runs the
 * same structural check on what it receives.
 *
 * Two kinds of check:
 * - by name: a forbidden env key (`wire-env.ts`) in the frame's env, in an MCP server's `env`, or in `--settings` env;
 *   a credential header (`Authorization`, `Cookie`, `X-Api-Key`, any name shaped like a token) in an MCP server's
 *   `headers`;
 * - by value (main side only, which knows them): the value of any credential in the main side's env appearing anywhere
 *   in the frame — cwd, arguments, env values — whatever name it travels under.
 *
 * Findings name where, never the value.
 */
import type { SpawnFrame } from './frames';
import { isForbiddenWireEnvKey, isSecretEnvKey } from './wire-env';

/** Arguments whose value is a JSON document the guard opens. */
const JSON_ARGUMENTS = ['--mcp-config', '--settings'] as const;

/** Header names that carry credentials whatever their value. */
const CREDENTIAL_HEADERS = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'x-api-key',
  'api-key',
  'x-auth-token',
]);

/** A secret value shorter than this is not searched for (too likely to occur by chance). */
const MIN_SECRET_VALUE_LENGTH = 8;

export function isForbiddenHeaderName(name: string): boolean {
  const lower = name.toLowerCase();
  return CREDENTIAL_HEADERS.has(lower) || isForbiddenWireEnvKey(lower.replace(/-/g, '_'));
}

/** The values of the credentials in `env` (by name), long enough to search for — what must never cross. */
export function secretValuesOf(env: Readonly<Record<string, string | undefined>>): string[] {
  const values = new Set<string>();
  for (const [key, value] of Object.entries(env)) {
    if (typeof value === 'string' && value.length >= MIN_SECRET_VALUE_LENGTH && isSecretEnvKey(key)) values.add(value);
  }
  return [...values];
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** The JSON arguments of `args`, in both spellings (`--flag value` and `--flag=value`). */
function jsonArguments(args: readonly string[]): Array<{ flag: (typeof JSON_ARGUMENTS)[number]; value: string }> {
  const out: Array<{ flag: (typeof JSON_ARGUMENTS)[number]; value: string }> = [];
  args.forEach((arg, index) => {
    for (const flag of JSON_ARGUMENTS) {
      if (arg === flag && index + 1 < args.length) out.push({ flag, value: args[index + 1] });
      else if (arg.startsWith(`${flag}=`)) out.push({ flag, value: arg.slice(flag.length + 1) });
    }
  });
  return out;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    // A path, not a document: nothing inside to check by name (the value check still covers the text).
    return undefined;
  }
}

/**
 * What in a spawn frame must not cross: each finding says where (`env.GH_TOKEN`,
 * `--mcp-config mcpServers.github.env.GITHUB_PERSONAL_ACCESS_TOKEN`, `cwd: a main-side credential value` …). Empty = the
 * frame may be sent.
 */
export function inspectSpawnFrame(
  frame: Pick<SpawnFrame, 'cwd' | 'args' | 'env'>,
  options: { readonly secretValues?: readonly string[] } = {},
): string[] {
  const findings: string[] = [];
  for (const key of Object.keys(frame.env)) {
    if (isForbiddenWireEnvKey(key)) findings.push(`env.${key}`);
  }
  for (const { flag, value } of jsonArguments(frame.args)) {
    const document = asRecord(parseJson(value));
    if (!document) continue;
    if (flag === '--mcp-config') {
      for (const [name, server] of Object.entries(asRecord(document.mcpServers) ?? {})) {
        const config = asRecord(server);
        for (const key of Object.keys(asRecord(config?.env) ?? {})) {
          if (isForbiddenWireEnvKey(key)) findings.push(`${flag} mcpServers.${name}.env.${key}`);
        }
        for (const header of Object.keys(asRecord(config?.headers) ?? {})) {
          if (isForbiddenHeaderName(header)) findings.push(`${flag} mcpServers.${name}.headers.${header}`);
        }
      }
    } else {
      for (const key of Object.keys(asRecord(document.env) ?? {})) {
        if (isForbiddenWireEnvKey(key)) findings.push(`${flag} env.${key}`);
      }
    }
  }
  const secrets = (options.secretValues ?? []).filter((value) => value.length >= MIN_SECRET_VALUE_LENGTH);
  if (secrets.length > 0) {
    const places: Array<[string, string]> = [
      ['cwd', frame.cwd],
      ...frame.args.map((arg, index): [string, string] => [`args[${index}]`, arg]),
      ...Object.entries(frame.env).map(([key, value]): [string, string] => [`env.${key}`, value]),
    ];
    for (const [where, text] of places) {
      if (secrets.some((secret) => text.includes(secret))) findings.push(`${where}: a main-side credential value`);
    }
  }
  return findings;
}
