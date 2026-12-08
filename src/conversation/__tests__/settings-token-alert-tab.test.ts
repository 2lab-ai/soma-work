/**
 * The settings page 토큰 알림 tab, client half: the state first (one word, the conclusion, each provider's numbers
 * with a bar), then the hourly history, then the setting an admin changes in admin mode. Functions are cut out of
 * the shipped script.
 */

import { describe, expect, it } from 'vitest';
import { renderSettingsPage, SETTINGS_CLIENT_JS, SETTINGS_TABS } from '../settings-page';
import { TOKEN_ALERT_CLIENT_JS, TOKEN_ALERT_TAB_HTML } from '../settings-token-alert-tab';

const ALL_JS = `${TOKEN_ALERT_CLIENT_JS}\n${SETTINGS_CLIENT_JS}`;

function clientFn(name: string): string {
  const plain = ALL_JS.indexOf(`\nfunction ${name}(`);
  const start = plain >= 0 ? plain : ALL_JS.indexOf(`\nasync function ${name}(`);
  if (start < 0) throw new Error(`client function ${name} not found`);
  const end = ALL_JS.indexOf('\n}\n', start);
  return ALL_JS.slice(start + 1, end + 2);
}
function load<T>(fns: string[], inject: Record<string, unknown> = {}): T {
  const names = Object.keys(inject);
  const body = `var _ta = null; var _taBusy = false;\n${fns.map(clientFn).join('\n')}\nreturn { ${fns.join(', ')}, setTa: function (v) { _ta = v; } };`;
  return new Function(...names, body)(...names.map((n) => inject[n])) as T;
}

const AT = Date.UTC(2026, 11, 7, 9, 0, 0);
const data = (over: Record<string, unknown> = {}) => ({
  settings: { enabled: true, channel: null, mentions: null, thresholdHours: null },
  effective: {
    enabled: true,
    channel: '#ai-reports',
    channelFrom: 'release-notes',
    mentions: [{ token: 'U_ADMIN', name: 'zhuge' }],
    mentionsFrom: 'admins',
    thresholdHours: 3,
  },
  defaults: { releaseChannel: '#ai-reports', admins: [{ id: 'U_ADMIN', name: 'zhuge' }] },
  limits: { minThresholdHours: 0.5, maxThresholdHours: 24, maxMentions: 20 },
  monitor: {
    running: true,
    last: {
      at: AT,
      trigger: 'schedule',
      hours: 1,
      groups: [
        {
          group: 'claude',
          label: 'Claude',
          budget: true,
          alert: true,
          unitsPerHour: 0.4,
          remaining: 0.5,
          total: 5,
          emptyAt: AT / 1000 + 4500,
          tokensPerHour: 12_340_000,
        },
        { group: 'codex', label: 'Codex', budget: true, alert: false, unitsPerHour: 0.05, remaining: 1.8, total: 2.4 },
        { group: 'grok', label: 'Grok', budget: false, alert: false, tokensPerHour: 123_000 },
      ],
      posts: [],
    },
    history: [
      { at: AT - 3_600_000, groups: [{ group: 'claude', label: 'Claude', unitsPerHour: 0.2, alert: false }] },
      { at: AT, hours: 1, groups: [{ group: 'claude', label: 'Claude', unitsPerHour: 0.4, alert: true }] },
    ],
    episodes: {},
  },
  ...over,
});

const FNS = [
  'taSummary',
  'taRow',
  'taState',
  'taUnits',
  'taTokens',
  'taDur',
  'taClock',
  'taHistory',
  'taForm',
  'taMentionText',
  'groupCard',
  'esc',
  'escAttr',
];

describe('토큰 알림 tab — the page', () => {
  it('is an admin-only tab whose data loads the first time it is shown', () => {
    expect(SETTINGS_TABS.find((t) => t.id === 'token-alert')).toEqual({
      id: 'token-alert',
      label: '토큰 알림',
      icon: 'alert',
      adminOnly: true,
    });
    const html = renderSettingsPage();
    expect(html).toContain('data-tab="token-alert"');
    expect(html).toContain("if (id === 'token-alert' && !_taLoaded) loadTokenAlert();");
    expect(TOKEN_ALERT_TAB_HTML).toContain('hidden');
  });

  it('ships byte for byte: no template substitutions or backticks in the client script', () => {
    expect(TOKEN_ALERT_CLIENT_JS).not.toContain('${');
    expect(TOKEN_ALERT_CLIENT_JS).not.toContain('`');
  });
});

