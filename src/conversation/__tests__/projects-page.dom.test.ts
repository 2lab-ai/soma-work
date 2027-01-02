// @vitest-environment happy-dom
/**
 * The project page's client in a DOM (.prd/49): the page as it is sent, with a server and a socket the test holds.
 *
 *   What is written goes to the project's one chat, once: under the same number when it goes again, also after a reload.
 *   A view that arrives never takes away an open editor, the focus or what is written; a save over something newer asks.
 *   The keyboard goes on from where it pressed, and nothing written is dropped without asking.
 *   What people and tasks wrote shows as text, and only web addresses become links.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderProjectPage, renderProjectsPage } from '../projects-page';

// The field is the library's; here it is a box that holds its text.
const { customElements, HTMLElement } = globalThis as unknown as {
  customElements: { define(name: string, element: unknown): void };
  HTMLElement: new () => object;
};
customElements.define('ui-composer', class extends HTMLElement {});

/** The bits of happy-dom's globals these tests touch (the project's tsconfig has no DOM lib). */
interface El {
  innerHTML: string;
  textContent: string;
  value: string;
  hidden: boolean;
  disabled: boolean;
  readOnly: boolean;
  open: boolean;
  isConnected: boolean;
  scrollTop: number;
  getBoundingClientRect(): object;
  selectionStart: number;
  data: { items: Array<{ value: string; danger?: boolean }> };
  options: ArrayLike<{ value: string; text: string }>;
  children: ArrayLike<El>;
  parentElement: El;
  classList: { contains(name: string): boolean };
  getAttribute(name: string): string | null;
  querySelector(sel: string): El | null;
  querySelectorAll(sel: string): ArrayLike<El>;
  contains(el: unknown): boolean;
  dispatchEvent(e: unknown): boolean;
  setSelectionRange(from: number, to: number): void;
  focus(): void;
  blur(): void;
  click(): void;
  close(returnValue?: string): void;
  scrollIntoView(options?: object): void;
}
type Listener = (e: unknown) => void;
interface Target {
  addEventListener(type: string, fn: Listener): void;
  removeEventListener(type: string, fn: Listener): void;
  dispatchEvent(e: unknown): boolean;
}
const dom = globalThis as unknown as {
  window: Target;
  document: Target & { body: El; activeElement: El; title: string; querySelector(sel: string): El | null };
  localStorage: {
    clear(): void;
    getItem(key: string): string | null;
    setItem(key: string, value: string): void;
    removeItem(key: string): void;
  };
  Event: new (type: string, init?: object) => object;
  CustomEvent: new (type: string, init: object) => object;
  KeyboardEvent: new (type: string, init: object) => unknown;
};
const $ = (sel: string) => {
  const el = dom.document.querySelector(sel);
  if (!el) throw new Error(`nothing at ${sel}`);
  return el;
};
const all = (sel: string) => Array.from($('body').querySelectorAll(sel));
/** A browser that has no room for anything more, until what this gives is called. */
function fullStorage(): () => void {
  const real = dom.localStorage;
  dom.localStorage = {
    clear: () => real.clear(),
    getItem: (key) => real.getItem(key),
    removeItem: (key) => real.removeItem(key),
    setItem: () => {
      throw new Error('full');
    },
  };
  return () => {
    dom.localStorage = real;
  };
}
const texts = (sel: string) => all(sel).map((el) => el.textContent.replace(/\s+/g, ' ').trim());
/** An attribute as a browser reads it: happy-dom decodes only `&quot;` and `&amp;` there. */
const attr = (sel: string, name: string) =>
  $(sel).getAttribute(name)?.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#39;/g, "'");
const shown = (sel: string) => !$(sel).hidden;
const type = (sel: string, value: string) => {
  $(sel).value = value;
  $(sel).dispatchEvent(new dom.Event('input', { bubbles: true }));
};
const pick = (sel: string, value: string) => {
  $(sel).value = value;
  $(sel).dispatchEvent(new dom.Event('change', { bubbles: true }));
};
const press = (sel: string, key: string, init: object = {}) =>
  $(sel).dispatchEvent(new dom.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init }));
/** A browser takes the focus from a control that is disabled; happy-dom keeps it there. */
const dropIfDisabled = (el: El) => {
  if (!el.disabled) return;
  el.disabled = false;
  el.blur();
  el.disabled = true;
};
/** A press with the keyboard. */
const pressOn = (sel: string) => {
  const el = $(sel);
  el.focus();
  el.click();
  dropIfDisabled(el);
  return el;
};
const focused = () => {
  const el = dom.document.activeElement;
  return el === dom.document.body ? 'the page' : (el.getAttribute('data-fk') ?? el.getAttribute('id'));
};
/** An event the page may refuse: true when it did. */
const refused = (target: { dispatchEvent(e: unknown): boolean }, name: string) =>
  !target.dispatchEvent(new dom.Event(name, { cancelable: true }));
const submit = (sel: string) => $(sel).dispatchEvent(new dom.Event('submit', { bubbles: true, cancelable: true }));
const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
};

// ── The server the page talks to ──

type Json = Record<string, unknown>;
interface Write {
  method: string;
  url: string;
  body: Json;
  answer(status: number, body: Json): Promise<void>;
  lose(): Promise<void>;
}

const ID = 'prj_1';
const CONTEXT = {
  channels: [
    { id: 'C0PRIVATE', name: 'acme-web', repos: ['acme/web'] },
    { id: 'C0OPEN', name: 'general', repos: [], public: true },
  ],
  defaultChannelId: 'C0OPEN',
  models: [
    { nickname: 'opus', label: 'Opus', effortLevels: ['low', 'medium', 'high', 'max'] },
    { nickname: 'haiku', label: 'Haiku', effortLevels: ['low', 'medium'] },
  ],
  efforts: ['low', 'medium', 'high', 'max'],
  defaultModel: 'opus',
  defaultEffort: 'high',
  autogoalDefault: true,
};
const PROJECT = {
  id: ID,
  ownerId: 'U0OWNER',
  name: 'Checkout',
  goal: '',
  instructions: 'Ship small.',
  channelId: 'C0PRIVATE',
  rev: 1,
  status: 'active',
};
const task = (taskId: string, group: string, more: Json = {}) => ({
  taskId,
  title: `Task ${taskId}`,
  request: `Do ${taskId}`,
  links: [],
  costUsd: 1.5,
  joinedAt: 1,
  lastActivityAt: 1,
  group,
  sessionKey: `C0PRIVATE-${taskId}`,
  ...more,
});
const viewOf = (tasks: Json[] = [], project: Json = {}, more: Json = {}) => ({
  project: { ...PROJECT, ...project },
  tasks,
  counts: {},
  costUsd: 12.3,
  owner: { id: 'U0OWNER', name: 'Kim' },
  can: { own: true, inside: true, instruct: true, manage: true, create: true },
  people: [],
  asks: [],
  projects: [],
  memoryRev: 1,
  ...more,
});
/** What someone else gets of it: its work, and neither its words nor its people. */
const guestView = (tasks: Json[] = [], more: Json = {}) => {
  const {
    memoryRev: _rev,
    people: _people,
    ...rest
  } = viewOf(
    tasks.map((t) => ({ asks: true, ...t })),
    { instructions: undefined },
  );
  return { ...rest, can: { own: false, inside: false, instruct: false, manage: false, create: true }, ...more };
};
const item = (id: string, more: Json = {}) => ({
  id,
  kind: 'decision',
  title: `Title ${id}`,
  body: `Body ${id}`,
  pinned: false,
  rev: 1,
  at: 1,
  createdAt: 1,
  author: { type: 'user' },
  earlier: [],
  ...more,
});
const memoryOf = (items: Json[] = [], more: Json = {}) => ({
  rev: 1,
  items,
  deleted: [],
  proposals: [],
  usage: { chars: 100, limit: 8000, near: false },
  ...more,
});

/** What GET answers now; a test changes it and says so through the socket. */
let server: {
  view: Json | null;
  memory: Json | null;
  context: Json;
  chat?: Json;
  /** What it answers for the posts before one. */
  older?: Json;
  reads: string[];
  people?: Json[];
  admin?: boolean;
  /** Who is signed in. */
  me?: string;
  /** That is told only then. */
  meLater?: Promise<void>;
  /** Nobody can say who is signed in. */
  meGone?: boolean;
  /** What reading a permission's call answers. */
  permission?: { status: number; body: Json };
  /** What a task's conversation answers, by the task's number; one that is not here has nothing recorded. */
  talks?: Record<string, Json>;
};
/** What the page told the server through its socket, and what it left for when it has nothing else to do. */
let told: Json[];
let idle: Array<() => unknown>;
/** The steps it made in the browser's history, and the address it has by now. */
let steps: string[];
let address: string;
const toasts = () => said.map((toast) => toast.title).join();
let writes: Write[];
let said: Json[];
let push: (message: Json) => Promise<void>;
/** The socket is open: the first time, or again. */
let connected: () => Promise<void>;
/** What the chat's script keeps to itself, and the task's. */
let page: { chat: { md: unknown }; paint(): void; ts: { talks: Record<string, Json> } };
let close: (() => void) | undefined;

const answerOf = (status: number, body: unknown) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => JSON.parse(JSON.stringify(body)),
});

function fetchFn(url: string, init: { method?: string; body?: string; headers?: Record<string, string> } = {}) {
  if (init.method && init.method !== 'GET') {
    return new Promise((resolve, reject) => {
      writes.push({
        method: init.method as string,
        url,
        body: init.body ? JSON.parse(init.body) : undefined,
        answer(status, body) {
          resolve(answerOf(status, body));
          return flush();
        },
        lose() {
          reject(new Error('network'));
          return flush();
        },
      });
    });
  }
  server.reads.push(url);
  if (url === '/auth/me' && server.meGone) return Promise.resolve(answerOf(503, {}));
  if (url === '/auth/me')
    return (server.meLater ?? Promise.resolve()).then(() =>
      answerOf(200, {
        user: { name: 'Owner', slackUserId: server.me ?? 'U0OWNER' },
        csrfToken: 'csrf',
        ...(server.admin ? { isAdmin: true } : {}),
      }),
    );
  if (url.endsWith('/new-task/context')) return Promise.resolve(answerOf(200, { ok: true, context: server.context }));
  if (url.endsWith('/chat')) return Promise.resolve(answerOf(200, server.chat ?? { posts: [], more: false }));
  if (url.includes('/chat?before=')) return Promise.resolve(answerOf(200, server.older));
  const [, reads, query = ''] = /\/tasks\/([^/?]+)(\?.*)?$/.exec(url) ?? [];
  if (reads) return Promise.resolve(answerOf(200, talkAt(reads, query)));
  if (url.endsWith('/people')) return Promise.resolve(answerOf(200, { people: server.people ?? [] }));
  if (url.endsWith('/memory')) return Promise.resolve(answerOf(200, server.memory));
  const [, id] = /\/memory\/([^/]+)$/.exec(url) ?? [];
  if (id) return Promise.resolve(answerOf(200, { item: (server.memory?.items as Json[]).find((it) => it.id === id) }));
  if (url.includes('/permission/')) {
    if (init.headers?.['X-Admin-Mode'] === 'on') server.reads.push('as an admin');
    const { status, body } = server.permission ?? {
      status: 200,
      body: { input: JSON.stringify({ command: 'rm -r build' }) },
    };
    return Promise.resolve(answerOf(status, body));
  }
  if (!server.view) return Promise.resolve(answerOf(404, { error: 'gone' }));
  return Promise.resolve(answerOf(200, server.view));
}

/** A task's conversation as project-task.ts answers it, from the posts the test gives. */
function talkAt(taskId: string, query: string): Json {
  const { posts = [], ...standing } = (server.talks?.[taskId] ?? {}) as { posts?: Json[]; out?: number };
  const live = { taskId, sessionKey: `C0PRIVATE-${taskId}`, out: 0, ...standing };
  const asks = new URLSearchParams(query);
  const moved = asks.get('out') !== null && Number(asks.get('out')) !== live.out;
  const how = asks.has('before') ? 'before' : asks.has('from') && !moved ? 'from' : '';
  const id = asks.get(how);
  const at = posts.findIndex((each) => each.id === id);
  if (how === 'from' && at >= 0) return { ...live, posts: posts.slice(at), more: at > 0, whole: false };
  const end = how === 'before' ? at : posts.length;
  const start = Math.max(0, end - 3);
  return { ...live, posts: posts.slice(start, end), more: start > 0, whole: how !== 'before' };
}

/** Loads a page as the browser would. What the last one hung on the document and the window goes with it. */
async function openPage(html: string, pathname: string, hash = ''): Promise<void> {
  close?.();
  const hung: Array<[Target, string, Listener]> = [];
  const targets = [dom.window, dom.document];
  const real = targets.map((target) => target.addEventListener);
  targets.forEach((target, i) => {
    target.addEventListener = (name, fn) => {
      hung.push([target, name, fn]);
      real[i].call(target, name, fn);
    };
  });
  close = () => {
    targets.forEach((target, i) => {
      target.addEventListener = real[i];
    });
    for (const [target, name, fn] of hung) target.removeEventListener(name, fn);
  };

  dom.document.body.innerHTML = html.slice(html.indexOf('\n<body>\n') + 8, html.indexOf('\n<script>'));
  const sockets: Socket[] = [];
  class Socket {
    onmessage?: (e: { data: string }) => void;
    onopen?: () => void;
    constructor() {
      sockets.push(this);
    }
    close() {}
    send(message: string) {
      told.push(JSON.parse(message));
    }
  }
  told = [];
  idle = [];
  steps = [];
  Object.assign(dom.window, { requestIdleCallback: (run: () => unknown) => idle.push(run) });
  Object.assign($('#pj-toaster'), { show: (toast: Json) => said.push(toast) });
  const js = /\n<script>([\s\S]*?)<\/script>/.exec(html)?.[1] as string;
  const globals: Record<string, unknown> = {
    fetch: fetchFn,
    WebSocket: Socket,
    location: {
      pathname,
      hash,
      protocol: 'https:',
      host: 'bot.example',
      origin: 'https://bot.example',
      href: '',
      reload: () => steps.push('reload'),
    },
    history: {
      pushState: (_state: unknown, _title: string, url: string) => {
        steps.push('on');
        address = url;
      },
      replaceState: (_state: unknown, _title: string, url: string) => (address = url),
      back: () => steps.push('back'),
    },
    setInterval: () => 0,
    somaThemeNow: () => ({}),
    SOMA_DESIGNS: [],
  };
  const inside = `${js}\n;return typeof _ch === 'undefined' ? {} : { chat: _ch, paint: chPaint, ts: _ts, sure: confirmDialog, spoken: pfSpoken, hear: function (id) { _ntDictation = { host: pfDictationHost(id) }; }, hears: function () { return _ntDictation && _ntDictation.host.id; } };`;
  page = new Function(...Object.keys(globals), inside)(...Object.values(globals));
  push = async (message) => {
    sockets[0].onmessage?.({ data: JSON.stringify(message) });
    await flush();
  };
  connected = async () => {
    sockets[0].onopen?.();
    await flush();
  };
  await flush();
}
const open = (
  view: Json = viewOf(),
  memory: Json = memoryOf(),
  {
    hash,
    ...more
  }: {
    people?: Json[];
    admin?: boolean;
    chat?: Json;
    hash?: string;
    talks?: Record<string, Json>;
    meGone?: boolean;
    context?: Json;
  } = {},
) => {
  server = { view, memory, context: CONTEXT, reads: [], ...more };
  writes = [];
  said = [];
  return openPage(renderProjectPage(), `/dashboard/projects/${ID}`, hash);
};
const reload = () => openPage(renderProjectPage(), `/dashboard/projects/${ID}`);
const newView = (view: Json) => {
  server.view = view;
  return push({ type: 'view', view });
};
const last = () => writes[writes.length - 1];

afterEach(() => {
  close?.();
  close = undefined;
  (dom.document.body as unknown as { hidden: boolean }).hidden = false;
  dom.localStorage.clear();
});

