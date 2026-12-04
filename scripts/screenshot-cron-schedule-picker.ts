/**
 * The cron editor's schedule picker — browser receipts on the real dashboard page.
 *
 * The real web server serves the real page; the board, the cron lane and the job are browser routes and the
 * WebSocket is a stub, so every step is deterministic. Each check prints what it judged.
 *
 *   P1  편집 opens the picker on the job's schedule in Korean time (0 9 * * 1-5 = 평일 18:00), above the raw field
 *   P2  매일 → hour 18 off, 05 on → the raw field reads 0 20 * * * and the line says 매일 05:00 with the next fires
 *   P3  요일 지정 with 05:00 and 10:00 → the refusal line in the fail tone, the raw field unchanged
 *   P4  a phone (390): the hours fold to rows of six, nothing overflows the sheet
 *   P5  저장 sends the picked expression as the PATCH body
 *
 * Run from the repo root (keeps state out of the checkout):
 *   SOMA_CONFIG_DIR=$TMP/cfg SOMA_INSTANCE_DIR=$TMP/inst CONVERSATION_VIEWER_TOKEN=t npx tsx scripts/screenshot-cron-schedule-picker.ts [outDir]
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { type Browser, chromium, type Page } from 'playwright';

const OUT = process.argv[2] || path.join(__dirname, '..', 'tmp', 'cron-schedule-picker');
fs.mkdirSync(OUT, { recursive: true });
const PORT = process.env.CRON_PICKER_PORT || '33941';
process.env.CONVERSATION_VIEWER_PORT = PORT;
const BASE_URL = `http://127.0.0.1:${PORT}`;
const NOW = Date.now();

const LANE_JOB = {
  id: 'job-1',
  name: 'nightly-qa',
  expression: '0 9 * * 1-5',
  owner: 'U001',
  channel: 'C0001',
  mode: 'default',
  target: 'channel',
  model: 'default',
  nextRunAt: NOW + 3_600_000,
  lastRunAt: null,
  historyCap: 20,
  runs: [],
};
const DETAIL = {
  id: 'job-1',
  name: 'nightly-qa',
  expression: '0 9 * * 1-5',
  prompt: '오늘 머지된 PR을 모아 QA 메모를 쓴다.',
  owner: 'U001',
  channel: 'C0001',
  threadTs: null,
  mode: 'default',
  target: 'channel',
  model: { type: 'default' },
  runAllowlist: [],
  createdAt: NOW - 30 * 86_400_000,
  scheduleChangedAt: null,
  lastRunAt: null,
  nextRunAt: NOW + 3_600_000,
};

const PAGE_HELPERS = [
  'window.WebSocket = function StubWebSocket(url) { this.url = url; window.__ws = this; };',
  'window.WebSocket.prototype.close = function () {};',
  'window.__name = function (f) { return f; };',
].join('\n');

const patches: unknown[] = [];
async function installMocks(page: Page) {
  await page.addInitScript({ content: PAGE_HELPERS });
  await page.route('**/auth/me', (r) =>
    r.fulfill({ json: { user: { name: 'Zhuge', slackUserId: 'U001' }, csrfToken: 'x' } }),
  );
  await page.route('**/api/dashboard/users', (r) => r.fulfill({ json: { users: [{ id: 'U001', name: 'Zhuge' }] } }));
  await page.route('**/api/dashboard/stats**', (r) => r.fulfill({ json: { stats: [], byDay: [] } }));
  await page.route('**/api/dashboard/usage**', (r) => r.fulfill({ json: { totals: {}, byUser: {}, byDay: [] } }));
  await page.route('**/api/dashboard/sessions**', (r) =>
    r.fulfill({ json: { board: { waiting: [], working: [], idle: [], closed: [] } } }),
  );
  await page.route(/\/api\/dashboard\/cron\/job-1$/, async (r) => {
    if (r.request().method() === 'PATCH') {
      const body = r.request().postDataJSON();
      patches.push(body);
      return r.fulfill({ json: { job: { ...DETAIL, ...body } } });
    }
    return r.fulfill({ json: { job: DETAIL } });
  });
  await page.route(/\/api\/dashboard\/cron(\?.*)?$/, (r) => r.fulfill({ json: { jobs: [LANE_JOB] } }));
}

const failures: string[] = [];
function check(ok: boolean, what: string, detail?: unknown) {
  console.log(`${ok ? '[ok]  ' : '[FAIL]'} ${what}${detail !== undefined ? ` — ${JSON.stringify(detail)}` : ''}`);
  if (!ok) failures.push(what);
}
const sleep = (ms: number) => new Promise((res) => setTimeout(res, ms));

async function openForm(page: Page) {
  // The viewer token (CONVERSATION_VIEWER_TOKEN) as the dashboard's bearer cookie.
  const tok = process.env.CONVERSATION_VIEWER_TOKEN;
  if (tok)
    await page
      .context()
      .addCookies([{ name: 'soma_dash_token', value: encodeURIComponent(`bearer:${tok}`), url: BASE_URL }]);
  await page.goto(`${BASE_URL}/dashboard/U001`);
  await page.waitForFunction('typeof _cronPlan !== "undefined" && _cronPlan && _cronPlan.groups.length > 0', null, {
    timeout: 20_000,
  });
  await page.evaluate('openCronDrawer(_cronPlan.groups[0].key)');
  await sleep(600);
  await page.click('#cron-drawer-meta [data-cron-act="edit"]');
  await page.waitForSelector('#cron-sched [data-cron-pick="hour"]', { timeout: 10_000 });
  await sleep(300);
}
const pressed = (page: Page) =>
  page.$$eval('#cron-sched [aria-pressed="true"]', (els) =>
    els.map((e) => `${e.getAttribute('data-cron-pick')}:${e.getAttribute('data-v')}`),
  );
