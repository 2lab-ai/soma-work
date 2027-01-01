/**
 * Dashboard "New task" — the client (SSOT 2026-10-23 T1, T3–T12).
 *
 * Two halves, same harnesses as the other dashboard client suites:
 *   - structure: the page served at GET /dashboard carries every control the
 *     composer needs, laid out differently for PC (top-bar button + centered
 *     dialog) and phones (floating button + full-screen sheet, camera capture,
 *     44px targets, 16px text so iOS does not zoom), with motion that stops
 *     under prefers-reduced-motion;
 *   - behaviour: the shipped client functions, cut out of
 *     renderDashboardPage()'s template literal and cooked exactly as the
 *     browser receives them, run against plain inputs.
 *
 * Layout in a real browser (Chromium + WebKit, 360–1280px) is receipted by
 * scripts/screenshot-new-task.ts.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { dictationFn } from '../__fixtures__/dictation-fn';

const DASHBOARD_TS = readFileSync(join(__dirname, '..', 'dashboard.ts'), 'utf-8');
const TEMPLATE = DASHBOARD_TS.slice(DASHBOARD_TS.indexOf('function renderDashboardPage('));

function cook(fragment: string): string {
  if (fragment.includes('`') || fragment.includes('${')) throw new Error('fragment is not a plain template slice');
  return new Function(`return \`${fragment}\`;`)() as string;
}
function clientFn(name: string): string {
  const plain = TEMPLATE.indexOf(`\nfunction ${name}(`);
  const start = plain >= 0 ? plain : TEMPLATE.indexOf(`\nasync function ${name}(`);
  if (start < 0) return dictationFn(name);
  const end = TEMPLATE.indexOf('\n}\n', start);
  return cook(TEMPLATE.slice(start + 1, end + 2));
}
function load<T>(fns: string[]): T {
  return new Function(`${fns.map(clientFn).join('\n')}\nreturn { ${fns.join(', ')} };`)() as T;
}
/** `load` with the page globals the functions read, given as values. */
function loadWith<T>(fns: string[], globals: Record<string, unknown>): T {
  const names = Object.keys(globals);
  const body = `${fns.map(clientFn).join('\n')}\nreturn { ${fns.join(', ')} };`;
  return new Function(...names, body)(...names.map((n) => globals[n])) as T;
}

const NT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'];
/** The page constants the picker helpers read (EFFORT_LEVELS: every level the app sets; the SDK five without a menu). */
const NT_GLOBALS = { EFFORT_LEVELS: [...NT_LEVELS, 'ultra'], SDK_EFFORT_LEVELS: NT_LEVELS };

// ── Served page ──────────────────────────────────────────────────────

const mockConfig = {
  conversation: {
    summaryModel: 'claude-haiku-4-20250414',
    viewerHost: '127.0.0.1',
    viewerPort: 0,
    viewerUrl: '',
    viewerToken: 'test-token',
  },
  oauth: {
    google: { clientId: '', clientSecret: '' },
    microsoft: { clientId: '', clientSecret: '' },
    jwtSecret: '',
    jwtExpiresIn: 604800,
  },
};
vi.mock('../../config', () => ({ config: mockConfig }));
vi.mock('../../env-paths', () => ({ IS_DEV: true, DATA_DIR: '/tmp/test-data' }));
vi.mock('../recorder', () => ({
  listConversations: vi.fn().mockResolvedValue([]),
  getConversation: vi.fn().mockResolvedValue(null),
  getTurnRawContent: vi.fn().mockResolvedValue(null),
}));
vi.mock('../viewer', () => ({
  renderConversationListPage: vi.fn().mockReturnValue('<html></html>'),
  renderConversationViewPage: vi.fn().mockReturnValue('<html></html>'),
}));
vi.mock('../../session-archive', () => ({
  getArchiveStore: () => ({ listRecent: () => [] }),
}));

let html = '';
let css = '';
let kit = '';
let script = '';

beforeAll(async () => {
  const webServer = await import('../web-server');
  await webServer.startWebServer({ listen: false });
  const res = await webServer.injectWebServer({
    method: 'GET',
    url: '/dashboard',
    headers: { Authorization: 'Bearer test-token' },
  });
  expect(res.statusCode).toBe(200);
  html = res.body;
  css = html.match(/<style>([\s\S]*?)<\/style>/)![1];
  kit = html.match(/<style id="ui-kit">([\s\S]*?)<\/style>/)![1];
  script = html.match(/<script>([\s\S]*?)<\/script>/)![1];
  (globalThis as any).__stopNewTaskServer = webServer.stopWebServer;
}, 180_000);

afterAll(async () => {
  await (globalThis as any).__stopNewTaskServer?.();
});

/** The body of every CSS rule block whose prelude contains `prelude`. */
function mediaBlock(prelude: string): string {
  const at = css.indexOf(prelude);
  if (at < 0) throw new Error(`no CSS block for ${prelude}`);
  let depth = 0;
  for (let i = css.indexOf('{', at); i < css.length; i++) {
    if (css[i] === '{') depth++;
    else if (css[i] === '}' && --depth === 0) return css.slice(at, i + 1);
  }
  throw new Error('unbalanced CSS');
}