describe('the project’s chat', () => {
  const post = (id: string, more: Json = {}) => ({ id, at: 1, by: 'project', text: `Post ${id}`, ...more });
  const mine = (id: string, more: Json = {}) =>
    post(id, { by: 'person', name: 'Kim', mine: true, state: 'answered', ...more });
  const chat = (posts: Json[], more: Json = {}) => {
    server.chat = { posts, more: false, ...more };
    return push({ type: 'chat', chat: server.chat });
  };
  /** Enter in the field, as <ui-composer> says it: it empties itself. */
  const say = async (text: string, files: unknown[] = []) => {
    $('#ch-composer').value = '';
    $('#ch-composer').dispatchEvent(new dom.CustomEvent('ui-submit', { detail: { text, files }, cancelable: true }));
    await flush();
  };
  const rows = () => texts('#ch-posts > li');
  const lines = () => texts('#ch-posts .ch-line');

  it('what is written goes to the project and to nothing else: there is no place to choose', async () => {
    await open(viewOf([task('1', 'running')]));
    expect(all('#pp-chat select')).toEqual([]);
    await say('Fix the login');
    expect(last()).toMatchObject({ method: 'POST', url: `/api/projects/${ID}/chat`, body: { text: 'Fix the login' } });
    expect(last().body.requestId).toMatch(/^[A-Za-z0-9_-]{8,64}$/);
  });

  it('it shows at once, and once when the server has it', async () => {
    await open();
    await say('Fix the login');
    expect(rows()).toEqual(['나Fix the login보내는 중']);
    const requestId = last().body.requestId;
    server.chat = { posts: [mine('u1', { text: 'Fix the login', requestId, state: 'running' })], more: false };
    await last().answer(200, { ok: true, post: 'u1' });
    expect(texts('#ch-posts .ch-say')).toEqual(['Fix the login']);
    expect(lines()).toEqual([]);
  });

  it('the project shows it before the answer to the sending comes, and that answer is lost: it is there, once', async () => {
    await open();
    await say('Fix the login');
    const { requestId } = last().body;
    await chat([mine('u1', { text: 'Fix the login', requestId, state: 'running' })]);
    expect(texts('#ch-posts .ch-say')).toEqual(['Fix the login']);
    await last().lose();
    expect(texts('#ch-posts .ch-say')).toEqual(['Fix the login']);
    expect(lines()).toEqual([]);
    expect(all('[data-act="chResend"]')).toEqual([]);
  });

  it('two go one after the other, in the order they were written', async () => {
    await open();
    await say('one');
    await say('two');
    expect(writes.map((write) => write.body.text)).toEqual(['one']);
    await writes[0].answer(200, { ok: true });
    expect(writes.map((write) => write.body.text)).toEqual(['one', 'two']);
  });

  it('no answer: 다시 보내기 is the same request; after a reload it goes again by itself', async () => {
    await open();
    await say('Fix the login');
    const first = last().body;
    await last().lose();
    expect(lines()[0]).toContain('보내지 못했습니다');
    $('[data-act="chResend"]').click();
    await flush();
    expect(last().body).toEqual(first);
    await last().lose();
    await reload();
    expect(writes).toHaveLength(3);
    expect(last().body).toEqual(first);
    server.chat = { posts: [mine('u1', { requestId: first.requestId })], more: false };
    await last().answer(200, { ok: true });
    await reload();
    expect(writes).toHaveLength(3);
  });

  it('a refusal gives the words back with what the server said, and the next one has a new id', async () => {
    await open();
    await say('Fix the login');
    const first = last().body.requestId;
    await last().answer(409, { error: '보관한 프로젝트입니다' });
    expect(rows()).toEqual([]);
    expect($('#ch-composer').value).toBe('Fix the login');
    expect($('#ch-note').textContent).toBe('보관한 프로젝트입니다');
    await say('Fix the login');
    expect(last().body.requestId).not.toBe(first);
  });

  it('a draft is there after a reload; words whose files are gone come back as one', async () => {
    await open();
    $('#ch-composer').value = 'half a thought';
    $('#ch-composer').dispatchEvent(new dom.CustomEvent('ui-input', { detail: { value: 'half a thought' } }));
    await reload();
    expect($('#ch-composer').value).toBe('half a thought');
    const { File } = globalThis as unknown as { File: new (parts: string[], name: string, init: object) => unknown };
    await say('look at this', [new File(['x'], 'a.txt', { type: 'text/plain' })]);
    await flush();
    expect(last().body.attachments).toEqual([{ name: 'a.txt', mimetype: 'text/plain', data: 'eA==' }]);
    await reload();
    expect($('#ch-composer').value).toBe('look at this');
    expect(writes).toHaveLength(1);
  });

  it('a task it gave work to shows under the post, as the board has it now, and opens beside the chat', async () => {
    await open(viewOf([task('1', 'running'), task('2', 'resting')]));
    await chat([
      post('a1', {
        tasks: [
          { taskId: '1', how: 'new' },
          { taskId: '2', how: 'again' },
          { threadKey: 'C0-9', how: 'new' },
          { taskId: 'gone', how: 'report' },
          { taskId: '1', how: 'approved' },
          { taskId: '2', how: 'held' },
          { taskId: '2', how: 'waiting' },
        ],
      }),
    ]);
    expect(texts('#ch-posts .ch-chip')).toEqual([
      '새 작업Task 1진행 중',
      '이어서Task 2쉬는 중',
      '새 작업시작하는 중',
      '승인 전달Task 1진행 중',
      '앞 병합 뒤 전달Task 2쉬는 중',
      '새 말에 답한 뒤 전달Task 2쉬는 중',
    ]);
    await newView(viewOf([task('1', 'answer', { note: 'question' }), task('2', 'resting')]));
    expect(texts('#ch-posts .ch-chip')[0]).toBe('새 작업Task 1질문');
    expect(all('#ch-posts .ch-line')).toEqual([]);
    $('#ch-posts .ch-chip').click();
    expect([shown('#ts-talk'), $('#ts-name').textContent]).toEqual([true, 'Task 1']);
    expect(shown('#ch-posts')).toBe(true);
  });

  it('the reply as it is written, with what it does; 멈추기 for whoever may', async () => {
    await open();
    const busy = { turn: 't-1', kind: 'person', at: 1, stops: true };
    await chat([mine('u1', { state: 'running' })], { busy });
    expect(lines()).toEqual(['생각하는 중 멈추기']);
    await push({ type: 'reply', reply: { text: '', doing: 'list_tasks' } });
    expect(lines()).toEqual(['작업을 찾는 중 멈추기']);
    await push({ type: 'reply', reply: { text: 'Half an' } });
    expect(texts('#ch-posts .ch-text')).toEqual(['Half an']);
    $('[data-act="chStop"]').click();
    expect(last()).toMatchObject({ url: `/api/projects/${ID}/chat/stop`, body: { turn: 't-1' } });
    await chat([mine('u1'), post('a1', { text: 'Half an', cut: 'stopped' })]);
    await push({ type: 'reply', reply: null });
    expect(texts('#ch-posts .ch-text')).toEqual(['Half an']);
    expect(lines()).toEqual(['여기서 멈췄습니다. 이미 작업에 시킨 일은 계속합니다']);
    await chat([mine('u1', { state: 'running' })], { busy: { ...busy, stops: false } });
    expect(all('[data-act="chStop"]')).toEqual([]);
  });

  it('one that failed is asked again; one behind another says that it waits its turn', async () => {
    await open();
    await chat([mine('u1', { state: 'running' }), mine('u2', { state: 'queued' })], {
      busy: { kind: 'person', at: 1 },
    });
    expect(lines()[0]).toBe('앞의 말에 답한 뒤 이어서 답합니다');
    await chat([mine('u1', { state: 'failed', error: 'llmux가 답하지 않습니다' })]);
    expect(lines()).toEqual(['llmux가 답하지 않습니다 다시 묻기']);
    await chat([mine('u1', { state: 'failed', holdsUp: true })]);
    expect(lines()[1]).toContain('다시 승인할 때까지');
    // Cut short it was answered, and can be asked again all the same.
    await chat([mine('u1', { state: 'answered', holdsUp: true })]);
    expect(lines()).toEqual([expect.stringMatching(/다시 승인할 때까지.*다시 묻기$/)]);
    // Someone else's is theirs to ask again: it is answered on their account.
    await chat([mine('u1', { state: 'failed', mine: undefined })]);
    expect(all('[data-act="chAgain"]')).toEqual([]);
    // One of an older file can no longer be asked again, nor its suggestion started: no button that would only refuse.
    const idea = { id: 's1', title: 'Paint', context: '', state: 'open' };
    await chat([mine('u1', { state: 'failed', old: true }), post('a1', { suggestions: [idea], old: true })]);
    expect(lines()).toEqual(['답하지 못했습니다']);
    expect(all('#ch-posts button')).toEqual([]);
    await chat([mine('u1', { state: 'failed' })]);
    $('[data-act="chAgain"]').click();
    expect(last()).toMatchObject({ url: `/api/projects/${ID}/chat/posts/u1/again` });
  });

  it('a suggestion starts on a press, and says that it did', async () => {
    const idea = { id: 's1', title: 'Paint <b>it</b>', context: 'Blue.', state: 'open' };
    await open(viewOf([task('1', 'running')]));
    await chat([post('a1', { suggestions: [idea] })]);
    expect(texts('.ch-idea strong')).toEqual(['Paint <b>it</b>']);
    $('[data-act="chStart"]').click();
    expect(last()).toMatchObject({ url: `/api/projects/${ID}/chat/suggestions/s1` });
    await chat([post('a1', { suggestions: [{ ...idea, state: 'started', started: { taskId: '1' } }] })]);
    expect(all('[data-act="chStart"]')).toEqual([]);
    expect(all('.ch-idea [data-act="chOpen"]')).toHaveLength(1);
  });

  it('older posts come above what is there and stay when the newest change', async () => {
    await open();
    await chat([post('a3'), post('a4')], { more: true });
    server.older = { posts: [post('a1'), post('a2')], more: false };
    $('#ch-more').click();
    await flush();
    expect(server.reads[server.reads.length - 1]).toBe(`/api/projects/${ID}/chat?before=a3`);
    expect(shown('#ch-more')).toBe(false);
    await chat([post('a3'), post('a4'), post('a5')], { more: true });
    expect(texts('.ch-text')).toEqual(['Post a1', 'Post a2', 'Post a3', 'Post a4', 'Post a5']);
    expect(shown('#ch-more')).toBe(false);
  });

  it('what people and the project wrote is text until the library draws it; a link to a task opens it here', async () => {
    await open(viewOf([task('1', 'running')]));
    const text = `<img src=x> [Task 1](/dashboard/projects/${ID}#task=1) and [a page](https://example.com/a) [bad](javascript:1)`;
    await chat([mine('u1', { text: '<b>bold</b>' }), post('a1', { text })]);
    expect(all('#ch-posts img, #ch-posts b, #ch-posts .ch-text a')).toEqual([]);
    page.chat.md = await import('@2lab.ai/ui/ai-answer' as string);
    page.paint();
    expect(all('#ch-posts img, #ch-posts b')).toEqual([]);
    expect(all('#ch-posts .ch-text a').map((a) => [a.getAttribute('href'), a.getAttribute('target')])).toEqual([
      ['#task=1', null],
      ['https://example.com/a', '_blank'],
    ]);
    $('#ch-posts .ch-text a').click();
    expect([shown('#ts-talk'), $('#ts-name').textContent]).toEqual([true, 'Task 1']);
  });

  it('nothing said yet: what the chat is for', async () => {
    await open();
    expect(shown('#ch-empty')).toBe(true);
    await say('hello');
    expect(shown('#ch-empty')).toBe(false);
  });
});

describe('the tasks', () => {
  it('five groups in order with counts, the empty ones away; what ended shows five until asked', async () => {
    const over = Array.from({ length: 7 }, (_, i) => task(`d${i}`, 'done'));
    await open(viewOf([...over, task('1', 'running'), task('2', 'answer', { note: 'question' }), task('3', 'review')]));
    const groups = () =>
      all('#pp-groups > section')
        .filter((group) => !group.hidden)
        .map((group) => group.querySelector('h2')?.textContent.trim());
    expect(groups()).toEqual(['내 답이 필요함 1', '검토할 것 1', '진행 중 1', '끝난 작업 7']);
    expect(all('#pg-done-rows > li')).toHaveLength(5);
    $('#pg-done-all').click();
    expect(all('#pg-done-rows > li')).toHaveLength(7);
    await newView(viewOf([task('1', 'done')]));
    expect(groups()).toEqual(['끝난 작업 1']);
    expect(shown('#pg-done-all')).toBe(false);
  });

  it('a title opens the card, else the conversation, else the thread, else nothing', async () => {
    const threadUrl = 'https://acme.slack.com/archives/C0PRIVATE/p1';
    await open(
      viewOf([
        task('1', 'running'),
        task('2', 'done', { sessionKey: undefined, conversationId: 'c-2', threadUrl }),
        task('3', 'done', { sessionKey: undefined, threadUrl }),
        task('4', 'done', { sessionKey: undefined }),
      ]),
    );
    expect(all('.pt-title').map((title) => title.getAttribute('href'))).toEqual([
      '/dashboard/U0OWNER?session=C0PRIVATE-1',
      '/conversations/c-2',
      threadUrl,
      null,
    ]);
  });

  it('a task that failed says why, as text; another task shows its result', async () => {
    const error = 'API Error: 529 <b>overloaded</b>';
    await open(
      viewOf([
        task('1', 'answer', { note: 'failed', error, result: 'Found the cause' }),
        task('2', 'answer', { note: 'failed', result: 'Found the cause' }),
        task('3', 'running', { error, result: 'Found the cause' }),
      ]),
    );
    expect(texts('.pt-say')).toEqual([error, 'Found the cause', 'Found the cause']);
    expect(attr('.pt-say', 'title')).toBe(error);
  });

  it('what people and tasks wrote is text, and only a web address becomes a link', async () => {
    const evil = '<img src=x onerror=alert(1)>"\'';
    const evilUrl = 'javascript:alert(1)';
    await open(
      viewOf(
        [
          task('1', 'running', {
            title: evil,
            result: evil,
            links: [
              { kind: 'pr', url: evilUrl, label: 'bad' },
              { kind: 'pr', url: 'https://example.com/pr/1', label: evil, state: 'open' },
            ],
            threadUrl: evilUrl,
          }),
          task('2', 'done', { title: evil, sessionKey: undefined, threadUrl: evilUrl }),
        ],
        { name: evil, goal: evil, instructions: evil },
        { projects: [{ id: evil, name: evil, counts: {}, lastActivityAt: 1 }] },
      ),
      memoryOf([item('a', { title: evil, body: evil, source: { taskId: '1' } })], {
        deleted: [item('b', { title: evil, deleted: true })],
        proposals: [
          { id: 'p', target: { itemId: 'a' }, action: 'replace', text: evil, reason: evil, taskId: '1', at: 1 },
        ],
      }),
    );
    $('[data-act="meEdit"]').click();
    expect(all('img')).toEqual([]);
    expect(all('[onerror]')).toEqual([]);
    expect(all('[href]').filter((link) => /^javascript/i.test(link.getAttribute('href') ?? ''))).toEqual([]);
    expect($('#pp-name').textContent).toBe(evil);
    expect(attr('.pt-title', 'title')).toBe(evil);
    expect($('.pt-say').textContent).toBe(evil);
    expect(texts('.pt-link')).toEqual([`PR ${evil} 열림`]);
    expect(attr('#mm-decision [data-f="title"]', 'value')).toBe(evil);
    // A browser drops the line break a textarea starts with.
    expect($('#mm-decision [data-f="body"]').value.trim()).toBe(evil);
    expect($('.ask-why').textContent).toBe(evil);
  });
});

it('what an earlier card of a thread saved in the memory leads to the thread’s row', async () => {
  await open(
    viewOf([{ ...task('2', 'running', { title: 'Coupons' }), earlier: ['1'] }]),
    memoryOf([
      item('a', { source: { taskId: '1' } }),
      item('b', { source: { taskId: '2' } }),
      item('c', { source: { taskId: '3' } }),
    ]),
  );
  expect(texts('.mi-from').map((text) => text.trim())).toEqual([
    expect.stringContaining('출처: Coupons'),
    expect.stringContaining('출처: Coupons'),
    expect.stringContaining('출처: 지난 작업'),
  ]);
});

describe('views that arrive while the person writes', () => {
  it('an open editor keeps its element, its text, the focus and the selection; the rows around it are drawn again', async () => {
    await open(viewOf([task('1', 'running')]), memoryOf([item('a'), item('b')]));
    $('[data-k="a"] [data-act="meEdit"]').click();
    const field = $('#mm-decision [data-f="body"]');
    field.value = 'My longer body';
    field.focus();
    field.setSelectionRange(3, 9);
    $('#ch-composer').value = 'half a thought';
    field.focus();

    server.memory = memoryOf([item('a', { title: 'Changed', rev: 2 }), item('b', { title: 'Changed too', rev: 2 })], {
      rev: 2,
    });
    await newView(viewOf([task('1', 'answer'), task('2', 'running')], {}, { memoryRev: 2 }));
    expect($('#mm-decision [data-f="body"]')).toBe(field);
    expect(field.value).toBe('My longer body');
    expect(dom.document.activeElement).toBe(field);
    expect(field.selectionStart).toBe(3);
    expect($('#ch-composer').value).toBe('half a thought');
    expect($('[data-k="b"] .mi-title').textContent).toBe('Changed too');
    expect(texts('#pg-answer-rows .pt-title')).toEqual(['Task 1']);
  });

  it('a row that did not change is not drawn again, and the memory is read again only when it changed', async () => {
    await open(viewOf([task('1', 'running')]));
    const row = $('[data-k="1"]');
    const title = $('.pt-title');
    const reads = () => server.reads.filter((url) => url.endsWith('/memory')).length;
    const before = reads();
    await newView(viewOf([task('2', 'running'), task('1', 'running')]));
    expect($('[data-k="1"]')).toBe(row);
    expect(title.isConnected).toBe(true);
    expect(reads()).toBe(before);
    await newView(viewOf([], {}, { memoryRev: 2 }));
    expect(reads()).toBe(before + 1);
  });

  it('gone: the page says so with the way to the list, and stops asking', async () => {
    await open();
    await push({ type: 'gone' });
    expect(shown('#pp')).toBe(false);
    expect(shown('#pj-gone')).toBe(true);
    expect($('#pj-gone a').getAttribute('href')).toBe('/dashboard/projects');
  });

  it('gone: no microphone goes on, and the card of the open task, which has one of its own, goes too', async () => {
    await open(viewOf([task('t1', 'resting')]), memoryOf(), {
      hash: '#task=t1',
      talks: { t1: { posts: [], ask: { kind: 'card', what: 'plan' } } },
      chat: { posts: [], more: false },
    });
    await flush();
    $('#ts-ask [data-act="tsCard"]').click();
    expect(all('#ts-body iframe')).toHaveLength(1);
    const cancelled: string[] = [];
    for (const id of ['ch', 'ts']) Object.assign($(`#${id}-composer`), { cancelRecording: () => cancelled.push(id) });
    await push({ type: 'gone' });
    expect(all('#ts-body iframe')).toEqual([]);
    expect(new Set(cancelled)).toEqual(new Set(['ch', 'ts']));
  });
});

describe('a save over something newer', () => {
  const latest = item('a', { body: 'Theirs', rev: 5 });
  async function conflict() {
    await open(viewOf(), memoryOf([item('a')]));
    $('[data-act="meEdit"]').click();
    $('#mm-decision [data-f="body"]').value = 'Mine';
    submit('#mm-decision .me');
    expect(last()).toMatchObject({ method: 'PATCH', body: { rev: 1, body: 'Mine' } });
    server.memory = memoryOf([latest]);
    await last().answer(409, { error: 'changed', reason: 'conflict', item: latest });
    expect($('#mm-decision [data-f="body"]').value).toBe('Mine');
    expect($('.pj-latest').textContent).toContain('Theirs');
  }

  it('내 내용으로 저장 sends it again with the latest revision', async () => {
    await conflict();
    $('[data-act="meMine"]').click();
    expect(last().body).toEqual({ rev: 5, body: 'Mine' });
    server.memory = memoryOf([item('a', { body: 'Mine', rev: 6 })]);
    await last().answer(200, { ok: true, item: item('a', { body: 'Mine', rev: 6 }) });
    expect(all('.me')).toEqual([]);
    expect($('.mi-body').textContent).toBe('Mine');
  });

  it('최신 내용 쓰기 puts the latest into the editor and sends nothing', async () => {
    await conflict();
    const sent = writes.length;
    $('[data-act="meTheirs"]').click();
    expect($('#mm-decision [data-f="body"]').value).toBe('Theirs');
    expect(writes).toHaveLength(sent);
    submit('#mm-decision .me'); // nothing was changed since: it just closes
    expect(writes).toHaveLength(sent);
    expect(all('.me')).toEqual([]);
  });

  it('a pin from elsewhere is no conflict for the text: it is saved on top', async () => {
    await open(viewOf(), memoryOf([item('a')]));
    $('[data-act="meEdit"]').click();
    $('#mm-decision [data-f="body"]').value = 'Mine';
    submit('#mm-decision .me');
    await last().answer(409, { error: 'changed', reason: 'conflict', item: item('a', { pinned: true, rev: 2 }) });
    expect(writes).toHaveLength(2);
    expect(last().body).toEqual({ rev: 2, body: 'Mine' });
  });

  it('the instructions: the same two ways, and what was masked is said', async () => {
    await open();
    $('#in-edit-btn').click();
    type('#in-f-instructions', 'Mine');
    submit('#in-form');
    expect(last()).toMatchObject({ method: 'PATCH', body: { rev: 1, patch: { instructions: 'Mine' } } });
    const project = { ...PROJECT, instructions: 'Theirs', rev: 4 };
    await last().answer(409, { error: 'changed', reason: 'conflict', project });
    expect($('#in-f-instructions').value).toBe('Mine');
    expect($('#in-note').textContent).toContain('Theirs');
    pressOn('[data-act="inMine"]');
    expect(last().body).toEqual({ rev: 4, patch: { instructions: 'Mine' } });
    // Refused after that: the button that was pressed is gone, and the focus stays in the form.
    await last().answer(500, { error: 'No luck' });
    expect(focused()).toBe('in-save');
    submit('#in-form');
    await last().answer(409, { error: 'changed', reason: 'conflict', project });
    $('[data-act="inMine"]').click();
    await last().answer(200, { ok: true, project: { ...project, instructions: 'Mine', rev: 5 }, redacted: true });
    expect(shown('#in-form')).toBe(false);
    expect($('#in-text').textContent).toBe('Mine');
    expect(said).toEqual([expect.objectContaining({ title: '비밀값으로 보이는 부분은 가리고 저장했습니다' })]);
  });

  it('최신 내용 쓰기 in the instructions takes only what changed there: what was written beside it stays', async () => {
    await open();
    $('#in-edit-btn').click();
    type('#in-f-goal', 'My goal');
    type('#in-f-instructions', 'My instructions');
    submit('#in-form');
    const project = { ...PROJECT, goal: 'Their goal', rev: 4 };
    await last().answer(409, { error: 'changed', reason: 'conflict', project });
    expect(texts('#in-note .pj-latest')).toEqual(['목표 Their goal']);
    $('[data-act="inTheirs"]').click();
    expect($('#in-f-goal').value).toBe('Their goal');
    expect($('#in-f-instructions').value).toBe('My instructions');
    submit('#in-form');
    expect(last().body).toEqual({ rev: 4, patch: { instructions: 'My instructions' } });
  });

  it('the notice over the instructions names only what someone changed there', async () => {
    await open();
    $('#in-edit-btn').click();
    type('#in-f-goal', 'My goal');
    type('#in-f-instructions', 'My instructions');
    submit('#in-form');
    const project = { ...PROJECT, instructions: 'Theirs', rev: 4 };
    await last().answer(409, { error: 'changed', reason: 'conflict', project });
    expect(texts('#in-note .pj-latest')).toEqual(['지침 Theirs']);
  });

  it('최신 내용 쓰기 in the settings takes only what changed there', async () => {
    await open();
    $('#pp-settings').click();
    await flush();
    type('#pf-name', 'My name');
    type('#pf-goal', 'My long goal');
    submit('#pf');
    await last().answer(409, {
      error: 'changed',
      reason: 'conflict',
      project: { ...PROJECT, name: 'Their name', model: 'haiku', rev: 4 },
    });
    expect(texts('#pf-note dt')).toEqual(['이름']);
    $('[data-act="pfTheirs"]').click();
    expect($('#pf-name').value).toBe('Their name');
    expect($('#pf-model').value).toBe('haiku');
    expect($('#pf-goal').value).toBe('My long goal');
    submit('#pf');
    expect(last().body).toEqual({ rev: 4, patch: { goal: 'My long goal' } });
  });

  it('최신 내용 쓰기 on an item takes only what changed there', async () => {
    await open(viewOf(), memoryOf([item('a')]));
    $('[data-act="meEdit"]').click();
    $('#mm-decision [data-f="title"]').value = 'My title';
    $('#mm-decision [data-f="body"]').value = 'My body';
    submit('#mm-decision .me');
    const theirs = item('a', { title: 'Their title', rev: 5 });
    await last().answer(409, { error: 'changed', reason: 'conflict', item: theirs });
    $('[data-act="meTheirs"]').click();
    expect($('#mm-decision [data-f="title"]').value).toBe('Their title');
    expect($('#mm-decision [data-f="body"]').value).toBe('My body');
    submit('#mm-decision .me');
    expect(last().body).toEqual({ rev: 5, body: 'My body' });
  });

  it('a full memory: the text stays in the editor and the longest items are listed', async () => {
    await open(viewOf(), memoryOf([item('a', { chars: 24 }), item('b', { chars: 1263 })]));
    expect(shown('#mm-tidy')).toBe(false);
    $('#mm-fact-add').click();
    $('#mm-fact [data-f="title"]').value = 'One more';
    submit('#mm-fact .me');
    expect(last()).toMatchObject({ method: 'POST', body: { kind: 'fact', title: 'One more', body: '' } });
    // The list comes above the editor and moves it down: only then is why it was refused brought into view.
    const listed: boolean[] = [];
    $('#mm-fact .me [aria-live]').scrollIntoView = () => listed.push(shown('#mm-tidy'));
    await last().answer(400, { error: 'The memory is full', reason: 'over-limit' });
    expect(listed).toEqual([true]);
    expect($('#mm-fact [data-f="title"]').value).toBe('One more');
    expect($('#mm-fact .me').textContent).toContain('The memory is full');
    // With what each takes of the limit, as the server counted it.
    expect(texts('.mm-tidy-row')).toEqual(['Title b1,263자', 'Title a24자']);
  });

  it('a proposal goes with the revision of what it changes', async () => {
    const proposal = { action: 'replace', text: 'New', taskId: '1', at: 1 };
    await open(
      viewOf([], { rev: 7 }),
      memoryOf([item('a', { rev: 3 })], {
        proposals: [
          { ...proposal, id: 'p1', target: 'instructions' },
          { ...proposal, id: 'p2', target: { itemId: 'a' } },
        ],
      }),
    );
    expect(texts('.ask-head strong')).toEqual(['지침', 'Title a']);
    const [accept] = all('[data-k="p1"] [data-act="mmAccept"]');
    const [refuse] = all('[data-k="p2"] [data-act="mmRefuse"]');
    accept.click();
    expect(last()).toMatchObject({ url: `/api/projects/${ID}/proposals/p1`, body: { accept: true, rev: 7 } });
    refuse.click();
    expect(last()).toMatchObject({ url: `/api/projects/${ID}/proposals/p2`, body: { accept: false, rev: 3 } });
  });

  it('a proposal shows what is there now for what it leaves alone', async () => {
    const proposal = { action: 'replace', target: { itemId: 'a' }, taskId: '1', at: 1 };
    await open(
      viewOf(),
      memoryOf([item('a', { title: 'Newer title', body: 'Newer body' })], {
        proposals: [
          { ...proposal, id: 'p1', title: 'Better title', text: 'Old body', sameBody: true },
          { ...proposal, id: 'p2', text: 'Better body' },
        ],
      }),
    );
    expect(texts('.ask-diff .is-next dd')).toEqual(['Better title Newer body', 'Newer title Better body']);
  });
});

