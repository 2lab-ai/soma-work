// @vitest-environment happy-dom
/**
 * RN-10a (#1675) — the settings 노드 tab shows a node's agent version and what became of its agent update, next to the
 * node (the shipped client code, `NODES_CLIENT_JS`): updating · waiting for its turn to end · updated (version) · update
 * failed (the fixed reason code).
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

const UPDATE = (update: unknown) => ({ ...MINE, agentVersion: '0.5.0', update });

describe('RN-10a — the 노드 tab’s agent update', () => {
  it('names the node’s agent version', async () => {
    fetchMock.mockResolvedValue(withPlacement(UPDATE(undefined)));
    await client.loadNodes();
    await settle();
    expect(body()).toContain('에이전트');
    expect(body()).toContain('0.5.0');
  });

  it.each([
    ['offered', { phase: 'offered', version: '0.5.1' }, /업데이트 중[\s\S]*0\.5\.1/],
    ['updating', { phase: 'updating', version: '0.5.1' }, /업데이트 중[\s\S]*0\.5\.1/],
    ['deferred', { phase: 'deferred', version: '0.5.1' }, /업데이트 대기[\s\S]*0\.5\.1/],
    ['updated', { phase: 'updated', version: '0.5.1' }, /업데이트됨[\s\S]*0\.5\.1/],
    ['failed', { phase: 'failed', version: '0.5.1', reason: 'hash-mismatch' }, /업데이트 실패[\s\S]*hash-mismatch/],
  ])('%s: shown next to the node', async (_phase, update, text) => {
    fetchMock.mockResolvedValue(withPlacement(UPDATE(update)));
    await client.loadNodes();
    await settle();
    const head = doc().querySelector('.nd-head')?.innerHTML ?? '';
    expect(head).toMatch(text);
  });

  it('no update known: nothing shown; a reason is escaped, never markup', async () => {
    fetchMock.mockResolvedValue(withPlacement(UPDATE(undefined)));
    await client.loadNodes();
    await settle();
    expect(doc().querySelector('.nd-update')).toBeNull();
    fetchMock.mockResolvedValue(withPlacement(UPDATE({ phase: 'failed', version: '0.5.1', reason: '<b>x</b>' })));
    await client.loadNodes();
    await settle();
    expect(doc().querySelector('.nd-update b')).toBeNull();
  });
});
