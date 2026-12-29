/**
 * One app bar on every page: the dashboard, the settings page and the conversation pages hand <ui-app-bar> the
 * same four links (대시보드 · 대화 · 설정 · 기억, each with what the page is for), the page's own marked current,
 * and the same speaker (the head's sound script). Before this, each page kept its own list — the dashboard had
 * 기억 and no 대시보드, the others had 대시보드 and no 기억, and the conversation pages had no speaker.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { PROJECTS_LINK_JS } from '../projects-link-client';

const SRC = (file: string) => readFileSync(join(__dirname, '..', file), 'utf-8');

type Link = { id: string; label: string; href: string; icon: string; title: string; current?: boolean };

function navOf(file: string): Link[] {
  const src = SRC(file);
  const start = src.indexOf('\nvar APP_BAR_NAV = [');
  if (start < 0) throw new Error(`${file}: APP_BAR_NAV not found`);
  const end = src.indexOf('];\n', start);
  return new Function(`${src.slice(start + 1, end + 2)}\nreturn APP_BAR_NAV;`)() as Link[];
}

const PAGES = [
  { file: 'dashboard.ts', current: 'dashboard' },
  { file: 'settings-page.ts', current: 'settings' },
  { file: 'viewer.ts', current: 'conversations' },
];

describe('the app bar — one list of page links on every page', () => {
  it('every page has the same four links, each saying what its page is for', () => {
    const lists = PAGES.map((p) => navOf(p.file).map(({ current: _c, ...l }) => l));
    expect(lists[0].map((l) => l.id)).toEqual(['dashboard', 'conversations', 'settings', 'memory']);
    for (const l of lists[0]) expect(l.title.length).toBeGreaterThan(0);
    expect(lists[1]).toEqual(lists[0]);
    expect(lists[2]).toEqual(lists[0]);
  });

  it('each page marks its own link current, and only that one', () => {
    for (const p of PAGES) {
      expect(
        navOf(p.file)
          .filter((l) => l.current)
          .map((l) => l.id),
      ).toEqual([p.current]);
    }
  });

  it('every page carries the speaker: the head sound script and the bar’s sound choice', () => {
    for (const p of PAGES) {
      const src = SRC(p.file);
      expect(src).toContain('<script data-sound>${soundClientJs(UI_LIB_VERSION)}</script>');
      expect(src).toContain("sound: typeof _somaOn !== 'undefined' && !!_somaOn");
    }
  });
});

describe('프로젝트 joins the list for a person who turned projects on', () => {
  function cut(file: string, from: string, to: string): string {
    const src = SRC(file);
    const start = src.indexOf(`\n${from}`);
    if (start < 0) throw new Error(`${file}: ${from} not found`);
    return src.slice(start + 1, src.indexOf(to, start) + to.length);
  }
  const clientFn = (file: string, name: string) =>
    cut(file, `${SRC(file).includes(`\nasync function ${name}(`) ? 'async ' : ''}function ${name}(`, '\n}\n');
  const nav = (file: string) => `${cut(file, 'var APP_BAR_NAV = [', '];\n')}\n${PROJECTS_LINK_JS}`;
  const IDS = ['dashboard', 'conversations', 'settings', 'memory'];

  it('the same fifth link on every page, last, once, and gone again when they are off', () => {
    const { list, link } = new Function(
      `${nav('dashboard.ts')}\nreturn { link: PROJECTS_LINK, list: function (on) { listProjects(on); return APP_BAR_NAV.map(function (l) { return l.id; }); } };`,
    )() as { list(on: boolean): string[]; link: Link };
    expect(list(false)).toEqual(IDS);
    expect(list(true)).toEqual([...IDS, 'projects']);
    expect(list(true)).toEqual([...IDS, 'projects']);
    expect(list(false)).toEqual(IDS);
    expect(link).toMatchObject({ id: 'projects', label: '프로젝트', href: '/dashboard/projects' });
    expect(link.title.length).toBeGreaterThan(0);
    for (const file of [...PAGES.map((p) => p.file), 'projects-page.ts']) {
      expect(SRC(file).split('${PROJECTS_LINK_JS}'), file).toHaveLength(2);
    }
    // The project pages have it as their own current one, after the same four.
    const own = new Function(
      `${nav('projects-page.ts')}\n${cut('projects-page.ts', 'PROJECTS_LINK.current = ', ';')}\nreturn { nav: APP_BAR_NAV, link: PROJECTS_LINK };`,
    )() as { nav: Link[]; link: Link };
    expect(own.link).toEqual({ ...link, current: true });
    expect(own.nav).toEqual(navOf('viewer.ts').map(({ current: _c, ...l }) => l));
  });

  it('settings and conversations: /auth/me says so, and the bar is painted with it', async () => {
    for (const file of ['settings-page.ts', 'viewer.ts']) {
      for (const projects of [true, undefined]) {
        const bars: string[][] = [];
        const page = new Function(
          'fetch',
          'painted',
          `var _csrfToken = '', _viewerIsAdmin = false, _appBarAccount = null;\n${nav(file)}
           function paintAppBar() { painted(APP_BAR_NAV.map(function (l) { return l.id; })); }
           ${clientFn(file, 'refreshCsrfToken')}\nreturn refreshCsrfToken;`,
        )(
          async () => ({
            ok: true,
            json: async () => ({
              user: { name: 'Owner' },
              isAdmin: false,
              csrfToken: 'c',
              ...(projects ? { projects } : {}),
            }),
          }),
          (ids: string[]) => bars.push(ids),
        ) as () => Promise<void>;
        await page();
        expect(bars[bars.length - 1], file).toEqual(projects ? [...IDS, 'projects'] : IDS);
      }
    }
  });

  it('the dashboard: the bar and the phone dock both have it, and 보드 stays first in the dock', () => {
    const dock: { data?: { items: Array<{ id: string; href: string }> } } = {};
    const paintAppBar = vi.fn();
    const pill = new Function(
      'document',
      'paintAppBar',
      `var currentUserId = '', _dockNeeds = 0, _appBarAccount = null, STRINGS = {};
       ${nav('dashboard.ts')}\n${clientFn('dashboard.ts', 'paintPhoneDock')}\n${clientFn('dashboard.ts', '_applyUserPill')}
       return _applyUserPill;`,
    )({ getElementById: (id: string) => (id === 'phone-dock' ? dock : null) }, paintAppBar) as (data: unknown) => void;
    const items = () => dock.data?.items.map((i) => i.id);
    // An account with no name stops after the bar and the dock are painted.
    pill({ user: { name: '' }, isAdmin: false, projects: true });
    expect(items()).toEqual(['board', 'conversations', 'settings', 'memory', 'projects']);
    expect(dock.data?.items[4]?.href).toBe('/dashboard/projects');
    expect(paintAppBar).toHaveBeenCalledTimes(1);
    pill({ user: { name: '' }, isAdmin: false });
    expect(items()).toEqual(['board', 'conversations', 'settings', 'memory']);
  });

  it('switched in 개인 설정, the link comes and goes at once', async () => {
    const setting = (value: boolean) => ({ key: 'projects', value });
    const bars: string[][] = [];
    const save = new Function(
      'painted',
      'apiWrite',
      `var _rowStatus = {}, _snapshot = { settings: [] };\n${nav('settings-page.ts')}
       function findRow() { return null; } function needsConfirm() { return null; }
       function paintRowData() {} function repaintRow() {} function valueText() { return ''; }
       function paintAppBar() { painted(APP_BAR_NAV.map(function (l) { return l.id; })); }
       ${clientFn('settings-page.ts', 'saveSetting')}\nreturn saveSetting;`,
    )(
      (ids: string[]) => bars.push(ids),
      async (_method: string, url: string, body: { value: boolean }) =>
        url === '/api/settings/projects'
          ? { ok: true, data: { setting: setting(body.value) } }
          : { ok: true, data: { setting: { key: 'other', value: body.value } } },
    ) as (key: string, value: boolean) => Promise<boolean>;
    expect(await save('projects', true)).toBe(true);
    expect(bars).toEqual([[...IDS, 'projects']]);
    await save('projects', false);
    expect(bars[bars.length - 1]).toEqual(IDS);
    await save('other', true); // no other setting touches the bar
    expect(bars).toHaveLength(2);
  });
});
