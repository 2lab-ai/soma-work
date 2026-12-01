/**
 * 응답 대기 아카이브 (Z 2026-12-01: "질문이 있는데 시간이 지나서 아카이브 되는 것들은 응답 필요 밑에 어두운 노란색으로 그 밑에
 * 응답 대기 아카이브를 별도로 만들어서 거기에 리스트 추가해줘. 완료된 이슈랑 섞으면 찾기가 힘들어짐. (디폴트로 접혀 있는
 * 아카이브)") — browser receipts.
 *
 * The real web server serves the real dashboard to a real sign-in; the live sessions go through sessionToKanban as the
 * host's do, and one archive file is read by the real archive store. Chromium draws the board. Each check prints what
 * it judged (exit 1 on any failure) and the run writes screenshots:
 *
 *   A1  응답 필요 ends with one group 응답 대기 아카이브, folded (aria-expanded false, its list hidden, no card drawn),
 *       counting the two cards time took off the board with a question open (asleep · archived by sleep's expiry)
 *   A2  its sheet is in the board's shadow root once (also when the first render ran before the element was defined);
 *       its head is dark yellow — not the column name's grey — and reads ≥ 4.5:1 on the column
 *   A3  완료 no longer holds those two cards; the asleep card with nothing to answer is still filed there
 *   A4  a click opens it: both cards drawn inside the group, under 응답 필요
 *   A5  a reload folds it again (folded by default)
 *   A6  light theme: the head is the light theme's yellow 85% toward black (≈ #895306), ≥ 4.5:1 on the group
 *   A7  no page errors
 *
 * Run from the repo root with a clean env:
 *   T=$(mktemp -d); env -i PATH="$PATH" HOME="$T" TMPDIR="$T" SOMA_CONFIG_DIR=$T/cfg SOMA_INSTANCE_DIR=$T/inst \
 *     PLAYWRIGHT_BROWSERS_PATH="$HOME/Library/Caches/ms-playwright" npx tsx scripts/screenshot-await-archive.ts [outDir]
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { chromium, type Page } from 'playwright';

const OUT = process.argv[2] || path.join(__dirname, '..', 'screenshots', 'await-archive');
fs.mkdirSync(OUT, { recursive: true });
const PORT = process.env.AWAIT_ARCHIVE_PORT || '33957';
process.env.CONVERSATION_VIEWER_PORT = PORT;
process.env.CONVERSATION_VIEWER_TOKEN = 'shot-token';
const BASE = `http://127.0.0.1:${PORT}`;
const M = 60_000;

const failures: string[] = [];
function check(ok: boolean, what: string, detail?: unknown) {
  console.log(
    `${ok ? '[ok]  ' : '[FAIL]'} ${what}${detail !== undefined ? ` — ${JSON.stringify(detail).slice(0, 900)}` : ''}`,
  );
  if (!ok) failures.push(what);
}
const sleep = (ms: number) => new Promise((res) => setTimeout(res, ms));

const QUESTION = {
  type: 'user_choice',
  question: 'ABC-12 에픽의 남은 9건(완료 대기 8건, QA 1건)을 어떻게 마감할까요?',
  choices: [
    { id: 'keep', label: 'keep. 그대로 두기 — owner가 확인한 뒤 옮김' },
    { id: 'close8', label: 'close8. 완료 대기 8건을 「완료」로 옮기기' },
    { id: 'close-all', label: 'close-all. 9건 모두 「완료」로 옮기고 에픽 닫기' },
  ],
  recommendedChoiceId: 'keep',
};

function liveSessions() {
  const now = Date.now();
  const base = (ch: string, ts: string, title: string, over: Record<string, unknown>) => [
    `${ch}:${ts}`,
    {
      ownerId: 'U001',
      ownerName: 'Zhuge',
      channelId: ch,
      threadTs: ts,
      sessionId: `sess-${ch}`,
      conversationId: `conv-${ch}`,
      model: 'claude-opus-5-5[1m]',
      state: 'MAIN',
      workflow: 'zwork',
      title,
      summaryTitle: title,
      activityState: 'idle',
      lastActivity: new Date(now - 30 * M),
      ...over,
    },
  ];
  return new Map<string, Record<string, unknown>>([
    // 응답 필요 now: a live question
    base('C_WAIT', '1793000000.000101', '배포 순서 확인 — prod 먼저?', {
      activityState: 'waiting',
      activityStateChangedAt: now - 5 * M,
      actionPanel: { pendingQuestion: { type: 'user_choice', question: 'prod 먼저 배포할까요?', choices: [] } },
    }) as [string, Record<string, unknown>],
    // 실행 중
    base('C_RUN', '1793000000.000102', 'ABC-31 결제 큐 라운드로빈 처리', {
      activityState: 'working',
      activeLegStartedAtMs: now - 7 * M,
    }) as [string, Record<string, unknown>],
    // The screenshot's card: asleep with its question still open → 응답 대기 아카이브
    base('C_SLEEPQ', '1793000000.000103', 'Executive Summary for merged PR #3839', {
      state: 'SLEEPING',
      sleepStartedAt: new Date(now - 60 * M),
      activityState: 'waiting',
      activityStateChangedAt: now - 25 * 60 * M,
      lastActivity: new Date(now - 25 * 60 * M),
      actionPanel: { pendingQuestion: QUESTION },
    }) as [string, Record<string, unknown>],
    // Asleep with nothing to answer → 완료, as before
    base('C_SLEEP', '1793000000.000104', 'GitHub 운영·비용 지표 인포그래픽', {
      state: 'SLEEPING',
      sleepStartedAt: new Date(now - 60 * M),
      activityStateChangedAt: now - 25 * 60 * M,
      lastActivity: new Date(now - 25 * 60 * M),
    }) as [string, Record<string, unknown>],
    // Finished today → 완료
    base('C_DONE', '1793000000.000105', '리포트 스킬 제작 및 ABC-40 구조화', {
      activityStateChangedAt: now - 95 * M,
    }) as [string, Record<string, unknown>],
  ]);
}

/** Archived by its sleep's expiry while it still waited → 응답 대기 아카이브 too. */
async function writeArchive() {
  const { DATA_DIR } = await import('../src/env-paths');
  const dir = path.join(DATA_DIR, 'archives');
  fs.mkdirSync(dir, { recursive: true });
  const archivedAt = Date.now() - 3 * 60 * M;
  const sessionKey = 'C_ARCHQ:1793000000.000106';
  const archived = {
    archivedAt,
    archiveReason: 'sleep_expired',
    sessionKey,
    sessionId: 'sess-C_ARCHQ',
    conversationId: 'conv-C_ARCHQ',
    ownerId: 'U001',
    ownerName: 'Zhuge',
    channelId: 'C_ARCHQ',
    threadTs: '1793000000.000106',
    title: 'ABC-27 QA 재개 — 11/15 통과, 완료 대기 유지',
    summaryTitle: 'ABC-27 QA 재개 — 11/15 통과, 완료 대기 유지',
    model: 'claude-opus-5-5[1m]',
    workflow: 'zwork',
    lastActivity: new Date(archivedAt - 2 * 24 * 60 * M).toISOString(),
    finalState: 'SLEEPING',
    finalActivityState: 'waiting',
    doneAt: archivedAt - 2 * 24 * 60 * M,
  };
  fs.writeFileSync(
    path.join(dir, `${sessionKey.replace(/[^a-zA-Z0-9._-]/g, '-')}_${archivedAt}.json`),
    JSON.stringify(archived, null, 2),
  );
}

