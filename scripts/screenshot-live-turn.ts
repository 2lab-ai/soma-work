/**
 * The block under the chat while a turn runs (.prd/49 D19–D22) — browser receipts, nothing in between stubbed: the real
 * Claude Code CLI runs a turn against a paced mock of the Messages API, its frames go through the real tracker
 * (`src/live-turn`) and the real socket to the real page in Chromium. Exits 1 on any failure.
 *
 *   V1  the turn runs: the status line has the time, the tokens, the model and the effort; the calls are in rows
 *   V2  the model and the effort are changed for the next turn: the composer's change, the running turn's do not
 *   V3  the seconds go on between two pushes; a reader at the newest turn stays there as the block grows
 *   V4  the page is loaded again in the middle of the turn: the block is back within a second of the chat, and the same
 *   V5  another section tab: the server is told, and sends no more; back: it is there again
 *   V6  the turn ends: the block is gone, and nothing of it is in the conversation
 *   V7  no side scroll, and no line of the turn's own is cut
 *   V8  a short panel: the calls give way, the conversation keeps half
 *   V9  the next turn runs what was chosen during this one
 *
 * Run from the repo root with a clean env (a build of the packages first):
 *   T=$(mktemp -d); env -i PATH="$PATH" HOME="$T" TMPDIR="$T" SOMA_CONFIG_DIR=$T/cfg SOMA_INSTANCE_DIR=$T/inst \
 *     PLAYWRIGHT_BROWSERS_PATH="$HOME/Library/Caches/ms-playwright" npx tsx scripts/screenshot-live-turn.ts [outDir]
 */
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { query, type SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { chromium, type Page } from 'playwright';
// The server's own address and a token of this run, whatever the shell has set.
import './screenshot-sign-in';

const OUT = process.argv[2] || path.join(__dirname, '..', 'screenshots', 'live-turn');
fs.mkdirSync(OUT, { recursive: true });
const PORT = process.env.CONVERSATION_VIEWER_PORT || '33957';
process.env.CONVERSATION_VIEWER_PORT = PORT;
// No llmux of this machine is asked for anything, nor are its saved settings read.
process.env.ANTHROPIC_BASE_URL = 'http://127.0.0.1:9';
const HOME_OF_ITS_OWN = fs.mkdtempSync(path.join(os.tmpdir(), 'live-turn-home-'));
for (const [name, folder] of Object.entries({
  DATA_DIR: 'data',
  SOMA_DATA_DIR: 'data',
  SOMA_CONFIG_DIR: 'config',
  SOMA_INSTANCE_DIR: 'instance',
})) {
  process.env[name] = path.join(HOME_OF_ITS_OWN, folder);
  fs.mkdirSync(process.env[name], { recursive: true });
}
let BASE = `http://127.0.0.1:${PORT}`;
const KEY = 'C_LIVE:1793000000.000100';
const sleep = (ms: number) => new Promise((res) => setTimeout(res, ms));

const failures: string[] = [];
function check(ok: boolean, what: string, detail?: unknown): void {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${detail === undefined ? '' : ` ${JSON.stringify(detail)}`}`);
  if (!ok) failures.push(what);
}

// ── The model: a paced mock ──

type Part = { think: string } | { text: string } | { tool: string; input: Record<string, unknown> };
/** What each call of the turn writes, and how many tokens it says that was. */
function script(dir: string): Array<{ parts: Part[]; out: number }> {
  const read = (name: string): Part => ({ tool: 'Read', input: { file_path: path.join(dir, name) } });
  const run = (command: string): Part => ({ tool: 'Bash', input: { command, description: 'Look at the repository' } });
  return [
    {
      parts: [
        { think: 'The files first, then the state of the repository. '.repeat(10) },
        { text: '저장소를 먼저 살펴보겠습니다.' },
        ...['CLAUDE.md', 'SKILL.md', 'SKILLS_CATALOG.md'].map(read),
      ],
      out: 528,
    },
    { parts: [read('missing.md'), run('git status --short'), run('sleep 9 && git log --oneline -5')], out: 1_912 },
    {
      parts: [
        {
          tool: 'Edit',
          input: { file_path: path.join(dir, 'SKILL.md'), old_string: 'two', new_string: 'zwei\ndrei '.repeat(30) },
        },
        run('sleep 5; npm --version && echo done'),
      ],
      out: 1_140,
    },
    { parts: [{ text: '다 읽었습니다. 고칠 곳은 한 곳이고, 이미 고쳤습니다.' }], out: 64 },
  ];
}

async function mockModel(steps: ReturnType<typeof script>): Promise<{ url: string; close(): void }> {
  let calls = 0;
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    if (!req.url?.startsWith('/v1/messages') || req.url.includes('count_tokens')) {
      res.setHeader('content-type', 'application/json').end('{"input_tokens":10}');
      return;
    }
    const ask = JSON.parse(body);
    const main = (ask.tools ?? []).some((tool: { name: string }) => tool.name === 'Read');
    const step = main ? steps[Math.min(calls++, steps.length - 1)] : { parts: [{ text: 'ok' }], out: 1 };
    const send = (type: string, data: object) =>
      res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const usage = {
      input_tokens: 2,
      output_tokens: 1,
      cache_read_input_tokens: 48_000,
      cache_creation_input_tokens: 0,
    };
    const message = { type: 'message', role: 'assistant', model: ask.model, content: [], stop_reason: null, usage };
    send('message_start', { message: { id: `msg_${calls}_${Date.now()}`, ...message } });
    for (const [index, part] of step.parts.entries()) {
      const [block, field, text] =
        'think' in part
          ? [{ type: 'thinking', thinking: '', signature: '' }, { type: 'thinking_delta', key: 'thinking' }, part.think]
          : 'text' in part
            ? [{ type: 'text', text: '' }, { type: 'text_delta', key: 'text' }, part.text]
            : [
                { type: 'tool_use', id: `toolu_${calls}_${index}`, name: part.tool, input: {} },
                { type: 'input_json_delta', key: 'partial_json' },
                JSON.stringify(part.input),
              ];
      send('content_block_start', { index, content_block: block });
      for (let at = 0; at < text.length; at += 6) {
        send('content_block_delta', { index, delta: { type: field.type, [field.key]: text.slice(at, at + 6) } });
        await sleep(20);
      }
      if ('think' in part)
        send('content_block_delta', { index, delta: { type: 'signature_delta', signature: 'c2ln' } });
      send('content_block_stop', { index });
    }
    const stop = step.parts.some((part) => 'tool' in part) ? 'tool_use' : 'end_turn';
    send('message_delta', { delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: step.out } });
    send('message_stop', {});
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => server.close() };
}

// ── The turn: the real CLI, its frames to the real tracker ──

async function runTurn(session: any, scheduleCard: () => void, answerOnly = false): Promise<void> {
  const { beginLiveTurn } = await import('../src/live-turn/live-turn');
  const { STREAM_TURN_ENV } = await import('../src/agent-runtime/claude-code/build-stream-options');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'live-turn-'));
  for (const name of ['CLAUDE.md', 'SKILL.md', 'SKILLS_CATALOG.md'])
    fs.writeFileSync(path.join(dir, name), 'one\ntwo\n');
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=z', '-c', 'user.email=z@2lab.ai', ...args], { cwd: dir, stdio: 'ignore' });
  git('init', '-q');
  git('add', '.');
  git('commit', '-qm', 'The first files');
  const answer = { parts: [{ text: '확인했습니다. '.repeat(60) }], out: 40 };
  const model = await mockModel(answerOnly ? [answer] : script(dir));
  const options = {
    model: session.model,
    effort: session.effort,
    cwd: dir,
    includePartialMessages: true,
    permissionMode: 'bypassPermissions' as const,
    allowDangerouslySkipPermissions: true,
    settingSources: [],
    env: {
      PATH: process.env.PATH,
      HOME: dir,
      CLAUDE_CONFIG_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'live-turn-cfg-')),
      ANTHROPIC_BASE_URL: model.url,
      ANTHROPIC_API_KEY: 'mock',
      ...STREAM_TURN_ENV,
    },
  };
  // As the handler does it: the prompt has an id, and nothing shows until the CLI says that it takes it up.
  const opening = randomUUID();
  let answered = () => {};
  const over = new Promise<void>((resolve) => (answered = resolve));
  async function* prompt(): AsyncGenerator<SDKUserMessage> {
    const message = { role: 'user' as const, content: '저장소를 살펴보고 고칠 곳을 고쳐줘' };
    yield { type: 'user', uuid: opening, session_id: '', parent_tool_use_id: null, message };
    await over;
  }
  const turn = beginLiveTurn(KEY, session, { model: options.model, effort: options.effort }, Date.now(), opening);
  try {
    for await (const frame of query({ prompt: prompt(), options })) {
      turn.frame(frame as unknown as Record<string, unknown>);
      if (frame.type === 'result') answered();
    }
  } finally {
    answered();
    turn.end();
    session.activityState = 'idle';
    session.activeLegStartedAtMs = undefined;
    scheduleCard();
    model.close();
  }
}

// ── The page ──

const block = (page: Page) =>
  page.evaluate(() => {
    const el = document.getElementById('conv-now');
    if (!el || el.hidden) return null;
    const lines = Array.from(el.children)
      .filter((line) => !(line as HTMLElement).hidden)
      .flatMap((line) => (line as HTMLElement).innerText.split('\n'));
    const status = el.querySelector('.cn-turn') as HTMLElement;
    const conv = document.getElementById('panel-conv') as HTMLElement;
    // What its section shows of it: the section hides what goes over its edge, and nothing else says so.
    const section = (el.parentElement as HTMLElement).getBoundingClientRect();
    const own = Array.from(el.querySelectorAll('.cn-turn > *, .cn-task, .cn-step')).map((part) =>
      part.getBoundingClientRect(),
    );
    const picker = document.querySelector('#panel-controls ui-model-picker') as any;
    // The box that scrolls, inside the chat's own scroller.
    const scroller = conv.shadowRoot?.querySelector('ui-log-scroller') as HTMLElement | null;
    const box = Array.from(
      scroller?.shadowRoot?.querySelectorAll<HTMLElement>('*') ?? scroller?.querySelectorAll<HTMLElement>('*') ?? [],
    ).find((each) => /auto|scroll/.test(getComputedStyle(each).overflowY));
    return {
      status: status.innerText,
      lines,
      cut: own.some(
        (r) => r.width > 0 && (r.right > section.right || r.left < section.left || r.bottom > section.bottom),
      ),
      height: Math.round(el.getBoundingClientRect().height),
      chat: Math.round((conv.getBoundingClientRect().height / section.height) * 100),
      side: document.documentElement.scrollWidth - window.innerWidth,
      composer: (picker?.shadowRoot?.querySelector('[part~="trigger"]') as HTMLElement | null)?.innerText ?? '',
      below: box ? Math.round(box.scrollHeight - box.scrollTop - box.clientHeight) : -1,
    };
  });
type Block = NonNullable<Awaited<ReturnType<typeof block>>>;

async function until(page: Page, what: string, done: (b: Block) => boolean, ms = 25_000): Promise<Block | null> {
  const end = Date.now() + ms;
  let last: Block | null = null;
  while (Date.now() < end) {
    last = await block(page);
    if (last && done(last)) return last;
    await sleep(100);
  }
  check(false, `${what} — not seen in ${ms / 1000}s`, last);
  return null;
}
const seconds = (b: Block | null) => {
  const [, m, s] = /\((?:(\d+)m )?(\d+)s/.exec(b?.status ?? '') ?? [];
  return Number(m ?? 0) * 60 + Number(s ?? Number.NaN);
};

async function main() {
  const dashboard = await import('../src/conversation/dashboard');
  const { createConversation, initRecorder, recordUserTurn, recordAssistantTurn } = await import(
    '../src/conversation/recorder'
  );
  initRecorder();
  const conversationId = createConversation('C_LIVE', '1793000000.000100', 'U001', 'Zhuge', '저장소 살펴보기');
  const fresh = () => ({
    ownerId: 'U001',
    ownerName: 'Zhuge',
    channelId: 'C_LIVE',
    threadTs: '1793000000.000100',
    sessionId: 'sess-live',
    conversationId,
    title: '저장소 살펴보기',
    model: 'claude-opus-5-6',
    effort: 'xhigh',
    state: 'MAIN',
    activityState: 'working',
    activeLegStartedAtMs: Date.now() - 92_000,
    lastActivity: new Date(),
  });
  const live = new Map<string, any>([[KEY, fresh()]]);
  dashboard.setDashboardSessionAccessor(() => live);
  for (let i = 0; i < 6; i++) {
    recordUserTurn(conversationId, `앞선 지시 ${i + 1}`, 'Zhuge', 'U001');
    await sleep(60);
    recordAssistantTurn(conversationId, `앞선 답변 ${i + 1}. ${'확인했습니다. '.repeat(20)}`);
    await sleep(60);
  }
  recordUserTurn(conversationId, '저장소를 살펴보고 고칠 곳을 고쳐줘', 'Zhuge', 'U001');
  await sleep(300);

  const { startWebServer, getViewerBaseUrl } = await import('../src/conversation/web-server');
  await startWebServer({ listen: true });
  // It takes the next port when that one is in use.
  BASE = getViewerBaseUrl();
  const { issueSlackToken } = await import('../src/conversation/oauth');
  const token = issueSlackToken({ slackUserId: 'U001', email: 'z@2lab.ai', name: 'Zhuge' });
  const sso = await fetch(`${BASE}/auth/sso?token=${encodeURIComponent(token)}`, { redirect: 'manual' });
  const [name, value] = String(sso.headers.get('set-cookie')).split(';')[0].split('=');

  for (const vp of [
    { tag: '1440', width: 1440, height: 900, scheme: 'light' as const },
    { tag: '390', width: 390, height: 844, scheme: 'dark' as const },
  ]) {
    console.log(`\n── ${vp.tag} ──`);
    live.set(KEY, fresh());
    const session = live.get(KEY);
    const card = () => dashboard.broadcastSingleSessionUpdate(KEY);
    // A browser for each: a single-process Chromium does not open a second context.
    const browser = await chromium.launch({ headless: true, args: ['--single-process', '--no-zygote'] });
    const ctx = await browser.newContext({
      viewport: { width: vp.width, height: vp.height },
      deviceScaleFactor: 2,
      colorScheme: vp.scheme,
    });
    await ctx.addCookies([{ name, value, url: BASE }]);
    const page = await ctx.newPage();
    // tsx names the functions it hands to the page with this.
    await page.addInitScript({ content: 'window.__name = function (f) { return f; };' });
    const pushes: number[] = [];
    page.on('pageerror', (error) => check(false, `${vp.tag} a page error`, String(error)));
    /** The chat the page last told the server it shows. */
    let watched: string | undefined;
    page.on('websocket', (socket) => {
      socket.on('framereceived', ({ payload }) => {
        if (String(payload).startsWith('{"type":"live_turn"')) pushes.push(String(payload).length);
      });
      socket.on('framesent', ({ payload }) => {
        if (String(payload).startsWith('{"type":"live"')) watched = JSON.parse(String(payload)).key;
      });
    });
    const open = async () => {
      await page.goto(`${BASE}/dashboard/U001`);
      // The page's own key for the card: this instance's name comes before the session's.
      const found = await page.waitForFunction(
        (key) =>
          Array.from(document.getElementById('kanban')?.shadowRoot?.querySelectorAll('li.ib-card[data-card]') ?? [])
            .map((card) => card.getAttribute('data-card') ?? '')
            .find((k) => k.endsWith(key)),
        KEY,
        { timeout: 20_000 },
      );
      await page.evaluate((key) => (window as any).openPanel(key), await found.jsonValue());
    };
    /** The reader goes to the newest turn: an opened chat whose answers are still loading can land above it. */
    const toNewest = async () => {
      await sleep(1_200);
      await page.evaluate(() => (document.getElementById('panel-conv') as any).scrollToLatest({ smooth: false }));
    };
    /** What the block says besides the clocks and the word: the rows, the phase, the tokens, the model. */
    const said = (b: Block | null) => b?.lines.map((l) => l.replace(/^✽ \S+/, '').replace(/\((\d+m )?\d+s/, '('));
    const shot = (file: string) => page.screenshot({ path: path.join(OUT, `${vp.tag}-${file}.png`) });
    try {
      await open();
      await toNewest();
      const before = await until(page, `${vp.tag} the block`, () => true);
      check(!/opus/.test(before?.status ?? ''), `${vp.tag} before the query the model is not claimed`, before?.status);
      const ran = runTurn(session, card);
      let ended = false;
      void ran.finally(() => {
        ended = true;
      });

      const thinks = await until(page, `${vp.tag} thinking`, (b) => b.lines.some((l) => l.startsWith('• Thinking')));
      check(/opus 5\.6 · xhigh\)$/.test(thinks?.status ?? ''), `${vp.tag} V1 the model and the effort`, thinks?.status);
      const both = await until(page, `${vp.tag} two commands run`, (b) =>
        b.lines.some((l) => /^. Running .*git log/.test(l)),
      );
      check(!!both?.lines.includes("├ Couldn't read missing.md"), `${vp.tag} V1 the calls in rows`, both?.lines);
      check(/↓ 2\.4k tokens/.test(both?.status ?? ''), `${vp.tag} V1 the tokens of both calls (528 + 1,912)`);
      await shot('1-running');

      session.model = 'claude-sonnet-5-6';
      session.effort = 'low';
      card();
      await sleep(1_300);
      const changed = await block(page);
      check(
        /opus 5\.6 · xhigh\)$/.test(changed?.status ?? ''),
        `${vp.tag} V2 the running turn keeps its own`,
        changed?.status,
      );
      // On a phone the composer has room for the effort alone.
      const composer = changed?.composer ?? '';
      check(
        /낮음/.test(composer) && (vp.tag === '390' || /sonnet/i.test(composer)),
        `${vp.tag} V2 the composer has the next turn's`,
        changed?.composer.slice(0, 80),
      );
      await shot('2-model-changed');

      const from = await block(page);
      await sleep(3_100);
      const to = await block(page);
      const went = seconds(to) - seconds(from);
      check(went >= 3 && went <= 4, `${vp.tag} V3 the seconds go on`, [from?.status, to?.status]);
      check(
        (to?.below ?? -1) >= 0 && (to?.below ?? 99) <= 2,
        `${vp.tag} V3 a reader at the newest turn is still there`,
        to?.below,
      );

      if (vp.tag === '1440') {
        // The same two commands still run: the first thing the page hears is the whole state.
        await open();
        const opened = Date.now();
        const back = await until(
          page,
          `${vp.tag} V4 the block within a second of the reload`,
          (b) => JSON.stringify(said(b)) === JSON.stringify(said(to)),
          1_000,
        );
        check(!!back, `${vp.tag} V4 back after a reload, as it was, in ${Date.now() - opened} ms`, back?.lines);
        await toNewest();
        await page.evaluate(() => (window as any).selectPanelSection('changes'));
        await sleep(600);
        const at = pushes.length;
        await sleep(1_600);
        const quiet = watched === '' && pushes.length === at;
        check(
          quiet,
          `${vp.tag} V5 the server is told, and sends nothing, while another tab is shown`,
          pushes.length - at,
        );
        await page.evaluate(() => (window as any).selectPanelSection('conv'));
        await until(page, `${vp.tag} V5 back on the chat`, (b) => /opus 5\.6 · xhigh/.test(b.status), 3_000);
      }
      const edited = await until(page, `${vp.tag} the edit`, (b) =>
        b.lines.some((l) => /Edited SKILL\.md \+\d+\/-1/.test(l)),
      );
      check((edited?.side ?? 1) <= 0 && edited?.cut === false, `${vp.tag} V7 no side scroll, nothing cut`, edited);
      await shot('3-after-an-edit');
      if (vp.tag === '1440') {
        await page.setViewportSize({ width: vp.width, height: 430 });
        const short = await until(page, `${vp.tag} V8 a short panel`, (b) => b.chat >= 50, 4_000);
        check(
          short?.cut === false && short.lines.length >= 2,
          `${vp.tag} V8 the calls give way in a short panel`,
          short,
        );
        await shot('5-short-panel');
        await page.setViewportSize({ width: vp.width, height: vp.height });
      }

      await ran;
      await sleep(900);
      check(ended && (await block(page)) === null, `${vp.tag} V6 gone when the turn ends`);
      const words = await page.evaluate(() =>
        JSON.stringify((document.getElementById('panel-conv') as any).data.turns),
      );
      check(!/tokens|Running|xhigh/.test(words), `${vp.tag} V6 nothing of it is in the conversation`);
      await shot('4-ended');
      if (vp.tag === '1440') {
        session.activityState = 'working';
        session.activeLegStartedAtMs = Date.now();
        card();
        const next = runTurn(session, card, true);
        const now = await until(page, `${vp.tag} V9 the next turn`, (b) => /tokens/.test(b.status));
        check(
          /sonnet 5\.6 · low\)$/.test(now?.status ?? ''),
          `${vp.tag} V9 the next turn runs what was chosen`,
          now?.status,
        );
        await next;
      }
      const bytes = pushes.reduce((sum, n) => sum + n, 0);
      console.log(`     ${pushes.length} pushes, ${bytes} bytes`);
    } finally {
      await browser.close();
    }
  }
  console.log(failures.length ? `\n${failures.length} FAILED` : '\nall ok');
  process.exit(failures.length ? 1 : 0);
}

void main().catch((error) => {
  console.error(error);
  process.exit(1);
});