describe('the keyboard goes on from where it pressed', () => {
  const proposal = (id: string) => ({ id, target: 'instructions', action: 'append', text: 'New', taskId: '1', at: 1 });

  it('a pin keeps its button, which takes no second press while the first is being saved', async () => {
    await open(viewOf(), memoryOf([item('a'), item('b')]));
    const button = pressOn('[data-k="a"] [data-act="mmPin"]');
    button.click();
    expect(writes).toHaveLength(1);
    server.memory = memoryOf([item('a', { pinned: true, rev: 2 }), item('b')]);
    await last().answer(200, { ok: true, item: item('a', { pinned: true, rev: 2 }) });
    expect(focused()).toBe('mmPin:a');
  });

  it('an answered proposal hands it to the next one, and the last one to the instructions', async () => {
    const proposals = ['p1', 'p2', 'p3'].map(proposal);
    await open(viewOf(), memoryOf([], { proposals }));
    pressOn('[data-k="p1"] [data-act="mmRefuse"]');
    server.memory = memoryOf([], { proposals: proposals.slice(1) });
    await last().answer(200, { ok: true });
    expect(focused()).toBe('no:p2');

    // A refusal by the server leaves it there.
    pressOn('[data-k="p2"] [data-act="mmAccept"]');
    await last().answer(409, { error: 'changed', reason: 'conflict' });
    expect(focused()).toBe('yes:p2');

    // The memory is read again later than the answer comes: the answered row is gone by then.
    pressOn('[data-k="p2"] [data-act="mmAccept"]');
    server.memory = memoryOf([], { proposals: proposals.slice(2) });
    await last().answer(200, { ok: true });
    expect(focused()).toBe('yes:p3');
    pressOn('[data-k="p3"] [data-act="mmAccept"]');
    server.memory = memoryOf([]);
    await last().answer(200, { ok: true });
    expect(focused()).toBe('in-edit-btn');
  });

  it('what is brought back: on its row', async () => {
    const earlier = [{ rev: 1, title: 'Old', body: 'Old', at: 1 }];
    const gone = item('b', { deleted: true, rev: 2, earlier });
    await open(viewOf(), memoryOf([item('a', { rev: 2, earlier })], { deleted: [gone] }));
    $('[data-act="mmOld"]').click();
    await flush();
    pressOn('[data-act="mmRestore"]');
    server.memory = memoryOf([item('a', { rev: 3, earlier })], { deleted: [gone] });
    await last().answer(200, { ok: true, item: item('a', { rev: 3, earlier }) });
    expect(focused()).toBe('mmOld:a');

    pressOn('[data-act="mmUndelete"]');
    server.memory = memoryOf([item('a', { rev: 3, earlier }), item('b', { rev: 3, earlier })]);
    await last().answer(200, { ok: true, item: item('b', { rev: 3, earlier }) });
    expect(focused()).toBe('mmOld:b');
  });

  it('a save that is refused keeps its button; an item saved as a new one goes to its list', async () => {
    await open(viewOf(), memoryOf([item('a')]));
    $('#in-edit-btn').click();
    type('#in-f-instructions', 'Mine');
    pressOn('#in-save');
    submit('#in-form');
    dropIfDisabled($('#in-save'));
    await last().answer(500, { error: 'No luck' });
    expect(focused()).toBe('in-save');

    $('[data-act="meEdit"]').click();
    $('#mm-decision [data-f="body"]').value = 'Mine';
    submit('#mm-decision .me');
    server.memory = memoryOf([]);
    await last().answer(404, { error: 'gone', reason: 'missing' });
    pressOn('[data-act="meAsNew"]');
    server.memory = memoryOf([item('c', { body: 'Mine' })]);
    await last().answer(200, { ok: true, item: item('c', { body: 'Mine' }) });
    expect(focused()).toBe('mm-decision-add');
  });

  it('a link in a row that is drawn again', async () => {
    const more = {
      threadUrl: 'https://acme.slack.com/archives/C0PRIVATE/p1',
      links: [{ kind: 'pr', url: 'https://example.com/pr/1', label: '#1' }],
    };
    const memory = (title: string, rev: number) =>
      memoryOf([item('a', { title, rev, source: { taskId: '1' } })], { rev });
    await open(viewOf([task('1', 'running', more)]), memory('One', 1));
    let n = 1;
    for (const [sel, text] of [
      ['.pt-link', 'PR #1'],
      ['.pt-foot > a:not(.pt-link)', 'Slack 스레드'],
      ['.mi-from a', 'Task 1'],
    ]) {
      const link = $(sel);
      link.focus();
      n += 1;
      server.memory = memory(`Title ${n}`, n);
      await newView(viewOf([task('1', 'running', { ...more, costUsd: n })], {}, { memoryRev: n }));
      expect(link.isConnected, text).toBe(false);
      expect(dom.document.activeElement.textContent.trim(), text).toBe(text);
    }
  });

  it('why a save was refused comes into view, for the button may be below what the person sees', async () => {
    await open();
    $('#in-edit-btn').click();
    type('#in-f-instructions', 'Mine');
    const note = $('#in-note');
    const seen: unknown[] = [];
    note.scrollIntoView = (options) => seen.push([note.textContent, options]);
    press('#in-f-instructions', 'Enter', { ctrlKey: true });
    expect(seen).toEqual([]);
    await last().answer(400, { error: 'No luck' });
    expect(seen).toEqual([['No luck', { block: 'nearest' }]]);
  });
});

describe('nothing written is dropped without asking', () => {
  it('a changed form asks on Esc, on 취소 and when the page is left; an untouched one just closes', async () => {
    await open();
    $('#pp-settings').click();
    await flush();
    expect(refused(dom.window, 'beforeunload')).toBe(false);
    refused($('#project-form'), 'cancel');
    expect($('#project-form').open).toBe(false);

    $('#pp-settings').click();
    await flush();
    type('#pf-goal', 'My long goal');
    expect(refused(dom.window, 'beforeunload')).toBe(true);
    expect(refused($('#project-form'), 'cancel')).toBe(true);
    expect($('#confirm').open).toBe(true);
    $('#confirm').close('cancel');
    await flush();
    expect($('#project-form').open).toBe(true);
    expect($('#pf-goal').value).toBe('My long goal');

    $('#project-form [data-act="pfClose"]').click();
    $('#confirm').close('ok');
    await flush();
    expect($('#project-form').open).toBe(false);
    expect(refused(dom.window, 'beforeunload')).toBe(false);
  });

  // A browser closes a dialog on the Esc after a refused one without asking the page, so the key itself is refused.
  it('Esc pressed again and again in a changed form never closes it without an answer', async () => {
    await open();
    $('#pp-settings').click();
    await flush();
    type('#pf-goal', 'My long goal');
    for (let i = 0; i < 3; i++) {
      expect(press('#pf-goal', 'Escape'), 'the browser does not close it').toBe(false);
      expect($('#confirm').open).toBe(true);
      $('#confirm').close('cancel');
      await flush();
    }
    // Nor the question over it, which it would close together with the form: there the key answers no.
    press('#pf-goal', 'Escape');
    expect(press('#confirm-cancel', 'Escape', { repeat: true }), 'the key is still held').toBe(false);
    expect($('#confirm').open).toBe(true);
    expect(press('#confirm-cancel', 'Escape')).toBe(false);
    await flush();
    expect($('#confirm').open).toBe(false);
    press('#pf-goal', 'Escape', { repeat: true });
    expect($('#confirm').open).toBe(false);
    expect($('#project-form').open).toBe(true);
    expect($('#pf-goal').value).toBe('My long goal');
    // An Esc that takes back a half typed syllable is not one for the form.
    expect(press('#pf-goal', 'Escape', { isComposing: true })).toBe(true);
    expect($('#confirm').open).toBe(false);
    expect($('#project-form').open).toBe(true);
  });

  it('a new project: what the page filled in by itself is nothing written, and a made one does not ask', async () => {
    server = {
      view: { projects: [] },
      memory: null,
      context: { ...CONTEXT, defaultChannelId: 'C0PRIVATE' },
      reads: [],
    };
    writes = [];
    said = [];
    await openPage(renderProjectsPage(), '/dashboard/projects');
    $('#pl-new').click();
    await flush();
    expect($('#pf-repo').value).toBe('acme/web');
    refused($('#project-form'), 'cancel');
    expect($('#project-form').open).toBe(false);

    $('#pl-new').click();
    await flush();
    type('#pf-name', 'Three');
    expect(refused(dom.window, 'beforeunload')).toBe(true);
    refused($('#project-form'), 'cancel');
    expect($('#confirm').open).toBe(true);
    $('#confirm').close('cancel');
    await flush();
    submit('#pf');
    await last().answer(200, { ok: true, project: { ...PROJECT, name: 'Three' } });
    expect($('#project-form').open).toBe(false);
    expect(refused(dom.window, 'beforeunload')).toBe(false);
  });

  it('the sign-in ran out: it is renewed in another tab, and what is open here can be saved then', async () => {
    await open();
    $('#in-edit-btn').click();
    type('#in-f-instructions', 'Mine');
    submit('#in-form');
    await last().answer(401, { error: 'Unauthorized' });
    expect($('#pj-trouble a').getAttribute('target')).toBe('_blank');
    expect($('#pj-trouble a').getAttribute('rel')).toBe('noopener');
    dom.document.dispatchEvent(new dom.Event('visibilitychange'));
    await flush();
    expect(all('#pj-trouble a')).toEqual([]);
    expect($('#in-f-instructions').value).toBe('Mine');
  });
});

describe('archiving, deleting, settings', () => {
  /** A row of the 더 보기 menu was chosen, as <ui-menu> says it. */
  const choose = (value: string) => {
    $('#pp-menu').dispatchEvent(new dom.CustomEvent('ui-select', { detail: { value, kind: 'item', checked: false } }));
    return flush();
  };
  it('an archived project: the way back and nothing to change', async () => {
    await open(viewOf([task('1', 'resting')], { status: 'archived' }), memoryOf([item('a')]));
    // Nobody can write here now, so nothing asks them to.
    expect(shown('#ch-empty')).toBe(false);
    expect($('#pp-banner').textContent).toContain('보관한 프로젝트입니다');
    for (const sel of ['#pp-settings', '#in-edit-btn', '#mm-decision-add', '#mm-fact-add'])
      expect(shown(sel), sel).toBe(false);
    // Spelled as the kit reads it: any other spelling opens the menu over the column beside it.
    expect($('#pp-menu').getAttribute('placement')).toBe('bottom-end');
    expect($('#pp-menu').data.items.map((row) => row.value)).toEqual(['ppDelete']);
    expect(all('.mi-acts')).toEqual([]);
    expect(($('#ch-composer').data as unknown as Json).disabled).toBe('보관한 프로젝트에는 말할 수 없습니다');
    $('[data-act="ppRevive"]').click();
    expect(last()).toMatchObject({ url: `/api/projects/${ID}/archive`, body: { archived: false } });
    await last().answer(200, { ok: true, project: { ...PROJECT, rev: 2 } });
    expect(($('#ch-composer').data as unknown as Json).disabled).toBe(false);
    expect($('#pp-menu').data.items.map((row) => row.value)).toEqual(['ppArchive', 'ppDelete']);
  });

  it('archiving asks first', async () => {
    await open();
    await choose('ppArchive');
    expect(writes).toEqual([]);
    $('#confirm').close('ok');
    await flush();
    expect(last()).toMatchObject({ url: `/api/projects/${ID}/archive`, body: { archived: true } });
  });

  it('delete is open only on the exact name', async () => {
    await open();
    await choose('ppDelete');
    expect($('#pp-del').open).toBe(true);
    for (const name of ['', 'Check', 'checkout', 'Checkout ']) {
      type('#pp-del-name', name);
      expect($('#pp-del-ok').disabled, name).toBe(true);
      submit('#pp-del-form');
    }
    expect(writes).toEqual([]);
    type('#pp-del-name', 'Checkout');
    expect($('#pp-del-ok').disabled).toBe(false);
    submit('#pp-del-form');
    expect(last()).toMatchObject({ method: 'DELETE', url: `/api/projects/${ID}`, body: { name: 'Checkout' } });
  });

  it('settings send what changed; a cleared default goes as null', async () => {
    await open(viewOf([], { model: 'opus', effort: 'low' }));
    $('#pp-settings').click();
    await flush();
    pick('#pf-model', '');
    submit('#pf');
    expect(last()).toMatchObject({ method: 'PATCH', body: { rev: 1, patch: { model: null } } });
    expect(Object.keys(last().body.patch as Json)).toEqual(['model']);
  });

  it('the chat’s own model and effort are set apart from those of the tasks (O19)', async () => {
    await open(viewOf([], { model: 'opus', effort: 'low' }));
    $('#pp-settings').click();
    await flush();
    pick('#pf-chat-model', 'haiku');
    pick('#pf-chat-effort', 'low');
    submit('#pf');
    expect(last()).toMatchObject({ method: 'PATCH', body: { rev: 1 } });
    expect(last().body.patch).toEqual({ chatModel: 'haiku', chatEffort: 'low' });
  });
});

describe('someone else’s project', () => {
  const ask = (requestId: string, more: Json = {}) => ({
    requestId,
    requesterId: 'U0LEE',
    requesterName: '<i>Lee</i>',
    count: 1,
    preview: '<b>Fix</b> the docs',
    createdAt: 1,
    expiresAt: 2,
    newTask: true,
    sessionKey: 'C0PRIVATE-9',
    ...more,
  });

  it('shows its work and who made it, and nothing to change it with', async () => {
    await open(guestView([task('1', 'running', { ownerName: 'Lee' }), task('2', 'answer')]));
    expect($('#pp-owner').textContent).toBe('만든 사람 Kim');
    expect(texts('#pg-running-rows .pt-title')).toEqual(['Task 1']);
    expect($('#pg-answer-l').textContent).toBe('답이 필요함');
    for (const sel of ['#pp-settings', '#pp-menu', '#pp-tab-context', '#pp-tab-people'])
      expect(shown(sel), sel).toBe(false);
    expect(server.reads.filter((url) => /memory|people/.test(url))).toEqual([]);
  });

  it('they are told before they write that its owner is asked, and after it that it waits', async () => {
    await open(guestView([task('1', 'running')]));
    expect(texts('#ch-about p')).toEqual([
      '프로젝트를 만든 Kim님에게 먼저 묻습니다. 허락하면 내 계정과 비용으로 답하고 작업을 시킵니다.',
    ]);
    const held = { id: 'u1', at: 1, by: 'person', text: 'Fix it', name: 'Lee', mine: true, state: 'held' };
    await push({ type: 'chat', chat: { posts: [held], more: false } });
    expect(texts('#ch-posts .ch-line')).toEqual(['Kim님의 허락을 기다립니다. 허락하면 답합니다']);
    expect(all('#ch-posts button')).toEqual([]);
  });

  it('what waits in the chat is answered under the words it is about, and not a second time elsewhere', async () => {
    const asks = [ask('r1', { posts: ['u1', 'u2'], count: 2, sessionKey: 'project-chat:prj_1' })];
    await open(viewOf([], {}, { asks }));
    const held = (id: string) => ({ id, at: 1, by: 'person', text: id, name: '<i>Lee</i>', state: 'held' });
    await push({ type: 'chat', chat: { posts: [held('u1'), held('u2')], more: false } });
    expect(all('#ch-posts i')).toEqual([]);
    expect(shown('#pa')).toBe(false);
    expect(all('#ch-posts .ch-ask')).toHaveLength(1);
    $('#ch-posts > li:last-child [data-decision="approve"]').click();
    expect(last()).toMatchObject({ url: `/api/projects/${ID}/asks/r1`, body: { decision: 'approve', revision: 2 } });
  });

  it('an admin is offered 관리자 모드, and in it instructs without asking', async () => {
    await open(
      guestView([], { can: { own: false, inside: false, instruct: false, manage: true, create: true } }),
      memoryOf(),
      {
        admin: true,
      },
    );
    $('#ch-about [data-act="peAdmin"]').click();
    expect(texts('#ch-about p')).toEqual([
      '관리자 모드라서 묻지 않고 바로 답합니다. 지시한 작업의 허락 목록에 내 이름이 올라갑니다.',
    ]);
  });

  it('what waits: the owner answers it on the page, and its sender sees that it waits', async () => {
    await open(
      viewOf(
        [task('1', 'running')],
        {},
        { asks: [ask('r1'), ask('r2', { newTask: false, sessionKey: 'C0PRIVATE-1', count: 2 })] },
      ),
    );
    expect(all('#pa-rows i:not([data-ui-icon]), #pa-rows b')).toEqual([]);
    expect(texts('#pa-rows .ask-head')).toEqual([
      '새 작업<i>Lee</i>님이 지시를 보냈습니다',
      'Task 1<i>Lee</i>님이 지시를 보냈습니다 (2건)',
    ]);
    $('[data-k="r2"] [data-decision="approve_project"]').click();
    expect(last()).toMatchObject({
      method: 'POST',
      url: `/api/projects/${ID}/asks/r2`,
      body: { decision: 'approve_project', revision: 2 },
    });
    await last().answer(200, { ok: true });
    expect(said).toEqual([expect.objectContaining({ title: '이 프로젝트에서 계속 지시하도록 허락했습니다' })]);

    await open(guestView([], { asks: [ask('r1', { mine: true })] }));
    expect(texts('#pa-rows .ask-head strong')).toEqual(['Kim님의 허락을 기다리는 내 지시']);
    expect(all('[data-act="peAnswer"]')).toEqual([]);
  });

  it('who may instruct: listed as text, taken back one by one, and someone let in', async () => {
    const people = [
      {
        userId: 'U0LEE',
        name: '<i>Lee</i>',
        whole: { byName: 'Kim', at: 1 },
        tasks: [{ taskId: '1', title: 'Task 1' }],
      },
    ];
    await open(viewOf([], {}, { people }), memoryOf(), { people: [{ id: 'U0PARK', name: 'Park' }] });
    expect(texts('.pe-name')).toEqual(['<i>Lee</i>']);
    all('[data-act="peTake"]')[1].click();
    expect(last()).toMatchObject({ method: 'DELETE', url: `/api/projects/${ID}/people/U0LEE`, body: { taskId: '1' } });
    await last().answer(200, { ok: true });
    all('[data-act="peTake"]')[0].click();
    expect(last().body).toEqual({});
    await last().answer(200, { ok: true });

    expect(Array.from($('#pe-who').options).map(({ value }) => value)).toEqual(['', 'U0PARK']);
    $('[data-act="peAdd"]').click(); // nobody picked
    expect(writes).toHaveLength(2);
    pick('#pe-who', 'U0PARK');
    $('[data-act="peAdd"]').click();
    expect(last()).toMatchObject({ method: 'POST', url: `/api/projects/${ID}/people`, body: { userId: 'U0PARK' } });
  });

  it('what the others see: work alone until its owner says more', async () => {
    await open();
    const picked = () => all('#pe-share input').filter((el) => (el as unknown as { checked: boolean }).checked);
    expect(picked().map(({ value }) => value)).toEqual(['work']);
    const input = $('#pe-share input[value="all"]') as unknown as { checked: boolean };
    input.checked = true;
    $('#pe-share input[value="all"]').dispatchEvent(new dom.Event('change', { bubbles: true }));
    expect(last()).toMatchObject({ url: `/api/projects/${ID}/share`, body: { share: 'all' } });
    await last().answer(200, { ok: true, project: { ...PROJECT, share: 'all', rev: 2 } });
    expect(picked().map(({ value }) => value)).toEqual(['all']);
  });
});

