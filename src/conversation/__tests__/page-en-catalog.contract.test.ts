/**
 * #1569 — an English page has no Korean left in it. A user whose display language is English gets every page run
 * through the English page catalog (`translatePage`, #773), so a Korean display string with no entry there reaches
 * that user as Korean: the capacity tiles and the main node view (#1556, #1557) did. This contract scans the
 * served pages the way the translator does and fails on any display string the catalog does not cover — a new
 * Korean string fails here, not on an English user's screen.
 *
 * Data is not display text: the page's own logic matches these exact words, so they stay as they are. A Korean
 * string the page keeps in a variable and sends or matches later (a wire id, a head the host writes) is data too: mark
 * it with PAGE_DATA_MARK (that block comment right before the literal) — never give it a catalog entry. 직접입력 had one, and the
 * English page sent typed answers as `Custom input` (Invalid choice ID, dashboard-own-answer-display-lang.test.ts).
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { registerPageCatalog, scanPage, translatePage } from '@soma/common/i18n-page';
import { describe, expect, it } from 'vitest';
import { renderDashboardPage } from '../dashboard';
import { renderNoProjectPage, renderProjectPage, renderProjectsPage } from '../projects-page';
import { renderSettingsPage } from '../settings-page';
import { renderConversationListPage } from '../viewer';

const CATALOG_FILE = join(__dirname, '..', '..', '..', 'packages', 'common', 'src', 'i18n-catalog', 'en-page.json');
const CATALOG = JSON.parse(readFileSync(CATALOG_FILE, 'utf8')) as Record<string, string>;
registerPageCatalog(CATALOG);

/** Strings the page compares against — never translated. */
const DATA: Array<(key: string) => boolean> = [
  // The in-browser Whisper worker's source: its hallucination filter matches Korean phrases.
  (k) => k.includes('SILENCE_PHRASES'),
  // A restart notice's head as the host writes it: the instruction history recognises it by these words.
  (k) => k === '[재시작 후 자동 재개]',
];

/**
 * The Korean an English user would still read: the page run through the translator, then scanned again. A string with
 * no entry where it sits, or an entry whose value is still Korean, both stay — data the page matches on is skipped.
 */
function uncovered(page: string): string[] {
  const out = new Set<string>();
  for (const seg of scanPage(translatePage(page, 'en'))) {
    if (seg.skip || DATA.some((isData) => isData(seg.key))) continue;
    out.add(seg.key);
  }
  return [...out];
}

describe('every Korean display string on a served page has its English (#1569)', () => {
  it('the dashboard', () => {
    expect(uncovered(renderDashboardPage())).toEqual([]);
  });
  it('the settings page', () => {
    expect(uncovered(renderSettingsPage())).toEqual([]);
  });
  it('the project list', () => {
    expect(uncovered(renderProjectsPage())).toEqual([]);
  });
  it('one project', () => {
    expect(uncovered(renderProjectPage())).toEqual([]);
  });
  it('the answer for a project that is not there', () => {
    expect(uncovered(renderNoProjectPage())).toEqual([]);
  });
  it('the conversation list', () => {
    expect(uncovered(renderConversationListPage([]))).toEqual([]);
  });
});

/** A client function as an English user's browser receives it: cut out of the translated page. */
function enClient(names: string[], vars: string[]): (inject: Record<string, unknown>) => Record<string, any> {
  const page = translatePage(renderDashboardPage(), 'en');
  const fn = (name: string) => {
    const at = page.indexOf(`\nfunction ${name}(`);
    if (at < 0) throw new Error(`client function ${name} not found`);
    return page.slice(at + 1, page.indexOf('\n}\n', at) + 2);
  };
  const v = (name: string) => {
    const m = new RegExp(`^var ${name} = .*?;`, 'm').exec(page);
    if (!m) throw new Error(`client var ${name} not found`);
    return m[0];
  };
  const body = `${vars.map(v).join('\n')}\n${names.map(fn).join('\n')}\nreturn { ${names.join(', ')} };`;
  return (inject) => new Function(...Object.keys(inject), body)(...Object.values(inject));
}