const say = (page: Page) =>
  page.$eval('#cron-sched-say', (e) => ({ text: e.textContent, tone: e.getAttribute('data-tone') }));
const raw = (page: Page) => page.$eval('#cron-edit-expression', (e) => (e as HTMLInputElement).value);
async function shot(page: Page, name: string) {
  const el = await page.$('#cron-drawer-meta');
  if (el) await el.screenshot({ path: path.join(OUT, name) });
  else await page.screenshot({ path: path.join(OUT, name) });
}

async function desktopRun(browser: Browser) {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: 'ko-KR' });
  const page = await ctx.newPage();
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await installMocks(page);
  await openForm(page);

  const p1 = { pressed: await pressed(page), say: await say(page), raw: await raw(page) };
  const order = await page.evaluate(() => {
    const a = document.getElementById('cron-sched')?.getBoundingClientRect();
    const b = document.getElementById('cron-edit-expression')?.getBoundingClientRect();
    return { picker: a ? Math.round(a.bottom) : null, raw: b ? Math.round(b.top) : null };
  });
  check(
    p1.pressed.join() === 'mode:weekly,day:1,day:2,day:3,day:4,day:5,hour:18' &&
      String(p1.say.text).startsWith('평일 18:00 · 다음 실행 (한국 시간): ') &&
      p1.raw === '0 9 * * 1-5' &&
      (order.picker ?? 0) <= (order.raw ?? 0),
    'P1 the job opens as 평일 18:00 KST, the picker above the raw field',
    { ...p1, order },
  );
  await shot(page, 'p1-open-weekly.png');

  await page.click('#cron-sched [data-cron-pick="mode"][data-v="daily"]');
  await page.click('#cron-sched [data-cron-pick="hour"][data-v="18"]');
  await page.click('#cron-sched [data-cron-pick="hour"][data-v="5"]');
  const p2 = {
    raw: await raw(page),
    say: await say(page),
    focus: await page.evaluate('document.activeElement && document.activeElement.getAttribute("data-v")'),
  };
  check(
    p2.raw === '0 20 * * *' &&
      String(p2.say.text).startsWith('매일 05:00 · 다음 실행 (한국 시간): ') &&
      p2.focus === '5',
    'P2 매일 at 05 KST writes 0 20 * * * and says it; focus stays on the pressed hour',
    p2,
  );
  await shot(page, 'p2-daily-0500.png');

  await page.click('#cron-sched [data-cron-pick="mode"][data-v="weekly"]');
  await page.click('#cron-sched [data-cron-pick="hour"][data-v="10"]');
  const p3 = { raw: await raw(page), say: await say(page) };
  check(
    p3.raw === '0 20 * * 0-4' && p3.say.tone === 'fail' && String(p3.say.text).includes('9시'),
    'P3 05:00 and 10:00 on weekdays is refused, the raw field keeps the last expression',
    p3,
  );
  await shot(page, 'p3-straddle-refused.png');
  await page.click('#cron-sched [data-cron-pick="hour"][data-v="10"]');

  await page.click('#cron-edit-save');
  await sleep(800);
  check(
    patches.length === 1 && JSON.stringify(patches[0]) === JSON.stringify({ expression: '0 20 * * 0-4' }),
    'P5 저장 sends the picked expression',
    patches,
  );
  check(errors.length === 0, 'desktop no page errors', errors);
  await ctx.close();
}

async function phoneRun(browser: Browser) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: 'ko-KR', hasTouch: true });
  const page = await ctx.newPage();
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await installMocks(page);
  await openForm(page);
  const fit = await page.evaluate(() => {
    const box = document.getElementById('cron-sched') as HTMLElement;
    const hours = box.querySelector('.cron-sched-hours') as HTMLElement;
    const first = hours.children[0].getBoundingClientRect();
    const seventh = hours.children[6].getBoundingClientRect();
    return {
      boxW: Math.round(box.getBoundingClientRect().width),
      scrollW: box.scrollWidth,
      clientW: box.clientWidth,
      seventhOnRow2: seventh.top > first.top,
      chipH: Math.round(first.height),
      rowTops: [0, 6, 12, 18].map((i) => Math.round(hours.children[i].getBoundingClientRect().top)),
    };
  });
  check(
    fit.seventhOnRow2 && fit.scrollW <= fit.clientW && fit.chipH >= 44,
    'P4 a phone: hours in rows of six, 44px to a finger, nothing overflows',
    fit,
  );
  // The viewport as the phone shows it (an element shot taller than the screen is laid out again without the
  // touch media query).
  await page.evaluate(() => document.getElementById('cron-sched')?.scrollIntoView({ block: 'start' }));
  await sleep(300);
  await page.screenshot({ path: path.join(OUT, 'p4-phone.png') });
  check(errors.length === 0, 'phone no page errors', errors);
  await ctx.close();
}

async function main() {
  const ws = await import('../src/conversation/web-server');
  await ws.startWebServer({ listen: true });
  try {
    // Single-process Chromium (a sandboxed agent shell cannot register its Mach port for child processes): a browser
    // per run.
    for (const run of [desktopRun, phoneRun]) {
      const browser = await chromium.launch({ headless: true, args: ['--single-process', '--no-zygote'] });
      try {
        await run(browser);
      } finally {
        await browser.close();
      }
    }
  } finally {
    await ws.stopWebServer();
  }
  console.log(`\n${failures.length ? `${failures.length} failed` : 'all checks passed'} — ${OUT}`);
  if (failures.length > 0) process.exit(1);
}

main().then(
  () => process.exit(0),
  (err) => {
    console.error(err);
    process.exit(1);
  },
);