describe('the project’s cron jobs', () => {
  const cron = (id: string, more: Json = {}) => ({
    id,
    title: `Look ${id}`,
    prompt: `Look ${id}\nand say so`,
    rev: `r-${id}`,
    ownerName: 'Kim',
    mine: true,
    expression: '0 0 1 * *',
    mode: 'fastlane',
    channel: 'C0PRIVATE',
    nextRunAt: 1,
    runs: [],
    ...more,
  });
  const theirs = (id: string, more: Json = {}) =>
    cron(id, { mine: undefined, ownerName: 'Lee', waits: true, nextRunAt: null, ...more });
  const act = (name: string, id: string) => $(`[data-act="${name}"][data-id="${id}"]`);

  it('adds one: the project’s channel, a schedule in the person’s own time, once', async () => {
    await open();
    expect(shown('#cr-none')).toBe(true);
    $('#cr-add').click();
    await flush();
    expect($('#cr-form').open).toBe(true);
    expect($('#cr-channel').value).toBe('C0PRIVATE');
    submit('#cr-in');
    expect(writes).toEqual([]);
    expect($('#cr-note').textContent).toContain('시킬 일을 적어 주세요');
    type('#cr-prompt', '  Look again  ');
    pick('#cr-kind', 'hourly');
    expect([shown('#cr-minute-in'), shown('#cr-time-in'), shown('#cr-day-in')]).toEqual([true, false, false]);
    $('#cr-minute').value = '15';
    submit('#cr-in');
    submit('#cr-in');
    expect(writes).toHaveLength(1);
    expect(last()).toMatchObject({
      method: 'POST',
      url: `/api/projects/${ID}/crons`,
      body: {
        prompt: 'Look again',
        expression: expect.stringMatching(/^\d+ \* \* \* \*$/),
        channel: 'C0PRIVATE',
        mode: 'fastlane',
      },
    });
    await last().answer(400, { error: '고를 수 없는 채널입니다' });
    expect($('#cr-note').textContent).toContain('고를 수 없는 채널입니다');
    submit('#cr-in');
    await last().answer(200, { ok: true, waits: false });
    expect($('#cr-form').open).toBe(false);
    expect(said.map((toast) => toast.title)).toContain('크론잡을 더했습니다');
  });

  it('a row says when, how and what came of it; its words are text', async () => {
    const runs = [
      { at: 1, status: 'failed', taskId: 't1', why: '<b>away</b>' },
      { at: 0, status: 'skipped' },
    ];
    await open(viewOf([task('t1', 'done')], {}, { crons: [cron('j1', { title: '<i>x</i>', runs })] }));
    expect($('#pp-tab-crons-n').textContent).toBe('1');
    expect($('#cr-rows').querySelector('i, b')).toBe(null);
    const row = $('#cr-rows').textContent;
    for (const part of ['<i>x</i>', 'cron 0 0 1 * * (UTC)', '다음 실행', '매번 새 작업', '#acme-web', '<b>away</b>']) {
      expect(row).toContain(part);
    }
    expect(texts('.cr-run')).toEqual(['실패', '실행 안 함']);
    expect(all('.cr-run a')).toHaveLength(1);
  });

  it('changed: only what changed goes, and closing it half written asks', async () => {
    await open(viewOf([], {}, { crons: [cron('j1')] }));
    act('crEdit', 'j1').click();
    await flush();
    expect($('#cr-prompt').value).toBe('Look j1\nand say so');
    expect([$('#cr-kind').value, $('#cr-custom').value]).toEqual(['custom', '0 0 1 * *']);
    type('#cr-prompt', 'Other words');
    press('#cr-form', 'Escape');
    await flush();
    expect($('#cr-form').open).toBe(true);
    submit('#cr-in');
    expect(last()).toMatchObject({
      method: 'PATCH',
      url: `/api/projects/${ID}/crons/j1`,
      body: { prompt: 'Other words' },
    });
  });

  it('someone else’s that waits: its owner reads all of it and answers for those words', async () => {
    await open(viewOf([], {}, { crons: [theirs('j1'), cron('j2')] }));
    // The count is what waits for an answer.
    expect($('#pp-tab-crons-n').textContent).toBe('1');
    expect(attr('#pp-tab-crons-n', 'data-tone')).toBe('wait');
    expect($('.pa-say').textContent).toBe('Look j1\nand say so');
    expect(all('[data-act="crRun"]')).toHaveLength(1);
    act('crAllow', 'j1').click();
    expect(last()).toMatchObject({
      method: 'POST',
      url: `/api/projects/${ID}/crons/j1/let-in`,
      body: { rev: 'r-j1', whole: false },
    });
    await last().answer(200, { ok: true });
    act('crAllowWhole', 'j1').click();
    expect(last().body).toEqual({ rev: 'r-j1', whole: true });
  });

  it('someone who may not instruct is told before and after that it waits, and answers nothing', async () => {
    await open(
      guestView([], { crons: [cron('j1', { waits: true, nextRunAt: null }), theirs('j2', { prompt: undefined })] }),
    );
    expect(all('[data-act="crAllow"], [data-act="crAllowWhole"], [data-act="crRun"]')).toEqual([]);
    expect(all('[data-act="crDelete"]')).toHaveLength(1);
    $('#cr-add').click();
    await flush();
    expect($('#cr-about').textContent).toContain('Kim님이 허락한 뒤부터');
    type('#cr-prompt', 'Look again');
    pick('#cr-channel', 'C0OPEN');
    submit('#cr-in');
    await last().answer(200, { ok: true, waits: true });
    expect(said[said.length - 1].title).toBe('Kim님의 허락을 기다립니다');
  });
});