const HANGUL = /[가-힣]/;
const GiB = 1024 ** 3;
function proc(pid: number, role: string, leftover: boolean) {
  return {
    pid,
    ppid: 1,
    startToken: `s${pid}`,
    depth: role === 'root' ? 0 : 1,
    role,
    state: 'sleeping',
    cpuPercent: pid === 400 ? 90 : 2,
    rssBytes: GiB,
    name: `p${pid}`,
    command: `cmd ${pid}`,
    cwd: '',
    leftover,
  };
}
const VIEW = {
  node: {
    nodeId: 'n1',
    name: 'm5max',
    cpuCount: 16,
    cpuBusyPercent: 41,
    loadAvg1: 7.4,
    totalMemBytes: 64 * GiB,
    availableMemBytes: 24 * GiB,
  },
  viewer: { userId: '', admin: true },
  tasks: [
    {
      sessionKey: 'A',
      title: 'Task A',
      ownerId: 'UZ',
      ownerName: 'Zhuge',
      live: true,
      rootAlive: true,
      processCount: 2,
      cpuPercent: 92,
      rssBytes: 2 * GiB,
      leftoverCount: 1,
      leftoverCpuPercent: 90,
      leftoverRssBytes: GiB,
      processes: [proc(200, 'root', false), proc(400, 'orphan', true)],
    },
    {
      sessionKey: 'stray:UE/-',
      title: '',
      ownerId: 'UE',
      ownerName: '',
      live: false,
      rootAlive: false,
      processCount: 1,
      cpuPercent: 2,
      rssBytes: GiB,
      leftoverCount: 1,
      leftoverCpuPercent: 2,
      leftoverRssBytes: GiB,
      processes: [proc(700, 'orphan', true)],
    },
  ],
  totals: { processCount: 3, cpuPercent: 94, rssBytes: 3 * GiB },
  leftovers: { processCount: 2, cpuPercent: 92, rssBytes: 2 * GiB },
  others: { tasks: 2, processCount: 5, cpuPercent: 40, rssBytes: GiB },
  unattributed: { processCount: 1, cpuPercent: 1, rssBytes: 1 },
};

