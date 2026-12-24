import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { LlmuxLogger } from './logger';
import { isLoopbackHost, plainAddress } from './loopback';
import { isJsonObject, loadStored, saveStored } from './stored-json';

/** The client key that means "none set": llmux ignores a client key on loopback. */
export const LLMUX_PLACEHOLDER_API_KEY = 'llmux-local';
/** Keys that mean the same: empty, and what the setup guide told people to write before. */
const NO_KEY: ReadonlySet<string> = new Set(['', LLMUX_PLACEHOLDER_API_KEY, 'anything']);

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
 * Persistence: one JSON file and its `.bak`, 0600, written on every change and
 * loaded once at first read. Only its `llmux` object is this store's: a save
 * keeps every other field. A file that cannot be read, with no usable `.bak`,
 * leaves the defaults in use and is never saved over.
 *
 * Concurrency: single mutation point, plain in-memory object reads — Node's
 * single-threaded event loop makes torn reads impossible. Processes that share
 * the file do not share the live state.
 */
export interface LlmuxSettingsStore extends LlmuxConnection {
  /**
   * Update the live settings (partial — omitted/blank fields keep their
   * current value, mirroring llmux's own `POST /llmux/settings` contract).
   *
   * Throws when the change could not be saved, and the live settings stay as they
   * were: a change that lived in memory only would be gone after a restart. The
   * message is for the admin who made it.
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
 * llmux's OWN config file, resolved as llmux does
 * (llmux `src/config/mod.rs`): `$LLMUX_CONFIG`, else
 * `$XDG_CONFIG_HOME/llmux.json`, else `~/.config/llmux.json`.
 *
 * Reading these external-tool env names directly is a deliberate, documented
 * exception to the `SOMA_`-prefixed-config rule (rules/config.md §5): they are
 * llmux's variables, not ours — re-declaring them under a `SOMA_` name would
 * create a second source of truth for someone else's config path.
 */
function llmuxConfigFile(): string {
  const explicit = process.env.LLMUX_CONFIG?.trim();
  if (explicit) return explicit;
  const xdg = process.env.XDG_CONFIG_HOME?.trim();
  return path.join(xdg || path.join(os.homedir(), '.config'), 'llmux.json');
}

/**
 * Whether `baseUrl` addresses a daemon on THIS host. Unparseable input is NOT
 * loopback — an unrecognized URL must never unlock the local-credential path.
 */
function isLoopbackBaseUrl(baseUrl: string): boolean {
  try {
    return isLoopbackHost(new URL(baseUrl).hostname);
  } catch {
    return false;
  }
}

/** The settings file's content. Throws when it is not one. */
function asSettingsFile(value: unknown): Record<string, unknown> {
  if (!isJsonObject(value) || (value.llmux != null && !isJsonObject(value.llmux)))
    throw new Error('not a settings file');
  return value;
}

export function createLlmuxSettings({ file, defaults, logger }: LlmuxSettingsStoreOptions): LlmuxSettingsStore {
  let _state: LlmuxSettings | null = null;
  /** The live state is the defaults because the file could not be read. */
  let _unread = false;
  let _file: string | null = null;
  /**
   * Cached result of the llmux-config file read used by `adminKey`.
   * `key` is `null` when the file yielded no usable `proxy.api_key`.
   * Short TTL so an operator who starts/edits llmux does not need a restart,
   * while a per-call key lookup stays free of syscalls.
   */
  let _llmuxConfigKeyCache: { key: string | null; readAtMs: number } | null = null;

  function storePath(): string {
    if (_file === null) _file = file();
    return _file;
  }

  /** The file's own object, `{}` when there is none. Throws when it is there and neither it nor its `.bak` is usable. */
  function readStored(): Record<string, unknown> {
    return loadStored(storePath(), asSettingsFile) ?? {};
  }

  /** Persisted settings over the defaults; a missing or blank field keeps the default. */
  function load(): LlmuxSettings {
    const settings: LlmuxSettings = { ...defaults() };
    let stored: { baseUrl?: unknown; apiKey?: unknown } | null | undefined;
    try {
      stored = readStored().llmux as typeof stored;
      _unread = false;
    } catch (err) {
      _unread = true;
      logger.error(
        `${path.basename(storePath())} cannot be read; the defaults are used and no change is saved until it is repaired or removed: ${(err as Error).message}`,
      );
    }
    if (typeof stored?.baseUrl === 'string' && stored.baseUrl.trim() !== '') settings.baseUrl = stored.baseUrl.trim();
    if (typeof stored?.apiKey === 'string' && stored.apiKey.trim() !== '') settings.apiKey = stored.apiKey.trim();
    logger.info(`llmux settings loaded: baseUrl=${plainAddress(settings.baseUrl)}`);
    return settings;
  }

  /** Throws, in words for the admin, when `settings` could not be saved. */
  function persist(settings: LlmuxSettings): void {
    const name = path.basename(storePath());
    let stored: Record<string, unknown>;
    try {
      stored = readStored();
    } catch (err) {
      logger.error(`llmux settings not saved, ${name} cannot be read: ${(err as Error).message}`);
      throw new Error(
        `${name} on the bot's host cannot be read and is not overwritten; repair it, or remove it and its .bak, first`,
      );
    }
    try {
      // `mode` is for an older build this file may meet after a rollback: without one it would look for logins of its own.
      saveStored(storePath(), { mode: 'llmux', ...stored, llmux: settings }, logger);
    } catch (err) {
      logger.error(`llmux settings not saved: ${(err as Error).message}`);
      // The error's own message carries the path on the host; its code says as much.
      throw new Error(
        `${name} could not be written on the bot's host (${(err as NodeJS.ErrnoException).code ?? (err as Error).name})`,
      );
    }
  }

  function state(): LlmuxSettings {
    if (_state === null) _state = load();
    return _state;
  }

  function live(): LlmuxSettings {
    return { ...state() };
  }

  /** The `.proxy.api_key` of llmux's own config, null when it has none. Never throws. */
  function readLlmuxConfigApiKey(): string | null {
    const file = llmuxConfigFile();
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf-8')) as { proxy?: { api_key?: unknown } };
      const key = parsed?.proxy?.api_key;
      return typeof key === 'string' && key.trim() !== '' ? key.trim() : null;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        logger.warn(`llmux config ${file} unreadable (${(err as Error).message}); no admin key from it`);
      }
      return null;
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
    if (!NO_KEY.has(apiKey.trim())) return apiKey;
    if (!isLoopbackBaseUrl(targetBaseUrl?.trim() || baseUrl)) return apiKey;

    const now = Date.now();
    if (_llmuxConfigKeyCache === null || now - _llmuxConfigKeyCache.readAtMs >= LLMUX_CONFIG_KEY_TTL_MS) {
      _llmuxConfigKeyCache = { key: readLlmuxConfigApiKey(), readAtMs: now };
    }
    return _llmuxConfigKeyCache.key ?? apiKey;
  }

  function update(change: { baseUrl?: string; apiKey?: string }): LlmuxSettings {
    // The defaults only stand in for a file that could not be read; by now an operator may have repaired it.
    if (_unread) _state = null;
    const next = live();
    const baseUrl = change.baseUrl?.trim();
    const apiKey = change.apiKey?.trim();
    if (baseUrl) next.baseUrl = baseUrl.replace(/\/+$/, '');
    if (apiKey) next.apiKey = apiKey;
    persist(next);
    _state = next;
    logger.info(`llmux settings updated: baseUrl=${plainAddress(next.baseUrl)}`);
    return { ...next };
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