describe('T1 — the New task entry is always in reach, calm', () => {
  it('PC: a primary button sits in the app bar (its actions slot, before the status) with a Ctrl+N shortcut', () => {
    const bar = html.slice(html.indexOf('<ui-app-bar id="app-bar"'), html.indexOf('</ui-app-bar>'));
    expect(bar).toMatch(/<button[^>]*id="new-task-btn" slot="actions"[^>]*aria-keyshortcuts="Control\+N"/);
    expect(bar).toMatch(/id="new-task-btn"[^>]*title="새 작업 \(Ctrl\+N\)"/);
    expect(bar).toMatch(/id="new-task-btn"[^>]*onclick="openNewTask\(\)"/);
  });

  it('phones: the kit’s extended FAB (D7 H-10), clear of the home indicator; it folds to the round button on a scroll down', () => {
    // The glyph slot (<i data-ui-icon="plus">) is filled with the icon set's svg as the page is served.
    expect(html).toMatch(
      /<button type="button" class="ui-fab is-extended new-task-fab" id="new-task-fab" aria-label="[^"]+" onclick="openNewTask\(\)"><svg[^>]*>[\s\S]*?<\/svg><span>새 작업<\/span><\/button>/,
    );
    expect(kit).toMatch(/\.ui-fab \{[^}]*position: fixed;[^}]*env\(safe-area-inset-bottom\)/);
    expect(kit).toContain('.ui-fab.is-extended.is-folded > span { max-width: 0; opacity: 0; }');
    // The page keeps only when it shows (phones; PC once the bar's button scrolled away) and its layer.
    expect(css).toContain('.new-task-fab.ui-fab { display: none; z-index: 60; }');
    expect(css).toContain('.new-task-fab.is-floating { display: inline-flex; }');
    expect(script).toContain("fab.classList.toggle('is-folded', y > lastY && y > 80);");
    expect(script).toContain("fab.classList.toggle('is-floating', !entries[0].isIntersecting);");
    for (const gone of ['is-compact', 'nt-fab-icon', 'nt-fab-label', 'nt-fab-in'])
      expect(html, gone).not.toContain(gone);
  });

  it('below 640px the top-bar button gives way to the floating button', () => {
    const phone = mediaBlock('@media (max-width: 639px) {\n  /* New task');
    expect(phone).toMatch(/\.new-task-btn\s*\{[^}]*display:\s*none/);
    expect(phone).toContain('.new-task-fab.ui-fab { display: inline-flex; }');
  });

  // Tone pass P3 (ui.2lab.ai: one calm ink primary, no decorative motion): the entry no longer
  // animates on its own — no sheen, pulse, glow, ring or hover lift; the FAB arrives once.
  it('both entries are the calm ink primary; the FAB arrives once (0.95 → 1, 240ms); reduced motion stills it', () => {
    for (const gone of [
      /@keyframes nt-sheen/,
      /@keyframes nt-pulse/,
      /@keyframes nt-ring/,
      /conic-gradient/,
      /\.new-task-btn::(before|after)/,
      /\.new-task-fab::after/,
    ])
      expect(css, String(gone)).not.toMatch(gone);
    expect(css).not.toMatch(/\.new-task-btn\s*\{[^}]*animation:/);
    expect(css).not.toMatch(/\.new-task-btn:hover\s*\{[^}]*transform/);
    // D1: the top-bar entry is the kit's ink primary (.ui-btn.is-primary, ui-kit.css) with a kit key for Ctrl+N.
    expect(html).toMatch(/<button type="button" class="ui-btn is-primary new-task-btn" id="new-task-btn"/);
    expect(kit).toMatch(
      /\.ui-btn\.is-primary \{ background: var\(--ui-ib-text\); border-color: var\(--ui-ib-text\); color: var\(--ui-ib-card\); \}/,
    );
    // D7 (H-10): the FAB is the kit's — its ink face and its one arrival are ui-kit.css's.
    expect(kit).toMatch(/\.ui-fab \{[^}]*background: var\(--ui-ib-text\);[^}]*animation: ui-fab-in /);
    expect(kit).toContain('@keyframes ui-fab-in');
    expect(css).not.toContain('nt-fab-in');
    // D2: 작업 시작 is <ui-composer>'s send button (its ink primary, data.submitLabel).
    expect(script).toContain("submitLabel: '작업 시작',");
    expect(html).toMatch(
      /id="new-task-btn"[^>]*>[\s\S]*?<kbd class="ui-kbd nt-kbd" aria-hidden="true">Ctrl\+N<\/kbd><\/button>/,
    );
    // Reduced motion: the FAB's arrival and fold are stilled by the kit's own rule; the page's block is gone.
    expect(css).not.toContain('@media (prefers-reduced-motion: reduce) {\n  /* New task');
    expect(kit).toContain('.ui-fab.is-extended, .ui-fab.is-extended > span { transition: none; }');
  });

  it('pressing Ctrl+N (outside a text field) or the buttons opens the composer', () => {
    expect(script).toContain('function openNewTask(');
    expect(script).toContain('if (ntIsNewTaskKey(e) && !ntIsTypingTarget(ntKeyTarget(e))) {');
    // The key hint follows the platform, like the send hint: ⌃N on a Mac, Ctrl+N elsewhere.
    expect(script).toContain("if (nkbd) nkbd.textContent = isMac ? '⌃N' : 'Ctrl+N';");
  });

  it('Ctrl+N typed in a composer (its textarea is in a shadow root) is left to the field', () => {
    const fns = loadWith<{ ntIsTypingTarget(t: unknown): boolean; ntKeyTarget(e: unknown): unknown }>(
      ['ntIsTypingTarget', 'ntKeyTarget'],
      { document: { querySelector: () => null }, artViewerIsOpen: () => false },
    );
    const host = { tagName: 'UI-COMPOSER' };
    const field = { tagName: 'TEXTAREA' };
    // The document hears the key retargeted to the host — not a text field by its tag.
    expect(fns.ntIsTypingTarget(host)).toBe(false);
    // composedPath()[0] is the textarea inside <ui-composer>'s shadow root.
    expect(fns.ntKeyTarget({ target: host, composedPath: () => [field, host] })).toBe(field);
    expect(fns.ntIsTypingTarget(fns.ntKeyTarget({ target: host, composedPath: () => [field, host] }))).toBe(true);
    // No composedPath (or an empty one): the event's own target.
    expect(fns.ntKeyTarget({ target: host })).toBe(host);
    expect(fns.ntKeyTarget({ target: host, composedPath: () => [] })).toBe(host);
  });

  it('only Ctrl+N is the New task key — a bare N, ⌘N, Shift or Alt with it, or an IME composition is not', () => {
    const { ntIsNewTaskKey } = load<{ ntIsNewTaskKey(e: Record<string, unknown>): boolean }>(['ntIsNewTaskKey']);
    const key = (k: string, mods: Record<string, boolean> = {}) =>
      ntIsNewTaskKey({
        key: k,
        ctrlKey: false,
        metaKey: false,
        altKey: false,
        shiftKey: false,
        isComposing: false,
        ...mods,
      });
    expect(key('n', { ctrlKey: true })).toBe(true);
    expect(key('N', { ctrlKey: true })).toBe(true); // Caps Lock on
    expect(key('n')).toBe(false); // the bare key types into the page — it no longer opens anything
    expect(key('N')).toBe(false);
    expect(key('n', { metaKey: true })).toBe(false); // ⌘N is the browser's new window
    expect(key('n', { ctrlKey: true, metaKey: true })).toBe(false);
    expect(key('n', { ctrlKey: true, shiftKey: true })).toBe(false);
    expect(key('n', { ctrlKey: true, altKey: true })).toBe(false);
    expect(key('n', { ctrlKey: true, isComposing: true })).toBe(false);
    expect(key('m', { ctrlKey: true })).toBe(false);
    expect(ntIsNewTaskKey({ ctrlKey: true })).toBe(false); // no key at all
    // A Korean (or other non-Latin) input source can report the letter it types; the key's place (KeyN) says N.
    expect(key('ㅜ', { ctrlKey: true, code: 'KeyN' } as never)).toBe(true);
    expect(key('т', { ctrlKey: true, code: 'KeyN' } as never)).toBe(true);
    expect(key('ㅜ', { code: 'KeyN' } as never)).toBe(false); // still needs Ctrl
    expect(key('ㅜ', { ctrlKey: true, code: 'KeyM' } as never)).toBe(false);
    // A Latin layout keeps its own letter: Dvorak's Ctrl+B sits on KeyN and is not New task.
    expect(key('b', { ctrlKey: true, code: 'KeyN' } as never)).toBe(false);
  });
});

