/**
 * The task card's CPU · 메모리 chip and the detail card's 프로세스 tab — browser receipts on the real page, the real
 * routes and the real process monitor over a real process tree.
 *
 * A stand-in for a session's Claude Code process (a shell with three children) is spawned through the same SDK spawn
 * hook a turn uses, tagged with the board session's key. The real web server serves the board (its card carries the
 * monitor's `procUsage`), the process list and pause · resume; only the auxiliary reads (users, stats, the
 * conversation) are browser routes, and the WebSocket is a stub.
 *
 *   R1  the card's foot shows CPU · memory of the whole tree
 *   R1b the card's head has the node badge: the node's name, its CPU and memory gauges, this card's CPU (hot)
 *   R1c a minimized (one-line) card keeps the node badge
 *   R2  the detail card's tab bar has 프로세스 right of 세부, with the process count
 *   R3  the tab lists every process in tree order with the node line and the totals
 *   R3b the tree: guides, each row's working folder and command, a hot row (≥100%) and a busy one (≥10%)
 *   R3c folding a parent hides its subtree and shows its totals; unfolding brings it back
 *   R6  a row opens the process's detail — a snapshot (exe, command line, folder, threads, files) that does not
 *       change while the tab keeps polling
 *   R4  일시중지 on a child stops the real process (ps says T); the row reads 일시중지 and its button 재개
 *   R5  재개 continues it
 *
 * Run from the repo root (state stays out of the checkout):
 *   SOMA_CONFIG_DIR=$TMP/cfg SOMA_INSTANCE_DIR=$TMP/inst CONVERSATION_VIEWER_TOKEN=t npx tsx scripts/screenshot-processes.ts [outDir]
 */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { chromium, type Page } from 'playwright';

const OUT = process.argv[2] || path.join(__dirname, '..', 'screenshots', 'processes');
fs.mkdirSync(OUT, { recursive: true });
const PORT = process.env.PROCESSES_PORT || '33941';
process.env.CONVERSATION_VIEWER_PORT = PORT;
const BASE_URL = `http://127.0.0.1:${PORT}`;
const KEY = 'C601:1700000000.000100';
const NOW = Date.now();

const failures: string[] = [];
const report: string[] = [];
function log(line: string) {
  report.push(line);
  console.log(line);
}
function check(ok: boolean, what: string, detail?: unknown) {
  log(`${ok ? '[ok]  ' : '[FAIL]'} ${what}${detail !== undefined ? ` — ${JSON.stringify(detail)}` : ''}`);
  if (!ok) failures.push(what);
}
const sleep = (ms: number) => new Promise((res) => setTimeout(res, ms));
const psState = (pid: number) =>
  execFileSync('ps', ['-o', 'stat=', '-p', String(pid)])
    .toString()
    .trim();

async function installMocks(page: Page) {
  await page.addInitScript({
    content: [
      'window.WebSocket = function StubWebSocket(url) { this.url = url; };',
      'window.WebSocket.prototype.close = function () {};',
      'window.__name = function (f) { return f; };',
      'localStorage.setItem("soma-board-view", "board");',
    ].join('\n'),
  });
  await page.route('**/auth/me', (r) =>
    r.fulfill({ json: { user: { name: 'Zhuge', slackUserId: 'U001' }, csrfToken: 'x' } }),
  );
  await page.route('**/api/dashboard/users', (r) => r.fulfill({ json: { users: [{ id: 'U001', name: 'Zhuge' }] } }));
  await page.route('**/api/dashboard/stats**', (r) => r.fulfill({ json: { stats: [], byDay: [] } }));
  await page.route('**/api/dashboard/usage**', (r) => r.fulfill({ json: { totals: {}, byUser: {}, byDay: [] } }));
  await page.route(/\/api\/dashboard\/session\/[^/?]+\/(artifacts|worklog)/, (r) =>
    r.fulfill({ json: { artifacts: [], entries: [], hasMore: false } }),
  );
  // The conversation read (GET …/session/:conversationId) — a fixture; every other route is the server's.
  await page.route(/\/api\/dashboard\/session\/conv-601(\?.*)?$/, (r) =>
    r.fulfill({
      json: {
        id: 'conv-601',
        title: '빌드 · 테스트 돌리기',
        titleSub: '',
        turnCount: 1,
        hasMore: false,
        turns: [
          {
            id: 'u1',
            role: 'user',
            timestamp: new Date(NOW).toISOString(),
            userName: 'Zhuge',
            rawContent: '테스트 돌려줘',
            origin: { by: 'user' },
          },
        ],
      },
    }),
  );
}

