import { getAgentGhConfigDir } from '../github/agent-gh-config';
import { getLlmuxSettings } from './auth-runtime';
import type { TenantKeyLease } from './llmux-tenant-keys';

/**
 * Result of {@link buildQueryEnv}: a fresh env map suitable for the Claude
 * Agent SDK `query()` call's `options.env`.
 *
 * The map is a **standalone copy** — mutating it has no effect on
 * `process.env`, and two results do not share object identity, so concurrent
 * dispatches cannot interfere with each other's credentials.
 */
export interface QueryEnvResult {
  env: Record<string, string>;
}

/** Per-call inputs that only some dispatches can supply. */
export interface QueryEnvOptions {
  /**
   * Per-user llmux credential from `ensureTenantKey` — the secret AND the
   * daemon it is valid at. `null`/omitted → the shared key
   * against the live daemon (legacy tenant).
   */
  llmuxTenant?: TenantKeyLease | null;
}

/**
 * Reserved env keys that operators MUST NOT set via `config.json#claude.env`.
 *
 * Two reasons a key lands here:
 *   1. **Auth ownership** — llmux owns the provider accounts and the turn's key
 *      is set here; any of `CLAUDE_CODE_OAUTH_TOKEN` / `ANTHROPIC_API_KEY` /
 *      `ANTHROPIC_AUTH_TOKEN` would silently re-route auth to a provider.
 *   2. **Subprocess integrity** — `CLAUDE_CONFIG_DIR` redirects credential
 *      state, `CLAUDE_CODE_USE_BEDROCK`/`USE_VERTEX` re-route traffic to a
 *      different provider, and `HTTP_PROXY` / `HTTPS_PROXY` /
 *      `NODE_EXTRA_CA_CERTS` widen the TLS-trust attack surface.
 *
 * Single source of truth — consumed by:
 *   - {@link setQueryEnvAdditional} / {@link buildQueryEnv} (build-time
 *     defense in depth: the llmux endpoint and key are set last)
 *   - `parseClaudeEnv()` in `config-loader.ts` (load-time drop with
 *     warn so operators learn about the conflict)
 */
export const RESERVED_QUERY_ENV_KEYS: readonly string[] = Object.freeze([
  'CLAUDE_CODE_OAUTH_TOKEN',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'CLAUDE_CONFIG_DIR',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NODE_EXTRA_CA_CERTS',
]);

/**
 * Module-level state for operator-controlled additional env (config.json#claude.env).
 *
 * Set ONCE at boot from `index.ts` via {@link setQueryEnvAdditional}; read
 * concurrently by every {@link buildQueryEnv} call.
 *
 * Mutability scope:
 *   - Single mutation point at process startup → no read/write races in steady
 *     state.
 *   - Tests reset between cases via `beforeEach(() => setQueryEnvAdditional({}))`.
 *
 * Hot reload is intentionally NOT supported. Operators must restart the
 * process after editing `config.json#claude.env`. This is documented in
 * docs/misc/guides/setup.md and `config.example.json`.
 */
let _additionalEnv: Record<string, string> = {};

/**
 * Install the operator-controlled additional env (parsed from
 * `config.json#claude.env`). Defensively clones the input so post-call
 * mutation by the caller cannot leak into module state.
 *
 * Restart required for changes — there is no watcher.
 */
export function setQueryEnvAdditional(env: Record<string, string>): void {
  _additionalEnv = { ...env };
}

/**
 * Read-only accessor for the currently installed additional env. Returned
 * object is a defensive clone, so callers cannot mutate module state.
 *
 * Used by tests and the boot-time timing log; not by `buildQueryEnv` itself
 * (which reads the module variable directly to avoid an extra clone per
 * dispatch).
 */
export function getQueryEnvAdditional(): Record<string, string> {
  return { ..._additionalEnv };
}

