/**
 * Where the token alert goes and whom it calls — an admin's setting (settings page 토큰 알림 tab,
 * `conversation/token-alert-routes.ts`).
 *
 *   - channel: a `#name` or a channel id. Unset = the release-notes channel (DEFAULT_UPDATE_CHANNEL).
 *   - mentions: Slack users (`U…`), user groups — teams (`S…`), `!here`, `!channel`. Unset = the admins (ADMIN_USERS).
 *     An empty list is a choice: mention nobody.
 *   - thresholdHours: alert when a provider is forecast to run out within this many hours. Unset = 3.
 *   - enabled: the monitor still measures when off; it only stops posting. Unset = on.
 *
 * Stored in `DATA_DIR/token-alert-settings.json`, written atomically with a `.bak` of the last good copy
 * (`rules/config.md` 3–4). A file that cannot be read is never taken for an empty one: the defaults apply and
 * nothing overwrites it.
 */
import * as path from 'node:path';
import { atomicWriteJson, readJsonWithBackup } from '@soma/common/atomic-json';
import { Logger } from '../logger';

export const TOKEN_ALERT_SETTINGS_FILE = 'token-alert-settings.json';
export const DEFAULT_THRESHOLD_HOURS = 3;
export const MIN_THRESHOLD_HOURS = 0.5;
export const MAX_THRESHOLD_HOURS = 24;
export const MAX_MENTIONS = 20;

const logger = new Logger('TokenAlertSettings');
const warn = (message: string, detail?: unknown) => logger.warn(message, detail);

export interface TokenAlertSettingsData {
  version: 1;
  enabled: boolean;
  /** `#name` or a channel id; `null` = the release-notes channel. */
  channel: string | null;
  /** Canonical mention tokens (`U…`, `S…`, `!here`, `!channel`); `null` = the admins. */
  mentions: string[] | null;
  /** `null` = {@link DEFAULT_THRESHOLD_HOURS}. */
  thresholdHours: number | null;
}

const EMPTY: TokenAlertSettingsData = {
  version: 1,
  enabled: true,
  channel: null,
  mentions: null,
  thresholdHours: null,
};

const CHANNEL_ID = /^[CG][A-Z0-9]{2,20}$/;
const CHANNEL_NAME = /^[a-z0-9][a-z0-9._-]{0,79}$/;
const USER_ID = /^[UW][A-Z0-9]{2,20}$/;
const TEAM_ID = /^S[A-Z0-9]{2,20}$/;

/** A channel as an admin types it: `#name`, `name`, `<#C…|name>` or `C…` → `#name` / `C…`; otherwise undefined. */
export function parseAlertChannel(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const raw = value.trim();
  const link = /^<#([CG][A-Z0-9]{2,20})(\|[^>]*)?>$/.exec(raw);
  if (link) return link[1];
  if (CHANNEL_ID.test(raw)) return raw;
  const name = raw.replace(/^#/, '').toLowerCase();
  return CHANNEL_NAME.test(name) ? `#${name}` : undefined;
}

/** Finds a person by the name the instance knows them by (`saul`) → their Slack id. */
export type UserNameResolver = (name: string) => string | undefined;

export interface MentionParse {
  mentions: string[];
  /** Entries that are not a user, a team, `@here` or `@channel` — reported, never guessed. */
  invalid: string[];
}

/**
 * Mentions as an admin types them — a list or one string split on commas and spaces: `@saul`, `U0861…`,
 * `<@U0861…>`, `S0123…`, `<!subteam^S0123…>`, `@here`, `@channel`. A name goes through `resolveName`.
 */
export function parseAlertMentions(value: unknown, resolveName: UserNameResolver = () => undefined): MentionParse {
  const items = Array.isArray(value)
    ? value.filter((v): v is string => typeof v === 'string')
    : typeof value === 'string'
      ? value.split(/[\s,]+/)
      : [];
  const mentions: string[] = [];
  const invalid: string[] = [];
  for (const item of items) {
    const raw = item.trim();
    if (!raw) continue;
    const token = mentionToken(raw, resolveName);
    if (!token) invalid.push(raw);
    else if (!mentions.includes(token)) mentions.push(token);
  }
  return { mentions, invalid };
}

function mentionToken(raw: string, resolveName: UserNameResolver): string | undefined {
  const user = /^<@([UW][A-Z0-9]{2,20})(\|[^>]*)?>$/.exec(raw);
  if (user) return user[1];
  const team = /^<!subteam\^(S[A-Z0-9]{2,20})(\|[^>]*)?>$/.exec(raw);
  if (team) return team[1];
  const lower = raw.toLowerCase();
  if (['@here', '<!here>', '!here'].includes(lower)) return '!here';
  if (['@channel', '<!channel>', '!channel'].includes(lower)) return '!channel';
  if (USER_ID.test(raw) || TEAM_ID.test(raw)) return raw;
  const name = raw.replace(/^@/, '');
  if (!name || /[<>|\s]/.test(name)) return undefined;
  const id = resolveName(name);
  return id && USER_ID.test(id) ? id : undefined;
}

/** A canonical mention token as Slack mrkdwn. */
export function mentionMarkup(token: string): string {
  if (token === '!here') return '<!here>';
  if (token === '!channel') return '<!channel>';
  if (TEAM_ID.test(token)) return `<!subteam^${token}>`;
  return `<@${token}>`;
}

export function parseThresholdHours(value: unknown): number | undefined {
  const n = typeof value === 'string' && value.trim() ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isFinite(n)) return undefined;
  if (n < MIN_THRESHOLD_HOURS || n > MAX_THRESHOLD_HOURS) return undefined;
  return Math.round(n * 100) / 100;
}