type GroupProbe = {
  found: boolean;
  label: string;
  count: string;
  expanded: string | null;
  listHidden: boolean;
  drawn: string[];
  headColor: string;
  colNameColor: string;
  colBg: string;
  lastInWaiting: boolean;
  doneCards: string[];
  vars: Record<string, string>;
};
async function probe(page: Page): Promise<GroupProbe> {
  return page.evaluate(() => {
    const root = document.getElementById('kanban')?.shadowRoot;
    const waiting = root?.querySelector<HTMLElement>('section.ib-col[data-col="waiting"]');
    const done = root?.querySelector<HTMLElement>('section.ib-col[data-col="done"]');
    const g = waiting?.querySelector<HTMLElement>('.ib-group[data-group="await-archive"]');
    const head = g?.querySelector<HTMLElement>('.ib-group-head');
    const list = g?.querySelector<HTMLElement>('.ib-group-cards');
    const groupsEl = waiting?.querySelector('.ib-groups');
    return {
      found: !!g,
      label: g?.querySelector('.ib-group-label')?.textContent || '',
      count: g?.querySelector('.ib-count')?.textContent || '',
      expanded: head?.getAttribute('aria-expanded') ?? null,
      listHidden: !!list?.hidden,
      drawn: Array.from(list?.querySelectorAll('li.ib-card[data-card]') || []).map(
        (li) => li.getAttribute('data-card') || '',
      ),
      headColor: head ? getComputedStyle(head).color : '',
      colNameColor: waiting?.querySelector('.ib-col-name')
        ? getComputedStyle(waiting.querySelector('.ib-col-name') as Element).color
        : '',
      colBg: waiting ? getComputedStyle(waiting).backgroundColor : '',
      lastInWaiting: !!groupsEl && groupsEl.lastElementChild === g,
      doneCards: Array.from(done?.querySelectorAll('li.ib-card[data-card]') || []).map(
        (li) => li.getAttribute('data-card') || '',
      ),
      vars: {
        theme: document.documentElement.getAttribute('data-theme') || '',
        palette: document.documentElement.getAttribute('data-palette') || '',
        design: document.documentElement.getAttribute('data-design') || '',
        rootAwait: getComputedStyle(document.documentElement).getPropertyValue('--await-archive').trim(),
        rootYellow: getComputedStyle(document.documentElement).getPropertyValue('--yellow').trim(),
        headAwait: head ? getComputedStyle(head).getPropertyValue('--await-archive').trim() : '',
        sheet: String(root?.querySelectorAll('style[data-await-archive]').length ?? 0),
        groupBg: g ? getComputedStyle(g).backgroundColor : '',
      },
    };
  });
}
function rgb(c: string): number[] {
  const n = (c.match(/[\d.]+/g) || []).map(Number);
  return c.startsWith('color(') ? n.slice(0, 3).map((v) => v * 255) : n.slice(0, 3);
}
function lum(c: string): number {
  const f = (v: number) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  const [r, g, b] = rgb(c);
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
}
/** The group's wash (an alpha colour) over the column: the background its head is read on. */
function over(top: string, under: string): string {
  const t = rgb(top);
  const a = top.includes('/')
    ? Number(top.split('/')[1].replace(/[^\d.]/g, ''))
    : top.startsWith('rgba')
      ? Number((top.match(/[\d.]+/g) || [])[3])
      : 1;
  const u = rgb(under);
  return `rgb(${t.map((v, i) => Math.round(v * a + u[i] * (1 - a))).join(', ')})`;
}
const contrast = (a: string, b: string) => {
  const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
};
/** Yellow: red and green well above blue, red ≥ green (amber/orange has green far below red). */
const isDarkYellow = (c: string) => {
  const [r, g, b] = rgb(c);
  return r > 120 && g > 80 && b < 60 && r - b > 90 && Math.abs(r - g) < 70 && r < 200;
};

