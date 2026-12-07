// @vitest-environment happy-dom
/**
 * The settings page 노드 tab keeps its list current (owner report 2026-12-07: a node installed while the tab was open
 * never showed — the tab read the list once per page load). Shown again → read again; open → read every ND_REFRESH_MS
 * and when the page comes back into view; an answer older than a later read or than a write (started or finished
 * since) never reaches the screen; the location picker in hand holds the repaint (bounded); a failed refresh keeps the
 * list of the same scope and its error goes with the next good read. Executed from the shipped client code
 * (`NODES_CLIENT_JS`), fake timers throughout, the interval cleared after each case.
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
  ndSetDefault(sel: unknown): Promise<void>;
  ndPickerLeft(): void;
  stop(): void;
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
  sandboxOff: false,
};
const NEW = { ...OLD, id: 'node_new', online: true, lastSeen: '2026-12-07T07:12:22.640Z' };
const OTHER = { ...OLD, id: 'node_other', owner: 'U_OTHER', ownerName: 'someone else', mine: false };

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}
const list = (...nodes: unknown[]) => json({ nodes, all: false });

let fetchMock: ReturnType<typeof vi.fn<(...args: unknown[]) => Promise<Response>>>;
let apiWrite: ReturnType<typeof vi.fn<(...args: unknown[]) => Promise<unknown>>>;
let admin = false;
let hidden = false;
let client: Client;

const body = (): string => doc().getElementById('nd-body')?.innerHTML ?? '';
const status = (): string => doc().getElementById('nd-status')?.textContent ?? '';
const tab = () => doc().querySelector('[data-tab="nodes"]');
async function settle(): Promise<void> {
  await vi.advanceTimersByTimeAsync(0);
}
/** A fetch answer the test releases by hand. */
function held(): { promise: Promise<Response>; answer(r: Response): void } {
  let answer: (r: Response) => void = () => {};
  const promise = new Promise<Response>((resolve) => {
    answer = resolve;
  });
  return { promise, answer: (r) => answer(r) };
}
function button(nodeId: string) {
  const b = doc().createElement('button');
  b.setAttribute('data-node', nodeId);
  return b;
}

