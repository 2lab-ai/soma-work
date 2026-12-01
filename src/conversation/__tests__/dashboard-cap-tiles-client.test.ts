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
];

interface Api {
  capRowHtml(name: string, v: number, text: string, tone?: string): string;
  capLlmTileHtml(v: unknown): string;
  capNodeTileHtml(nv: unknown): string;
  capOtherTileHtml(): string;
  paintCapTiles(): void;
  toggleCapTile(which: string): void;
  capOpenTile(): string;
  __set(n: string, v: unknown): void;
}

const calls: string[] = [];
function load(): Api {
  const inject: Record<string, unknown> = {
    _capacityView: null,
    layoutBeforeChange: () => calls.push('layout'),
    paintCapacity: () => calls.push('paintCapacity'),
    loadNodeView: (scan: boolean) => calls.push(`loadNodeView:${scan}`),
    paintNodeDetail: () => calls.push('paintNodeDetail'),
  };
  const names = Object.keys(inject);
  const body = `${VIEW_LAYOUT_CLIENT_JS}\n${['_capOpen', '_nodeView'].map(clientVar).join('\n')}\n${FNS.map(clientFn).join('\n')}\nreturn { ${FNS.join(', ')}, __set: function(n, v) { eval(n + " = v"); } };`;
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

  it('other nodes: empty for now', () => {
    expect(load().capOtherTileHtml()).toContain('연결된 노드 없음');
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

  it('a deployment without llmux draws no LLM tile', () => {
    const api = load();
    api.__set('_capacityView', { available: false, reason: 'auth mode: oauth' });
    api.__set('_nodeView', NODE);
    api.paintCapTiles();
    expect(doc.getElementById('cap-tile-llm').hidden).toBe(true);
    expect(doc.getElementById('cap-tile-node').hidden).toBe(false);
  });
});