// The page's CSRF token comes from the mocked /auth/me, so its POSTs go to the real route as the viewer token's
// bearer header (the route's owner gate passes a bearer, as it does for the dashboard's own token).
async function bearerPosts(page: Page) {
  const tok = process.env.CONVERSATION_VIEWER_TOKEN || '';
  await page.route(/\/api\/dashboard\/session\/[^/]+\/processes\/\d+\/(pause|resume)$/, (r) =>
    r.continue({ headers: { ...r.request().headers(), authorization: `Bearer ${tok}` } }),
  );
}

async function main() {
  const ws = await import('../src/conversation/web-server');
  const dashboard = await import('../src/conversation/dashboard');
  const { upsertChannel } = await import('../src/channel-registry');
  const { createTrackedClaudeProcessSpawner, getClaudeChildProcessRegistry } = await import(
    '../src/agent-runtime/claude-child-process-registry'
  );
  const { LocalProcessMonitor } = await import('../src/process-monitor');
  // The sampler's read-only programs and the cwd reader live in @soma/common since RN-6 (#1537).
  const { runReadOnly } = await import('@soma/common/process-sampler/read-only');
  const { createCwdReader } = await import('@soma/common/process-sampler/cwd-reader');
  const { createProcessInspector } = await import('../src/process-monitor/process-inspector');

  upsertChannel({ id: 'C601', name: '', isPrivate: false });
  dashboard.setDashboardSessionAccessor(
    () =>
      new Map([
        [
          KEY,
          {
            sessionId: 'sid',
            ownerId: 'U001',
            ownerName: 'Zhuge',
            channelId: 'C601',
            threadTs: '1700000000.000100',
            conversationId: 'conv-601',
            title: '빌드 · 테스트 돌리기',
            model: 'claude-opus-5-5[1m]',
            workflow: 'zwork',
            activityState: 'working',
            state: 'MAIN',
            lastActivity: new Date(NOW),
            activeLegStartedAtMs: NOW - 4 * 60_000,
          } as any,
        ],
      ]),
  );

  // Everything below runs inside one cleanup scope: a failed launch (no Chromium, a taken port) must still kill the
  // stand-in tree — it burns a core — and stop what started.
  let root: import('node:child_process').ChildProcess | null = null;
  let monitor: InstanceType<typeof LocalProcessMonitor> | null = null;
  let browser: import('playwright').Browser | null = null;
  let serverStarted = false;
  try {
    // The stand-in tree, in /tmp: sh → node with two spinning threads (~200%: hot), sleep, sh in /usr → node at ~25% of
    // a core (busy), sleep.
    const spawn = createTrackedClaudeProcessSpawner(undefined, { sessionKey: KEY });
    const node = process.execPath;
    const hot = `${node} -e 'const W=require("worker_threads").Worker;for(let i=0;i<2;i++)new W("for(;;){}",{eval:true})'`;
    const busy = `${node} -e "setInterval(function(){var t=Date.now();while(Date.now()-t<25){}},100)"`;
    root = spawn({
      command: '/bin/sh',
      args: ['-c', `(${hot}) & sleep 300 & sh -c 'cd /usr && (${busy}) & sleep 301 & wait' & wait`],
      cwd: '/tmp',
      env: { PATH: '/bin:/usr/bin' },
      signal: new AbortController().signal,
    } as never) as unknown as import('node:child_process').ChildProcess;

    monitor = new LocalProcessMonitor({
      nodeId: 'owner-mac',
      roots: getClaudeChildProcessRegistry(),
      runPs: (args) => runReadOnly('ps', args),
      runCommand: runReadOnly,
      readCwds: createCwdReader(process.platform, runReadOnly),
      inspectProcess: createProcessInspector({ platform: process.platform, run: runReadOnly }),
    });
    monitor.start();
    dashboard.setDashboardProcessSource(monitor);
    // Two samples so CPU is a measured rate, not ps's own average.
    await monitor.sample();
    await sleep(1_500);
    await monitor.sample();

    await ws.startWebServer({ listen: true });
    serverStarted = true;
    log(`server ${BASE_URL}`);
    browser = await chromium.launch({ headless: true, args: ['--single-process', '--no-zygote'] });
    {
      const ctx = await browser.newContext({
        viewport: { width: 1440, height: 900 },
        colorScheme: 'light',
        deviceScaleFactor: 2,
      });
      const page = await ctx.newPage();
      const errors: string[] = [];
      page.on('pageerror', (e) => errors.push(String(e)));
      const tok = process.env.CONVERSATION_VIEWER_TOKEN;
      if (tok)
        await ctx.addCookies([{ name: 'soma_dash_token', value: encodeURIComponent(`bearer:${tok}`), url: BASE_URL }]);
      await installMocks(page);
      await bearerPosts(page);
      page.on('response', async (r) => {
        if (process.env.PROCESSES_DEBUG && r.url().includes('/api/dashboard/sessions'))
          log(`board ${r.status()} ${(await r.text()).slice(0, 400)}`);
      });
      if (process.env.PROCESSES_DEBUG) page.on('console', (m) => log(`console ${m.type()} ${m.text().slice(0, 200)}`));
      await page.goto(`${BASE_URL}/dashboard/U001`);
      // The board's key carries this instance's prefix (`<instance>::<key>`).
      await page.waitForSelector(`li.ib-card[data-card$="::${KEY}"]`, { timeout: 20_000 });
      const WIRE = await page.evaluate((k) => {
        const host = document.getElementById('kanban') as any;
        return (host.shadowRoot.querySelector(`li.ib-card[data-card$="::${k}"]`) as HTMLElement).getAttribute(
          'data-card',
        ) as string;
      }, KEY);
      await sleep(600);

      // R1
      const foot = await page.evaluate((k) => {
        const host = document.getElementById('kanban') as any;
        const card = host.shadowRoot.querySelector(`li.ib-card[data-card="${k}"]`) as HTMLElement;
        return Array.from(card.querySelectorAll('.ib-metric, [class*="metric"]')).map((m) =>
          (m as HTMLElement).innerText.trim(),
        );
      }, WIRE);
      const chip = foot.find((t) => /^CPU \S+ · \S+$/.test(t));
      check(!!chip, 'R1 the card foot shows CPU · memory of the tree', { foot });
      await page.screenshot({ path: path.join(OUT, '01-card-chip.png') });
      const cardBox = await page.evaluate((k) => {
        const host = document.getElementById('kanban') as any;
        const r = (
          host.shadowRoot.querySelector(`li.ib-card[data-card="${k}"]`) as HTMLElement
        ).getBoundingClientRect();
        return { x: r.x, y: r.y, width: r.width, height: r.height };
      }, WIRE);
      await page.screenshot({
        path: path.join(OUT, '01b-card-chip-zoom.png'),
        clip: {
          x: Math.max(0, cardBox.x - 8),
          y: Math.max(0, cardBox.y - 8),
          width: cardBox.width + 16,
          height: cardBox.height + 16,
        },
      });

      // R1b — the node badge in the card's head.
      const badge = await page.evaluate((k) => {
        const host = document.getElementById('kanban') as any;
        const card = host.shadowRoot.querySelector(`li.ib-card[data-card="${k}"]`) as HTMLElement;
        const n = card.querySelector('.ib-head .ib-node') as HTMLElement | null;
        if (!n) return null;
        const owner = card.querySelector('.ib-head .ib-badge') as HTMLElement | null;
        return {
          name: (n.querySelector('.ib-node-name') as HTMLElement)?.innerText,
          load: (n.querySelector('.ib-node-load') as HTMLElement | null)?.innerText ?? '',
          level: n.getAttribute('data-level') ?? '',
          gauges: Array.from(n.querySelectorAll('svg.ib-node-g')).map(
            (g) => `${g.getAttribute('data-g')}:${g.getAttribute('data-fill')}`,
          ),
          h: Math.round(n.getBoundingClientRect().height * 10) / 10,
          ownerH: owner ? Math.round(owner.getBoundingClientRect().height * 10) / 10 : null,
          title: n.getAttribute('title'),
        };
      }, WIRE);
      check(
        !!badge &&
          badge.name === 'owner-mac' &&
          badge.gauges.length === 2 &&
          badge.level === 'hot' &&
          /%/.test(badge.load),
        'R1b the card head has the node badge — name, CPU · memory gauges, this card’s CPU (hot)',
        badge,
      );
      const zoomCard = async (file: string) => {
        // Playwright's locator pierces the board's open shadow root.
        const box = await page.locator('#kanban').locator(`li.ib-card[data-card="${WIRE}"]`).boundingBox();
        if (!box) throw new Error('the card is not on the board');
        await page.screenshot({
          path: path.join(OUT, file),
          clip: {
            x: Math.max(0, box.x - 8),
            y: Math.max(0, box.y - 8),
            width: box.width + 16,
            height: box.height + 16,
          },
        });
      };
      await zoomCard('01c-node-badge.png');
      // R1c — the card minimized to one line keeps it.
      await page.evaluate((k) => (document.getElementById('kanban') as any).setMinimized(k, true), WIRE);
      await sleep(700);
      const minBadge = await page.evaluate((k) => {
        const host = document.getElementById('kanban') as any;
        const card = host.shadowRoot.querySelector(`li.ib-card[data-card="${k}"]`) as HTMLElement;
        const n = card.querySelector('.ib-head .ib-node') as HTMLElement | null;
        return n && n.getBoundingClientRect().width > 0
          ? (n.querySelector('.ib-node-name') as HTMLElement).innerText
          : null;
      }, WIRE);
      check(minBadge === 'owner-mac', 'R1c a minimized (one-line) card keeps the node badge', { minBadge });
      await zoomCard('01d-minimized-card.png');
      await page.evaluate((k) => (document.getElementById('kanban') as any).setMinimized(k, false), WIRE);
      await sleep(500);

      // Open the detail card (title → ui-detail → openPanel).
      await page.evaluate((k) => (window as any).openPanel(k), WIRE);
      await page.waitForSelector('#panel-midbar .pm-tab[data-mid="procs"]', { timeout: 10_000 });
      // R2
      const tabs = await page.$$eval('#panel-midbar .pm-tab', (bs) =>
        bs.map((b) => `${b.getAttribute('data-mid')}:${(b as HTMLElement).innerText.replace(/\s+/g, ' ').trim()}`),
      );
      const ids = tabs.map((t) => t.split(':')[0]);
      check(
        ids.indexOf('procs') === ids.indexOf('info') + 1 || (ids.indexOf('info') < 0 && ids.includes('procs')),
        'R2 프로세스 sits right of 세부 with its count',
        { tabs },
      );

      // R3
      await page.click('#panel-midbar .pm-tab[data-mid="procs"]');
      await page.waitForSelector('#panel-procs .pp-table tbody tr.pp-row', { timeout: 10_000 });
      // Cells: name (after the tree's guide and fold toggle), CPU, memory, PID, state.
      const rows = await page.$$eval('#panel-procs .pp-table tbody tr.pp-row', (trs) =>
        trs.map((tr) =>
          Array.from(tr.querySelectorAll('td')).map((td, i) =>
            i === 0
              ? (td as HTMLElement).innerText.replace(/^[│├└─▾▸\s]+/, '').trim()
              : (td as HTMLElement).innerText.trim(),
          ),
        ),
      );
      check(
        rows.length >= 4 && rows[0][0].startsWith('sh') && rows[0][0].includes('Claude Code'),
        'R3 every process in tree order, the root first',
        { rows: rows.map((r) => r.slice(0, 5)) },
      );
      const nodeLine = await page.$eval('#panel-procs .pp-node', (e) => (e as HTMLElement).innerText);
      check(/owner-mac/.test(nodeLine) && /코어/.test(nodeLine), 'R3 the node line', { nodeLine });
      // R3b — the tree and what each row works on.
      await page.waitForFunction(() => !!document.querySelector('#panel-procs tr.pp-row.is-hot'), null, {
        timeout: 15_000,
      });
      const tree = await page.evaluate(() => ({
        guides: Array.from(document.querySelectorAll('#panel-procs tr.pp-row .pp-guide')).map(
          (g) => (g as HTMLElement).textContent,
        ),
        where: Array.from(document.querySelectorAll('#panel-procs .pp-where')).map((w) => (w as HTMLElement).innerText),
        hot: Array.from(document.querySelectorAll('#panel-procs tr.pp-row.is-hot .pp-name')).map((n) =>
          (n as HTMLElement).innerText.trim(),
        ),
        busy: Array.from(document.querySelectorAll('#panel-procs tr.pp-row.is-busy .pp-name')).map((n) =>
          (n as HTMLElement).innerText.trim(),
        ),
        cores:
          (document.querySelector('#panel-procs tr.pp-row.is-hot .pp-cores') as HTMLElement | null)?.innerText ?? '',
      }));
      check(
        tree.guides.some((g) => /[├└]─/.test(g ?? '')) &&
          tree.where.some((w) => /\/tmp$/.test(w)) &&
          tree.where.some((w) => w.includes('usr')) &&
          tree.hot.some((n) => n.includes('node')) &&
          /코어/.test(tree.cores),
        'R3b guides, working folders, a hot row with its cores',
        tree,
      );
      check(tree.busy.some((n) => n.startsWith('node')) || tree.busy.length > 0, 'R3b a busy row (≥10% of a core)', {
        busy: tree.busy,
      });
      await page.screenshot({ path: path.join(OUT, '02-processes-tab.png') });
      const panelBox = await page.$eval('#panel-procs', (e) => {
        const r = e.getBoundingClientRect();
        return { x: r.x, y: r.y, width: r.width, height: Math.min(r.height, 700) };
      });
      await page.screenshot({
        path: path.join(OUT, '02b-processes-tree.png'),
        clip: { x: panelBox.x - 8, y: panelBox.y - 8, width: panelBox.width + 16, height: panelBox.height + 16 },
      });

      // R3c — fold the inner shell (the one with children under the root).
      const foldPid = await page.evaluate(() => {
        const bs = Array.from(document.querySelectorAll('#panel-procs [data-proc-fold]')) as HTMLElement[];
        return bs.length > 1 ? Number(bs[1].getAttribute('data-proc-fold')) : 0;
      });
      const before = await page.$$eval('#panel-procs tr.pp-row', (r) => r.length);
      await page.click(`#panel-procs [data-proc-fold="${foldPid}"]`);
      await sleep(300);
      const folded = await page.evaluate((pid) => {
        const row = document.querySelector(`#panel-procs tr.pp-row[data-proc-row="${pid}"]`) as HTMLElement;
        return {
          rows: document.querySelectorAll('#panel-procs tr.pp-row').length,
          hidden: (row.querySelector('.pp-hidden') as HTMLElement | null)?.innerText ?? '',
          cpu: (row.querySelector('.pp-cpu .pp-v') as HTMLElement).innerText,
        };
      }, foldPid);
      check(
        folded.rows < before && /^\+\d+개$/.test(folded.hidden) && folded.cpu.includes('Σ'),
        'R3c a folded parent shows its totals',
        {
          before,
          ...folded,
        },
      );
      await page.screenshot({
        path: path.join(OUT, '02c-folded.png'),
        clip: {
          x: panelBox.x - 8,
          y: panelBox.y - 8,
          width: panelBox.width + 16,
          height: Math.min(panelBox.height, 420),
        },
      });
      await page.click(`#panel-procs [data-proc-fold="${foldPid}"]`);
      await sleep(300);
      check(
        (await page.$$eval('#panel-procs tr.pp-row', (r) => r.length)) === before,
        'R3c unfolding brings the subtree back',
      );

      // R6 — open the hot row's detail: a snapshot.
      const hotPid = await page.$eval('#panel-procs tr.pp-row.is-hot', (r) => Number(r.getAttribute('data-proc-row')));
      await page.click(`#panel-procs [data-proc-open="${hotPid}"]`);
      await page.waitForSelector('#proc-detail-body .px-sec', { timeout: 10_000 });
      const detail1 = await page.$eval('#proc-detail-body', (e) => (e as HTMLElement).innerText);
      const when = await page.$eval('#proc-detail-when', (e) => (e as HTMLElement).innerText);
      check(
        detail1.includes(node) &&
          /명령줄/.test(detail1) &&
          /\/tmp/.test(detail1) &&
          /디스크립터 \d+개/.test(detail1) &&
          /스냅샷/.test(when),
        'R6 the detail: exe, command line, folder, descriptors, and the footer says snapshot',
        { when, head: detail1.slice(0, 300) },
      );
      await sleep(400);
      await page.screenshot({ path: path.join(OUT, '04-detail.png') });
      // The tab keeps polling (every 3 s); the snapshot does not move.
      await sleep(7_000);
      const detail2 = await page.$eval('#proc-detail-body', (e) => (e as HTMLElement).innerText);
      check(detail2 === detail1, 'R6 the snapshot does not refresh while the tab polls');
      await page.evaluate(() => (window as any).closeProcDetail());
      await sleep(500);

      // R4 — pause the hot child.
      const yesPid = hotPid;
      await page.click(`#panel-procs [data-proc-op="pause"][data-pid="${yesPid}"]`);
      await page.waitForSelector(`#panel-procs [data-proc-op="resume"][data-pid="${yesPid}"]`, { timeout: 10_000 });
      check(psState(yesPid).startsWith('T'), 'R4 the real process is stopped (ps stat T)', {
        pid: yesPid,
        stat: psState(yesPid),
      });
      await sleep(400);
      await page.screenshot({ path: path.join(OUT, '03-paused.png') });

      // R5
      await page.click(`#panel-procs [data-proc-op="resume"][data-pid="${yesPid}"]`);
      await page.waitForSelector(`#panel-procs [data-proc-op="pause"][data-pid="${yesPid}"]`, { timeout: 10_000 });
      check(!psState(yesPid).startsWith('T'), 'R5 resumed (ps stat not T)', { stat: psState(yesPid) });
      check(errors.length === 0, 'no page errors', errors);
    }
  } finally {
    await browser?.close().catch(() => {});
    monitor?.dispose();
    if (root?.pid) {
      // The whole stand-in tree: continue anything left paused, kill the children, then the shell.
      for (const sig of ['-CONT', '-KILL']) {
        try {
          execFileSync('pkill', [sig, '-P', String(root.pid)], { stdio: 'ignore' });
        } catch {
          // none left
        }
      }
      root.kill('SIGKILL');
    }
    if (serverStarted) await ws.stopWebServer();
  }
  fs.writeFileSync(path.join(OUT, 'report.txt'), `${report.join('\n')}\n`);
  log(
    `\n${report.filter((l) => l.startsWith('[ok]')).length}/${report.filter((l) => /^\[(ok|FAIL)/.test(l)).length} checks passed — ${OUT}`,
  );
  if (failures.length > 0) process.exit(1);
}

main().then(
  () => process.exit(0),
  (err) => {
    console.error(err);
    process.exit(1);
  },
);
