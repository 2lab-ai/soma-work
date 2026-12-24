import type { SlotAuthLease } from '../credentials-manager';
import { getAgentGhConfigDir } from '../github/agent-gh-config';
import { getAuthMode, getLlmuxSettings } from './auth-runtime';
import type { TenantKeyLease } from './llmux-tenant-keys';

/**
 * Result of {@link buildQueryEnv}: a fresh env map suitable for the Claude
 * Agent SDK `query()` call's `options.env`.
 *
 * The map is a **standalone copy** — mutating it has no effect on
 * `process.env`, and two results from distinct leases do not share object
 * identity, so concurrent dispatches cannot interfere with each other's
 * credentials.
 */
export interface QueryEnvResult {
  env: Record<string, string>;
}

/** Per-call inputs that only some dispatches can supply. */
export interface QueryEnvOptions {
  /**
   * Per-user llmux credential from `ensureTenantKey` — the secret AND the
   * daemon it is valid at; llmux mode only. `null`/omitted → the shared key
   * against the live daemon (legacy tenant).
   */
  llmuxTenant?: TenantKeyLease | null;
}

/**
 * Reserved env keys that operators MUST NOT set via `config.json#claude.env`.
 *
 * Two reasons a key lands here:
 *   1. **Auth ownership** — `CLAUDE_CODE_OAUTH_TOKEN` is owned by the lease;
 *      `ANTHROPIC_API_KEY` / `ANTHROPIC_AUTH_TOKEN` would silently re-route
 *      auth to a different provider/path.
 *   2. **Subprocess integrity** — `CLAUDE_CONFIG_DIR` redirects credential
 *      state, `CLAUDE_CODE_USE_BEDROCK`/`USE_VERTEX` re-route traffic to a
 *      different provider, and `HTTP_PROXY` / `HTTPS_PROXY` /
 *      `NODE_EXTRA_CA_CERTS` widen the TLS-trust attack surface.
 *
 * Single source of truth — consumed by:
 *   - {@link setQueryEnvAdditional} / {@link buildQueryEnv} (build-time
 *     defense in depth: lease token override happens last)
 *   - `parseClaudeEnv()` in `config-loader.ts` (load-time drop with
 *     warn so operators learn about the conflict)
 */