/**
 * What of the bot's own environment an agent inherits: the OS session, the locale, the TLS and proxy setup, and
 * soma-work's non-secret locations (its config directory, the CLI's, the data directory, the hook port, log knobs).
 *
 * Nothing else. The bot's environment also holds its `.env` — the Slack app's tokens and signing secret, the GitHub
 * App's private key, the dashboard's signing key — and an agent's shell, its hooks and its
 * stdio MCP servers all inherit `options.env` whole: a copy of `process.env` handed every one of them to the model.
 * soma-work's own servers run in the bot, where the same rule holds for the children they start ({@link agentChildEnv});
 * what a server itself needs is given to it (`mcp-config-builder.ts`). A variable an agent's tools need and this list
 * lacks belongs in `config.json#claude.env` (layer 2), where the operator names it.
 */
const INHERITED_ENV_NAMES: ReadonlySet<string> = new Set([
  // The OS session.
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'TMPDIR',
  'TZ',
  'LANG',
  'TERM',
  'COLORTERM',
  '__CF_USER_TEXT_ENCODING',
  // How the host reaches the network and checks certificates.
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'NODE_EXTRA_CA_CERTS',
  'REQUESTS_CA_BUNDLE',
  'CURL_CA_BUNDLE',
  'NO_PROXY',
  'no_proxy',
  // soma-work's locations: its config directory (the MCP servers resolve their files from it), the CLI's, the data
  // directory, a profile install's home and data, and the port the hook proxy posts to.
  'SOMA_CONFIG_DIR',
  'CLAUDE_CONFIG_DIR',
  'DATA_DIR',
  'SOMA_DATA_DIR',
  'SOMAWORK_HOME',
  'SOMA_HOME',
  'CONVERSATION_VIEWER_PORT',
  'SOMA_HOOK_PORT',
  'HOOKS_PROXY_ENABLED',
  // The MCP servers' log level.
  'DEBUG',
  'LOG_LEVEL',
  'LOG_CATEGORIES',
  'LOG_MUTE',
  // CLI settings an operator may set for every turn; the builder keeps them when set (build-stream-options.ts).
  'DISABLE_AUTO_COMPACT',
  'CLAUDE_CODE_BLOCKING_LIMIT_OVERRIDE',
  'CLAUDE_CODE_STREAM_CLOSE_TIMEOUT',
  // The bundled skills' settings — locations and switches, no credentials: the HTML publisher (`SOMA_HTML_SERVE_BIND`
  // keeps it on loopback), the chore registry, Playwright and Chromium.
  'SOMA_HTML_SERVE_ROOT',
  'SOMA_HTML_SERVE_PORT',
  'SOMA_HTML_SERVE_BIND',
  'SOMA_HTML_LEGACY_ROOT',
  'CHORE_REPOS_MD',
  'CHORE_ENV_FILE',
  'PLAYWRIGHT_FROM',
  'CHROMIUM_PATH',
  'LOTTIE_CDN',
]);

/** Proxy settings, passed on only when they carry no password (`http://user:pass@proxy`). */
const PROXY_NAMES: ReadonlySet<string> = new Set([
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
]);

function carriesCredentials(proxy: string): boolean {
  try {
    const url = new URL(proxy);
    return url.username !== '' || url.password !== '';
  } catch {
    return /\/\/[^/]*@/.test(proxy);
  }
}

/** The part of `source` (the bot's environment) an agent inherits: {@link INHERITED_ENV_NAMES}, `LC_*`, proxies. */
export function inheritedAgentEnv(source: NodeJS.ProcessEnv): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (typeof value !== 'string') continue;
    // `LC_*`: the locale categories.
    if (INHERITED_ENV_NAMES.has(key) || key.startsWith('LC_')) {
      env[key] = value;
    } else if (PROXY_NAMES.has(key) && !carriesCredentials(value)) {
      env[key] = value;
    }
  }
  return env;
}

/**
 * The environment of a child process an in-process MCP server starts (ssh, gh, `bash -n` …): what such a server used to
 * inherit from the agent when it was a process of its own — the allow-listed part of the bot's environment and the
 * operator's `claude.env` — without the model's credentials, which no server needs. Never `process.env` itself.
 */
