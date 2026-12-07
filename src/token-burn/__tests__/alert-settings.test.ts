import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  effectiveAlertTargets,
  mentionMarkup,
  parseAlertChannel,
  parseAlertMentions,
  parseThresholdHours,
  TOKEN_ALERT_SETTINGS_FILE,
  TokenAlertSettings,
} from '../alert-settings';

describe('parseAlertChannel', () => {
  it('takes a #name, a bare name, a channel link or an id', () => {
    expect(parseAlertChannel('#ai')).toBe('#ai');
    expect(parseAlertChannel(' AI-Reports ')).toBe('#ai-reports');
    expect(parseAlertChannel('<#C0CHAN0001|ai>')).toBe('C0CHAN0001');
    expect(parseAlertChannel('C0CHAN0001')).toBe('C0CHAN0001');
  });
  it('refuses anything else', () => {
    expect(parseAlertChannel('')).toBeUndefined();
    expect(parseAlertChannel('#has space')).toBeUndefined();
    expect(parseAlertChannel(42)).toBeUndefined();
  });
});

describe('parseAlertMentions', () => {
  const names: Record<string, string> = { saul: 'U0SAUL0001' };
  const resolve = (n: string) => names[n.toLowerCase()];

  it('takes users, teams, @here/@channel and known names, in any of their Slack forms', () => {
    const r = parseAlertMentions('@saul, <@U0ZHUGE001|zhuge> S0TEAM01 <!subteam^S0TEAM02|@ops> @here', resolve);
    expect(r).toEqual({ mentions: ['U0SAUL0001', 'U0ZHUGE001', 'S0TEAM01', 'S0TEAM02', '!here'], invalid: [] });
  });
  it('reports a name it cannot resolve instead of guessing, and drops repeats', () => {
    const r = parseAlertMentions(['@nobody', 'U0SAUL0001', '@saul'], resolve);
    expect(r).toEqual({ mentions: ['U0SAUL0001'], invalid: ['@nobody'] });
  });
  it('renders each token as Slack mrkdwn', () => {
    expect(['U1AB', 'S1AB', '!here', '!channel'].map(mentionMarkup)).toEqual([
      '<@U1AB>',
      '<!subteam^S1AB>',
      '<!here>',
      '<!channel>',
    ]);
  });
});

describe('parseThresholdHours', () => {
  it('takes 0.5–24 hours', () => {
    expect(parseThresholdHours(3)).toBe(3);
    expect(parseThresholdHours('1.5')).toBe(1.5);
    expect(parseThresholdHours(0.1)).toBeUndefined();
    expect(parseThresholdHours(48)).toBeUndefined();
  });
});

describe('effectiveAlertTargets', () => {
  const unset = { version: 1 as const, enabled: true, channel: null, mentions: null, thresholdHours: null };

  it('defaults to the release-notes channel, the admins and 3 hours', () => {
    expect(effectiveAlertTargets(unset, { releaseChannel: '#ai-reports', admins: ['UADMIN1', 'UADMIN2'] })).toEqual({
      enabled: true,
      channel: '#ai-reports',
      channelFrom: 'release-notes',
      mentions: ['UADMIN1', 'UADMIN2'],
      mentionsFrom: 'admins',
      thresholdHours: 3,
    });
  });
  it("uses the admin's choice, including an empty mention list", () => {
    const t = effectiveAlertTargets(
      { ...unset, channel: '#ai', mentions: [], thresholdHours: 2 },
      { releaseChannel: '#ai-reports', admins: ['UADMIN1'] },
    );
    expect(t).toMatchObject({
      channel: '#ai',
      channelFrom: 'setting',
      mentions: [],
      mentionsFrom: 'setting',
      thresholdHours: 2,
    });
  });
  it('has no channel when neither is set', () => {
    const t = effectiveAlertTargets(unset, { admins: [] });
    expect(t.channel).toBeUndefined();
    expect(t.channelFrom).toBe('none');
  });
});

describe('TokenAlertSettings', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'token-alert-'));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('starts unset, saves atomically and reads back after a restart', () => {
    const s = new TokenAlertSettings(dir);
    expect(s.get()).toEqual({ version: 1, enabled: true, channel: null, mentions: null, thresholdHours: null });
    s.set({ channel: '#ai', mentions: ['U0SAUL0001'] });
    const again = new TokenAlertSettings(dir);
    expect(again.get()).toMatchObject({ channel: '#ai', mentions: ['U0SAUL0001'], thresholdHours: null });
    again.set({ channel: null });
    expect(new TokenAlertSettings(dir).get().channel).toBeNull();
  });

  it('a stored mention list with a bad entry falls back to the admins, never to nobody (review round 5)', () => {
    fs.writeFileSync(
      path.join(dir, TOKEN_ALERT_SETTINGS_FILE),
      JSON.stringify({
        version: 1,
        enabled: true,
        channel: '#ai',
        mentions: ['@no such person'],
        thresholdHours: null,
      }),
    );
    expect(new TokenAlertSettings(dir).get().mentions).toBeNull();
  });

  it('never overwrites a file it could not read', () => {
    fs.writeFileSync(path.join(dir, TOKEN_ALERT_SETTINGS_FILE), '{ not json');
    const s = new TokenAlertSettings(dir);
    expect(s.get().channel).toBeNull();
    expect(() => s.set({ channel: '#ai' })).toThrow(/unreadable/);
    expect(fs.readFileSync(path.join(dir, TOKEN_ALERT_SETTINGS_FILE), 'utf8')).toBe('{ not json');
  });
});