function parseFile(raw: unknown): TokenAlertSettingsData {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('not an object');
  const r = raw as Record<string, unknown>;
  if (r.version !== 1) throw new Error(`unknown version ${String(r.version)}`);
  const channel = r.channel === null || r.channel === undefined ? null : (parseAlertChannel(r.channel) ?? null);
  // A stored list with an entry that is not a mention is not read as "fewer people": the admins apply until it is fixed.
  const stored = Array.isArray(r.mentions) ? parseAlertMentions(r.mentions) : null;
  if (stored && stored.invalid.length > 0)
    warn('Token alert settings: stored mentions unreadable — the admins apply', stored.invalid);
  const mentions = stored && stored.invalid.length === 0 ? stored.mentions.slice(0, MAX_MENTIONS) : null;
  const threshold = r.thresholdHours === null ? null : (parseThresholdHours(r.thresholdHours) ?? null);
  return { version: 1, enabled: r.enabled !== false, channel, mentions, thresholdHours: threshold };
}

export interface TokenAlertSettingsPatch {
  enabled?: boolean;
  channel?: string | null;
  mentions?: string[] | null;
  thresholdHours?: number | null;
}

export class TokenAlertSettings {
  private data: TokenAlertSettingsData = { ...EMPTY };
  private writable = true;
  private readonly file: string;

  constructor(dataDir: string) {
    this.file = path.join(dataDir, TOKEN_ALERT_SETTINGS_FILE);
    try {
      this.data = readJsonWithBackup(this.file, parseFile, { warn }) ?? this.data;
    } catch (error) {
      this.writable = false;
      logger.error('Token alert settings unreadable — defaults apply, file left untouched', {
        error: (error as Error)?.message ?? String(error),
      });
    }
  }

  get(): TokenAlertSettingsData {
    return { ...this.data, mentions: this.data.mentions ? [...this.data.mentions] : null };
  }

  /** Apply a patch (already parsed); a field left out keeps its value, `null` goes back to the default. */
  set(patch: TokenAlertSettingsPatch): TokenAlertSettingsData {
    if (!this.writable) throw new Error('token alert settings file is unreadable — not overwriting it');
    const next: TokenAlertSettingsData = { ...this.data };
    if (patch.enabled !== undefined) next.enabled = patch.enabled;
    if (patch.channel !== undefined) next.channel = patch.channel;
    if (patch.mentions !== undefined) next.mentions = patch.mentions ? [...patch.mentions] : null;
    if (patch.thresholdHours !== undefined) next.thresholdHours = patch.thresholdHours;
    atomicWriteJson(this.file, next, { warn });
    this.data = next;
    return this.get();
  }
}

/** What applies now: the admin's setting where there is one, else the defaults. */
export interface EffectiveAlertTargets {
  enabled: boolean;
  /** Absent = nowhere to post (no setting and no release-notes channel). */
  channel?: string;
  channelFrom: 'setting' | 'release-notes' | 'none';
  mentions: string[];
  mentionsFrom: 'setting' | 'admins';
  thresholdHours: number;
}

export function effectiveAlertTargets(
  data: TokenAlertSettingsData,
  defaults: { releaseChannel?: string; admins: readonly string[] },
): EffectiveAlertTargets {
  const release = defaults.releaseChannel?.trim() || undefined;
  const channel = data.channel ?? release;
  return {
    enabled: data.enabled,
    ...(channel ? { channel } : {}),
    channelFrom: data.channel ? 'setting' : release ? 'release-notes' : 'none',
    mentions: data.mentions ?? [...defaults.admins],
    mentionsFrom: data.mentions ? 'setting' : 'admins',
    thresholdHours: data.thresholdHours ?? DEFAULT_THRESHOLD_HOURS,
  };
}

let active: TokenAlertSettings | undefined;

/** The daemon's settings (set once at boot); the monitor and the settings routes read the same instance. */
export function setActiveTokenAlertSettings(next: TokenAlertSettings | undefined): void {
  active = next;
}

export function getActiveTokenAlertSettings(): TokenAlertSettings | undefined {
  return active;
}

/** `#name` or id → the channel id Slack posts to; null when there is no such channel the bot can see. */
export type AlertChannelResolver = (channel: string) => Promise<string | null>;

let channelResolver: AlertChannelResolver | undefined;

/** Wired at boot with the bot's Slack client: the settings routes check a channel before saving it. */
export function setTokenAlertChannelResolver(next: AlertChannelResolver | undefined): void {
  channelResolver = next;
}

export function getTokenAlertChannelResolver(): AlertChannelResolver | undefined {
  return channelResolver;
}