export function agentChildEnv(): Record<string, string> {
  return { ...inheritedAgentEnv(process.env), ..._additionalEnv };
}

/** Provider credentials and selectors recognized by the pinned SDK; llmux owns routing instead. */
const LLMUX_COMPETING_ENV_KEYS = [
  'CLAUDE_CODE_OAUTH_TOKEN',
  'ANTHROPIC_AUTH_TOKEN',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_FOUNDRY',
  'CLAUDE_CODE_USE_ANTHROPIC_AWS',
  'CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD',
  'CLAUDE_CODE_USE_MANTLE',
  'CLAUDE_CODE_USE_GATEWAY',
] as const;

/** Custom headers are applied after SDK credentials, so strip identity overrides only. */
function isolateLlmuxAuth(env: Record<string, string>): void {
  // The pinned SDK copies options.env as the complete child environment.
  // Remove competing values after both of our environment layers are applied.
  for (const key of LLMUX_COMPETING_ENV_KEYS) delete env[key];
  if (env.ANTHROPIC_CUSTOM_HEADERS === undefined) return;
  const headers = env.ANTHROPIC_CUSTOM_HEADERS.split(/\r?\n/)
    .filter((line) => {
      const separator = line.indexOf(':');
      const name = line.slice(0, separator).trim().toLowerCase();
      return separator < 0 || (name !== 'authorization' && name !== 'x-api-key');
    })
    .join('\n');
  if (headers.trim()) env.ANTHROPIC_CUSTOM_HEADERS = headers;
  else delete env.ANTHROPIC_CUSTOM_HEADERS;
}

/**
 * Build a per-call env map that points the Claude Agent SDK at llmux via
 * `options.env`. A map per spawn, never `process.env`: concurrent `query()`
 * calls made for different users carry different keys.
 *
 * Layering (last write wins):
 *   1. The allow-listed part of `process.env` ({@link inheritedAgentEnv}: PATH, HOME, the locale, config
 *      locations …) — never the bot's `.env` secrets, which the agent's shell would otherwise inherit.
 *   2. Operator-controlled additional env from `config.json#claude.env`,
 *      installed via {@link setQueryEnvAdditional}. Operator intent overrides
 *      the inherited shell environment.
 *   3. llmux: `ANTHROPIC_BASE_URL` + `ANTHROPIC_API_KEY`, and competing
 *      credentials/provider selectors removed, so llmux owns upstream auth.
 *      When the dispatch has a user identity, BOTH values come from
 *      `opts.llmuxTenant` — the triggering user's own llmux client key and the
 *      daemon that issued it, taken as an atomic pair so a mid-dispatch daemon
 *      flip can never combine one daemon's key with another's URL (the flip
 *      applies from the next dispatch: in-flight calls keep the env they were
 *      built with). Without a tenant lease the live settings + shared key are
 *      used — what identity-less system dispatches run on (the legacy tenant).
 *
 * Contract:
 *   - NEVER mutates `process.env`.
 *   - Returns a new object each call; callers hold no aliases to a shared
 *     map, so parallel calls are trivially isolated.
 *   - The `LLMUX_COMPETING_ENV_KEYS` credentials/provider selectors are removed
 *     after both layers, and `authorization` / `x-api-key` lines are filtered
 *     out of `ANTHROPIC_CUSTOM_HEADERS`.
 *   - No other `process.env` variable is copied: the operator-controlled
 *     additional env is the only way to hand an agent another one.
 */