describe('a task beside the chat', () => {
  const card = `/dashboard/U0OWNER?session=C0PRIVATE-t1`;
  const click = (sel: string, init: object = {}) => {
    const { MouseEvent } = globalThis as unknown as { MouseEvent: new (type: string, init: object) => object };
    return $(sel).dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, ...init }));
  };
  const reading = () => $('#pp').classList.contains('is-reading');

  const said = (id: string, more: Json = {}) => ({ id, at: 1, by: 'task', text: `Answer ${id}`, ...more });
  const asked = (id: string, more: Json = {}) =>
    said(id, { by: 'person', name: 'Kim', mine: true, text: `Words ${id}`, ...more });
  const posts = () => texts('#ts-posts > li');
  const write = async (text: string, files: unknown[] = []) => {
    $('#ts-composer').value = '';
    $('#ts-composer').dispatchEvent(new dom.CustomEvent('ui-submit', { detail: { text, files }, cancelable: true }));
    await flush();
  };
  const taskReads = () => server.reads.filter((url) => url.includes('/tasks/')).map((url) => url.split('/tasks/')[1]);
  /** One task, open, with this conversation. */
  const openOne = async (talk: Json, row: Json = {}) => {
    await open(viewOf([task('t1', 'running', row)]), memoryOf(), { hash: '#task=t1', talks: { t1: talk } });
  };

  it('a microphone that writes into a field is off as soon as that field is not seen', async () => {
    const mic = () => page as unknown as { hear(id: string): void; hears(): string | null };
    const write = (words: string) => {
      ($('#ts-composer') as unknown as { value: string }).value = words;
    };
    await openOne({ posts: [asked('a')] });
    write('so far');
    mic().hear('ts');
    $('#ts-card').click();
    expect(mic().hears()).toBeNull();
    expect($('#ts-composer').value).toBe('so far');
    const win = dom.window as unknown as { matchMedia: (query: string) => object };
    const asks = vi.spyOn(win, 'matchMedia');
    asks.mockImplementation((query) => ({ matches: query.includes('max-width'), addEventListener: () => {} }));
    try {
      await open(viewOf([task('t1', 'running')]));
      mic().hear('ch');
      click('#pp-tab-tasks');
      expect(mic().hears()).toBeNull();
      click('#pp-tab-chat');
      mic().hear('ch');
      click('#pp-tab-chat');
      expect(mic().hears()).toBe('ch');
    } finally {
      asks.mockRestore();
    }
  });

  it('a note is this person’s own word when it was spoken on this page, and not when it was attached', async () => {
    await openOne({ posts: [] });
    const { spoken } = page as unknown as { spoken(file: object): boolean };
    const file = () => ({ name: 'voice-20270101-120000.m4a', lastModified: Date.now() + 5 });
    const [made, attached] = [file(), file()];
    for (const detail of [{ state: 'start' }, { state: 'stop', file: made }]) {
      $('#ch-composer').dispatchEvent(new dom.CustomEvent('ui-record', { bubbles: true, detail }));
    }
    // By the file itself: a name and a time anybody can give.
    expect([spoken(made), spoken(attached)]).toEqual([true, false]);
  });

  it('is drawn at the press by the page itself: its name, its field and what was read before; no other page is loaded', async () => {
    await open(viewOf([task('t1', 'running'), task('t2', 'resting')]), memoryOf(), {
      talks: { t1: { posts: [asked('a'), said('b')], working: true, stops: true } },
    });
    // What the page does when it has nothing else to do.
    await Promise.all(idle.map((run) => run()));
    expect(taskReads()).toEqual(['t1', 't2']);
    expect(click('.pt-title')).toBe(false);
    // Nothing was waited for since the press.
    expect([reading(), shown('#ts-talk'), $('#ts-name').textContent]).toEqual([true, true, 'Task t1']);
    expect(posts()).toEqual(['KimWords a', '작업Answer b', '일하는 중']);
    expect(($('#ts-composer') as unknown as { data: Json }).data.disabled).toBe(false);
    expect(shown('#ts-stop')).toBe(true);
    expect(all('iframe')).toEqual([]);
    expect(shown('#ch-posts')).toBe(true);
    expect(told[told.length - 1]).toEqual({ type: 'task', task: 't1' });
    $('#ts-back').click();
    expect(reading()).toBe(false);
    expect(focused()).toBe('task:t1');
    expect(told[told.length - 1]).toEqual({ type: 'task', task: '' });
  });

  it('nothing was read before: what the row knows shows with the field, and the pointer has it read ahead', async () => {
    await open(viewOf([task('t1', 'resting')]), memoryOf(), { talks: { t1: { posts: [said('b')] } } });
    $('.pt-title').dispatchEvent(new dom.Event('pointerover', { bubbles: true }));
    expect(taskReads()).toEqual(['t1']);
    click('.pt-title');
    expect([shown('#ts-loading'), $('#ts-name').textContent]).toEqual([true, 'Task t1']);
    await flush();
    expect([shown('#ts-loading'), posts()]).toEqual([false, ['작업Answer b']]);
  });

  it('only what is new is read when the server says there is something; an answer grows in its place', async () => {
    await openOne({ posts: [asked('a'), said('b', { live: true, text: 'Half' })], working: true });
    expect(posts()).toEqual(['KimWords a', '작업Half', '일하는 중']);
    server.talks = { t1: { posts: [asked('a'), said('b', { text: 'Half and whole' }), asked('c')] } };
    server.reads = [];
    await push({ type: 'task', task: 'other' });
    expect(taskReads()).toEqual([]);
    await push({ type: 'task', task: 't1' });
    expect(taskReads()).toEqual(['t1?from=a&out=0']);
    expect(posts()).toEqual(['KimWords a', '작업Half and whole', 'KimWords c']);
  });

  it('older posts come above and stay there when something new arrives', async () => {
    const many = ['a', 'b', 'c', 'd', 'e'].map((id) => said(id));
    await openOne({ posts: many });
    expect(posts()).toHaveLength(3);
    $('#ts-more').click();
    await flush();
    expect(posts()).toHaveLength(5);
    expect(shown('#ts-more')).toBe(false);
    server.talks = { t1: { posts: [...many, asked('f')] } };
    await push({ type: 'task', task: 't1' });
    expect(posts()).toHaveLength(6);
  });

  it('what is written goes to that task at once, under one number however often it is sent, and is there once', async () => {
    await openOne({ posts: [said('b')] });
    await write('Go on');
    expect(posts()).toEqual(['작업Answer b', '나Go on보내는 중']);
    const { url, body } = last();
    expect(url).toBe('/api/dashboard/session/C0PRIVATE-t1/command');
    expect(body).toMatchObject({ message: 'Go on', clientRef: body.requestId, task: 't1' });
    await last().lose();
    expect(posts()[1]).toContain('보내지 못했습니다');
    $('[data-act="tsResend"]').click();
    await flush();
    expect(last().body).toEqual(body);
    server.talks = { t1: { posts: [said('b'), asked('c', { text: 'Go on', ref: body.requestId })], working: true } };
    await last().answer(200, { ok: true });
    expect(posts()).toEqual(['작업Answer b', 'KimGo on', '일하는 중']);
  });

  it('a refusal gives the words back; what waits for the project’s owner, or for the turn that runs, says so', async () => {
    await openOne({ posts: [] });
    await write('Go on');
    await last().answer(409, { error: '보관한 프로젝트입니다' });
    expect([$('#ts-composer').value, $('#ts-note').textContent]).toEqual(['Go on', '보관한 프로젝트입니다']);
    await write('Go on');
    await last().answer(200, { ok: true, pendingApproval: true });
    expect(posts().pop()).toContain('Kim님의 허락을 기다립니다');
    await write('And then');
    const ref = last().body.requestId;
    server.talks = { t1: { posts: [], working: true, waiting: [{ ref, text: 'And then' }] } };
    await last().answer(200, { ok: true });
    expect(posts().filter((post) => post.includes('And then'))).toEqual(['And then하던 일이 끝나면 이어서 합니다']);
  });

  it('each task keeps what is written to it, also over a reload', async () => {
    await open(viewOf([task('t1', 'running'), task('t2', 'resting')]));
    click('.pt-title[data-task="t1"]');
    $('#ts-composer').value = 'for the first';
    $('#ts-composer').dispatchEvent(new dom.CustomEvent('ui-input', { detail: { value: 'for the first' } }));
    $('#ts-back').click();
    click('.pt-title[data-task="t2"]');
    expect($('#ts-composer').value).toBe('');
    $('#ts-back').click();
    click('.pt-title[data-task="t1"]');
    expect($('#ts-composer').value).toBe('for the first');
    await flush();
    await reload();
    // Read ahead of the press, it still is.
    await Promise.all(idle.map((run) => run()));
    click('.pt-title[data-task="t1"]');
    expect($('#ts-composer').value).toBe('for the first');
    await flush();
  });

  it('words that were on their way at a reload are not sent again by themselves', async () => {
    await openOne({ posts: [] });
    await write('Go on');
    const { body } = last();
    await reload();
    click('.pt-title');
    await flush();
    expect(writes).toHaveLength(1);
    expect(posts().pop()).toContain('보냈는지 확인하지 못했습니다');
    $('[data-act="tsResend"]').click();
    await flush();
    expect(last().body).toEqual(body);
    // It had arrived.
    server.talks = { t1: { posts: [asked('a', { text: 'Go on', ref: body.requestId })] } };
    await reload();
    await Promise.all(idle.map((run) => run()));
    click('.pt-title');
    await flush();
    expect(posts()).toEqual(['KimGo on']);
  });

  it('a request stands in the chat with the buttons of its task, and is answered there', async () => {
    const choices = [
      { id: '1', label: 'Yes' },
      { id: '2', label: 'No' },
    ];
    const question = (text: string) => ({ type: 'user_choice', question: text, choices });
    const ask = (id: string, text: string) => ({
      taskId: id,
      sessionKey: `C0PRIVATE-${id}`,
      ask: { kind: 'question', question: question(text), seen: `q-${id}` },
    });
    const permit = {
      taskId: 't3',
      sessionKey: 'C0PRIVATE-t3',
      ask: { kind: 'permission', approvalId: 'approval_1', tool: 'Bash', mine: true, advice: 'approve' },
    };
    await open(viewOf([task('t1', 'answer'), task('t2', 'answer'), task('t3', 'answer')]), memoryOf(), {
      chat: { posts: [], more: false, requests: [ask('t1', 'Merge it?'), ask('t2', 'Deploy it?'), permit] },
    });
    await flush();
    expect(texts('#ch-asks h3')).toEqual(['Merge it?', 'Deploy it?', 'Bash 실행을 승인할까요?']);
    expect($('#ch-asks pre').textContent).toBe('rm -r build');
    // Each button answers the request it stands in.
    $('[data-asks="t2"] .ts-choice[data-id="2"]').click();
    expect(last()).toMatchObject({
      url: '/api/dashboard/session/C0PRIVATE-t2/answer-choice',
      body: { choiceId: '2', label: 'No', question: 'Deploy it?', seen: 'q-t2' },
    });
    const own = $('[data-asks="t1"] [data-own="one"]');
    own.value = 'after the tests';
    own.dispatchEvent(new dom.Event('input', { bubbles: true }));
    $('[data-asks="t1"] .pj-actions [data-act="tsChoose"]').click();
    expect(last()).toMatchObject({
      url: '/api/dashboard/session/C0PRIVATE-t1/answer-choice',
      body: { label: 'after the tests' },
    });
    $('[data-asks="t3"] [data-decision="approve"]').click();
    await flush();
    expect(last()).toMatchObject({
      url: '/api/dashboard/session/C0PRIVATE-t3/permission',
      body: { approvalId: 'approval_1', decision: 'approve' },
    });
    // Answered, it goes; what is typed for another one stays.
    server.chat = { posts: [], more: false, requests: [ask('t1', 'Merge it?')] };
    await last().answer(200, { ok: true });
    expect(texts('#ch-asks h3')).toEqual(['Merge it?']);
    expect($('[data-asks="t1"] [data-own="one"]').value).toBe('after the tests');
    await push({ type: 'chat', chat: { posts: [], more: false } });
    expect(shown('#ch-asks')).toBe(false);
  });

  it('a plan is started and a goal is given up in the chat itself, by the numbers that were on the screen', async () => {
    const plan = { kind: 'card', what: 'plan', revision: 3, about: 'Paint the door', may: true };
    const goal = {
      kind: 'card',
      what: 'goal',
      goalId: 'g1',
      decisionId: 'd1',
      about: 'Ship it',
      why: 'No tests yet',
      may: true,
    };
    const byHand = { kind: 'card', what: 'user-action' };
    const request = (taskId: string, ask: object) => ({ taskId, sessionKey: `C0PRIVATE-${taskId}`, ask });
    await open(viewOf([task('t1', 'answer'), task('t2', 'answer'), task('t3', 'answer')]), memoryOf(), {
      chat: { posts: [], more: false, requests: [request('t1', plan), request('t2', goal), request('t3', byHand)] },
    });
    await flush();
    expect(texts('#ch-asks h3').slice(0, 2)).toEqual(['이 계획대로 시작할까요?', '목표를 계속할까요?']);
    expect($('[data-asks="t1"]').textContent).toContain('Paint the door');
    expect($('[data-asks="t2"]').textContent).toContain('No tests yet');
    expect(attr('[data-asks="t1"] p a', 'href')).toBe('/dashboard/plan/C0PRIVATE-t1');
    expect(all('#ch-asks [data-act="tsCard"]')).toHaveLength(1);
    $('[data-asks="t1"] [data-decision="start"]').click();
    expect(last()).toMatchObject({
      url: '/api/dashboard/session/C0PRIVATE-t1/plan',
      body: { decision: 'start', revision: 3 },
    });
    $('[data-asks="t2"] [data-decision="cancel"]').click();
    expect(last()).toMatchObject({
      url: '/api/dashboard/session/C0PRIVATE-t2/goal-decision',
      body: { goalId: 'g1', decisionId: 'd1', decision: 'cancel' },
    });
  });

  it('another plan of the same task is another request: nothing of the one before stays in its row', async () => {
    const plan = (revision: number) => ({
      taskId: 't1',
      sessionKey: 'C0PRIVATE-t1',
      ask: { kind: 'card', what: 'plan', revision, about: `Plan ${revision}`, may: true },
    });
    await open(viewOf([task('t1', 'answer')]), memoryOf(), {
      chat: { posts: [], more: false, requests: [plan(1)] },
    });
    await flush();
    const start = () => $('[data-asks="t1"] [data-decision="start"]');
    start().focus();
    const before = start();
    await push({ type: 'chat', chat: { posts: [], more: false, requests: [plan(2)] } });
    expect(start()).not.toBe(before);
    expect(dom.document.activeElement).not.toBe(start());
  });

  it('a recording stops when its field goes out of sight or shuts', async () => {
    await open(viewOf([task('t1', 'running')]), memoryOf(), { hash: '#task=t1', talks: { t1: { posts: [] } } });
    const record = (id: string, state: string) =>
      $(id).dispatchEvent(new dom.CustomEvent('ui-record', { bubbles: true, detail: { state } }));
    const cancels = ['#ts-composer', '#ch-composer'].map((id) => {
      const cancel = vi.fn(() => record(id, 'stop'));
      Object.assign($(id), { cancelRecording: cancel });
      return cancel;
    });
    // The card covers the task's field.
    record('#ts-composer', 'start');
    $('#ts-card').click();
    expect(cancels.map((cancel) => cancel.mock.calls.length)).toEqual([1, 0]);
    record('#ch-composer', 'start');
    await newView(viewOf([task('t1', 'running')], { status: 'archived' }));
    expect(cancels.map((cancel) => cancel.mock.calls.length)).toEqual([1, 1]);
  });

  it('a request that is answered hands the focus to no other request’s button', async () => {
    const permit = (id: string) => ({
      taskId: id,
      sessionKey: `C0PRIVATE-${id}`,
      ask: { kind: 'permission', approvalId: `approval_${id}`, tool: 'Bash', mine: true, advice: 'approve' },
    });
    await open(viewOf([task('t1', 'answer'), task('t2', 'answer')]), memoryOf(), {
      chat: { posts: [], more: false, requests: [permit('t1'), permit('t2')] },
    });
    await flush();
    const yes = (id: string) => $(`[data-asks="${id}"] [data-decision="approve"]`);
    yes('t1').focus();
    expect(dom.document.activeElement).toBe(yes('t1'));
    await push({ type: 'chat', chat: { posts: [], more: false, requests: [permit('t2')] } });
    expect(yes('t2')).toBeTruthy();
    expect(dom.document.activeElement).toBe($('#ch-scroll'));
  });

  it('what it did and what it offers: a yes and a no for who may, and nothing to press once it is over', async () => {
    const act = (id: string, over: Json) => ({
      id,
      act: 'close',
      name: '작업 종료',
      tasks: [{ taskId: 't1', title: 'Paint <b>' }],
      because: 'It is over.',
      state: 'done',
      ...over,
    });
    const chat = (state: Json) => ({
      more: false,
      posts: [
        {
          id: 'a1',
          at: 1,
          by: 'project',
          text: '',
          acts: [
            act('x-1', { said: { words: '종료해', at: 1 } }),
            act('x-2', {
              act: 'take_in',
              name: '프로젝트에 추가',
              tasks: [{ title: 'One' }, { title: 'Two' }],
              ...state,
            }),
          ],
        },
      ],
    });
    await open(viewOf([task('t1', 'running')]), memoryOf(), { chat: chat({ state: 'open', may: true }) });
    await flush();
    expect(texts('.ch-act strong')).toEqual(['작업 종료', '2개 작업을 프로젝트에 추가할까요?']);
    expect(texts('.ch-act-why')).toEqual(['시킨 말: “종료해”', 'It is over.']);
    expect(texts('.ch-act-tasks li')).toEqual(['Paint <b>', 'One', 'Two']);
    expect(texts('.ch-act-btns button')).toEqual(['추가하기', '안 함']);
    $('[data-fk="yes:x-2"]').click();
    expect(last()).toMatchObject({ url: '/api/projects/prj_1/chat/acts/x-2', body: { yes: true } });
    await last().answer(409, { error: 'busy' });
    $('[data-fk="no:x-2"]').click();
    expect(last().body).toEqual({ yes: false });
    server.chat = chat({ state: 'declined' });
    await last().answer(200, { ok: true });
    await flush();
    expect(all('.ch-act-btns')).toEqual([]);
    expect(texts('.ch-act').join()).toContain('하지 않기로 했습니다');
  });

  it('what they may say next stands in grey, and Tab writes it into the empty field', async () => {
    const chat = { more: false, posts: [{ id: 'a1', at: 1, by: 'project', text: 'Done.' }], next: '머지하고 배포해' };
    await open(viewOf([]), memoryOf(), { chat });
    await flush();
    const box = $('#ch-composer') as El & { data: { placeholder?: string } };
    expect(box.data.placeholder).toBe('머지하고 배포해');
    const area = dom.document as unknown as { createElement(name: string): El };
    const field = area.createElement('textarea');
    (box as unknown as { appendChild(el: El): void }).appendChild(field);
    const tab = (init: object = {}) =>
      !field.dispatchEvent(
        new dom.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true, composed: true, ...init }),
      );
    // Back is back, and what is written is theirs.
    expect(tab({ shiftKey: true })).toBe(false);
    box.value = 'mine';
    expect(tab()).toBe(false);
    expect(box.value).toBe('mine');
    box.value = '';
    expect(tab()).toBe(true);
    expect(box.value).toBe('머지하고 배포해');
    expect(writes.filter(({ method }) => method === 'POST')).toEqual([]);
    // While it answers there is none.
    box.value = '';
    await push({ type: 'chat', chat: { ...chat, busy: { turn: 't', kind: 'person', at: 1 } } });
    expect(box.data.placeholder).not.toBe('머지하고 배포해');
    // Nor in a field that nobody may write in any more.
    await push({ type: 'chat', chat });
    expect(box.data.placeholder).toBe('머지하고 배포해');
    await push({ type: 'view', view: viewOf([], { status: 'archived' }) });
    expect(tab()).toBe(false);
    expect(box.value).toBe('');
  });

  it('a task is switched between the models it can take, and one that waits for the conversation to shrink says so', async () => {
    const own = { nickname: 'claude-own-1', model: 'claude-own-1', label: 'Own' };
    await open(viewOf([task('t1', 'resting')]), memoryOf(), {
      hash: '#task=t1',
      talks: { t1: { posts: [asked('a')], model: 'opus', effort: 'high', switches: true } },
      context: { ...CONTEXT, models: [own, ...CONTEXT.models] },
    });
    await flush();
    const names = (id: string) => ($(id) as unknown as { data: { models: Json[] } }).data.models.map(({ id: n }) => n);
    expect(names('#ch-picker')).toEqual(['claude-own-1', 'opus', 'haiku']);
    expect(names('#ts-picker')).toEqual(['opus', 'haiku']);
    $('#ts-picker').dispatchEvent(
      new dom.CustomEvent('ui-change', { cancelable: true, detail: { changed: 'model', model: 'haiku' } }),
    );
    expect(last()).toMatchObject({ body: { model: 'haiku' } });
    await last().answer(200, { ok: true, result: { status: 'compacting', nickname: 'haiku' } });
    await flush();
    expect(toasts()).toContain('대화를 압축한 뒤 모델을 바꿉니다');
  });

  it('what is written right after another model was picked goes once that is saved, in both fields', async () => {
    await open(viewOf([task('t1', 'resting')]), memoryOf(), {
      hash: '#task=t1',
      talks: { t1: { posts: [asked('a')], model: 'opus', effort: 'high', switches: true } },
      chat: { posts: [], more: false },
    });
    await flush();
    $('#ts-picker').dispatchEvent(
      new dom.CustomEvent('ui-change', { cancelable: true, detail: { changed: 'model', model: 'haiku' } }),
    );
    const saving = last();
    expect(saving.body).toEqual({ model: 'haiku' });
    await write('Go on');
    expect(last()).toBe(saving);
    await saving.answer(200, { ok: true, result: { status: 'ok' } });
    await flush();
    expect(last()).toMatchObject({ body: { message: 'Go on' } });
  });

  it('two picks go one after the other, to the task that was open, and what is written waits for both', async () => {
    await open(viewOf([task('t1', 'resting')]), memoryOf(), {
      hash: '#task=t1',
      talks: { t1: { posts: [asked('a')], model: 'opus', effort: 'high', switches: true } },
      chat: { posts: [], more: false },
    });
    await flush();
    const pick = (detail: Json) =>
      $('#ts-picker').dispatchEvent(new dom.CustomEvent('ui-change', { cancelable: true, detail }));
    pick({ changed: 'model', model: 'haiku' });
    const first = last();
    pick({ changed: 'effort', effort: 'low' });
    await write('Go on');
    expect(last()).toBe(first);
    await first.answer(200, { ok: true, result: { status: 'ok' } });
    await flush();
    const second = last();
    expect(second).toMatchObject({ url: first.url.replace(/model$/, 'effort'), body: { effort: 'low' } });
    await second.answer(200, { ok: true, result: { status: 'ok' } });
    await flush();
    expect(last()).toMatchObject({ body: { message: 'Go on' } });
  });

  it('a pick that waits is not for another task that has the thread by then', async () => {
    const one = task('t1', 'resting');
    await open(viewOf([one]), memoryOf(), {
      hash: '#task=t1',
      talks: { t1: { posts: [asked('a')], model: 'opus', effort: 'high', switches: true } },
      chat: { posts: [], more: false },
    });
    await flush();
    const pick = (detail: Json) =>
      $('#ts-picker').dispatchEvent(new dom.CustomEvent('ui-change', { cancelable: true, detail }));
    pick({ changed: 'model', model: 'haiku' });
    const first = last();
    pick({ changed: 'effort', effort: 'low' });
    await newView(viewOf([{ ...task('t2', 'resting'), sessionKey: one.sessionKey, earlier: ['t1'] }]));
    await first.answer(200, { ok: true, result: { status: 'ok' } });
    await flush();
    expect(last()).toBe(first);
  });

  it('the chat’s model and effort are changed at the field, by the project’s owner', async () => {
    await open(viewOf([]), memoryOf(), { chat: { posts: [], more: false } });
    await flush();
    const picker = $('#ch-picker') as El & { data: { value: Json; models: Json[]; disabled?: string } };
    expect(picker.hidden).toBe(false);
    expect(picker.data.disabled).toBeUndefined();
    const nickname = picker.data.models[0].id;
    picker.dispatchEvent(
      new dom.CustomEvent('ui-change', { cancelable: true, detail: { changed: 'model', model: nickname } }),
    );
    await flush();
    expect(last()).toMatchObject({
      method: 'PATCH',
      url: '/api/projects/prj_1',
      body: { patch: { chatModel: nickname } },
    });
    expect(picker.data.value.model).toBe(nickname);
  });

  it('a picture in the chat opens large, and nothing goes to the field before something is marked', async () => {
    const file = { id: 'f-1', name: 'shot.png', mimetype: 'image/png', size: 1 };
    const chat = {
      more: false,
      posts: [{ id: 'u1', at: 1, by: 'person', text: '', state: 'answered', files: [file] }],
    };
    await open(viewOf([]), memoryOf(), { chat });
    await flush();
    $('.ch-picture').click();
    expect($('#im-img').getAttribute('src')).toBe('/api/projects/prj_1/chat/files/f-1');
    expect($('#im-put').disabled).toBe(true);
  });

  it('what the project answered by itself is one quiet line that opens, and results are under the post', async () => {
    const decided = (what: string, more: Json = {}) => ({
      taskId: 't1',
      kind: 'question',
      what,
      answer: 'blue',
      because: 'The logo is blue.',
      at: 1,
      state: 'done',
      ...more,
    });
    const post = (id: string, more: Json) => ({ id, at: 1, by: 'project', text: '', ...more });
    const chat = {
      more: false,
      posts: [
        post('a1', { decided: [decided('Colour?')] }),
        post('a2', {
          decided: [decided('Bash', { kind: 'permission', answer: 'approve', said: { words: '배포해', at: 1 } })],
        }),
        post('a3', {
          text: 'Done.',
          results: [
            { taskId: 't1', kind: 'pr', title: 'The fix', url: 'https://github.com/o/r/pull/1', state: 'merged' },
            { taskId: 't1', kind: 'image', title: 'Shot', artifact: { id: 'f 1', conversationId: 'c1' } },
            { taskId: 't1', kind: 'link', title: 'Bad', url: 'javascript:alert(1)' },
          ],
        }),
      ],
    };
    await open(viewOf([task('t1', 'running')]), memoryOf(), { chat });
    await flush();
    expect(all('#ch-posts > li')).toHaveLength(2);
    expect(texts('.ch-decided summary')).toEqual(['작업의 요청 2건을 대신 처리했습니다']);
    expect(texts('.ch-decided li')).toEqual([
      'Task t1Colour?질문에 답했습니다: blueThe logo is blue.',
      'Task t1Bash실행을 승인했습니다시킨 말: “배포해”',
    ]);
    expect(texts('.ch-made')).toEqual(['PRThe fix병합됨', '그림Shot']);
    expect($('.ch-made img').getAttribute('src')).toBe('/api/dashboard/session/c1/artifacts/f%201/content');
  });

  it('a question is answered with a press, and a form only when it is whole', async () => {
    const choices = [
      { id: '1', label: 'Both', description: 'at once' },
      { id: '2', label: 'One' },
    ];
    const question = { type: 'user_choice', question: 'Which?', choices, recommendedChoiceId: '1' };
    await openOne({ posts: [said('b')], ask: { kind: 'question', question, seen: 'q-1' } });
    expect(texts('#ts-ask button.ts-choice')).toEqual(['Both 추천at once', 'One']);
    $('#ts-ask .ts-choice[data-id="2"]').click();
    expect(last()).toMatchObject({
      url: '/api/dashboard/session/C0PRIVATE-t1/answer-choice',
      body: { choiceId: '2', label: 'One', question: 'Which?', seen: 'q-1' },
    });
    // One's own words are an answer too, also those that would be a command in the field below.
    await openOne({ posts: [], ask: { kind: 'question', question, seen: 'q-1' } });
    const own = $('#ts-ask [data-own="one"]');
    own.value = 'help';
    own.dispatchEvent(new dom.Event('input', { bubbles: true }));
    $('#ts-ask [data-fk="ask-one"]').click();
    expect(last().body).toMatchObject({ choiceId: '직접입력', label: 'help' });
    const form = { type: 'user_choices', question: '', questions: [{ id: 'q1', question: 'Which?', choices }] };
    await openOne({ posts: [], ask: { kind: 'question', question: form } });
    $('[data-act="tsChooseAll"]').click();
    expect(writes).toEqual([]);
    ($('#ts-ask input[value="1"]') as unknown as { checked: boolean }).checked = true;
    $('[data-act="tsChooseAll"]').click();
    expect(last()).toMatchObject({
      url: '/api/dashboard/session/C0PRIVATE-t1/answer-multi-choice',
      body: { selections: { q1: { choiceId: '1', label: 'Both' } } },
    });
  });

  it('a permission: whoever it is for reads what would run before they can say yes; someone else only that it waits', async () => {
    const permission = { kind: 'permission', approvalId: 'approval_1', tool: 'Bash' };
    await openOne({ posts: [], ask: { ...permission, name: 'Lee' } });
    expect($('#ts-ask').textContent).toContain('Lee님만 답할 수 있습니다');
    expect(all('[data-act="tsPermit"]')).toEqual([]);
    await open(viewOf([task('t1', 'answer')]), memoryOf(), {
      hash: '#task=t1',
      talks: { t1: { posts: [], ask: { ...permission, mine: true } } },
    });
    expect(server.reads).toContain('/api/dashboard/session/C0PRIVATE-t1/permission/approval_1');
    expect($('#ts-ask pre').textContent).toBe('rm -r build');
    $('[data-decision="approve"]').click();
    expect(last()).toMatchObject({
      url: '/api/dashboard/session/C0PRIVATE-t1/permission',
      body: { approvalId: 'approval_1', decision: 'approve' },
    });
  });

  it('one that waits in line has nothing to read yet; it is read once it has started', async () => {
    const waits = task('line:C0PRIVATE-1.1', 'waiting', { sessionKey: undefined, threadKey: 'C0PRIVATE-1.1' });
    await open(viewOf([waits]), memoryOf(), { hash: `#task=${encodeURIComponent('line:C0PRIVATE-1.1')}` });
    expect([taskReads(), $('#ts-trouble').textContent]).toEqual([[], '']);
    expect(told.every(({ task: named }) => named === '')).toBe(true);
    await newView(viewOf([{ ...waits, sessionKey: 'C0PRIVATE-1.1', threadKey: undefined }]));
    expect(taskReads()).toHaveLength(1);
    // Its place in line had a number of its own: the page goes on with the one it has now.
    await open(viewOf([waits]), memoryOf(), { hash: `#task=${encodeURIComponent('line:C0PRIVATE-1.1')}` });
    // It has left the line, and its card is not there yet.
    await newView(viewOf([]));
    await newView(viewOf([task('t9', 'running', { sessionKey: 'C0PRIVATE-1.1' })]));
    expect([$('#ts-name').textContent, taskReads()]).toEqual(['Task t9', ['t9']]);
  });

  it('what is chosen for one task is not chosen for the next that asks the same', async () => {
    const choices = [{ id: '1', label: 'Yes' }];
    const question = { type: 'user_choices', questions: [{ id: 'q1', question: 'Go on?', choices }] };
    const talk = { posts: [], ask: { kind: 'question', question, seen: 'q-1' } };
    await open(viewOf([task('t1', 'answer'), task('t2', 'answer')]), memoryOf(), { talks: { t1: talk, t2: talk } });
    click('.pt-title[data-task="t1"]');
    await flush();
    ($('#ts-ask input[value="1"]') as unknown as { checked: boolean }).checked = true;
    $('#ts-back').click();
    click('.pt-title[data-task="t2"]');
    await flush();
    $('[data-act="tsChooseAll"]').click();
    expect(writes).toEqual([]);
  });

  it('a rollback took posts out: the page has the newest anew, not what it kept', async () => {
    await openOne({ posts: [asked('a'), said('b'), asked('c'), said('d')] });
    expect(posts()).toHaveLength(3);
    server.talks = { t1: { posts: [asked('a'), asked('e')], out: 3 } };
    await push({ type: 'task', task: 't1' });
    expect(posts()).toEqual(['KimWords a', 'KimWords e']);
  });

  it('a socket that is back has the task read: what was said meanwhile was told to nobody', async () => {
    await openOne({ posts: [said('b', { live: true, text: 'Half' })], working: true });
    server.talks = { t1: { posts: [said('b', { text: 'Whole' })] } };
    await connected();
    expect(posts()).toEqual(['작업Whole']);
  });

  it('news that cannot be read leaves what is there, and says so', async () => {
    await openOne({ posts: [said('b')] });
    const talks = server.talks;
    server.talks = {
      get t1(): Json {
        throw new Error('no answer');
      },
    };
    await push({ type: 'task', task: 't1' });
    expect([posts(), $('#ts-trouble').textContent]).toEqual([
      ['작업Answer b'],
      expect.stringContaining('새 소식을 읽지'),
    ]);
    server.talks = talks;
    $('[data-act="tsAgain"]').click();
    await flush();
    expect($('#ts-trouble').textContent).toBe('');
  });

  it('an answer that broke off on its way is not taken for a yes', async () => {
    await openOne({ posts: [] });
    await write('Go on');
    await last().answer(200, {});
    expect(posts().pop()).toContain('다시 보내기');
  });

  it('a next step is of the last answer: with something newer on its way it is gone', async () => {
    await openOne({ posts: [said('b', { next: [{ label: 'Merge it', command: 'Merge' }] })] });
    expect(all('[data-act="tsNext"]')).toHaveLength(1);
    await write('Wait, change the title first');
    expect(all('[data-act="tsNext"]')).toEqual([]);
  });

  it('a next step goes once, however often it is pressed', async () => {
    const next = [{ label: 'Merge it', command: 'Merge the pull request', recommended: true }];
    await openOne({ posts: [said('b', { next })] });
    const button = $('[data-act="tsNext"]');
    button.click();
    button.click();
    await flush();
    expect(writes.map(({ body }) => [body.message, body.after])).toEqual([['Merge the pull request', 'b']]);
    expect(all('[data-act="tsNext"]')).toEqual([]);
    // It was refused: every step can be chosen again.
    await last().answer(409, { error: 'full' });
    expect(all('[data-act="tsNext"]')).toHaveLength(1);
  });

  it('a next step that was refused is not put into what is being written', async () => {
    await openOne({ posts: [said('b', { next: [{ label: 'Merge it', command: 'Merge the pull request' }] })] });
    $('[data-act="tsNext"]').click();
    await flush();
    type('#ts-composer', 'And the title');
    await last().answer(409, { error: 'something newer' });
    expect($('#ts-composer').value).toBe('And the title');
    expect($('#ts-note').textContent).toContain('something newer');
    expect(posts().join()).not.toContain('Merge the pull request');
  });

  it('one that was refused by a person can be written again', async () => {
    await openOne({ posts: [said('b', { next: [{ label: 'Merge it', command: 'Merge the pull request' }] })] });
    $('[data-act="tsNext"]').click();
    await flush();
    const ref = last().body.requestId;
    await last().answer(200, { ok: true, pendingApproval: true });
    server.talks = { t1: { posts: [said('b'), said('c')], held: [{ ref, state: 'refused' }] } };
    await push({ type: 'task', task: 't1' });
    $('[data-act="tsRewrite"]').click();
    expect($('#ts-composer').value).toBe('Merge the pull request');
  });

  it('a token that is refused twice leaves the send as it was, to go again under its number', async () => {
    await openOne({ posts: [] });
    await write('Go on');
    await last().lose();
    $('[data-act="tsResend"]').click();
    await flush();
    await last().answer(403, { error: 'Invalid CSRF token' });
    // It tries once more by itself, with a new token.
    expect(writes).toHaveLength(3);
    await last().answer(403, { error: 'Invalid CSRF token' });
    expect($('#ts-composer').value).toBe('');
    const before = writes.length;
    $('[data-act="tsResend"]').click();
    await flush();
    expect(writes).toHaveLength(before + 1);
    const { requestId, clientRef, message } = writes[0].body;
    expect(last().body).toMatchObject({ requestId, clientRef, message });
  });

  it('what the browser has no room for stays in this window, however often the task is left', async () => {
    await open(viewOf([task('t1', 'running'), task('t2', 'running')]), memoryOf(), {
      talks: { t1: { posts: [] }, t2: { posts: [] } },
    });
    click('.pt-title[data-task="t1"]');
    await flush();
    const composer = $('#ts-composer');
    composer.value = 'short';
    composer.dispatchEvent(new dom.CustomEvent('ui-input', { detail: { value: 'short' } }));
    const roomAgain = fullStorage();
    composer.value = 'short and more';
    composer.dispatchEvent(new dom.CustomEvent('ui-input', { detail: { value: 'short and more' } }));
    for (const id of ['t2', 't1', 't2', 't1']) {
      click(`.pt-title[data-task="${id}"]`);
      await flush();
    }
    roomAgain();
    expect($('#ts-composer').value).toBe('short and more');
  });

  it('a field that was left open does not win over what another window has added since', async () => {
    await open(viewOf([task('t1', 'running'), task('t2', 'running')]), memoryOf(), {
      talks: { t1: { posts: [] }, t2: { posts: [] } },
    });
    click('.pt-title[data-task="t1"]');
    await flush();
    $('#ts-composer').value = 'first';
    $('#ts-composer').dispatchEvent(new dom.CustomEvent('ui-input', { detail: { value: 'first' } }));
    const key = `soma-project-task:U0OWNER:${ID}:t1`;
    localStorage.setItem(key, JSON.stringify({ text: 'first and second', sending: [], again: null }));
    for (const id of ['t2', 't1']) {
      click(`.pt-title[data-task="${id}"]`);
      await flush();
    }
    expect($('#ts-composer').value).toBe('first and second');
  });

  it('a task that is opened again shows what another window has written there since', async () => {
    await open(viewOf([task('t1', 'running'), task('t2', 'running')]), memoryOf(), {
      talks: { t1: { posts: [] }, t2: { posts: [] } },
    });
    for (const id of ['t1', 't2']) {
      click(`.pt-title[data-task="${id}"]`);
      await flush();
    }
    const key = `soma-project-task:U0OWNER:${ID}:t1`;
    localStorage.setItem(key, JSON.stringify({ text: 'from there', sending: [], again: null }));
    click('.pt-title[data-task="t1"]');
    await flush();
    expect($('#ts-composer').value).toBe('from there');
  });

  it('a next step that goes again after a reload is still of the answer it was offered by', async () => {
    await openOne({ posts: [said('b', { next: [{ label: 'Merge it', command: 'Merge' }] })] });
    $('[data-act="tsNext"]').click();
    await flush();
    await last().lose();
    server.talks = { t1: { posts: [said('b'), said('c')] } };
    await reload();
    click('.pt-title');
    await flush();
    $('[data-act="tsResend"]').click();
    await flush();
    expect(writes).toHaveLength(2);
    expect(last().body).toMatchObject({ message: 'Merge', after: 'b', requestId: writes[0].body.requestId });
  });

  it('a next step of an answer that others have gone past is not taken', async () => {
    await openOne({ posts: [said('b', { next: [{ label: 'Merge it', command: 'Merge' }] })] });
    server.talks = { t1: { posts: [said('b'), asked('c')], working: true } };
    $('[data-act="tsNext"]').click();
    await flush();
    expect(writes).toEqual([]);
    expect(posts()).toContain('KimWords c');
  });

  it('nothing goes out before it is known whose it is, and what was kept is not written over by then', async () => {
    await openOne({ posts: [] });
    $('#ts-composer').value = 'a long draft';
    $('#ts-composer').dispatchEvent(new dom.CustomEvent('ui-input', { detail: { value: 'a long draft' } }));
    let known = () => {};
    server.meLater = new Promise<void>((resolve) => (known = resolve));
    await reload();
    click('.pt-title');
    await flush();
    expect($('#ts-composer').value).toBe('');
    await write('Go on');
    expect(writes).toEqual([]);
    $('#ts-composer').value = 'and more';
    known();
    await flush();
    expect(last().body).toMatchObject({ message: 'Go on', by: 'U0OWNER' });
    expect($('#ts-composer').value).toBe('a long draft\n\nand more');
  });

  it('who it is was not known when it was written: it goes when somebody who is known presses', async () => {
    await open(viewOf([task('t1', 'running')]), memoryOf(), { meGone: true, talks: { t1: { posts: [] } } });
    click('.pt-title');
    await flush();
    server.meGone = false;
    server.me = 'U0OTHER';
    await write('Go on');
    await flush();
    expect(writes).toEqual([]);
    expect(posts().pop()).toMatch(/누구로 로그인했는지.*다시 보내기/);
    $('[data-act="tsResend"]').click();
    await flush();
    expect(last().body).toMatchObject({ message: 'Go on', by: 'U0OTHER' });
  });

  it('one that was let in and answered while the page was closed is over', async () => {
    await openOne({ posts: [] });
    await write('help');
    const ref = last().body.requestId;
    await last().answer(200, { ok: true, pendingApproval: true });
    server.talks = { t1: { posts: [], held: [{ ref, state: 'answered' }] } };
    await reload();
    // Read ahead of the press.
    for (const run of idle.splice(0)) await run();
    await flush();
    click('.pt-title');
    expect(posts().join()).not.toContain('help');
    await flush();
    expect(Object.values(localStorage).join()).not.toContain('help');
  });

  it('a refusal takes nothing from what another window has written since', async () => {
    await open(viewOf([task('t1', 'running'), task('t2', 'running')]), memoryOf(), {
      talks: { t1: { posts: [] }, t2: { posts: [] } },
    });
    click('.pt-title[data-task="t1"]');
    await flush();
    await write('Go on');
    const refused = last();
    click('.pt-title[data-task="t2"]');
    await flush();
    const key = Object.keys(localStorage).find((each) => /^soma-project-task:.*:t1$/.test(each)) as string;
    localStorage.setItem(
      key,
      JSON.stringify({ ...JSON.parse(localStorage.getItem(key) as string), text: 'from there' }),
    );
    await refused.answer(409, { error: 'full' });
    expect(JSON.parse(localStorage.getItem(key) as string)).toMatchObject({ text: 'Go on\n\nfrom there', sending: [] });
    click('.pt-title[data-task="t1"]');
    await flush();
    expect($('#ts-composer').value).toBe('Go on\n\nfrom there');
  });

  it('a refusal in the task that is open shows what another window has written, and the next letter keeps it', async () => {
    await openOne({ posts: [] });
    await write('Go on');
    const key = Object.keys(localStorage).find((each) => /^soma-project-task:.*:t1$/.test(each)) as string;
    const kept = JSON.parse(localStorage.getItem(key) as string);
    localStorage.setItem(key, JSON.stringify({ ...kept, text: 'from there' }));
    await last().answer(409, { error: 'full' });
    const composer = $('#ts-composer');
    expect(composer.value).toBe('Go on\n\nfrom there');
    composer.value += '!';
    composer.dispatchEvent(new dom.CustomEvent('ui-input', { detail: { value: composer.value } }));
    expect(JSON.parse(localStorage.getItem(key) as string).text).toBe('Go on\n\nfrom there!');
  });

  it('words that are written anew by hand are not mixed with what another window has written', async () => {
    await openOne({ posts: [] });
    await write('Go on');
    const ref = last().body.clientRef;
    await last().answer(200, { ok: true, pendingApproval: true });
    server.talks = { t1: { posts: [], held: [{ ref, state: 'refused' }] } };
    await reload();
    click('.pt-title');
    await flush();
    const key = Object.keys(localStorage).find((each) => /^soma-project-task:.*:t1$/.test(each)) as string;
    const kept = JSON.parse(localStorage.getItem(key) as string);
    localStorage.setItem(key, JSON.stringify({ ...kept, text: 'from there' }));
    $('[data-act="tsRewrite"]').click();
    await flush();
    expect($('#ts-composer').value).toBe('Go on');
  });

  it('what another window makes of the words a refusal gave back is what the task shows', async () => {
    await open(viewOf([task('t1', 'running'), task('t2', 'running')]), memoryOf(), {
      talks: { t1: { posts: [] }, t2: { posts: [] } },
    });
    click('.pt-title[data-task="t1"]');
    await flush();
    await write('Go on');
    const refused = last();
    click('.pt-title[data-task="t2"]');
    await flush();
    await refused.answer(409, { error: 'full' });
    const key = Object.keys(localStorage).find((each) => /^soma-project-task:.*:t1$/.test(each)) as string;
    const kept = JSON.parse(localStorage.getItem(key) as string);
    localStorage.setItem(key, JSON.stringify({ ...kept, text: 'Go on, but slowly' }));
    click('.pt-title[data-task="t1"]');
    await flush();
    expect($('#ts-composer').value).toBe('Go on, but slowly');
  });

  it('one that had arrived further back than what is shown here is over', async () => {
    await openOne({ posts: [said('z')] });
    await write('Go on');
    await last().answer(200, { ok: true, recorded: true });
    expect(posts().join()).not.toContain('Go on');
  });

  it('a refusal the browser has no room to note loses nothing at a reload', async () => {
    await openOne({ posts: [] });
    await write('Go on');
    const roomAgain = fullStorage();
    await last().answer(409, { error: 'full' });
    roomAgain();
    await reload();
    click('.pt-title');
    await flush();
    expect(posts().pop()).toContain('Go on');
  });

  it('a command that was let in is over: its answer is in the thread', async () => {
    await openOne({ posts: [] });
    await write('goal auto');
    const ref = last().body.requestId;
    await last().answer(200, { ok: true, pendingApproval: true });
    server.talks = { t1: { posts: [], held: [{ ref, state: 'answered' }] } };
    await push({ type: 'task', task: 't1' });
    expect(posts().join()).not.toContain('goal auto');
  });

  it('what the task stopped before it had says so under it', async () => {
    await openOne({ posts: [asked('a', { mine: true, undelivered: true, text: 'Fix it' })] });
    expect(posts().pop()).toContain('받기 전에 멈췄습니다');
    $('[data-act="tsAnew"]').click();
    expect($('#ts-composer').value).toBe('Fix it');
  });

  it.each([
    ['many', ['A', 'B', 'C', 'D', 'E'].map((label) => ({ id: label, label })), {}],
    ['long', ['Merge it into the main branch', 'Wait'].map((label) => ({ id: label, label })), {}],
    ['said to be reversible', ['Merge', 'Wait'].map((label) => ({ id: label, label })), { reversible: true }],
  ])('choices that are %s are picked first and sent with a second press', async (_name, choices, more) => {
    const question = { type: 'user_choice', question: 'Which?', choices, ...more };
    await openOne({ posts: [], ask: { kind: 'question', question, seen: 'q-1' } });
    expect(all('#ts-ask button.ts-choice')).toEqual([]);
    ($('#ts-ask input[type="radio"]') as unknown as { checked: boolean }).checked = true;
    expect(writes).toEqual([]);
    $('#ts-ask [data-act="tsChoose"]').click();
    expect(last().body).toMatchObject({ choiceId: choices[0].id });
  });

  it('what one person wrote in the project’s chat is not sent, or shown, for the next who signs in there', async () => {
    await open();
    $('#ch-composer').dispatchEvent(new dom.CustomEvent('ui-submit', { detail: { text: 'From Kim', files: [] } }));
    await flush();
    $('#ch-composer').value = 'a draft of Kim’s';
    $('#ch-composer').dispatchEvent(new dom.CustomEvent('ui-input', { detail: { value: 'x' } }));
    writes = [];
    server.me = 'U0OTHER';
    await reload();
    expect([writes, $('#ch-composer').value || '']).toEqual([[], '']);
    server.me = 'U0OWNER';
    await reload();
    expect(last().body.text).toBe('From Kim');
    expect($('#ch-composer').value).toBe('a draft of Kim’s');
  });

  it('a window with an empty field takes nothing of the chat’s that another one has kept', async () => {
    await open();
    const key = `soma-project-chat:U0OWNER:${ID}`;
    localStorage.setItem(key, JSON.stringify({ text: 'written there', sending: [] }));
    await push({ type: 'chat', chat: { posts: [], more: false } });
    expect(JSON.parse(localStorage.getItem(key) as string).text).toBe('written there');
  });

  it('the project says whose page it is when the sign-in does not, and when it is somebody else’s by now', async () => {
    await open({ ...viewOf(), me: 'U0OWNER' }, memoryOf(), { meGone: true });
    $('#ch-composer').value = 'mine';
    $('#ch-composer').dispatchEvent(new dom.CustomEvent('ui-input', { detail: { value: 'mine' } }));
    expect(localStorage.getItem(`soma-project-chat:U0OWNER:${ID}`)).toContain('mine');
    await newView({ ...viewOf(), me: 'U0OTHER' });
    expect(steps).toContain('reload');
    // Told not to leave, it shows nothing of the first one's.
    expect((dom.document.body as unknown as { hidden: boolean }).hidden).toBe(true);
    expect(Object.keys(localStorage).join()).not.toContain('U0OTHER');
  });

  it('words from before they were kept for each person are shown and sent only when somebody asks for them', async () => {
    const old = `soma-project-chat:${ID}`;
    const words = { text: 'a draft', sending: [{ id: 'pj-0a', text: 'never arrived', at: 1, files: 0 }] };
    localStorage.setItem(old, JSON.stringify(words));
    await open();
    expect([writes, $('#ch-composer').value || '']).toEqual([[], '']);
    expect($('#ch-about').textContent).toContain('전에 쓰다 만 글이 있습니다');
    expect($('#ch-about').textContent).not.toContain('a draft');
    // A browser that is full keeps no second copy: the one that is there stays.
    const roomAgain = fullStorage();
    $('[data-act="chOldTake"]').click();
    roomAgain();
    expect(localStorage.getItem(old)).not.toBeNull();
    $('#ch-composer').value = '';
    $('[data-act="chOldTake"]').click();
    expect([writes, $('#ch-composer').value]).toEqual([[], 'a draft']);
    // It may have arrived: it goes under the number it had, and when it is pressed, also after a reload.
    await reload();
    expect([writes, $('#ch-composer').value]).toEqual([[], 'a draft']);
    $('[data-act="chResend"]').click();
    await flush();
    expect(last().body).toMatchObject({ requestId: 'pj-0a', text: 'never arrived' });
    expect([localStorage.getItem(old), all('[data-act="chOldTake"]')]).toEqual([null, []]);
  });

  it('what one person began is not finished by the next who has signed in', async () => {
    const question = {
      type: 'user_choice',
      question: 'Which?',
      choices: [
        { id: '1', label: 'Both' },
        { id: '2', label: 'One' },
      ],
    };
    await openOne({ posts: [], ask: { kind: 'question', question, seen: 'q-1' } });
    $('#ts-ask .ts-choice[data-id="1"]').click();
    $('#ts-ask .ts-choice[data-id="1"]').click();
    expect(writes).toHaveLength(1);
    server.me = 'U0OTHER';
    await last().answer(403, { error: 'CSRF token mismatch' });
    expect(writes).toHaveLength(1);
    expect(steps).toEqual(['on', 'reload'].slice(-1));
  });

  it('what was written to the thread’s earlier card is there under the one it has now', async () => {
    await openOne({ posts: [] });
    await write('Sent there');
    $('#ts-composer').value = 'not sent yet';
    $('#ts-composer').dispatchEvent(new dom.CustomEvent('ui-input', { detail: { value: 'not sent yet' } }));
    server.view = viewOf([task('t2', 'running', { earlier: ['t1'] })]);
    server.talks = { t2: { posts: [] } };
    await reload();
    click('.pt-title');
    await flush();
    expect($('#ts-composer').value).toBe('not sent yet');
    expect(posts().pop()).toMatch(/Sent there.*다시 쓰기/);
    // Whether the task before has it nobody can tell: it goes to this one only when it is written to it.
    expect(all('[data-act="tsResend"]')).toEqual([]);
    $('[data-act="tsRewrite"]').click();
    expect($('#ts-composer').value).toBe('Sent there\n\nnot sent yet');
  });

  it('what another window has written on at the earlier card comes along', async () => {
    await open(viewOf([task('t1', 'running'), task('t9', 'running')]), memoryOf(), {
      talks: { t1: { posts: [] }, t9: { posts: [] }, t2: { posts: [] } },
    });
    click('.pt-title[data-task="t1"]');
    await flush();
    $('#ts-composer').value = 'first';
    $('#ts-composer').dispatchEvent(new dom.CustomEvent('ui-input', { detail: { value: 'first' } }));
    click('.pt-title[data-task="t9"]');
    await flush();
    const key = `soma-project-task:U0OWNER:${ID}:t1`;
    localStorage.setItem(key, JSON.stringify({ text: 'first, and second', sending: [], again: null }));
    await newView(viewOf([task('t2', 'running', { earlier: ['t1'] }), task('t9', 'running')]));
    click('.pt-title[data-task="t2"]');
    await flush();
    expect($('#ts-composer').value).toBe('first, and second');
  });

  it('what the earlier card has stays there while the browser has no room for it here', async () => {
    await openOne({ posts: [] });
    $('#ts-composer').value = 'not sent yet';
    $('#ts-composer').dispatchEvent(new dom.CustomEvent('ui-input', { detail: { value: 'not sent yet' } }));
    server.view = viewOf([task('t2', 'running', { earlier: ['t1'] })]);
    server.talks = { t2: { posts: [] } };
    const roomAgain = fullStorage();
    await reload();
    click('.pt-title');
    await flush();
    roomAgain();
    await reload();
    click('.pt-title');
    await flush();
    expect($('#ts-composer').value).toBe('not sent yet');
  });

  it('an answer that got no word back is not called failed when the question is gone', async () => {
    const question = {
      type: 'user_choice',
      question: 'Which?',
      choices: [
        { id: '1', label: 'Both' },
        { id: '2', label: 'One' },
      ],
    };
    await openOne({ posts: [], ask: { kind: 'question', question, seen: 'q-1' } });
    $('#ts-ask .ts-choice[data-id="1"]').click();
    server.talks = { t1: { posts: [], working: true } };
    await last().lose();
    expect(toasts()).not.toContain('못했습니다');
    await openOne({ posts: [], ask: { kind: 'question', question, seen: 'q-1' } });
    $('#ts-ask .ts-choice[data-id="1"]').click();
    await last().lose();
    expect(toasts()).toContain('확인하지 못했습니다');
  });

  it('what the project’s owner refused says so, and can be written anew or put away', async () => {
    await openOne({ posts: [] });
    await write('Go on');
    const ref = last().body.requestId;
    await last().answer(200, { ok: true, pendingApproval: true });
    server.talks = { t1: { posts: [], held: [{ ref, state: 'asked' }] } };
    await push({ type: 'task', task: 't1' });
    expect(posts().pop()).toContain('Kim님의 허락을 기다립니다');
    // The words are still here after a reload, whatever the answer is by then.
    server.talks = { t1: { posts: [], held: [{ ref, state: 'refused' }] } };
    await reload();
    click('.pt-title');
    await flush();
    expect(posts().pop()).toContain('허락하지 않았거나');
    $('[data-act="tsRewrite"]').click();
    expect([$('#ts-composer').value, posts().join()]).toEqual(['Go on', expect.not.stringContaining('허락하지')]);
  });

  it('what is kept in the browser is its writer’s: another person who signs in there finds nothing of it', async () => {
    await openOne({ posts: [] });
    $('#ts-composer').value = 'mine alone';
    $('#ts-composer').dispatchEvent(new dom.CustomEvent('ui-input', { detail: { value: 'mine alone' } }));
    server.me = 'U0OTHER';
    await reload();
    click('.pt-title');
    await flush();
    expect($('#ts-composer').value).toBe('');
    server.me = 'U0OWNER';
    await reload();
    click('.pt-title');
    await flush();
    expect($('#ts-composer').value).toBe('mine alone');
  });

  it('a window that only reads leaves alone what another one keeps', async () => {
    await openOne({ posts: [] });
    const key = `soma-project-task:U0OWNER:${ID}:t1`;
    const kept = JSON.stringify({
      text: 'written there',
      sending: [{ id: 'pj-00', text: 'Sent there', at: 1, files: [] }],
    });
    localStorage.setItem(key, kept);
    server.talks = { t1: { posts: [said('b')] } };
    await push({ type: 'task', task: 't1' });
    expect(localStorage.getItem(key)).toBe(kept);
    // Sent from here, it stays apart from what the other one has on its way.
    await write('From here');
    expect(JSON.parse(localStorage.getItem(key) as string).sending).toHaveLength(2);
    // A yes is no proof that it is on record: a bot that stops in between has lost it.
    await last().answer(200, { ok: true });
    expect(JSON.parse(localStorage.getItem(key) as string).sending).toHaveLength(2);
    server.talks = { t1: { posts: [said('b'), asked('c', { ref: last().body.clientRef, mine: true })] } };
    await push({ type: 'task', task: 't1' });
    expect(JSON.parse(localStorage.getItem(key) as string).sending).toHaveLength(1);
  });

  it('one that waits in its sender’s own line says for what', async () => {
    await openOne({ posts: [], waiting: [{ ref: 'pj-0b', text: 'Go on', state: 'line' }] });
    expect(posts().pop()).toMatch(/Go on.*내 다른 작업이 끝나면/);
  });

  it('a stop is for the turn that runs when it is pressed, also after the question about its goal', async () => {
    await openOne({ posts: [], working: true, stops: true, turn: 7 });
    $('[data-act="tsStop"]').click();
    expect(last().body).toEqual({ task: 't1', turn: 7 });
    server.talks = { t1: { posts: [], working: true, stops: true, turn: 8 } };
    await push({ type: 'task', task: 't1' });
    await last().answer(409, { error: 'goal', goal: { goalId: 'g', objective: 'x', queued: 0 } });
    $('#confirm').close('ok');
    await flush();
    expect(last().body).toEqual({ task: 't1', turn: 7, pauseGoalId: 'g' });
  });

  it('one question after the other: a second one waits for the answer to the first', async () => {
    await openOne({ posts: [], working: true, stops: true });
    const sure = (page as unknown as { sure: (c: object) => Promise<boolean> }).sure;
    const answers: unknown[] = [];
    for (const title of ['first', 'second'])
      void sure({ title, body: '', action: '' }).then((yes) => answers.push(title, yes));
    expect($('#confirm-title').textContent).toBe('first');
    $('#confirm').close('ok');
    await flush();
    expect([answers, $('#confirm-title').textContent]).toEqual([['first', true], 'second']);
    $('#confirm').close('cancel');
    await flush();
    expect(answers).toEqual(['first', true, 'second', false]);
  });

  it('a compaction that was not done is asked for again, however much follows it', async () => {
    await openOne({ posts: [said('a'), asked('b', { by: 'host', compact: 'stopped' }), said('c')] });
    server.reads = [];
    await push({ type: 'task', task: 't1' });
    expect(server.reads.join()).toContain('from=a');
  });

  it('files that were on their way at a reload are named, and the words are not sent without them', async () => {
    await openOne({ posts: [] });
    await write('See this', [new File(['a'], 'plan.txt')]);
    const lastKept = localStorage.getItem(`soma-project-task:U0OWNER:${ID}:t1`);
    await reload();
    click('.pt-title');
    await flush();
    expect(posts().pop()).toContain('plan.txt');
    expect(posts().pop()).toContain('파일을 다시 붙여');
    expect(all('[data-act="tsResend"]')).toEqual([]);
    $('[data-act="tsRewrite"]').click();
    expect($('#ts-composer').value).toBe('See this');
    // It may have arrived: the same words with their files keep its number, other words are another message.
    const { id } = JSON.parse(lastKept as string).sending[0];
    await write('See this', [new File(['a'], 'plan.txt')]);
    expect(last().body.requestId).toBe(id);
    await last().answer(200, { ok: true });
    await write('See that');
    expect(last().body.requestId).not.toBe(id);
  });

  it('what was let in is on its way until it is there, and says so when nothing kept it', async () => {
    await openOne({ posts: [] });
    await write('Go on');
    const ref = last().body.requestId;
    await last().answer(200, { ok: true, pendingApproval: true });
    server.talks = { t1: { posts: [], held: [{ ref, state: 'approved' }] } };
    await push({ type: 'task', task: 't1' });
    expect(posts().pop()).toContain('전달하는 중');
    server.talks = { t1: { posts: [], held: [{ ref, state: 'lost' }] } };
    await push({ type: 'task', task: 't1' });
    expect(posts().pop()).toContain('대기열에 넣지 못했습니다');
    $('[data-act="tsRewrite"]').click();
    expect($('#ts-composer').value).toBe('Go on');
    // The same words are the same message, and a question of their own: the first one has had its answer.
    await write('Go on');
    expect(last().body.clientRef).toBe(ref);
    expect(last().body.requestId).not.toBe(ref);
  });

  it('another question takes neither the focus nor the choice of the one before, also in the same words', async () => {
    const choices = [
      { id: '1', label: 'Both' },
      { id: '2', label: 'One' },
    ];
    const question = { type: 'user_choices', question: '', questions: [{ id: 'q1', question: 'Which?', choices }] };
    await openOne({ posts: [], ask: { kind: 'question', question, seen: 'q-1' } });
    const chosen = () => all('#ts-ask input:checked').length;
    ($('#ts-ask input[value="1"]') as unknown as { checked: boolean }).checked = true;
    $('[data-act="tsChooseAll"]').focus();
    server.talks = { t1: { posts: [], ask: { kind: 'question', question, seen: 'q-2' } } };
    await push({ type: 'task', task: 't1' });
    expect([chosen(), dom.document.activeElement.getAttribute('id')]).toEqual([0, 'ts-back']);
  });

  it('a refusal whose files find no room any more keeps them where they are', async () => {
    await openOne({ posts: [] });
    await write('See this', [new File(['a'], 'plan.txt')]);
    const full = Array.from({ length: 200 }, (_each, n) => new File(['b'], `${n}.txt`));
    Object.assign($('#ts-composer'), { files: full });
    await last().answer(409, { error: '보관한 프로젝트입니다' });
    expect(posts().pop()).toContain('plan.txt');
    $('[data-act="tsResend"]').click();
    await flush();
    expect(last().body.attachments).toHaveLength(1);
  });

  it('a question says what hangs on it, and a form takes an answer of one’s own beside the others', async () => {
    const choices = [{ id: '1', label: 'Yes' }];
    const stakes = { blockedWork: 'the release', reversible: false, reversibleWhy: 'only from a backup' };
    await openOne({
      posts: [],
      ask: { kind: 'question', question: { type: 'user_choice', question: 'Sure?', choices, ...stakes } },
    });
    expect($('#ts-ask').textContent).toMatch(/막힌 작업 the release.*되돌릴 수 없음 only from a backup/);
    const questions = [
      { id: 'q1', question: 'What next?', choices, recommendedChoiceId: '1', ...stakes },
      { id: 'q2', question: 'Roll back?', choices, recommendedChoiceId: '1' },
    ];
    await openOne({ posts: [], ask: { kind: 'question', question: { type: 'user_choices', questions } } });
    expect($('#ts-ask fieldset').textContent).toContain('only from a backup');
    // What is recommended is marked, and chosen only where nothing hangs on it.
    expect(all('#ts-ask input:checked').map((each) => each.getAttribute('name'))).toEqual(['ts-q-1']);
    const own = $('#ts-ask [data-own="0"]');
    own.value = '  Try the other branch ';
    own.dispatchEvent(new dom.Event('input', { bubbles: true }));
    ($('#ts-ask input[name="ts-q-1"][value="1"]') as unknown as { checked: boolean }).checked = true;
    $('[data-act="tsChooseAll"]').click();
    expect(last().body.selections).toEqual({
      q1: { choiceId: '직접입력', label: 'Try the other branch' },
      q2: { choiceId: '1', label: 'Yes' },
    });
  });

  it('an answer that something hangs on is chosen first and sent with a second press', async () => {
    const choices = [
      { id: '1', label: 'Publish' },
      { id: '2', label: 'Wait' },
    ];
    const question = { type: 'user_choice', question: 'Publish it?', choices, reversible: false };
    await openOne({ posts: [], ask: { kind: 'question', question, seen: 'q-1' } });
    const radio = $('#ts-ask input[name="ts-q"][value="1"]') as unknown as { checked: boolean; click(): void };
    expect(radio.checked).toBe(false);
    $('#ts-ask [data-act="tsChoose"]').click();
    expect(writes).toEqual([]);
    radio.checked = true;
    $('#ts-ask [data-act="tsChoose"]').click();
    expect(last().body).toMatchObject({ choiceId: '1', label: 'Publish', question: 'Publish it?' });
  });

  it('someone else signs in while the page is open: it starts anew, and nothing of the first is kept for the second', async () => {
    await openOne({ posts: [] });
    await write('Go on');
    expect(last().body.by).toBe('U0OWNER');
    server.me = 'U0OTHER';
    await last().answer(403, { error: 'Invalid CSRF token' });
    expect(steps).toContain('reload');
    await last().answer(409, { error: 'someone else' });
    expect(Object.keys(localStorage).filter((key) => key.includes('U0OTHER'))).toEqual([]);
  });

  it('the list, with a form open: nothing of it goes out for the next who has signed in', async () => {
    await open();
    await openPage(renderProjectsPage(), '/dashboard/projects');
    $('#pl-new').click();
    await flush();
    type('#pf-name', 'Kim’s own');
    server.me = 'U0OTHER';
    dom.document.dispatchEvent(new dom.Event('visibilitychange'));
    await flush();
    expect(steps).toEqual(['reload']);
    // The browser asked whether to leave, and was told to stay.
    submit('#pf');
    await flush();
    expect(writes).toEqual([]);
    expect($('#pf-note').textContent).toContain('다른 계정으로 로그인');
  });

  it('another tab leaves the task: it is no longer read, and the next one has a step of its own', async () => {
    await open(viewOf([task('t1', 'running'), task('t2', 'running')]));
    click('.pt-title[data-task="t1"]');
    pressOn('#pp-tab-usage');
    expect([reading(), told[told.length - 1]]).toEqual([false, { type: 'task', task: '' }]);
    expect(address).toMatch(/#usage$/);
    click('.pt-title[data-task="t2"]');
    expect(steps).toEqual(['on', 'on']);
    // Its keys do the same.
    press('#pp-tab-tasks', 'ArrowRight');
    expect(reading()).toBe(false);
    expect(address).toMatch(/#context$/);
    await flush();
  });

  it('the stop says which goal it stops with it', async () => {
    await openOne({ posts: [], working: true, stops: true });
    $('#ts-stop').click();
    await last().answer(409, { error: 'goal', goal: { goalId: 'g1', objective: 'Ship the notes', queued: 2 } });
    expect($('#confirm-body').textContent).toMatch(/Ship the notes[\s\S]*2/);
  });

  it('a compaction is said in the page’s own words, and takes the command that asked for it off the way', async () => {
    await openOne({ posts: [said('b')] });
    await write('/compact --yes');
    const ref = last().body.requestId;
    server.talks = { t1: { posts: [said('b'), said('c', { by: 'host', text: '', compact: 'done', ref })] } };
    await last().answer(200, { ok: true });
    expect(posts()).toEqual(['작업Answer b', '대화를 압축했습니다']);
  });

  it('a button answers what was on the screen, never what took its place', async () => {
    const ask = { kind: 'permission', approvalId: 'approval_1', tool: 'Bash', mine: true };
    await openOne({ posts: [], ask });
    const button = $('[data-decision="approve"]');
    page.ts.talks.t1.ask = { ...ask, approvalId: 'approval_2' };
    button.click();
    await flush();
    expect(writes).toEqual([]);
    expect(server.reads).toContain('/api/dashboard/session/C0PRIVATE-t1/permission/approval_2');
  });

  it('a call that is not shown whole, or could not be read, is not approved here; what the bot thinks of it is said', async () => {
    const ask = { kind: 'permission', approvalId: 'approval_1', tool: 'Bash', mine: true, advice: 'deny', others: 2 };
    const openWith = async (permission: { status: number; body: Json }) => {
      await open(viewOf([task('t1', 'answer')]), memoryOf(), { talks: { t1: { posts: [], ask } }, admin: true });
      server.permission = permission;
      click('.pt-title');
      await flush();
    };
    const yes = () => $('[data-decision="approve"]') as unknown as { disabled: boolean };
    await openWith({ status: 200, body: { input: 'echo a', truncated: true } });
    expect(yes().disabled).toBe(true);
    expect($('#ts-ask').textContent).toMatch(/2건 더 있습니다.*실행하지 마세요.*앞부분만/);
    localStorage.setItem('soma_admin_mode', 'on');
    await openWith({ status: 503, body: { error: 'later' } });
    expect([yes().disabled, server.reads.includes('as an admin')]).toEqual([true, true]);
    server.permission = { status: 200, body: { input: 'echo a' } };
    $('[data-act="tsPermitAgain"]').click();
    await flush();
    expect([yes().disabled, $('#ts-ask pre').textContent]).toEqual([false, 'echo a']);
    localStorage.removeItem('soma_admin_mode');
  });

  it('what waits in it and will not go by itself says so', async () => {
    const waiting = [
      { text: 'One', state: 'paused' },
      { text: '', files: ['plan.txt'], name: 'Lee', state: 'uncertain' },
    ];
    await openOne({ posts: [], waiting });
    expect(posts().slice(-2)).toEqual([
      expect.stringContaining('저절로 전달되지 않습니다'),
      expect.stringMatching(/^Lee.*plan\.txt.*확인하지 못했습니다/),
    ]);
  });

  it('a long answer of a closed one is read whole on its conversation’s page', async () => {
    const closed = { sessionKey: undefined, conversationId: 'c-1', over: true };
    await openOne({ posts: [said('b', { cut: true })], sessionKey: undefined }, closed);
    expect(attr('#ts-posts a.ui-btn', 'href')).toContain('c-1');
  });

  it('a goal, a plan, its log: on the dashboard’s own card, in place of the conversation, and back', async () => {
    await openOne({ posts: [said('b')], ask: { kind: 'card', what: 'plan' } });
    $('#ts-ask [data-act="tsCard"]').click();
    const frame = $('#ts-body iframe');
    expect([attr('#ts-body iframe', 'src'), shown('#ts-talk')]).toEqual([card, false]);
    await newView(viewOf([task('t1', 'answer')]));
    expect($('#ts-body iframe')).toBe(frame);
    const say = (source: unknown) =>
      dom.window.dispatchEvent(
        Object.assign(new dom.Event('message'), { source, data: { type: 'soma-panel-closed' } }),
      );
    say({});
    expect(shown('#ts-talk')).toBe(false);
    say((frame as unknown as { contentWindow: unknown }).contentWindow);
    expect([shown('#ts-talk'), all('#ts-body iframe').length, reading()]).toEqual([true, 0, true]);
    await flush();
  });

  it('what people and tasks wrote is text, and what the project added is apart from the person’s words', async () => {
    const evil = '<img src=x onerror=alert(1)>';
    await openOne({
      posts: [
        asked('a', { text: evil, name: evil, fromChat: true, approved: `yes ${evil}`, added: evil }),
        said('b', { text: evil }),
      ],
      ask: {
        kind: 'question',
        question: { type: 'user_choice', question: evil, choices: [{ id: evil, label: evil }] },
      },
    });
    expect(all('#ts img')).toEqual([]);
    expect($('#ts-posts .ch-say').textContent).toBe(evil);
    expect(texts('#ts-posts .ts-added p')).toEqual([`yes ${evil}`, evil]);
    expect($('#ts-posts .ch-who').textContent).toContain('프로젝트 채팅에서');
  });

  it('a closed one: its conversation, nothing to write to, and the way to open it again', async () => {
    const closed = { sessionKey: undefined, conversationId: 'c-1', over: true, reopen: true };
    await openOne({ posts: [said('b')], sessionKey: undefined }, closed);
    expect(posts()).toEqual(['작업Answer b']);
    expect(($('#ts-composer') as unknown as { data: Json }).data.disabled).toContain('다시 열면');
    await write('Go on');
    expect(writes).toEqual([]);
    pressOn('#ts-about [data-act="ppReopen"]');
    expect(last().url).toBe(`/api/projects/${ID}/tasks/t1/reopen`);
  });

  it('the browser’s own way back leads from a task to the list; the button takes the same step', async () => {
    await open(viewOf([task('t1', 'running'), task('t2', 'running')]));
    click('.pt-title');
    expect(steps).toEqual(['on']);
    // The address is the list's again.
    dom.window.dispatchEvent(new dom.Event('hashchange'));
    expect(reading()).toBe(false);
    click('.pt-title');
    $('#ts-back').click();
    expect([reading(), steps]).toEqual([false, ['on', 'on', 'back']]);
    // One that the address named from the start has nothing behind it.
    await open(viewOf([task('t1', 'running')]), memoryOf(), { hash: '#task=t1' });
    $('#ts-back').click();
    expect(steps).toEqual([]);
    await flush();
  });

  it('a key that means elsewhere, and any other link, go where they always did', async () => {
    await open(
      viewOf([task('t1', 'done', { links: [{ kind: 'pr', url: 'https://github.com/acme/web/pull/7', label: '#7' }] })]),
    );
    for (const init of [{ ctrlKey: true }, { metaKey: true }, { shiftKey: true }, { button: 1 }]) {
      expect(click('.pt-title', init), JSON.stringify(init)).toBe(true);
    }
    expect(click('.pt-foot a')).toBe(true);
    expect(reading()).toBe(false);
  });

  it('the address names it; one that is not there, or not the viewer’s to read, says so', async () => {
    await open(viewOf([task('t1', 'running')]), memoryOf(), { hash: '#task=t1' });
    expect([shown('#ts-talk'), $('#ts-name').textContent]).toEqual([true, 'Task t1']);
    await open(viewOf(), memoryOf(), { hash: '#task=t1' });
    expect($('#ts-none').textContent).toContain('이 프로젝트에 없는 작업이거나');
    await open(viewOf([task('t1', 'running', { closed: true, sessionKey: undefined })]), memoryOf(), {
      hash: '#task=t1',
    });
    expect($('#ts-none').textContent).toContain('비공개 채널이나 DM');
    expect(shown('#ts-talk')).toBe(false);
  });
});

