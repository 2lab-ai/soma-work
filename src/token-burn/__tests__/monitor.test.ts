import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { LlmuxAccount, LlmuxStatus } from '../../auth/llmux-client';
import type { MetricsEvent } from '../../metrics/types';
import type { TokenAlertSettingsData } from '../alert-settings';
import { type StatusRead, TokenBurnMonitor, type TokenBurnMonitorDeps, TokenBurnState } from '../monitor';
import { groupOfModelName } from '../top-sessions';

const HOUR = 3_600_000;
const T0 = Date.UTC(2026, 11, 7, 9, 0, 0);
const RESET = T0 / 1000 + 5 * 86400;

/** Two Claude accounts — Max x20 and Max x5 — and one Codex Pro $500, with the given weekly use. */
function llmux(claude20: number, claude5: number, codex = 0.1, tokens = 0): LlmuxStatus {
  const acct = (name: string, group: string, utilization: number, extra: Partial<LlmuxAccount> = {}): LlmuxAccount =>
    ({
      name,
      group,
      type: group === 'codex' ? 'codex' : 'oauth',
      status: 'ok',
      order: 1,
      seven_day: { utilization, resets_at: RESET, resets_in_secs: 0 },
      totals: { requests: 1, input_tokens: tokens, output_tokens: 0 },
      ...extra,
    }) as LlmuxAccount;
  return {
    current: null,
    accounts: [
      acct('claude:ai1@x.io', 'claude', claude20, { rate_limit_tier: 'default_claude_max_20x' }),
      acct('claude:ai2@x.io', 'claude', claude5, { rate_limit_tier: 'default_claude_max_5x' }),
      acct('codex:ai5@x.io', 'codex', codex),
    ],
  };
}

function tokenEvent(at: number, sessionKey: string, tokens: number, model = 'claude-opus-5-5'): MetricsEvent {
  return {
    id: `${sessionKey}-${at}`,
    timestamp: at,
    eventType: 'token_usage',
    userId: 'U_SAUL',
    userName: 'saul',
    sessionKey,
    metadata: {
      sessionKey,
      model,
      inputTokens: tokens,
      outputTokens: 0,
      cacheReadInputTokens: 0,
      cacheCreationInputTokens: 0,
      costUsd: 1,
    },
  };
}

interface Post {
  channel: string;
  text: string;
  threadTs?: string;
}

