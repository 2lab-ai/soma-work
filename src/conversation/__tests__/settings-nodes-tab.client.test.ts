// @vitest-environment happy-dom
/**
 * The settings page 노드 tab keeps its list current (owner report 2026-12-07: a node installed while the tab was open
 * never showed — the tab read the list once per page load). Shown again → read again; open → read again every
 * ND_REFRESH_MS; a read that started before a write (delete) never brings back what the write changed; a failed refresh
 * keeps the list it had. Executed from the shipped client code (`NODES_CLIENT_JS`).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NODES_CLIENT_JS, NODES_TAB_HTML } from '../settings-nodes-tab';
import { renderSettingsPage, SETTINGS_TABS } from '../settings-page';

// biome-ignore lint/suspicious/noExplicitAny: the happy-dom document (the repo's tsconfig has no DOM lib)
const doc = (): any => (globalThis as unknown as { document: unknown }).document;

interface Client {
  ndShown(): void;
  loadNodes(): Promise<void>;
  ndDelete(btn: unknown): Promise<void>;
}

const OLD = {
  id: 'node_old',
  name: 'owner-mac',
  os: 'darwin',
  arch: 'arm64',
  cores: 18,
  memBytes: 68719476736,
  workRoot: '/Users/x/soma-work',
  online: false,
  lastSeen: null,
  mine: true,
};
const NEW = { ...OLD, id: 'node_new', online: true, lastSeen: '2026-12-07T07:12:22.640Z' };

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

let fetchMock: ReturnType<typeof vi.fn<(...args: unknown[]) => Promise<Response>>>;
let apiWrite: ReturnType<typeof vi.fn<(...args: unknown[]) => Promise<unknown>>>;
let client: Client;

function body(): string {
  return doc().getElementById('nd-body')?.innerHTML ?? '';
}
async function settle(): Promise<void> {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

beforeEach(() => {
  doc().body.innerHTML = NODES_TAB_HTML;
  doc().querySelector('[data-tab="nodes"]').hidden = false;
  fetchMock = vi.fn<(...args: unknown[]) => Promise<Response>>();
  apiWrite = vi.fn<(...args: unknown[]) => Promise<unknown>>();
  const esc = (s: unknown) =>
    String(s ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  const groupCard = (title: string, sub: string, inner: string) => `<section>${title} ${sub}${inner}</section>`;
  const make = new Function(
    'esc',
    'escAttr',
    'groupCard',
    'adminModeOn',
    'apiWrite',
    'confirmDialog',
    'fetch',
    `${NODES_CLIENT_JS}
     return { ndShown: typeof ndShown === 'function' ? ndShown : function () { if (!_ndLoaded) loadNodes(); },
              loadNodes: loadNodes, ndDelete: ndDelete };`,
  );
  client = (make as (...args: unknown[]) => Client)(
    esc,
    esc,
    groupCard,
    () => false,
    apiWrite,
    async () => true,
    (...args: unknown[]) => fetchMock(...args),
  );
});

afterEach(() => {
  vi.useRealTimers();
});

describe('settings 노드 tab keeps its list current', () => {
  it('the page hook asks the tab on every show, not only the first', () => {
    const html = renderSettingsPage(SETTINGS_TABS.concat([{ id: 'nodes', label: '노드', icon: 'x' } as never]));
    expect(html).toContain("if (id === 'nodes' && typeof ndShown === 'function') ndShown();");
    expect(html).not.toContain("id === 'nodes' && !_ndLoaded");
  });

  it('a node registered after the tab was first opened shows when the tab is shown again', async () => {
    fetchMock.mockResolvedValueOnce(json({ nodes: [OLD], all: false }));
    client.ndShown();
    await settle();
    expect(body()).toContain('node_old');
    expect(body()).not.toContain('node_new');

    fetchMock.mockResolvedValueOnce(json({ nodes: [OLD, NEW], all: false }));
    client.ndShown();
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(body()).toContain('node_new');
    expect(body()).toContain('온라인 1대');
  });

  it('while the tab stays open the list is read again on its own; a hidden tab is not read', async () => {
    vi.useFakeTimers();
    fetchMock.mockImplementation(async () => json({ nodes: [OLD], all: false }));
    client.ndShown();
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    fetchMock.mockImplementation(async () => json({ nodes: [OLD, NEW], all: false }));
    await vi.advanceTimersByTimeAsync(15_000);
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(body()).toContain('node_new');

    doc().querySelector('[data-tab="nodes"]').hidden = true;
    await vi.advanceTimersByTimeAsync(45_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Shown again: one timer, not two.
    doc().querySelector('[data-tab="nodes"]').hidden = false;
    client.ndShown();
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it('a read that started before a delete does not bring the deleted node back', async () => {
    fetchMock.mockResolvedValueOnce(json({ nodes: [OLD, NEW], all: false }));
    client.ndShown();
    await settle();

    let answer: (r: Response) => void = () => {};
    fetchMock.mockImplementationOnce(() => new Promise<Response>((resolve) => (answer = resolve)));
    const pending = client.loadNodes(); // a refresh on its way, holding both nodes
    apiWrite.mockResolvedValueOnce({ ok: true, data: {} });
    const btn = doc().createElement('button');
    btn.setAttribute('data-node', 'node_old');
    await client.ndDelete(btn);
    expect(body()).not.toContain('node_old');

    answer(json({ nodes: [OLD, NEW], all: false })); // read before the delete reached the server
    await pending;
    await settle();
    expect(body()).not.toContain('node_old');
    expect(body()).toContain('node_new');
  });

  it('a refresh that fails keeps the list it had and says so', async () => {
    fetchMock.mockResolvedValueOnce(json({ nodes: [NEW], all: false }));
    client.ndShown();
    await settle();
    fetchMock.mockResolvedValueOnce(json({ error: 'boom' }, 500));
    await client.loadNodes();
    await settle();
    expect(body()).toContain('node_new');
    expect(doc().getElementById('nd-status')?.textContent).toContain('boom');
  });
});