describe('a closed task', () => {
  const taskReads = (id: string) => server.reads.some((url) => url.endsWith(`/tasks/${id}`));

  it('is opened again from its row, once however often it is pressed, and then read beside the chat', async () => {
    const closed = task('1', 'done', { sessionKey: undefined, over: true, reopen: true });
    const failed = task('2', 'done', { sessionKey: undefined, over: true, reopen: true });
    await open(viewOf([closed, failed, task('3', 'done', { sessionKey: undefined, over: true })]));
    expect(all('[data-act="ppReopen"]')).toHaveLength(2);
    pressOn('[data-act="ppReopen"][data-task="2"]');
    expect(last()).toMatchObject({ method: 'POST', url: `/api/projects/${ID}/tasks/2/reopen` });
    await last().answer(422, { error: '대화 기록이 없어요', code: 'transcript_missing' });
    expect(said).toEqual([
      expect.objectContaining({ tone: 'error', description: expect.stringContaining('대화 기록이 없어요') }),
    ]);
    expect(shown('#ts')).toBe(false);

    pressOn('[data-act="ppReopen"][data-task="1"]');
    pressOn('[data-act="ppReopen"][data-task="1"]');
    expect(writes).toHaveLength(2);
    // It comes back under another number: the old one still names it.
    server.view = viewOf([task('1b', 'resting', { title: 'Task 1', earlier: ['1'] }), failed]);
    await last().answer(200, { ok: true, taskId: '1b', sessionKey: 'C0PRIVATE-1b', reopened: true });
    expect(texts('#pg-resting-rows .pt-title')).toEqual(['Task 1']);
    expect(shown('#ts')).toBe(true);
    expect([$('#ts-name').textContent, taskReads('1b')]).toEqual(['Task 1', true]);
  });

  it('is found under the number it had before it was opened again', async () => {
    const again = task('1b', 'resting', { title: 'Task 1', earlier: ['1'], sessionKey: 'C0PRIVATE-1b' });
    await open(viewOf([again]), memoryOf(), { hash: '#task=1' });
    expect([$('#ts-name').textContent, taskReads('1b')]).toEqual(['Task 1', true]);
  });

  it('one whose instruction the bot did not live to answer says which', async () => {
    await open(viewOf([task('1', 'answer', { note: 'interrupted', lost: 'Count the leaks' })]));
    expect(texts('.pt-say')).toEqual(['봇이 종료되어 답을 만들지 못했습니다: Count the leaks']);
  });
});

