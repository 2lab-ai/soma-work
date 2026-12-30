import { WebClient } from '@slack/web-api';
import { SLACK_CLIENT_OPTIONS } from '@soma/common/slack-client-options';
import { LLMUX_PLACEHOLDER_API_KEY } from '@soma/llmux/settings';
import { type LlmuxTierId, parseLlmuxAccountTiers } from '@soma/llmux/tiers';
import { parseBgKeepaliveMaxMs } from './agent-runtime/background-keepalive';
import { resolveIncidentEvidenceOrigin } from './incident/evidence';
import { Logger } from './logger';
import { parseReleaseNotesChannels, type ReleaseNotesChannelsConfig } from './release-notes-routes';
import { normalizeSigningSecret, SIGNING_SECRET_MIN_LENGTH } from './slack-signing-secret';

// Logger for preflight checks and config validation
const logger = new Logger('Config');

// Preflight check results
export interface PreflightResult {
  success: boolean;
  errors: string[];
  warnings: string[];
}

/**
 * Defensive boolean parser for ENV knobs (#666 P4).
 *
 * Accepted truthy: `1`, `true`, `yes`, `on` (case-insensitive, trimmed).
 * Accepted falsy:  `0`, `false`, `no`, `off` (case-insensitive, trimmed).
 * Anything else (including `undefined`/empty) returns `fallback` — unrecognized
 * non-empty values additionally log a warn so an operator typo surfaces
 * instead of silently reverting to the default.
 *
 * Exported for unit tests and reusable env parsing.
 */
export function parseBool(raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined) return fallback;
  const trimmed = raw.trim();
  if (trimmed === '') return fallback;
  const normalized = trimmed.toLowerCase();
  if (normalized === '1' || normalized === 'true' || normalized === 'yes' || normalized === 'on') {
    return true;
  }
  if (normalized === '0' || normalized === 'false' || normalized === 'no' || normalized === 'off') {
    return false;
  }
  logger.warn(`boolean env "${raw}" unrecognized; falling back to ${fallback}`);
  return fallback;
}

/**
 * Default per-session cap on pending follow-up items (`.prd/slack-agent-ui/ssot.md:93-96`).
 * 100 is a reversible choice with no measured basis (ssot §8 R1), not a limit
 * derived from Slack or storage.
 */
export const FOLLOWUP_QUEUE_CAPACITY_DEFAULT = 100;

/**
 * Typed accessor for `SOMA_FOLLOWUP_QUEUE_CAPACITY` — the ONLY read of that
 * variable in the process (`rules/config.md` §절대규칙 1, `:12` `SOMA_` prefix).
 * The follow-up queue and its host import this; neither touches `process.env`.
 *
 * A function rather than a field on {@link config} because the queue is built
 * per `SlackHandler` instance: reading at construction time keeps the value
 * correct for an agent constructed after the env is loaded, and lets the unit
 * test move the knob without re-importing this module.
 *
 * Safe integer, not merely integer: `Number.isInteger(1e21)` is `true`, and a
 * capacity of 1e21 would silently disable the visible overflow rejection the
 * contract requires (ssot §3.1) instead of raising the cap.
 */
export function getFollowupQueueCapacity(): number {
  const raw = process.env.SOMA_FOLLOWUP_QUEUE_CAPACITY;
  if (raw === undefined || raw.trim() === '') return FOLLOWUP_QUEUE_CAPACITY_DEFAULT;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    logger.warn(
      `SOMA_FOLLOWUP_QUEUE_CAPACITY="${raw}" invalid (expected positive safe integer); ` +
        `falling back to ${FOLLOWUP_QUEUE_CAPACITY_DEFAULT}`,
    );
    return FOLLOWUP_QUEUE_CAPACITY_DEFAULT;
  }
  return parsed;
}

/**
 * Typed accessor for `SOMA_BG_KEEPALIVE_MAX_MS` — the ONLY read of that
 * variable in the process (`rules/config.md` §절대규칙 1, `:12` `SOMA_` prefix).
 * How long a turn held open for the background agents it launched (#257) may
 * go without any sign of work before the agents are stopped — silence, not age
 * (#1039). There is no ceiling on age: work that keeps moving is never stopped
 * automatically. `0` disables the keepalive.
 * `ClaudeHandler` imports this and never touches `process.env`.
 *
 * A function rather than a field on {@link config}, read once per turn, so an
 * operator change applies to the next turn and a test can move the knob
 * without re-importing this module. Parsing is the pure
 * `parseBgKeepaliveMaxMs` (`agent-runtime/background-keepalive.ts`); this
 * accessor only reads the value and reports a rejected one.
 */
