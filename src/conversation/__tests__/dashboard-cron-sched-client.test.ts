/**
 * The cron editor's schedule picker, client half. Executes the shipped client code cut out of
 * renderDashboardPage()'s template literal, cooked exactly as the browser receives it (the harness of
 * dashboard-cron-edit-client.test.ts), with injected fakes.
 *
 *   read     the job's UTC expression opens as the picker's Korean-time state (매일 · 요일 지정 · 매시간 · N분마다),
 *            or as 직접 입력 when the picker cannot say it
 *   write    the picked state becomes the UTC expression the scheduler reads; a weekday set whose hours fall on
 *            two UTC days is refused, not written wrong
 *   preview  the next fires are the scheduler's (soma-lib's matcher), said in Korean time
 *   form     presses and selects write the draft and the raw field; typing in the raw field moves the picker
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pageText, registerPageCatalog, scanPage } from '@soma/common/i18n-page';
import { matchesCronExpression } from 'soma-lib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { viewerScope } from '../__fixtures__/viewer-scope';

const DASHBOARD_TS = readFileSync(join(__dirname, '..', 'dashboard.ts'), 'utf-8');
const TEMPLATE = DASHBOARD_TS.slice(DASHBOARD_TS.indexOf('function renderDashboardPage('));

function cook(fragment: string): string {
  if (fragment.includes('`') || fragment.includes('${')) throw new Error('fragment is not a plain template slice');
  return new Function(`return \`${fragment}\`;`)() as string;
}
function declarationCount(name: string): number {
  const re = new RegExp(`^(?:async function|function|var|let|const) ${name.replace(/[$]/g, '\\$')}\\b`, 'gm');
  return (TEMPLATE.match(re) ?? []).length;
}
function clientFn(name: string): string {
  const n = declarationCount(name);
  if (n > 1) throw new Error(`client ${name} is declared ${n} times`);
  let start = TEMPLATE.indexOf(`\nfunction ${name}(`);
  if (start < 0) start = TEMPLATE.indexOf(`\nasync function ${name}(`);
  if (start < 0) throw new Error(`client function ${name} not found`);
  const end = TEMPLATE.indexOf('\n}\n', start);
  return cook(TEMPLATE.slice(start + 1, end + 2));
}
function clientVar(name: string): string {
  const m = TEMPLATE.match(new RegExp(`^(var ${name} = .*?;)(?:\\s*//.*)?$`, 'm'));
  if (!m) throw new Error(`client var ${name} not found`);
  return cook(m[1]);
}
const STATE = 'function __state() { return _cronDetail; }\nfunction __setState(v) { _cronDetail = v; }';
function load<T>(fns: string[], vars: string[], inject: Record<string, unknown> = {}): T {
  ({ fns, inject } = viewerScope(fns, inject));
  const names = Object.keys(inject);
  const body = `${vars.map(clientVar).join('\n')}\n${fns.map(clientFn).join('\n')}\n${STATE}\nreturn { ${[...fns, '__state', '__setState'].join(', ')} };`;
  return new Function(...names, body)(...names.map((n) => inject[n])) as T;
}

const SCHED_FNS = [
  'esc',
  'escAttr',
  'cronFieldSet',
  'cronFieldList',
  'cronNextFires',
  'cronKstClock',
  'cronSchedOf',
  'cronSchedExpr',
  'cronSchedWords',
  'cronSchedPreview',
  'renderCronSchedPicker',
];
const SCHED_VARS = ['CRON_SCHED_MODE', 'CRON_SCHED_DAY', 'CRON_SCHED_EVERY', 'CRON_SCHED_WORD', 'CRON_SCHED_SAID'];

type Sched = { mode: string; hours: number[]; minute: number; days: number[]; every: number };
type Pure = {
  cronFieldSet(f: string, min: number, max: number): Record<number, true> | null;
  cronFieldList(v: number[]): string;
  cronNextFires(expr: string, nowMs: number, n: number): number[] | null;
  cronKstClock(ms: number): string;
  cronSchedOf(expr: string): Sched;
  cronSchedExpr(s: Sched): { expr?: string; say?: string };
  cronSchedWords(s: Sched): string;
  cronSchedPreview(s: Sched, expr: string, nowMs: number): { tone: string; text: string };
  renderCronSchedPicker(s: Sched, expr: string, nowMs: number): string;
};
const pure = () => load<Pure>(SCHED_FNS, SCHED_VARS);

// Friday 2026-12-04 18:05 in Korea.
const NOW = Date.parse('2026-12-04T09:05:00Z');
const SAID = {
  straddle:
    '고른 시각이 한국 시간 오전 9시 앞뒤로 나뉘어 요일을 한 식으로 쓸 수 없어요 — 9시 전이나 9시부터로만 고르거나 직접 입력을 쓰세요',
};

describe('read — the job’s UTC expression opens in Korean time', () => {
  const p = pure();
  const cases: Array<[string, Partial<Sched>, string]> = [
    ['0 20 * * *', { mode: 'daily', hours: [5], minute: 0 }, '매일 05:00'],
    ['30 0,2,4,6 * * *', { mode: 'daily', hours: [9, 11, 13, 15], minute: 30 }, '매일 09:30, 11:30, 13:30, 15:30'],
    ['0 0 * * 1-5', { mode: 'weekly', hours: [9], minute: 0, days: [1, 2, 3, 4, 5] }, '평일 09:00'],
    // From 15:00 UTC it is already the next day in Korea: Sunday 20:00 UTC is Monday 05:00 KST.
    ['0 20 * * 0', { mode: 'weekly', hours: [5], minute: 0, days: [1] }, '월요일 05:00'],
    ['0 20 * * 7', { mode: 'weekly', hours: [5], minute: 0, days: [1] }, '월요일 05:00'],
    ['0 9 * * 1-5', { mode: 'weekly', hours: [18], minute: 0, days: [1, 2, 3, 4, 5] }, '평일 18:00'],
    ['0 22 * * 5,6', { mode: 'weekly', hours: [7], minute: 0, days: [0, 6] }, '주말 07:00'],
    ['0 1 * * 1,3', { mode: 'weekly', hours: [10], minute: 0, days: [1, 3] }, '월요일, 수요일 10:00'],
    ['*/10 * * * *', { mode: 'every', every: 10 }, '10분마다'],
    ['*/7 * * * *', { mode: 'every', every: 7 }, '7분마다'],
    ['15 * * * *', { mode: 'hourly', minute: 15 }, '매시 15분'],
    ['0 */6 * * *', { mode: 'daily', hours: [3, 9, 15, 21], minute: 0 }, '매일 03:00, 09:00, 15:00, 21:00'],
    // A stepped range is read as the hours it matches (here only 09 UTC).
    ['0 9-10/2 * * 1', { mode: 'weekly', hours: [18], minute: 0, days: [1] }, '월요일 18:00'],
  ];
  it.each(cases)('%s → %o (%s)', (expr, state, words) => {
    const s = p.cronSchedOf(expr);
    expect(s).toMatchObject(state);
    expect(p.cronSchedWords(s)).toBe(words);
  });

  it('what the picker cannot say opens in 직접 입력', () => {
    for (const expr of [
      '0 9 1 * *', // a day of the month
      '0 9 * 12 *', // a month
      '0,30 9 * * *', // two minutes
      '0 23,1 * * 1', // hours on two Korean days (Tue 08:00 and Mon 10:00): one weekday set cannot say it
      '* * * * *',
      '0 * * * 1-5',
      '*/0 * * * *',
      '0 24 * * *',
      'every day',
      '',
    ]) {
      expect(p.cronSchedOf(expr).mode, expr).toBe('custom');
    }
  });

  it('round trip: an expression the picker reads, it writes back as it was (lists stay lists)', () => {
    for (const expr of [
      '0 20 * * *',
      '30 0,2,4,6 * * *',
      '0 0 * * 1-5',
      '0 20 * * 0',
      '0 22 * * 5,6',
      '*/10 * * * *',
      '15 * * * *',
    ]) {
      expect(p.cronSchedExpr(p.cronSchedOf(expr)), expr).toEqual({ expr });
    }
  });
});

describe('write — Korean time to the UTC expression the scheduler reads', () => {
  const p = pure();
  const s = (o: Partial<Sched>): Sched => ({ mode: 'daily', hours: [], minute: 0, days: [], every: 10, ...o });

  it('hours move back nine; hours before 09:00 in Korea move the weekday back one', () => {
    expect(p.cronSchedExpr(s({ hours: [5] }))).toEqual({ expr: '0 20 * * *' });
    expect(p.cronSchedExpr(s({ hours: [0, 23], minute: 45 }))).toEqual({ expr: '45 14,15 * * *' });
    expect(p.cronSchedExpr(s({ hours: [9, 10, 11, 12, 18] }))).toEqual({ expr: '0 0-3,9 * * *' });
    expect(p.cronSchedExpr(s({ mode: 'weekly', hours: [9], days: [1, 2, 3, 4, 5] }))).toEqual({ expr: '0 0 * * 1-5' });
    // Monday–Friday 05:00 KST = Sunday–Thursday 20:00 UTC.
    expect(p.cronSchedExpr(s({ mode: 'weekly', hours: [5], days: [1, 2, 3, 4, 5] }))).toEqual({
      expr: '0 20 * * 0-4',
    });
    // Sunday 07:00 KST = Saturday 22:00 UTC.
    expect(p.cronSchedExpr(s({ mode: 'weekly', hours: [7], days: [0] }))).toEqual({ expr: '0 22 * * 6' });
    expect(p.cronSchedExpr(s({ mode: 'weekly', hours: [7, 10], days: [0, 1, 2, 3, 4, 5, 6] }))).toEqual({
      expr: '0 1,22 * * *',
    });
    expect(p.cronSchedExpr(s({ mode: 'hourly', minute: 30 }))).toEqual({ expr: '30 * * * *' });
    expect(p.cronSchedExpr(s({ mode: 'every', every: 15 }))).toEqual({ expr: '*/15 * * * *' });
  });

  it('refuses what one expression cannot say, and an empty pick', () => {
    // Monday 05:00 is Sunday in UTC, Monday 10:00 is Monday: the weekday shift differs per hour.
    expect(p.cronSchedExpr(s({ mode: 'weekly', hours: [5, 10], days: [1] }))).toEqual({ say: SAID.straddle });
    expect(p.cronSchedExpr(s({ hours: [] }))).toEqual({ say: '시를 하나 이상 골라 주세요' });
    expect(p.cronSchedExpr(s({ mode: 'weekly', hours: [9], days: [] }))).toEqual({
      say: '요일을 하나 이상 골라 주세요',
    });
    expect(p.cronSchedExpr(s({ mode: 'custom' }))).toEqual({ say: '' });
  });

  it('every write is what the scheduler fires at those Korean times (soma-lib matcher, a week of minutes)', () => {
    const picks: Sched[] = [
      s({ hours: [5] }),
      s({ hours: [0, 8, 9, 23], minute: 15 }),
      s({ mode: 'weekly', hours: [5, 7], days: [1, 3, 5] }),
      s({ mode: 'weekly', hours: [9, 18], minute: 30, days: [0, 6] }),
    ];
    for (const pick of picks) {
      const { expr } = p.cronSchedExpr(pick);
      expect(expr).toBeTruthy();
      const want = new Set<string>();
      const got = new Set<string>();
      for (let t = NOW - (NOW % 60000); t < NOW + 7 * 86400000; t += 60000) {
        const kst = new Date(t + 9 * 3600000);
        const day = kst.getUTCDay();
        const on =
          kst.getUTCMinutes() === pick.minute &&
          pick.hours.includes(kst.getUTCHours()) &&
          (pick.mode === 'daily' || pick.days.includes(day));
        if (on) want.add(String(t));
        if (matchesCronExpression(expr as string, new Date(t))) got.add(String(t));
      }
      expect(got, expr).toEqual(want);
    }
  });
});

describe('preview — the scheduler’s next fires, in Korean time', () => {
  const p = pure();

  it('fires match soma-lib minute by minute, none skipped', () => {
    for (const expr of [
      '0 20 * * *',
      '30 0,2,4,6 * * *',
      '0 20 * * 0',
      '*/10 * * * *',
      '5 4 */2 * 1-5',
      '0 0 1-7 * 1',
    ]) {
      const fires = p.cronNextFires(expr, NOW, 3) as number[];
      expect(fires).toHaveLength(3);
      let at = 0;
      for (let t = NOW - (NOW % 60000) + 60000; at < 3; t += 60000) {
        if (matchesCronExpression(expr, new Date(t))) expect(fires[at++], expr).toBe(t);
      }
    }
  });

  it('says them in Korean time; an expression the scheduler would not take says so', () => {
    expect((p.cronNextFires('0 20 * * *', NOW, 3) as number[]).map(p.cronKstClock)).toEqual([
      '12/5 토요일 05:00',
      '12/6 일요일 05:00',
      '12/7 월요일 05:00',
    ]);
    expect(p.cronNextFires('0 0 30 2 *', NOW, 3)).toEqual([]);
    expect(p.cronNextFires('61 * * * *', NOW, 3)).toBeNull();
    expect(p.cronNextFires('0 9 * *', NOW, 3)).toBeNull();
    const daily = p.cronSchedOf('0 20 * * *');
    expect(p.cronSchedPreview(daily, '0 20 * * *', NOW)).toEqual({
      tone: '',
      text: '매일 05:00 · 다음 실행 (한국 시간): 12/5 토요일 05:00, 12/6 일요일 05:00, 12/7 월요일 05:00',
    });
    const custom = p.cronSchedOf('0 9 1 * *');
    expect(p.cronSchedPreview(custom, '0 9 1 * *', NOW).text).toBe(
      '다음 실행 (한국 시간): 1/1 금요일 18:00, 2/1 월요일 18:00, 3/1 월요일 18:00',
    );
    expect(p.cronSchedPreview(custom, '0 9 *', NOW)).toEqual({
      tone: 'fail',
      text: '5칸 cron 식이 아니에요 — 분 시 일 월 요일, UTC 기준',
    });
    expect(p.cronSchedPreview(custom, '0 0 30 2 *', NOW).text).toBe('1년 안에 실행되는 때가 없어요');
    const straddle: Sched = { mode: 'weekly', hours: [5, 10], minute: 0, days: [1], every: 10 };
    expect(p.cronSchedPreview(straddle, '0 20 * * 0', NOW)).toEqual({ tone: 'fail', text: SAID.straddle });
  });

  it('draws the mode chips, the pressed days and hours, the minute, and the line', () => {
    const html = p.renderCronSchedPicker(p.cronSchedOf('0 20 * * 0'), '0 20 * * 0', NOW);
    const pressed = [...html.matchAll(/data-cron-pick="(\w+)" data-v="(\w+)" aria-pressed="true"/g)].map(
      (m) => `${m[1]}:${m[2]}`,
    );
    expect(pressed).toEqual(['mode:weekly', 'day:1', 'hour:5']);
    // Monday first; 24 hour toggles; every control is a real button.
    expect([...html.matchAll(/data-cron-pick="day" data-v="(\d)"/g)].map((m) => m[1])).toEqual([
      '1',
      '2',
      '3',
      '4',
      '5',
      '6',
      '0',
    ]);
    expect(html.match(/data-cron-pick="hour"/g)).toHaveLength(24);
    expect(html).toContain('<button type="button" class="ui-chip is-sm" data-cron-pick="mode" data-v="custom"');
    expect(html).toContain('<select class="ui-input" data-cron-pick="minute"><option value="0" selected>00</option>');
    expect(html).toContain('aria-label="시 (한국 시간)"');
    expect(html).toContain('<p class="cron-sched-say" id="cron-sched-say" aria-live="polite">월요일 05:00 · 다음 실행');
    // A minute off the five-minute grid and an interval off the list are offered as they are.
    expect(p.renderCronSchedPicker(p.cronSchedOf('7 3 * * *'), '7 3 * * *', NOW)).toContain(
      '<option value="7" selected>07</option>',
    );
    const every = p.renderCronSchedPicker(p.cronSchedOf('*/7 * * * *'), '*/7 * * * *', NOW);
    expect(every).toContain('<option value="7" selected>7분마다</option>');
    expect(every).not.toContain('data-cron-pick="hour"');
    expect(p.renderCronSchedPicker(p.cronSchedOf('x'), 'x', NOW)).toContain('data-tone="fail"');
  });
});

/** An element as these functions touch it: markup, text, attributes, focus. */
function fakeEl(id = '') {
  const attrs: Record<string, string> = {};
  const el: any = {
    id,
    value: '',
    textContent: '',
    innerHTML: '',
    setAttribute: (k: string, v: unknown) => {
      attrs[k] = String(v);
    },
    getAttribute: (k: string) => (k in attrs ? attrs[k] : null),
    removeAttribute: (k: string) => {
      delete attrs[k];
    },
    focus: vi.fn(),
  };
  return el;
}

describe('form — presses and selects write the draft and the raw field', () => {
  // The next fires are counted from now: the form runs on a frozen clock (Friday 2026-12-04 18:05 KST).
  beforeEach(() => {
    vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  type F = {
    cronDetailEdit(): void;
    cronDetailSave(): Promise<void>;
    onCronDetailClick(e: unknown): void;
    onCronDetailInput(e: unknown): void;
    __state(): any;
    __setState(v: unknown): void;
  };
  const DETAIL = {
    id: 'job-1',
    name: 'nightly-qa',
    expression: '0 9 * * 1-5',
    prompt: 'p',
    owner: 'U_OWNER',
    channel: 'C0001',
    threadTs: null,
    mode: 'default',
    target: 'channel',
    model: { type: 'default' },
  };
  function form() {
    const meta = fakeEl('cron-drawer-meta');
    const metaFocus = fakeEl();
    meta.querySelector = vi.fn(() => metaFocus);
    const box = fakeEl('cron-sched');
    const focused = fakeEl();
    box.querySelector = vi.fn(() => focused);
    const raw = fakeEl('cron-edit-expression');
    const status = fakeEl('cron-detail-status');
    const els: Record<string, any> = {
      'cron-drawer-meta': meta,
      'cron-sched': box,
      'cron-edit-expression': raw,
      'cron-detail-status': status,
      'cron-edit-save': fakeEl('cron-edit-save'),
    };
    const fetch = vi.fn(async (_url: string, init: any) => {
      const body = JSON.parse(init.body);
      return { ok: true, status: 200, json: async () => ({ job: { ...DETAIL, ...body } }) };
    });
    const f = load<F>(
      [
        ...SCHED_FNS,
        'cronSchedBlocked',
        'cronDraftOf',
        'cronEditOptions',
        'renderCronEditForm',
        'cronDetailStatus',
        'cronDetailFocus',
        'cronDetailEdit',
        'cronSchedPress',
        'cronSchedInput',
        'cronSchedApply',
        'cronSchedPaint',
        'onCronDetailClick',
        'onCronDetailInput',
        'cronEditPatch',
        'cronDetailWrite',
        'cronEditBusy',
        'cronEditInvalid',
        'cronDetailError',
        'cronDetailCancel',
        'cronDetailSave',
      ],
      [
        '_cronDetail',
        'CRON_MODE_LABEL',
        'CRON_TARGET_LABEL',
        'CRON_MODEL_LABEL',
        'CRON_CONDITION_NONE',
        'CRON_CONDITION_HINT',
        'CRON_PROMPT_HINT',
        ...SCHED_VARS,
      ],
      {
        document: { getElementById: (id: string) => els[id] ?? null },
        fetch,
        refreshCsrfToken: vi.fn(async () => {}),
        paintCronDrawer: vi.fn(),
        loadCronJobs: vi.fn(),
        _csrfToken: 'tok-1',
      },
    );
    f.__setState({ key: 'id:job-1', jobId: 'job-1', job: DETAIL, draft: null, say: '' });
    f.cronDetailEdit();
    raw.value = DETAIL.expression;
    const press = (kind: string, v: string | number) => {
      const b = fakeEl();
      b.setAttribute('data-cron-pick', kind);
      b.setAttribute('data-v', String(v));
      f.onCronDetailClick({ target: { closest: (sel: string) => (sel === '[data-cron-pick]' ? b : null) } });
    };
    const pick = (kind: string, v: number) => {
      const t = fakeEl();
      t.setAttribute('data-cron-pick', kind);
      t.value = String(v);
      f.onCronDetailInput({ target: t });
    };
    const type = (v: string) => {
      const t = fakeEl();
      t.setAttribute('data-cron-field', 'expression');
      t.value = v;
      f.onCronDetailInput({ target: t });
    };
    const sent = () => fetch.mock.calls.map((c) => JSON.parse(c[1].body));
    return {
      f,
      meta,
      metaFocus,
      box,
      raw,
      status,
      focused,
      fetch,
      sent,
      press,
      pick,
      type,
      expr: () => f.__state().draft.expression,
    };
  }

  it('편집 opens the picker on the job’s schedule in Korean time, above the raw field', () => {
    const e = form();
    expect(e.f.__state().sched).toEqual({ mode: 'weekly', hours: [18], minute: 0, days: [1, 2, 3, 4, 5], every: 10 });
    const html = e.meta.innerHTML;
    expect(html).toContain(
      '<div class="cron-sched" id="cron-sched" role="group" aria-label="스케줄 고르기 (한국 시간)">',
    );
    expect(html.indexOf('id="cron-sched"')).toBeLessThan(html.indexOf('id="cron-edit-expression"'));
    expect(html).toContain(
      '평일 18:00 · 다음 실행 (한국 시간): 12/7 월요일 18:00, 12/8 화요일 18:00, 12/9 수요일 18:00',
    );
  });

  it('a press writes the expression to the draft and the raw field, and focus returns to that control', () => {
    const e = form();
    e.press('mode', 'daily');
    expect(e.expr()).toBe('0 9 * * *');
    expect(e.raw.value).toBe('0 9 * * *');
    expect(e.box.querySelector).toHaveBeenLastCalledWith('[data-cron-pick="mode"][data-v="daily"]');
    expect(e.focused.focus).toHaveBeenCalled();
    expect(e.box.innerHTML).toContain('data-cron-pick="mode" data-v="daily" aria-pressed="true"');
    e.press('hour', 18);
    e.press('hour', 5);
    expect(e.expr()).toBe('0 20 * * *');
    // Back to 요일 지정: the weekdays it had (월–금) at 05:00 KST = Sunday–Thursday 20:00 UTC.
    e.press('mode', 'weekly');
    expect(e.expr()).toBe('0 20 * * 0-4');
    e.pick('minute', 30);
    expect(e.expr()).toBe('30 20 * * 0-4');
    expect(e.box.querySelector).toHaveBeenLastCalledWith('select[data-cron-pick="minute"]');
    e.press('day', 6);
    expect(e.expr()).toBe('30 20 * * 0-5');
    e.press('mode', 'every');
    e.pick('every', 15);
    expect(e.expr()).toBe('*/15 * * * *');
    e.press('mode', 'hourly');
    expect(e.expr()).toBe('30 * * * *');
  });

  it('a pick one expression cannot say leaves the expression as it was and says why', () => {
    const e = form();
    e.press('hour', 5); // 05:00 and 18:00 on weekdays fall on two UTC weekdays
    expect(e.expr()).toBe('0 9 * * 1-5');
    expect(e.raw.value).toBe('0 9 * * 1-5');
    expect(e.box.innerHTML).toContain(`data-tone="fail">${SAID.straddle}</p>`);
    e.press('hour', 18);
    expect(e.expr()).toBe('0 20 * * 0-4');
    e.press('day', 1);
    e.press('day', 2);
    e.press('day', 3);
    e.press('day', 4);
    // Each press writes (Friday alone is Thursday 20:00 UTC); none left says so and keeps the last one.
    expect(e.expr()).toBe('0 20 * * 4');
    e.press('day', 5);
    expect(e.expr()).toBe('0 20 * * 4');
    expect(e.box.innerHTML).toContain('요일을 하나 이상 골라 주세요');
  });

  it('typing in the raw field moves the picker along; 직접 입력 writes nothing', () => {
    const e = form();
    e.type('*/10 * * * *');
    expect(e.expr()).toBe('*/10 * * * *');
    expect(e.f.__state().sched).toMatchObject({ mode: 'every', every: 10 });
    expect(e.box.innerHTML).toContain('data-cron-pick="mode" data-v="every" aria-pressed="true"');
    e.type('0 9 1 * *');
    expect(e.f.__state().sched.mode).toBe('custom');
    expect(e.box.innerHTML).toContain('다음 실행 (한국 시간): 1/1 금요일 18:00');
    e.press('mode', 'custom');
    expect(e.expr()).toBe('0 9 1 * *');
    // From 직접 입력 to 매일: nothing was picked yet, so it starts at 09:00.
    e.press('mode', 'daily');
    expect(e.expr()).toBe('0 0 * * *');
  });

  it('nothing moves while 저장 is on its way, or with no form open', () => {
    const e = form();
    e.f.__state().saving = true;
    e.press('mode', 'daily');
    e.pick('minute', 30);
    expect(e.expr()).toBe('0 9 * * 1-5');
    e.f.__state().saving = false;
    e.f.__state().draft = null;
    e.press('mode', 'daily');
    expect(e.f.__state().sched.mode).toBe('weekly');
  });

  it('저장 sends nothing while the pick is not one expression (straddle) — the earlier expression would run on other days', async () => {
    const e = form();
    // A weekday 18:00 job → 매일 → add 05 → back to 요일 지정: 05:00 and 18:00 on weekdays are two UTC weekdays.
    e.press('mode', 'daily');
    e.press('hour', 5);
    expect(e.expr()).toBe('0 9,20 * * *');
    e.press('mode', 'weekly');
    expect(e.box.innerHTML).toContain(`data-tone="fail">${SAID.straddle}</p>`);
    expect(e.expr()).toBe('0 9,20 * * *'); // the raw field still holds the daily expression
    await e.f.cronDetailSave();
    expect(e.fetch).not.toHaveBeenCalled();
    expect(e.f.__state().draft).not.toBeNull();
    expect(e.status.textContent).toBe(SAID.straddle);
    expect(e.status.getAttribute('data-tone')).toBe('fail');
    expect(e.meta.querySelector).toHaveBeenLastCalledWith('#cron-sched [data-cron-pick="mode"][aria-pressed="true"]');
    expect(e.metaFocus.focus).toHaveBeenCalled();
    // A pick that is one expression again takes the refusal away and saves what it shows.
    e.press('hour', 18);
    expect(e.expr()).toBe('0 20 * * 0-4');
    expect(e.status.textContent).toBe('');
    await e.f.cronDetailSave();
    expect(e.sent()).toEqual([{ expression: '0 20 * * 0-4' }]);
    expect(e.status.textContent).toBe('저장했어요');
  });

  it('저장 sends nothing with the last hour or the last day taken away; a typed expression clears it', async () => {
    const hour = form();
    hour.press('mode', 'daily');
    hour.press('hour', 18);
    expect(hour.expr()).toBe('0 9 * * *');
    await hour.f.cronDetailSave();
    expect(hour.fetch).not.toHaveBeenCalled();
    expect(hour.status.textContent).toBe('시를 하나 이상 골라 주세요');
    // Typing a valid expression in the raw field: the picker follows it, the refusal goes, 저장 sends it.
    hour.type('0 1 * * *');
    expect(hour.f.__state().sched).toMatchObject({ mode: 'daily', hours: [10] });
    expect(hour.status.textContent).toBe('');
    await hour.f.cronDetailSave();
    expect(hour.sent()).toEqual([{ expression: '0 1 * * *' }]);

    const day = form();
    for (const d of [1, 2, 3, 4]) day.press('day', d);
    expect(day.expr()).toBe('0 9 * * 5');
    day.press('day', 5);
    await day.f.cronDetailSave();
    expect(day.fetch).not.toHaveBeenCalled();
    expect(day.status.textContent).toBe('요일을 하나 이상 골라 주세요');
    day.press('day', 3);
    expect(day.status.textContent).toBe('');
    await day.f.cronDetailSave();
    expect(day.sent()).toEqual([{ expression: '0 9 * * 3' }]);
  });

  it('a click on the picker’s select is not a press; the drawer’s own buttons still route', () => {
    const calls: string[] = [];
    const f = load<{ onCronDetailClick(e: unknown): void }>(['onCronDetailClick'], [], {
      cronSchedPress: () => calls.push('press'),
      cronDetailEdit: () => calls.push('edit'),
    });
    const select = fakeEl();
    select.setAttribute('data-cron-pick', 'minute');
    const edit = fakeEl();
    edit.setAttribute('data-cron-act', 'edit');
    f.onCronDetailClick({ target: { closest: (sel: string) => (sel === '[data-cron-pick]' ? select : edit) } });
    expect(calls).toEqual(['edit']);
  });
});

describe('words', () => {
  it('an English viewer reads every word of the picker: the page scanner finds an entry for each Korean string', () => {
    registerPageCatalog(
      JSON.parse(
        readFileSync(
          join(__dirname, '..', '..', '..', 'packages', 'common', 'src', 'i18n-catalog', 'en-page.json'),
          'utf-8',
        ),
      ),
    );
    const fns = [...SCHED_FNS.slice(2), 'cronSchedPress', 'cronSchedInput', 'cronSchedApply', 'cronSchedPaint'];
    const script = `<script>\n${SCHED_VARS.map(clientVar).join('\n')}\n${fns.map(clientFn).join('\n')}\n</script>`;
    const segs = scanPage(script).filter((seg) => !seg.skip);
    expect(segs.length).toBeGreaterThan(20);
    expect(segs.filter((seg) => pageText(seg.key) === undefined).map((seg) => seg.key)).toEqual([]);
  });
});
