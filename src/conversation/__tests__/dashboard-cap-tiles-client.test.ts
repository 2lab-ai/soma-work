// @vitest-environment happy-dom
/**
 * #1556 — the capacity row: LLM 가용량 · 메인 노드 · 기타 노드 as three tiles like the board's columns; a tile opens its
 * wide view under the row, one at a time. Executed from the shipped client code (cut out of renderDashboardPage()'s
 * template literal, as the other client harnesses do).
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

const FNS = [
  'esc',
  'escAttr',
  'capOpenTile',
  'capRowHtml',
  'capLlmTileHtml',
  'capNodeTileHtml',
  'capOtherTileHtml',
  'paintCapTiles',
  'toggleCapTile',
  'loadOtherNodes',
];

interface Api {
  capRowHtml(name: string, v: number, text: string, tone?: string): string;
  capLlmTileHtml(v: unknown): string;
  capNodeTileHtml(nv: unknown): string;
  capOtherTileHtml(nodes?: unknown): string;
  paintCapTiles(): void;
  toggleCapTile(which: string): void;
  capOpenTile(): string;
  loadOtherNodes(): Promise<void>;
  __set(n: string, v: unknown): void;
  __get(n: string): unknown;
}

const calls: string[] = [];
let adminMode = false;
function load(): Api {
  const inject: Record<string, unknown> = {
    _capacityView: null,
    layoutBeforeChange: () => calls.push('layout'),
    paintCapacity: () => calls.push('paintCapacity'),
    loadNodeView: (scan: boolean) => calls.push(`loadNodeView:${scan}`),
    paintNodeDetail: () => calls.push('paintNodeDetail'),
    _isAdminModeOn: () => adminMode,
    PROCS_CONTROL_TIMEOUT_MS: 15000,
    loadNodeRadar: () => calls.push('loadNodeRadar'),
  };
  const names = Object.keys(inject);
  const body = `${VIEW_LAYOUT_CLIENT_JS}\n${['_capOpen', '_nodeView', '_otherNodes', '_otherNodesScope', '_otherNodesLoading'].map(clientVar).join('\n')}\n${FNS.map(clientFn).join('\n')}\nreturn { ${FNS.join(', ')}, __set: function(n, v) { eval(n + " = v"); }, __get: function(n) { return eval(n); } };`;
  return new Function(...names, body)(...names.map((n) => inject[n])) as Api;
}

// A device's storage (happy-dom here may not expose one): the row keeps its open tile in it.
const store = new Map<string, string>();
const localStorage = {
  getItem: (k: string) => (store.has(k) ? (store.get(k) as string) : null),
  setItem: (k: string, v: string) => void store.set(k, String(v)),
  clear: () => store.clear(),
};
(globalThis as unknown as { localStorage: typeof localStorage }).localStorage = localStorage;

const PAGE = cook(TEMPLATE.slice(TEMPLATE.indexOf('<body'), TEMPLATE.indexOf('<script>', TEMPLATE.indexOf('<body'))));
const doc = (globalThis as unknown as { document: { body: { innerHTML: string }; getElementById(id: string): any } })
  .document;

const CAPACITY = {
  available: true,
  fetchedAtMs: 1,
  groups: [
    { group: 'claude', label: 'Claude', total: 10, week: 7, now: 7, state: 'ok' },
    { group: 'codex', label: 'Codex', total: 4, week: 0.4, now: 0, state: 'low' },
  ],
};
const GiB = 1024 ** 3;
const NODE = {
  node: {
    nodeId: 'n1',
    name: 'm5max',
    cpuCount: 16,
    cpuBusyPercent: 42.6,
    totalMemBytes: 64 * GiB,
    availableMemBytes: 16 * GiB,
  },
  tasks: [{ sessionKey: 'A' }, { sessionKey: 'B' }],
  totals: { processCount: 9, cpuPercent: 120, rssBytes: 1 },
  leftovers: { processCount: 0, cpuPercent: 0, rssBytes: 0 },
};

describe('the tiles (#1556)', () => {
  it('LLM: each provider’s share left this week as a meter, low and empty in their tones; the reason when down', () => {
    const { capLlmTileHtml } = load();
    const html = capLlmTileHtml(CAPACITY);
    expect(html).toContain('LLM 가용량');
    expect(html).toMatch(/Claude<\/span><span class="cap-meter" style="--cap-v:70%"/);
    expect(html).toMatch(/Codex<\/span><span class="cap-meter is-low" style="--cap-v:10%"/);
    expect(capLlmTileHtml({ available: false, reason: 'llmux 응답 없음' })).toContain('llmux 응답 없음');
    expect(capLlmTileHtml(null)).toContain('불러오는 중');
    const many = {
      ...CAPACITY,
      groups: Array.from({ length: 6 }, (_, i) => ({ group: `g${i}`, label: `G${i}`, total: 1, week: 1, state: 'ok' })),
    };
    expect(capLlmTileHtml(many)).toContain('<span class="cap-tile-note">+2</span>');
  });

  it('main node: CPU and memory in use, tasks and processes; leftovers instead, red while they use CPU', () => {
    const { capNodeTileHtml } = load();
    const quiet = capNodeTileHtml(NODE);
    expect(quiet).toContain('메인 노드 가용량');
    expect(quiet).toContain('m5max');
    expect(quiet).toContain('43% · 16코어');
    expect(quiet).toMatch(/메모리<\/span><span class="cap-meter is-low" style="--cap-v:75%"/);
    expect(quiet).toContain('작업 2개 · 프로세스 9개');
    const left = capNodeTileHtml({ ...NODE, leftovers: { processCount: 24, cpuPercent: 12.3, rssBytes: 2 * GiB } });
    expect(left).toContain('떨어져 나온 프로세스 24개');
    expect(left).toContain('cap-tile-note is-warn');
    // A non-admin's view: the others' total counts toward the node's tasks and processes.
    expect(capNodeTileHtml({ ...NODE, tasks: [], others: { tasks: 3, processCount: 5 } })).toContain(
      '작업 3개 · 프로세스 14개',
    );
  });

  it('main node: a failed read says why — over the last figures, or alone before any', () => {
    const { capNodeTileHtml } = load() as Api & { capNodeTileHtml(nv: unknown, err?: string): string };
    expect(capNodeTileHtml(null, '프로세스 모니터가 꺼져 있어요')).toContain(
      '<span class="cap-tile-note is-warn">프로세스 모니터가 꺼져 있어요</span>',
    );
    const stale = capNodeTileHtml(NODE, '응답이 없어요');
    expect(stale).toContain('지난 값 · 응답이 없어요');
    expect(stale).toContain('43% · 16코어');
  });

  it('a node view restored open looks for strays on the first read, as opening it does', () => {
    expect(TEMPLATE).toContain("loadNodeView(capOpenTile() === 'node');");
  });

  it('other nodes: none connected — before the list, without the remote-node routes, or an empty list', () => {
    const { capOtherTileHtml } = load();
    expect(capOtherTileHtml()).toContain('연결된 노드 없음');
    expect(capOtherTileHtml(null)).toContain('연결된 노드 없음');
    expect(capOtherTileHtml([])).toContain('연결된 노드 없음');
  });

  // #1642 — the viewer's remote nodes (the settings 노드 tab's list), each with what its node cards use now (`usage`,
  // from the host — never the board, which may show another person's cards).
  const NODES = [
    { id: 'node_b', name: 'laptop', online: false, cores: 8, memBytes: 16 * GiB },
    {
      id: 'node_a',
      name: 'mini',
      online: true,
      cores: 18,
      memBytes: 64 * GiB,
      usage: { cards: 2, processCount: 7, cpuPercent: 1260, rssBytes: 2 * GiB },
    },
  ];

  it('other nodes: each node online or offline; its own cards, processes and CPU against its cores', () => {
    const html = load().capOtherTileHtml(NODES);
    expect(html).not.toContain('연결된 노드 없음');
    expect(html).toContain('기타 노드 가용량');
    expect(html).toContain('온라인 1 / 2');
    // 1260% of 18 cores = 70% of the node: amber. The busy node comes first.
    expect(html).toMatch(/🟢 mini<\/span><span class="cap-meter is-low" style="--cap-v:70%"/);
    expect(html.indexOf('mini')).toBeLessThan(html.indexOf('laptop'));
    expect(html).toContain('프로세스 7개 · CPU 1260%');
    expect(html).toMatch(/⚪ laptop<\/span><span class="cap-meter" style="--cap-v:0%"/);
    expect(html).toContain('오프라인');
    expect(html).toContain('작업 2개 · 프로세스 7개');
    // Each row says the rest on hover: id, state, cores and memory, and its cards.
    expect(html).toContain(
      'title="mini (node_a)\n온라인 · 코어 18개 · 메모리 69GB\n작업 2개 · 프로세스 7개 · CPU 1260% · 메모리 2.1GB"',
    );
    expect(html).toContain('title="laptop (node_b)\n오프라인 · 코어 8개 · 메모리 17GB"');
  });

  it('other nodes: an offline node’s last usage never counts; an idle node reads zero', () => {
    const html = load().capOtherTileHtml([
      { id: 'x', name: 'gone', online: false, cores: 4, usage: { cards: 1, processCount: 9, cpuPercent: 400 } },
      { id: 'y', name: 'idle', online: true, cores: 4, usage: { cards: 0, processCount: 0, cpuPercent: 0, unread: 0 } },
    ]);
    expect(html).toContain('작업 0개 · 프로세스 0개</span>');
    expect(html).toContain('프로세스 0개 · CPU 0%');
  });

  it('other nodes: busy first (most CPU first), then idle online, then offline; past three, +N names the rest', () => {
    const busy = (id: string, cpu: number) => ({
      id,
      name: id,
      online: true,
      cores: 4,
      usage: { cards: 1, processCount: 1, cpuPercent: cpu, rssBytes: 1 },
    });
    const many = [
      { id: 'off0', name: 'off0', online: false, cores: 4 },
      { id: 'idle1', name: 'idle1', online: true, cores: 4, usage: { cards: 0, processCount: 0, cpuPercent: 0 } },
      busy('low2', 10),
      busy('high3', 300),
      { id: 'idle4', name: 'idle4', online: true, cores: 4, usage: { cards: 0, processCount: 0, cpuPercent: 0 } },
    ];
    const html = load().capOtherTileHtml(many);
    const order = ['high3', 'low2', 'idle1'].map((n) => html.indexOf(`>🟢 ${n}<`));
    expect(order.every((i) => i > -1)).toBe(true);
    expect(order).toEqual([...order].sort((x, y) => x - y));
    expect(html).toContain(
      'title="idle4\n온라인 · 코어 4개\n작업 0개 · 프로세스 0개 · CPU 0% · 메모리 1KB\n\noff0\n오프라인 · 코어 4개">+2</span>',
    );
    expect(html).toContain('작업 2개 · 프로세스 2개');
  });

  it('other nodes (R2): usage the host could not read is never shown as a measured zero', () => {
    const html = load().capOtherTileHtml([
      { id: 'a', name: 'nousage', online: true, cores: 4 },
      {
        id: 'b',
        name: 'partial',
        online: true,
        cores: 4,
        usage: { cards: 2, processCount: 3, cpuPercent: 50, unread: 1 },
      },
    ]);
    // No usage at all (the source failed): unknown, not "0 processes".
    expect(html).toMatch(
      /🟢 nousage<\/span><span class="cap-meter" style="--cap-v:0%" aria-hidden="true"><i><\/i><\/span><span class="cap-r-v">사용량 모름<\/span>/,
    );
    // A card whose processes were not read: the figures say so.
    expect(html).toContain('프로세스 3개+ · CPU 50%+');
    expect(html).toContain('프로세스를 못 읽은 작업 1개');
    // A memory figure missing an unread card is a floor too.
    expect(html).toContain('메모리 1KB+');
    // A node with no usage: the total of cards is a floor as well.
    expect(html).toContain('작업 2개+ · 프로세스 3개+');
  });

  it('other nodes (R2): the hidden nodes behind +N show their figures on hover', () => {
    const busy = (id: string, cpu: number) => ({
      id,
      name: id,
      online: true,
      cores: 4,
      usage: { cards: 1, processCount: 2, cpuPercent: cpu, rssBytes: 1, unread: 0 },
    });
    const html = load().capOtherTileHtml([busy('n1', 40), busy('n2', 30), busy('n3', 20), busy('n4', 10)]);
    // The same detail a shown row gives on hover: id, state, cores, its cards.
    expect(html).toContain('title="n4\n온라인 · 코어 4개\n작업 1개 · 프로세스 2개 · CPU 10% · 메모리 1KB">+1</span>');
  });

  it('other nodes (R2): a name with $-patterns stays text inside the hover', () => {
    const html = load().capOtherTileHtml([{ id: 'x', name: "R$&D$'$`", online: true, cores: 1 }]);
    expect(html).toContain('<span class="cap-r" title="R$&amp;D$&#39;$`');
    expect(html.match(/<span class="cap-r"/g)?.length).toBe(1);
  });

  it('other nodes: a name is text, never markup — in the row and on hover', () => {
    const html = load().capOtherTileHtml([{ id: 'x', name: '<img src=x onerror=alert(1)>"', online: true, cores: 1 }]);
    expect(html).not.toContain('<img');
    expect(html).toContain('&lt;img');
    expect(html).not.toMatch(/title="[^"]*"[^ >]/);
  });
});

describe('the row (#1556)', () => {
  beforeEach(() => {
    calls.length = 0;
    localStorage.clear();
    doc.body.innerHTML = PAGE;
  });

  it('three tiles in one row before the board; the open tile’s view under them', () => {
    const row = doc.getElementById('cap-row');
    expect(row).not.toBeNull();
    const tiles = row.querySelectorAll('.cap-tile');
    expect([...tiles].map((t: any) => t.id)).toEqual(['cap-tile-llm', 'cap-tile-node', 'cap-tile-other']);
    expect(doc.getElementById('cap-tile-llm').getAttribute('aria-controls')).toBe('cap-detail');
    expect(doc.getElementById('cap-tile-other').tagName).toBe('DIV');
    const detail = doc.getElementById('cap-detail');
    expect(detail.querySelector('#capacity')).not.toBeNull();
    expect(detail.querySelector('#node-detail')).not.toBeNull();
  });

  it('a tile opens its view, the other closes it, a second press closes it; the choice is kept on the device', () => {
    const api = load();
    api.__set('_capacityView', CAPACITY);
    api.__set('_nodeView', NODE);
    api.paintCapTiles();
    expect(doc.getElementById('cap-detail').hidden).toBe(true);
    api.toggleCapTile('node');
    expect(doc.getElementById('cap-tile-node').getAttribute('aria-expanded')).toBe('true');
    expect(doc.getElementById('cap-detail').hidden).toBe(false);
    expect(doc.getElementById('node-detail').hidden).toBe(false);
    expect(calls).toContain('loadNodeView:true');
    expect(calls).toContain('paintNodeDetail');
    expect(localStorage.getItem('soma-cap-open')).toBe('node');
    api.toggleCapTile('llm');
    expect(doc.getElementById('cap-tile-node').getAttribute('aria-expanded')).toBe('false');
    expect(doc.getElementById('cap-tile-llm').getAttribute('aria-expanded')).toBe('true');
    expect(doc.getElementById('node-detail').hidden).toBe(true);
    api.toggleCapTile('llm');
    expect(api.capOpenTile()).toBe('');
    expect(doc.getElementById('cap-detail').hidden).toBe(true);
  });

  it('a fresh page opens the tile saved on this device', () => {
    localStorage.setItem('soma-cap-open', 'node');
    const api = load();
    api.__set('_capacityView', CAPACITY);
    api.__set('_nodeView', NODE);
    api.paintCapTiles();
    expect(api.capOpenTile()).toBe('node');
    expect(doc.getElementById('cap-tile-node').getAttribute('aria-expanded')).toBe('true');
    expect(doc.getElementById('cap-detail').hidden).toBe(false);
    expect(doc.getElementById('node-detail').hidden).toBe(false);
  });

  it('other nodes (#1642): the list fills the tile, none leaves it empty; a list of another admin mode is not shown', () => {
    const api = load();
    api.__set('_nodeView', NODE);
    api.paintCapTiles();
    const tile = doc.getElementById('cap-tile-other');
    expect(tile.classList.contains('is-empty')).toBe(true);
    expect(tile.innerHTML).toContain('연결된 노드 없음');
    api.__set('_otherNodes', [
      { id: 'node_a', name: 'mini', online: true, cores: 18, usage: { cards: 1, processCount: 3 } },
    ]);
    api.__set('_otherNodesScope', 'off');
    api.paintCapTiles();
    expect(tile.classList.contains('is-empty')).toBe(false);
    expect(tile.getAttribute('aria-label')).toBe('기타 노드 가용량');
    expect(tile.innerHTML).toContain('🟢 mini');
    expect(tile.innerHTML).toContain('작업 1개 · 프로세스 3개');
    // An admin's everyone-list, after leaving admin mode: not shown until the next read in this mode.
    api.__set('_otherNodesScope', 'on');
    api.paintCapTiles();
    expect(tile.classList.contains('is-empty')).toBe(true);
    expect(tile.innerHTML).not.toContain('mini');
    api.__set('_otherNodesScope', 'off');
    api.__set('_otherNodes', []);
    api.paintCapTiles();
    expect(tile.classList.contains('is-empty')).toBe(true);
    expect(tile.getAttribute('aria-label')).toBe('기타 노드 가용량 — 연결된 노드 없음');
  });

  // Z 2026-12-18 — "… soma-work에 쓸만한건 적용해줘" (Greeble Systems, MIT): while no remote node is
  // connected, a radar (Greeble Systems' radar, @2lab.ai/ui 0.54.0 <ui-greeble-instrument>) sweeps the empty tile.
  it('other nodes, none connected: a list that came back empty carries a decorative ink radar; an unread list or nodes do not', () => {
    const { capOtherTileHtml } = load();
    const empty = capOtherTileHtml([]);
    expect(empty).toContain(
      '<ui-greeble-instrument class="node-radar" kind="radar" theme="auto" glow="0.25" interaction="off" idle-scan="false" aria-hidden="true"></ui-greeble-instrument>',
    );
    expect(empty.indexOf('node-radar')).toBeLessThan(empty.indexOf('연결된 노드 없음'));
    // Not read yet (or no remote-node routes): the plain note — nothing is listening for a node.
    expect(capOtherTileHtml(null)).toContain('연결된 노드 없음');
    expect(capOtherTileHtml(null)).not.toContain('ui-greeble-instrument');
    expect(capOtherTileHtml()).not.toContain('ui-greeble-instrument');
    const full = capOtherTileHtml([{ id: 'node_a', name: 'mini', online: true, cores: 18, usage: { cards: 1 } }]);
    expect(full).not.toContain('ui-greeble-instrument');
  });

  it('the radar module loads only once the list came back empty, and the radar keeps sweeping across repaints', () => {
    const api = load();
    api.__set('_nodeView', NODE);
    calls.length = 0;
    // Before the list is read: no radar, no fetch (a viewer with nodes must not download it at startup).
    api.paintCapTiles();
    const tile = doc.getElementById('cap-tile-other');
    expect(tile.querySelector('ui-greeble-instrument')).toBeNull();
    expect(calls).not.toContain('loadNodeRadar');
    api.__set('_otherNodes', []);
    api.__set('_otherNodesScope', 'off');
    api.paintCapTiles();
    const radar = tile.querySelector('ui-greeble-instrument');
    expect(radar).toBeTruthy();
    expect(calls).toContain('loadNodeRadar');
    // The same empty tile painted again: the very same element — its canvas and clock are not restarted.
    api.paintCapTiles();
    expect(tile.querySelector('ui-greeble-instrument')).toBe(radar);
    calls.length = 0;
    api.__set('_otherNodes', [{ id: 'node_a', name: 'mini', online: true, cores: 18, usage: { cards: 1 } }]);
    api.paintCapTiles();
    expect(tile.querySelector('ui-greeble-instrument')).toBeNull();
    expect(calls).not.toContain('loadNodeRadar');
    // A list of nothing usable renders as empty, so it shows the radar — and the tile that shows it loads it.
    api.__set('_otherNodes', [null, 'x']);
    api.paintCapTiles();
    expect(tile.querySelector('ui-greeble-instrument')).toBeTruthy();
    expect(calls).toContain('loadNodeRadar');
  });

  it('a failed radar load tries again under a fresh URL, three times at most; a loaded one is not fetched again', async () => {
    const vars = ['NODE_RADAR_TRIES', '_nodeRadarLoad', '_nodeRadarTries'].map(clientVar).join('\n');
    const harness = (importer: (src: string) => Promise<unknown>) =>
      new Function('NODE_RADAR_SRC', 'nodeRadarImport', `${vars}\n${clientFn('loadNodeRadar')}\nreturn loadNodeRadar;`)(
        '/dashboard/ui/greeble-instrument.js?v=9',
        importer,
      ) as () => void;
    const tick = () => new Promise((r) => setTimeout(r, 0));
    const asked: string[] = [];
    const failing = harness((src) => {
      asked.push(src);
      return Promise.reject(new Error('network'));
    });
    for (let i = 0; i < 5; i++) {
      failing();
      await tick();
    }
    expect(asked).toEqual([
      '/dashboard/ui/greeble-instrument.js?v=9',
      '/dashboard/ui/greeble-instrument.js?v=9&retry=1',
      '/dashboard/ui/greeble-instrument.js?v=9&retry=2',
    ]);
    // Paints while the first load is on its way ask for nothing more; a loaded module is not fetched again.
    const fine: string[] = [];
    let done: (v: unknown) => void = () => {};
    const loading = harness((src) => {
      fine.push(src);
      return new Promise((r) => {
        done = r;
      });
    });
    loading();
    loading();
    expect(fine).toHaveLength(1);
    done({});
    await tick();
    loading();
    expect(fine).toHaveLength(1);
  });

  it('the radar module is the installed @2lab.ai/ui build, versioned, loaded on demand (not in the page head)', () => {
    expect(TEMPLATE).toContain("var NODE_RADAR_SRC = '/dashboard/ui/greeble-instrument.js?v=${UI_LIB_VERSION}';");
    expect(clientFn('nodeRadarImport')).toContain('return import(src);');
    expect(DASHBOARD_TS).not.toContain('<script type="module" src="/dashboard/ui/greeble-instrument.js');
  });

  it('other nodes (#1642): the read — the list on 200; routes off (404) or signed out (401/403) empty it; a failed read keeps it', async () => {
    const seen: Array<{ url: string; mode: string | null }> = [];
    let answer: () => Promise<unknown> = async () => ({
      ok: true,
      status: 200,
      json: async () => ({ nodes: [{ id: 'a' }] }),
    });
    (globalThis as unknown as { fetch: unknown }).fetch = (url: string, init: { headers?: Record<string, string> }) => {
      seen.push({ url, mode: init?.headers?.['X-Admin-Mode'] ?? null });
      return answer();
    };
    const api = load();
    adminMode = true;
    await api.loadOtherNodes();
    expect(seen[0]).toEqual({ url: '/api/remote-nodes', mode: 'on' });
    expect(api.__get('_otherNodes')).toEqual([{ id: 'a' }]);
    expect(doc.getElementById('cap-tile-other').classList.contains('is-empty')).toBe(false);
    answer = async () => {
      throw new Error('offline');
    };
    await api.loadOtherNodes();
    expect(api.__get('_otherNodes')).toEqual([{ id: 'a' }]);
    answer = async () => ({ ok: false, status: 500, json: async () => ({}) });
    await api.loadOtherNodes();
    expect(api.__get('_otherNodes')).toEqual([{ id: 'a' }]);
    answer = async () => ({ ok: true, status: 200, json: async () => ({ unexpected: true }) });
    await api.loadOtherNodes();
    expect(api.__get('_otherNodes')).toEqual([{ id: 'a' }]);
    for (const status of [404, 401, 403]) {
      api.__set('_otherNodes', [{ id: 'a' }]);
      answer = async () => ({ ok: false, status, json: async () => ({}) });
      await api.loadOtherNodes();
      expect(api.__get('_otherNodes')).toBeNull();
    }
    expect(doc.getElementById('cap-tile-other').classList.contains('is-empty')).toBe(true);
    adminMode = false;
    answer = async () => ({ ok: true, status: 200, json: async () => ({ nodes: [{ id: 'mine' }] }) });
    await api.loadOtherNodes();
    expect(seen[seen.length - 1].mode).toBe('off');
    expect(api.__get('_otherNodes')).toEqual([{ id: 'mine' }]);
    expect(api.__get('_otherNodesScope')).toBe('off');
    // Admin mode turned off while an everyone-list was read: that answer is dropped.
    adminMode = true;
    answer = async () => {
      adminMode = false;
      return { ok: true, status: 200, json: async () => ({ nodes: [{ id: 'everyone' }] }) };
    };
    await api.loadOtherNodes();
    expect(api.__get('_otherNodes')).toEqual([{ id: 'mine' }]);
    expect(api.__get('_otherNodesScope')).toBe('off');
  });

  it('other nodes (R2): turning admin mode off repaints the tile at once and reads the list in the new mode', () => {
    const fn = TEMPLATE.slice(
      TEMPLATE.indexOf('\nfunction toggleAdminMode('),
      TEMPLATE.indexOf('\n}\n', TEMPLATE.indexOf('\nfunction toggleAdminMode(')),
    );
    expect(fn).toContain('paintCapTiles();');
    expect(fn).toContain('loadOtherNodes();');
  });

  it('other nodes (#1642): read on load, every 15 s and when the tab comes back', () => {
    expect(TEMPLATE).toMatch(/\nloadOtherNodes\(\);\n/);
    expect(TEMPLATE).toContain('setInterval(loadOtherNodes, 15000);');
    expect(TEMPLATE).toMatch(/visibilitychange[^\n]*\n\s*if \(!document\.hidden\) \{[^\n]*loadOtherNodes\(\); \}/);
  });

  it('a deployment without llmux draws no LLM tile', () => {
    const api = load();
    api.__set('_capacityView', { available: false, reason: 'auth mode: oauth' });
    api.__set('_nodeView', NODE);
    api.paintCapTiles();
    expect(doc.getElementById('cap-tile-llm').hidden).toBe(true);
    expect(doc.getElementById('cap-tile-node').hidden).toBe(false);
  });
});
