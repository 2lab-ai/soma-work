import type { LlmuxLogger } from './logger';
import { plainAddress } from './loopback';
import type { LlmuxConnection } from './settings';

/**
 * Thin typed client for the llmux daemon's admin API
 * (https://github.com/2lab-ai/llmux, `src/proxy/server.rs`).
 *
 * Endpoints used:
 *   - `GET  /llmux/status`                        → {@link LlmuxStatus}
 *   - `POST /llmux/switch`  `{account}`           → manual account switch
 *   - `POST /llmux/add-account` `{api_key,name?}` → add an api-key account
 *   - `POST /llmux/remove-account` `{name,confirm:true}` → remove an account
 *   - `POST /llmux/save-mode` `{until}`            → save mode on (epoch s) / off (null)
 *   - `GET  /llmux/me`  (the user's own key)       → {@link LlmuxMe}
 *
 * Auth: these are CONTROL-plane endpoints, which multi-tenant llmux gates on an
 * admin credential for every peer — the loopback exemption applies to the data
 * plane only. We send the connection's `adminKey()` as `x-api-key`; see
 * `settings.ts` for how the admin credential is resolved. The one
 * exception is `/llmux/me` ({@link fetchMyPools}), which a person's own issued
 * key may read and which must never be asked with the admin key.
 *
 * What reads takes an optional `baseUrl` (the Settings modal tries a
 * *candidate* URL before saving it); what changes llmux always goes to the
 * live address.
 */

/** One `seven_day` window from `/llmux/status`. */
export interface LlmuxWindow {
  /** 0..1 effective utilization (llmux emits a ratio, not a percent). */
  utilization: number;
  /** Unix epoch seconds. */
  resets_at: number;
  resets_in_secs: number;
}

/**
 * One model-scoped weekly window from `/llmux/status` (`fable_weekly` /
 * `scoped_limits[]`). Same shape as {@link LlmuxWindow} plus:
 *   - `scope_label` — present only in the generic `scoped_limits` list
 *     (e.g. `"Fable"`); `fable_weekly` omits it (it IS the Fable entry).
 *   - `severity` / `is_active` — llmux's own read of the window
 *     (`"ok" | "warning" | "critical"` etc.).
 * Additive fields — older llmux versions don't emit these at all.
 */
export interface LlmuxScopedWindow extends LlmuxWindow {
  scope_label?: string;
  severity?: string;
  is_active?: boolean;
}

export interface LlmuxAccount {
  name: string;
  /** Credential kind: 'oauth' | 'apikey' | 'codex' | 'grok' | 'openrouter'. */
  type: string;
  /** Backend group: 'claude' | 'codex' | 'grok' | 'openrouter' (extensible). */
  group?: string;
  /** 'active' | 'ok' | 'cooldown' | 'auth_failed'. */
  status: string;
  /** 1-based scheduler selection order. */
  order: number;
  /** Blocking reason for ineligible accounts, null/absent otherwise. */
  blocked?: string | null;
  /** The weekly window. There is no 5-hour window (2026-11): a `five_hour` an older llmux still sends is not read. */
  seven_day?: LlmuxWindow | null;
  /**
   * Model-scoped weekly windows (additive, llmux ≥ status-v2). `fable_weekly`
   * is the "Fable" entry surfaced for convenient reads; `scoped_limits` is
   * the full generic list (each entry carries `scope_label`) so future scoped
   * models appear without a schema change. Absent on older llmux.
   */
  fable_weekly?: LlmuxScopedWindow | null;
  scoped_limits?: LlmuxScopedWindow[];
  /** Observed Codex manual reset entitlements; absent counters mean unknown. Read-only here. */
  usage_control?: {
    available_resets?: number;
    applicable_resets?: number;
    last_refresh_ms?: number;
    last_error?: string;
    pending_request_id?: string;
  } | null;
  cooldown_until?: number | null;
  /**
   * Exact Claude plan (Anthropic `rate_limit_tier`, e.g. `default_claude_max_20x`),
   * reported by llmux ≥ 0.2.26 (`.prd/25`). Additive; absent from older daemons.
   * Read by the dashboard tier map (`tiers.ts`) after the operator's own map.
   */
  rate_limit_tier?: string;
  /** Codex plan (`chatgpt_plan_type`: `pro` = $200, `promax` = $500), llmux ≥ 0.2.26. */
  plan_type?: string;
  /** llmux's short plan label (`max20`, `max5`, `pro`, `promax`), llmux ≥ 0.2.26. Display only. */
  plan?: string;
  /** When llmux last measured this account's usage windows (epoch ms). */
  last_refresh_ms?: number;
  in_flight?: number;
  totals?: { requests: number; input_tokens: number; output_tokens: number };
}