export const RESERVED_LEASE_KEYS: readonly string[] = Object.freeze([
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
 * concurrently by every {@link buildQueryEnv} call across all 7 SDK call
 * sites in the repo (claude-handler ×2, conversation/* ×3, slack/z/topics/*).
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
 * App's private key, the subscription tokens, the dashboard's signing key — and an agent's shell, its hooks and its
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

/**
 * Bedrock and Vertex: the CLI's own credentials when one of them is selected (ccp mode only — llmux owns routing).
 * Passed on only with the selector, as the lease's OAuth token is: the CLI cannot run without them. Bedrock takes every
 * `AWS_*` variable — the AWS credential chain reads static keys, profiles and their files, web identity (IRSA) and the
 * container credential endpoint (ECS) from them. Vertex takes Google's credential locators by name, never the
 * `GOOGLE_*` family as a whole: that holds the bot's own OAuth client secret.
 */
const PROVIDER_ENV: ReadonlyArray<{ selector: string; names: readonly string[]; prefixes: readonly string[] }> = [
  {
    selector: 'CLAUDE_CODE_USE_BEDROCK',
    names: ['ANTHROPIC_BEDROCK_BASE_URL', 'CLAUDE_CODE_SKIP_BEDROCK_AUTH'],
    prefixes: ['AWS_'],
  },
  {
    selector: 'CLAUDE_CODE_USE_VERTEX',
    names: [
      'CLOUD_ML_REGION',
      'GOOGLE_APPLICATION_CREDENTIALS',
      'GOOGLE_CLOUD_PROJECT',
      'GCLOUD_PROJECT',
      'CLOUDSDK_CONFIG',
      'CLAUDE_CODE_SKIP_VERTEX_AUTH',
    ],
    prefixes: ['ANTHROPIC_VERTEX_', 'VERTEX_REGION_'],
  },
];

function selects(value: string | undefined): boolean {
  return value !== undefined && value !== '' && value !== '0' && value.toLowerCase() !== 'false';
}

/**
 * The selected provider's variables from `source`; none when no provider is selected. The selector counts where the
 * CLI will see it — the host environment or the operator's `claude.env` (`overlay`) — and the operator's value wins.
 */
export function providerEnv(source: NodeJS.ProcessEnv, overlay: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const provider of PROVIDER_ENV) {
    const selector = overlay[provider.selector] ?? source[provider.selector];
    if (!selects(selector)) continue;
    for (const [key, value] of Object.entries(source)) {
      if (typeof value !== 'string') continue;
      if (
        key === provider.selector ||
        provider.names.includes(key) ||
        provider.prefixes.some((prefix) => key.startsWith(prefix))
      ) {
        env[key] = value;
      }
    }
  }
  return env;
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

/** Provider selectors recognized by the pinned SDK; llmux owns routing instead. */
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
 * Build a per-call env map that carries the lease's fresh access token to the
 * Claude Agent SDK via `options.env`.
 *
 * Why this exists:
 *   Prior to this seam, `TokenManager.mirrorToEnv()` mutated
 *   `process.env.CLAUDE_CODE_OAUTH_TOKEN` as a shared global. Two concurrent
 *   `query()` calls holding leases on different CCT slots would race each
 *   other — whichever wrote last won, leaking one tenant's token into the
 *   other tenant's subprocess. `buildQueryEnv()` replaces that with a
 *   per-spawn env map, scoped to a single `query()` invocation.
 *
 * Layering (last write wins):
 *   1. The allow-listed part of `process.env` ({@link inheritedAgentEnv}: PATH, HOME, the locale, config
 *      locations …) — never the bot's `.env` secrets, which the agent's shell would otherwise inherit.
 *   2. Operator-controlled additional env from `config.json#claude.env`,
 *      installed via {@link setQueryEnvAdditional}. Operator intent overrides
 *      the inherited shell environment.
 *   3. Auth backend (`config.auth.mode`):
 *        - `'ccp'` (default): `CLAUDE_CODE_OAUTH_TOKEN = lease.accessToken`.
 *          ALWAYS last — defense in depth even if the load-time denylist in
 *          `parseClaudeEnv` is bypassed, the lease's fresh token cannot be
 *          overridden by config.
 *        - `'llmux'`: set `ANTHROPIC_BASE_URL` + `ANTHROPIC_API_KEY` and remove
 *          competing credentials/provider selectors so llmux owns upstream auth.
 *          The lease token is unused in this mode. When the dispatch has a user
 *          identity, BOTH values come from `opts.llmuxTenant` — the
 *          triggering user's own llmux client key and the daemon that issued
 *          it, taken as an atomic pair so a mid-dispatch daemon flip can never
 *          combine one daemon's key with another's URL (the flip applies from
 *          the next dispatch, matching auth-runtime's "in-flight calls keep the
 *          env they were built with" contract). Without a tenant lease the live
 *          settings + shared key are used — what identity-less system
 *          dispatches run on (the legacy tenant).
 *
 * Contract:
 *   - NEVER mutates `process.env`.
 *   - Returns a new object each call; callers hold no aliases to a shared
 *     map, so parallel calls are trivially isolated.
 *   - In ccp mode, `CLAUDE_CODE_OAUTH_TOKEN` is set to `lease.accessToken`.
 *     For both current lease kinds (`setup_token`, `oauth_credentials`) this
 *     is the value the Agent SDK hands to the Claude CLI over OAuth.
 *   - In llmux mode, the `LLMUX_COMPETING_ENV_KEYS` credentials/provider
 *     selectors are removed after both layers, and `authorization` /
 *     `x-api-key` lines are filtered out of `ANTHROPIC_CUSTOM_HEADERS`.
 *   - No other `process.env` variable is copied: the operator-controlled
 *     additional env is the only way to hand an agent another one.
 *
 * Non-goals for this module (tracked in #575 PR-2 / v2.1):
 *   - `api_key` lease kind + `ANTHROPIC_API_KEY` env var.
 *   - `CLAUDE_CONFIG_DIR` credential-directory isolation.
 */
export function buildQueryEnv(lease: SlotAuthLease, opts?: QueryEnvOptions): QueryEnvResult {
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

  // Layer 1c — a host that selected Bedrock or Vertex hands the CLI that provider's own settings (ccp mode: llmux owns
  // routing and removes the selectors below).
  if (getAuthMode() !== 'llmux') Object.assign(env, providerEnv(process.env, _additionalEnv));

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
  // value (layers 1–2) still wins, e.g. for local debugging. Set before the
  // auth-backend branch so both llmux and ccp dispatches carry it.
  if (env.HOOKS_PROXY_ENABLED === undefined) {
    env.HOOKS_PROXY_ENABLED = 'true';
  }

  // Layer 3 — auth backend. Read from the RUNTIME state (auth-runtime.ts),
  // not static config: `auth llmux|cct` flips the mode live and the flip must
  // apply to the next dispatch without a restart. AUTH_MODE env remains the
  // boot-time default only.
  if (getAuthMode() === 'llmux') {
    // llmux mode: the local proxy (https://github.com/2lab-ai/llmux) owns the
    // real upstream account pool. Point the SDK at it with the caller's llmux
    // key and remove competing credentials/provider selectors from the child
    // environment. `lease.accessToken` is intentionally
    // unused here; the synthetic llmux lease carries the placeholder key for
    // symmetry only.
    // Per-user tenant credential when the dispatch knows who triggered it (so
    // llmux meters that user separately), else the live shared settings. URL
    // and key ALWAYS come from the same source — mixing a tenant key with a
    // different daemon's URL 401s instead of degrading to the shared key.
    const llmux = getLlmuxSettings();
    const tenant = opts?.llmuxTenant;
    env.ANTHROPIC_BASE_URL = tenant ? tenant.baseUrl : llmux.baseUrl;
    env.ANTHROPIC_API_KEY = tenant ? tenant.secret : llmux.apiKey;
    isolateLlmuxAuth(env);
    return { env };
  }

  // ccp mode (default) — lease token override. ALWAYS last. Defense in depth:
  // even if a future code path forgets to deny `CLAUDE_CODE_OAUTH_TOKEN` at
  // load time, the lease's fresh token wins here. process.env is never touched.
  env.CLAUDE_CODE_OAUTH_TOKEN = lease.accessToken;

  return { env };
}

// ── remote mode: a turn placed on a node (#1531, .prd/42 §5, R7 · R10) ─────────────────────────────────────────────

/**
 * Where the main side's LLM proxy sends a node turn's calls, and with what credential: the turn's own upstream,
 * read from the env the main side built for it (the card owner's llmux tenant, or the lease) and fixed for the turn.
 * The node never holds any of it.
 */
export interface LlmUpstream {
  /** Origin (and base path) of the upstream, no trailing slash: `/v1/messages` is appended. */
  readonly baseUrl: string;
  /** The credential headers the main side attaches, last. */
  readonly headers: Readonly<Record<string, string>>;
  /** `anthropic-beta` values the credential needs (an OAuth token needs its beta). */
  readonly betas?: readonly string[];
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

const ANTHROPIC_API_ORIGIN = 'https://api.anthropic.com';
const OAUTH_BETA = 'oauth-2025-04-20';

/**
 * The upstream a turn's env points at, as the CLI would use it: `ANTHROPIC_API_KEY` → `x-api-key` (llmux: the tenant
 * key), else `ANTHROPIC_AUTH_TOKEN` → bearer, else the lease's `CLAUDE_CODE_OAUTH_TOKEN` → bearer with the OAuth beta.
 * `ANTHROPIC_BASE_URL` or Anthropic's API. The operator's `ANTHROPIC_CUSTOM_HEADERS` ride along (never an auth header:
 * the credential above is the one). Throws when the env holds no credential.
 */
export function llmUpstreamOf(env: Readonly<Record<string, string | undefined>>): LlmUpstream {
  const baseUrl = (env.ANTHROPIC_BASE_URL?.trim() || ANTHROPIC_API_ORIGIN).replace(/\/+$/, '');
  const headers: Record<string, string> = {};
  for (const line of (env.ANTHROPIC_CUSTOM_HEADERS ?? '').split(/\r?\n/)) {
    const at = line.indexOf(':');
    if (at <= 0) continue;
    const name = line.slice(0, at).trim().toLowerCase();
    const value = line.slice(at + 1).trim();
    if (!name || name === 'authorization' || name === 'x-api-key' || !/^[!#$%&'*+.^_`|~0-9a-z-]+$/.test(name)) continue;
    headers[name] = value;
  }
  if (env.ANTHROPIC_API_KEY) return { baseUrl, headers: { 'x-api-key': env.ANTHROPIC_API_KEY, ...headers } };
  if (env.ANTHROPIC_AUTH_TOKEN) {
    return { baseUrl, headers: { authorization: `Bearer ${env.ANTHROPIC_AUTH_TOKEN}`, ...headers } };
  }
  if (env.CLAUDE_CODE_OAUTH_TOKEN) {
    return {
      baseUrl,
      headers: { authorization: `Bearer ${env.CLAUDE_CODE_OAUTH_TOKEN}`, ...headers },
      betas: [OAUTH_BETA],
    };
  }
  throw new Error('the turn env holds no LLM credential: a node turn cannot be served');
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