beforeEach(() => {
  vi.useFakeTimers();
  admin = false;
  hidden = false;
  Object.defineProperty(doc(), 'hidden', { configurable: true, get: () => hidden });
  doc().body.innerHTML = NODES_TAB_HTML;
  tab().hidden = false;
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
     return { ndShown: ndShown, loadNodes: loadNodes, ndDelete: ndDelete, ndSetDefault: ndSetDefault,
              ndPickerLeft: ndPickerLeft, stop: function () {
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
    () => admin,
    apiWrite,
    async () => true,
    (...args: unknown[]) => fetchMock(...args),
  );
});

afterEach(() => {
  client.stop();
  vi.useRealTimers();
});

describe('settings 노드 tab keeps its list current', () => {
  it('the page hook asks the tab on every show, not only the first', () => {
    const html = renderSettingsPage(SETTINGS_TABS.concat([{ id: 'nodes', label: '노드', icon: 'x' } as never]));
    expect(html).toContain("if (id === 'nodes' && typeof ndShown === 'function') ndShown();");
    expect(html).not.toContain("id === 'nodes' && !_ndLoaded");
  });

  it('a node registered after the tab was first opened shows when the tab is shown again', async () => {
    fetchMock.mockResolvedValueOnce(list(OLD));
    client.ndShown();
    await settle();
    expect(body()).toContain('node_old');
    expect(body()).not.toContain('node_new');

    fetchMock.mockResolvedValueOnce(list(OLD, NEW));
    client.ndShown();
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(body()).toContain('node_new');
    expect(body()).toContain('온라인 1대');
  });

  it('open: read every 15 s; a hidden tab or a hidden page is not read; back in view reads at once; one timer', async () => {
    fetchMock.mockImplementation(async () => list(OLD));
    client.ndShown();
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    fetchMock.mockImplementation(async () => list(OLD, NEW));
    await vi.advanceTimersByTimeAsync(15_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(body()).toContain('node_new');

    tab().hidden = true;
    await vi.advanceTimersByTimeAsync(45_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    tab().hidden = false;

    hidden = true;
    await vi.advanceTimersByTimeAsync(45_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    hidden = false;
    doc().dispatchEvent(new (globalThis as unknown as { Event: typeof Event }).Event('visibilitychange'));
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(3);

    client.ndShown(); // shown again: a read, and still one timer
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });

  it('focus left on a row button (a delete cancelled, a keyboard visit) does not stop the refresh', async () => {
    fetchMock.mockResolvedValueOnce(list(OLD));
    client.ndShown();
    await settle();
    const del = doc().querySelector('#nd-body button.danger');
    del.focus();
    expect(doc().activeElement).toBe(del);

    fetchMock.mockImplementation(async () => list(OLD, NEW));
    await vi.advanceTimersByTimeAsync(15_000);
    expect(body()).toContain('node_new');
  });

  it('the location picker in hand holds the repaint: painted when it lets go, or after 4 held refreshes with focus back', async () => {
    const placed = (...nodes: unknown[]) => json({ nodes, all: false, placement: { defaultNode: null } });
    fetchMock.mockResolvedValueOnce(placed(OLD));
    client.ndShown();
    await settle();
    doc().getElementById('nd-default').focus();

    fetchMock.mockImplementation(async () => placed(OLD, NEW));
    await vi.advanceTimersByTimeAsync(15_000);
    expect(body()).not.toContain('node_new'); // held: the picker is in hand
    doc().getElementById('nd-default').blur(); // it lets go
    client.ndPickerLeft(); // (its onblur)
    expect(body()).toContain('node_new');

    // Held at most ND_HOLD_MAX refreshes in a row, then painted — the focus put back on the new picker.
    fetchMock.mockImplementation(async () => placed(OLD));
    await vi.advanceTimersByTimeAsync(15_000);
    expect(body()).not.toContain('node_new');
    doc().getElementById('nd-default').focus();
    fetchMock.mockImplementation(async () => placed(OLD, NEW));
    for (let i = 0; i < 4; i++) await vi.advanceTimersByTimeAsync(15_000);
    expect(body()).not.toContain('node_new');
    await vi.advanceTimersByTimeAsync(15_000);
    expect(body()).toContain('node_new');
    expect(doc().activeElement?.id).toBe('nd-default');
  });

  it('a read that started before a delete does not bring the deleted node back', async () => {
    fetchMock.mockResolvedValueOnce(list(OLD, NEW));
    client.ndShown();
    await settle();

    const read = held();
    fetchMock.mockImplementationOnce(() => read.promise);
    const pending = client.loadNodes();
    apiWrite.mockResolvedValueOnce({ ok: true, data: {} });
    await client.ndDelete(button('node_old'));
    expect(body()).not.toContain('node_old');

    read.answer(list(OLD, NEW));
    await pending;
    await settle();
    expect(body()).not.toContain('node_old');
    expect(body()).toContain('node_new');
  });

  it('a read that started while the delete was on its way (tab shown again) does not bring the node back', async () => {
    fetchMock.mockResolvedValueOnce(list(OLD, NEW));
    client.ndShown();
    await settle();

    let done: (v: unknown) => void = () => {};
    apiWrite.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          done = resolve;
        }),
    );
    const deleting = client.ndDelete(button('node_old'));
    await settle();

    const read = held();
    fetchMock.mockImplementationOnce(() => read.promise);
    client.ndShown(); // the user comes back to the tab while DELETE is on its way
    await settle();

    done({ ok: true, data: {} }); // the delete lands first
    await deleting;
    expect(body()).not.toContain('node_old');

    read.answer(list(OLD, NEW)); // that read was served before the delete
    await settle();
    expect(body()).not.toContain('node_old');

    // After the write, the refresh shows the server's view again.
    fetchMock.mockImplementation(async () => list(NEW));
    await vi.advanceTimersByTimeAsync(15_000);
    expect(body()).not.toContain('node_old');
    expect(body()).toContain('node_new');
  });

  it('a read during a default-location change does not put the old choice back', async () => {
    const placed = (def: string | null) => json({ nodes: [OLD, NEW], all: false, placement: { defaultNode: def } });
    fetchMock.mockResolvedValueOnce(placed(null));
    client.ndShown();
    await settle();

    let done: (v: unknown) => void = () => {};
    apiWrite.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          done = resolve;
        }),
    );
    const sel = doc().getElementById('nd-default');
    sel.value = 'node_new';
    const setting = client.ndSetDefault(sel);
    const read = held();
    fetchMock.mockImplementationOnce(() => read.promise);
    client.ndShown();
    await settle();
    done({ ok: true });
    await setting;
    read.answer(placed(null)); // served before the PUT
    await settle();
    // (the selected option by its attribute: happy-dom's select.value misreads a later selected option)
    expect(doc().querySelector('#nd-default option[selected]')?.getAttribute('value')).toBe('node_new');
  });

  it('a slow server (each read 16 s) never starves the page: no reads pile up and each answer is painted', async () => {
    fetchMock.mockImplementation(
      () => new Promise<Response>((resolve) => setTimeout(() => resolve(list(OLD, NEW)), 16_000)),
    );
    client.ndShown();
    await vi.advanceTimersByTimeAsync(16_000);
    expect(body()).toContain('node_new');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchMock.mock.calls.length).toBeLessThanOrEqual(3);
    expect(body()).toContain('node_new');
  });

  it('a read that hangs gives up after 20 s, says so, and the refresh goes on', async () => {
    fetchMock.mockResolvedValueOnce(list(OLD));
    client.ndShown();
    await settle();
    fetchMock.mockImplementationOnce(
      (_url: unknown, init: unknown) =>
        new Promise<Response>((_resolve, reject) => {
          (init as { signal: AbortSignal }).signal.addEventListener('abort', () => reject(new Error('aborted')));
        }),
    );
    await vi.advanceTimersByTimeAsync(15_000); // the hung read starts
    await vi.advanceTimersByTimeAsync(20_000); // and gives up
    expect(status()).toContain('불러오지 못했습니다');
    fetchMock.mockImplementation(async () => list(OLD, NEW));
    await vi.advanceTimersByTimeAsync(15_000);
    expect(body()).toContain('node_new');
    expect(status()).toBe('');
  });

  it('a refresh that fails keeps the list and says so; the next good read clears that', async () => {
    fetchMock.mockResolvedValueOnce(list(NEW));
    client.ndShown();
    await settle();
    fetchMock.mockResolvedValueOnce(json({ error: 'boom' }, 500));
    await client.loadNodes();
    expect(body()).toContain('node_new');
    expect(status()).toContain('boom');

    fetchMock.mockResolvedValueOnce(list(OLD, NEW));
    await client.loadNodes();
    expect(body()).toContain('node_old');
    expect(status()).toBe('');
  });

  it('a 200 that is not the list (a login page) keeps the list and its state: a delete afterwards still works', async () => {
    fetchMock.mockResolvedValueOnce(list(OLD, NEW));
    client.ndShown();
    await settle();
    fetchMock.mockResolvedValueOnce(new Response('<html>login</html>', { status: 200 }));
    await client.loadNodes();
    expect(body()).toContain('node_old');
    expect(status()).toContain('응답을 읽지 못했습니다');

    apiWrite.mockResolvedValueOnce({ ok: true, data: {} });
    await client.ndDelete(button('node_old'));
    expect(body()).not.toContain('node_old');
  });

  it('a failed refresh after the scope changed (admin mode off) or after a refusal does not leave the old rows', async () => {
    admin = true;
    fetchMock.mockResolvedValueOnce(json({ nodes: [OLD, OTHER], all: true }));
    client.ndShown();
    await settle();
    expect(body()).toContain('node_other');

    admin = false;
    fetchMock.mockResolvedValueOnce(json({ error: 'boom' }, 500));
    await client.loadNodes();
    expect(body()).not.toContain('node_other');

    fetchMock.mockResolvedValueOnce(list(OLD));
    await client.loadNodes();
    expect(body()).toContain('node_old');
    fetchMock.mockResolvedValueOnce(json({ error: 'forbidden' }, 403));
    await client.loadNodes();
    expect(body()).not.toContain('node_old');
  });

  it('access narrowed while the picker is in hand (admin mode off): the other owners\u2019 rows go at once', async () => {
    admin = true;
    fetchMock.mockResolvedValueOnce(json({ nodes: [OLD, OTHER], all: true, placement: { defaultNode: null } }));
    client.ndShown();
    await settle();
    expect(body()).toContain('node_other');
    doc().getElementById('nd-default').focus();

    admin = false;
    fetchMock.mockImplementation(async () => json({ nodes: [OLD], all: false, placement: { defaultNode: null } }));
    await vi.advanceTimersByTimeAsync(15_000);
    expect(body()).not.toContain('node_other');
  });

  it('a press on a row button while a list waits for the picker: the button stays until the press ends, then the list is painted', async () => {
    const placed = (...nodes: unknown[]) => json({ nodes, all: false, placement: { defaultNode: null } });
    fetchMock.mockResolvedValueOnce(placed(OLD));
    client.ndShown();
    await settle();
    const picker = doc().getElementById('nd-default');
    picker.focus();
    fetchMock.mockImplementation(async () => placed(OLD, NEW));
    await vi.advanceTimersByTimeAsync(15_000);
    expect(body()).not.toContain('node_new'); // waiting for the picker

    const del = doc().querySelector('#nd-body button.danger');
    const Ev = (globalThis as unknown as { Event: typeof Event }).Event;
    del.dispatchEvent(new Ev('pointerdown', { bubbles: true }));
    picker.blur(); // the press takes the focus from the picker
    client.ndPickerLeft();
    expect(del.isConnected).toBe(true); // the click is still to come: the button the user pressed stays
    del.dispatchEvent(new Ev('pointerup', { bubbles: true }));
    expect(del.isConnected).toBe(true); // the click is dispatched right after pointerup, before the repaint
    await settle();
    expect(body()).toContain('node_new');
  });

  it('keyboard focus on a row button: a refresh with nothing new keeps that very button; one with a new node puts focus on the same button', async () => {
    fetchMock.mockImplementation(async () => list(OLD));
    client.ndShown();
    await settle();
    const del = doc().querySelector('#nd-body button.danger');
    del.focus();

    await vi.advanceTimersByTimeAsync(15_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(del.isConnected).toBe(true);
    expect(doc().activeElement).toBe(del);

    fetchMock.mockImplementation(async () => list(OLD, NEW));
    await vi.advanceTimersByTimeAsync(15_000);
    expect(body()).toContain('node_new');
    expect(del.isConnected).toBe(false);
    const now = doc().activeElement;
    expect(now?.getAttribute('data-node')).toBe('node_old');
    expect(String(now?.className)).toContain('danger');
  });
});
