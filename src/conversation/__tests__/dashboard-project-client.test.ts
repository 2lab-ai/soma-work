/**
 * Projects on the board's page: the project's name on a card and in the open card's head, both leading to the project,
 * and 프로젝트에 넣기, which puts an ordinary task into one for good. Runs the shipped client code cut out of
 * renderDashboardPage()'s template, with fakes. What the server sends whom: dashboard-project-board.test.ts.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { viewerScope } from '../__fixtures__/viewer-scope';

const DASHBOARD_TS = readFileSync(join(__dirname, '..', 'dashboard.ts'), 'utf-8');
const TEMPLATE = DASHBOARD_TS.slice(DASHBOARD_TS.indexOf('function renderDashboardPage('));

function cook(fragment: string): string {
  if (fragment.includes('`') || fragment.includes('${')) throw new Error('fragment is not a plain template slice');
  return new Function(`return \`${fragment}\`;`)() as string;
}
function clientFn(name: string): string {
  const plain = TEMPLATE.indexOf(`\nfunction ${name}(`);
  const start = plain >= 0 ? plain : TEMPLATE.indexOf(`\nasync function ${name}(`);
  if (start < 0) throw new Error(`client function ${name} not found`);
  const end = TEMPLATE.indexOf('\n}\n', start);
  return cook(TEMPLATE.slice(start + 1, end + 2));
}
function clientVar(name: string): string {
  const m = TEMPLATE.match(new RegExp(`^(var ${name} = .*?;)(?:\\s*//.*)?$`, 'm'));
  if (!m) throw new Error(`client var ${name} not found`);
  return cook(m[1]);
}
function load<T>(fns: string[], vars: string[], inject: Record<string, unknown> = {}): T {
  ({ fns, inject } = viewerScope(fns, inject));
  const names = Object.keys(inject);
  const body = `${vars.map(clientVar).join('\n')}\n${fns.map(clientFn).join('\n')}\nreturn { ${fns.join(', ')} };`;
  return new Function(...names, body)(...names.map((n) => inject[n])) as T;
}
const PAGE = cook(TEMPLATE.slice(TEMPLATE.indexOf('<body'), TEMPLATE.indexOf('<script>', TEMPLATE.indexOf('<body'))));

const KEY = 'inst::C0WORK-100.000';
const OWNER = 'U0OWNER1';
const PROJECT = { id: 'p-1', name: '결제 <화면>' };
const card = (change: Record<string, unknown> = {}) => ({ key: KEY, ownerId: OWNER, title: 'task', ...change });

describe('the project on a card', () => {
  const { cardProjectOf } = load<{ cardProjectOf(s: unknown): any }>(['cardProjectOf'], ['PROJECT_CHIP']);

  it('its name, the whole name on hover, and the project’s page', () => {
    expect(cardProjectOf(card({ project: PROJECT }))).toEqual({
      text: '결제 <화면>',
      title: '프로젝트: 결제 <화면>',
      href: '/dashboard/projects/p-1',
    });
    expect(cardProjectOf(card({ project: { id: 'p/1', name: 'A' } })).href).toBe('/dashboard/projects/p%2F1');
  });

  it('a card with none says nothing', () => {
    for (const s of [card(), card({ project: null }), card({ project: { id: '', name: 'A' } }), null]) {
      expect(cardProjectOf(s)).toBeNull();
    }
  });

  const faceOf = (s: Record<string, unknown>, metrics?: unknown[]) => {
    const face: { metrics?: unknown[] } = metrics ? { metrics } : {};
    load<{ projectOnFace(face: unknown, s: unknown): void }>(
      ['projectOnFace', 'cardProjectOf'],
      ['PROJECT_CHIP'],
    ).projectOnFace(face, s);
    return face.metrics;
  };

  it('on the face it leads the where-chips; without a project they are as they were', () => {
    const where = [{ text: 'checkout' }, { text: '#payments' }];
    const chip = { text: '결제 <화면>', title: '프로젝트: 결제 <화면>', label: '프로젝트: 결제 <화면>' };
    expect(faceOf(card({ project: PROJECT }), where)).toEqual([chip, ...where]);
    expect(faceOf(card({ project: PROJECT }))).toEqual([chip]);
    expect(faceOf(card({ project: null }), where)).toEqual(where);
    expect(faceOf(card())).toBeUndefined();
  });

  it('both ways a card is drawn put it on: the whole board and one card’s push', () => {
    const _cardData: Record<string, any> = {};
    const s = card({ project: PROJECT });
    const board = load<{ placeCard(s: unknown, col: string, host: unknown, drawn: boolean): void }>(
      ['placeCard', 'projectOnFace', 'cardProjectOf'],
      ['PROJECT_CHIP'],
      {
        _cardData,
        _cardHost: {},
        _cardCol: {},
        _cardDrawn: {},
        viewCardOf: () => ({ metrics: [{ text: '#payments' }] }),
        cardBodyShown: () => true,
      },
    );
    board.placeCard(s, 'idle', {}, true);
    expect(_cardData[KEY].metrics.map((m: { text: string }) => m.text)).toEqual(['결제 <화면>', '#payments']);
    expect(clientFn('refreshCard')).toContain('if (s.project) projectOnFace(c, s);');
  });

  it('in the open card’s head it is a link, its name escaped', () => {
    const note = (s: unknown) =>
      load<{ panelHeadNoteHtml(s: unknown, col: string): string }>(
        ['panelHeadNoteHtml', 'panelHeadMetricsHtml', 'panelHeadMetricsOf', 'cardProjectOf', 'esc', 'escAttr'],
        ['PROJECT_CHIP'],
        {
          viewSpec: () => ({ detail: { head: [] } }),
          pendingAutoResume: () => null,
          rollbackNoteHtml: () => '',
          _rb: null,
          rbOn: () => false,
        },
      ).panelHeadNoteHtml(s, 'idle');
    expect(note(card({ project: PROJECT }))).toContain(
      '<a class="ps-m ps-m-project" href="/dashboard/projects/p-1" title="프로젝트: 결제 &lt;화면&gt;"><span>결제 &lt;화면&gt;</span></a>',
    );
    expect(note(card({ project: null }))).not.toContain('ps-m-project');
  });

  it('the search finds a card by its project', () => {
    const { cardSearchText } = load<{ cardSearchText(s: unknown): string }>(['cardSearchText'], [], {
      cardChannelOf: () => ({ text: '#payments' }),
      cardTldrOf: () => null,
    });
    expect(cardSearchText(card({ project: { id: 'p-1', name: 'Checkout page' } }))).toContain('checkout page');
    expect(cardSearchText(card({ project: null }))).not.toContain('checkout');
  });
});

describe('a press on the chip opens the project, not the card', () => {
  const node = (cls: string, attrs: Record<string, string>) => ({
    classList: { contains: (c: string) => cls.split(' ').includes(c) },
    getAttribute: (name: string) => attrs[name] ?? null,
  });
  function press(path: unknown[], s: Record<string, unknown>, keys: { ctrlKey?: boolean; metaKey?: boolean } = {}) {
    const location = { href: '/dashboard' };
    const open = vi.fn();
    const { projectChipPress } = load<{ projectChipPress(e: unknown): void }>(
      ['projectChipPress', 'cardProjectOf'],
      ['PROJECT_CHIP'],
      { _sessionCache: { [KEY]: s }, location, window: { open } },
    );
    const event = { composedPath: () => path, preventDefault: vi.fn(), stopPropagation: vi.fn(), ...keys };
    projectChipPress(event);
    return { href: location.href, open, stopped: event.stopPropagation.mock.calls.length === 1 };
  }
  const onCard = node('ib-card', { 'data-card': KEY });
  const chip = node('ib-metric is-host', { 'aria-label': '프로젝트: 결제 <화면>' });

  it('goes to the project; with Ctrl or ⌘ in a new tab', () => {
    const s = card({ project: PROJECT });
    expect(press([chip, onCard, {}], s)).toMatchObject({ href: '/dashboard/projects/p-1', stopped: true });
    for (const keys of [{ ctrlKey: true }, { metaKey: true }]) {
      const out = press([chip, onCard], s, keys);
      expect(out).toMatchObject({ href: '/dashboard', stopped: true });
      expect(out.open).toHaveBeenCalledWith('/dashboard/projects/p-1', '_blank', 'noopener');
    }
  });

  it('any other press is the card’s: another chip, the card itself, outside a card', () => {
    const s = card({ project: PROJECT });
    const channel = node('ib-metric is-host', { 'aria-label': '채널: #payments' });
    for (const path of [[channel, onCard], [onCard], [chip], [{}]]) {
      expect(press(path, s)).toMatchObject({ href: '/dashboard', stopped: false });
    }
  });
});

describe('프로젝트에 넣기 — which cards offer it', () => {
  const offered = (s: Record<string, unknown>, over: Record<string, unknown> = {}) =>
    load<{ canPutInProject(s: unknown): boolean }>(['canPutInProject', 'isSiblingSession'], [], {
      currentUserId: OWNER,
      _viewerIsAdmin: false,
      SELF_INSTANCE_NAME: 'inst',
      ...over,
    }).canPutInProject(s);

  it('the owner’s own live card that the server says is in none', () => {
    expect(offered(card({ project: null }))).toBe(true);
  });

  it('not one in a project, nor one the server says nothing about (projects off, an epic, its child, an incident, a node card)', () => {
    expect(offered(card({ project: PROJECT }))).toBe(false);
    expect(offered(card())).toBe(false);
  });

  it('not on another person’s card (an admin’s look too), not an ended or a sibling’s card', () => {
    const s = card({ project: null });
    expect(offered(s, { currentUserId: 'U0OTHER1' })).toBe(false);
    expect(offered(s, { currentUserId: 'U0OTHER1', _viewerIsAdmin: true, _isAdminModeOn: () => true })).toBe(false);
    expect(offered({ ...s, terminated: true })).toBe(false);
    expect(offered({ ...s, environment: { instanceName: 'other' } })).toBe(false);
  });

  const head = (can: boolean) =>
    load<{ panelHeadData(s: unknown, col: string): { actions: Array<{ id: string; label: string }> } }>(
      ['panelHeadData', 'toNum'],
      ['AGENT_STATUS_LABEL', 'PS_BAR_STATUS', 'SESSION_ACTION_ARIA'],
      {
        canPutInProject: () => can,
        rootStatusOf: () => 'idle',
        planHeadActions: () => [],
        sessionActionsOf: () => [{ id: 'close', label: '닫기' }],
        rbOn: () => false,
        _rb: null,
        rollbackHeadActions: () => [],
      },
    )
      .panelHeadData(card(), 'idle')
      .actions.map((a) => a.id);

  it('the open card’s head has it before the session’s own actions, and a press opens the dialog', () => {
    expect(head(true).slice(0, 2)).toEqual(['project-put', 'close']);
    expect(head(false)).not.toContain('project-put');
    expect(clientFn('onPanelHeadAction')).toContain("else if (id === 'project-put') projectPutOpen(key);");
  });
});

type Answer = { ok: boolean; status: number; body?: unknown } | Error;
const PROJECTS = [
  { id: 'p-1', name: '결제 화면', goal: '한 단계로 <줄인다>', status: 'active', instructs: true },
  { id: 'p-2', name: '문서 정리', goal: '', status: 'active', instructs: true },
  { id: 'p-3', name: '로그인 개편', goal: '', status: 'archived', instructs: true },
  // Somebody else's, and nobody let the viewer into it.
  { id: 'p-4', name: '남의 프로젝트', goal: '', status: 'active' },
];

function rig(answers: Record<string, Answer | Answer[]>) {
  const el = (over: Record<string, unknown> = {}) => {
    const attrs: Record<string, string> = {};
    return {
      attrs,
      textContent: '',
      innerHTML: '',
      disabled: true,
      setAttribute: (k: string, v: string) => {
        attrs[k] = v;
      },
      removeAttribute: (k: string) => {
        delete attrs[k];
      },
      ...over,
    };
  };
  const dialog = el({ open: false });
  Object.assign(dialog, {
    show: vi.fn(() => Object.assign(dialog, { open: true })),
    hide: vi.fn(() => Object.assign(dialog, { open: false })),
  });
  const els: Record<string, any> = {
    'project-put-dialog': dialog,
    'project-put-body': el(),
    'project-put-status': el(),
    'project-put-confirm': el(),
  };
  const state = { picked: '' };
  const calls: Array<{ url: string; init?: any }> = [];
  const toasts: any[] = [];
  const refreshCsrfToken = vi.fn(async () => {});
  const loadSessions = vi.fn();
  const fetch = vi.fn(async (url: string, init?: any) => {
    calls.push({ url, ...(init ? { init } : {}) });
    const given = answers[url];
    const answer = Array.isArray(given) ? given.shift() : given;
    if (!answer) throw new Error(`no answer for ${url}`);
    if (answer instanceof Error) throw answer;
    return { ok: answer.ok, status: answer.status, json: async () => answer.body };
  });
  const page = load<{
    projectPutOpen(key: string): Promise<void>;
    projectPutSend(): Promise<void>;
    projectPutClose(): void;
    projectPutReady(): void;
  }>(
    [
      'projectPutHtml',
      'projectPutPicked',
      'projectPutStatus',
      'projectPutReady',
      'projectPutOpen',
      'projectPutClose',
      'projectPutSend',
      'acPost',
      'esc',
      'escAttr',
    ],
    ['_projectPut', 'PROJECT_PUT_NOTE'],
    {
      document: {
        getElementById: (id: string) => els[id] ?? null,
        querySelector: () => (state.picked ? { value: state.picked } : null),
      },
      fetch,
      _csrfToken: 'csrf-1',
      refreshCsrfToken,
      loadSessions,
      dashToast: (t: unknown) => toasts.push(t),
      location: { origin: 'https://bot.example.com' },
    },
  );
  const status = () => ({
    text: els['project-put-status'].textContent,
    fail: els['project-put-status'].attrs['data-tone'] === 'fail',
  });
  const pick = (id: string) => {
    state.picked = id;
    els['project-put-body'].onchange();
  };
  return { page, els, dialog: dialog as any, calls, toasts, status, pick, state, refreshCsrfToken, loadSessions };
}
const LIST = { ok: true, status: 200, body: { projects: PROJECTS } };

describe('프로젝트에 넣기 — the dialog', () => {
  it('the page has it, with its button off until a project is picked', () => {
    expect(PAGE).toContain('id="project-put-dialog"');
    expect(PAGE).toMatch(/id="project-put-confirm" onclick="projectPutSend\(\)" disabled>넣기</);
  });

  it('lists the active projects, escaped, and says that it is for good and what the task will read', async () => {
    const r = rig({ '/api/projects': LIST });
    const opening = r.page.projectPutOpen(KEY);
    expect(r.dialog.show).toHaveBeenCalledTimes(1);
    expect(r.status()).toEqual({ text: '프로젝트를 불러오는 중…', fail: false });
    await opening;
    const html = r.els['project-put-body'].innerHTML as string;
    expect(html.match(/name="project-put" value="([^"]+)"/g)).toHaveLength(2);
    expect(html).toContain('value="p-1"');
    expect(html).toContain('한 단계로 &lt;줄인다&gt;');
    expect(html).not.toMatch(/로그인 개편|남의 프로젝트/);
    expect(html).not.toContain(' checked');
    expect(html).toContain(
      '한 번 넣으면 빼거나 다른 프로젝트로 옮길 수 없습니다. 다음 턴부터 프로젝트의 지침과 메모리를 읽고, 개인 메모리는 읽지 않습니다.',
    );
    expect(r.status()).toEqual({ text: '', fail: false });
    expect(r.els['project-put-confirm'].disabled).toBe(true);
    r.pick('p-2');
    expect(r.els['project-put-confirm'].disabled).toBe(false);
  });

  it('the only project there is comes picked', async () => {
    const r = rig({ '/api/projects': { ok: true, status: 200, body: { projects: [PROJECTS[0], PROJECTS[2]] } } });
    await r.page.projectPutOpen(KEY);
    expect(r.els['project-put-body'].innerHTML).toContain('value="p-1" checked');
  });

  it('with no active project it leads to the projects page, and there is nothing to send', async () => {
    const r = rig({ '/api/projects': { ok: true, status: 200, body: { projects: [PROJECTS[2]] } } });
    await r.page.projectPutOpen(KEY);
    const html = r.els['project-put-body'].innerHTML as string;
    expect(html).toContain('<a href="/dashboard/projects">');
    expect(html).not.toContain('project-put"');
    expect(r.els['project-put-confirm'].disabled).toBe(true);
    await r.page.projectPutSend();
    expect(r.calls.map((c) => c.url)).toEqual(['/api/projects']);
  });

  it('projects that cannot be read: the server’s words, or what to do', async () => {
    const refused = rig({
      '/api/projects': { ok: false, status: 404, body: { error: '프로젝트를 찾을 수 없습니다' } },
    });
    await refused.page.projectPutOpen(KEY);
    expect(refused.status()).toEqual({ text: '프로젝트를 찾을 수 없습니다', fail: true });
    const down = rig({ '/api/projects': new Error('down') });
    await down.page.projectPutOpen(KEY);
    expect(down.status()).toEqual({
      text: '프로젝트를 불러오지 못했습니다. 창을 닫고 다시 열어 주세요.',
      fail: true,
    });
  });

  it('a list that comes after the dialog closed paints nothing', async () => {
    const r = rig({ '/api/projects': LIST });
    const opening = r.page.projectPutOpen(KEY);
    r.page.projectPutClose();
    await opening;
    expect(r.els['project-put-body'].innerHTML).toBe('');
  });
});

describe('프로젝트에 넣기 — the post', () => {
  const POST = '/api/projects/p-1/tasks';
  async function sent(answer: Answer | Answer[]) {
    const r = rig({ '/api/projects': LIST, [POST]: answer });
    await r.page.projectPutOpen(KEY);
    r.pick('p-1');
    await r.page.projectPutSend();
    return r;
  }

  it('posts the card’s key with the CSRF token, closes, and links to the project', async () => {
    const r = await sent({ ok: true, status: 200, body: { ok: true } });
    expect(r.calls[1].url).toBe(POST);
    expect(r.calls[1].init).toMatchObject({
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': 'csrf-1' },
    });
    expect(JSON.parse(r.calls[1].init.body)).toEqual({ sessionKey: KEY });
    expect(r.dialog.hide).toHaveBeenCalledTimes(1);
    expect(r.toasts).toEqual([
      {
        title: '프로젝트에 넣었습니다',
        description: '결제 화면',
        tone: 'success',
        link: { label: '프로젝트 열기', href: 'https://bot.example.com/dashboard/projects/p-1' },
      },
    ]);
    expect(r.loadSessions).toHaveBeenCalledTimes(1);
  });

  it('an expired CSRF token is renewed and the post sent once more', async () => {
    const r = await sent([
      { ok: false, status: 403, body: { error: 'CSRF' } },
      { ok: true, status: 200, body: { ok: true } },
    ]);
    expect(r.refreshCsrfToken).toHaveBeenCalledTimes(1);
    expect(r.calls.filter((c) => c.url === POST)).toHaveLength(2);
    expect(r.toasts[0].tone).toBe('success');
  });

  it('a refusal stays in the dialog in the server’s words, and it can be sent again', async () => {
    const said = '보관한 프로젝트입니다. 먼저 되살려 주세요';
    const r = await sent([
      { ok: false, status: 409, body: { error: said } },
      { ok: true, status: 200, body: { ok: true } },
    ]);
    expect(r.status()).toEqual({ text: said, fail: true });
    expect(r.dialog.hide).not.toHaveBeenCalled();
    expect(r.toasts).toEqual([]);
    expect(r.loadSessions).not.toHaveBeenCalled();
    expect(r.els['project-put-confirm'].disabled).toBe(false);
    await r.page.projectPutSend();
    expect(r.toasts[0].tone).toBe('success');
  });

  it('no words from the server, or no server: it says so', async () => {
    expect((await sent({ ok: false, status: 502, body: null })).status()).toEqual({
      text: '프로젝트에 넣지 못했습니다 (HTTP 502)',
      fail: true,
    });
    expect((await sent(new Error('down'))).status()).toEqual({
      text: '서버에 연결하지 못했습니다. 잠시 뒤 다시 시도해 주세요.',
      fail: true,
    });
  });

  it('a second press while it is on its way sends nothing more', async () => {
    const r = rig({ '/api/projects': LIST, [POST]: { ok: true, status: 200, body: { ok: true } } });
    await r.page.projectPutOpen(KEY);
    r.pick('p-1');
    const first = r.page.projectPutSend();
    expect(r.els['project-put-confirm'].disabled).toBe(true);
    await Promise.all([first, r.page.projectPutSend()]);
    expect(r.calls.filter((c) => c.url === POST)).toHaveLength(1);
  });

  it('closed before the answer: a refusal is a toast', async () => {
    const r = rig({
      '/api/projects': LIST,
      [POST]: { ok: false, status: 409, body: { error: '이미 다른 프로젝트의 작업입니다' } },
    });
    await r.page.projectPutOpen(KEY);
    r.pick('p-1');
    const sending = r.page.projectPutSend();
    r.page.projectPutClose();
    await sending;
    expect(r.toasts).toEqual([
      { title: '프로젝트에 넣지 못했습니다', description: '이미 다른 프로젝트의 작업입니다', tone: 'error' },
    ]);
  });
});