export function getBgKeepaliveMaxMs(): number {
  const raw = process.env.SOMA_BG_KEEPALIVE_MAX_MS;
  const { value, invalid } = parseBgKeepaliveMaxMs(raw);
  if (invalid) {
    logger.warn(
      `SOMA_BG_KEEPALIVE_MAX_MS="${raw}" invalid (expected 0 or a positive number of ms up to 2147483647); ` +
        `falling back to ${value}`,
    );
  }
  return value;
}

/**
 * Typed accessor for `SOMA_SANDBOX_ALLOW_UNAVAILABLE` — the ONLY read of that variable
 * (`rules/config.md`). Default `false`: a model session whose sandbox cannot start runs no command
 * (`failIfUnavailable: true`, `.prd/25-env-access-architecture.md` §1). `true` is the explicit,
 * logged opt-out for a host that cannot run the sandbox (a container without bubblewrap); there the
 * secret store is guarded by the policy tier alone.
 */
export function getSandboxAllowUnavailable(): boolean {
  return optOutRead(parseBool(process.env.SOMA_SANDBOX_ALLOW_UNAVAILABLE, false));
}

/**
 * Typed accessor for `SOMA_SANDBOX_WEAKER_NETWORK_ISOLATION` — the ONLY read of that variable (`rules/config.md`).
 * Default `false`: only the admin profile sets the sandbox's `enableWeakerNetworkIsolation` (macOS trustd lookups, so
 * `gh` and other Go tools can check TLS certificates). `1`/`true` sets it for every sandboxed session of the host —
 * then any of them can reach GitHub with `gh` as the bot. Read once per turn, so a change applies to the next turn.
 */
export function getSandboxWeakerNetworkIsolation(): boolean {
  return parseBool(process.env.SOMA_SANDBOX_WEAKER_NETWORK_ISOLATION, false);
}

/**
 * Whether an admin's `sandbox off` takes effect on this host (env-access WU2, #1210). Default false:
 * every model session, admins included, runs sandboxed — admins with the admin profile — so it reads
 * only its work area and the code it runs. Only the host's operator turns it on, in
 * `.env`, for an emergency; the sandbox command reports the refusal otherwise.
 */
export function getSandboxOffAllowed(): boolean {
  return optOutRead(parseBool(process.env.SOMA_SANDBOX_OFF_ALLOWED, false));
}

let sandboxOptOutSeen = false;
const optOutRead = (on: boolean): boolean => {
  sandboxOptOutSeen ||= on;
  return on;
};

/**
 * Whether a turn of this process may have run without the sandbox: one of the two opt-outs above is on, or was when it
 * was read. `admin config` changes them while the bot runs, and what a turn started then may go on.
 */
export function sandboxWasOptional(): boolean {
  const now = [getSandboxAllowUnavailable(), getSandboxOffAllowed()];
  return now.includes(true) || sandboxOptOutSeen;
}

/** As after a start of the bot (tests). */
export function forgetSandboxOptOuts(): void {
  sandboxOptOutSeen = false;
}

/**
 * Typed accessor for `SOMA_CRASH_AUTORESUME` — the ONLY read of that variable (`rules/config.md`). Default `false`:
 * after a previous process that ended without its graceful shutdown across a host boot (a panic, a power loss —
 * `src/host-boot.ts`), the boot starts no turn on its own — each session it would have resumed waits for a person
 * (재개 대기). A dev host that panicked on 2026-12-01 resumed the same builds after every reboot and panicked again.
 * An unclean end on a host that stayed up resumes either way. `true` restores the old behaviour after a host boot too.
 */
export function getCrashAutoResume(): boolean {
  return parseBool(process.env.SOMA_CRASH_AUTORESUME, false);
}

/**
 * Typed accessor for `SOMA_CRON_PRECHECK_DIR` — the ONLY read of that variable (`rules/config.md`). The one host
 * directory a cron job's precheck script may live in (`src/cron-precheck.ts`). Unset or blank ⇒ `undefined`: the
 * feature is off, and a job that has a precheck does not fire.
 */
export function getCronPrecheckDir(): string | undefined {
  const raw = process.env.SOMA_CRON_PRECHECK_DIR?.trim();
  return raw ? raw : undefined;
}

