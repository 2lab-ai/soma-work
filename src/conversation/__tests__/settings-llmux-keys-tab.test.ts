/**
 * The settings page Claude Code 키 tab, client half: one switch per person — may `key` hand them their llmux key —
 * off for everyone until an admin turns it on, with the key soma-work holds for them beside it (id and dates, never
 * the secret). Turning off a person who is on asks first, because it rotates the key they took.
 * Functions are cut out of the shipped script.
 */

import { describe, expect, it, vi } from 'vitest';
import { LLMUX_KEYS_CLIENT_JS, LLMUX_KEYS_TAB_HTML } from '../settings-llmux-keys-tab';
import { renderSettingsPage, SETTINGS_CLIENT_JS, SETTINGS_TABS } from '../settings-page';

const ALL_JS = `${LLMUX_KEYS_CLIENT_JS}\n${SETTINGS_CLIENT_JS}`;

function clientFn(name: string): string {
  const plain = ALL_JS.indexOf(`\nfunction ${name}(`);
  const start = plain >= 0 ? plain : ALL_JS.indexOf(`\nasync function ${name}(`);
  if (start < 0) throw new Error(`client function ${name} not found`);
  const end = ALL_JS.indexOf('\n}\n', start);
  return ALL_JS.slice(start + 1, end + 2);
}
function load<T>(fns: string[], inject: Record<string, unknown> = {}): T {
  const names = Object.keys(inject);
  const body = `var _lk = null; var _lkBusy = {}; var _lkUnheld = null; var _lkUnheldBusy = {};\n${fns.map(clientFn).join('\n')}\nreturn { ${fns.join(', ')}, setLk: function (v) { _lk = v; }, getLk: function () { return _lk; }, busy: function () { return _lkBusy; }, setUnheld: function (v) { _lkUnheld = v; }, unheldBusy: function () { return _lkUnheldBusy; } };`;
  return new Function(...names, body)(...names.map((n) => inject[n])) as T;
}

const person = (over: Record<string, unknown> = {}) => ({
  id: 'U_ALICE',
  name: 'Alice',
  admin: false,
  access: false,
  key: {
    id: 'k-alice',
    issuedAtMs: new Date(2026, 10, 1, 9, 5).getTime(),
    rotatedAtMs: new Date(2026, 11, 3, 19, 1).getTime(),
  },
  ...over,
});
const last = <T>(xs: T[]): T | undefined => xs[xs.length - 1];
const ROW = ['lkRow', 'lkKeyText', 'lkDate', 'esc', 'escAttr'];

describe('Claude Code 키 tab — the page', () => {
  it('is an admin-only tab whose data loads the first time it is shown', () => {
    expect(SETTINGS_TABS.find((t) => t.id === 'llmux-keys')).toEqual({
      id: 'llmux-keys',
      label: 'Claude Code 키',
      icon: 'user',
      adminOnly: true,
    });
    const html = renderSettingsPage();
    expect(html).toContain(LLMUX_KEYS_TAB_HTML);
    expect(html).toContain(LLMUX_KEYS_CLIENT_JS);
    // A side column first, then the content (a tab without it spills its content into the 220px side column).
    expect(LLMUX_KEYS_TAB_HTML.indexOf('<aside class="side"')).toBeGreaterThan(-1);
    expect(LLMUX_KEYS_TAB_HTML.indexOf('<aside class="side"')).toBeLessThan(LLMUX_KEYS_TAB_HTML.indexOf('<main>'));
    expect(html).toContain("if (id === 'llmux-keys' && !_lkLoaded) loadLlmuxKeys();");
  });

  it('says what the switch is for: off by default for everyone, soma-work work keeps its own per-person key', () => {
    expect(LLMUX_KEYS_TAB_HTML).toContain('기본은 모두 꺼짐(관리자 포함)');
    expect(LLMUX_KEYS_TAB_HTML).toContain('사람별로 집계');
  });
});