export function buildQueryEnv(opts?: QueryEnvOptions): QueryEnvResult {
  // Layer 1 — the part of the bot's environment an agent may have (never its secrets): a fresh record, so the
  // caller's map and process.env stay apart.
  const env = inheritedAgentEnv(process.env);

  // Layer 1b — the GitHub CLI credential (#834). This env is a copy taken once per turn, and the App installation token
  // lives an hour: a `gh` reading GITHUB_TOKEN from the copy fails with 401 once it expires (git does not — its helper
  // re-reads the token file, which every refresh rewrites). While a bot-owned hosts.yml holds the live token, agent
  // shells get its dir instead of the frozen token — gh re-reads hosts.yml on every call. The operator's claude.env
  // (layer 2) still wins. Without one (a PAT setup, or a hosts.yml that could not be written), the bot's own GitHub
  // token is passed on: git and gh run as the bot on purpose — the one secret of the bot an agent is meant to use.
  const ghConfigDir = getAgentGhConfigDir();
  if (ghConfigDir) {
    env.GH_CONFIG_DIR = ghConfigDir;
  } else if (typeof process.env.GITHUB_TOKEN === 'string') {
    // The bot's token only (`git-credentials-manager.ts` sets it): an ambient GH_TOKEN would be someone else's, and gh
    // prefers it.
    env.GITHUB_TOKEN = process.env.GITHUB_TOKEN;
  }

  // Layer 2 — operator-controlled additional env. Already validated +
  // denylist-filtered by `parseClaudeEnv` at load time; values are guaranteed
  // strings. Overlays the inherited process.env.
  for (const [key, value] of Object.entries(_additionalEnv)) {
    env[key] = value;
  }

  // Hook-proxy opt-in. The zworkflow plugin's hook-proxy.sh defaults to the
  // self-contained shell call tracker (`HOOKS_PROXY_ENABLED` unset → standalone)
  // so external Claude Code installs work without a localhost service. soma-work
  // DOES run the Fastify hook service, so it opts spawned agents into the HTTP
  // proxy here. Only defaults when unset — an explicit process.env / operator
  // value (layers 1–2) still wins, e.g. for local debugging.
  if (env.HOOKS_PROXY_ENABLED === undefined) {
    env.HOOKS_PROXY_ENABLED = 'true';
  }

  // Layer 3 — llmux. The settings are the live ones (auth-runtime.ts): an admin's
  // change applies to the next dispatch without a restart. URL and key ALWAYS
  // come from the same source — mixing a tenant key with a different daemon's
  // URL 401s instead of degrading to the shared key.
  const llmux = getLlmuxSettings();
  const tenant = opts?.llmuxTenant;
  env.ANTHROPIC_BASE_URL = tenant ? tenant.baseUrl : llmux.baseUrl;
  env.ANTHROPIC_API_KEY = tenant ? tenant.secret : llmux.apiKey;
  isolateLlmuxAuth(env);
  return { env };
}

// ── remote mode: a turn placed on a node (#1531, .prd/42 §5, R7 · R10) ─────────────────────────────────────────────

/**
 * Where the main side's LLM proxy sends a node turn's calls, and with what credential: the turn's own upstream,
 * read from the env the main side built for it (the card owner's llmux tenant) and fixed for the turn.
 * The node never holds any of it.
 */
export interface LlmUpstream {
  /** Origin (and base path) of the upstream, no trailing slash: `/v1/messages` is appended. */
  readonly baseUrl: string;
  /** The credential headers the main side attaches, last. */
  readonly headers: Readonly<Record<string, string>>;
}

/** llmux's per-request effort header (llmux #349): how a Claude Code client names an effort `--effort` cannot carry. */
export const LLMUX_EFFORT_HEADER = 'x-llmux-effort';

/**
 * `ANTHROPIC_CUSTOM_HEADERS` (newline-separated `name: value` lines, as Claude Code reads it) with one
 * {@link LLMUX_EFFORT_HEADER} line for `effort`, or none when `effort` is undefined: the operator's other lines stay,
 * an effort line they already had is replaced or removed.
 */
export function withLlmuxEffortHeader(existing: string | undefined, effort: string | undefined): string {
  const kept = (existing ?? '').split(/\r?\n/).filter((line) => {
    if (!line.trim()) return false;
    const at = line.indexOf(':');
    return at < 0 || line.slice(0, at).trim().toLowerCase() !== LLMUX_EFFORT_HEADER;
  });
  return (effort === undefined ? kept : [...kept, `${LLMUX_EFFORT_HEADER}: ${effort}`]).join('\n');
}

