// @vitest-environment happy-dom
/**
 * The first dashboard screen's 프로젝트 strip (dashboard-projects-client.ts): how each project the viewer sees is
 * getting on, first the ones that want their word. Runs the shipped client code as the browser receives it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PROJECT_STRIP_CSS, PROJECT_STRIP_JS } from '../dashboard-projects-client';

const doc = (globalThis as any).document;
const all = (sel: string): any[] => Array.from(doc.querySelectorAll(sel));
const texts = (sel: string) => all(sel).map((el) => el.textContent.replace(/\s+/g, ' ').trim());
const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
};

const project = (id: string, more: object = {}) => ({
  id,
  name: `Project ${id}`,
  status: 'active',
  ownerName: 'Lee',
  counts: {},
  lastActivityAt: 1,
  now: [],
  ...more,
});

interface Socket {
  onmessage?: (e: { data: string }) => void;
  onclose?: () => void;
  close: ReturnType<typeof vi.fn>;
}

/** Whether the page is narrow; undefined: it cannot be asked. */
let media: { matches: boolean; addEventListener(what: string, tell: () => void): void } | undefined;

/** The strip in a page, with the server's answer and the sockets a test holds. */
function strip(answer: { status: number; view?: object }) {
  const sockets: Socket[] = [];
  const reads: string[] = [];
  class WebSocket {
    onmessage?: Socket['onmessage'];
    onclose?: Socket['onclose'];
    close = vi.fn();
    constructor() {
      sockets.push(this);
    }
  }
  const esc = (text: unknown) =>
    String(text ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  const globals: Record<string, unknown> = {
    WebSocket,
    location: { protocol: 'https:', host: 'bot.example' },
    esc,
    escAttr: (text: unknown) => esc(text).replace(/"/g, '&quot;'),
    setInterval: () => 0,
    clearInterval: () => {},
    ...(media ? { matchMedia: () => media } : {}),
    fetch: async (url: string) => {
      reads.push(url);
      return { ok: answer.status === 200, status: answer.status, json: async () => answer.view };
    },
  };
  const show = new Function(...Object.keys(globals), `${PROJECT_STRIP_JS}\nreturn psShow;`)(
    ...Object.values(globals),
  ) as (on: boolean) => void;
  const push = (message: object) => sockets[sockets.length - 1].onmessage?.({ data: JSON.stringify(message) });
  return { show, push, sockets, reads };
}
const shown = async (projects: object[]) => {
  const s = strip({ status: 200, view: { projects } });
  s.show(true);
  await flush();
  return s;
};

beforeEach(() => {
  media = undefined;
  doc.body.innerHTML =
    '<section id="project-strip" hidden><a id="project-strip-more"></a><ul id="project-strip-cards"></ul></section>';
});
afterEach(() => vi.useRealTimers());

describe('the 프로젝트 strip', () => {
  it('ships byte for byte: no backtick, no template hole', () => {
    for (const text of [PROJECT_STRIP_JS, PROJECT_STRIP_CSS]) {
      expect(text).not.toContain('`');
      expect(text).not.toContain('${');
    }
  });

  it('is away until there is a project, and leaves out the archived ones', async () => {
    const s = await shown([project('a', { status: 'archived' })]);
    expect(doc.getElementById('project-strip').hidden).toBe(true);
    s.push({ type: 'view', view: { projects: [project('b')] } });
    expect(doc.getElementById('project-strip').hidden).toBe(false);
    expect(texts('.ps-card strong')).toEqual(['Project b']);
  });

  it('what wants the viewer’s word comes first, then the last used; six, and the rest behind a link', async () => {
    await shown([
      ...Array.from({ length: 6 }, (_, i) => project(`t${i}`, { lastActivityAt: 10 + i, counts: { answer: 1 } })),
      project('asked', { mine: true, asks: 1 }),
      project('mine', { mine: true, counts: { answer: 2 }, lastActivityAt: 2 }),
    ]);
    expect(texts('.ps-card strong').slice(0, 3)).toEqual(['Project mine', 'Project asked', 'Project t5']);
    expect(all('.ps-card')).toHaveLength(6);
    expect(doc.getElementById('project-strip-more').textContent).toBe('모두 보기 (8)');
  });

  it('a card says whose it is, its counts and what goes on now, as text', async () => {
    const evil = '<img src=x onerror=alert(1)>';
    await shown([
      project('a', {
        name: evil,
        ownerName: evil,
        counts: { answer: 1, running: 2 },
        now: [
          { taskId: '1', title: evil, group: 'answer', note: 'failed' },
          { taskId: '2', title: 'Write the notes', group: 'running' },
          { taskId: '3', title: 'In the line', group: 'running', note: 'queued' },
        ],
      }),
    ]);
    expect(all('img')).toEqual([]);
    expect(texts('.ps-who')).toEqual([`소유자 ${evil}`]);
    expect(texts('.ps-counts span')).toEqual(['답 필요 1', '진행 중 2']);
    expect(texts('.ps-now')).toEqual([`${evil}실패로 멈춤`, 'Write the notes진행 중', 'In the line차례 기다림']);
    expect(all('.ps-card')[0].getAttribute('href')).toBe('/dashboard/projects/a');
  });

  it('every card names its owner; the viewer’s own says so after the name', async () => {
    await shown([project('a', { mine: true, ownerName: 'Zhuge' }), project('b', { ownerName: 'Lee "Jay" Kim' })]);
    expect(texts('.ps-who')).toEqual(['소유자 Zhuge (나)', '소유자 Lee "Jay" Kim']);
    expect(all('.ps-who').map((el) => el.getAttribute('title'))).toEqual(['Zhuge (나)', 'Lee "Jay" Kim']);
  });

  it('where the capacity tiles are stacked it stands before them, and behind them again when there is room', async () => {
    const strip = doc.getElementById('project-strip');
    const cap = doc.createElement('section');
    cap.id = 'cap-row';
    strip.before(cap);
    const order = () => [...doc.body.children].map((each: { id: string }) => each.id);
    let tell = () => {};
    media = { matches: true, addEventListener: (_what, heard) => (tell = heard) };
    await shown([project('a')]);
    expect(order()).toEqual(['project-strip', 'cap-row']);
    all('.ps-card')[0].focus();
    media.matches = false;
    tell();
    expect(doc.activeElement.getAttribute('href')).toBe('/dashboard/projects/a');
    expect(order()).toEqual(['cap-row', 'project-strip']);
  });

  it('a change keeps the focus on its card', async () => {
    const s = await shown([project('a'), project('b')]);
    all('.ps-card')[1].focus();
    s.push({ type: 'view', view: { projects: [project('b', { counts: { running: 1 } }), project('a')] } });
    expect(doc.activeElement.getAttribute('href')).toBe('/dashboard/projects/b');
  });

  it('no project to see: gone, and it asks no more', async () => {
    const s = strip({ status: 404 });
    s.show(true);
    await flush();
    expect(doc.getElementById('project-strip').hidden).toBe(true);
    expect(s.sockets[0].close).toHaveBeenCalled();
    const later = await shown([project('a')]);
    later.push({ type: 'gone' });
    expect(doc.getElementById('project-strip').hidden).toBe(true);
    expect(later.sockets[0].close).toHaveBeenCalled();
  });

  it('a socket that closed is opened again, later each time', async () => {
    const s = await shown([project('a')]);
    vi.useFakeTimers();
    s.sockets[0].onclose?.();
    vi.advanceTimersByTime(1_999);
    expect(s.sockets).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(s.sockets).toHaveLength(2);
    s.sockets[1].onclose?.();
    vi.advanceTimersByTime(2_000);
    expect(s.sockets).toHaveLength(2);
    vi.advanceTimersByTime(2_000);
    expect(s.sockets).toHaveLength(3);
  });

  it('the card a project’s page opened beside it says that it was closed; an ordinary dashboard tells nobody', () => {
    const told: unknown[] = [];
    const parent = { postMessage: (...said: unknown[]) => told.push(said) };
    const page: Record<string, unknown> = { parent };
    const run = (win: object) =>
      new Function('window', 'location', `${PROJECT_STRIP_JS}\npsCardClosed();`)(win, {
        origin: 'https://bot.example',
      });
    run(page);
    expect(told).toEqual([[{ type: 'soma-panel-closed' }, 'https://bot.example']]);
    page.parent = page;
    run(page);
    expect(told).toHaveLength(1);
  });
});
