// @vitest-environment happy-dom
/**
 * RN-9 (#1540, D6-a) — the settings 노드 tab's allowed roots, as the shipped client code (`NODES_CLIENT_JS`) shows and
 * changes them: on each node of mine (only when the server says the user placements are on) its roots, each with a remove
 * button, and a note when the node's agent is too old for checkouts; the add form sits with the location picker — the
 * part of the page a refresh leaves alone while it is in hand, and whose typed path a repaint keeps.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NODES_CLIENT_JS, NODES_TAB_HTML } from '../settings-nodes-tab';

// biome-ignore lint/suspicious/noExplicitAny: the happy-dom document (the repo's tsconfig has no DOM lib)
const doc = (): any => (globalThis as unknown as { document: unknown }).document;

interface Client {
  ndShown(): void;
  loadNodes(): Promise<void>;
  ndAddRoot(): Promise<void>;
  ndRemoveRoot(btn: unknown): Promise<void>;
  stop(): void;
}

const MINE = {
  id: 'node_mine',
  name: 'owner-mac',
  os: 'darwin',
  arch: 'arm64',
  cores: 8,
  memBytes: 1,
  workRoot: '/Users/me/soma-work',
  online: true,
  lastSeen: null,
  mine: true,
  sandboxOff: false,
  allowedRoots: ['/Users/me/src'],
  checkouts: true,
};
const THEIRS = { ...MINE, id: 'node_theirs', mine: false, allowedRoots: undefined, checkouts: undefined };

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const withPlacement = (...nodes: unknown[]) => json({ nodes, all: false, placement: { defaultNode: null } });

let fetchMock: ReturnType<typeof vi.fn<(...args: unknown[]) => Promise<Response>>>;
let apiWrite: ReturnType<typeof vi.fn<(...args: unknown[]) => Promise<unknown>>>;
let client: Client;

const body = (): string => doc().getElementById('nd-body')?.innerHTML ?? '';
const settle = () => vi.advanceTimersByTimeAsync(0);

beforeEach(() => {
  vi.useFakeTimers();
  Object.defineProperty(doc(), 'hidden', { configurable: true, get: () => false });
  doc().body.innerHTML = NODES_TAB_HTML;
  doc().querySelector('[data-tab="nodes"]').hidden = false;
  fetchMock = vi.fn<(...args: unknown[]) => Promise<Response>>();
  apiWrite = vi.fn<(...args: unknown[]) => Promise<unknown>>();
  const esc = (v: unknown) =>
    String(v ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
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
     return { ndShown: ndShown, loadNodes: loadNodes, ndAddRoot: ndAddRoot, ndRemoveRoot: ndRemoveRoot,
              stop: function () {
                clearInterval(_ndTimer);
                _ndTimer = null;
                document.removeEventListener('visibilitychange', ndVisible);
                document.removeEventListener('pointerdown', ndPointerDown, true);
                document.removeEventListener('pointerup', ndPointerUp, true);
                document.removeEventListener('pointercancel', ndPointerUp, true);
              } };`,
  ) as (...args: unknown[]) => Client;
  client = make(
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
  client.stop();
  vi.useRealTimers();
});

describe('RN-9 — the 노드 tab’s allowed roots', () => {
  it('shows my node’s roots with a remove button, none on someone else’s row; an old agent gets a note', async () => {
    fetchMock.mockResolvedValue(withPlacement(MINE, { ...THEIRS }));
    await client.loadNodes();
    await settle();
    expect(body()).toContain('/Users/me/src');
    expect(doc().querySelectorAll('[data-kind="root"]').length).toBe(1);
    fetchMock.mockResolvedValue(withPlacement({ ...MINE, checkouts: false }));
    await client.loadNodes();
    await settle();
    expect(body()).toMatch(/업데이트/);
  });

  it('adds a root on the node picked, and the answer’s roots are shown; the field is emptied', async () => {
    fetchMock.mockResolvedValue(withPlacement(MINE));
    await client.loadNodes();
    await settle();
    doc().getElementById('nd-root-path').value = '/Users/me/work';
    apiWrite.mockResolvedValue({
      ok: true,
      data: { ok: true, root: '/Users/me/work', allowedRoots: ['/Users/me/src', '/Users/me/work'] },
    });
    await client.ndAddRoot();
    await settle();
    expect(apiWrite).toHaveBeenCalledWith('POST', '/api/remote-nodes/node_mine/roots', { root: '/Users/me/work' });
    expect(body()).toContain('/Users/me/work');
    expect(doc().getElementById('nd-root-path').value).toBe('');
  });

  it('a refused root says why and keeps what was typed', async () => {
    fetchMock.mockResolvedValue(withPlacement(MINE));
    await client.loadNodes();
    await settle();
    doc().getElementById('nd-root-path').value = '/Users/me/alias';
    apiWrite.mockResolvedValue({ ok: false, error: '허용 루트 `/Users/me/alias`는 링크입니다' });
    await client.ndAddRoot();
    await settle();
    expect(doc().getElementById('nd-status').textContent).toMatch(/링크/);
    expect(doc().getElementById('nd-root-path').value).toBe('/Users/me/alias');
  });

  it('a typed path survives a refresh that repaints the form', async () => {
    fetchMock.mockResolvedValue(withPlacement(MINE));
    await client.loadNodes();
    await settle();
    doc().getElementById('nd-root-path').value = '/Users/me/half-typed';
    fetchMock.mockResolvedValue(withPlacement(MINE, { ...MINE, id: 'node_second', name: 'second-mac' }));
    await client.loadNodes();
    await settle();
    expect(body()).toContain('second-mac');
    expect(doc().getElementById('nd-root-path').value).toBe('/Users/me/half-typed');
  });

  it('removes a root after asking', async () => {
    fetchMock.mockResolvedValue(withPlacement(MINE));
    await client.loadNodes();
    await settle();
    apiWrite.mockResolvedValue({ ok: true, data: { ok: true, allowedRoots: [] } });
    await client.ndRemoveRoot(doc().querySelector('[data-kind="root"]'));
    await settle();
    expect(apiWrite).toHaveBeenCalledWith('POST', '/api/remote-nodes/node_mine/roots/remove', {
      root: '/Users/me/src',
    });
    expect(doc().querySelectorAll('[data-kind="root"]').length).toBe(0);
  });

  it('without the user placements (dispatch off) there is no root to see or add', async () => {
    fetchMock.mockResolvedValue(json({ nodes: [{ ...MINE, allowedRoots: undefined }], all: false }));
    await client.loadNodes();
    await settle();
    expect(doc().getElementById('nd-root-path')).toBeNull();
    expect(doc().querySelectorAll('[data-kind="root"]').length).toBe(0);
  });
});