/**
 * llmux save mode (`/llmux/status` `save_mode`, llmux ≥ save-mode): until
 * `until`, accounts whose weekly window resets after it are held like a pause
 * (their `blocked` reads "saved …"). Absent from older llmux.
 */
export interface LlmuxSaveMode {
  /** Cutoff, epoch seconds; null when off. Kept after it passes. */
  until: number | null;
  /** The cutoff is still ahead. */
  active: boolean;
  /** Accounts held right now. */
  held: number;
}

export interface LlmuxStatus {
  version?: string;
  pid?: number;
  uptime_secs?: number;
  port?: number;
  email_anonymous?: boolean;
  /** Representative current account name (claude slot if present). */
  current: string | null;
  current_by_group?: Record<string, string>;
  /** Additive — absent from llmux without save mode. */
  save_mode?: LlmuxSaveMode;
  accounts: LlmuxAccount[];
}

export class LlmuxClientError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'LlmuxClientError';
  }
}

const DEFAULT_TIMEOUT_MS = 5_000;

/**
 * One entry of `GET /llmux/models` (llmux ≥ 0.2.17).
 *
 * `group` routes the id to a backend account pool (`'claude' | 'codex' |
 * 'grok'` today — future groups appear without a schema change).
 * `max_context` can be `null` (unknown) and `efforts` can be empty.
 */
export interface LlmuxModelEntry {
  id: string;
  aliases: string[];
  name: string;
  efforts: string[];
  max_context: number | null;
  group: string;
  /** `text`, `image`, `audio` — what llmux delivers to the model (llmux `.prd/29-audio-input.md`); absent on older llmux. */
  input_modalities?: string[];
}

/** A model as `GET /llmux/models` answers it: an id for certain, the rest as this llmux knows it — not checked. */
export type LlmuxModelRow = Pick<LlmuxModelEntry, 'id'> & { [K in Exclude<keyof LlmuxModelEntry, 'id'>]?: unknown };

/**
 * One subscription of a pool as `GET /llmux/me` shows it to the key's holder
 * (llmux account-lending trace T4).
 */
export interface LlmuxMeMember {
  /** `<group> #<n>` for a non-admin key (no account name or email reaches it); the account name for an admin key. */
  label: string;
  group: string;
  /** llmux's short plan label (`max20`, `pro`, …); null when unknown. */
  plan: string | null;
  /** Weekly used fraction 0–1; null without a reading, 0 once the window has reset. */
  used: number | null;
  /** Weekly reset, epoch seconds; null without a reading and once it has passed. */
  resets_at: number | null;
  /** `ready` · `active` · `paused` · `cooling down` · `loan ended` · `login failed` · `spent` · `stale`. */
  state: string;
  /** This subscription is its lane's current one. */
  current: boolean;
  /** Loan end, epoch seconds; null when the subscription is not lent. */
  until: number | null;
}

export interface LlmuxMePool {
  /** `key:<id>`, a pool name, or `shared`. */
  pool: string;
  /** The key's name, the pool name, or `global`. */
  label: string;
  /** The mode the pool's lanes select in (`default`, `round-robin`). */
  mode: string;
  members: LlmuxMeMember[];
}

/** `GET /llmux/me` — the pools one issued key is served from. */
export interface LlmuxMe {
  key: { id: string; name: string };
  /** Walk order: the key's own pool, its extra pools, `shared` last. */
  order: LlmuxMePool[];
  /**
   * The last request a subscription served for this key (status < 400), null
   * before the first. `pool_label` is null when that pool has since left the
   * key's order; `member` is null when that subscription has since left the pool.
   */
  last_served: { at: number; group: string; pool_label: string | null; member: string | null } | null;
}

/** {@link fetchMyPools} outcome. `unsupported`: the daemon has no `/llmux/me`. */
export type MyPoolsResult = { kind: 'ok'; me: LlmuxMe } | { kind: 'unsupported' };

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object';