describe('T3–T11 — the composer, in the order of the sketch', () => {
  it('is one @2lab.ai/ui <ui-dialog> (D4 H-01) with the form kept whole inside; the page keeps no dialog of its own', () => {
    expect(html).toContain(
      '<ui-dialog id="nt-dialog" class="nt-dialog" heading="새 작업" size="lg" size-phone="full" lang="ko">',
    );
    expect(html).toMatch(/<form[^>]*id="nt-form"/);
    // The form is the dialog's body: the element draws the heading and ✕, so the page's head row is gone.
    expect(html).not.toMatch(/<dialog[^>]*id="nt-dialog"/);
    expect(html).not.toContain('class="nt-head"');
    expect(html).not.toContain('nt-head-hint');
    // show() / hide() open and close it; Esc, the scrim and ✕ arrive as ui-close; no native showModal, no soft-close
    // timer, no is-shown class of the page's.
    const open = clientFn('openNewTask');
    expect(open).toContain('dlg.show();');
    expect(open).not.toContain('showModal');
    expect(clientFn('closeNewTask')).toContain('dlg.hide();');
    // D6b (D4 G6-2): the page hears the exit's end (ui-closed, after every close — the person's and hide()'s),
    // not the ask (ui-close): the FAB comes back once the sheet has gone.
    expect(script).toContain("dlg.addEventListener('ui-closed', function () {");
    expect(script).not.toContain("dlg.addEventListener('ui-close', function () {");
    for (const gone of ['is-shown', "dlg.addEventListener('cancel'", 'ntSyncViewport', '--nt-vvh', '--nt-vvt']) {
      expect(script, gone).not.toContain(gone);
    }
    // Ctrl+N does nothing while a <ui-dialog> is up.
    expect(clientFn('ntIsTypingTarget')).toContain("document.querySelector('dialog[open], ui-dialog[open]')");
  });

  it('row 1: model and effort are one <ui-model-picker> (with the battery), then the kit select chips; the battery is <ui-meter shape="battery">', () => {
    const row = html.slice(html.indexOf('class="nt-config"'), html.indexOf('class="nt-toggles"'));
    const order = ['id="nt-picker"', 'id="nt-battery"', 'id="nt-channel"'].map((id) => row.indexOf(id));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    // The session menu's element: one trigger, one menu with the models and the levels each model runs.
    expect(row).toContain(
      '<ui-model-picker id="nt-picker" class="nt-picker" lang="ko"><span class="mp-fallback">모델</span></ui-model-picker>',
    );
    for (const gone of ['id="nt-model"', 'id="nt-effort"', 'ntOnModelChange', 'ntOnEffortChange', 'nt-chip-effort']) {
      expect(html, gone).not.toContain(gone);
    }
    expect(html).toContain('<script type="module" src="/dashboard/ui/model-picker.js?v=');
    // channel / folder carry the classes main's task mode hides and shows them by (#605: a dashboard task has
    // no channel; it has a folder — and its picker hides the effort control).
    expect(row).toContain(
      '<label class="ui-select-chip nt-chip-folder" id="nt-folder-chip" hidden><span>폴더</span><select id="nt-folder" onchange="ntOnFolderChange()"></select></label>',
    );
    expect(row).toContain(
      '<label class="ui-select-chip nt-chip-channel"><span>채널</span><select id="nt-channel" onchange="ntOnChannelChange()"></select></label>',
    );
    expect(kit).toContain('field-sizing: content;');
    expect(css).not.toContain('.nt-chip');
    // D7 (H-03): the meter — role="meter" with the percent, "?" when unknown — in the button that opens the usage line.
    expect(row).toContain(
      '<button type="button" class="nt-battery-btn" id="nt-battery-btn" aria-expanded="false" aria-controls="nt-usage" onclick="ntToggleUsage()"><ui-meter id="nt-battery" shape="battery" low="0.2" high="0.5" label="모델 잔여량" lang="ko"></ui-meter></button>',
    );
    expect(html).toContain('<script type="module" src="/dashboard/ui/meter.js?v=');
    expect(script).toContain(
      "ntEl('nt-battery').data = { value: v.value, low: 0.2, high: 0.5, label: '모델 잔여량' };",
    );
    for (const gone of ['nt-battery-fill', 'nt-batt-', 'nt-blink']) expect(html, gone).not.toContain(gone);
  });

  it('#600 ⑥ — where the task goes: a Slack channel or a dashboard task, with a folder for the latter', () => {
    // The two destinations are kit chips that say their state (button.ui-chip[aria-pressed], D7).
    expect(html).toMatch(/<button type="button" class="ui-chip" id="nt-dest-slack" aria-pressed="true"/);
    expect(html).toMatch(/<button type="button" class="ui-chip" id="nt-dest-task" aria-pressed="false"/);
    expect(html).toMatch(/<select id="nt-folder"[^>]*onchange="ntOnFolderChange\(\)"/);
    expect(script).toContain('function ntSetDestination(');
    // Task mode hides the autogoal / autoz row, never the destination row (both are .nt-toggles).
    expect(script).toContain("'.nt-toggles:not(.nt-dest)'");
  });

  // #640 R1 (astra P2): the dialog's chips and rows set `display`, which beats the
  // `hidden` attribute's UA style — a hidden row must actually be hidden.
  it('#640 R1 — anything hidden inside the dialog is not displayed, whatever its class sets', () => {
    expect(html).toContain('.nt-dialog [hidden] { display: none !important; }');
  });

  it('row 2: autogoal and autoz toggles are kit switches; autoz starts off; autogoal says it is for this task only', () => {
    // D7 (H-04): <label class="ui-switch"><input type="checkbox" role="switch"> — the kit draws the knob; the page
    // reads the switch (ntToggle) and sets it from the draft (checked) when the dialog opens.
    expect(html).toMatch(
      /<label class="ui-switch" title="[^"]*이 작업의 첫 지시에만[^"]*설정 자체는 바뀌지 않습니다"><input type="checkbox" role="switch" id="nt-autogoal" onchange="ntToggle\('autogoal'\)"><span>autogoal<\/span><\/label>/,
    );
    expect(html).toMatch(
      /<label class="ui-switch" title="[^"]+"><input type="checkbox" role="switch" id="nt-autoz" onchange="ntToggle\('autoz'\)"><span>autoz<\/span><\/label>/,
    );
    expect(html).not.toMatch(/id="nt-autoz"[^>]*checked/);
    expect(css).not.toContain('.nt-switch');
    expect(css).not.toMatch(/^\.nt-toggle \{/m);
    expect(clientFn('ntToggle')).toContain('_ntState[which] = !!(sw && sw.checked);');
    // #853 — set from the draft, and shown off and locked while the task plans first.
    expect(script).toContain('sw.checked = !planning && !!_ntState[k];');
    expect(script).toContain('sw.disabled = planning;');
  });

  it('D2 (H-05..H-09) — the instruction, files, voice and 작업 시작 are one @2lab.ai/ui <ui-composer>', () => {
    expect(html).toContain('<script type="module" src="/dashboard/ui/composer.js?v=');
    expect(html).toContain('<ui-composer id="nt-composer" class="nt-composer" lang="ko"></ui-composer>');
    // After the toggles; the page's error line and the upload status follow it.
    const at = html.indexOf('id="nt-composer"');
    expect(html.indexOf('class="nt-toggles"')).toBeLessThan(at);
    expect(at).toBeLessThan(html.indexOf('id="nt-error"'));
    expect(at).toBeLessThan(html.indexOf('id="nt-status"'));
    // The inline field, chips, recorder and toolbar are gone.
    for (const gone of [
      'id="nt-prompt"',
      'id="nt-attachments"',
      'id="nt-recorder"',
      'class="nt-toolbar"',
      'id="nt-submit"',
    ]) {
      expect(html, gone).not.toContain(gone);
    }
    for (const gone of [
      'function ntAddBlob(',
      'function ntRenderFiles(',
      'function ntToggleRecording(',
      'function ntAutosize(',
      // D4 E-30: the panel composer is a <ui-composer> too — the helpers the two shared went with it.
      'function ntPickRecorderMime(',
      'function ntExtForMime(',
      'function ntFormatBytes(',
      'function ntFormatDuration(',
      'function ntStamp(',
      'function ntKindOf(',
    ]) {
      expect(script, gone).not.toContain(gone);
    }
  });

  it('the composer gets its data from the page: label, placeholder, the draft, 작업 시작, the context limits', () => {
    const data = clientFn('ntComposerData');
    expect(data).toContain("label: '작업 지시',");
    expect(data).toContain('value: _ntValue,');
    // No busy state: a launch leaves the dialog in the press itself (SSOT 2026-11-02 T1) — the composer is the next task's.
    expect(data).not.toContain('busy:');
    expect(data).toContain('d.maxLength = lim.maxPromptChars;');
    expect(data).toContain('d.maxFiles = lim.maxFiles;');
    expect(data).toContain('d.maxFileSize = lim.maxFileBytes;');
    // The server's cap on all files together is the element's (0.10.0 maxTotalBytes: it rejects the file that
    // crosses it and says so) — the page no longer takes the file back out on ui-files (D2-GAPS G5-3).
    expect(data).toContain('d.maxTotalBytes = lim.maxTotalBytes;');
    // (Its one ui-files listener only says why a dashboard task cannot start — #640 R2 — it takes nothing out.)
    expect(script.match(/composer\.addEventListener\('ui-files'/g) ?? []).toHaveLength(1);
    expect(script).not.toContain('composer.removeFile(');
    // It answers ui-submit (cancelled: the page posts; the launch empties the composer in the press — ntBeginLaunch)
    // and ui-input (the draft).
    // (A live dictation stops first, hard: what is sent is what the field shows — SSOT 2026-11-01.)
    expect(script).toContain(
      "composer.addEventListener('ui-submit', function (e) {\n    e.preventDefault();\n    ntDictateStopIn('nt');\n    submitNewTask(e.detail);",
    );
    expect(script).toContain('ntSaveDraft(v);');
    expect(clientFn('ntBeginLaunch')).toContain(
      "if (composer && typeof composer.clear === 'function') composer.clear();",
    );
  });

  it("T10 — 카메라 is the composer's own tool on touch screens; it opens the back camera directly", () => {
    // 0.10.0 camera: 'environment' (shown on touch only) — the page's capture input and ui-tool answer are gone.
    expect(clientFn('ntComposerData')).toContain("camera: 'environment',");
    expect(clientFn('ntComposerData')).not.toContain('tools:');
    expect(html).not.toContain('nt-camera-input');
    expect(script).not.toContain('function ntAddCamera(');
    // The page's one ui-tool answer is 받아쓰기 (live dictation, SSOT 2026-11-01) — none for the camera.
    expect(script.match(/composer\.addEventListener\('ui-tool'/g) ?? []).toHaveLength(1);
    expect(script).toContain("composer.addEventListener('ui-tool', ntOnComposerTool);");
    expect(clientFn('ntOnComposerTool')).not.toContain('camera');
  });

  it("T9 / T11 / PC — files, voice, drop and paste are the composer's: any file type, MediaRecorder, screenshots named", () => {
    // No accept list (any file); the image picker is off (the attach tool takes images too).
    expect(clientFn('ntComposerData')).not.toContain('accept:');
    expect(clientFn('ntComposerData')).toContain('image: false,');
    // The dialog keeps no drop / paste handler of its own: the composer takes them (and names screenshots).
    expect(script).not.toContain('dlg.ondrop');
    expect(script).not.toContain("prompt.addEventListener('paste'");
  });

  it("⌘/Ctrl+Enter starts the task; a plain Enter is a new line — the element's enter: 'newline', with its hint", () => {
    expect(clientFn('ntComposerData')).toContain("enter: 'newline',");
    expect(clientFn('ntComposerData')).toContain('hint: true,');
    // The capture keydown that kept a plain Enter from the element (D2-GAPS G5-2) is gone.
    expect(script).not.toMatch(/composer\.addEventListener\(\s*'keydown'/);
    expect(script).not.toContain(
      "if (e.key === 'Enter' && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey) e.stopPropagation();",
    );
  });

  it("closing the sheet discards a recording in progress and stops a preview — the element's cancelRecording / pause", () => {
    // The page's close (hide()) and the person's both end in the element's ui-closed → ntOnClosed (the composer
    // quiet) — closeNewTask itself only asks the element.
    expect(clientFn('closeNewTask')).not.toContain('ntOnClosed();');
    expect(clientFn('closeNewTask')).toContain("if (!dlg || !dlg.open || typeof dlg.hide !== 'function') return;");
    expect(clientFn('ntShowFab')).toContain("document.body.classList.remove('nt-open');");
    expect(clientFn('ntOnClosed')).toContain('ntShowFab();');
    expect(clientFn('ntOnClosed')).toContain('ntQuietComposer();');
    const quiet = clientFn('ntQuietComposer');
    expect(quiet).toContain('el.cancelRecording();');
    expect(quiet).toContain('el.pause();');
    expect(quiet).not.toContain('disabled: true');
  });

  it('the FAB is back as the close begins — the element gives focus back before ui-closed, to a FAB it can focus', () => {
    // A FAB still display:none (body.nt-open) when the element focuses back drops focus on the body (phone Esc).
    const classes = new Set(['nt-open']);
    const seen: string[] = [];
    const dlg = { open: true, hide: () => seen.push(classes.has('nt-open') ? 'hidden-fab' : 'fab-back') };
    const g = globalThis as any;
    const saved = g.document;
    g.document = {
      getElementById: (id: string) => (id === 'nt-dialog' ? dlg : null),
      body: { classList: { remove: (c: string) => classes.delete(c), add: (c: string) => classes.add(c) } },
    };
    try {
      load<{ closeNewTask: () => void }>(['ntEl', 'ntShowFab', 'closeNewTask']).closeNewTask();
    } finally {
      g.document = saved;
    }
    expect(seen).toEqual(['fab-back']);
    // The person's Esc / scrim / ✕: ui-close (cancelable) — the FAB comes back once no listener turned it down.
    const init = clientFn('ntInit');
    expect(init).toMatch(
      /addEventListener\('ui-close', function \(e\) \{[\s\S]*?if \(!e\.defaultPrevented\) ntShowFab\(\);/,
    );
  });

  it('loads its context and posts the task with the CSRF token', () => {
    expect(script).toContain("'/api/dashboard/new-task/context'");
    expect(script).toContain("'/api/dashboard/new-task'");
    expect(script).toMatch(/setRequestHeader\('X-CSRF-Token'/);
  });
});

describe('T12 — PC and phone layouts are designed separately', () => {
  it('PC: a centered dialog of bounded width — the element\'s size="lg" (720px); the page keeps no box rule', () => {
    expect(html).toMatch(/<ui-dialog id="nt-dialog"[^>]* size="lg"/);
    // Phone: the element's full sheet, edge to edge above the soft keyboard (size-phone="full", 0.12.0 — D4 G6-1);
    // the page keeps no 100dvh sheet rule of its own.
    expect(html).toMatch(/<ui-dialog id="nt-dialog"[^>]* size-phone="full"/);
    expect(css).not.toMatch(/\.nt-dialog\s*\{/);
    expect(css).not.toMatch(/\.nt-dialog::backdrop/);
    // The form pads itself; the element's body padding is off so the two do not add up.
    expect(css).toContain('.nt-dialog::part(body) { padding: 0; }');
  });

  it("phones: the element's bottom sheet follows the visual viewport (keyboard); the page keeps the form clear of the safe area", () => {
    const phone = mediaBlock('@media (max-width: 639px) {\n  /* New task');
    // sheet="auto" and viewport="visual" are the element's defaults: nothing on the page pins the box or writes
    // --nt-vvh / --nt-vvt any more.
    expect(html).not.toMatch(/<ui-dialog id="nt-dialog"[^>]*(sheet="never"|viewport="layout")/);
    expect(phone).not.toContain('.nt-dialog');
    expect(phone).toMatch(/env\(safe-area-inset-bottom/);
    expect(script).not.toContain('ntSyncViewport');
  });

  it('touch: 44px targets and 16px text in the instruction field (no iOS zoom)', () => {
    const coarse = mediaBlock('@media (pointer: coarse) {\n  /* New task');
    // The composer's tools, send, chips and field are 44px / 16px on touch by its own rules; the select chips by the
    // kit's (D7 H-02); the battery button is the page's.
    expect(kit).toContain('select.ui-select-chip, .ui-select-chip > select { font-size: 16px; }');
    expect(kit).toMatch(/\.ui-select-chip \{ min-height: 44px; \}/);
    expect(coarse).toContain('.nt-battery-btn { min-height: 44px; min-width: 44px; }');
    expect(coarse).not.toContain('.nt-prompt');
  });

  it('the camera tool is offered on touch devices only (PC gets drop / paste instead)', () => {
    // The element shows camera only on touch screens (coarse pointer); the page no longer decides.
    expect(css).not.toContain('.nt-tool-camera');
    expect(clientFn('ntComposerData')).toContain("camera: 'environment',");
  });

  it('the whole page script still compiles', () => {
    expect(() => new Function(script)).not.toThrow();
  });
});

// ── Client behaviour ─────────────────────────────────────────────────

interface Battery {
  level: number | null;
  best: number | null;
  windows: Array<{ label: string; remaining: number | null; resetsAt?: number }>;
  accounts: { measured: number; total: number; available: number };
}

describe('ntBatteryView — T3 the battery (its reading for <ui-meter>, D7 H-03)', () => {
  const { ntBatteryView } = load<{ ntBatteryView(b: Battery | null): any }>(['ntBatteryView']);
  const battery = (level: number | null): Battery => ({
    level,
    best: level,
    windows: [
      { label: '7d', remaining: 0.9 },
      { label: '7d-opus', remaining: level },
    ],
    accounts: { measured: 2, total: 2, available: 2 },
  });

  it('hands the level to the meter (the fill and the tone — good from a half, fair from a fifth — are the element’s)', () => {
    expect(ntBatteryView(battery(0.72))).toMatchObject({ value: 0.72 });
    expect(ntBatteryView(battery(0.35))).toMatchObject({ value: 0.35 });
    expect(ntBatteryView(battery(0.1))).toMatchObject({ value: 0.1 });
  });

  it('unknown is handed as null (the meter draws "?" with no fill), never as full', () => {
    expect(ntBatteryView(battery(null))).toMatchObject({ value: null });
    expect(ntBatteryView(null)).toMatchObject({ value: null, label: '잔여량 미확인 · 공유 풀 추정' });
  });

  it('its label says it is a shared-pool estimate and breaks the windows down', () => {
    const { label } = ntBatteryView(battery(0.72));
    expect(label).toContain('공유 풀 추정');
    expect(label).toContain('7d 90%');
    expect(label).toContain('7d-opus 72%');
    expect(label).toContain('가용 2/2');
  });
});

describe('ntDefaultState / ntBuildPayload / ntCanSubmit — T4–T9', () => {
  const fns = load<{
    ntDefaultState(ctx: any, draft: any): any;
    ntBuildPayload(state: any, attachments: any[], requestId: string): any;
    ntCanSubmit(state: any, attachments: any[]): boolean;
    ntLaunchToast(data: any, channelName: string | null): any;
  }>(['ntDefaultState', 'ntBuildPayload', 'ntCanSubmit', 'ntLaunchToast']);
  const ctx = {
    defaultModel: 'opus[1m]',
    defaultEffort: 'xhigh',
    defaultChannelId: 'C_ALPHA',
    autogoalDefault: true,
  };

  it('starts from the user’s defaults; autoz is always off at start (no default setting)', () => {
    expect(fns.ntDefaultState(ctx, null)).toEqual({
      model: 'opus[1m]',
      effort: 'xhigh',
      channelId: 'C_ALPHA',
      autogoal: true,
      autoz: false,
      prompt: '',
      destination: 'slack',
      folder: '',
      plan: false, // plan mode (SSOT 2026-11-02): off by default (SSOT 2026-11-10 T4)
      // 2026-11-05 — a new repo channel's fields, empty until "＋ 새 repo 채널" is chosen
      newRepo: '',
      newChannelName: '',
      newChannelNameEdited: false,
      newChannelPrivate: false,
    });
  });

  it('a saved draft restores only the text', () => {
    const s = fns.ntDefaultState(ctx, { prompt: '쓰던 글', autoz: true, model: 'x' });
    expect(s.prompt).toBe('쓰던 글');
    expect(s.autoz).toBe(false);
    expect(s.model).toBe('opus[1m]');
  });

  it('#853 — the plan switch (off by default — SSOT 2026-11-10 T4) rides a Slack task too; autogoal / autoz are off while it plans', () => {
    const state = { ...fns.ntDefaultState(ctx, null), prompt: '개선해줘', autoz: true, plan: true };
    expect(fns.ntBuildPayload(state, [], 'req-0123456789')).toMatchObject({
      channelId: 'C_ALPHA',
      plan: true,
      autogoal: false,
      autoz: false,
    });
  });

  it('builds the request body the server validates', () => {
    const state = { ...fns.ntDefaultState(ctx, null), prompt: '개선해줘', autoz: true, plan: false };
    const body = fns.ntBuildPayload(
      state,
      [{ name: 'photo.jpg', mimetype: 'image/jpeg', data: 'AAAA', size: 3, kind: 'image' }],
      'req-0123456789',
    );
    expect(body).toEqual({
      requestId: 'req-0123456789',
      prompt: '개선해줘',
      model: 'opus[1m]',
      effort: 'xhigh',
      channelId: 'C_ALPHA',
      autogoal: true,
      autoz: true,
      plan: false,
      attachments: [{ name: 'photo.jpg', mimetype: 'image/jpeg', data: 'AAAA' }],
    });
  });

  it('can start with text or with an attachment, and only with a channel', () => {
    const base = fns.ntDefaultState(ctx, null);
    expect(fns.ntCanSubmit(base, [])).toBe(false);
    expect(fns.ntCanSubmit({ ...base, prompt: '  ' }, [])).toBe(false);
    expect(fns.ntCanSubmit({ ...base, prompt: 'go' }, [])).toBe(true);
    expect(fns.ntCanSubmit(base, [{ name: 'a' }])).toBe(true);
    expect(fns.ntCanSubmit({ ...base, prompt: 'go', channelId: null }, [])).toBe(false);
  });

  // #600 ⑥ — "대시보드 작업" (dashboard task): no channel, no Slack thread.
  describe('a dashboard task (#600 ⑥)', () => {
    const task = () => ({ ...fns.ntDefaultState(ctx, null), destination: 'task', prompt: '고쳐줘', channelId: null });

    it('builds the task body: destination, prompt, the chosen model’s nickname, the folder name — never attachments', () => {
      expect(
        fns.ntBuildPayload({ ...task(), folder: 'repo-a' }, [{ name: 'a.png', data: 'AA' }], 'req-0123456789'),
      ).toEqual({
        requestId: 'req-0123456789',
        destination: 'task',
        prompt: '고쳐줘',
        model: 'opus[1m]', // the server resolves the nickname against the models it offers (#640 R1)
        folder: 'repo-a',
        plan: false, // the 작업 계획 switch, off by default (SSOT 2026-11-10 T4)
      });
      // A new folder (the default) sends no folder.
      expect(fns.ntBuildPayload(task(), [], 'req-0123456789')).toEqual({
        requestId: 'req-0123456789',
        destination: 'task',
        prompt: '고쳐줘',
        model: 'opus[1m]',
        plan: false,
      });
    });

    it('needs no channel, but needs an instruction (a task takes no attachments)', () => {
      expect(fns.ntCanSubmit(task(), [])).toBe(true);
      expect(fns.ntCanSubmit({ ...task(), prompt: ' ' }, [{ name: 'a' }])).toBe(false);
    });

    // #640 R1 (fable, astra P2): files attached before switching to a dashboard
    // task are not silently dropped — the task cannot start until they are removed.
    it('cannot start while files are attached — they would be dropped', () => {
      expect(fns.ntCanSubmit(task(), [{ name: 'a.png' }])).toBe(false);
    });

    it('the launch toast opens the task card — no channel, no Slack link; a task that did not start says why', () => {
      expect(fns.ntLaunchToast({ sessionKey: 'task:x', status: 'running' }, null)).toEqual({
        title: '대시보드 작업을 시작했어요',
        description: '카드에서 진행을 볼 수 있어요',
        tone: 'success',
        action: { id: 'open', label: '카드 열기' },
        duration: 12000,
      });
      expect(
        fns.ntLaunchToast(
          { sessionKey: 'task:x', status: 'not-started', reason: 'one dashboard task runs at a time' },
          null,
        ),
      ).toMatchObject({
        title: '작업을 만들었지만 아직 시작하지 못했어요',
        description: 'one dashboard task runs at a time — 지시는 새 작업 창에 남겨 두었어요',
        tone: 'warning',
        action: { id: 'open', label: '카드 열기' },
      });
    });

    it('a Slack launch toast is as before: the channel, and the thread link', () => {
      expect(
        fns.ntLaunchToast(
          { channel: 'C_ALPHA', status: 'running', permalink: 'https://slack.example/p1' },
          'workspace-alpha',
        ),
      ).toEqual({
        title: '작업을 시작했어요',
        description: '#workspace-alpha',
        tone: 'success',
        action: { id: 'open', label: '카드 열기' },
        duration: 12000,
        link: { label: 'Slack에서 보기', href: 'https://slack.example/p1' },
      });
    });
  });
});

// #640 R1 — what the dialog keeps across a refresh of its context, and after a launch.
// #640 R2 (fable P3): the submit button is disabled while a dashboard task has
// files attached, so the reason must show without a submit — on the switch, and
// clear once the files are gone.
describe('ntBlockedHint (#640 R2)', () => {
  const { ntBlockedHint } = load<{ ntBlockedHint(state: any, attachments: any[]): string }>(['ntBlockedHint']);
  it('says why a dashboard task with files cannot start; nothing otherwise', () => {
    expect(ntBlockedHint({ destination: 'task' }, [{ name: 'a.png' }])).toBe(
      '대시보드 작업은 아직 첨부를 받지 않아요 — 첨부를 빼거나 Slack 채널로 보내 주세요',
    );
    expect(ntBlockedHint({ destination: 'task' }, [])).toBe('');
    expect(ntBlockedHint({ destination: 'slack' }, [{ name: 'a.png' }])).toBe('');
  });
  it('is shown on switching to a dashboard task, and whenever the composer’s files change in task mode', () => {
    expect(clientFn('ntSetDestination')).toContain('ntSetError(ntBlockedHint(_ntState, ntComposerFiles()));');
    // <ui-composer> reports every file added (picker, paste, drop) or removed as ui-files (fable #640 R3).
    const init = clientFn('ntInit');
    expect(init).toContain("composer.addEventListener('ui-files', function (e) {");
    expect(init).toContain('ntSetError(ntBlockedHint(_ntState, (e.detail && e.detail.files) || ntComposerFiles()));');
  });
});

// #640 R2 (astra): what the user submitted is what is sent — a switch of the
// destination while attachments are still being read does not turn a Slack
// launch with files into a dashboard task without them.
describe('submitNewTask — the submitted state is the one sent (#640 R2)', () => {
  it('switching to a dashboard task while the files are read does not drop them', async () => {
    let release!: () => void;
    const reading = new Promise<void>((r) => {
      release = r;
    });
    const state = {
      destination: 'slack',
      channelId: 'C1',
      prompt: '',
      model: 'opus',
      effort: 'xhigh',
      autogoal: false,
      autoz: false,
      folder: '',
    };
    const posted: string[] = [];
    const launched: unknown[][] = [];
    const file = { name: 'a.png', type: 'image/png' };
    const { submitNewTask } = loadWith<{ submitNewTask(detail: unknown): Promise<void> }>(
      ['submitNewTask', 'ntTooLong', 'ntCanSubmit', 'ntBlockedHint', 'ntBuildPayload'],
      {
        _ntCtx: {},
        _ntState: state,
        _ntRequestId: 'req-0123456789',
        ntEl: () => ({ files: [file], value: '' }),
        ntSetError: () => {},
        ntSetStatus: () => {},
        paintNtComposer: () => {},
        // The composer's File read as base64 — held until the test releases it.
        ntReadFile: async (f: { name: string; type: string }) => {
          await reading;
          return { name: f.name, mimetype: f.type, data: 'AA' };
        },
        refreshCsrfToken: async () => {},
        ntPostTask: async (b: string) => {
          posted.push(b);
          return { status: 200, data: { ok: true, channel: 'C1', status: 'running' } };
        },
        ntOnLaunched: (...args: unknown[]) => launched.push(args),
        // SSOT 2026-11-02 T1: the launch leaves the dialog first, with a copy of what was submitted.
        ntBeginLaunch: (submitted: Record<string, unknown>, files: unknown[]) => ({
          id: 'nt-launch:req-0123456789',
          requestId: 'req-0123456789',
          state: submitted,
          files,
        }),
        ntPendingStatus: () => {},
        // One launch at a time (#747 review R1): none ahead of this one.
        ntPendingInFlight: () => false,
        _ntLaunchQueue: Promise.resolve(),
        ntLaunchFailed: () => {
          throw new Error('should not fail');
        },
      },
    );
    const run = submitNewTask({ text: '사진 봐줘', files: [file] });
    state.destination = 'task'; // the user switches while the files are read
    release();
    await run;
    const body = JSON.parse(posted[0]);
    expect(body).toMatchObject({ channelId: 'C1', prompt: '사진 봐줘', attachments: [{ name: 'a.png' }] });
    expect(body.destination).toBeUndefined();
    // What follows the launch reads the submitted state, too.
    expect(launched[0][1]).toMatchObject({ destination: 'slack', prompt: '사진 봐줘' });
  });
});

// #600 ⑥ / #640 R2 — the dialog's <ui-composer> on a dashboard task: no attach /
// voice / camera tools, and a pasted or dropped file is refused by its type.
describe('ntComposerData — a dashboard task takes no files (#640 R2)', () => {
  const data = (destination: string) =>
    loadWith<{ ntComposerData(): Record<string, unknown> }>(
      [
        'ntComposerData',
        'cmTriggersFor',
        'ntReadDraft',
        'ntDictationEngine',
        'ntDictationChoice',
        'ntDictationUsable',
        'ntDictationTool',
        'ntSendNarrow',
      ],
      {
        _cmMenus: null,
        _ntValue: '',
        _ntDictation: null,
        _ntBusy: false,
        _ntCtx: null,
        _ntState: { destination },
        NT_NO_FILES: 'application/x-soma-no-attachments',
        NT_DRAFT_KEY: 'k',
        localStorage: { getItem: () => null },
      },
    ).ntComposerData();
  it('task: the tools are off and every file type is refused', () => {
    expect(data('task')).toMatchObject({
      attach: false,
      voice: false,
      camera: false,
      accept: 'application/x-soma-no-attachments',
    });
  });
  it('Slack: the element’s defaults (no file keys of the page’s own)', () => {
    const d = data('slack');
    expect(d).not.toHaveProperty('accept');
    expect(d).not.toHaveProperty('attach');
    expect(d).toMatchObject({ camera: 'environment', image: false });
  });
});

// fable merge review P3: a file the task composer refuses (its accept matches no
// type) says why — a dashboard task takes no attachments — not only "unsupported type".
describe('a refused file on a dashboard task says why (merge review P3)', () => {
  const HINT = '대시보드 작업은 아직 첨부를 받지 않아요 — 첨부를 빼거나 Slack 채널로 보내 주세요';
  it('the dialog: a type refusal in task mode is the attachment hint; elsewhere nothing', () => {
    const errors: string[] = [];
    const run = (destination: string, reason: string) =>
      loadWith<{ ntOnReject(e: unknown): void }>(['ntOnReject', 'ntBlockedHint'], {
        _ntState: { destination },
        ntSetError: (t: string) => errors.push(t),
      }).ntOnReject({ detail: { reason, file: { name: 'a.png' } } });
    run('task', 'type');
    run('task', 'size'); // too large is the element's own words
    run('slack', 'type');
    expect(errors).toEqual([HINT]);
    expect(clientFn('ntInit')).toContain("composer.addEventListener('ui-reject', ntOnReject);");
  });
  it('the panel: a type refusal on a task card is a toast with the same reason', () => {
    const toasts: Array<{ title: string; tone?: string }> = [];
    const run = (takesFiles: boolean, reason: string) =>
      loadWith<{ pcOnReject(e: unknown): void }>(['pcOnReject'], {
        document: { getElementById: () => ({ _takesFiles: takesFiles }) },
        dashToast: (t: { title: string; tone?: string }) => toasts.push(t),
      }).pcOnReject({ detail: { reason, file: { name: 'a.png' } } });
    run(false, 'type');
    run(false, 'count');
    run(true, 'type');
    expect(toasts).toEqual([{ title: '대시보드 작업은 아직 첨부를 받지 않아요', tone: 'error' }]);
    expect(clientFn('pcInit')).toContain("host.addEventListener('ui-reject', pcOnReject);");
  });
});

describe('ntReconcile / ntStateAfterLaunch (#640 R1)', () => {
  const fns = loadWith<{
    ntDefaultState(ctx: any, draft: any): any;
    ntReconcile(state: any, ctx: any): void;
    ntStateAfterLaunch(prev: any, data: any, ctx: any): any;
  }>(['ntDefaultState', 'ntReconcile', 'ntStateAfterLaunch', 'mpLevelsOf', 'fitEffortLevel'], NT_GLOBALS);
  const ctx = (over: Record<string, unknown> = {}) => ({
    models: [{ nickname: 'opus[1m]', model: 'claude-opus-5-5[1m]' }],
    efforts: ['xhigh'],
    channels: [{ id: 'C_ALPHA', name: 'alpha' }],
    defaultModel: 'opus[1m]',
    defaultEffort: 'xhigh',
    defaultChannelId: 'C_ALPHA',
    autogoalDefault: true,
    taskFolders: [{ name: 'repo-a' }],
    ...over,
  });
  const taskState = (over: Record<string, unknown> = {}) => ({
    ...fns.ntDefaultState(ctx(), null),
    destination: 'task',
    folder: 'repo-a',
    prompt: '고쳐줘',
    ...over,
  });

  it('a folder no longer offered falls back to a new folder', () => {
    const s = taskState({ folder: 'gone' });
    fns.ntReconcile(s, ctx());
    expect(s.folder).toBe('');
    const kept = taskState();
    fns.ntReconcile(kept, ctx());
    expect(kept.folder).toBe('repo-a');
  });

  it('a dashboard task no longer offered (no task folders in the context) falls back to Slack', () => {
    const s = taskState();
    fns.ntReconcile(s, ctx({ taskFolders: undefined }));
    expect(s.destination).toBe('slack');
    expect(s.folder).toBe('');
  });

  it('an effort the chosen model does not run is carried over to the nearest level it runs', () => {
    const c = ctx({
      models: [
        { nickname: 'sol[1m]', model: 'gpt-6.1-sol[1m]', effortLevels: [...NT_LEVELS, 'ultra'] },
        { nickname: 'grok[1m]', model: 'grok-4.6', effortLevels: ['low', 'medium', 'high', 'xhigh'] },
      ],
      efforts: [...NT_LEVELS, 'ultra'],
      defaultModel: 'sol[1m]',
      defaultEffort: 'ultra',
    });
    const s = { ...fns.ntDefaultState(c, null), model: 'grok[1m]', effort: 'ultra' };
    fns.ntReconcile(s, c);
    expect(s.effort).toBe('xhigh');
    const kept = { ...fns.ntDefaultState(c, null) };
    fns.ntReconcile(kept, c);
    expect(kept).toMatchObject({ model: 'sol[1m]', effort: 'ultra' });
  });

  it('still reconciles the model, effort and channel as before', () => {
    const s = { ...fns.ntDefaultState(ctx(), null), model: 'x', effort: 'y', channelId: 'C_GONE' };
    fns.ntReconcile(s, ctx());
    expect(s).toMatchObject({ model: 'opus[1m]', effort: 'xhigh', channelId: 'C_ALPHA' });
  });

  it('after a started task the next one starts clean, still a dashboard task', () => {
    const next = fns.ntStateAfterLaunch(taskState(), { sessionKey: 'task:x', status: 'running' }, ctx());
    expect(next).toMatchObject({ destination: 'task', prompt: '', folder: '' });
  });

  // #640 R1 (astra P2): a task created but not started keeps its instruction — it was never run.
  it('after a task that did not start, the instruction, folder and model are kept', () => {
    const prev = taskState({ model: 'fable' }); // not the default, so keeping it is observable
    const next = fns.ntStateAfterLaunch(prev, { sessionKey: 'task:x', status: 'not-started', reason: 'busy' }, ctx());
    expect(next).toMatchObject({ destination: 'task', prompt: '고쳐줘', folder: 'repo-a', model: 'fable' });
  });

  it('a Slack launch keeps the channel it used', () => {
    const prev = { ...fns.ntDefaultState(ctx(), null), prompt: 'go', channelId: 'C_ALPHA' };
    const next = fns.ntStateAfterLaunch(prev, { channel: 'C_BETA', status: 'running' }, ctx());
    expect(next).toMatchObject({ destination: 'slack', channelId: 'C_BETA', prompt: '' });
  });
});

// T11 voice recording (the recorder's MIME pick — MP4/AAC first for iOS Safari, then Ogg, WebM last — the note's
// name after its container, the chip sizes) is <ui-composer>'s: library composer.test.ts 'composerRecorderMime: MP4
// first, then Ogg, then WebM; a throwing check means no' and 'Done files a voice-….m4a note'.

describe('the task’s model and effort — one <ui-model-picker> (ntPickerData / ntOnPick)', () => {
  const REPS = [
    {
      nickname: 'opus[1m]',
      model: 'claude-opus-5-5[1m]',
      label: 'Opus 5.5 (1M)',
      contextWindow: 1_000_000,
      autoCompactTokens: 750_000,
      price: { input: 5, output: 25 },
    },
    {
      nickname: 'sol[1m]',
      model: 'gpt-6.1-sol[1m]',
      label: 'Sol 6.1 (1M)',
      contextWindow: 1_000_000,
      autoCompactTokens: 600_000,
    },
  ];
  const ctx = () => ({
    models: [
      {
        nickname: 'claude-haiku-4-5',
        model: 'claude-haiku-4-5',
        label: 'Haiku 4.5',
        effortLevels: ['low', 'medium', 'high'],
      },
      { nickname: 'opus[1m]', model: 'claude-opus-5-5[1m]', label: 'Opus 5.5 (1M)', effortLevels: NT_LEVELS },
      { nickname: 'sol[1m]', model: 'gpt-6.1-sol[1m]', label: 'Sol 6.1 (1M)', effortLevels: [...NT_LEVELS, 'ultra'] },
    ],
    efforts: [...NT_LEVELS, 'ultra'],
  });
  function setup(state: Record<string, unknown>) {
    const picker: { data?: any } = {};
    const battery = vi.fn();
    const env = {
      ...NT_GLOBALS,
      REPRESENTATIVE_MODELS: REPS,
      _ntCtx: ctx(),
      _ntState: { destination: 'slack', ...state },
      ntEl: (id: string) => (id === 'nt-picker' ? picker : null),
      ntRenderBattery: battery,
    };
    const fns = loadWith<{ ntPickerData(): any; ntPaintPicker(): void; ntOnPick(e: unknown): void }>(
      ['toNum', 'mpLevelsOf', 'fitEffortLevel', 'mpRows', 'ntLevelsOf', 'ntPickerData', 'ntPaintPicker', 'ntOnPick'],
      env,
    );
    return { ...fns, picker, battery, state: env._ntState as Record<string, unknown> };
  }

  it('offers the dialog’s models with the levels each runs — window · auto-compact · price from the representative row', () => {
    const { ntPickerData } = setup({ model: 'sol[1m]', effort: 'ultra' });
    const d = ntPickerData();
    expect(d.heading).toBe('이 작업의 모델 · 추론 강도');
    expect(d.value).toEqual({ model: 'sol[1m]', effort: 'ultra' });
    expect(d.models.map((m: any) => [m.id, m.effortLevels])).toEqual([
      ['claude-haiku-4-5', ['low', 'medium', 'high']],
      ['opus[1m]', NT_LEVELS],
      ['sol[1m]', [...NT_LEVELS, 'ultra']],
    ]);
    expect(d.models[1]).toMatchObject({ window: 1_000_000, autoCompactAt: 750_000, price: { input: 5, output: 25 } });
    // The user's own default outside the representatives has no meters — never guessed.
    expect(d.models[0]).toMatchObject({ id: 'claude-haiku-4-5', label: 'Haiku 4.5', price: null });
  });

  it('a dashboard task has no effort: the menu hides its control', () => {
    const { ntPickerData } = setup({ model: 'opus[1m]', effort: 'max', destination: 'task' });
    expect(ntPickerData().value).toEqual({ model: 'opus[1m]', effortLevels: [] });
  });

  it('a model pick carries the effort over to the levels the new model runs — it can never send a level its model cannot take', () => {
    const { ntOnPick, picker, battery, state } = setup({ model: 'sol[1m]', effort: 'ultra' });
    const e = { detail: { model: 'opus[1m]', effort: 'ultra', changed: 'model' }, preventDefault: vi.fn() };
    ntOnPick(e);
    expect(e.preventDefault).toHaveBeenCalled();
    expect(state).toMatchObject({ model: 'opus[1m]', effort: 'max' });
    expect(battery).toHaveBeenCalled();
    expect(picker.data.value).toEqual({ model: 'opus[1m]', effort: 'max' });
    ntOnPick({ detail: { model: 'claude-haiku-4-5', changed: 'model' }, preventDefault: vi.fn() });
    expect(state).toMatchObject({ model: 'claude-haiku-4-5', effort: 'high' });
  });

  it('a level pick takes only a level the model runs', () => {
    const { ntOnPick, state } = setup({ model: 'opus[1m]', effort: 'high' });
    ntOnPick({ detail: { model: 'opus[1m]', effort: 'low', changed: 'effort' }, preventDefault: vi.fn() });
    expect(state.effort).toBe('low');
    ntOnPick({ detail: { model: 'opus[1m]', effort: 'ultra', changed: 'effort' }, preventDefault: vi.fn() });
    expect(state.effort).toBe('low');
  });

  it('the picker answers its own ui-change; the session pickers’ handler leaves it alone', () => {
    expect(TEMPLATE).toContain("if (el) el.addEventListener('ui-change', ntOnPick);");
    expect(clientFn('ntRender')).toContain('ntPaintPicker();');
  });
});

// 2026-11-05 — a new Slack channel for a repo (admins): the select's "＋ 새 repo 채널", its fields and what is sent.
describe('a new repo channel — client', () => {
  const fns = loadWith<{
    ntDefaultState(ctx: any, draft: any): any;
    ntBuildPayload(state: any, attachments: any[], requestId: string): any;
    ntCanSubmit(state: any, attachments: any[]): boolean;
    ntRepoOf(raw: string): string;
    ntRepoChannelName(repo: string): string;
    ntNewChannelProblem(state: any, ctx?: any): string;
    ntReconcile(state: any, ctx: any): void;
    ntLaunchToast(data: any, channelName: string | null): any;
    ntStateAfterLaunch(prev: any, data: any, ctx: any): any;
  }>(
    [
      'ntDefaultState',
      'ntBuildPayload',
      'ntCanSubmit',
      'ntRepoOf',
      'ntRepoChannelName',
      'ntNewChannelProblem',
      'ntReconcile',
      'mpLevelsOf',
      'fitEffortLevel',
      'ntLaunchToast',
      'ntStateAfterLaunch',
    ],
    NT_GLOBALS,
  );
  const ctx = {
    models: [{ nickname: 'opus[1m]', model: 'claude-opus', effortLevels: NT_LEVELS }],
    efforts: NT_LEVELS,
    defaultModel: 'opus[1m]',
    defaultEffort: 'xhigh',
    defaultChannelId: 'C_ALPHA',
    channels: [{ id: 'C_ALPHA', name: 'workspace-alpha', repos: ['acme/alpha'] }],
    autogoalDefault: false,
  };
  const newState = (extra: Record<string, unknown> = {}) => ({
    ...fns.ntDefaultState(ctx, null),
    channelId: '__new__',
    newRepo: 'https://github.com/2lab-ai/Fresh-Repo',
    newChannelName: 'workspace-fresh-repo',
    prompt: '시작해줘',
    ...extra,
  });

  it('reads a repo the way the server does', () => {
    expect(fns.ntRepoOf('https://github.com/2lab-ai/Fresh-Repo/tree/main')).toBe('2lab-ai/fresh-repo');
    expect(fns.ntRepoOf('git@github.com:2lab-ai/soma.git')).toBe('2lab-ai/soma');
    expect(fns.ntRepoOf('2lab-ai/soma-work')).toBe('2lab-ai/soma-work');
    expect(fns.ntRepoOf('soma-work')).toBe('');
    expect(fns.ntRepoOf('https://gitlab.com/a/b')).toBe('');
  });

  it('names the channel workspace-<repo> like the server', () => {
    expect(fns.ntRepoChannelName('2lab-ai/soma-work')).toBe('workspace-soma-work');
    expect(fns.ntRepoChannelName('acme/My.Repo_v2')).toBe('workspace-my-repo_v2');
    expect(fns.ntRepoChannelName('')).toBe('');
  });

  it('sends newChannel in place of a channel id', () => {
    const body = fns.ntBuildPayload(newState(), [], 'req-0123456789');
    expect(body.channelId).toBeUndefined();
    expect(body.newChannel).toEqual({ repo: '2lab-ai/fresh-repo', name: 'workspace-fresh-repo', private: false });
    const usual = fns.ntBuildPayload({ ...newState(), channelId: 'C_ALPHA' }, [], 'req-0123456789');
    expect(usual.channelId).toBe('C_ALPHA');
    expect(usual.newChannel).toBeUndefined();
  });

  it('holds the submit until the repo and the name are ones the server takes', () => {
    expect(fns.ntCanSubmit(newState(), [])).toBe(true);
    expect(fns.ntCanSubmit(newState({ newRepo: 'not a repo' }), [])).toBe(false);
    expect(fns.ntNewChannelProblem(newState({ newRepo: 'not a repo' }))).toMatch(/GitHub repo/);
    expect(fns.ntCanSubmit(newState({ newChannelName: 'Bad Name' }), [])).toBe(false);
    expect(fns.ntNewChannelProblem(newState({ newChannelName: '' }))).toMatch(/채널 이름/);
    expect(fns.ntNewChannelProblem(newState())).toBe('');
  });

  it('keeps the choice only while it is offered; a private one only while the bot may make one', () => {
    const offered = newState({ newChannelPrivate: true });
    fns.ntReconcile(offered, { ...ctx, channelCreate: true, channelCreatePrivate: true });
    expect(offered.channelId).toBe('__new__');
    expect(offered.newChannelPrivate).toBe(true);
    // Review P1 — a private choice the bot can no longer make is kept and held, never made public.
    const publicOnly = newState({ newChannelPrivate: true });
    fns.ntReconcile(publicOnly, { ...ctx, channelCreate: true });
    expect(publicOnly.channelId).toBe('__new__');
    expect(publicOnly.newChannelPrivate).toBe(true);
    expect(fns.ntNewChannelProblem(publicOnly, { ...ctx, channelCreate: true })).toMatch(
      /비공개 채널을 만들 수 없어요/,
    );
    expect(fns.ntNewChannelProblem(publicOnly, { ...ctx, channelCreate: true, channelCreatePrivate: true })).toBe('');
    // Round 2 — no longer offered at all: the choice stays and the submit is held, never moved to another channel.
    const notOffered = newState();
    fns.ntReconcile(notOffered, ctx);
    expect(notOffered.channelId).toBe('__new__');
    expect(fns.ntNewChannelProblem(notOffered, ctx)).toMatch(/새 채널을 만들 수 없어요/);
    const body = fns.ntBuildPayload(notOffered, [], 'req-0123456789');
    expect(body.channelId).toBeUndefined();
  });

  it('the toast says whether the channel was made or the repo already had one', () => {
    const made = fns.ntLaunchToast(
      { channel: 'C_NEW', status: 'running', channelCreated: true },
      'workspace-fresh-repo',
    );
    expect(made.description).toBe('#workspace-fresh-repo · 새 채널을 만들었어요');
    const found = fns.ntLaunchToast({ channel: 'C_OLD', status: 'running', channelCreated: false }, 'workspace-old');
    expect(found.description).toMatch(/^#workspace-old · 이 repo의 채널이 이미 있어/);
    const usual = fns.ntLaunchToast({ channel: 'C_ALPHA', status: 'running' }, 'workspace-alpha');
    expect(usual.description).toBe('#workspace-alpha');
  });
});

describe('a new repo channel — served page', () => {
  it('the composer carries the new channel row: repo, name, private switch, note — hidden until chosen', () => {
    const html = TEMPLATE;
    expect(html).toContain('id="nt-newch"');
    expect(html).toMatch(/<div class="nt-newch" id="nt-newch"[^>]*hidden>/);
    expect(html).toContain('id="nt-newch-repo"');
    expect(html).toContain('id="nt-newch-name"');
    expect(html).toMatch(/id="nt-newch-private-wrap" hidden/);
    // Phones: 16px fields (no iOS zoom), 44px targets.
    expect(html).toMatch(/\.nt-newch-field input \{ height: 44px; font-size: 16px; \}/);
  });
});

// Round 2 — the next task follows a new repo channel from any answer, an answered command's included.
describe('ntFollowLaunchChannel', () => {
  let renders = 0;
  function run(state: any, ctx: any, data: any, launch: any) {
    const loads: number[] = [];
    renders = 0;
    const fns = loadWith<{ ntFollowLaunchChannel(data: any, launch: any): void }>(['ntFollowLaunchChannel'], {
      _ntState: state,
      _ntCtx: ctx,
      ntLoadContext: () => loads.push(1),
      ntRender: () => {
        renders += 1;
      },
    });
    fns.ntFollowLaunchChannel(data, launch);
    return loads.length;
  }
  const ctx = { channels: [{ id: 'C_OLD', name: 'old' }] };

  it('takes the returned channel when the composer still waits for it, and reads the context again', () => {
    const state: any = { channelId: 'C_OLD', channelFromLaunch: 'req-1' };
    const loads = run(
      state,
      ctx,
      { channel: 'C_NEW', channelName: 'workspace-new', status: 'answered' },
      { requestId: 'req-1' },
    );
    expect(state.channelId).toBe('C_NEW');
    expect(state.channelFromLaunch).toBeUndefined();
    expect(loads).toBe(1);
  });

  it('a returned channel the composer already offers is taken and repainted at once (no context read)', () => {
    const state: any = { channelId: 'C_DEFAULT', channelFromLaunch: 'req-9' };
    const loads = run(state, ctx, { channel: 'C_OLD', channelName: 'old' }, { requestId: 'req-9' });
    expect(state.channelId).toBe('C_OLD');
    expect(loads).toBe(0);
    expect(renders).toBe(1);
  });

  it('leaves a channel the admin picked meanwhile; an ordinary launch changes nothing', () => {
    const picked: any = { channelId: 'C_OTHER' };
    run(picked, ctx, { channel: 'C_NEW', channelName: 'workspace-new' }, { requestId: 'req-1' });
    expect(picked.channelId).toBe('C_OTHER');
    const usual: any = { channelId: 'C_OLD' };
    expect(run(usual, ctx, { channel: 'C_OLD' }, { requestId: 'req-2' })).toBe(0);
    expect(usual.channelId).toBe('C_OLD');
  });
});

// #workspace — the general channel, offered without a repo: the select says it takes any repo (or none).
describe('the channel select — #workspace', () => {
  const body = clientFn('ntRender');
  const block = body.slice(
    body.indexOf("var channel = ntEl('nt-channel');"),
    body.indexOf('ntRenderNewChannel(isTask);'),
  );
  const run = new Function(
    'ntEl',
    'isTask',
    '_ntCtx',
    '_ntState',
    'esc',
    'escAttr',
    'ntSetError',
    `${block}\nreturn true;`,
  );
  const id = (s: string) => s;

  it('a repo channel shows its repo; #workspace shows 모든 repo · 일반 작업', () => {
    const select = { innerHTML: '', disabled: true };
    const channels = [
      { id: 'C_WS', name: 'workspace', repos: [] },
      { id: 'C_UI', name: 'workspace-ui', repos: ['2lab-ai/ui'] },
    ];
    run(() => select, false, { channels }, { channelId: 'C_WS' }, id, id, vi.fn());
    expect(select.disabled).toBe(false);
    expect(select.innerHTML).toContain('<option value="C_WS" selected>#workspace · 모든 repo · 일반 작업</option>');
    expect(select.innerHTML).toContain('<option value="C_UI">#workspace-ui · ui</option>');
  });

  it('only #workspace is labelled the general channel — another channel without a repo is just its name', () => {
    const select = { innerHTML: '', disabled: true };
    run(
      () => select,
      false,
      { channels: [{ id: 'C_X', name: 'random', repos: [] }] },
      { channelId: 'C_X' },
      id,
      id,
      vi.fn(),
    );
    expect(select.innerHTML).toContain('<option value="C_X" selected>#random</option>');
  });

  it('no channel at all: the hint names #workspace beside the repo channels', () => {
    const select = { innerHTML: '', disabled: false };
    const setError = vi.fn();
    run(() => select, false, { channels: [], membershipUnknown: false }, { channelId: null }, id, id, setError);
    expect(select.disabled).toBe(true);
    expect(setError).toHaveBeenCalledWith(
      '작업을 올릴 수 있는 채널이 없습니다 — repo가 연결된 Slack 채널이나 #workspace에 참여해 주세요',
    );
  });
});
