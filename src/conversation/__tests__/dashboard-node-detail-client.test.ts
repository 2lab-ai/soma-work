// @vitest-environment happy-dom
/**
 * #1557 — the main node's wide view: the node's figures and 전체 정리, the processes tasks left behind (each killable),
 * then every soma-work process btop-style — by process or by task card, with its owner. Executed from the shipped
 * client code (cut out of renderDashboardPage()'s template literal, as the other client harnesses do).
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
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
  nodeDetailHtml(nv: unknown, st: unknown, adminMode: boolean): string;
  ndMayKill(viewer: unknown, task: unknown, p: unknown, adminMode: boolean): boolean;
  ndAct(btn: unknown): Promise<void>;
  __get(n: string): any;
}

const log: Array<[string, unknown]> = [];
function load(opts: { adminMode?: boolean; status?: number; reply?: unknown } = {}): Api {
  const inject: Record<string, unknown> = {
    _nodeView: null,
    _csrfToken: 'tok',
    refreshCsrfToken: async () => log.push(['csrf', null]),
    dashToast: (t: unknown) => log.push(['toast', t]),
    loadNodeView: (scan: boolean) => log.push(['load', scan]),
    procsOpenDetail: (...a: unknown[]) => log.push(['open', a]),
    writePanelPart: (el: { innerHTML: string }, html: string) => {
      el.innerHTML = html;
    },
    viewerAdminMode: () => !!opts.adminMode,
    fetch: async (url: string, init: { body: string; headers: Record<string, string> }) => {
      log.push(['fetch', { url, body: JSON.parse(init.body), csrf: init.headers['X-CSRF-Token'] }]);
      return {
        status: opts.status ?? 200,
        json: async () => opts.reply ?? { ok: true, pid: 700, signal: 'SIGTERM', gone: true },
      };
    },
  };
  const names = Object.keys(inject);
  const body = `${VIEW_LAYOUT_CLIENT_JS}\n${['_nd', 'PROC_STATE_LABEL'].map(clientVar).join('\n')}\n${FNS.map(clientFn).join('\n')}\nreturn { ${FNS.join(', ')}, __get: function(n) { return eval(n); } };`;
  return new Function(...names, body)(...names.map((n) => inject[n])) as Api;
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
    expect([...leftSection.matchAll(/data-nd="open" data-key="[^"]*" data-pid="(\d+)"/g)].map((m) => m[1])).toEqual([
      '400',
      '700',
    ]);
    expect(leftSection).toContain('작업 폴더 session_9_z');
    expect(leftSection).toContain('<span class="nd-task-closed">닫힘</span>');
  });

  it('every process by CPU (btop) or memory; a live task’s Claude Code has no 종료, a leftover has', () => {
    const api = load();
    const html = api.nodeDetailHtml(view(ADMIN), ST, true);
    const all = html.slice(html.indexOf('aria-label="전체 프로세스"'));
    expect([...all.matchAll(/data-nd="open" data-key="[^"]*" data-pid="(\d+)"/g)].map((m) => m[1])).toEqual([
      '400',
      '700',
      '200',
      '300',
    ]);
    expect(all).not.toContain('data-nd="kill" data-key="A" data-pid="200"');
    expect(all).toContain('data-nd="kill" data-key="A" data-pid="400"');
    const byMem = api.nodeDetailHtml(view(ADMIN), { ...ST, sort: 'mem' }, true);
    const mem = byMem.slice(byMem.indexOf('aria-label="전체 프로세스"'));
    expect([...mem.matchAll(/data-pid="(\d+)" data-start/g)].map((m) => m[1])[0]).toBe('700');
  });

  it('by task card: each card with its owner, totals and leftovers, its processes under it', () => {
    const html = load().nodeDetailHtml(view(ADMIN), { ...ST, view: 'card' }, true);
    const all = html.slice(html.indexOf('aria-label="전체 프로세스"'));
    expect(all).toContain('<tr class="nd-group"><td colspan="6">작업 A<span class="nd-sum">Zhuge · 3개');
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
    expect(owner).not.toContain('data-pid="700" data-start="s700" title');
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
    expect(api.__get('_nd').armed).toBe('kill:A:400');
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
