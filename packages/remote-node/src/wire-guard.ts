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
 *   in the frame — cwd, arguments, env values, as written or percent-decoded — whatever name it travels under.
 *
 * Findings name where, never the value.
 */
import { posix } from 'node:path';
import { isNodeCheckout, type SpawnFrame } from './frames';
import { isForbiddenWireEnvKey, isSecretEnvKey } from './wire-env';

/** Header names that carry credentials whatever their value. */
const CREDENTIAL_HEADERS = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'x-api-key',
  'api-key',
  'x-auth-token',
]);

/** The main side's own locations and LLM endpoint: a value of any of these in a frame means a main-side path. */
const MAIN_PATH_KEYS = [
  'HOME',
  'DATA_DIR',
  'SOMA_DATA_DIR',
  'SOMA_CONFIG_DIR',
  'SOMAWORK_HOME',
  'SOMA_HOME',
  'CLAUDE_CONFIG_DIR',
  'GH_CONFIG_DIR',
  'CLAUDE_CODE_TMPDIR',
  'ANTHROPIC_BASE_URL',
] as const;

/** The main side's path values in `env` (its home, data, config dirs, LLM endpoint), without a trailing slash. */
export function mainPathsOf(env: Readonly<Record<string, string | undefined>>): string[] {
  const paths = new Set<string>();
  for (const key of MAIN_PATH_KEYS) {
    const value = env[key]?.replace(/\/+$/, '');
    if (value && value.length >= 2) paths.add(value);
  }
  return [...paths];
}

/**
 * `text` holds `path` as a path: not run into by a name character before it (the tail of a longer path), and followed
 * by its end, a `/`, or a character no path name would go on with.
 */
/**
 * `text` with each of `nodePaths` taken out where it is a whole value — the text itself, or a JSON string of it (bot
 * review of #1564 at 112fd9b1: not a path below it, one climbing out of it, a sibling spelled with a space after it, or a
 * longer path ending in it).
 */
function withoutNodePaths(text: string, nodePaths: readonly string[]): string {
  let out = text;
  for (const nodePath of nodePaths) {
    const escaped = nodePath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    out = out.replace(new RegExp(`(?<=^|")${escaped}(?=$|")`, 'g'), '\u0000');
  }
  return out;
}

function holdsPath(text: string, path: string): boolean {
  for (let at = text.indexOf(path); at !== -1; at = text.indexOf(path, at + 1)) {
    const previous = at > 0 ? text[at - 1] : undefined;
    // Part of a longer path only when a name character runs into it (`/srv/main/home`); a `/` before it — `file://`,
    // a `//` run — does not shield it.
    if (previous !== undefined && /[A-Za-z0-9._~-]/.test(previous)) continue;
    const next = text[at + path.length];
    if (next === undefined || next === '/' || !/[A-Za-z0-9._~-]/.test(next)) return true;
  }
  return false;
}

/**
 * The absolute paths a text names, normalised (`/./`, `/a/../`, `//` collapsed): the whole text (or what follows a
 * flag's `=`) when it is a path — spaces kept, `/Library/./Application Support/x` — every `file:` URI's path (no host
 * or `localhost`, any case) and every path that starts after a character no path name would contain.
 */