describe('what stands beside the chat', () => {
  const at = () => $('#pp').getAttribute('data-tab');

  it('the tasks first; each tab by itself, by its address and by the arrow keys', async () => {
    await open();
    expect(at()).toBe('tasks');
    $('#pp-tab-usage').click();
    expect(at()).toBe('usage');
    expect(all('[role="tab"][aria-selected="true"]').map((tab) => tab.getAttribute('id'))).toEqual(['pp-tab-usage']);
    press('#pp-tab-usage', 'ArrowLeft');
    expect(at()).toBe('crons');
    await open(viewOf(), memoryOf(), { hash: '#memory' });
    expect(at()).toBe('context');
  });

  it('the row scrolls to the tab that is chosen, by a press and by its keys', async () => {
    await open();
    const seen: string[] = [];
    for (const id of ['pp-tab-usage', 'pp-tab-crons', 'pp-tab-context']) {
      $(`#${id}`).scrollIntoView = () => seen.push(id);
    }
    $('#pp-tab-usage').click();
    // The browser itself does not scroll the row as well.
    expect(press('#pp-tab-usage', 'ArrowLeft')).toBe(false);
    expect(press('#pp-tab-crons', 'Enter')).toBe(true);
    expect(press('#pp-tab-crons', 'ArrowLeft', { altKey: true })).toBe(true);
    expect(seen).toEqual(['pp-tab-usage', 'pp-tab-crons']);
  });

  it('on a phone the chat is the first tab, and a task, its list and the chat are one press apart (S16)', async () => {
    const narrow = vi.spyOn(dom.window as unknown as { matchMedia: () => object }, 'matchMedia');
    narrow.mockReturnValue({ matches: false, addEventListener: () => {} });
    try {
      const chat = { posts: [{ id: 'a1', at: 1, by: 'project', text: 'Two.', tasks: [{ taskId: '1', how: 'new' }] }] };
      await open(viewOf([task('1', 'running'), task('2', 'running')]), memoryOf(), { chat });
      expect(at()).toBe('chat');
      $('#ch-posts .ch-chip').click();
      expect([at(), shown('#ts')]).toEqual(['tasks', true]);
      $('#ts-back').click();
      expect([at(), texts('.pt-title')]).toEqual(['tasks', ['Task 1', 'Task 2']]);
      $('#pp-tab-chat').click();
      expect(at()).toBe('chat');
      // The frame of the task is still closing.
      await flush();
    } finally {
      narrow.mockRestore();
    }
  });

  it('where there is little room the empty field has one line, and the tabs say that there are more of them', async () => {
    await open();
    expect(($('#ch-composer').data as unknown as { minRows: number }).minRows).toBe(2);
    const row = $('#pp-tabs');
    let left = 0;
    const wide: [string, () => number][] = [
      ['scrollWidth', () => 500],
      ['clientWidth', () => 380],
      ['scrollLeft', () => left],
    ];
    for (const [name, get] of wide) Object.defineProperty(row, name, { configurable: true, get });
    $('#pp-tab-tasks').click();
    expect(row.getAttribute('data-more')).toBe('');
    left = 120;
    row.dispatchEvent(new dom.Event('scroll'));
    expect(row.getAttribute('data-more')).toBeNull();
  });

  /** The page's own media queries and size observers, for a phone that is folded and unfolded with the page open. */
  const folding = async (
    run: (fold: { to: (roomy: boolean) => void; resized: (id: string) => void }) => Promise<void>,
  ) => {
    const win = dom.window as unknown as { matchMedia: (query: string) => object; ResizeObserver?: unknown };
    let room = true;
    const heard = new Map<string, () => void>();
    const asked = vi.spyOn(win, 'matchMedia');
    asked.mockImplementation((query) => ({
      get matches() {
        return room;
      },
      addEventListener: (_what: string, tell: () => void) => heard.set(query, tell),
    }));
    const watched: [{ id: string }, () => void][] = [];
    win.ResizeObserver = class {
      constructor(private readonly tell: () => void) {}
      observe(element: { id: string }) {
        watched.push([element, this.tell]);
      }
    };
    try {
      await run({
        to: (roomy) => {
          room = roomy;
          for (const tell of heard.values()) tell();
        },
        resized: (id) => {
          for (const [element, tell] of watched) if (element.id === id) tell();
        },
      });
      await flush();
    } finally {
      asked.mockRestore();
      delete win.ResizeObserver;
    }
  };

  it('a phone that is folded with the page open: the empty field has one line, and two again', async () => {
    await folding(async (fold) => {
      await open();
      const rows = () => ($('#ch-composer').data as unknown as { minRows: number }).minRows;
      expect(rows()).toBe(2);
      fold.to(false);
      expect(rows()).toBe(1);
      fold.to(true);
      expect(rows()).toBe(2);
    });
  });

  it('when the place of the tabs grows, the fade goes also for whoever has moved the row themselves', async () => {
    await folding(async (fold) => {
      await open();
      const row = $('#pp-tabs');
      let wide = 380;
      Object.defineProperty(row, 'scrollWidth', { configurable: true, get: () => 500 });
      Object.defineProperty(row, 'clientWidth', { configurable: true, get: () => wide });
      row.dispatchEvent(new dom.Event('touchmove'));
      fold.resized('pp-tabs');
      expect(row.getAttribute('data-more')).toBe('');
      wide = 500;
      fold.resized('pp-tabs');
      expect(row.getAttribute('data-more')).toBeNull();
    });
  });

  it('when the conversation gets less room, its end stays in sight; not for whoever reads further up', async () => {
    await folding(async (fold) => {
      await open();
      const list = $('#ch-scroll');
      let top = 0;
      Object.defineProperty(list, 'scrollHeight', { configurable: true, get: () => 1000 });
      Object.defineProperty(list, 'clientHeight', { configurable: true, get: () => 300 });
      Object.defineProperty(list, 'scrollTop', { configurable: true, get: () => top, set: (to: number) => (top = to) });
      fold.resized('ch-scroll');
      expect(top).toBe(1000);
      top = 200;
      list.dispatchEvent(new dom.Event('scroll'));
      fold.resized('ch-scroll');
      expect(top).toBe(200);
    });
  });

  it('on a small screen the goal is with the tasks for whoever has no context to read it in', async () => {
    const goal = 'Fewer steps.\nNothing else changes.';
    const guest = guestView();
    (guest.project as Json).goal = goal;
    await open(guest);
    expect([shown('#pp-goal-in'), $('#pp-goal-in p').textContent]).toEqual([true, goal]);
    // A long one is cut, and read in full by its button: the tasks are what this tab is for.
    Object.defineProperty($('#pp-goal-in p'), 'scrollHeight', { configurable: true, get: () => 900 });
    dom.window.dispatchEvent(new dom.Event('resize'));
    expect(shown('#pp-goal-in-more')).toBe(true);
    $('#pp-goal-in-more').click();
    expect($('#pp-goal-in p').classList.contains('is-clamped')).toBe(false);
    await open(viewOf([], { goal }));
    expect(shown('#pp-goal-in')).toBe(false);
  });

  it('on a touch screen a summary that is cut is read in full by a press, and one that is not opens the task', async () => {
    const win = dom.window as unknown as { matchMedia: (query: string) => object };
    const asked = vi.spyOn(win, 'matchMedia');
    asked.mockImplementation((query) => ({ matches: !query.includes('max-width'), addEventListener: () => {} }));
    try {
      await open(viewOf([task('1', 'resting', { result: 'A long one' }), task('2', 'resting', { result: 'Done' })]));
      const [long, short] = all('.pt-say');
      // What takes a press by itself: a browser moves a finger's press to the nearest such thing, else the link below.
      expect(long.getAttribute('tabindex')).toBe('-1');
      Object.defineProperty(long, 'scrollWidth', { configurable: true, get: () => 900 });
      long.click();
      expect([long.classList.contains('is-open'), shown('#ts')]).toEqual([true, false]);
      long.click();
      expect([long.classList.contains('is-open'), shown('#ts')]).toEqual([false, false]);
      short.click();
      expect([$('#ts-name').textContent, shown('#ts')]).toEqual(['Task 2', true]);
      await flush();
    } finally {
      asked.mockRestore();
    }
  });

  /** The chat as a browser lays it out: 9 posts of `post` px in a place of `tall` px. It clamps as a browser does. */
  const laidOut = () => {
    const at = { top: 0, tall: 300, post: 100 };
    const list = $('#ch-scroll');
    $('#ch-posts').innerHTML = Array.from({ length: 9 }, (_, i) => `<li data-k="p${i}"></li>`).join('');
    const most = () => Math.max(0, 9 * at.post - at.tall);
    Object.defineProperty(list, 'scrollHeight', { configurable: true, get: () => Math.max(9 * at.post, at.tall) });
    Object.defineProperty(list, 'clientHeight', { configurable: true, get: () => at.tall });
    Object.defineProperty(list, 'scrollTop', {
      configurable: true,
      get: () => Math.min(at.top, most()),
      set: (to: number) => (at.top = Math.max(0, Math.min(to, most()))),
    });
    list.getBoundingClientRect = () => ({ top: 0, bottom: at.tall, height: at.tall });
    all('#ch-posts > li').forEach((li, i) => {
      li.getBoundingClientRect = () => {
        const top = i * at.post - list.scrollTop;
        return { top, bottom: top + at.post, height: at.post };
      };
    });
    return {
      list,
      at,
      /** What the browser does by itself: it clamps, and says so. */
      resize: (tall: number, post: number) => {
        Object.assign(at, { tall, post });
        at.top = Math.min(at.top, most());
      },
      scrolled: () => list.dispatchEvent(new dom.Event('scroll')),
    };
  };

  it('whoever reads further up sees the same words when the page is unfolded and folded again', async () => {
    await folding(async (fold) => {
      await open();
      const { list, resize, scrolled } = laidOut();
      fold.resized('ch-scroll');
      list.scrollTop = 250;
      scrolled();
      // Wider and taller: all of it fits, and the browser moves it to the top. It may say so before or after the
      // page hears of the new size.
      resize(1000, 50);
      scrolled();
      fold.resized('ch-scroll');
      scrolled();
      expect(list.scrollTop).toBe(0);
      resize(300, 100);
      fold.resized('ch-scroll');
      scrolled();
      expect(list.scrollTop).toBe(250);
      // Half of the third post was above: half of it still is where it is less high.
      resize(320, 60);
      fold.resized('ch-scroll');
      expect(list.scrollTop).toBe(150);
    });
  });

  it('a tab that hides the conversation for a while does not move whoever reads further up', async () => {
    await folding(async (fold) => {
      await open();
      const { list, at, resize, scrolled } = laidOut();
      fold.resized('ch-scroll');
      list.scrollTop = 250;
      scrolled();
      at.tall = 0;
      fold.resized('ch-scroll');
      resize(300, 50);
      at.top = 0;
      fold.resized('ch-scroll');
      expect(list.scrollTop).toBe(125);
    });
  });

  it('whoever scrolls up just as the page is turned is not taken back to the end', async () => {
    await folding(async (fold) => {
      await open();
      const { list, resize, scrolled } = laidOut();
      fold.resized('ch-scroll');
      expect(list.scrollTop).toBe(600);
      resize(350, 100);
      list.dispatchEvent(new dom.Event('wheel'));
      list.scrollTop = 200;
      scrolled();
      fold.resized('ch-scroll');
      expect(list.scrollTop).toBe(200);
    });
  });

  it('whoever scrolled just before the page was unfolded is not taken to where the browser had to move it', async () => {
    await folding(async (fold) => {
      await open();
      const { list, resize, scrolled } = laidOut();
      fold.resized('ch-scroll');
      list.dispatchEvent(new dom.Event('touchmove'));
      list.scrollTop = 250;
      scrolled();
      resize(1000, 50);
      scrolled();
      fold.resized('ch-scroll');
      resize(300, 100);
      fold.resized('ch-scroll');
      expect(list.scrollTop).toBe(250);
    });
  });

  it('what is added under the words someone reads does not move them when the page is turned', async () => {
    await folding(async (fold) => {
      await open();
      const { list, at, resize, scrolled } = laidOut();
      fold.resized('ch-scroll');
      list.scrollTop = 250;
      scrolled();
      // The third post, of which half was above, is twice as high, and the same words are at the top.
      const grown = all('#ch-posts > li')[2];
      grown.getBoundingClientRect = () => ({ top: 200 - at.top, bottom: 400 - at.top, height: 200 });
      fold.resized('ch-posts');
      resize(320, 100);
      fold.resized('ch-scroll');
      expect(list.scrollTop).toBe(250);
    });
  });

  it('a request that is read under the posts stays at the top when the page is turned, and is not taken for the next', async () => {
    await folding(async (fold) => {
      await open();
      const { list, at, resize, scrolled } = laidOut();
      $('#ch-asks').innerHTML = '<li data-k="r1"></li><li data-k="r2"></li>';
      $('#ch-asks').hidden = false;
      // Two of them under the nine posts, each as high as four.
      const most = () => 17 * at.post - at.tall;
      Object.defineProperty(list, 'scrollHeight', { configurable: true, get: () => 17 * at.post });
      Object.defineProperty(list, 'scrollTop', {
        configurable: true,
        get: () => Math.min(at.top, most()),
        set: (to: number) => (at.top = Math.max(0, Math.min(to, most()))),
      });
      all('#ch-asks > li').forEach((li, i) => {
        li.getBoundingClientRect = () => {
          const top = (9 + 4 * i) * at.post - at.top;
          return { top, bottom: top + 4 * at.post, height: 4 * at.post };
        };
      });
      fold.resized('ch-scroll');
      list.scrollTop = 1000;
      scrolled();
      resize(320, 200);
      at.top = 1000;
      fold.resized('ch-scroll');
      expect(list.scrollTop).toBe(2000);
    });
  });

  it('an answer that was read while it was written, and is done when the chat is seen again: the newest is in sight', async () => {
    const busy = (turn: string) => ({ more: false, posts: [], busy: { turn, kind: 'person', at: 1 } });
    await folding(async (fold) => {
      await open(viewOf([]), memoryOf(), { chat: busy('one') });
      await flush();
      const key = () => all('#ch-posts > li').map((li) => li.getAttribute('data-k'));
      const first = key();
      await push({ type: 'chat', chat: busy('two') });
      expect([first, key()]).toEqual([['reply one'], ['reply two']]);
      const { list, at, resize, scrolled } = laidOut();
      fold.resized('ch-scroll');
      list.scrollTop = 250;
      scrolled();
      at.tall = 0;
      fold.resized('ch-scroll');
      $('#ch-posts').innerHTML = '<li data-k="done"></li>';
      resize(300, 100);
      at.top = 0;
      fold.resized('ch-scroll');
      expect(list.scrollTop).toBe(600);
    });
  });

  it('the goal of a guest gets its button when they come back from a task, without another read', async () => {
    const guest = guestView();
    (guest.project as Json).goal = 'A long goal';
    guest.tasks = [task('1', 'resting')];
    await open(guest, memoryOf(), { hash: '#task=1' });
    const goal = $('#pp-goal-in p');
    Object.defineProperty(goal, 'scrollHeight', {
      configurable: true,
      get: () => ($('#pp').classList.contains('is-reading') ? 0 : 900),
    });
    dom.window.dispatchEvent(new dom.Event('resize'));
    expect(shown('#pp-goal-in-more')).toBe(false);
    $('#ts-back').click();
    expect(shown('#pp-goal-in-more')).toBe(true);
  });

  it('the instructions and the memory are no tab for someone who may not read them', async () => {
    await open(guestView(), memoryOf(), { hash: '#context' });
    expect(at()).toBe('tasks');
    expect(shown('#pp-tab-context')).toBe(false);
  });
});