/**
 * The whole environment a cron precheck script gets (`src/cron-precheck.ts`): PATH and HOME, nothing else — no Slack
 * or model credentials reach a host script.
 */
export function getCronPrecheckEnv(): NodeJS.ProcessEnv {
  return { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: process.env.HOME ?? '/tmp' };
}

/**
 * Typed accessor for `SOMA_NODE_ID` — the ONLY read of that variable (`rules/config.md`). The name this
 * node reports in its process snapshots (`src/process-monitor`). Unset ⇒ `undefined` and the caller uses
 * the host name. Set it when several nodes report to one dashboard and their host names are not the
 * names people use. Only letters, digits, `.`, `_` and `-`, up to 64 characters; anything else is ignored.
 */
export function getProcessMonitorNodeId(): string | undefined {
  const raw = process.env.SOMA_NODE_ID?.trim();
  if (!raw) return undefined;
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(raw)) {
    logger.warn('SOMA_NODE_ID is not a valid node id — using the host name');
    return undefined;
  }
  return raw;
}

/**
 * Server-side trust anchor for the Eagle incident receiver.
 *
 * Structural mirror of `IncidentRequest`'s companion type
 * `TrustedIncidentSource` in `packages/slack/src/incident-contract.ts` (the
 * SSOT). It is re-declared here rather than imported because root `src/`
 * resolves `@soma/slack/*` through the repo-root workspace symlink to the
 * package's COMPILED `dist/`, which is not guaranteed to exist when this file
 * is typechecked. Assignability is structural, so the adapter can hand this
 * value straight to the contract.
 */
export interface IncidentTrustedSource {
  readonly teamId: string;
  readonly appId: string;
  readonly botUserId: string;
  readonly botId: string;
  readonly channelIds: readonly string[];
}

/**
 * Evidence API the incident runtime may read from. Absent ⇒ no evidence
 * access. `baseUrl` is the ORIGIN returned by `resolveIncidentEvidenceOrigin`,
 * never the operator's raw string.
 */
export interface IncidentEvidenceConfig {
  readonly baseUrl: string;
}

const SLACK_CHANNEL_ID_PATTERN = /^[CGD][A-Z0-9]{1,20}$/;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

/**
 * Typed getter for `SOMA_INCIDENT_TRUSTED_SOURCE` (JSON object).
 *
 * Unset, unparseable, or incomplete ⇒ `null` (receiver disabled). Every id is
 * required and every channel must be an explicit Slack channel id: a partially
 * filled or wildcard config would widen who can drive the receiver, so it is
 * rejected outright instead of being repaired with defaults.
 *
 * Read at call time (not at module load) so an operator config change takes
 * effect on restart of the reader, and so tests can drive it.
 */
export function getIncidentTrustedSource(): IncidentTrustedSource | null {
  const raw = process.env.SOMA_INCIDENT_TRUSTED_SOURCE;
  if (raw === undefined || raw.trim() === '') return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    logger.warn('SOMA_INCIDENT_TRUSTED_SOURCE is not valid JSON — incident receiver stays disabled');
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    logger.warn('SOMA_INCIDENT_TRUSTED_SOURCE must be a JSON object — incident receiver stays disabled');
    return null;
  }

  const candidate = parsed as Record<string, unknown>;
  const { teamId, appId, botUserId, botId, channelIds } = candidate;
  if (![teamId, appId, botUserId, botId].every(isNonEmptyString)) {
    logger.warn('SOMA_INCIDENT_TRUSTED_SOURCE needs teamId/appId/botUserId/botId — incident receiver stays disabled');
    return null;
  }
  if (!Array.isArray(channelIds) || channelIds.length === 0) {
    logger.warn('SOMA_INCIDENT_TRUSTED_SOURCE needs a non-empty channelIds list — incident receiver stays disabled');
    return null;
  }
  if (!channelIds.every((id) => typeof id === 'string' && SLACK_CHANNEL_ID_PATTERN.test(id))) {
    logger.warn('SOMA_INCIDENT_TRUSTED_SOURCE channelIds must be exact Slack channel ids — receiver stays disabled');
    return null;
  }

  return {
    teamId: teamId as string,
    appId: appId as string,
    botUserId: botUserId as string,
    botId: botId as string,
    channelIds: [...(channelIds as string[])],
  };
}