describe('TokenBurnMonitor', () => {
  let dir: string;
  let now: number;
  let status: StatusRead;
  let settings: TokenAlertSettingsData;
  let events: MetricsEvent[];
  let posts: Post[];

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'token-burn-'));
    now = T0;
    settings = { version: 1, enabled: true, channel: null, mentions: null, thresholdHours: null };
    events = [];
    posts = [];
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function monitor(state = new TokenBurnState(dir)): TokenBurnMonitor {
    const deps: TokenBurnMonitorDeps = {
      readStatus: async () => status,
      tiers: () => ({}),
      readEvents: async () => events,
      groupOfModel: groupOfModelName,
      sessionUrl: (owner, key) => `https://agents.example/dashboard/${owner}?session=${encodeURIComponent(key)}`,
      sessionTitle: (key) => (key === 'C1:busy' ? 'Big refactor' : undefined),
      settings: () => settings,
      defaults: () => ({ releaseChannel: '#ai-reports', admins: ['U_ADMIN1', 'U_ADMIN2'] }),
      slack: {
        resolveChannel: async (c) => (c === '#ai-reports' ? 'C_REPORTS' : c === '#ai' ? 'C_AI' : null),
        post: async (channel, text, threadTs) => {
          posts.push({ channel, text, ...(threadTs ? { threadTs } : {}) });
          return { ts: threadTs ? `${threadTs}.r${posts.length}` : `ts${posts.length}` };
        },
      },
      settingsUrl: () => 'https://agents.example/dashboard/settings#token-alert',
      state,
      now: () => now,
    };
    return new TokenBurnMonitor(deps);
  }

  it('alerts once per episode: channel message with mentions + thread detail and record; then thread updates; then 해소', async () => {
    const m = monitor();
    // Claude total = 1 + 0.25 = 1.25 account-equivalents. 0.8 + 0.25×0.8 used → 0.25 left.
    status = { ok: true, status: llmux(0.8, 0.8) };
    const first = await m.check('schedule');
    expect(first.measurement).toBeUndefined();
    expect(posts).toEqual([]);

    // An hour later 0.05 + 0.25×0.04 = 0.06 used → 0.19 left at 0.06/h ≈ 3h10m: not yet.
    now = T0 + HOUR;
    status = { ok: true, status: llmux(0.85, 0.84) };
    const second = await m.check('schedule');
    expect(second.groups.find((g) => g.group === 'claude')?.alert).toBe(false);
    expect(posts).toEqual([]);

    // Next hour 0.1 + 0.25×0.04 = 0.11 used → 0.08 left at 0.11/h ≈ 44m: alert.
    now = T0 + 2 * HOUR;
    status = { ok: true, status: llmux(0.95, 0.88) };
    events = [
      tokenEvent(now - 10 * 60_000, 'C1:busy', 900_000),
      tokenEvent(now - 20 * 60_000, 'C2:other', 50_000),
      tokenEvent(now - 30 * 60_000, 'C3:third', 10_000),
      tokenEvent(now - 40 * 60_000, 'C4:fourth', 5_000),
      tokenEvent(now - 50 * 60_000, 'C5:codex', 99_999_999, 'gpt-5.5-codex'),
    ];
    const third = await m.check('schedule');
    const claude = third.groups.find((g) => g.group === 'claude');
    expect(claude?.alert).toBe(true);
    expect(claude?.burn?.unitsPerHour).toBeCloseTo(0.11, 6);
    expect(third.posts).toEqual([{ group: 'claude', kind: 'alert', channel: 'C_REPORTS', ts: 'ts1' }]);
    expect(posts).toHaveLength(3);
    // Channel message: the conclusion, and the admins called (default mentions).
    expect(posts[0]).toMatchObject({ channel: 'C_REPORTS' });
    expect(posts[0].threadTs).toBeUndefined();
    expect(posts[0].text).toContain('Claude 토큰이 44분 뒤 바닥납니다');
    expect(posts[0].text).toContain('<@U_ADMIN1> <@U_ADMIN2>');
    // Thread detail: state first, then numbers, the ask, the map and the three heaviest Claude sessions with links.
    expect(posts[1].threadTs).toBe('ts1');
    const detail = posts[1].text;
    expect(detail.split('\n')[0]).toMatch(/^\*곧 바닥 · Claude\*/);
    expect(detail.indexOf('*할 일:*')).toBeLessThan(detail.indexOf('*프로바이더별*'));
    expect(detail.indexOf('*프로바이더별*')).toBeLessThan(detail.indexOf('가장 많이 쓴 세션'));
    expect(detail).toContain('<https://agents.example/dashboard/U_SAUL?session=C1%3Abusy|Big refactor>');
    expect(detail).toContain('saul의 세션');
    expect(detail).not.toContain('C4:fourth');
    expect(detail).not.toContain('C4%3Afourth');
    expect(detail).not.toContain('C5%3Acodex'); // a Codex session is not on a Claude alert
    // Record last: per-account numbers and the settings link.
    expect(posts[2].threadTs).toBe('ts1');
    expect(posts[2].text).toMatch(/^\*기록\*/);
    expect(posts[2].text).toContain('ai2 · Max x5 · +4%p = 0.010계정분');
    expect(posts[2].text).toContain('<https://agents.example/dashboard/settings#token-alert|토큰 알림 설정>');

    // Still running out an hour later: one thread update, nobody called again.
    now = T0 + 3 * HOUR;
    status = { ok: true, status: llmux(0.97, 0.89) };
    const fourth = await m.check('schedule');
    expect(fourth.posts).toEqual([{ group: 'claude', kind: 'update', channel: 'C_REPORTS', ts: 'ts1' }]);
    expect(posts).toHaveLength(4);
    expect(posts[3].threadTs).toBe('ts1');
    expect(posts[3].text).toMatch(/^\*여전히 곧 바닥 · Claude\*/);
    expect(posts[3].text).not.toContain('<@U_ADMIN1>');

    // The weekly window rolled: plenty again → 해소 in the thread, episode closed.
    now = T0 + 4 * HOUR;
    status = {
      ok: true,
      status: {
        current: null,
        accounts: llmux(0.01, 0.01).accounts.map((a) =>
          a.group === 'claude'
            ? { ...a, seven_day: { utilization: 0.01, resets_at: RESET + 7 * 86400, resets_in_secs: 0 } }
            : a,
        ),
      },
    };
    const fifth = await m.check('schedule');
    expect(fifth.posts).toEqual([{ group: 'claude', kind: 'cleared', channel: 'C_REPORTS', ts: 'ts1' }]);
    expect(posts[4].text).toMatch(/^\*해소 · Claude\*/);
    expect(m.episodes()).toEqual({});
    expect(m.history()).toHaveLength(5);
  });

  it("posts to the admin's channel and calls the admin's people", async () => {
    settings = { ...settings, channel: '#ai', mentions: ['U0SAUL0001'] };
    const m = monitor();
    status = { ok: true, status: llmux(0.9, 0.9) };
    await m.check('schedule');
    now = T0 + HOUR;
    status = { ok: true, status: llmux(0.98, 0.98) };
    await m.check('schedule');
    expect(posts[0].channel).toBe('C_AI');
    expect(posts[0].text).toContain('<@U0SAUL0001>');
    expect(posts[0].text).not.toContain('U_ADMIN1');
  });

  it('measures but does not post when alerts are off', async () => {
    settings = { ...settings, enabled: false };
    const m = monitor();
    status = { ok: true, status: llmux(0.9, 0.9) };
    await m.check('schedule');
    now = T0 + HOUR;
    status = { ok: true, status: llmux(0.98, 0.98) };
    const r = await m.check('schedule');
    expect(r.groups.find((g) => g.group === 'claude')?.alert).toBe(true);
    expect(r.posts).toEqual([{ group: 'claude', kind: 'skipped', reason: 'alerts are off' }]);
    expect(posts).toEqual([]);
  });

  it('says why when llmux is not in use, and posts nothing', async () => {
    const m = monitor();
    status = { ok: false, reason: 'auth mode is cct — llmux not in use' };
    const r = await m.check('manual');
    expect(r.unavailable).toMatch(/llmux not in use/);
    expect(posts).toEqual([]);
  });

  it('keeps its baseline and open episode across a restart', async () => {
    status = { ok: true, status: llmux(0.9, 0.9) };
    await monitor().check('schedule');
    now = T0 + HOUR;
    status = { ok: true, status: llmux(0.98, 0.98) };
    const r = await monitor().check('schedule'); // a new process reading the same state file
    expect(r.measurement?.hours).toBe(1);
    expect(r.posts[0]).toMatchObject({ kind: 'alert' });
    now = T0 + 2 * HOUR;
    status = { ok: true, status: llmux(0.99, 0.99) };
    const again = await monitor().check('schedule');
    expect(again.posts[0]).toMatchObject({ kind: 'update', ts: 'ts1' });
  });

  it('alerts on an empty pool even before it has a pace', async () => {
    const m = monitor();
    status = { ok: true, status: llmux(1, 1, 0.1) };
    const r = await m.check('schedule');
    expect(r.groups.find((g) => g.group === 'claude')?.alert).toBe(true);
    expect(posts[0].text).toContain('Claude 토큰이 바닥났습니다');
  });

  it('reports a channel it cannot find instead of opening an episode', async () => {
    settings = { ...settings, channel: '#missing' };
    const m = monitor();
    status = { ok: true, status: llmux(1, 1) };
    const r = await m.check('schedule');
    expect(r.posts).toEqual([{ group: 'claude', kind: 'failed', reason: 'channel #missing not found' }]);
    expect(m.episodes()).toEqual({});
  });
});