async function main() {
  await writeArchive();
  const live = liveSessions();
  const dashboard = await import('../src/conversation/dashboard');
  dashboard.setDashboardSessionAccessor(() => live);
  const ws = await import('../src/conversation/web-server');
  await ws.startWebServer({ listen: true });
  console.log(`server ${BASE}`);
  const { issueSlackToken } = await import('../src/conversation/oauth');
  const token = issueSlackToken({ slackUserId: 'U001', email: 'z@2lab.ai', name: 'Zhuge' });
  const sso = await fetch(`${BASE}/auth/sso?token=${encodeURIComponent(token)}`, { redirect: 'manual' });
  const [cookieName, cookieValue] = String(sso.headers.get('set-cookie')).split(';')[0].split('=');
  const board = await (
    await fetch(`${BASE}/api/dashboard/sessions`, { headers: { Authorization: 'Bearer shot-token' } })
  ).json();
  const marked = [...board.board.closed]
    .filter((c: { awaitingArchive?: boolean }) => c.awaitingArchive)
    .map((c: { key: string }) => c.key);
  console.log(`server board: closed=${board.board.closed.length} marked=${JSON.stringify(marked)}`);
  const awaitingKeys: string[] = marked;
  const sleepKey = [...board.board.closed].find((c: { key: string }) => c.key.includes('C_SLEEP:'))?.key as string;

  try {
    for (const theme of [
      { tag: 'dark', scheme: 'dark' as const, width: 1440 },
      { tag: 'light', scheme: 'light' as const, width: 1440 },
      { tag: 'dark-narrow', scheme: 'dark' as const, width: 980 },
    ]) {
      console.log(`\n── ${theme.tag} ──`);
      const browser = await chromium.launch({ headless: true, args: ['--single-process', '--no-zygote'] });
      const ctx = await browser.newContext({
        viewport: { width: theme.width, height: 1000 },
        colorScheme: theme.scheme,
      });
      await ctx.addCookies([{ name: cookieName, value: cookieValue, url: BASE }]);
      // The 휴면 toggle on, so the asleep card with nothing to answer is drawn in 완료 (A3).
      await ctx.addInitScript(() => localStorage.setItem('soma-show-sleeping', '1'));
      const page = await ctx.newPage();
      const errors: string[] = [];
      page.on('pageerror', (e) => errors.push(String(e)));
      await page.goto(`${BASE}/dashboard/U001`);
      await page.waitForFunction(
        () => !!document.getElementById('kanban')?.shadowRoot?.querySelector('.ib-group[data-group="await-archive"]'),
        undefined,
        { timeout: 20_000 },
      );
      await sleep(900);
      const shut = await probe(page);
      console.log(`probe (folded) ${JSON.stringify(shut)}`);
      check(
        shut.found && shut.label === '응답 대기 아카이브' && shut.count === '2' && shut.lastInWaiting,
        `${theme.tag} A1 응답 필요 ends with 응답 대기 아카이브 (2)`,
      );
      check(
        shut.expanded === 'false' && shut.listHidden && shut.drawn.length === 0,
        `${theme.tag} A1 folded by default — nothing drawn`,
      );
      check(
        shut.vars.sheet === '1',
        `${theme.tag} A2 the dark-yellow sheet is in the board's shadow root, once`,
        shut.vars,
      );
      if (theme.scheme === 'dark') {
        check(isDarkYellow(shut.headColor), `${theme.tag} A2 the head is dark yellow`, shut.headColor);
        check(shut.headColor !== shut.colNameColor, `${theme.tag} A2 not the column name's grey`, shut.colNameColor);
        const bg = over(shut.vars.groupBg, shut.colBg);
        check(
          contrast(shut.headColor, bg) >= 4.5,
          `${theme.tag} A2 reads ≥ 4.5:1 on the group (its wash over the column)`,
          { ratio: contrast(shut.headColor, bg).toFixed(2), bg },
        );
      } else {
        const [r, g, b] = rgb(shut.headColor).map(Math.round);
        check(
          Math.abs(r - 137) <= 2 && Math.abs(g - 83) <= 2 && b <= 10,
          `${theme.tag} A6 the light theme's dark yellow (#a16207 85% toward black ≈ #895306)`,
          shut.headColor,
        );
        const bg = over(shut.vars.groupBg, shut.colBg);
        check(
          contrast(shut.headColor, bg) >= 4.5,
          `${theme.tag} A6 reads ≥ 4.5:1 on the group (its wash over the column)`,
          { ratio: contrast(shut.headColor, bg).toFixed(2), bg },
        );
      }
      check(
        awaitingKeys.every((k) => !shut.doneCards.includes(k)) && (!sleepKey || shut.doneCards.includes(sleepKey)),
        `${theme.tag} A3 완료 keeps the asleep card with nothing to answer, not the two that wait`,
        { done: shut.doneCards },
      );
      await page.screenshot({ path: path.join(OUT, `${theme.tag}-folded.png`) });

      // A4 — open it
      await page.evaluate(() => {
        const head = document
          .getElementById('kanban')
          ?.shadowRoot?.querySelector<HTMLElement>('.ib-group[data-group="await-archive"] > .ib-group-head');
        head?.click();
      });
      await sleep(900);
      const open = await probe(page);
      console.log(`probe (open) ${JSON.stringify({ expanded: open.expanded, drawn: open.drawn })}`);
      check(
        open.expanded === 'true' &&
          !open.listHidden &&
          awaitingKeys.length === 2 &&
          awaitingKeys.every((k) => open.drawn.includes(k)),
        `${theme.tag} A4 a click opens it: both cards drawn in the group`,
      );
      await page.screenshot({ path: path.join(OUT, `${theme.tag}-open.png`) });
      const waitingBox = await page.evaluate(() => {
        const r = document
          .getElementById('kanban')
          ?.shadowRoot?.querySelector('section.ib-col[data-col="waiting"]')
          ?.getBoundingClientRect();
        return r ? { x: r.x, y: r.y, width: r.width, height: r.height } : null;
      });
      if (waitingBox) {
        await page.screenshot({
          path: path.join(OUT, `${theme.tag}-open-column.png`),
          clip: {
            x: Math.max(0, waitingBox.x - 8),
            y: Math.max(0, waitingBox.y - 8),
            width: waitingBox.width + 16,
            height: Math.min(waitingBox.height + 16, 1000),
          },
        });
      }

      // A5 — a reload folds it again
      await page.reload();
      await page.waitForFunction(
        () => !!document.getElementById('kanban')?.shadowRoot?.querySelector('.ib-group[data-group="await-archive"]'),
        undefined,
        { timeout: 20_000 },
      );
      await sleep(600);
      const again = await probe(page);
      check(again.expanded === 'false' && again.drawn.length === 0, `${theme.tag} A5 a reload folds it again`);
      check(errors.length === 0, `${theme.tag} A7 no page errors`, errors);
      await browser.close();
    }
  } finally {
    await ws.stopWebServer();
  }
  console.log(`\nscreenshots: ${OUT}`);
  if (failures.length) {
    console.log(`FAILED ${failures.length}: ${failures.join(' | ')}`);
    process.exit(1);
  }
  console.log('all checks passed');
  process.exit(0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
