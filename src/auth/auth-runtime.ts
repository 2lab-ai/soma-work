import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { config, LLMUX_PLACEHOLDER_API_KEY } from '../config';
import { Logger } from '../logger';

const logger = new Logger('AuthRuntime');

/**
 * The bot's llmux connection: where llmux is and the client key it is called with.
 *
 * Every model call goes through llmux (https://github.com/2lab-ai/llmux), which
 * owns the provider accounts. `ANTHROPIC_BASE_URL` / `ANTHROPIC_API_KEY` in the
 * environment are the defaults at boot; an admin changes the live values on the
 * `auth` card, and the change applies to the NEXT dispatch with no restart.
 *
 * Persistence: `data/auth-runtime.json`, written atomically (tmp + rename) on
 * every change, loaded once at first read; it wins over the environment. An
 * older build also kept a `mode` there — it is not read, and a save keeps every
 * field it does not own.
 *
 * Concurrency: single mutation point, plain in-memory object reads — Node's
 * single-threaded event loop makes torn reads impossible. Multi-process
 * deployments share the file but not live state.
 */
export interface LlmuxSettings {
  /** llmux base URL (`ANTHROPIC_BASE_URL` for SDK subprocesses + admin API host). */
  baseUrl: string;
  /**
   * Client key for llmux (`ANTHROPIC_API_KEY` for SDK subprocesses, `x-api-key`
   * for the llmux admin API). llmux ignores the value on loopback; non-loopback
   * llmux validates it against its `proxy.api_key`.
   */
  apiKey: string;
}

/** Default on-disk location, under DATA_DIR. */
function defaultAuthRuntimePath(): string {
  const dataDir = process.env.DATA_DIR || './data';
  return path.join(dataDir, 'auth-runtime.json');
}

let _state: LlmuxSettings | null = null;
let _storePath: string | null = null;

function storePath(): string {
  if (_storePath === null) _storePath = defaultAuthRuntimePath();
  return _storePath;
}

/** The file's own object, or null when there is none to read. Never throws — a corrupt file logs. */
function readStored(): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(storePath(), 'utf-8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      logger.warn(`auth-runtime.json unreadable (${(err as Error).message}); using env defaults`);
    }
    return null;
  }
}

/** Persisted settings over the env defaults; a missing or blank field keeps the default. */
function load(): LlmuxSettings {
  const settings: LlmuxSettings = { ...config.auth.llmux };
  const stored = readStored()?.llmux as { baseUrl?: unknown; apiKey?: unknown } | undefined;
  if (typeof stored?.baseUrl === 'string' && stored.baseUrl.trim() !== '') settings.baseUrl = stored.baseUrl.trim();
  if (typeof stored?.apiKey === 'string' && stored.apiKey.trim() !== '') settings.apiKey = stored.apiKey.trim();
  logger.info(`llmux settings loaded: baseUrl=${settings.baseUrl}`);
  return settings;
}