describe('Claude Code 키 tab — a person', () => {
  const r = load<any>(ROW);

  it('off: an unchecked switch; the held key by id and dates, never a secret', () => {
    const html = r.lkRow(person(), true);
    expect(html).toContain('<span class="lk-name">Alice</span>');
    expect(html).toMatch(/<input type="checkbox" role="switch" data-user="U_ALICE" aria-label/);
    expect(html).not.toContain(' checked');
    expect(html).not.toContain(' disabled');
    expect(html).toContain('꺼짐');
    expect(html).toContain('키 k-alice · 발급 2026-11-01 09:05 · 교체 2026-12-03 19:01');
    expect(html).not.toContain('lmk-');
  });

  it('on: a checked switch; an admin is marked; no key held says so', () => {
    const html = r.lkRow(person({ access: true, admin: true, key: null }), true);
    expect(html).toContain(' checked');
    expect(html).toContain('켜짐');
    expect(html).toContain('관리자');
    expect(html).toContain('받은 키 없음');
  });

  it('a key file the bot cannot read: says so instead of that they hold no key', () => {
    const html = r.lkRow(person({ key: null, keyUnreadable: true }), true);
    expect(html).toContain('키 파일을 읽지 못');
    expect(html).not.toContain('받은 키 없음');
  });

  it('without admin mode, or while a change is on its way, the switch cannot move', () => {
    expect(r.lkRow(person(), false)).toContain(' disabled');
    expect(r.lkRow(person(), false)).toContain('관리자 모드를 켜야 바꿀 수 있습니다');
    r.busy().U_ALICE = true;
    expect(r.lkRow(person(), true)).toContain(' disabled');
    delete r.busy().U_ALICE;
  });

  it('a switch-off whose key could not be rotated yet says so and offers a retry', () => {
    const html = r.lkRow(person({ revokePending: true }), true);
    expect(html).toContain('lk-pending');
    expect(html).toContain('이전 키가 아직 쓰입니다');
    expect(html).toMatch(
      /<button type="button" class="btn" data-user="U_ALICE" onclick="lkRetry\(this\)">다시 교체<\/button>/,
    );
    expect(r.lkRow(person({ revokePending: true }), false)).toContain(' disabled');
    expect(r.lkRow(person(), true)).not.toContain('lk-pending');
  });

  it('escapes what the server sends', () => {
    const html = r.lkRow(person({ name: '<b>x</b>', key: { id: '<i>', issuedAtMs: 0 } }), true);
    expect(html).not.toContain('<b>x</b>');
    expect(html).not.toContain('<i>');
  });
});

describe('Claude Code 키 tab — the one-time rotation of everyone’s key', () => {
  const r = load<any>(['lkBulkHtml', 'lkDate', 'esc', 'escAttr']);
  const users = [person(), person({ id: 'U_BOB', name: 'Bob' })];

  it('before it ran: says it runs once, at the next start in llmux mode', () => {
    expect(r.lkBulkHtml(null, users)).toContain('아직 안 했습니다');
  });

  it('a marker that cannot be read says the pass is skipped, as an alert — not that it will run', () => {
    const html = r.lkBulkHtml(null, users, true);
    expect(html).toContain('role="alert"');
    expect(html).toContain('기록 파일을 읽을 수 없어');
    expect(html).not.toContain('아직 안 했습니다');
  });

  it('done: when, how many were rotated, and the llmux keys it left alone by name', () => {
    const html = r.lkBulkHtml(
      {
        done: true,
        runs: 1,
        at: new Date(2026, 11, 3, 19, 1).toISOString(),
        rotated: ['U_ALICE', 'U_BOB'],
        revoked: [],
        failed: [],
        untouched: [{ id: 'k-hand', name: '<jamie>' }],
      },
      users,
    );
    expect(html).toContain('2026-12-03 19:01');
    expect(html).toContain('2명 교체');
    expect(html).toContain('손대지 않은 llmux 키 1개');
    expect(html).toContain('&lt;jamie&gt;');
    expect(html).not.toContain('<jamie>');
  });

  it('failures are named (by the people’s names) and read as an alert', () => {
    const html = r.lkBulkHtml(
      {
        done: false,
        runs: 1,
        at: new Date().toISOString(),
        rotated: ['U_BOB'],
        revoked: [],
        failed: ['U_ALICE'],
        untouched: [],
      },
      users,
    );
    expect(html).toContain('role="alert"');
    expect(html).toContain('Alice');
    expect(html).toContain('다음 시작 때 다시');
  });
});