describe('토큰 알림 tab — what it draws', () => {
  it('opens with the state and the conclusion, then one row per provider with its pace and when it runs out', () => {
    const t = load<any>(FNS, { adminModeOn: () => true });
    t.setTa(data());
    const html: string = t.taSummary();
    const band = html.indexOf('ta-band');
    expect(band).toBeGreaterThan(0);
    expect(html).toContain('<span class="ta-state is-alert">곧 바닥</span>');
    expect(html).toContain('Claude 1시간 15분 뒤 바닥');
    expect(html.indexOf('ta-band')).toBeLessThan(html.indexOf('ta-rows'));
    expect(html).toContain(
      '남은 0.50계정분 / 5.00계정분 (10%) · 시간당 0.40계정분 · 토큰 시간당 1,234만 · 1시간 15분 뒤 바닥',
    );
    expect(html).toContain('<span style="width:10%">');
    expect(html).toContain('<b>여유</b> · 남은 1.80계정분');
    expect(html).toContain('<b>구독 한도 없음</b> · 토큰 시간당 12.3만');
  });

  it('says when there is nothing to do, and why nothing is measured', () => {
    const t = load<any>(FNS, { adminModeOn: () => true });
    const calm = data();
    calm.monitor.last.groups = calm.monitor.last.groups.map((g: any) => ({ ...g, alert: false, emptyAt: undefined }));
    t.setTa(calm);
    expect(t.taSummary()).toContain('3시간 안에 바닥날 프로바이더가 없습니다');
    t.setTa(
      data({
        monitor: {
          running: true,
          last: {
            at: AT,
            trigger: 'manual',
            unavailable: 'auth mode is cct — llmux not in use',
            groups: [],
            posts: [],
          },
          history: [],
          episodes: {},
        },
      }),
    );
    expect(t.taSummary()).toContain('잴 수 없습니다: auth mode is cct');
  });

  it('an unmeasured provider reads 측정 중, never "nothing runs out" (review round 3)', () => {
    const t = load<any>(FNS, { adminModeOn: () => true });
    const fresh = data();
    fresh.monitor.last.groups = [
      { group: 'claude', label: 'Claude', budget: true, alert: false, remaining: 1, total: 2 },
      { group: 'codex', label: 'Codex', budget: true, alert: false, unitsPerHour: 0.01, remaining: 1, total: 2 },
    ] as any;
    t.setTa(fresh);
    const html: string = t.taSummary();
    expect(html).toContain('<span class="ta-state">측정 중</span>');
    expect(html).toContain('Claude: 아직 예측이 없습니다');
    expect(html).not.toContain('바닥날 프로바이더가 없습니다');
  });

  it('draws one bar per hourly check, the alerting ones marked', () => {
    const t = load<any>(FNS, { adminModeOn: () => true });
    t.setTa(data());
    const html: string = t.taHistory();
    expect(html).toContain('시간별 사용량');
    expect(html.match(/<span( class="is-alert")? style="height:/g)).toHaveLength(2);
    expect(html).toContain('<span class="is-alert" style="height:100%"');
    expect(html).toContain('<span style="height:50%"');
  });

  it('shows what applies now and the defaults; fields are locked outside admin mode', () => {
    const on = load<any>(FNS, { adminModeOn: () => true });
    on.setTa(data());
    const form: string = on.taForm();
    expect(form).toContain('지금: <b>#ai-reports</b> (릴리스 노트 채널) · 멘션 <b>zhuge</b> (관리자) · 3시간 안');
    expect(form).not.toContain(' disabled');
    const off = load<any>(FNS, { adminModeOn: () => false });
    off.setTa(data());
    expect(off.taForm()).toContain(' disabled');
  });

  it('the mention field holds ids, so a save sends back exactly who it names (review #5)', () => {
    const t = load<any>(FNS, { adminModeOn: () => true });
    expect(
      t.taMentionText([
        { token: 'U0SAUL0001', name: 'saul' },
        { token: 'S0TEAM', name: '팀 S0TEAM' },
        { token: '!here', name: '@here' },
      ]),
    ).toBe('U0SAUL0001, S0TEAM, @here');
  });

  it('a save sends only the fields the admin changed (review #5)', () => {
    const t = load<any>(['taPayload']);
    const field = (value: string, initial: string, checked?: boolean) => ({
      value,
      checked,
      getAttribute: (name: string) => (name === 'data-initial' ? initial : null),
    });
    const form = (fields: Record<string, unknown>) => ({
      querySelector: (sel: string) => fields[/name="([^"]+)"/.exec(sel)?.[1] ?? ''] ?? null,
    });
    // Only the switch was flipped: the mentions are not re-sent.
    expect(
      t.taPayload(
        form({
          channel: field('#ai', '#ai'),
          mentions: field('U0SAUL0001', 'U0SAUL0001'),
          thresholdHours: field('', ''),
          enabled: field('', 'on', false),
        }),
      ),
    ).toEqual({ enabled: false });
    // A cleared field goes back to the default; a typed threshold is a number.
    expect(
      t.taPayload(
        form({
          channel: field('', '#ai'),
          mentions: field('@kim', 'U0SAUL0001'),
          thresholdHours: field('2', ''),
          enabled: field('', 'on', true),
        }),
      ),
    ).toEqual({ channel: null, mentions: '@kim', thresholdHours: 2 });
  });

  it('shows an alert that could not be posted, and says what a check did (review #4)', () => {
    const t = load<any>([...FNS, 'taCheckText', 'taCheckFailed'], { adminModeOn: () => true });
    const failed = data();
    failed.monitor.last.posts = [{ group: 'claude', kind: 'failed', reason: 'channel #ai not found' }] as any;
    t.setTa(failed);
    expect(t.taSummary()).toContain('<b>알림을 보내지 못했습니다:</b> claude — channel #ai not found');
    expect(t.taCheckText(failed)).toBe('알림을 보내지 못했습니다 — claude: channel #ai not found');
    expect(t.taCheckFailed(failed)).toBe(true);
    const quiet = data();
    expect(t.taCheckText(quiet)).toBe('확인했습니다 — 바닥날 것 같은 프로바이더가 없어 보낸 알림이 없습니다');
    const sent = data();
    sent.monitor.last.posts = [{ group: 'claude', kind: 'alert', channel: 'C1', ts: '1' }] as any;
    expect(t.taCheckText(sent)).toBe('확인했습니다 — 알림 채널에 보냈습니다 (claude)');
  });
});