/** Atomic persist (tmp + rename). Failure logs but never blocks the live change. */
function persist(settings: LlmuxSettings): void {
  try {
    const target = storePath();
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const tmp = `${target}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, `${JSON.stringify({ ...readStored(), llmux: settings }, null, 2)}\n`, 'utf-8');
    fs.renameSync(tmp, target);
  } catch (err) {
    logger.error(`Failed to persist llmux settings: ${(err as Error).message}`);
  }
}

function state(): LlmuxSettings {
  if (_state === null) _state = load();
  return _state;
}

/** Live llmux settings (defensive copy). */
export function getLlmuxSettings(): LlmuxSettings {
  return { ...state() };
}

/**
 * Cached result of the llmux-config file read used by {@link getLlmuxAdminKey}.
 * `key` is `null` when no candidate file yielded a usable `proxy.api_key`.
 * Short TTL so an operator who starts/edits llmux does not need a restart,
 * while a per-dispatch key lookup stays free of syscalls.
 */
let _llmuxConfigKeyCache: { key: string | null; readAtMs: number } | null = null;
const LLMUX_CONFIG_KEY_TTL_MS = 60_000;

/**
 * Candidate paths of llmux's OWN config file, in llmux's resolution order
 * (llmux `src/config/mod.rs`): `$LLMUX_CONFIG`, else
 * `$XDG_CONFIG_HOME/llmux.json`, else `~/.config/llmux.json`.
 *
 * Reading these external-tool env names directly is a deliberate, documented
 * exception to the `SOMA_`-prefixed-config rule (rules/config.md §5): they are
 * llmux's variables, not ours — re-declaring them under a `SOMA_` name would
 * create a second source of truth for someone else's config path.
 */
function llmuxConfigCandidates(): string[] {
  const explicit = process.env.LLMUX_CONFIG?.trim();
  const xdg = process.env.XDG_CONFIG_HOME?.trim();
  return [
    ...(explicit ? [explicit] : []),
    path.join(xdg && xdg !== '' ? xdg : path.join(os.homedir(), '.config'), 'llmux.json'),
  ];
}

/** First candidate file with a non-empty `.proxy.api_key`, else null. Never throws. */
function readLlmuxConfigApiKey(): string | null {
  for (const candidate of llmuxConfigCandidates()) {
    try {
      const parsed = JSON.parse(fs.readFileSync(candidate, 'utf-8')) as { proxy?: { api_key?: unknown } };
      const key = parsed?.proxy?.api_key;
      if (typeof key === 'string' && key.trim() !== '') return key.trim();
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT') {
        logger.warn(`llmux config ${candidate} unreadable (${(err as Error).message}); no admin key from it`);
      }
    }
  }
  return null;
}

/**
 * Whether `baseUrl` addresses a daemon on THIS host. Unparseable input is NOT
 * loopback — an unrecognized URL must never unlock the local-credential path.
 */
function isLoopbackBaseUrl(baseUrl: string): boolean {
  try {
    // Node keeps IPv6 literals bracketed in `hostname` ("[::1]").
    const host = new URL(baseUrl).hostname.replace(/^\[|\]$/g, '').toLowerCase();
    return host === 'localhost' || host === '::1' || host === '127.0.0.1' || host.startsWith('127.');
  } catch {
    return false;
  }
}

/**
 * Credential for llmux's CONTROL plane (`/llmux/*`).
 *
 * llmux requires an ADMIN credential on every control endpoint — including
 * loopback callers (llmux `src/proxy/server.rs` client_auth), unlike the data
 * plane which lets loopback through as the `local` tenant. So the placeholder
 * data-plane key is NOT sufficient here.
 *
 * Resolution:
 *   1. Operator-set `llmux.apiKey` (runtime settings / `ANTHROPIC_API_KEY`)
 *      always wins — an explicit key is an explicit choice.
 *   2. Otherwise (the operator left {@link LLMUX_PLACEHOLDER_API_KEY}) read the
 *      co-located llmux daemon's own config file and use its legacy
 *      `proxy.api_key`, which llmux resolves to admin. This mirrors llmux's own
 *      behavior for server-local CLIs, which auto-present that key. Cached for
 *      60s.
 *
 *      ONLY when the daemon this credential is about to be SENT TO is loopback.
 *      That file belongs to the llmux running on THIS host, so without the gate
 *      "placeholder apiKey + remote destination" would ship the local daemon's
 *      admin secret to a foreign host. A remote llmux must be given its own key
 *      explicitly (path 1).
 *   3. Otherwise return the placeholder unchanged (legacy behavior: harmless
 *      against single-tenant/older llmux, 403 against multi-tenant llmux —
 *      which every caller already degrades gracefully on).
 *
 * @param targetBaseUrl the URL this credential will actually be sent to.
 *   Callers with a per-request baseUrl override (llmux-client's Settings-modal
 *   candidate probe) MUST pass it — the live setting can be loopback while the
 *   request goes off-host. Omitted → the live setting.
 */
export function getLlmuxAdminKey(targetBaseUrl?: string): string {
  const { apiKey, baseUrl } = getLlmuxSettings();
  if (apiKey.trim() !== '' && apiKey !== LLMUX_PLACEHOLDER_API_KEY) return apiKey;
  if (!isLoopbackBaseUrl(targetBaseUrl?.trim() || baseUrl)) return apiKey;

  const now = Date.now();
  if (_llmuxConfigKeyCache === null || now - _llmuxConfigKeyCache.readAtMs >= LLMUX_CONFIG_KEY_TTL_MS) {
    _llmuxConfigKeyCache = { key: readLlmuxConfigApiKey(), readAtMs: now };
  }
  return _llmuxConfigKeyCache.key ?? apiKey;
}

/**
 * Update live llmux settings (partial — omitted/blank fields keep their
 * current value, mirroring llmux's own `POST /llmux/settings` contract).
 */
export function setLlmuxSettings(update: { baseUrl?: string; apiKey?: string }): LlmuxSettings {
  const s = state();
  const baseUrl = update.baseUrl?.trim();
  const apiKey = update.apiKey?.trim();
  if (baseUrl) s.baseUrl = baseUrl.replace(/\/+$/, '');
  if (apiKey) s.apiKey = apiKey;
  persist(s);
  logger.info(`llmux settings updated: baseUrl=${s.baseUrl}`);
  return { ...s };
}

/** Test-only: reset module state (and optionally point the store elsewhere). */
export function resetAuthRuntimeForTests(overridePath?: string): void {
  _state = null;
  _storePath = overridePath ?? null;
  _llmuxConfigKeyCache = null;
}
