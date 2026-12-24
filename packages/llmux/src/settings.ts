import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { LlmuxLogger } from './logger';

/** The client key that means "none set": llmux ignores a client key on loopback. */
export const LLMUX_PLACEHOLDER_API_KEY = 'llmux-local';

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

/** Where the client and the tenant keys read the live connection from, on every call. */
export interface LlmuxConnection {
  /** Live llmux settings (defensive copy). */
  settings(): LlmuxSettings;
  /** Credential for llmux's control plane at `targetBaseUrl` (default: the live address). */
  adminKey(targetBaseUrl?: string): string;
}

/**
 * The live settings: `defaults` until an admin changes them, then the file. A
 * change applies to the next call with no restart.
 *
 * Persistence: one JSON file, written atomically (tmp + rename) on every change
 * and loaded once at first read. Only its `llmux` object is this store's: a
 * save keeps every other field.
 *
 * Concurrency: single mutation point, plain in-memory object reads — Node's
 * single-threaded event loop makes torn reads impossible. Processes that share
 * the file do not share the live state.
 */
export interface LlmuxSettingsStore extends LlmuxConnection {
  /**
   * Update the live settings (partial — omitted/blank fields keep their
   * current value, mirroring llmux's own `POST /llmux/settings` contract).
   */
  update(change: { baseUrl?: string; apiKey?: string }): LlmuxSettings;
  /** Forget the live state; the next read loads the file again. For tests. */
  reset(): void;
}

export interface LlmuxSettingsStoreOptions {
  /** The settings file. Asked once, at first use. */
  file: () => string;
  /** The settings of a host with no file (its environment). Asked at each load. */
  defaults: () => LlmuxSettings;
  logger: LlmuxLogger;
}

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

export function createLlmuxSettings({ file, defaults, logger }: LlmuxSettingsStoreOptions): LlmuxSettingsStore {
  let _state: LlmuxSettings | null = null;
  let _file: string | null = null;
  /**
   * Cached result of the llmux-config file read used by `adminKey`.
   * `key` is `null` when no candidate file yielded a usable `proxy.api_key`.
   * Short TTL so an operator who starts/edits llmux does not need a restart,
   * while a per-call key lookup stays free of syscalls.
   */
  let _llmuxConfigKeyCache: { key: string | null; readAtMs: number } | null = null;

  function storePath(): string {
    if (_file === null) _file = file();
    return _file;
  }

  /** The file's own object, or null when there is none to read. Never throws — a corrupt file logs. */
  function readStored(): Record<string, unknown> | null {
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(storePath(), 'utf-8'));
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        logger.warn(`${path.basename(storePath())} unreadable (${(err as Error).message}); using the defaults`);
      }
      return null;
    }
  }

  /** Persisted settings over the defaults; a missing or blank field keeps the default. */
  function load(): LlmuxSettings {
    const settings: LlmuxSettings = { ...defaults() };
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

  function live(): LlmuxSettings {
    return { ...state() };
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
   * Credential for llmux's CONTROL plane (`/llmux/*`).
   *
   * llmux requires an ADMIN credential on every control endpoint — including
   * loopback callers (llmux `src/proxy/server.rs` client_auth), unlike the data
   * plane which lets loopback through as the `local` tenant. So the placeholder
   * data-plane key is NOT sufficient here.
   *
   * Resolution:
   *   1. An operator-set key (settings file or defaults) always wins — an explicit key is an explicit choice.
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
   *   Callers with a per-request baseUrl override (the client's probe of a
   *   candidate address) MUST pass it — the live setting can be loopback while the
   *   request goes off-host. Omitted → the live setting.
   */
  function adminKey(targetBaseUrl?: string): string {
    const { apiKey, baseUrl } = live();
    if (apiKey.trim() !== '' && apiKey !== LLMUX_PLACEHOLDER_API_KEY) return apiKey;
    if (!isLoopbackBaseUrl(targetBaseUrl?.trim() || baseUrl)) return apiKey;

    const now = Date.now();
    if (_llmuxConfigKeyCache === null || now - _llmuxConfigKeyCache.readAtMs >= LLMUX_CONFIG_KEY_TTL_MS) {
      _llmuxConfigKeyCache = { key: readLlmuxConfigApiKey(), readAtMs: now };
    }
    return _llmuxConfigKeyCache.key ?? apiKey;
  }

  function update(change: { baseUrl?: string; apiKey?: string }): LlmuxSettings {
    const s = state();
    const baseUrl = change.baseUrl?.trim();
    const apiKey = change.apiKey?.trim();
    if (baseUrl) s.baseUrl = baseUrl.replace(/\/+$/, '');
    if (apiKey) s.apiKey = apiKey;
    persist(s);
    logger.info(`llmux settings updated: baseUrl=${s.baseUrl}`);
    return { ...s };
  }

  return {
    settings: live,
    adminKey,
    update,
    reset(): void {
      _state = null;
      _file = null;
      _llmuxConfigKeyCache = null;
    },
  };
}