/**
 * The upstream header values a node turn's spawn frame must never carry (the wire guard's secret needles): every header
 * the main side attaches — a credential, or an operator header that may be one — except an {@link LLMUX_EFFORT_HEADER}
 * whose value is exactly the public level `persistent`, which ordinary text holds ("persistent memory" in a system
 * prompt): as a needle it would refuse every node turn of a persistent session. Any other value under that name is
 * still a needle — an operator could have put anything there.
 */
export function upstreamSecretValues(upstream: LlmUpstream): string[] {
  return Object.entries(upstream.headers)
    .filter(([name, value]) => !(name.toLowerCase() === LLMUX_EFFORT_HEADER && value.trim() === 'persistent'))
    .map(([, value]) => value);
}

/**
 * The upstream a turn's env points at, as the CLI would use it: llmux at `ANTHROPIC_BASE_URL` with the tenant key in
 * `ANTHROPIC_API_KEY`. The operator's `ANTHROPIC_CUSTOM_HEADERS` ride along (never an auth header: the key is the one
 * credential). Throws when the env names no llmux.
 */
export function llmUpstreamOf(env: Readonly<Record<string, string | undefined>>): LlmUpstream {
  const baseUrl = env.ANTHROPIC_BASE_URL?.trim().replace(/\/+$/, '');
  if (!baseUrl || !env.ANTHROPIC_API_KEY) {
    throw new Error('the turn env holds no llmux address and key: a node turn cannot be served');
  }
  const headers: Record<string, string> = {};
  for (const line of (env.ANTHROPIC_CUSTOM_HEADERS ?? '').split(/\r?\n/)) {
    const at = line.indexOf(':');
    if (at <= 0) continue;
    const name = line.slice(0, at).trim().toLowerCase();
    const value = line.slice(at + 1).trim();
    if (!name || name === 'authorization' || name === 'x-api-key' || !/^[!#$%&'*+.^_`|~0-9a-z-]+$/.test(name)) continue;
    headers[name] = value;
  }
  return { baseUrl, headers: { 'x-api-key': env.ANTHROPIC_API_KEY, ...headers } };
}

/**
 * The remote mode of the query env: `mainEnv` (what {@link buildQueryEnv} and the options builder made for the turn)
 * without the main side's credentials and paths, plus the upstream those credentials name — which stays on the main
 * side. `isForbiddenKey` is the wire guard's own list (the remote-node package's `isForbiddenWireEnvKey`, passed in so
 * this module loads no remote code): the credential names, the main paths (`HOME` · `DATA_DIR` · `SOMA_CONFIG_DIR` · `CLAUDE_CONFIG_DIR` …),
 * `GITHUB_TOKEN` · `GH_TOKEN` · `GH_CONFIG_DIR`, every `SOMA_*` and `ANTHROPIC_*`. A kept value that holds a removed
 * credential or names a removed path is dropped too. What the node's CLI then gets for its LLM is its node's loopback
 * proxy and the turn token — the node agent sets both.
 */
export function buildRemoteQueryEnv(
  mainEnv: Readonly<Record<string, string | undefined>>,
  isForbiddenKey: (key: string) => boolean,
): { env: Record<string, string>; upstream: LlmUpstream } {
  const removed: string[] = [];
  const kept: Array<[string, string]> = [];
  for (const [key, value] of Object.entries(mainEnv)) {
    if (value === undefined) continue;
    if (isForbiddenKey(key)) removed.push(value);
    else kept.push([key, value]);
  }
  // Paths by their value (`/…`, at least two characters) and credentials of a useful length: none may ride along.
  const needles = removed.filter((value) => (value.startsWith('/') ? value.length > 1 : value.length >= 8));
  const env: Record<string, string> = {};
  for (const [key, value] of kept) {
    if (needles.some((needle) => value.includes(needle))) continue;
    env[key] = value;
  }
  return { env, upstream: llmUpstreamOf(mainEnv) };
}