describe('what the project used', () => {
  const tokens = (n: number) => ({ input: n, output: n, cacheWrite: 2 * n, cacheRead: 6 * n });

  it('the tokens by kind, what was made, and each task’s part, the most first', async () => {
    const usage = { tokens: tokens(1000), prs: 2, added: 23456, removed: 953, files: 2, pages: 4 };
    await open(
      viewOf(
        [
          task('t1', 'done', { tokens: tokens(250), work: { prs: [], added: 0, removed: 0, files: 2, pages: 0 } }),
          task('t2', 'running', {
            tokens: tokens(750),
            links: [{ kind: 'pr', url: 'https://github.com/acme/web/pull/7', label: '#7' }],
          }),
          task('t3', 'done'),
          { ...task('t4', 'running', { note: 'queued' }), threadKey: 'C0PRIVATE-9.9' },
        ],
        {},
        { usage },
      ),
    );
    expect(texts('.us-tile')).toEqual(['풀 리퀘스트2', '코드 변경+2.3만 −953', '아티팩트4', '파일2']);
    expect($('#us-total').textContent).toBe('1만');
    expect($('#us-cost').textContent).toBe('비용 $12.30');
    expect(texts('#us-legend li')).toEqual(['입력 1천', '출력 1천', '캐시 쓰기 2천', '캐시 읽기 6천']);
    expect(all('#us-bar i').map((el) => el.getAttribute('title'))).toEqual([
      '입력 1,000 (10%)',
      '출력 1,000 (10%)',
      '캐시 쓰기 2,000 (20%)',
      '캐시 읽기 6,000 (60%)',
    ]);
    expect(texts('#us-rows tr').map((row) => row.replace(/\s/g, ''))).toEqual([
      'Taskt2PR#77.5천$1.5075%',
      'Taskt1파일22.5천$1.5025%',
      'Taskt3——$1.50—',
    ]);
    expect(shown('#us-mine')).toBe(false);
  });

  it('the chat itself is one line, apart from the tasks', async () => {
    const usage = { tokens: tokens(1000), prs: 0, added: 0, removed: 0, files: 0, pages: 0 };
    const chatUsage = { tokens: tokens(500), costUsd: 0.42, turns: 7 };
    await open(viewOf([task('t1', 'done', { tokens: tokens(500) })], {}, { usage, chatUsage }));
    expect(texts('#us-rows tr').map((row) => row.replace(/\s/g, ''))).toEqual([
      '프로젝트채팅답과보고7번5천$0.4250%',
      'Taskt1—5천$1.5050%',
    ]);
  });

  it('a chat that cannot be read is said to be missing from the sum', async () => {
    const usage = { tokens: tokens(1000), prs: 0, added: 0, removed: 0, files: 0, pages: 0 };
    await open(viewOf([task('t1', 'done', { tokens: tokens(500) })], {}, { usage }));
    expect(shown('#us-unread')).toBe(false);
    await open(viewOf([task('t1', 'done', { tokens: tokens(500) })], {}, { usage, chatUnread: true }));
    expect(shown('#us-unread')).toBe(true);
  });

  it('someone else is told that it counts what they see; nothing used is no bar', async () => {
    const none = { tokens: tokens(0), prs: 0, added: 0, removed: 0, files: 0, pages: 0 };
    await open(guestView([], { usage: none }));
    expect(shown('#us-mine')).toBe(true);
    expect(shown('#us-none')).toBe(true);
    expect(all('#us-bar i')).toEqual([]);
    expect($('#us-total').textContent).toBe('0');
  });
});

describe('the list page', () => {
  it('the open projects and the archived ones apart; a new one takes the only repository of its channel', async () => {
    server = {
      view: {
        projects: [
          {
            id: 'p1',
            name: '<b>One</b>',
            mine: true,
            goal: 'First line\nsecond',
            counts: { answer: 2 },
            costUsd: 3,
            lastActivityAt: 1,
          },
          { id: 'p3', name: 'Theirs', ownerName: '<i>Lee</i>', counts: {}, costUsd: 0, lastActivityAt: 1 },
          { id: 'p2', name: 'Two', mine: true, counts: {}, costUsd: 0, lastActivityAt: 1, status: 'archived' },
        ],
      },
      memory: null,
      context: CONTEXT,
      reads: [],
    };
    writes = [];
    said = [];
    await openPage(renderProjectsPage(), '/dashboard/projects');
    expect(texts('#pl-live strong')).toEqual(['<b>One</b>']);
    expect(texts('#pl-live .pj-card-goal')).toEqual(['First line']);
    expect($('#pl-live a').getAttribute('href')).toBe('/dashboard/projects/p1');
    expect(texts('#pl-shelved strong')).toEqual(['Two']);
    expect(texts('#pl-others strong')).toEqual(['Theirs']);
    expect(all('#pl-others i:not([data-ui-icon])')).toEqual([]);

    $('#pl-new').click();
    await flush();
    submit('#pf');
    expect(writes).toEqual([]); // no name yet
    type('#pf-name', 'Three');
    pick('#pf-channel', 'C0PRIVATE');
    expect($('#pf-repo').value).toBe('acme/web');
    pick('#pf-channel', 'C0OPEN');
    expect($('#pf-channel-note').textContent).toContain('공개 채널입니다');
    submit('#pf');
    expect(last()).toMatchObject({ method: 'POST', url: '/api/projects' });
    expect(last().body).toEqual({ name: 'Three', channelId: 'C0OPEN' });

    await newView({ projects: [], canCreate: true });
    expect(shown('#pl-empty')).toBe(true);
  });
});