/**
 * The refusal a daemon older than `/llmux/me` gives a non-admin key on every
 * `/llmux/*` path — its admin gate answers before any route exists.
 */
const ADMIN_GATE_MESSAGE = 'admin credential required for llmux control endpoints';

/** The admin API of the llmux at `connection`, plus the one call a person's own key makes (`fetchMyPools`). */
export function createLlmuxClient({ connection, logger }: { connection: LlmuxConnection; logger: LlmuxLogger }) {
  async function request<T>(
    method: 'GET' | 'POST',
    pathName: string,
    /** `apiKey`: send this credential instead of the admin one (a user's own key, {@link fetchMyPools}). */
    opts?: { baseUrl?: string; body?: unknown; timeoutMs?: number; apiKey?: string },
  ): Promise<T> {
    const base = (opts?.baseUrl ?? connection.settings().baseUrl).replace(/\/+$/, '');
    const url = `${base}${pathName}`;
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(new Error(`llmux ${method} ${pathName} timed out`)),
      opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    );
    try {
      const res = await fetch(url, {
        method,
        headers: {
          'content-type': 'application/json',
          // Control-plane endpoints (`/llmux/*` except `/llmux/models`) require
          // an ADMIN credential even on loopback since llmux went multi-tenant
          // (llmux #22) — the loopback exemption only covers the data plane. So
          // send the admin key, not the data-plane one: `adminKey()`
          // returns the operator-set key when there is one and otherwise falls
          // back to the co-located llmux config's `proxy.api_key` (which llmux
          // resolves to admin) when the operator left the placeholder.
          //
          // Resolved against `base`, NOT the live setting: `opts.baseUrl` (the
          // Settings modal's candidate probe) can address another host while the
          // persisted setting is still loopback, and the local llmux config's key
          // must never leave this machine.
          //
          // A caller that brings its own key (`fetchMyPools`, a user's issued
          // key) sends that one and never resolves the admin credential.
          'x-api-key': opts?.apiKey ?? connection.adminKey(base),
        },
        body: opts?.body === undefined ? undefined : JSON.stringify(opts.body),
        signal: controller.signal,
      });
      const text = await res.text();
      if (!res.ok) {
        // llmux error bodies are `{"type":"error","error":{"message": …}}` —
        // surface the inner message when present.
        let detail = text.slice(0, 300);
        try {
          const parsed = JSON.parse(text) as { error?: { message?: string } };
          if (parsed?.error?.message) detail = parsed.error.message;
        } catch {
          /* keep raw body slice */
        }
        throw new LlmuxClientError(`llmux ${method} ${pathName} → ${res.status}: ${detail}`, res.status);
      }
      return JSON.parse(text) as T;
    } catch (err) {
      if (err instanceof LlmuxClientError) throw err;
      const message = err instanceof Error ? err.message : String(err);
      throw new LlmuxClientError(`llmux unreachable at ${plainAddress(base)} (${message})`);
    } finally {
      clearTimeout(timer);
    }
  }

  /** `GET /llmux/status` — pool snapshot: accounts, usage windows, current. */
  async function fetchLlmuxStatus(opts?: { baseUrl?: string; timeoutMs?: number }): Promise<LlmuxStatus> {
    return request<LlmuxStatus>('GET', '/llmux/status', opts);
  }

  /**
   * Cheap reachability probe — `true` iff `GET /llmux/status` answers 2xx
   * within the (short) timeout. Never throws.
   */
  async function isLlmuxUp(baseUrl?: string, timeoutMs = 1_500): Promise<boolean> {
    try {
      await fetchLlmuxStatus({ baseUrl, timeoutMs });
      return true;
    } catch (err) {
      logger.debug(`llmux probe failed: ${(err as Error).message}`);
      return false;
    }
  }

  /**
   * `GET /llmux/models` — the model catalog llmux is willing to serve.
   * Returns the `.models` array; entries lacking a non-empty string `id` are
   * dropped (defensive — the consumer keys everything off `id`). An answer with
   * no such array, or with entries and not one usable, throws: read as an empty
   * catalog it would replace the models the caller already knows.
   */
  async function fetchLlmuxModels(opts?: { baseUrl?: string; timeoutMs?: number }): Promise<LlmuxModelRow[]> {
    const payload = await request<{ models?: unknown }>('GET', '/llmux/models', opts);
    const models = payload?.models;
    if (!Array.isArray(models)) throw new LlmuxClientError('llmux GET /llmux/models → 200 without a models list');
    const usable = models.filter(
      (entry): entry is LlmuxModelRow => isObject(entry) && typeof entry.id === 'string' && entry.id.trim() !== '',
    );
    if (models.length > 0 && usable.length === 0) {
      throw new LlmuxClientError('llmux GET /llmux/models → 200 with no entry that has an id');
    }
    return usable;
  }

  /** `POST /llmux/switch` — manual account switch. 409 → LlmuxClientError with the scheduler's refusal reason. */
  async function switchLlmuxAccount(account: string): Promise<{ ok: boolean; current: string }> {
    return request('POST', '/llmux/switch', { body: { account } });
  }

  /** `POST /llmux/add-account` — add (upsert) an api-key account. Name optional (server assigns `api-N`). */
  async function addLlmuxAccount(args: {
    apiKey: string;
    name?: string;
  }): Promise<{ ok: boolean; name: string; type: string; added: boolean }> {
    return request('POST', '/llmux/add-account', {
      body: { api_key: args.apiKey, ...(args.name ? { name: args.name } : {}) },
    });
  }

  /**
   * `POST /llmux/save-mode` — save mode on until `until` (epoch seconds; llmux
   * refuses a past cutoff or one more than 30 days out with 400) or off (`null`).
   */
  async function setLlmuxSaveMode(until: number | null): Promise<{ ok: boolean; save_mode: LlmuxSaveMode }> {
    return request('POST', '/llmux/save-mode', { body: { until } });
  }

  /**
   * `GET /llmux/me` with `tenantKey` — a person's own issued key — at `baseUrl`,
   * the daemon that issued it. Never sends the admin key: an empty key is
   * refused before any request.
   *
   * A daemon without the endpoint reads as `unsupported`: 404, or the older
   * daemon's admin-gate 403 ({@link ADMIN_GATE_MESSAGE}). A daemon with the
   * endpoint answers 403 only for a request it treats as keyless — on loopback
   * that includes a key it does not know (rotated outside the bot) — so any
   * other 403 throws like 401 (revoked or suspended), a timeout or a malformed
   * body: {@link LlmuxClientError} with the status, as the other calls do.
   */
  async function fetchMyPools(
    baseUrl: string,
    tenantKey: string,
    opts?: { timeoutMs?: number },
  ): Promise<MyPoolsResult> {
    if (!tenantKey.trim()) throw new LlmuxClientError("llmux GET /llmux/me needs the user's own key");
    let payload: unknown;
    try {
      payload = await request<unknown>('GET', '/llmux/me', { baseUrl, apiKey: tenantKey, timeoutMs: opts?.timeoutMs });
    } catch (err) {
      if (err instanceof LlmuxClientError) {
        if (err.status === 404) return { kind: 'unsupported' };
        if (err.status === 403 && err.message.includes(ADMIN_GATE_MESSAGE)) return { kind: 'unsupported' };
      }
      throw err;
    }
    if (!isObject(payload) || !Array.isArray(payload.order) || !payload.order.every(isObject)) {
      throw new LlmuxClientError('llmux GET /llmux/me → 200 without an order list');
    }
    const order = payload.order.map((pool) => ({
      ...pool,
      members: Array.isArray(pool.members) ? pool.members.filter(isObject) : [],
    }));
    const lastServed = isObject(payload.last_served) ? payload.last_served : null;
    return { kind: 'ok', me: { ...payload, order, last_served: lastServed } as unknown as LlmuxMe };
  }

  /** `POST /llmux/remove-account` — remove an account. `confirm:true` is mandatory (llmux refuses silent deletes). */
  async function removeLlmuxAccount(name: string): Promise<{ ok: boolean }> {
    return request('POST', '/llmux/remove-account', { body: { name, confirm: true } });
  }

  return {
    fetchLlmuxStatus,
    isLlmuxUp,
    fetchLlmuxModels,
    switchLlmuxAccount,
    addLlmuxAccount,
    setLlmuxSaveMode,
    fetchMyPools,
    removeLlmuxAccount,
  };
}

export type LlmuxClient = ReturnType<typeof createLlmuxClient>;