describe('Claude Code 키 tab — switching', () => {
  function harness(opts: { confirm?: boolean; write?: unknown } = {}) {
    const statuses: Array<[string, boolean]> = [];
    const apiWrite = vi.fn(
      async () => opts.write ?? { ok: true, data: { user: person({ access: false }), rotation: 'rotated' } },
    );
    const confirmDialog = vi.fn(async () => opts.confirm ?? true);
    const r = load<any>(['lkToggle', 'lkRetry', 'lkSave', 'lkUser', 'lkRotationText'], {
      apiWrite,
      confirmDialog,
      renderLlmuxKeys: () => undefined,
      lkStatus: (text: string, isError: boolean) => statuses.push([text, !!isError]),
    });
    return { r, apiWrite, confirmDialog, statuses };
  }
  const input = (checked: boolean) => ({ checked, getAttribute: () => 'U_ALICE' });

  it('turning on saves at once, without asking', async () => {
    const h = harness({ write: { ok: true, data: { user: person({ access: true }), rotation: 'none' } } });
    h.r.setLk({ users: [person()] });
    await h.r.lkToggle(input(true));
    expect(h.confirmDialog).not.toHaveBeenCalled();
    expect(h.apiWrite).toHaveBeenCalledWith('PUT', '/api/settings/llmux-keys/U_ALICE', { access: true });
    expect(h.r.getLk().users[0].access).toBe(true);
    expect(last(h.statuses)).toEqual(['Alice: key로 Claude Code 키를 받을 수 있습니다', false]);
  });

  it('turning off a person who is on and holds a key asks first, then says the key was rotated', async () => {
    const h = harness();
    h.r.setLk({ users: [person({ access: true })] });
    await h.r.lkToggle(input(false));
    expect(h.confirmDialog).toHaveBeenCalledWith(expect.objectContaining({ action: '끄고 키 교체' }));
    expect(h.apiWrite).toHaveBeenCalledWith('PUT', '/api/settings/llmux-keys/U_ALICE', { access: false });
    expect(last(h.statuses)?.[0]).toContain('가진 키를 교체했습니다');
  });

  it('turning off someone who is on asks first even when the page shows no key (one may have been issued since)', async () => {
    const h = harness();
    h.r.setLk({ users: [person({ access: true, key: null })] });
    await h.r.lkToggle(input(false));
    expect(h.confirmDialog).toHaveBeenCalled();
  });

  it('cancelling the question puts the switch back and saves nothing', async () => {
    const h = harness({ confirm: false });
    h.r.setLk({ users: [person({ access: true })] });
    const el = input(false);
    await h.r.lkToggle(el);
    expect(el.checked).toBe(true);
    expect(h.apiWrite).not.toHaveBeenCalled();
  });

  it('a second switch while a save is on its way sends nothing; the switch works again once it returns', async () => {
    let finish: (v: unknown) => void = () => undefined;
    const apiWrite = vi.fn(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const r = load<any>(['lkToggle', 'lkSave', 'lkUser', 'lkRotationText'], {
      apiWrite,
      confirmDialog: async () => true,
      renderLlmuxKeys: () => undefined,
      lkStatus: () => undefined,
    });
    r.setLk({ users: [person()] });
    const first = r.lkToggle(input(true));
    await Promise.resolve();
    expect(r.busy().U_ALICE).toBe(true);
    await r.lkToggle(input(false));
    expect(apiWrite).toHaveBeenCalledTimes(1);
    finish({ ok: false, error: '연결 오류' });
    await first;
    expect(r.busy().U_ALICE).toBeUndefined();
    const third = r.lkToggle(input(true));
    await Promise.resolve();
    expect(apiWrite).toHaveBeenCalledTimes(2);
    finish({ ok: true, data: { user: person({ access: true }), rotation: 'none' } });
    await third;
    expect(r.getLk().users[0].access).toBe(true);
  });

  it('turning off someone who was on, with nothing rotated, says no key was held', async () => {
    const h = harness({ write: { ok: true, data: { user: person({ key: null }), rotation: 'none' } } });
    h.r.setLk({ users: [person({ access: true, key: null })] });
    await h.r.lkToggle(input(false));
    expect(last(h.statuses)?.[0]).toContain('교체할 키가 없습니다');
  });

  it('retry sends the switch-off again', async () => {
    const h = harness();
    h.r.setLk({ users: [person({ revokePending: true })] });
    await h.r.lkRetry({ getAttribute: () => 'U_ALICE' });
    expect(h.apiWrite).toHaveBeenCalledWith('PUT', '/api/settings/llmux-keys/U_ALICE', { access: false });
  });

  it('a rotation the bot could not save is reported as an error: the old key is dead and the new one may be lost', async () => {
    const h = harness({ write: { ok: true, data: { user: person(), rotation: 'unsaved' } } });
    h.r.setLk({ users: [person({ access: true })] });
    await h.r.lkToggle(input(false));
    expect(last(h.statuses)?.[1]).toBe(true);
    expect(last(h.statuses)?.[0]).toContain('이전 키는 더는 쓸 수 없습니다');
    expect(last(h.statuses)?.[0]).toContain('저장하지 못했습니다');
  });

  it('a failed rotation is reported as an error; a refused save says why', async () => {
    const h = harness({ write: { ok: true, data: { user: person(), rotation: 'failed' } } });
    h.r.setLk({ users: [person({ access: true })] });
    await h.r.lkToggle(input(false));
    expect(last(h.statuses)?.[1]).toBe(true);
    expect(last(h.statuses)?.[0]).toContain('키 교체에 실패');
    expect(last(h.statuses)?.[0]).toContain('다시 교체');

    const refused = harness({
      write: { ok: false, error: '관리자 모드를 켜야 Claude Code 키 권한을 바꿀 수 있습니다' },
    });
    refused.r.setLk({ users: [person()] });
    await refused.r.lkToggle(input(true));
    expect(last(refused.statuses)).toEqual([
      'Alice: 저장하지 못했습니다 — 관리자 모드를 켜야 Claude Code 키 권한을 바꿀 수 있습니다',
      true,
    ]);
    expect(refused.r.getLk().users[0].access).toBe(false);
  });
});

describe('Claude Code 키 tab — llmux keys this soma-work does not hold', () => {
  const r = load<any>(['lkUnheldHtml', 'lkDate', 'esc', 'escAttr', 'groupCard']);
  const rotatedAt = new Date(2026, 11, 3, 19, 1).getTime();

  it('lists them by name and id, each with a rotate button; one rotated before says when — never a secret', () => {
    r.setUnheld({
      keys: [
        { id: 'k-hand', name: '<jamie>' },
        { id: 'k-old', name: 'old-laptop', rotatedAtMs: rotatedAt },
      ],
    });
    const html = r.lkUnheldHtml(true);
    expect(html).toContain('&lt;jamie&gt;');
    expect(html).not.toContain('<jamie>');
    expect(html).toContain('k-hand');
    expect(html).toMatch(/<button type="button" class="btn" data-key="k-hand"[^>]*onclick="lkRotateUnheld\(this\)"/);
    expect(html).toContain('교체 2026-12-03 19:01');
    expect(html).not.toContain(' disabled');
    expect(html).not.toContain('lmk-');
  });

  it('without admin mode, or while that key is being rotated, its button cannot be pressed', () => {
    r.setUnheld({ keys: [{ id: 'k-hand', name: 'jamie' }] });
    expect(r.lkUnheldHtml(false)).toContain(' disabled');
    r.unheldBusy()['k-hand'] = true;
    expect(r.lkUnheldHtml(true)).toContain(' disabled');
    delete r.unheldBusy()['k-hand'];
  });

  it('loading, a listing that failed (as an alert), and none at all each say so', () => {
    r.setUnheld(null);
    expect(r.lkUnheldHtml(true)).toContain('불러오는 중');
    r.setUnheld({ error: 'llmux에서 키 목록을 읽지 못했습니다' });
    expect(r.lkUnheldHtml(true)).toContain('role="alert"');
    expect(r.lkUnheldHtml(true)).toContain('llmux에서 키 목록을 읽지 못했습니다');
    r.setUnheld({ keys: [] });
    expect(r.lkUnheldHtml(true)).toContain('없습니다');
  });
});

describe('Claude Code 키 tab — rotating a key this soma-work does not hold', () => {
  function harness(opts: { confirm?: boolean; write?: unknown } = {}) {
    const statuses: Array<[string, boolean]> = [];
    const apiWrite = vi.fn(async () => opts.write ?? { ok: true, data: { ok: true, result: 'rotated' } });
    const confirmDialog = vi.fn(async (_c: { title: string; body: string; action: string }) => opts.confirm ?? true);
    const loadLlmuxUnheld = vi.fn(async () => undefined);
    const r = load<any>(['lkRotateUnheld', 'lkUnheldKey'], {
      apiWrite,
      confirmDialog,
      loadLlmuxUnheld,
      renderLlmuxKeys: () => undefined,
      lkStatus: (text: string, isError: boolean) => statuses.push([text, !!isError]),
    });
    r.setUnheld({ keys: [{ id: 'k-hand', name: 'jamie-laptop' }] });
    return { r, apiWrite, confirmDialog, loadLlmuxUnheld, statuses };
  }
  const btn = { getAttribute: () => 'k-hand' };

  it('asks first — whoever uses the key loses it, and the new secret goes to nobody — then rotates and reloads', async () => {
    const h = harness();
    await h.r.lkRotateUnheld(btn);
    expect(h.confirmDialog).toHaveBeenCalledWith(
      expect.objectContaining({ title: expect.stringContaining('jamie-laptop'), action: '키 교체' }),
    );
    expect(h.confirmDialog.mock.calls[0]?.[0].body).toContain('아무에게도 보내지 않습니다');
    expect(h.apiWrite).toHaveBeenCalledWith('POST', '/api/settings/llmux-keys/unheld/k-hand/rotate', {});
    expect(last(h.statuses)).toEqual([expect.stringContaining('jamie-laptop: 키를 교체했습니다'), false]);
    expect(h.loadLlmuxUnheld).toHaveBeenCalled();
    expect(h.r.unheldBusy()['k-hand']).toBeUndefined();
  });

  it('cancelling sends nothing', async () => {
    const h = harness({ confirm: false });
    await h.r.lkRotateUnheld(btn);
    expect(h.apiWrite).not.toHaveBeenCalled();
  });

  it('a refusal or failure is reported as an error with the reason', async () => {
    const h = harness({ write: { ok: false, error: 'llmux가 키를 교체하지 않았습니다 — 이전 키가 아직 쓰입니다' } });
    await h.r.lkRotateUnheld(btn);
    expect(last(h.statuses)).toEqual([
      'jamie-laptop: 교체하지 못했습니다 — llmux가 키를 교체하지 않았습니다 — 이전 키가 아직 쓰입니다',
      true,
    ]);
  });

  it('a second press while one is on its way sends nothing; once it returns the button works again', async () => {
    let finish: (v: unknown) => void = () => undefined;
    const { r, apiWrite, confirmDialog } = harness();
    apiWrite.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }) as never,
    );
    const first = r.lkRotateUnheld(btn);
    await vi.waitFor(() => expect(apiWrite).toHaveBeenCalledTimes(1));
    await r.lkRotateUnheld(btn);
    expect(confirmDialog).toHaveBeenCalledTimes(1);
    expect(apiWrite).toHaveBeenCalledTimes(1);
    finish({ ok: true, data: { ok: true, result: 'rotated' } });
    await first;
    expect(r.unheldBusy()['k-hand']).toBeUndefined();
    const again = r.lkRotateUnheld(btn);
    await vi.waitFor(() => expect(apiWrite).toHaveBeenCalledTimes(2));
    finish({ ok: true, data: { ok: true, result: 'rotated' } });
    await again;
  });
});
