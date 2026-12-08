import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
  let failPost: ((channel: string, threadTs?: string) => string | undefined) | undefined;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'token-burn-'));
    now = T0;
    settings = { version: 1, enabled: true, channel: null, mentions: null, thresholdHours: null };
    events = [];
    posts = [];
    failPost = undefined;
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
          const fail = failPost?.(channel, threadTs);
          if (fail) throw Object.assign(new Error(`An API error occurred: ${fail}`), { data: { error: fail } });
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

  /** An alert opened at T0+1h on the default channel (Claude 0.25 → 0.0625 left at ~0.19/h). */
  async function openEpisode(m: TokenBurnMonitor) {
    status = { ok: true, status: llmux(0.8, 0.8) };
    await m.check('schedule');
    now = T0 + HOUR;
    status = { ok: true, status: llmux(0.95, 0.95) };
    const r = await m.check('schedule');
    expect(r.posts[0]).toMatchObject({ kind: 'alert', ts: 'ts1' });
    return r;
  }

  it('a check with no forecast keeps the episode quietly — no false 해소, no second page (review #2)', async () => {
    const m = monitor();
    await openEpisode(m);
    const before = posts.length;
    // Every Claude account fails auth for a moment: the pool is held, there is no forecast.
    now = T0 + 2 * HOUR;
    status = {
      ok: true,
      status: { current: null, accounts: llmux(0.97, 0.97).accounts.map((a) => ({ ...a, status: 'auth_failed' })) },
    };
    const held = await m.check('schedule');
    expect(held.groups.find((g) => g.group === 'claude')?.forecast).toBeUndefined();
    expect(held.posts).toEqual([]);
    expect(posts).toHaveLength(before);
    expect(m.episodes().claude).toBeDefined();
    // Back an hour later and still running out: an update in the same thread, nobody paged again.
    now = T0 + 3 * HOUR;
    status = { ok: true, status: llmux(0.99, 0.99) };
    const next = await m.check('schedule');
    expect(next.posts[0]).toMatchObject({ kind: 'update', ts: 'ts1' });
  });

  it('after an llmux outage longer than the baseline window there is no false 해소 (review #2)', async () => {
    const m = monitor();
    await openEpisode(m);
    const before = posts.length;
    now = T0 + 5 * HOUR; // no reading within 3 h: no pace, no forecast
    status = { ok: true, status: llmux(0.96, 0.96) };
    const r = await m.check('schedule');
    expect(r.posts).toEqual([]);
    expect(posts.slice(before).some((p) => p.text.includes('해소'))).toBe(false);
  });

  it('clears only once the forecast is well past the threshold (review #7: hysteresis)', async () => {
    const m = monitor();
    await openEpisode(m);
    const before = posts.length;
    // 0.0625 + reset gain… keep it simple: a slow hour puts the forecast at ~3.5 h — past 3 h, inside 1.5 × 3 h.
    now = T0 + 2 * HOUR;
    status = { ok: true, status: llmux(0.95 + 0.012, 0.95 + 0.012) };
    const mid = await m.check('schedule');
    const f = mid.groups.find((g) => g.group === 'claude')?.forecast;
    expect(f?.emptyAt && f.emptyAt - now / 1000).toBeGreaterThan(3 * 3600);
    expect(f?.emptyAt && f.emptyAt - now / 1000).toBeLessThan(4.5 * 3600);
    expect(mid.posts).toEqual([]);
    expect(posts).toHaveLength(before);
    expect(m.episodes().claude).toBeDefined();
  });

  it('turning alerts off closes the open episode; turned back on, a new crisis pages afresh (review #3)', async () => {
    const m = monitor();
    await openEpisode(m);
    settings = { ...settings, enabled: false };
    now = T0 + 2 * HOUR;
    status = { ok: true, status: llmux(0.97, 0.97) };
    const off = await m.check('schedule');
    expect(off.posts[0]).toMatchObject({ kind: 'skipped' });
    expect(m.episodes()).toEqual({});
    settings = { ...settings, enabled: true };
    now = T0 + 3 * HOUR;
    status = { ok: true, status: llmux(0.99, 0.99) };
    const on = await m.check('schedule');
    expect(on.posts[0]).toMatchObject({ kind: 'alert' });
    expect(posts[posts.length - 3].text).toContain('<@U_ADMIN1>');
  });

  it('a thread it can no longer post to is dropped and the alert goes out fresh (review #3)', async () => {
    const m = monitor();
    await openEpisode(m);
    // The root message was deleted: its thread is gone, the channel still takes a new alert.
    failPost = (_channel, threadTs) => (threadTs === 'ts1' ? 'thread_not_found' : undefined);
    now = T0 + 2 * HOUR;
    status = { ok: true, status: llmux(0.97, 0.97) };
    const r = await m.check('schedule');
    expect(r.posts[0]).toMatchObject({ kind: 'alert', channel: 'C_REPORTS' });
    expect(m.episodes().claude?.ts).not.toBe('ts1');
    // The channel itself is archived: nothing can be posted, and no episode is left stuck behind.
    failPost = (channel) => (channel === 'C_REPORTS' ? 'is_archived' : undefined);
    now = T0 + 3 * HOUR;
    status = { ok: true, status: llmux(0.99, 0.99) };
    const archived = await m.check('schedule');
    expect(archived.posts[0]).toMatchObject({ kind: 'failed', reason: 'is_archived' });
    expect(m.episodes()).toEqual({});
  });

  it('a channel changed in settings gets its own alert instead of a reply in the old thread (review #3)', async () => {
    const m = monitor();
    await openEpisode(m);
    settings = { ...settings, channel: '#ai' };
    now = T0 + 2 * HOUR;
    status = { ok: true, status: llmux(0.97, 0.97) };
    const r = await m.check('schedule');
    expect(r.posts[0]).toMatchObject({ kind: 'alert', channel: 'C_AI' });
    expect(m.episodes().claude?.channel).toBe('C_AI');
  });

  it('a 해소 that fails to post still closes the episode (review #3)', async () => {
    const m = monitor();
    await openEpisode(m);
    failPost = (_channel, threadTs) => (threadTs === 'ts1' ? 'ratelimited' : undefined);
    now = T0 + 2 * HOUR;
    status = { ok: true, status: llmux(0.01, 0.01).accounts ? resetAll() : llmux(0, 0) };
    const r = await m.check('schedule');
    expect(r.posts[0]).toMatchObject({ kind: 'failed' });
    expect(m.episodes()).toEqual({});
  });

  function resetAll(): LlmuxStatus {
    return {
      current: null,
      accounts: llmux(0.01, 0.01).accounts.map((a) =>
        a.group === 'claude'
          ? { ...a, seven_day: { utilization: 0.01, resets_at: RESET + 7 * 86400, resets_in_secs: 0 } }
          : a,
      ),
    };
  }

  it('with no channel left to post to, the old thread gets nothing and the episode ends (review round 3)', async () => {
    const m = monitor();
    await openEpisode(m);
    const before = posts.length;
    const noChannel = monitor();
    (noChannel as any).deps.defaults = () => ({ admins: ['U_ADMIN1'] }); // release-notes channel unset
    now = T0 + 2 * HOUR;
    status = { ok: true, status: llmux(0.97, 0.97) };
    const r = await noChannel.check('schedule');
    expect(r.posts[0]).toMatchObject({ kind: 'skipped', reason: 'no alert channel configured' });
    expect(posts).toHaveLength(before);
    expect(noChannel.episodes()).toEqual({});
  });

  it('says it could not read the session records instead of "no turns" (review round 3)', async () => {
    const m = monitor();
    (m as any).deps.readEvents = async () => {
      throw new Error('database is locked');
    };
    await openEpisode(m);
    expect(posts[1].text).toContain('세션 기록을 읽지 못해');
    expect(posts[1].text).not.toContain('끝난 Claude 턴이 없습니다');
  });

  it('drops a stored reading that is not one (review round 3)', () => {
    fs.writeFileSync(
      path.join(dir, 'token-burn-state.json'),
      JSON.stringify({
        version: 1,
        samples: [
          {
            at: T0,
            accounts: [
              { key: 'claude|a', group: 'claude', label: 'a', weight: 1, utilization: 0.5 },
              { key: 'claude|b', group: 'claude', label: 'b', weight: 1, utilization: 'lots' },
              null,
            ],
          },
        ],
        history: [],
        episodes: {},
      }),
    );
    const state = new TokenBurnState(dir);
    expect(state.samples[0].accounts.map((a) => a.key)).toEqual(['claude|a']);
  });

  it('a record reply that failed goes out with the next update, once (review round 4)', async () => {
    const m = monitor();
    status = { ok: true, status: llmux(0.8, 0.8) };
    await m.check('schedule');
    // The third post of the alert (the record) fails.
    let n = 0;
    failPost = (_c, threadTs) => (threadTs && ++n === 2 ? 'ratelimited' : undefined);
    now = T0 + HOUR;
    status = { ok: true, status: llmux(0.95, 0.95) };
    const first = await m.check('schedule');
    expect(first.posts[0]).toMatchObject({ kind: 'failed', reason: 'ratelimited' });
    expect(m.episodes().claude).toMatchObject({ ts: 'ts1', recordPending: true });
    failPost = undefined;
    now = T0 + 2 * HOUR;
    status = { ok: true, status: llmux(0.97, 0.97) };
    const next = await m.check('schedule');
    expect(next.posts[0]).toMatchObject({ kind: 'update', ts: 'ts1' });
    const thread = posts.filter((p) => p.threadTs === 'ts1').map((p) => p.text.split('\n')[0]);
    expect(thread.filter((l) => l.startsWith('*기록*'))).toHaveLength(1);
    expect(m.episodes().claude?.recordPending).toBeUndefined();
  });

  it('an episode watched in the hysteresis band does not go stale (review round 4)', async () => {
    const m = monitor();
    await openEpisode(m);
    let u = 0.95;
    for (let h = 2; h <= 6; h++) {
      // Use a 4.75th of what is left each hour: the forecast stays at 3.75 h — past 3 h, inside 1.5 × 3 h.
      u += (1 - u) / 4.75;
      now = T0 + h * HOUR;
      status = { ok: true, status: llmux(u, u) };
      const r = await m.check('schedule');
      const f = r.groups.find((g) => g.group === 'claude')?.forecast;
      expect(((f?.emptyAt ?? 0) - now / 1000) / 3600).toBeCloseTo(3.75, 1);
      expect(r.posts).toEqual([]);
    }
    expect(m.episodes().claude?.ts).toBe('ts1');
  });

  it('two checks at once share one read (manual and scheduled overlapping)', async () => {
    let reads = 0;
    const m = monitor();
    (m as any).deps.readStatus = async () => {
      reads += 1;
      await new Promise((r) => setTimeout(r, 10));
      return { ok: true, status: llmux(0.5, 0.5) };
    };
    const [a, b] = await Promise.all([m.check('schedule'), m.check('manual')]);
    expect(reads).toBe(1);
    expect(a).toBe(b);
  });

  it('a channel changed to one it cannot find ends the episode — nothing more to the old thread (review round 5)', async () => {
    const m = monitor();
    await openEpisode(m);
    const before = posts.length;
    settings = { ...settings, channel: '#gone' };
    now = T0 + 2 * HOUR;
    status = { ok: true, status: llmux(0.97, 0.97) };
    const r = await m.check('schedule');
    expect(r.posts[0]).toMatchObject({ kind: 'failed', reason: 'channel #gone not found' });
    expect(posts).toHaveLength(before);
    expect(m.episodes()).toEqual({});
  });

  it('reports a channel it cannot find instead of opening an episode', async () => {
    settings = { ...settings, channel: '#missing' };
    const m = monitor();
    status = { ok: true, status: llmux(1, 1) };
    const r = await m.check('schedule');
    expect(r.posts).toEqual([{ group: 'claude', kind: 'failed', reason: 'channel #missing not found' }]);
    expect(m.episodes()).toEqual({});
  });

  it('runs hourly, the first check an hour after the last stored reading — at least a minute after boot', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(T0);
      status = { ok: true, status: llmux(0.5, 0.5) };
      const state = new TokenBurnState(dir);
      await monitor(state).check('schedule'); // a reading at T0, as a previous process left it
      let reads = 0;
      const deps = {
        readStatus: async () => {
          reads += 1;
          return status;
        },
      };
      vi.setSystemTime(T0 + 10 * 60_000); // the daemon restarts 10 minutes later
      const m = new TokenBurnMonitor({ ...(monitor(state) as any).deps, ...deps, now: () => Date.now() });
      m.start();
      await vi.advanceTimersByTimeAsync(49 * 60_000);
      expect(reads).toBe(0);
      await vi.advanceTimersByTimeAsync(60_000); // T0 + 1 h
      expect(reads).toBe(1);
      await vi.advanceTimersByTimeAsync(60 * 60_000);
      expect(reads).toBe(2);
      m.stop();
      await vi.advanceTimersByTimeAsync(3 * 60 * 60_000);
      expect(reads).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