/**
 * Typed getter for `SOMA_INCIDENT_EVIDENCE_BASE_URL`. Unset ⇒ `null`.
 *
 * The env read lives here (config is the only place that touches
 * `process.env`); the *rule* — https, or http on loopback, origin only, no
 * credentials/query/fragment — belongs to the evidence domain and is applied
 * by `resolveIncidentEvidenceOrigin`. A rejected value disables evidence
 * access rather than degrading to the raw string.
 */
export function getIncidentEvidenceConfig(): IncidentEvidenceConfig | null {
  const raw = process.env.SOMA_INCIDENT_EVIDENCE_BASE_URL;
  if (raw === undefined || raw.trim() === '') return null;

  try {
    return { baseUrl: resolveIncidentEvidenceOrigin(raw.trim()) };
  } catch (err) {
    logger.warn(
      `SOMA_INCIDENT_EVIDENCE_BASE_URL rejected (${(err as Error)?.message ?? String(err)}) — incident evidence stays disabled`,
    );
    return null;
  }
}

/**
 * Typed getter for `SOMA_RELEASE_NOTES_CHANNELS` (grammar in
 * `release-notes-routes.ts`). Read on every call — it runs once per deploy, and
 * a cached parse would outlive the env it was read from (tests reset env per
 * file). Malformed entries are dropped individually and logged here; the
 * poster also reports them in the deploy thread.
 */
export function getReleaseNotesChannels(): ReleaseNotesChannelsConfig {
  const parsed = parseReleaseNotesChannels(process.env.SOMA_RELEASE_NOTES_CHANNELS);
  if (parsed.invalid.length > 0) {
    logger.warn('SOMA_RELEASE_NOTES_CHANNELS has malformed entries — they are ignored', { invalid: parsed.invalid });
  }
  return parsed;
}

/** The daily task-card link leak report (#835): off when no channel is set. */
export interface LinkLeakReportConfig {
  channelId?: string;
  /** Hour of day (0-23) in `timezone` at which the report posts. */
  hour: number;
  timezone: string;
  /** The App's bot login without `[bot]` — read from `GET /app` when unset. */
  botLogin?: string;
}

/** The IANA timezone report days are read in (`REPORT_TIMEZONE`, default Asia/Seoul). */
export function getReportTimezone(): string {
  return process.env.REPORT_TIMEZONE || 'Asia/Seoul';
}

export function getLinkLeakReportConfig(): LinkLeakReportConfig {
  const channel = process.env.SOMA_LINK_LEAK_REPORT_CHANNEL?.trim();
  if (channel && !SLACK_CHANNEL_ID_PATTERN.test(channel)) {
    logger.warn('SOMA_LINK_LEAK_REPORT_CHANNEL is not a Slack channel id — the link leak report is off', { channel });
  }
  const rawHour = process.env.SOMA_LINK_LEAK_REPORT_HOUR?.trim();
  const hour = rawHour !== undefined && /^\d{1,2}$/.test(rawHour) && Number(rawHour) < 24 ? Number(rawHour) : 9;
  const botLogin = process.env.SOMA_LINK_LEAK_BOT_LOGIN?.trim().replace(/\[bot\]$/, '');
  return {
    ...(channel && SLACK_CHANNEL_ID_PATTERN.test(channel) ? { channelId: channel } : {}),
    hour,
    timezone: getReportTimezone(),
    ...(botLogin ? { botLogin } : {}),
  };
}

/**
 * Typed getter for `SOMA_LLMUX_ACCOUNT_TIERS` (SSOT 2026-10-23 T10; grammar in
 * `@soma/llmux/tiers`): the operator's account → subscription tier map for
 * the dashboard cooldown timeline. Returns the operator's entries only; the
 * built-in defaults are applied last by `resolveAccountTier`. Malformed
 * entries are dropped and logged once per distinct value.
 */
let _llmuxTiersMemo: { raw: string | undefined; tiers: Record<string, LlmuxTierId> } | null = null;
export function getLlmuxAccountTiers(): Record<string, LlmuxTierId> {
  const raw = process.env.SOMA_LLMUX_ACCOUNT_TIERS;
  // Parsed (and a malformed entry warned about) once per distinct value — the
  // capacity view reads this every 30 s.
  if (_llmuxTiersMemo && _llmuxTiersMemo.raw === raw) return { ..._llmuxTiersMemo.tiers };
  const parsed = parseLlmuxAccountTiers(raw);
  if (parsed.invalid.length > 0) {
    logger.warn('SOMA_LLMUX_ACCOUNT_TIERS has malformed entries — they are ignored', { invalid: parsed.invalid });
  }
  // Operator entries only: resolveAccountTier applies the built-in defaults
  // last, so a bare-name override (`ai1=pro500`) still beats a scoped default.
  _llmuxTiersMemo = { raw, tiers: { ...parsed.tiers } };
  return { ..._llmuxTiersMemo.tiers };
}