function pathTokens(text: string): string[] {
  const out: string[] = [];
  for (const whole of [text, text.slice(text.indexOf('=') + 1)]) if (whole.startsWith('/')) out.push(whole);
  // A URL's authority ends where its path begins: `https://host/main/home` names `/main/home`.
  for (const match of text.matchAll(/[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/\s"'`,;]*(\/[^\s"'`,;]*)/g)) out.push(match[1]);
  for (const match of text.matchAll(/file:\/\/(?:localhost)?(\/[^\s"'`,;]*)/gi)) out.push(match[1]);
  for (const match of text.matchAll(/(?:^|[^A-Za-z0-9._~/-])(\/[^\s"'`,;]*)/g)) out.push(match[1]);
  return out.map((token) => posix.normalize(token));
}

/** Percent-decoding that never stops at a malformed escape (it is left as it is). */
function percentDecoded(text: string): string {
  return text.replace(/(?:%[0-9A-Fa-f]{2})+/g, (run) => {
    try {
      return decodeURIComponent(run);
    } catch {
      return run.replace(/%([0-9A-Fa-f]{2})/g, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
    }
  });
}

/** `text` names `path` (or something under it) — as written or percent-decoded, and once its paths are normalised. */
function namesMainPath(text: string, path: string): boolean {
  return [text, percentDecoded(text)].some((form) => {
    if (holdsPath(form, path)) return true;
    if (!path.startsWith('/')) return false;
    return pathTokens(form).some((token) => token === path || token.startsWith(`${path}/`));
  });
}

/**
 * A `file:` URI: the scheme at the start or after a character no URI scheme could contain (so `profile:` or
 * `Dockerfile:` is not one), then a path (`file:/x`, `file:///x`, `file://host/x`) — "this file: README.md" is prose.
 * Any case; also once percent-decoded.
 */
const FILE_SCHEME = /(?:^|[^A-Za-z0-9+.-])file:\//i;

/** A `file:` URI, in any case and with any host — also once percent-decoded. */
function holdsFileUri(text: string): boolean {
  return FILE_SCHEME.test(text) || FILE_SCHEME.test(percentDecoded(text));
}

/** `text` holds one of the credential `needles` — as written or percent-decoded (a token in a URL's query). */
function holdsSecret(text: string, needles: readonly string[]): boolean {
  return [text, percentDecoded(text)].some((form) => needles.some((needle) => form.includes(needle)));
}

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

/**
 * Every argument that is a JSON object, with the flag it belongs to: `--flag=<json>`, or a value after a flag — all of
 * them, since some flags take several (`--mcp-config <configs...>`). A value that is not a JSON object (a path, a
 * word) has nothing inside to check by name; the value check still reads its text.
 */
function jsonArguments(
  args: readonly string[],
): Array<{ index: number; flag: string; document: Record<string, unknown> }> {
  const out: Array<{ index: number; flag: string; document: Record<string, unknown> }> = [];
  let flag = '(no flag)';
  args.forEach((arg, index) => {
    let value = arg;
    let owner = flag;
    if (arg.startsWith('-')) {
      const eq = arg.indexOf('=');
      if (eq === -1) {
        flag = arg;
        return;
      }
      owner = arg.slice(0, eq);
      value = arg.slice(eq + 1);
    }
    if (!value.trimStart().startsWith('{')) return;
    const document = asRecord(parseJson(value));
    if (document) out.push({ index, flag: owner, document });
  });
  return out;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Every string inside a parsed JSON value, keys included (as decoded — escapes undone). */
function stringsIn(value: unknown, out: string[] = []): string[] {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) for (const item of value) stringsIn(item, out);
  else if (typeof value === 'object' && value !== null) {
    for (const [key, item] of Object.entries(value)) {
      out.push(key);
      stringsIn(item, out);
    }
  }
  return out;
}

/**
 * What in a spawn frame must not cross: each finding says where (`env.GH_TOKEN`,
 * `--mcp-config mcpServers.github.env.GITHUB_PERSONAL_ACCESS_TOKEN`, `cwd: a main-side credential value` …). Empty = the
 * frame may be sent.
 */
export function inspectSpawnFrame(
  frame: Pick<SpawnFrame, 'cwd' | 'args' | 'env'> & { readonly checkout?: SpawnFrame['checkout'] },
  options: {
    readonly secretValues?: readonly string[];
    readonly mainPaths?: readonly string[];
    /**
     * Review round 3 of #1564 — the node's own paths (its registered work root): not main paths, however the main
     * side's are spelled. Taken out of a text only where it names exactly that path.
     */
    readonly nodePaths?: readonly string[];
    /**
     * RN-9 (#1540, review K6) — the checkout the card's placement approved (its allowed root and path): a frame's `cwd`
     * and `checkout.root` are node paths only when they are exactly this. Absent: no checkout field is exempt.
     */
    readonly checkout?: { readonly root: string; readonly path: string };
  } = {},
): string[] {
  const findings: string[] = [];
  for (const key of Object.keys(frame.env)) {
    if (isForbiddenWireEnvKey(key)) findings.push(`env.${key}`);
  }
  const documents = jsonArguments(frame.args);
  for (const { flag, document } of documents) {
    // MCP servers (`--mcp-config`) and a settings document's env (`--settings`) — wherever a JSON argument has them.
    for (const [name, server] of Object.entries(asRecord(document.mcpServers) ?? {})) {
      const config = asRecord(server);
      for (const key of Object.keys(asRecord(config?.env) ?? {})) {
        if (isForbiddenWireEnvKey(key)) findings.push(`${flag} mcpServers.${name}.env.${key}`);
      }
      for (const header of Object.keys(asRecord(config?.headers) ?? {})) {
        if (isForbiddenHeaderName(header)) findings.push(`${flag} mcpServers.${name}.headers.${header}`);
      }
    }
    for (const key of Object.keys(asRecord(document.env) ?? {})) {
      if (isForbiddenWireEnvKey(key)) findings.push(`${flag} env.${key}`);
    }
  }
  const secrets = (options.secretValues ?? []).filter((value) => value.length >= MIN_SECRET_VALUE_LENGTH);
  const mainPaths = options.mainPaths ?? [];
  const nodePaths = (options.nodePaths ?? []).filter((p) => p.length >= 2);
  {
    // A value is searched for as written and as JSON escapes it (a multi-line key inside a JSON argument has its
    // newlines escaped), in each text as written and percent-decoded, and the strings of every JSON argument are
    // searched decoded as well.
    const needles = [...new Set(secrets.flatMap((secret) => [secret, JSON.stringify(secret).slice(1, -1)]))];
    const decoded = new Map<number, string[]>();
    for (const { index, document } of documents) {
      decoded.set(index, [...(decoded.get(index) ?? []), ...stringsIn(document)]);
    }
    const places: Array<[string, string[]]> = [
      ['cwd', [frame.cwd]],
      ...frame.args.map((arg, index): [string, string[]] => [`args[${index}]`, [arg, ...(decoded.get(index) ?? [])]]),
      ...Object.entries(frame.env).map(([key, value]): [string, string[]] => [`env.${key}`, [value]]),
    ];
    // RN-9 (#1540) — a spawn in a chosen checkout: its `cwd` (the checkout) and `checkout.root` are node paths by what
    // they are (the owner's checkout and root, confirmed on the node): a credential value or a file URI there refuses the
    // frame, the main-side path rule does not apply to them — only to them: the same spelling anywhere else in the frame
    // (an argument, an env value) is still a main path, and so is a `cwd` of a frame without a checkout.
    // Review P3-4 — only a frame whose cwd really is a checkout inside its root gets that (the wire's own rule); review
    // K6 — and only the checkout the placement approved, handed in on its own: a sibling folder is a main path again.
    const nodeFolders = new Set<string>();
    const strayCheckout =
      frame.checkout !== undefined && !isNodeCheckout({ root: frame.checkout.root, path: frame.cwd });
    const approved = options.checkout;
    const unapproved =
      frame.checkout !== undefined &&
      !strayCheckout &&
      approved !== undefined &&
      (frame.cwd !== approved.path || frame.checkout.root !== approved.root);
    if (frame.checkout) {
      places.push(['checkout.root', [frame.checkout.root]], ['checkout.cardFolder', [frame.checkout.cardFolder]]);
      if (!strayCheckout && approved !== undefined && !unapproved) nodeFolders.add('cwd').add('checkout.root');
    }
    for (const [where, texts] of places) {
      // The main side never needs to send a node a file: URI — any of them, anywhere, is refused outright.
      if (texts.some(holdsFileUri)) {
        findings.push(`${where}: a file URI`);
        continue;
      }
      if (texts.some((text) => holdsSecret(text, needles))) {
        findings.push(`${where}: a main-side credential value`);
      }
      if (
        !nodeFolders.has(where) &&
        texts.some((text) => mainPaths.some((path) => namesMainPath(withoutNodePaths(text, nodePaths), path)))
      ) {
        findings.push(`${where}: a main-side path`);
      }
    }
    if (strayCheckout) findings.push('checkout: cwd is not a checkout inside checkout.root');
    if (unapproved) findings.push('checkout: cwd is not the approved checkout');
  }
  return findings;
}
