// @vitest-environment happy-dom
/**
 * #1557 — the main node's wide view: the node's figures and 전체 정리, the processes tasks left behind (each killable),
 * then every soma-work process btop-style — by process or by task card, with its owner. Executed from the shipped
 * client code (cut out of renderDashboardPage()'s template literal, as the other client harnesses do).
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VIEW_LAYOUT_CLIENT_JS } from '../view-layout-client';

const DASHBOARD_TS = readFileSync(join(__dirname, '..', 'dashboard.ts'), 'utf-8');
const TEMPLATE = DASHBOARD_TS.slice(DASHBOARD_TS.indexOf('function renderDashboardPage('));

function cook(fragment: string): string {
  if (fragment.includes('`') || fragment.includes('${')) throw new Error('fragment is not a plain template slice');
  return new Function(`return \`${fragment}\`;`)() as string;
}
function clientFn(name: string): string {
  let start = TEMPLATE.indexOf(`\nfunction ${name}(`);
  if (start < 0) start = TEMPLATE.indexOf(`\nasync function ${name}(`);
  if (start < 0) throw new Error(`client function ${name} not found`);
  const end = TEMPLATE.indexOf('\n}\n', start);
  return cook(TEMPLATE.slice(start + 1, end + 2));
}
function clientVar(name: string): string {
  const one = TEMPLATE.match(new RegExp(`^(var ${name} = .*?;)(?:\\s*//.*)?$`, 'm'));
  if (!one) throw new Error(`client var ${name} not found`);
  return cook(one[1]);
}

const store = new Map<string, string>();
(globalThis as unknown as { localStorage: unknown }).localStorage = {
  getItem: (k: string) => (store.has(k) ? (store.get(k) as string) : null),
  setItem: (k: string, v: string) => void store.set(k, String(v)),
  clear: () => store.clear(),
};

const FNS = [
  'toNum',
  'esc',
  'escAttr',
  'procCpuLevel',
  'procCpuCellHtml',
  'procMemCellHtml',
  'ndPrefs',
  'ndMayKill',
  'ndTaskText',
  'ndRowHtml',
  'ndHeadRow',
  'nodeDetailHtml',
  'paintNodeDetail',
  'ndPost',
  'ndKillFailText',
  'ndAct',
];

interface Api {
  nodeDetailHtml(nv: unknown, st: unknown, adminMode: boolean, err?: string): string;
  ndMayKill(viewer: unknown, task: unknown, p: unknown, adminMode: boolean): boolean;
  ndAct(btn: unknown): Promise<void>;
  __get(n: string): any;
  __set(n: string, v: unknown): void;
}

const log: Array<[string, unknown]> = [];
/** The abort signal of each POST the harness saw, in order. */
const postSignals: Array<AbortSignal | undefined> = [];
type Reply = { status: number; reply: unknown; stallBody?: boolean; cancel?: () => void } | 'hang';
function load(
  opts: {
    adminMode?: boolean;
    status?: number;
    reply?: unknown;
    /** Answers in order (the last repeats); 'hang' never answers. */
    replies?: Reply[];
    refresh?: (api: Api) => void | Promise<void>;
  } = {},
): Api {
  let n = 0;
  const holder: { api?: Api } = {};
  const inject: Record<string, unknown> = {
    _nodeView: null,
    _nodeViewError: '',
    _csrfToken: 'tok',
    refreshCsrfToken: async () => {
      log.push(['csrf', null]);
      if (opts.refresh && holder.api) await opts.refresh(holder.api);
    },
    dashToast: (t: unknown) => log.push(['toast', t]),
    loadNodeView: (scan: boolean) => log.push(['load', scan]),
    procsOpenDetail: (...a: unknown[]) => log.push(['open', a]),
    writePanelPart: (el: { innerHTML: string }, html: string) => {
      el.innerHTML = html;
    },
    viewerAdminMode: () => !!opts.adminMode,
    fetch: (url: string, init: { body: string; headers: Record<string, string>; signal?: AbortSignal }) => {
      log.push(['fetch', { url, body: JSON.parse(init.body), csrf: init.headers['X-CSRF-Token'] }]);
      postSignals.push(init.signal);
      const r = opts.replies ? opts.replies[Math.min(n++, opts.replies.length - 1)] : undefined;
      if (r === 'hang') return new Promise(() => {});
      return Promise.resolve({
        status: r ? r.status : (opts.status ?? 200),
        body: r?.cancel ? { cancel: async () => r.cancel?.() } : null,
        json: () =>
          r?.stallBody
            ? new Promise(() => {})
            : Promise.resolve(r ? r.reply : (opts.reply ?? { ok: true, pid: 700, signal: 'SIGTERM', gone: true })),
      });
    },
  };
  const names = Object.keys(inject);
  const body = `${VIEW_LAYOUT_CLIENT_JS}\n${['_nd', 'PROC_STATE_LABEL', 'ND_POST_TIMEOUT_MS'].map(clientVar).join('\n')}\n${FNS.map(clientFn).join('\n')}\nreturn { ${FNS.join(', ')}, __get: function(n) { return eval(n); }, __set: function(n, v) { eval(n + " = v"); } };`;
  holder.api = new Function(...names, body)(...names.map((n) => inject[n])) as Api;
  return holder.api;
}

function proc(pid: number, role: string, cpu: number, rss: number, leftover: boolean, extra: object = {}) {
  return {
    pid,
    ppid: 1,
    startToken: `s${pid}`,
    depth: role === 'root' ? 0 : 1,
    role,
    state: 'sleeping',
    cpuPercent: cpu,
    rssBytes: rss,
    name: `p${pid}`,
    command: `cmd ${pid}`,
    cwd: '',
    leftover,
    ...extra,
  };
}
const GiB = 1024 ** 3;
function view(viewer: { userId: string; admin: boolean }, extra: object = {}) {
  return {
    node: {
      nodeId: 'n1',
      name: 'm5max',
      cpuCount: 16,
      cpuBusyPercent: 41,
      loadAvg1: 7.4,
      totalMemBytes: 64 * GiB,
      availableMemBytes: 24 * GiB,
    },
    sampledAt: 1,
    tasks: [
      {
        sessionKey: 'A',
        title: '작업 A',
        ownerId: 'UZ',
        ownerName: 'Zhuge',
        live: true,
        rootAlive: true,
        stray: false,
        processCount: 3,
        cpuPercent: 97,
        rssBytes: 3 * GiB,
        leftoverCount: 1,
        leftoverCpuPercent: 90,
        leftoverRssBytes: GiB,
        processes: [
          proc(200, 'root', 5, GiB, false),
          proc(300, 'child', 2, GiB, false),
          proc(400, 'orphan', 90, GiB, true),
        ],
      },
      {
        sessionKey: 'stray:UE/session_9_z',
        title: '',
        ownerId: 'UE',
        ownerName: '',
        live: false,
        rootAlive: false,
        stray: true,
        processCount: 1,
        cpuPercent: 6,
        rssBytes: 2 * GiB,
        leftoverCount: 1,
        leftoverCpuPercent: 6,
        leftoverRssBytes: 2 * GiB,
        processes: [proc(700, 'orphan', 6, 2 * GiB, true)],
      },
    ],
    totals: { processCount: 4, cpuPercent: 103, rssBytes: 5 * GiB },
    leftovers: { processCount: 2, cpuPercent: 96, rssBytes: 3 * GiB },
    unattributed: { processCount: 1, cpuPercent: 0.4, rssBytes: 1 },
    viewer,
    ...extra,
  };
}
const ST = { view: 'proc', sort: 'cpu', armed: '', armedUntil: 0, busy: false };
const ADMIN = { userId: 'UADMIN', admin: true };

describe('nodeDetailHtml (#1557)', () => {
  it('the node’s figures, the leftovers busiest first, 전체 정리 with what the viewer may kill', () => {
    const html = load().nodeDetailHtml(view(ADMIN), ST, true);
    expect(html).toContain('m5max');
    expect(html).toContain('CPU <b>41%</b> · 16코어');
    expect(html).toContain('메모리 <b>43GB</b> / 69GB');
    expect(html).toContain('부하 <b>7.4</b>');
    expect(html).toContain('전체 정리 (2)');
    const leftSection = html.slice(
      html.indexOf('aria-label="떨어져 나온 프로세스"'),
      html.indexOf('aria-label="전체 프로세스"'),
    );
    expect(
      [...leftSection.matchAll(/<tr class="nd-row[^"]*" data-nd="open" data-key="[^"]*" data-pid="(\d+)"/g)].map(
        (m) => m[1],
      ),
    ).toEqual(['400', '700']);
    expect(leftSection).toContain('작업 폴더 session_9_z');
    expect(leftSection).toContain('<span class="nd-task-closed">닫힘</span>');
  });

  it('every process by CPU (btop) or memory; a live task’s Claude Code has no 종료, a leftover has', () => {
    const api = load();
    const html = api.nodeDetailHtml(view(ADMIN), ST, true);
    const all = html.slice(html.indexOf('aria-label="전체 프로세스"'));
    expect(
      [...all.matchAll(/<tr class="nd-row[^"]*" data-nd="open" data-key="[^"]*" data-pid="(\d+)"/g)].map((m) => m[1]),
    ).toEqual(['400', '700', '200', '300']);
    expect(all).not.toContain('data-nd="kill" data-key="A" data-pid="200"');
    expect(all).toContain('data-nd="kill" data-key="A" data-pid="400"');
    const byMem = api.nodeDetailHtml(view(ADMIN), { ...ST, sort: 'mem' }, true);
    const mem = byMem.slice(byMem.indexOf('aria-label="전체 프로세스"'));
    expect(
      [...mem.matchAll(/<tr class="nd-row[^"]*" data-nd="open" data-key="[^"]*" data-pid="(\d+)"/g)].map(
        (m) => m[1],
      )[0],
    ).toBe('700');
  });

  it('by task card: each card with its owner, totals and leftovers, its processes under it', () => {
    const html = load().nodeDetailHtml(view(ADMIN), { ...ST, view: 'card' }, true);
    const all = html.slice(html.indexOf('aria-label="전체 프로세스"'));
    expect(all).toContain('<tr class="nd-group"><td colspan="5">작업 A<span class="nd-sum">Zhuge · 3개');
    expect(all).toContain('떨어져 나옴 1개');
    expect(all.indexOf('작업 A')).toBeLessThan(all.indexOf('작업 폴더 session_9_z'));
    expect(all).toContain('aria-pressed="true">작업 카드별');
  });

  it('an admin without 관리자 모드 sees everything and kills nothing; an owner kills in their task only', () => {
    const api = load();
    expect(api.nodeDetailHtml(view(ADMIN), ST, false)).not.toContain('data-nd="kill"');
    expect(api.nodeDetailHtml(view(ADMIN), ST, false)).not.toContain('data-nd="cleanup"');
    const owner = api.nodeDetailHtml(
      view({ userId: 'UZ', admin: false }, { others: { tasks: 2, processCount: 5, cpuPercent: 40, rssBytes: GiB } }),
      ST,
      false,
    );
    expect(owner).toContain('data-nd="kill" data-key="A" data-pid="400"');
    expect(owner).not.toMatch(/data-nd="kill" data-key="[^"]*" data-pid="700"/);
    expect(owner).toContain('전체 정리 (1)');
    expect(owner).toContain('다른 사람 작업 2개 · 프로세스 5개');
    expect(owner).toContain('작업 없는 Claude Code');
  });

  it('who may kill: owner, admin in 관리자 모드, viewer token; never a live task’s Claude Code or a zombie', () => {
    const { ndMayKill } = load();
    const task = { ownerId: 'UZ', live: true };
    const p = { role: 'orphan', state: 'sleeping' };
    expect(ndMayKill({ userId: 'UZ', admin: false }, task, p, false)).toBe(true);
    expect(ndMayKill({ userId: 'UX', admin: false }, task, p, false)).toBe(false);
    expect(ndMayKill({ userId: 'UA', admin: true }, task, p, true)).toBe(true);
    expect(ndMayKill({ userId: '', admin: true }, task, p, false)).toBe(true);
    expect(ndMayKill({ userId: 'UZ', admin: false }, task, { role: 'root', state: 'running' }, false)).toBe(false);
    expect(
      ndMayKill(
        { userId: 'UZ', admin: false },
        { ownerId: 'UZ', live: false },
        { role: 'root', state: 'running' },
        false,
      ),
    ).toBe(true);
    expect(ndMayKill({ userId: 'UZ', admin: false }, task, { role: 'orphan', state: 'zombie' }, false)).toBe(false);
  });
});

describe('the actions (#1557)', () => {
  const btn = (attrs: Record<string, string>) => ({ getAttribute: (n: string) => attrs[n] ?? null });
  beforeEach(() => {
    log.length = 0;
    store.clear();
    (globalThis as unknown as { document: { body: { innerHTML: string } } }).document.body.innerHTML =
      '<div id="node-detail"></div>';
  });

  it('종료 takes two presses, then posts the pid with its task and start time (CSRF on)', async () => {
    const api = load();
    const kill = btn({ 'data-nd': 'kill', 'data-key': 'A', 'data-pid': '400', 'data-start': 's400' });
    await api.ndAct(kill);
    expect(log.filter(([k]) => k === 'fetch')).toEqual([]);
    expect(api.__get('_nd').armed).toBe('kill:A:400:s400');
    await api.ndAct(kill);
    expect(log.find(([k]) => k === 'fetch')?.[1]).toEqual({
      url: '/api/dashboard/nodes/local/processes/400/kill',
      body: { sessionKey: 'A', startToken: 's400' },
      csrf: 'tok',
    });
    expect(log.some(([k, v]) => k === 'toast' && (v as { title: string }).title === '프로세스를 종료했어요')).toBe(
      true,
    );
    expect(log.some(([k]) => k === 'load')).toBe(true);
  });

  it('전체 정리 takes two presses and reports what was killed and what stayed', async () => {
    const api = load({ reply: { ok: true, attempted: 3, killed: 2, remaining: 1, results: [] } });
    const cleanup = btn({ 'data-nd': 'cleanup' });
    await api.ndAct(cleanup);
    await api.ndAct(cleanup);
    expect(log.find(([k]) => k === 'fetch')?.[1]).toMatchObject({
      url: '/api/dashboard/nodes/local/leftovers/cleanup',
    });
    const toast = log.find(([k]) => k === 'toast')?.[1] as { description: string; tone: string };
    expect(toast.description).toBe('2개 종료 · 1개는 남았어요');
    expect(toast.tone).toBe('warning');
  });

  it('a refusal says why in words', async () => {
    const api = load({ status: 409, reply: { ok: false, code: 'root' } });
    const kill = btn({ 'data-nd': 'kill', 'data-key': 'A', 'data-pid': '200', 'data-start': 's200' });
    await api.ndAct(kill);
    await api.ndAct(kill);
    const toast = log.find(([k]) => k === 'toast')?.[1] as { description: string };
    expect(toast.description).toContain('그 작업의 중지를 쓰세요');
  });

  it('a row opens its snapshot through the node route; the views and sort are kept on the device; 다시 찾기 scans', async () => {
    const api = load();
    await api.ndAct(
      btn({ 'data-nd': 'open', 'data-key': 'stray:UE/session_9_z', 'data-pid': '700', 'data-start': 's700' }),
    );
    expect(log.find(([k]) => k === 'open')?.[1]).toEqual([700, 's700', 'stray:UE/session_9_z', 'node']);
    await api.ndAct(btn({ 'data-nd': 'view', 'data-v': 'card' }));
    await api.ndAct(btn({ 'data-nd': 'sort', 'data-v': 'mem' }));
    expect([store.get('soma-nd-view'), store.get('soma-nd-sort')]).toEqual(['card', 'mem']);
    await api.ndAct(btn({ 'data-nd': 'rescan' }));
    expect(log.some(([k, v]) => k === 'load' && v === true)).toBe(true);
  });
});

describe('the actions — confirmation, deadline, token (#1563 review)', () => {
  const btn = (attrs: Record<string, string>) => ({ getAttribute: (n: string) => attrs[n] ?? null });
  const kill = btn({ 'data-nd': 'kill', 'data-key': 'A', 'data-pid': '400', 'data-start': 's400' });
  const fetches = () => log.filter(([k]) => k === 'fetch').map(([, v]) => v as { url: string; csrf: string });
  beforeEach(() => {
    log.length = 0;
    store.clear();
    (globalThis as unknown as { document: { body: { innerHTML: string } } }).document.body.innerHTML =
      '<div id="node-detail"></div>';
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('a confirmation lapses after 5 s: the next press arms again and sends nothing (종료 and 전체 정리)', async () => {
    let now = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    for (const b of [kill, btn({ 'data-nd': 'cleanup' })]) {
      log.length = 0;
      const api = load();
      await api.ndAct(b);
      now += 5_001;
      await api.ndAct(b);
      expect(fetches()).toEqual([]);
      expect(api.__get('_nd').armed).not.toBe('');
      now += 1_000;
      await api.ndAct(b);
      expect(fetches()).toHaveLength(1);
    }
  });

  it('a confirmation is for that process: the same pid with another start time is not armed', async () => {
    const api = load();
    await api.ndAct(kill);
    await api.ndAct(btn({ 'data-nd': 'kill', 'data-key': 'A', 'data-pid': '400', 'data-start': 's400-reused' }));
    expect(fetches()).toEqual([]);
  });

  it('a stalled request gives the controls back: it rejects at its deadline, says so, and repaints unbusy', async () => {
    vi.useFakeTimers();
    const api = load({ replies: ['hang'] });
    // The viewer token's view: every leftover is killable, so 종료 and 전체 정리 are drawn.
    api.__set('_nodeView', view({ userId: '', admin: true }));
    const el = (globalThis as unknown as { document: any }).document.getElementById('node-detail');
    const controls = () =>
      [...el.querySelectorAll('[data-nd="kill"], [data-nd="cleanup"]')] as Array<{ disabled: boolean }>;
    api.__get('paintNodeDetail')();
    expect(controls().length).toBeGreaterThan(1);
    expect(controls().every((b) => !b.disabled)).toBe(true);
    await api.ndAct(kill);
    const done = api.ndAct(kill);
    expect(api.__get('_nd').busy).toBe(true);
    expect(controls().every((b) => b.disabled)).toBe(true);
    const signal = postSignals[postSignals.length - 1];
    expect(signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(api.__get('ND_POST_TIMEOUT_MS'));
    await done;
    expect(signal?.aborted).toBe(true); // the stalled POST itself is cancelled, not only its wrapper
    expect(api.__get('_nd').busy).toBe(false);
    expect(log.some(([k, v]) => k === 'toast' && (v as { title: string }).title === '요청을 보내지 못했어요')).toBe(
      true,
    );
    // Back at once — before any further read of the list (loadNodeView is a stub here).
    expect(controls().length).toBeGreaterThan(1);
    expect(controls().every((b) => !b.disabled)).toBe(true);
  });

  it('a 403 refreshes the token and sends once more with the new one; a second 403 is reported', async () => {
    const api = load({
      replies: [
        { status: 403, reply: { error: 'csrf' } },
        { status: 200, reply: { ok: true, pid: 400, signal: 'SIGTERM', gone: true } },
      ],
      refresh: (a) => a.__set('_csrfToken', 'tok2'),
    });
    await api.ndAct(kill);
    await api.ndAct(kill);
    expect(fetches().map((f) => [f.url, f.csrf])).toEqual([
      ['/api/dashboard/nodes/local/processes/400/kill', 'tok'],
      ['/api/dashboard/nodes/local/processes/400/kill', 'tok2'],
    ]);
    expect(log.some(([k, v]) => k === 'toast' && (v as { title: string }).title === '프로세스를 종료했어요')).toBe(
      true,
    );
    log.length = 0;
    const denied = load({ replies: [{ status: 403, reply: { code: 'denied' } }] });
    await denied.ndAct(kill);
    await denied.ndAct(kill);
    expect(fetches()).toHaveLength(2);
    const toast = log.find(([k]) => k === 'toast')?.[1] as { title: string; description: string };
    expect(toast.title).toBe('종료하지 못했어요');
    expect(toast.description).toContain('작업 오너나 관리자 모드의 관리자만');
  });

  it('a failed read keeps the last figures, marked as such; with none yet it says why', () => {
    const api = load();
    const nv = view({ userId: 'UZ', admin: true });
    expect(api.nodeDetailHtml(nv, { view: 'proc', sort: 'cpu' }, false, '응답이 없어요')).toContain(
      '목록을 새로 읽지 못했어요 (응답이 없어요) — 지난 값이에요',
    );
    expect(api.nodeDetailHtml(null, { view: 'proc', sort: 'cpu' }, false, '프로세스 모니터가 꺼져 있어요')).toContain(
      '노드 정보를 읽지 못했어요: 프로세스 모니터가 꺼져 있어요',
    );
  });
});

describe('the card view grid and saved choices (#1563 review)', () => {
  it('a card’s group row keeps the header’s grid: five columns plus the 상태 column’s own (hidden on a narrow screen)', () => {
    const api = load();
    const html = api.nodeDetailHtml(view({ userId: '', admin: true }), { view: 'card', sort: 'cpu' }, false);
    const group = html.slice(
      html.indexOf('<tr class="nd-group">'),
      html.indexOf('</tr>', html.indexOf('<tr class="nd-group">')),
    );
    expect(group).toContain('<td colspan="5">');
    expect(group).toContain('<td class="nd-c-st"></td>');
  });

  it('a fresh page reads the saved view and sort', () => {
    store.clear();
    store.set('soma-nd-view', 'card');
    store.set('soma-nd-sort', 'mem');
    const api = load();
    const st = api.__get('ndPrefs')();
    expect([st.view, st.sort]).toEqual(['card', 'mem']);
    const html = api.nodeDetailHtml(view({ userId: '', admin: true }), st, false);
    expect(html).toContain('data-v="card" aria-pressed="true"');
    expect(html).toContain('data-v="mem" aria-pressed="true"');
    store.clear();
  });
});

describe('the rendered controls and the answers (#1563 review)', () => {
  const doc = () => (globalThis as unknown as { document: any }).document;
  beforeEach(() => {
    log.length = 0;
    store.clear();
    doc().body.innerHTML = '<div id="node-detail"></div>';
  });

  it('종료 and 전체 정리 confirm on the drawn control: the first press shows what follows, the second sends', async () => {
    const api = load({ reply: { ok: true, attempted: 1, killed: 1, remaining: 0, results: [] } });
    api.__set('_nodeView', view({ userId: '', admin: true }));
    api.__get('paintNodeDetail')();
    const killBtn = () => doc().querySelector('#node-detail [data-nd="kill"][data-pid="400"]');
    expect(killBtn().textContent).toBe('종료');
    await api.ndAct(killBtn());
    expect(killBtn().textContent).toBe('정말 종료');
    expect(log.filter(([k]) => k === 'fetch')).toEqual([]);
    await api.ndAct(killBtn());
    expect(log.filter(([k]) => k === 'fetch')).toHaveLength(1);
    log.length = 0;
    const cleanup = () => doc().querySelector('#node-detail [data-nd="cleanup"]');
    expect(cleanup().textContent).toMatch(/^전체 정리 \(\d+\)$/);
    await api.ndAct(cleanup());
    expect(cleanup().textContent).toMatch(/^정말 \d+개 모두 종료$/);
    expect(doc().querySelector('#node-detail .nd-note.is-warn').textContent).toContain('한 번 더 누르면');
    expect(log.filter(([k]) => k === 'fetch')).toEqual([]);
    await api.ndAct(cleanup());
    expect(log.filter(([k]) => k === 'fetch')).toHaveLength(1);
  });

  it('a 200 that is not the route’s answer is a failure, said as one', async () => {
    const btn = (attrs: Record<string, string>) => ({ getAttribute: (n: string) => attrs[n] ?? null });
    for (const [b, reply, title] of [
      [btn({ 'data-nd': 'cleanup' }), {}, '정리하지 못했어요'],
      [
        btn({ 'data-nd': 'kill', 'data-key': 'A', 'data-pid': '400', 'data-start': 's400' }),
        { ok: false, code: 'denied' },
        '종료하지 못했어요',
      ],
      [
        btn({ 'data-nd': 'kill', 'data-key': 'A', 'data-pid': '400', 'data-start': 's400' }),
        { pid: 400 },
        '종료하지 못했어요',
      ],
    ] as const) {
      log.length = 0;
      const api = load({ reply });
      await api.ndAct(b);
      await api.ndAct(b);
      const toast = log.find(([k]) => k === 'toast')?.[1] as { title: string; tone: string; description: string };
      expect(toast.title).toBe(title);
      expect(toast.tone).toBe('danger');
    }
    const denied = log.find(([k]) => k === 'toast')?.[1] as { description: string };
    expect(denied.description).toContain('서버 답을 알아볼 수 없어요');
  });

  it('a process name is a button that opens its snapshot (a keyboard reaches it)', async () => {
    const api = load();
    api.__set('_nodeView', view({ userId: '', admin: true }));
    api.__get('paintNodeDetail')();
    const name = doc().querySelector('#node-detail button.nd-open[data-pid="400"]');
    expect(name).not.toBeNull();
    expect(name.getAttribute('type')).toBe('button');
    expect(name.textContent).toBe('p400');
    await api.ndAct(name);
    expect(log.find(([k]) => k === 'open')?.[1]).toEqual([400, 's400', 'A', 'node']);
  });

  it('a 403 waits for the new token before the retry, and its unread body is cancelled', async () => {
    let release: () => void = () => {};
    let cancelled = 0;
    const api = load({
      replies: [
        { status: 403, reply: { error: 'csrf' }, cancel: () => cancelled++ },
        { status: 200, reply: { ok: true, pid: 400, signal: 'SIGTERM', gone: true } },
      ],
      refresh: (a) =>
        new Promise<void>((r) => {
          release = () => {
            a.__set('_csrfToken', 'tok2');
            r();
          };
        }),
    });
    const k = {
      getAttribute: (n: string) =>
        ({ 'data-nd': 'kill', 'data-key': 'A', 'data-pid': '400', 'data-start': 's400' })[n] ?? null,
    };
    await api.ndAct(k);
    const done = api.ndAct(k);
    await new Promise((r) => setTimeout(r, 0));
    expect(log.filter(([x]) => x === 'fetch')).toHaveLength(1); // no retry while the token is being fetched
    expect(cancelled).toBe(1);
    release();
    await done;
    const posts = log.filter(([x]) => x === 'fetch').map(([, v]) => (v as { csrf: string }).csrf);
    expect(posts).toEqual(['tok', 'tok2']);
  });

  it('a POST whose answer comes but whose body stalls is cut at the deadline too', async () => {
    vi.useFakeTimers();
    try {
      const api = load({ replies: [{ status: 200, reply: null, stallBody: true }] });
      api.__set('_nodeView', view({ userId: '', admin: true }));
      api.__get('paintNodeDetail')();
      const k = {
        getAttribute: (n: string) =>
          ({ 'data-nd': 'kill', 'data-key': 'A', 'data-pid': '400', 'data-start': 's400' })[n] ?? null,
      };
      await api.ndAct(k);
      const done = api.ndAct(k);
      await vi.advanceTimersByTimeAsync(api.__get('ND_POST_TIMEOUT_MS'));
      await done;
      expect(postSignals[postSignals.length - 1]?.aborted).toBe(true);
      expect(api.__get('_nd').busy).toBe(false);
      const buttons = [...doc().querySelectorAll('#node-detail [data-nd="kill"]')] as Array<{ disabled: boolean }>;
      expect(buttons.length).toBeGreaterThan(0);
      expect(buttons.every((b) => !b.disabled)).toBe(true);
      expect(log.filter(([x]) => x === 'load')).toHaveLength(1); // enabled before (without) another read
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('loadNodeView and the node snapshot route (#1563 review)', () => {
  type Res = { ok: boolean; status: number; json: () => Promise<unknown> };
  function loader(answer: (url: string, init?: { signal?: AbortSignal }) => Promise<Res>) {
    const calls: string[] = [];
    let painted = 0;
    const inject: Record<string, unknown> = {
      fetch: (url: string, init?: { signal?: AbortSignal }) => {
        calls.push(url);
        return answer(url, init);
      },
      paintCapTiles: () => painted++,
      paintProcDetail: () => {},
    };
    const names = Object.keys(inject);
    const vars = [
      'PROCS_CONTROL_TIMEOUT_MS',
      '_nodeView',
      '_nodeViewLoading',
      '_nodeViewScanWanted',
      '_nodeViewScanRetry',
      '_nodeViewError',
      '_procs',
      '_procDetail',
    ];
    const fns = ['nodeViewErrorText', 'loadNodeView', 'procsOpenDetail', 'procDetailRetake'];
    const body = `${vars.map(clientVar).join('\n')}\n${fns.map(clientFn).join('\n')}\nreturn { ${fns.join(', ')}, get: function(n) { return eval(n); } };`;
    const api = new Function(...names, body)(...names.map((n) => inject[n])) as {
      loadNodeView(scan: boolean): Promise<void>;
      procsOpenDetail(pid: number, start: string, key: string, via: string): void;
      procDetailRetake(): void;
      get(n: string): any;
    };
    return { api, calls, painted: () => painted };
  }
  const ok = (body: unknown): Promise<Res> => Promise.resolve({ ok: true, status: 200, json: async () => body });

  it('one read at a time: polls while one is out are dropped, a scan asked for meanwhile runs next', async () => {
    let release: (r: Res) => void = () => {};
    const first = new Promise<Res>((r) => {
      release = r;
    });
    const { api, calls } = loader((url) => (calls.length === 1 ? first : ok({ node: { nodeId: 'n' }, url })));
    const a = api.loadNodeView(false);
    await api.loadNodeView(false);
    await api.loadNodeView(true);
    expect(calls).toEqual(['/api/dashboard/nodes/local/processes']);
    release({ ok: true, status: 200, json: async () => ({ node: { nodeId: 'n' }, tasks: [] }) });
    await a;
    await new Promise((r) => setTimeout(r, 0));
    expect(calls).toEqual(['/api/dashboard/nodes/local/processes', '/api/dashboard/nodes/local/processes?scan=1']);
  });

  it('a read that stalls (answer or body) is cut at its deadline, says so, and lets the next read through', async () => {
    vi.useFakeTimers();
    const aborted = (signal?: AbortSignal) =>
      new Promise<never>((_, reject) =>
        signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))),
      );
    let mode: 'answer' | 'body' | 'ok' = 'answer';
    const { api, calls } = loader((_url, init) => {
      if (mode === 'answer') return aborted(init?.signal);
      if (mode === 'body') return Promise.resolve({ ok: true, status: 200, json: () => aborted(init?.signal) });
      return ok({ node: { nodeId: 'n' }, tasks: [] });
    });
    for (const m of ['answer', 'body'] as const) {
      mode = m;
      const read = api.loadNodeView(false);
      await api.loadNodeView(false); // a poll while it is out: dropped
      await vi.advanceTimersByTimeAsync(api.get('PROCS_CONTROL_TIMEOUT_MS'));
      await read;
      expect(api.get('_nodeViewError')).toBe('응답이 없어요');
      expect(api.get('_nodeViewLoading')).toBe(false);
    }
    expect(calls).toHaveLength(2);
    mode = 'ok';
    await api.loadNodeView(false);
    expect(calls).toHaveLength(3);
    expect(api.get('_nodeViewError')).toBe('');
    vi.useRealTimers();
  });

  it('a 200 that is not a node view is a failed read: the last view stays, the error is said', async () => {
    let body: unknown = { node: { nodeId: 'n' }, tasks: [] };
    const { api } = loader(() => ok(body));
    await api.loadNodeView(false);
    for (const bad of [{}, { node: { nodeId: 'n' }, tasks: 'x' }, null]) {
      body = bad;
      await api.loadNodeView(false);
      expect(api.get('_nodeViewError')).toBe('서버 답을 알아볼 수 없어요');
      expect(api.get('_nodeView')).toEqual({ node: { nodeId: 'n' }, tasks: [] });
    }
  });

  it('a scan whose read failed is asked again by the next scheduled read — not at once', async () => {
    let up = false;
    const { api, calls } = loader(() =>
      up
        ? ok({ node: { nodeId: 'n' }, tasks: [] })
        : Promise.resolve({ ok: false, status: 503, json: async () => ({}) }),
    );
    await api.loadNodeView(true); // opening the tile during an outage
    await new Promise((r) => setTimeout(r, 0));
    expect(calls).toEqual(['/api/dashboard/nodes/local/processes?scan=1']); // no retry storm
    up = true;
    await api.loadNodeView(false); // the next poll
    expect(calls[1]).toBe('/api/dashboard/nodes/local/processes?scan=1');
    await api.loadNodeView(false);
    expect(calls[2]).toBe('/api/dashboard/nodes/local/processes');
  });

  it('a scan asked for while the tab is hidden is kept for the first visible read', async () => {
    const doc = (globalThis as unknown as { document: object }).document;
    let hidden = true;
    Object.defineProperty(doc, 'hidden', { configurable: true, get: () => hidden });
    try {
      const { api, calls } = loader(() => ok({ node: { nodeId: 'n' }, tasks: [] }));
      await api.loadNodeView(true); // a node view restored open in a background tab
      expect(calls).toEqual([]);
      hidden = false;
      await api.loadNodeView(false); // the visibility handler's read, or a poll
      expect(calls).toEqual(['/api/dashboard/nodes/local/processes?scan=1']);
      await api.loadNodeView(false);
      expect(calls[1]).toBe('/api/dashboard/nodes/local/processes');
    } finally {
      Reflect.deleteProperty(doc, 'hidden');
    }
  });

  it('a failed read is said in words and painted; the last view stays; its unread body is cancelled', async () => {
    let status = 200;
    const signals: Array<AbortSignal | undefined> = [];
    const { api, painted } = loader((_url, init) => {
      signals.push(init?.signal);
      return status === 200
        ? ok({ node: { nodeId: 'n' }, tasks: [] })
        : Promise.resolve({ ok: false, status, json: async () => ({}) });
    });
    await api.loadNodeView(false);
    status = 503;
    await api.loadNodeView(false);
    expect(api.get('_nodeViewError')).toBe('프로세스 모니터가 꺼져 있어요');
    expect(signals[1]?.aborted).toBe(true);
    expect(signals[0]?.aborted).toBe(false);
    expect(api.get('_nodeView')).toEqual({ node: { nodeId: 'n' }, tasks: [] });
    expect(painted()).toBe(2);
    status = 200;
    await api.loadNodeView(false);
    expect(api.get('_nodeViewError')).toBe('');
  });

  it('a leftover’s snapshot is read through the node route (with its task key), and 다시 찍기 keeps that route', () => {
    const { api, calls } = loader(() => new Promise(() => {}));
    api.procsOpenDetail(700, 'Mon Nov 30 09:00:00 2026', 'stray:UE/session_9_z', 'node');
    api.procDetailRetake();
    const url =
      '/api/dashboard/nodes/local/processes/700/detail?session=stray%3AUE%2Fsession_9_z&start=Mon%20Nov%2030%2009%3A00%3A00%202026';
    expect(calls).toEqual([url, url]);
  });
});

describe('the phone layout (#1563 review)', () => {
  it('at 360px the fixed columns leave the process name about a third of the row', () => {
    const at = TEMPLATE.indexOf('@media (max-width: 599px) {\n  .node-detail');
    expect(at).toBeGreaterThan(-1);
    const rule = TEMPLATE.slice(at, TEMPLATE.indexOf('\n}', at));
    const width = (col: string) => Number(rule.match(new RegExp(`\\.nd-c-${col} \\{ width: (\\d+)px; \\}`))?.[1]);
    const fixed = ['pid', 'cpu', 'mem', 'act'].map(width);
    expect(fixed.every((w) => w > 0)).toBe(true);
    // 360 − 2×10 padding − 2×1 border = 338; the 839px rule already hides 상태, 작업 카드, 오너.
    const left = 338 - fixed.reduce((a, b) => a + b, 0);
    expect(left).toBeGreaterThanOrEqual(110);
    expect(rule).toContain('.node-detail { padding: 10px; }');
    expect(TEMPLATE).toContain('.nd-table .nd-c-task, .nd-table .nd-c-owner, .nd-table .nd-c-st { display: none; }');
  });
});