export const config = {
  slack: {
    botToken: process.env.SLACK_BOT_TOKEN!,
    appToken: process.env.SLACK_APP_TOKEN!,
    /**
     * OPTIONAL. Only an HTTP receiver needs this — it verifies the
     * `X-Slack-Signature` header on requests Slack POSTs to a public URL.
     * This runtime speaks Socket Mode (outbound wss keyed by `SLACK_APP_TOKEN`),
     * where no signature is exchanged, so `undefined` is a valid steady state.
     * Blank / whitespace-only env values normalize to `undefined`.
     */
    signingSecret: normalizeSigningSecret(process.env.SLACK_SIGNING_SECRET),
  },
  claude: {
    /**
     * Emergency compaction model. When a non-1M model hard-fails with
     * "Prompt is too long" before the normal threshold checker can schedule
     * `/compact`, the session temporarily switches to this 1M-capable model,
     * runs `/compact`, then restores the original model.
     */
    autoFallbackCompactModel: process.env.AUTO_FALLBACK_COMPACT_MODEL || 'opus[1m]',
  },
  /**
   * llmux (https://github.com/2lab-ai/llmux) owns the provider accounts; every
   * model call goes to it. These are the boot defaults — an admin's change on
   * the `auth` card is kept in `data/auth-runtime.json` and wins
   * (`auth/auth-runtime.ts`).
   */
  auth: {
    llmux: {
      /** llmux base URL (llmux's own default port). */
      baseUrl: process.env.ANTHROPIC_BASE_URL || 'http://localhost:3456',
      /** Client key for llmux. On loopback llmux takes any value, so a sentinel stands in when it is unset. */
      apiKey: process.env.ANTHROPIC_API_KEY || LLMUX_PLACEHOLDER_API_KEY,
    },
  },
  baseDirectory: process.env.BASE_DIRECTORY || '',
  github: {
    appId: process.env.GITHUB_APP_ID || '',
    privateKey: process.env.GITHUB_PRIVATE_KEY || '',
    installationId: process.env.GITHUB_INSTALLATION_ID || '',
    token: process.env.GITHUB_TOKEN || '',
    /** #928 — watch each live session's PR after its turn (card state, merge/close notice). `SOMA_PR_WATCH=off` stops it. */
    prWatch: parseBool(process.env.SOMA_PR_WATCH, true),
    /** #930 — bot logins whose PR reviews may wake a session (`a[bot],b[bot]`). Empty (default): no bot does. */
    prWatchBots: (process.env.SOMA_PR_WATCH_BOTS || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  },
  adminUsers: (process.env.ADMIN_USERS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
  debug: process.env.DEBUG === 'true' || process.env.NODE_ENV === 'development',
  conversation: {
    /**
     * Operator override for the summary-class aux calls (dreaming, titles, turn
     * summaries, memory improve). Unset (the default): each call runs the
     * `sonnet` tier of its main model's provider (`agent-runtime/aux-model.ts`).
     */
    summaryModel: process.env.SUMMARY_MODEL || undefined,
    viewerHost: process.env.CONVERSATION_VIEWER_HOST || '127.0.0.1',
    viewerPort: process.env.CONVERSATION_VIEWER_PORT ? parseInt(process.env.CONVERSATION_VIEWER_PORT, 10) : 0,
    viewerUrl: process.env.CONVERSATION_VIEWER_URL || '',
    viewerToken: process.env.CONVERSATION_VIEWER_TOKEN || '',
    /**
     * Operator-supplied label for this instance — surfaced as the
     * environment badge on dashboard cards (#814) and used as the
     * key prefix for cross-instance session aggregation. Empty
     * string is the "not configured" sentinel; `web-server.ts`
     * falls back to `${hostname}:${port}` at startup so every
     * heartbeat record has a non-empty `instanceName`.
     */
    instanceName: process.env.INSTANCE_NAME || '',
    /**
     * Opt-in: while another server answers at `viewerUrl` and the OAuth callback
     * origin (`SOMA_OAUTH_CALLBACK_BASE_URL`) answers as this instance, mint links
     * on the callback origin (conversation/public-url.ts). Off: the mismatch is
     * only logged and reported on /health.
     */
    publicUrlFallback: parseBool(process.env.SOMA_PUBLIC_URL_FALLBACK, false),
  },
  oauth: {
    google: {
      clientId: process.env.GOOGLE_CLIENT_ID || '',
      clientSecret: process.env.GOOGLE_CLIENT_SECRET || '',
    },
    microsoft: {
      clientId: process.env.MICROSOFT_CLIENT_ID || '',
      clientSecret: process.env.MICROSOFT_CLIENT_SECRET || '',
    },
    jwtSecret: process.env.DASHBOARD_JWT_SECRET || '',
    /**
     * Origin the OAuth provider redirects back to (`<base>/auth/<provider>/callback`).
     * Empty = the public viewer URL. Set it to the previous public origin while the
     * provider console still lists only that callback: the provider returns there,
     * the canonical-origin redirect forwards the callback to the public URL, and
     * the code exchange repeats this same redirect_uri. The forwarding redirect only
     * exists when the viewer URL is https (web-server.ts registerCanonicalOriginRedirect).
     */
    callbackBaseUrl: process.env.SOMA_OAUTH_CALLBACK_BASE_URL || '',
    /** Seconds until dashboard JWT expires (default: 7 days) */
    jwtExpiresIn: parseInt(process.env.DASHBOARD_JWT_EXPIRES_IN || '604800', 10),
  },
};

export function validateConfig() {
  // `SLACK_SIGNING_SECRET` is deliberately NOT here: it only verifies the
  // `X-Slack-Signature` header on HTTP delivery, and this runtime is Socket
  // Mode (outbound wss authenticated by SLACK_APP_TOKEN).
  const required = ['SLACK_BOT_TOKEN', 'SLACK_APP_TOKEN'];

  const missing = required.filter((key) => !process.env[key]);

  if (missing.length > 0) {
    throw new Error(`Missing required environment variables: ${missing.join(', ')}`);
  }

  // A secret that IS configured must look real — a truncated paste would
  // silently disable verification on any future HTTP receiver. Report the
  // length only; never echo the value.
  const signingSecret = normalizeSigningSecret(process.env.SLACK_SIGNING_SECRET);
  if (signingSecret !== undefined && signingSecret.length < SIGNING_SECRET_MIN_LENGTH) {
    throw new Error(
      `SLACK_SIGNING_SECRET is too short (${signingSecret.length} chars; ` +
        `minimum ${SIGNING_SECRET_MIN_LENGTH}). It is only needed for HTTP signature ` +
        'verification — unset it entirely to run Socket Mode without one.',
    );
  }
}

/** Outcome of {@link probeSlackApi}. */
export interface SlackProbeResult {
  /** True when `auth.test` succeeded within the attempt budget. */
  ok: boolean;
  /**
   * True only for a genuine credential rejection (`invalid_auth` /
   * `account_inactive` / `token_revoked`) — these are NOT retried and SHOULD
   * hard-fail preflight. A transient failure (network/5xx/rate-limit/timeout)
   * leaves this false so the caller can degrade to a warning.
   */
  fatalAuth: boolean;
  /** Last error message (fixed-shape, no secrets) when `!ok`. */
  message: string;
  user?: string;
  team?: string;
  botId?: string;
}

const FATAL_SLACK_AUTH_ERRORS = ['invalid_auth', 'account_inactive', 'token_revoked'];

/**
 * #1003 — Probe Slack connectivity via `auth.test` with bounded retry.
 *
 * The old preflight made a SINGLE `auth.test()` and pushed any throw into the
 * fatal-error list, so a transient Slack-API/network hiccup at boot →
 * `process.exit(1)` → supervisor restart → same hiccup again. That is the 22x
 * watchdog/preflight/restart loop in dev.
 *
 * Behaviour:
 *  - Success on any attempt → `{ ok: true, … }`.
 *  - A fatal auth error short-circuits immediately → `{ ok:false, fatalAuth:true }`.
 *  - Any other (transient) failure is retried up to `maxAttempts` with a linear
 *    backoff (`backoffBaseMs * attempt`); after exhaustion →
 *    `{ ok:false, fatalAuth:false }` so the caller can warn-and-continue.
 *
 * `backoffBaseMs` is injectable so tests run without real delays.
 */
export async function probeSlackApi(
  token: string,
  opts: {
    maxAttempts?: number;
    backoffBaseMs?: number;
    onRetry?: (attempt: number, maxAttempts: number, message: string, waitMs: number) => void;
  } = {},
): Promise<SlackProbeResult> {
  const maxAttempts = opts.maxAttempts ?? 3;
  const backoffBaseMs = opts.backoffBaseMs ?? 1000;
  const isFatalAuthError = (err: unknown): boolean => {
    const e = err as { data?: { error?: unknown }; message?: unknown };
    const fromData = typeof e?.data?.error === 'string' ? e.data.error : '';
    const fromMsg = typeof e?.message === 'string' ? e.message : '';
    return FATAL_SLACK_AUTH_ERRORS.some((code) => fromData === code || fromMsg.includes(code));
  };

  let lastErrorMessage = 'unknown error';
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const client = new WebClient(token, SLACK_CLIENT_OPTIONS);
      const authResult = await client.auth.test();
      if (authResult.ok) {
        return {
          ok: true,
          fatalAuth: false,
          message: '',
          user: String(authResult.user ?? ''),
          team: String(authResult.team ?? ''),
          botId: String(authResult.bot_id ?? ''),
        };
      }
      lastErrorMessage = `auth.test failed - ${authResult.error}`;
      if (FATAL_SLACK_AUTH_ERRORS.includes(String(authResult.error))) {
        return { ok: false, fatalAuth: true, message: lastErrorMessage };
      }
    } catch (err: unknown) {
      lastErrorMessage = `Connection failed - ${(err as { message?: string })?.message ?? String(err)}`;
      if (isFatalAuthError(err)) {
        return { ok: false, fatalAuth: true, message: lastErrorMessage };
      }
    }
    if (attempt < maxAttempts) {
      const waitMs = backoffBaseMs * attempt;
      opts.onRetry?.(attempt, maxAttempts, lastErrorMessage, waitMs);
      if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs));
    }
  }
  return { ok: false, fatalAuth: false, message: lastErrorMessage };
}