describe('the capacity row and the main node view in English (#1569)', () => {
  const FNS = [
    'esc',
    'escAttr',
    'toNum',
    'procBytesText',
    'procCpuText',
    'procCpuLevel',
    'procCpuCellHtml',
    'procMemCellHtml',
    'capRowHtml',
    'capLlmTileHtml',
    'capNodeTileHtml',
    'capOtherTileHtml',
    'ndMayKill',
    'ndTaskText',
    'ndRowHtml',
    'ndHeadRow',
    'nodeDetailHtml',
    'ndKillFailText',
  ];
  const api = enClient(FNS, ['PROC_STATE_LABEL'])({});

  it('the tiles: titles, figures and notes, no Korean', () => {
    const llm = api.capLlmTileHtml({
      available: true,
      groups: Array.from({ length: 6 }, (_, i) => ({ group: `g${i}`, label: `G${i}`, total: 1, week: 1, state: 'ok' })),
    });
    const node = api.capNodeTileHtml(VIEW);
    const quiet = api.capNodeTileHtml({ ...VIEW, leftovers: { processCount: 0, cpuPercent: 0, rssBytes: 0 } });
    const stale = api.capNodeTileHtml(VIEW, 'No answer');
    const other = api.capOtherTileHtml();
    // #1642 — the viewer's remote nodes, online and offline, with a node card's processes.
    const others = api.capOtherTileHtml([
      {
        id: 'a',
        name: 'mini',
        online: true,
        cores: 18,
        memBytes: 64 * GiB,
        usage: { cards: 1, processCount: 2, cpuPercent: 50, rssBytes: GiB },
      },
      { id: 'b', name: 'laptop', online: false, cores: 8, memBytes: 8 * GiB },
    ]);
    const more = api.capOtherTileHtml(['c', 'd', 'e', 'f'].map((id) => ({ id, name: id, online: true, cores: 1 })));
    for (const html of [
      llm,
      node,
      quiet,
      stale,
      other,
      others,
      more,
      api.capLlmTileHtml(null),
      api.capNodeTileHtml(null),
    ]) {
      expect(html).not.toMatch(HANGUL);
    }
    expect(llm).toContain('LLM capacity');
    expect(llm).toContain('+2');
    expect(node).toContain('Main node capacity');
    expect(node).toContain('41% · 16 cores');
    expect(node).toContain('Leftover processes: 2');
    expect(quiet).toContain('Tasks: 4');
    expect(stale).toContain('Last values · No answer');
    expect(other).toContain('No nodes connected');
    expect(others).toContain('Other nodes capacity');
    expect(others).toContain('Online 1 / 2');
    expect(others).toContain('Offline');
    expect(others).toContain('Tasks: 1');
    expect(more).toContain('+1');
  });

  it('the wide view in both views, armed controls and every note, no Korean', () => {
    for (const st of [
      { view: 'proc', sort: 'cpu' },
      { view: 'card', sort: 'mem' },
      { view: 'proc', sort: 'cpu', armed: 'cleanup' },
      { view: 'proc', sort: 'cpu', armed: 'kill:A:400:s400' },
    ]) {
      const html = api.nodeDetailHtml(VIEW, st, false, '');
      expect(html).not.toMatch(HANGUL);
    }
    const proc = api.nodeDetailHtml(VIEW, { view: 'proc', sort: 'cpu' }, false, 'No answer');
    expect(proc).toContain('Leftover processes');
    expect(proc).toContain('All processes');
    expect(proc).toContain('By task card');
    expect(proc).toContain('Clean up all (2)');
    expect(proc).toContain('Could not refresh the list (No answer)');
    expect(api.nodeDetailHtml(VIEW, { view: 'proc', sort: 'cpu', armed: 'cleanup' }, false, '')).toContain(
      'Really kill all 2',
    );
    expect(api.nodeDetailHtml(null, { view: 'proc', sort: 'cpu' }, false, 'The process monitor is off')).not.toMatch(
      HANGUL,
    );
    expect(api.nodeDetailHtml(null, { view: 'proc', sort: 'cpu' }, false, '')).toContain('Loading…');
  });

  it('why a kill did not happen, in English', () => {
    for (const [status, code] of [
      [409, 'root'],
      [409, 'zombie'],
      [409, 'stale'],
      [404, 'not-found'],
      [403, undefined],
      [200, 'denied'],
      [200, undefined],
      [500, undefined],
    ] as const) {
      expect(api.ndKillFailText(status, code)).not.toMatch(HANGUL);
    }
  });
});

describe('dates and times in the page’s locale (#1569)', () => {
  // The page's own resolver: <html lang> → pageDisplayLang → pageLocale.
  const load = (lang: string) =>
    enClient(
      ['pageDisplayLang', 'pageLocale', 'dayKeyOf', 'doneDayLabel', 'formatTaskTime'],
      [],
    )({
      STRINGS: { today: 'Today', yesterday: 'Yesterday' },
      document: { documentElement: { lang } },
    });

  it('an English page: "Thu, Oct 29", the year when it is not this one, times without 오전 · 오후', () => {
    const en = load('en');
    expect(en.pageLocale()).toBe('en-US');
    const now = new Date(2026, 11, 1, 12).getTime();
    expect(en.doneDayLabel('2026-10-29', now)).toBe('Thu, Oct 29');
    expect(en.doneDayLabel('2025-12-15', now)).toBe('Mon, Dec 15, 2025');
    expect(en.doneDayLabel('undated', now)).toBe('No date');
    expect(en.formatTaskTime(new Date(2026, 11, 1, 15, 4).getTime())).not.toMatch(HANGUL);
  });

  it('each page writes times in its own locale, whatever words the runtime’s ICU has for it', () => {
    const at = new Date(2026, 11, 1, 15, 4).getTime();
    const opts = { hour: '2-digit', minute: '2-digit' } as const;
    const ko = load('ko');
    expect(ko.pageLocale()).toBe('ko-KR');
    expect(ko.formatTaskTime(at)).toBe(new Date(at).toLocaleTimeString('ko-KR', opts));
    expect(load('en').formatTaskTime(at)).toBe(new Date(at).toLocaleTimeString('en-US', opts));
  });
});