/**
 * Comprehensive preflight checks for environment configuration
 * Returns detailed errors and warnings
 */
export async function runPreflightChecks(): Promise<PreflightResult> {
  const errors: string[] = [];
  const warnings: string[] = [];

  logger.info('Running preflight checks...');

  // ===== 1. Slack Token Format Validation =====
  const slackBotToken = process.env.SLACK_BOT_TOKEN || '';
  const slackAppToken = process.env.SLACK_APP_TOKEN || '';
  const slackSigningSecret = normalizeSigningSecret(process.env.SLACK_SIGNING_SECRET);

  // Bot token format
  if (!slackBotToken) {
    errors.push('❌ SLACK_BOT_TOKEN: Missing');
  } else if (!slackBotToken.startsWith('xoxb-')) {
    errors.push(
      `❌ SLACK_BOT_TOKEN: Invalid format (should start with "xoxb-", got "${slackBotToken.substring(0, 10)}...")`,
    );
  } else {
    logger.info('SLACK_BOT_TOKEN: Format OK (xoxb-...)');
  }

  // App token format (Socket Mode)
  if (!slackAppToken) {
    errors.push('❌ SLACK_APP_TOKEN: Missing');
  } else if (!slackAppToken.startsWith('xapp-')) {
    errors.push(
      `❌ SLACK_APP_TOKEN: Invalid format (should start with "xapp-", got "${slackAppToken.substring(0, 10)}...")`,
    );
  } else {
    logger.info('SLACK_APP_TOKEN: Format OK (xapp-...)');
  }

  // Signing secret — OPTIONAL under Socket Mode. It verifies the
  // `X-Slack-Signature` header on HTTP delivery only, so its absence is a
  // valid configuration and produces neither an error nor a warning. A secret
  // that IS provided must be plausible: a truncated paste is an operator error
  // and hard-fails (never a warning) so it is fixed rather than tolerated.
  if (slackSigningSecret === undefined) {
    logger.info('SLACK_SIGNING_SECRET: Not set (not required for Socket Mode)');
  } else if (slackSigningSecret.length < SIGNING_SECRET_MIN_LENGTH) {
    errors.push(
      `❌ SLACK_SIGNING_SECRET: Too short (${slackSigningSecret.length} chars; ` +
        `minimum ${SIGNING_SECRET_MIN_LENGTH})`,
    );
    errors.push('   → Only HTTP signature verification uses it; unset it entirely for Socket Mode.');
  } else {
    logger.info('SLACK_SIGNING_SECRET: Present');
  }

  // ===== 2. Slack API Connection Test =====
  if (slackBotToken && slackBotToken.startsWith('xoxb-')) {
    const probe = await probeSlackApi(slackBotToken, {
      onRetry: (attempt, max, msg, waitMs) =>
        logger.warn(`⚠️ Slack API: preflight attempt ${attempt}/${max} failed (${msg}); retrying in ${waitMs}ms`),
    });
    if (probe.ok) {
      logger.info(`Slack API: Connected as @${probe.user} (bot_id: ${probe.botId})`);
      logger.info(`Team: ${probe.team}`);
    } else if (probe.fatalAuth) {
      // Genuine credential rejection — hard-fail so the operator fixes the token.
      errors.push(`❌ Slack API: ${probe.message}`);
      errors.push('   → Token is invalid or revoked. Regenerate in Slack App settings.');
    } else {
      // #1003 — a persistent TRANSIENT failure no longer hard-fails preflight.
      // Booting and letting Socket Mode + the socket watchdog reconnect beats a
      // crash-loop that never makes progress during a Slack-side blip.
      warnings.push(
        `⚠️ Slack API: ${probe.message} after retries — likely transient; ` +
          'continuing boot and relying on Socket Mode reconnect.',
      );
    }
  }

  // ===== 3. GitHub Configuration =====
  const githubAppId = process.env.GITHUB_APP_ID || '';
  const githubPrivateKey = process.env.GITHUB_PRIVATE_KEY || '';
  const githubInstallationId = process.env.GITHUB_INSTALLATION_ID || '';
  const githubToken = process.env.GITHUB_TOKEN || '';

  if (githubAppId || githubPrivateKey || githubInstallationId) {
    // GitHub App mode
    if (!githubAppId) {
      errors.push('❌ GITHUB_APP_ID: Missing (required for GitHub App auth)');
    } else {
      logger.info(`GITHUB_APP_ID: ${githubAppId}`);
    }

    if (!githubPrivateKey) {
      errors.push('❌ GITHUB_PRIVATE_KEY: Missing (required for GitHub App auth)');
    } else if (!githubPrivateKey.includes('BEGIN') || !githubPrivateKey.includes('PRIVATE KEY')) {
      errors.push('❌ GITHUB_PRIVATE_KEY: Invalid format (should be PEM format with BEGIN/END markers)');
    } else {
      logger.info('GITHUB_PRIVATE_KEY: Format OK (PEM)');
    }

    if (!githubInstallationId) {
      warnings.push('⚠️ GITHUB_INSTALLATION_ID: Not set (will auto-discover)');
    } else {
      logger.info(`GITHUB_INSTALLATION_ID: ${githubInstallationId}`);
    }
  } else if (githubToken) {
    // PAT mode
    if (!githubToken.startsWith('ghp_') && !githubToken.startsWith('github_pat_')) {
      warnings.push(`⚠️ GITHUB_TOKEN: Unusual format (expected "ghp_..." or "github_pat_...")`);
    } else {
      logger.info('GITHUB_TOKEN: Using Personal Access Token');
    }
  } else {
    warnings.push('⚠️ GitHub: No authentication configured (GitHub features disabled)');
  }

  // ===== 4. Base Directory (REQUIRED) =====
  const baseDir = process.env.BASE_DIRECTORY || '';
  if (!baseDir) {
    errors.push('❌ BASE_DIRECTORY: Required but not set. Set it in .env file.');
    errors.push('   → Each user will have a fixed directory: {BASE_DIRECTORY}/{userId}/');
  } else {
    const fs = await import('fs');
    if (!fs.existsSync(baseDir)) {
      errors.push(`❌ BASE_DIRECTORY: Path does not exist: ${baseDir}`);
    } else {
      logger.info(`BASE_DIRECTORY: ${baseDir}`);
      logger.info('User directories will be created as: {BASE_DIRECTORY}/{userId}/');
    }
  }

  // ===== 5. Print Summary =====
  logger.info('='.repeat(50));
  if (errors.length === 0 && warnings.length === 0) {
    logger.info('All preflight checks passed!');
  } else {
    if (errors.length > 0) {
      logger.error(`ERRORS (${errors.length}):`);
      errors.forEach((e) => logger.error(`  ${e}`));
    }
    if (warnings.length > 0) {
      logger.warn(`WARNINGS (${warnings.length}):`);
      warnings.forEach((w) => logger.warn(`  ${w}`));
    }
  }
  logger.info('='.repeat(50));

  return {
    success: errors.length === 0,
    errors,
    warnings,
  };
}
