/**
 * The project pages: the list (`/dashboard/projects`), one project (`/dashboard/projects/:id`), and what a person sees
 * when there is none. Separate pages, not views inside `dashboard.ts`, built the way the settings page is: the same
 * tokens, kit, app bar and scripts in the head.
 *
 * Each is a static shell with no one's data in it. The client reads the project's id from the address and gets the rest
 * as JSON (routes and answers: `projects-routes.ts`): projects-client.ts is what both pages share and the list,
 * projects-chat-client.ts the project's chat, projects-tasks-client.ts its work, projects-memory-client.ts what its tasks
 * always read.
 */

import { DICTATION_BROWSER_JS } from './dictation-browser-client';
import { DICTATION_JS } from './dictation-client';
import { DICTATION_PREF_JS } from './dictation-pref';
import { DICTATION_SERVER_JS } from './dictation-server-client';
import { IMAGE_MARKS_CSS, IMAGE_MARKS_JS } from './image-marks-client';
import { NEW_TASK_LIMITS } from './new-task';
import { PROJECT_CHAT_JS } from './projects-chat-client';
import { PROJECTS_COMMON_JS, PROJECTS_LIST_JS } from './projects-client';
import { PROJECT_CRONS_JS } from './projects-crons-client';
import { PROJECT_FIELD_JS } from './projects-field-client';
import { PROJECTS_LINK_JS } from './projects-link-client';
import { PROJECT_MEMORY_JS } from './projects-memory-client';
import { PROJECT_PEOPLE_JS } from './projects-people-client';
import { PROJECT_SHEET_JS } from './projects-sheet-client';
import { PROJECT_TASKS_JS } from './projects-tasks-client';
import { PROJECT_USAGE_JS } from './projects-usage-client';
import { soundClientJs } from './sound-client';
import { themeClientJs } from './theme-client';
import { fillUiIcons, pageTokenAliases, UI_LIB_VERSION, uiLibKitCss, uiLibTokensCss } from './ui-lib';

/** The library has no pin. Drawn on its 16-grid with its stroke. */
const PIN_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" focusable="false" aria-hidden="true"><path d="M6 2.5h4M6.6 2.5v4L4.5 9.2h7L9.4 6.5v-4M8 9.2v4.3"/></svg>';

const PAGE_CSS = `
* { margin: 0; padding: 0; box-sizing: border-box; }
:root {
  /* Status words: 70% of the status toward the ink, at least 4.5:1 on the page's surfaces in light and dark. */
  --tint-wait-fg: color-mix(in srgb, var(--st-wait) calc(70% * var(--chroma, 1)), var(--text));
  --tint-run-fg: color-mix(in srgb, var(--st-run) calc(70% * var(--chroma, 1)), var(--text));
  --tint-done-fg: color-mix(in srgb, var(--st-done) calc(70% * var(--chroma, 1)), var(--text));
  --tint-fail-fg: color-mix(in srgb, var(--st-fail-text) calc(70% * var(--chroma, 1)), var(--text));
  --scrim: rgba(20, 20, 22, 0.32);
  --topbar-h: 56px;
}
[data-theme="dark"] { --scrim: rgba(0, 0, 0, 0.56); }
[hidden] { display: none !important; }
/* What the page scrolls to stops under the bar, which stays at the top. */
html { scroll-padding-top: calc(var(--topbar-h) + 12px); }
html, body { background: var(--bg); color: var(--text); font-family: var(--font); font-size: 14px; line-height: 1.45; letter-spacing: 0; -webkit-font-smoothing: antialiased; }
/* Korean breaks between words; a name without a space still never leaves its box. */
body { overflow-wrap: anywhere; }
html:lang(ko) body { word-break: keep-all; }
/* @2lab.ai/ui elements draw with these tokens, set on a wrapper of theirs (as on the settings page). */
.ui-tok {
  --ui-bg: var(--bg); --ui-surface: var(--surface); --ui-surface-raised: var(--surface-raised);
  --ui-border: var(--border); --ui-border-focus: var(--border-focus); --ui-text: var(--text);
  --ui-text-secondary: var(--text-secondary); --ui-text-tertiary: var(--text-tertiary); --ui-accent: var(--accent);
  --ui-font: var(--font); --ui-mono: var(--mono);
}
a { color: var(--accent); text-underline-offset: 2px; }
:is(a, button, summary, select, [tabindex]):focus-visible { outline: 2px solid var(--border-focus); outline-offset: 2px; border-radius: 6px; }
ul { list-style: none; }
.topbar { position: sticky; top: 0; z-index: 20; min-width: 0; }
ui-app-bar:not(:defined) { display: block; height: var(--topbar-h); }
#pj-trouble:not(:empty) { max-width: 1440px; margin: 0 auto; padding: 16px 20px 0; }
.ui-notice .pj-notice-in { flex: 1 1 auto; min-width: 0; display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px 12px; }
.pj-notice-in > div:first-child { flex: 1 1 220px; min-width: 0; }
.pj-notice-in p { margin-top: 2px; }
.ui-notice a.ui-btn { color: var(--ib-text); text-decoration: none; }
.pj-actions { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 8px; }
.pj-field { display: grid; gap: 5px; }
.pj-field > label { font-size: 12.5px; font-weight: 600; color: var(--text-secondary); }
.pj-field .ui-input { width: 100%; }
.pj-field small, .pj-count-n { font-size: 12px; color: var(--ib-muted); }
.pj-count-n.is-over { color: var(--tint-fail-fg); font-weight: 600; }
.pj-count-n:empty { display: none; }
.pj-count-n { justify-self: end; font-variant-numeric: tabular-nums; }
textarea.ui-input { resize: vertical; line-height: 1.5; padding-top: 8px; padding-bottom: 8px; field-sizing: content; }
/* Long text: cut to some lines, its button shows only while something is cut (pjMeasureClamps). */
.is-clamped { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: var(--lines, 4); overflow: hidden; }
.ui-btn.pj-more { justify-self: start; min-height: 24px; margin-left: -10px; color: var(--text-secondary); }
.pj-latest { max-height: 220px; overflow: auto; margin-top: 8px; padding: 8px 10px; border: 1px solid var(--border); border-radius: 8px; background: var(--surface); color: var(--text); font-size: 13px; white-space: pre-wrap; }
/* 내 답 필요 · 검토 · 진행 중: a number that wants something has its status colour. */
.pj-counts { display: inline-flex; flex-wrap: wrap; gap: 2px 10px; font-size: 12px; color: var(--ib-muted); font-variant-numeric: tabular-nums; }
.pj-count b { font-weight: 600; }
.pj-count[data-tone="wait"] { color: var(--tint-wait-fg); }
.pj-count[data-tone="done"] { color: var(--tint-done-fg); }
.pj-count[data-tone="run"] { color: var(--tint-run-fg); }
details > summary { cursor: pointer; }
/* ── Nothing here ── */
.pj-none { max-width: 520px; margin: 12vh auto 0; padding: 0 20px; display: grid; justify-items: center; gap: 10px; text-align: center; }
.pj-none > svg { width: 28px; height: 28px; color: var(--ib-muted); }
.pj-none h1, .pj-none h2 { font-size: 18px; font-weight: 650; letter-spacing: -0.01em; }
.pj-none h2:focus { outline: 0; }
.pj-none p { color: var(--text-secondary); }
.pj-none code { font-family: var(--mono); font-size: 12.5px; }
.pj-none .ui-btn { margin-top: 6px; text-decoration: none; }
/* ── Dialogs: the settings page's (a raised card; it and its scrim fade) ── */
dialog { margin: auto; border: 1px solid var(--border); border-radius: 16px; background: var(--surface); color: var(--text); padding: 20px; max-width: 440px; width: calc(100% - 32px); max-height: calc(100dvh - 32px); overflow: auto; box-shadow: var(--ib-shadow-raised); opacity: 0; transform: scale(0.97); transition: opacity var(--dur-fade) var(--ease-out), transform var(--dur-fade) var(--ease-out), overlay var(--dur-fade) allow-discrete, display var(--dur-fade) allow-discrete; }
dialog[open] { opacity: 1; transform: none; transition-duration: var(--dur-expand); }
@starting-style { dialog[open] { opacity: 0; transform: scale(0.97); } }
dialog::backdrop { background: var(--scrim); opacity: 0; transition: opacity var(--dur-fade) var(--ease-out), overlay var(--dur-fade) allow-discrete, display var(--dur-fade) allow-discrete; }
dialog[open]::backdrop { opacity: 1; }
@starting-style { dialog[open]::backdrop { opacity: 0; } }
dialog h3 { font-size: 16px; font-weight: 650; letter-spacing: -0.01em; }
dialog form { display: grid; gap: 14px; }
dialog p { font-size: 13px; color: var(--text-secondary); }
dialog summary { font-size: 13px; font-weight: 600; color: var(--text-secondary); padding: 4px 0; }
dialog details[open] > summary { margin-bottom: 10px; }
.pf-grid { display: grid; gap: 14px; }
.pf-two { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 14px 12px; }
#project-form { max-width: 520px; }
#pf-channel-note:empty { display: none; }
#pf-goal { min-height: 64px; max-height: 200px; }
.pp-del-list { display: grid; gap: 6px; font-size: 13px; color: var(--text-secondary); }
.pp-del-list strong { display: block; color: var(--text); }
@media (pointer: coarse) {
  /* 16px text, so iOS does not zoom into a focused field; 44px targets. */
  .ui-input, input, select, textarea { font-size: 16px !important; }
  details > summary { padding-block: 12px !important; }
  .ui-btn.pj-more { min-height: 44px; }
}
@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after { animation-duration: 0.01ms !important; transition-duration: 0.01ms !important; }
}
`;

const LIST_CSS = `
.pl { max-width: 1080px; margin: 0 auto; padding: 28px 20px 64px; }
.pl-head { display: flex; flex-wrap: wrap; align-items: center; gap: 12px; margin-bottom: 18px; }
.pl-head h1 { font-size: 20px; font-weight: 650; letter-spacing: -0.02em; }
.pl-head .ui-btn { margin-left: auto; }
.pl ul { display: grid; gap: 8px; }
.pj-card { display: grid; grid-template-columns: minmax(0, 1fr) auto 190px; align-items: center; gap: 6px 24px; padding: 14px 16px; border: 1px solid var(--ib-card-border); border-radius: 12px; background: var(--ib-card); box-shadow: var(--ib-shadow); color: var(--text); text-decoration: none; transition: border-color 150ms ease, transform var(--dur-press) var(--ease-out); }
.pj-card:active { transform: scale(0.995); }
.pj-card:focus-visible { border-radius: 12px; }
.pj-card-main { display: grid; gap: 2px; min-width: 0; }
.pj-card strong { font-size: 15px; font-weight: 600; letter-spacing: -0.01em; }
.pj-card-goal { font-size: 13px; color: var(--text-secondary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pj-card-mid { display: grid; justify-items: end; gap: 6px; }
.pj-card-who { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--text-secondary); }
.pj-now { display: flex; align-items: center; gap: 8px; min-width: 0; margin-top: 4px; font-size: 12.5px; color: var(--text-secondary); }
.pj-now .ui-status { flex: none; font-size: 12px; }
.pj-now-title { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pl-h { margin-bottom: 8px; font-size: 13px; font-weight: 650; color: var(--text-secondary); }
.pl-theirs { margin-top: 28px; }
.pj-card-end { display: flex; justify-content: space-between; gap: 12px; font-size: 12.5px; color: var(--ib-muted); font-variant-numeric: tabular-nums; }
.pl-shelf { margin-top: 28px; }
.pl-shelf > summary { width: fit-content; font-size: 13px; font-weight: 600; color: var(--text-secondary); padding: 4px 0; margin-bottom: 8px; }
.pl-shelf .pj-card { box-shadow: none; }
.pl .ui-skeleton { height: 72px; border-radius: 12px; }
.pl-empty { display: grid; justify-items: center; gap: 8px; padding: 56px 20px; border: 1px dashed var(--ib-card-border); border-radius: 16px; text-align: center; }
.pl-empty > svg { width: 24px; height: 24px; color: var(--ib-muted); }
.pl-empty h2 { font-size: 16px; font-weight: 650; }
.pl-empty p { max-width: 460px; color: var(--text-secondary); }
.pl-empty .ui-btn { margin-top: 8px; }
@media (hover: hover) and (pointer: fine) { .pj-card:hover { border-color: var(--ib-muted); } }
@media (max-width: 759px) {
  .pl { padding: 18px 12px 48px; }
  .pj-card { grid-template-columns: minmax(0, 1fr); }
  .pj-card-goal { white-space: normal; display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; }
  .pj-card-end { justify-content: flex-start; }
  .pj-card-mid { justify-items: start; }
  .pj-card-who { flex: none; max-width: 50%; }
}
@media (pointer: coarse) { .pj-card .ui-chip { font-size: 12px; } }
`;

const PROJECT_CSS = `
/* The window is the page: the chat and what stands beside it scroll, each by itself. */
body { display: flex; flex-direction: column; height: 100dvh; overflow: hidden; }
.pp { flex: 1; min-height: 0; width: 100%; display: grid; grid-template: "rail head tabs" auto "rail chat side" minmax(0, 1fr) / 220px minmax(0, 1fr) clamp(400px, 36vw, 600px); }
.pp-rail, .pp-side, .ch-scroll { overflow-y: auto; overscroll-behavior: contain; scrollbar-width: thin; scrollbar-color: var(--ib-card-border) transparent; }
.pp-rail { grid-area: rail; padding: 16px 10px; border-right: 1px solid var(--border); }
.pp-rail-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 0 0 8px 10px; font-size: 13px; font-weight: 650; }
.pp-rail-head a { color: inherit; text-decoration: none; }
.pp-rail ul { display: grid; gap: 2px; }
.pp-rail-row { display: grid; gap: 3px; padding: 8px 10px; border-radius: 10px; color: var(--text); text-decoration: none; transition: background-color 150ms ease; }
.pp-rail-row strong { font-size: 13.5px; font-weight: 600; display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden; }
.pp-rail-row .pj-counts { font-size: 11.5px; gap: 1px 8px; }
.pp-rail-row[aria-current="page"] { background: var(--ib-pill); }
.pp-rail-ago { font-size: 11.5px; color: var(--ib-muted); }
.pp-rail-shelf { margin-top: 12px; }
.pp-rail-shelf > summary { font-size: 12.5px; font-weight: 600; color: var(--text-secondary); padding: 6px 10px; }
/* ── Header ── */
.pp-head { grid-area: head; display: grid; grid-template: "name cost acts" auto "owner owner owner" auto "goal goal goal" auto / minmax(0, 1fr) auto auto; align-items: center; gap: 2px 12px; padding: 10px 20px; border-bottom: 1px solid var(--border); }
.pp-back { display: none; grid-area: back; justify-self: start; align-items: center; gap: 4px; margin-left: -3px; font-size: 13px; color: var(--text-secondary); text-decoration: none; }
.pp-back svg { width: 13px; height: 13px; }
.pp-head h1 { grid-area: name; font-size: 16px; font-weight: 650; line-height: 1.35; letter-spacing: -0.01em; }
.pp-goal-box { grid-area: goal; display: grid; justify-items: start; }
/* Only where the header has no line for it. */
.pp-goal-in { display: none; font-size: 13.5px; color: var(--text-secondary); }
.pp-goal-in h3 { font-size: 12.5px; font-weight: 600; }
.pp-goal-in p { --lines: 3; white-space: pre-line; overflow-wrap: anywhere; }
#pp-goal { --lines: 1; max-width: 72ch; font-size: 13px; color: var(--text-secondary); white-space: pre-line; }
.pp-head-end { grid-area: acts; display: flex; align-items: center; gap: 8px; }
#pp-cost { grid-area: cost; font-size: 13px; line-height: 34px; color: var(--text-secondary); white-space: nowrap; font-variant-numeric: tabular-nums; }
#pp-cost b { color: var(--text); font-weight: 600; }
#pp-banner:empty { display: none; }
#pp-banner:not(:empty) { padding: 12px 20px 0; }
/* ── The chat ── */
.ch { grid-area: chat; min-width: 0; min-height: 0; display: flex; flex-direction: column; }
.ch-scroll { flex: 1; min-height: 0; outline-offset: -2px; }
.ch-in { display: grid; gap: 18px; max-width: 800px; margin: 0 auto; padding: 20px 20px 12px; }
#ch-more { justify-self: center; }
#ch-loading { display: grid; gap: 10px; }
#ch-empty { display: grid; gap: 6px; padding: 12vh 0 0; text-align: center; }
#ch-empty h2 { font-size: 18px; font-weight: 650; }
#ch-empty p { max-width: 48ch; margin: 0 auto; color: var(--text-secondary); }
#ch-posts { display: grid; grid-template-columns: minmax(0, 1fr); gap: 20px; }
.ch-post { min-width: 0; display: grid; grid-template-columns: minmax(0, 1fr); justify-items: start; gap: 6px; }
.ch-post.is-mine { justify-items: end; }
.ch-who { display: flex; align-items: baseline; gap: 8px; font-size: 12.5px; }
.ch-who strong { font-weight: 600; }
.ch-who span { color: var(--ib-muted); }
.ch-say { max-width: min(100%, 60ch); padding: 9px 13px; border-radius: 14px; background: var(--ib-pill); font-size: 14.5px; white-space: pre-wrap; }
.ch-text { width: 100%; font-size: 14.5px; line-height: 1.6; }
.ch-text > :first-child { margin-top: 0; }
.ch-text > :last-child { margin-bottom: 0; }
.ch-text :is(p, ul, ol, blockquote, pre, .md-table) { margin: 0 0 0.75em; }
.ch-text p:has(+ :is(ul, ol)) { margin-bottom: 0.25em; }
.ch-text :is(h1, h2, h3, h4) { margin: 1.1em 0 0.4em; font-size: 1.05em; line-height: 1.35; }
.ch-text :is(ul, ol) { padding-left: 1.3em; }
.ch-text ul { list-style: disc; }
.ch-text li + li { margin-top: 0.2em; }
.ch-text code { padding: 0.1em 0.35em; border-radius: 4px; background: var(--ib-pill); font: 0.88em var(--mono); }
.ch-text pre { padding: 10px 12px; overflow: auto; border: 1px solid var(--border); border-radius: 8px; }
.ch-text pre code { padding: 0; background: none; }
.ch-text blockquote { padding-left: 12px; color: var(--text-secondary); box-shadow: inset 1px 0 0 var(--border-focus); }
.ch-text .md-table { overflow-x: auto; }
.ch-text table { border-collapse: collapse; }
.ch-text :is(th, td) { padding: 6px 10px; border: 1px solid var(--border); text-align: left; vertical-align: top; }
.ch-plain { white-space: pre-wrap; }
.ch-line { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 8px; font-size: 12.5px; color: var(--ib-muted); }
.ch-line[data-tone="wait"] { color: var(--tint-wait-fg); }
.ch-line[data-tone="fail"] { color: var(--tint-fail-fg); }
.ch-ask { display: grid; gap: 8px; padding: 10px 12px; border: 1px solid var(--ib-card-border); border-radius: 12px; font-size: 13px; color: var(--text-secondary); }
.ch-ask .pj-actions { justify-content: flex-start; }
.ch-files { display: flex; flex-wrap: wrap; gap: 6px; }
.ch-files img { display: block; max-width: 220px; max-height: 160px; border-radius: 10px; border: 1px solid var(--border); object-fit: cover; }
.ch-files a.ui-chip { color: inherit; text-decoration: none; }
.ch-chips { display: flex; flex-wrap: wrap; gap: 6px; max-width: 100%; }
.ch-chips li { min-width: 0; max-width: 100%; }
.ch-chip { display: inline-flex; align-items: center; gap: 8px; max-width: 100%; min-height: 32px; padding: 0 6px 0 11px; border: 1px solid var(--ib-card-border); border-radius: 999px; background: var(--ib-card); color: var(--text); font: inherit; font-size: 13px; cursor: pointer; transition: border-color 150ms ease; }
span.ch-chip { padding-right: 12px; cursor: default; }
.ch-how { flex: none; font-size: 12px; color: var(--ib-muted); }
.ch-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 550; }
.ch-chip .ui-status.is-pill { flex: none; height: 20px; padding: 0 8px 0 7px; font-size: 11.5px; }
#ch-asks:not([hidden]) { display: grid; grid-template-columns: minmax(0, 1fr); gap: 12px; margin-top: 20px; list-style: none; }
.ch-link { max-width: 100%; padding: 0; overflow: hidden; border: 0; background: none; color: var(--text-secondary); font: inherit; font-size: 12.5px; text-align: left; text-overflow: ellipsis; white-space: nowrap; cursor: pointer; }
.ch-link:hover { color: var(--text); text-decoration: underline; }
.ch-decided { width: 100%; font-size: 12.5px; color: var(--ib-muted); }
.ch-decided summary { width: fit-content; min-height: 24px; cursor: pointer; }
.ch-decided ul { display: grid; gap: 10px; margin-top: 8px; padding-left: 12px; list-style: none; box-shadow: inset 1px 0 0 var(--border-focus); }
.ch-decided li { min-width: 0; overflow-wrap: anywhere; }
.ch-decided strong { font-weight: 600; color: var(--text-secondary); }
.ch-decided [data-tone="fail"] { color: var(--tint-fail-fg); }
/* The field’s own hint gives way first: the picker says which model, and is pressed. */
.pf-controls { display: flex; flex: 0 0 auto; align-items: center; justify-content: flex-end; gap: 6px; min-width: 0; }
/* On a phone the way to take the suggestion lies over the end of its words (pfFit). */
.pf-controls[data-narrow] .ch-next { position: absolute; top: 4px; right: 4px; min-height: 40px; border: 1px solid var(--ib-card-border); background: var(--ib-card); }
.pf-controls ui-model-picker { flex: 0 1 auto; min-width: 0; max-width: 100%; }
.pf-controls ui-model-picker::part(trigger) { overflow: hidden; }
.ch-next { display: inline-flex; align-items: center; gap: 6px; min-height: 28px; padding: 0 8px; border: 0; border-radius: 8px; background: transparent; color: var(--ib-muted); font: inherit; font-size: 12px; white-space: nowrap; cursor: pointer; }
.ch-next:hover { background: var(--surface-hover, var(--ib-card)); color: var(--text); }
.ch-next kbd { padding: 1px 5px; border: 1px solid var(--ib-card-border); border-radius: 5px; font: inherit; font-size: 11px; }
@media (hover: none) { .ch-next kbd { display: none; } .ch-next { min-height: 40px; } }
@media (hover: hover) { .ch-next span { display: none; } }
.ch-picture { display: block; padding: 0; border: 0; background: none; font: inherit; color: inherit; text-align: left; cursor: zoom-in; }
.ch-acts { display: grid; gap: 8px; width: 100%; list-style: none; }
.ch-act { display: grid; gap: 4px; min-width: 0; padding: 10px 12px; border-radius: 10px; background: var(--ib-card); overflow-wrap: anywhere; }
.ch-act[data-state="open"] { border: 1px solid var(--border-focus); }
.ch-act-tasks { list-style: none; font-size: 13px; }
.ch-act-why { font-size: 12.5px; color: var(--ib-muted); }
.ch-act-btns { display: flex; gap: 8px; margin-top: 4px; }
.ch-act q { color: var(--text-secondary); quotes: '“' '”'; }
.ch-results { display: flex; flex-wrap: wrap; gap: 8px; width: 100%; list-style: none; }
.ch-results li { min-width: 0; max-width: 100%; }
.ch-made { display: inline-flex; align-items: center; gap: 8px; max-width: 100%; min-height: 40px; padding: 8px 12px; overflow: hidden; border: 1px solid var(--ib-card-border); border-radius: 10px; background: var(--ib-card); color: var(--text); text-decoration: none; }
.ch-made.is-picture { flex-wrap: wrap; width: 260px; padding: 0 0 8px; }
.ch-made.is-picture img { width: 100%; height: 150px; object-fit: cover; }
.ch-made.is-picture > :not(img) { margin-left: 12px; }
.ch-kind { flex: none; font-size: 12px; color: var(--ib-muted); }
.ch-ideas { width: 100%; border: 1px solid var(--ib-card-border); border-radius: 12px; background: var(--ib-card); }
.ch-idea { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; padding: 10px 12px; }
.ch-idea + .ch-idea { border-top: 1px solid var(--ib-card-border); }
.ch-idea > div { min-width: 0; }
.ch-idea strong { font-weight: 600; }
.ch-idea p { font-size: 13px; color: var(--text-secondary); display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 3; overflow: hidden; }
.ch-idea > :last-child:not(div) { flex: none; }
.ch-foot { position: relative; width: 100%; max-width: 800px; margin: 0 auto; padding: 0 20px 14px; display: grid; gap: 8px; }
#ch-down { position: absolute; top: -40px; left: 50%; transform: translateX(-50%); box-shadow: var(--ib-shadow); }
#ch-about { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 10px; font-size: 12.5px; color: var(--text-secondary); }
#ch-about:empty, #ch-note:empty { display: none; }
/* ── Tasks ── */
.pp-tabs { grid-area: tabs; display: flex; align-items: center; gap: 2px; padding: 8px 12px; border-left: 1px solid var(--border); border-bottom: 1px solid var(--border); overflow-x: auto; scrollbar-width: none; }
.pp-tabs button { display: flex; flex: none; align-items: center; justify-content: center; gap: 6px; min-height: 30px; padding: 0 12px; white-space: nowrap; border: 0; border-radius: 8px; background: none; color: var(--ib-text-2); font: inherit; font-size: 13px; font-weight: 500; cursor: pointer; }
.pp-tabs button[aria-selected="true"] { background: var(--ib-seg-on); color: var(--ib-text); font-weight: 600; box-shadow: var(--ib-shadow); }
/* The chat needs no tab where it has a place of its own. */
@media (min-width: 900px) { #pp-tab-chat { display: none; } }
.pp-side { grid-area: side; min-width: 0; min-height: 0; padding: 16px; border-left: 1px solid var(--border); background: var(--ib-col); }
.pp-panel, .pp:not([data-tab="tasks"]) :is(.pp-tasks, .ts), .pp.is-reading .pp-tasks { display: none; }
.pp[data-tab="context"] .pp-context, .pp[data-tab="people"] .pp-people, .pp[data-tab="crons"] .pp-crons, .pp[data-tab="usage"] .pp-usage { display: grid; gap: 14px; }
.pp-panel .ui-card > header { display: flex; align-items: center; gap: 8px; min-height: 48px; padding: 10px 16px; }
.pp-panel .ui-card > header > .is-end { margin-left: auto; }
.pp-panel h2 { font-size: 13.5px; font-weight: 650; }
/* ── Cron jobs ── */
.cr { display: grid; gap: 6px; padding: 12px 0; border-top: 1px solid var(--border); }
.cr:first-child { border-top: 0; padding-top: 0; }
.cr:last-child { padding-bottom: 0; }
.cr-title { min-width: 0; font-weight: 600; display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden; }
.cr-stop { font-size: 13px; color: var(--tint-fail-fg); }
.cr-runs { display: grid; gap: 2px; font-size: 12.5px; color: var(--ib-muted); }
.cr-runs li { display: flex; flex-wrap: wrap; gap: 0 8px; }
.cr-run a { color: var(--text-secondary); }
.cr-run[data-status="failed"] { color: var(--tint-fail-fg); }
.cr-why { min-width: 0; color: var(--text-secondary); }
#cr-form { max-width: 520px; }
#cr-prompt { min-height: 96px; max-height: 40vh; }
#cr-about p + p { margin-top: 4px; }
#cr-about:empty, #cr-note:empty { display: none; }
/* ── A task beside the chat: it takes the pane whole ── */
.pp.is-reading[data-tab="tasks"] .pp-side { padding: 0; overflow: hidden; }
.ts:not([hidden]) { display: flex; flex-direction: column; height: 100%; }
#ts-head { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 8px; padding: 8px 12px 8px 8px; border-bottom: 1px solid var(--border); background: var(--bg); }
#ts-head > * { flex: none; }
#ts-head #ts-name { flex: 1 1 0; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 14.5px; font-weight: 650; }
#ts-meta { flex-basis: 100%; display: flex; flex-wrap: wrap; align-items: center; gap: 2px 12px; padding-left: 36px; font-size: 12.5px; color: var(--ib-muted); font-variant-numeric: tabular-nums; }
#ts-meta a { color: var(--text-secondary); }
#ts-meta:empty, #ts-trouble:empty, #ts-about:empty, #ts-note:empty { display: none; }
#ts-none { margin: 16px; }
#ts-talk:not([hidden]) { flex: 1; min-height: 0; display: flex; flex-direction: column; background: var(--bg); }
.ts-scroll { flex: 1; min-height: 0; padding: 16px; display: grid; align-content: start; grid-template-columns: minmax(0, 1fr); gap: 16px; overflow-y: auto; overscroll-behavior: contain; scrollbar-width: thin; scrollbar-color: var(--ib-card-border) transparent; outline-offset: -2px; }
#ts-more { justify-self: center; }
#ts-loading:not([hidden]) { display: grid; gap: 12px; }
#ts-posts { display: grid; grid-template-columns: minmax(0, 1fr); gap: 18px; }
#ts-posts :is(.ch-say, .ch-text) { font-size: 14px; }
.ts-host { font-size: 12.5px; color: var(--ib-muted); }
.ts-added { max-width: min(100%, 60ch); font-size: 12.5px; color: var(--text-secondary); }
.ts-added summary { cursor: pointer; color: var(--ib-muted); }
.ts-added p { margin-top: 4px; white-space: pre-wrap; }
.ts-next { display: flex; flex-wrap: wrap; gap: 6px; }
.ts-next .ui-btn { max-width: 100%; height: auto; min-height: 30px; white-space: normal; text-align: left; }
.ts-ask:not([hidden]) { display: grid; gap: 10px; padding: 14px; border: 1px solid var(--tint-wait-fg); border-radius: 12px; background: var(--ib-card); font-size: 13.5px; }
.ts-ask h3, .ts-ask legend { font-size: 14px; font-weight: 650; white-space: pre-wrap; }
.ts-ask p { color: var(--text-secondary); white-space: pre-wrap; }
.ts-ask p[data-tone="fail"] { color: var(--tint-fail-fg); }
.ts-ask p[data-tone="wait"] { color: var(--tint-wait-fg); }
.ts-ask pre { max-height: 240px; padding: 10px 12px; overflow: auto; border-radius: 8px; background: var(--ib-pill); font: 12.5px/1.5 var(--mono); white-space: pre-wrap; overflow-wrap: anywhere; }
.ts-ask fieldset { display: grid; gap: 6px; border: 0; }
.ts-ask fieldset + fieldset { margin-top: 8px; }
#confirm-body { white-space: pre-line; }
.ts-choices { display: grid; gap: 6px; }
.ts-choice { display: grid; gap: 2px; width: 100%; min-height: 40px; padding: 9px 12px; border: 1px solid var(--ib-card-border); border-radius: 10px; background: var(--ib-card); color: var(--text); font: inherit; text-align: left; cursor: pointer; }
.ts-choice strong { font-weight: 600; }
.ts-choice span:not(.ui-chip) { color: var(--text-secondary); }
label.ts-choice { grid-template-columns: auto minmax(0, 1fr); align-items: baseline; gap: 10px; }
label.ts-choice > span { display: grid; gap: 2px; }
.ts-choice[aria-busy="true"] { opacity: 0.6; }
.ts-foot { position: relative; padding: 0 12px 12px; display: grid; gap: 8px; }
#ts-down { position: absolute; top: -40px; left: 50%; transform: translateX(-50%); box-shadow: var(--ib-shadow); }
#ts-about { font-size: 12.5px; color: var(--text-secondary); }
#ts-body:not([hidden]) { flex: 1; min-height: 0; }
#ts-body iframe { display: block; width: 100%; height: 100%; border: 0; }
/* ── Usage: the four kinds of token have a colour each, the numbers beside them the text's ── */
.pp-usage { --us-input: #257de0; --us-output: #f47230; --us-cache-write: #00b894; --us-cache-read: #f2a600; }
[data-theme="dark"] .pp-usage { --us-input: #338ced; --us-output: #e76624; --us-cache-write: #00a888; --us-cache-read: #d28e05; }
[data-palette="mono"] .pp-usage { --us-input: var(--text); --us-output: color-mix(in srgb, var(--text) 68%, var(--surface)); --us-cache-write: color-mix(in srgb, var(--text) 42%, var(--surface)); --us-cache-read: color-mix(in srgb, var(--text) 22%, var(--surface)); }
.pp-usage [data-kind="input"] { background: var(--us-input); }
.pp-usage [data-kind="output"] { background: var(--us-output); }
.pp-usage [data-kind="cacheWrite"] { background: var(--us-cache-write); }
.pp-usage [data-kind="cacheRead"] { background: var(--us-cache-read); }
.us-tiles { display: grid; grid-template-columns: repeat(auto-fit, minmax(120px, 1fr)); gap: 12px; }
.us-tile dt { font-size: 12.5px; color: var(--text-secondary); }
.us-tile dd, #us-total { font-size: 22px; font-weight: 650; letter-spacing: -0.02em; }
.us-tile dd span { color: var(--ib-muted); }
.us-sum { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; }
#us-cost { font-size: 13px; color: var(--text-secondary); font-variant-numeric: tabular-nums; }
#us-bar { display: flex; gap: 2px; height: 12px; }
#us-bar:empty { display: none; }
#us-bar i { flex: 0 0 3px; border-radius: 2px; }
#us-bar i:first-child { border-top-left-radius: 4px; border-bottom-left-radius: 4px; }
#us-bar i:last-child { border-top-right-radius: 4px; border-bottom-right-radius: 4px; }
#us-legend { display: flex; flex-wrap: wrap; gap: 4px 16px; font-size: 12.5px; color: var(--text-secondary); }
#us-legend li { display: inline-flex; align-items: center; gap: 6px; }
#us-legend i { width: 9px; height: 9px; border-radius: 3px; }
#us-legend b { font-weight: 600; color: var(--text); }
.us-scroll { container-type: inline-size; overflow-x: auto; }
/* Where the five do not fit, the share goes: the tokens beside it say the same. */
@container (max-width: 400px) { #us-table :is(th, td):nth-child(5) { display: none; } #us-table :is(th, td):nth-child(4) { padding-right: 0; } }
#us-table { width: 100%; border-collapse: collapse; font-size: 13px; }
#us-table th, #us-table td { padding: 9px 6px; border-top: 1px solid var(--border); text-align: left; vertical-align: top; }
#us-table thead th { border-top: 0; font-size: 12px; font-weight: 600; color: var(--ib-muted); white-space: nowrap; }
#us-table tbody th { min-width: 112px; font-weight: 500; }
#us-table tbody th a { color: var(--text); text-decoration: none; }
#us-table tbody th .ui-spinner { margin-right: 6px; }
#us-table .is-num { text-align: right; white-space: nowrap; font-variant-numeric: tabular-nums; }
#us-table :is(th, td):first-child { padding-left: 0; }
#us-table :is(th, td):last-child { padding-right: 0; }
.us-work > * { margin-right: 10px; }
.us-work a { color: var(--text-secondary); white-space: nowrap; }
#us-table .us-work { min-width: 96px; }
.us-note { font-size: 12.5px; color: var(--ib-muted); }
/* ── Other people ── */
#pp-owner { grid-area: owner; font-size: 13px; color: var(--text-secondary); }
#pp-owner b { font-weight: 600; color: var(--text); }
.pp-rail-h { margin: 14px 0 6px; padding: 0 10px; font-size: 12.5px; font-weight: 600; color: var(--text-secondary); }
.pa > header { display: flex; align-items: center; gap: 8px; min-height: 48px; padding: 10px 16px; }
.pa h2 { font-size: 13.5px; font-weight: 650; }
.pa { margin-bottom: 18px; }
.pa .is-body { display: grid; }
.pa-say { padding: 8px 10px; border-radius: 10px; background: var(--ib-pill); font-size: 13.5px; white-space: pre-line; }
.pe-share { min-inline-size: 0; padding: 14px 16px; display: grid; gap: 12px; }
.pe-share legend { float: left; width: 100%; padding: 0; font-size: 13.5px; font-weight: 650; }
.pe-share label { clear: both; display: grid; grid-template-columns: 18px minmax(0, 1fr); gap: 8px; align-items: start; cursor: pointer; }
.pe-share label input { margin-top: 3px; accent-color: var(--accent); }
.pe-share label > span { display: grid; gap: 1px; font-size: 13px; color: var(--text-secondary); }
.pe-share label b { font-size: 13.5px; font-weight: 600; color: var(--text); }
.pe-share p, #pe-admin p { font-size: 12.5px; color: var(--ib-muted); }
.pp-panel .is-body { display: grid; gap: 12px; }
#pe-admin:empty { display: none; }
.pe-row { padding: 10px 0; border-top: 1px solid var(--border); }
.pe-name { font-size: 13.5px; font-weight: 600; }
.pe-leave { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding-top: 6px; font-size: 13px; }
.pe-leave > span { min-width: 0; display: flex; flex-wrap: wrap; gap: 0 8px; color: var(--text-secondary); }
.pe-leave b { font-weight: 500; color: var(--text); }
.pe-add { display: flex; flex-wrap: wrap; gap: 8px; }
.pe-add .ui-input { flex: 1 1 200px; min-width: 0; }
.pg:not([hidden]) ~ .pg { margin-top: 18px; }
.pg h2 { display: flex; align-items: center; gap: 8px; margin-bottom: 8px; font-size: 13px; font-weight: 650; }
.pg-rows { border: 1px solid var(--ib-card-border); border-radius: 12px; background: var(--ib-card); box-shadow: var(--ib-shadow); }
.pt { display: grid; grid-template-columns: 16px minmax(0, 1fr); gap: 10px; padding: 11px 14px; }
.pt + .pt { border-top: 1px solid var(--ib-card-border); }
.pt-mark { display: grid; place-items: center; height: 20px; color: var(--ib-muted); }
.pt-mark svg { width: 14px; height: 14px; }
#pg-answer .pt-mark { color: var(--st-wait); }
#pg-review .pt-mark { color: var(--st-done); }
#pg-running .pt-mark { --ui-tone: var(--st-run); }
.pt-main { min-width: 0; display: grid; gap: 3px; }
.pt-line { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 8px; }
.pt-title { min-width: 0; max-width: 100%; font-weight: 600; color: var(--text); text-decoration: none; display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden; }
.pt-line .ui-status.is-pill { flex: none; height: 20px; padding: 0 8px 0 7px; font-size: 11.5px; }
.pt-say { font-size: 13px; color: var(--text-secondary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
/* The whole text for a press on it, and for the keyboard while it is in the row. A mouse press on a button must not
   move the row under it, so :focus-within alone would be wrong. */
.pt-say.is-open, .pt:has(:focus-visible) .pt-say { white-space: pre-line; }
.pt-foot { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 12px; min-height: 28px; font-size: 12.5px; color: var(--ib-muted); font-variant-numeric: tabular-nums; }
.pt-foot a { color: var(--text-secondary); }
.pt-link { display: inline-flex; gap: 4px; }
.pt-link b { font-weight: 600; }
.pt-link[data-state="open"] b { color: var(--tint-done-fg); }
.pt-link[data-state="merged"] b { color: var(--tint-run-fg); }
.pt-link[data-state="closed"] b { color: var(--tint-fail-fg); }
.pt-foot .pt-more { margin-left: auto; }
#pg-done-all { margin-top: 8px; }
.pp-none { padding: 40px 20px; border: 1px dashed var(--ib-card-border); border-radius: 14px; text-align: center; color: var(--text-secondary); }
.pp-tasks .ui-skeleton + .ui-skeleton { margin-top: 10px; }
/* ── What the tasks always read ── */
.pp-context > .ui-card { min-width: 0; }
.pp-context .ui-card > header { display: flex; align-items: center; gap: 8px; min-height: 52px; padding: 10px 10px 10px 16px; }
.pp-context .ui-card > header > .is-end { margin-left: auto; }
.pp-context .ui-card > .is-body { display: grid; gap: 12px; }
.in-part { display: grid; justify-items: start; }
.in-part h3, .mi-old h4, .ask-diff dt { font-size: 12px; font-weight: 600; color: var(--ib-muted); }
.in-part div { --lines: 10; width: 100%; white-space: pre-wrap; font-size: 13.5px; }
.in-form { display: grid; gap: 12px; }
#in-f-goal { min-height: 60px; max-height: 160px; }
#in-f-instructions { min-height: 180px; max-height: 50vh; }
#in-note:empty, #in-earlier:empty { display: none; }
#in-earlier { font-size: 13px; }
#in-earlier li + li { border-top: 1px solid var(--border); }
#in-earlier summary { padding: 6px 0; }
#in-earlier summary > span { color: var(--ib-muted); margin-right: 8px; }
#in-earlier summary > b { font-weight: 500; }
#in-earlier .ui-btn { margin: 8px 0 10px; }
.mm-usage-line { display: flex; justify-content: space-between; gap: 12px; font-size: 13px; color: var(--text-secondary); }
.mm-usage-line b { font-weight: 600; color: var(--text); font-variant-numeric: tabular-nums; }
.mm-bar { height: 6px; margin-top: 6px; border-radius: 999px; background: var(--ib-pill); overflow: hidden; }
.mm-bar i { display: block; height: 100%; border-radius: inherit; background: var(--st-run); }
.mm-bar[data-tone="wait"] i { background: var(--st-wait); }
.mm-bar[data-tone="fail"] i { background: var(--st-fail); }
.mm-near { margin-top: 6px; font-size: 12.5px; color: var(--tint-wait-fg); }
.mm-about { font-size: 12.5px; color: var(--ib-muted); }
.mm-tidy { padding: 10px 12px; border: 1px solid var(--ib-card-border); border-radius: 10px; font-size: 13px; }
.mm-tidy p { margin: 2px 0 6px; font-size: 12.5px; color: var(--text-secondary); }
.mm-tidy-row { display: flex; justify-content: space-between; gap: 12px; width: 100%; padding: 5px 0; border: 0; background: none; color: var(--text); font: inherit; text-align: left; cursor: pointer; }
.mm-tidy-row span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.mm-tidy-row b { flex: none; font-weight: 500; color: var(--ib-muted); font-variant-numeric: tabular-nums; }
.mm-kind + .mm-kind, .mm-gone { margin-top: 14px; }
.mm-kind > header { display: flex; align-items: center; gap: 8px; }
.mm-kind > header h3 { font-size: 13.5px; font-weight: 650; }
.mm-kind > header .ui-btn { margin-left: auto; }
.mm-none { padding: 6px 0; font-size: 13px; color: var(--ib-muted); }
.mi { padding: 10px 0; display: grid; gap: 4px; }
.mi + .mi { border-top: 1px solid var(--border); }
/* Its line stays in the mono pair, where the wash is gone. */
.mi.is-lit { --lit: color-mix(in srgb, var(--st-wait) calc(14% * var(--chroma, 1)), var(--ib-card)); background: var(--lit); box-shadow: 0 0 0 6px var(--lit), 0 0 0 7px color-mix(in srgb, var(--st-wait) 40%, var(--border)); border-radius: 4px; }
.mi-top { display: flex; align-items: flex-start; gap: 8px; }
.mi-title { flex: 1 1 auto; min-width: 0; font-size: 13.5px; font-weight: 600; }
.mi-pin { flex: none; }
.mi-body { font-size: 13px; color: var(--text-secondary); white-space: pre-wrap; }
.mi-foot { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 2px 10px; font-size: 12px; color: var(--ib-muted); }
.mi-from { flex: 1 1 150px; min-width: 0; display: flex; flex-wrap: wrap; gap: 0 10px; }
.mi-from a { color: inherit; }
.mi-acts { display: inline-flex; margin-right: -7px; }
.mi-acts [data-on] { color: var(--text); }
.mi-old { margin-top: 4px; padding: 8px 10px; border-radius: 10px; background: var(--ib-pill); font-size: 13px; }
.mi-old li { display: grid; gap: 4px; justify-items: start; padding: 8px 0; }
.mi-old li + li { border-top: 1px solid var(--border); }
.mi-old-head { display: flex; justify-content: space-between; gap: 10px; width: 100%; }
.mi-old-head strong { font-weight: 600; }
.mi-old-head span { flex: none; font-size: 12px; color: var(--text-secondary); }
.mi-old-body { white-space: pre-wrap; color: var(--text-secondary); }
.me { display: grid; gap: 10px; }
.me textarea { min-height: 84px; max-height: 40vh; }
[id^="me-note"]:empty, #mm-trouble:empty, #mm-usage:empty { display: none; }
.mm-gone > summary { font-size: 12.5px; font-weight: 600; color: var(--text-secondary); }
.mm-gone .mi-title { font-weight: 500; color: var(--text-secondary); }
.pp-context #mm-asks-rows { gap: 0; }
.ask { display: grid; gap: 6px; padding: 14px 0; }
.ask:first-child { padding-top: 0; }
.ask:last-child { padding-bottom: 0; }
.ask + .ask { border-top: 1px solid var(--border); }
.ask-head { display: flex; align-items: flex-start; gap: 8px; font-size: 13.5px; }
.ask-head .ui-chip { flex: none; }
.ask-why { font-size: 13px; color: var(--text-secondary); }
.ask-diff { display: grid; gap: 8px; }
.ask-diff > div { display: grid; padding: 8px 10px; border-radius: 10px; background: var(--ib-pill); font-size: 13px; }
.ask-diff > .is-next { background: color-mix(in srgb, var(--st-done) calc(10% * var(--chroma, 1)), var(--ib-card)); box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--st-done) calc(30% * var(--chroma, 1)), var(--ib-card-border)); }
.ask-diff dd { --lines: 6; white-space: pre-wrap; }
@media (hover: hover) and (pointer: fine) {
  .pp-rail-row:hover { background: var(--ib-pill); }
  button.ch-chip:hover, .ts-choice:hover { border-color: var(--ib-muted); }
  .pp-back:hover { color: var(--text); text-decoration: underline; }
  .pt-title:is(a):hover, .mm-tidy-row:hover span { text-decoration: underline; text-underline-offset: 2px; }
}
@media (max-width: 1239px) {
  .pp { grid-template: "head tabs" auto "chat side" minmax(0, 1fr) / minmax(0, 1fr) clamp(380px, 42vw, 520px); }
  .pp-rail { display: none; }
  .pp-head { grid-template: "back back back" auto "name cost acts" auto "owner owner owner" auto "goal goal goal" auto / minmax(0, 1fr) auto auto; }
  .pp-back { display: inline-flex; }
}
/* One line of header where the screen is narrow or low (a phone, a foldable): the words are what it is opened for. */
@media (max-width: 899px), (max-width: 1239px) and (max-height: 700px) {
  .pp-head { grid-template: "back name cost acts" auto "owner owner owner owner" auto / auto minmax(0, 1fr) auto auto; gap: 0 8px; padding: 4px 12px; }
  .pp-back { justify-content: center; width: 40px; height: 40px; margin-left: -10px; }
  .pp-back svg { width: 18px; height: 18px; }
  :is(.pp-back, #pp-settings) span { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
  .pp-head h1 { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .pp-goal-box { display: none; }
  .pp-goal-in:not([hidden]) { display: block; }
  .pp-tabs { padding: 4px 8px; }
}
/* No room for two: the chat is the first tab, and what stood beside it the others. */
@media (max-width: 899px) {
  .pp { grid-template: "head" auto "tabs" auto "main" minmax(0, 1fr) / minmax(0, 1fr); }
  /* The way back leads to the list, where the bar of the whole site is. */
  body:has(#pp:not([hidden]) > .pp-head:not([hidden])) .topbar { display: none; }
  .pp-head { padding-top: max(4px, env(safe-area-inset-top)); border-bottom: 0; }
  /* An open task is a screen of its own; its way back leads here. */
  .pp.is-reading[data-tab="tasks"] :is(.pp-head, .pp-tabs) { display: none; }
  #ts-head { display: grid; grid-template: "back name stop card out" auto "back meta stop card out" auto / auto minmax(0, 1fr); grid-auto-columns: auto; gap: 0 6px; padding: 5px 8px; padding-top: max(5px, env(safe-area-inset-top)); }
  #ts-back { grid-area: back; }
  #ts-head #ts-name { grid-area: name; font-size: 15px; }
  /* Its links are more than fit: the line scrolls. */
  #ts-meta { grid-area: meta; flex-wrap: nowrap; gap: 12px; margin: -10px 0; padding: 10px 0; overflow-x: auto; scrollbar-width: none; white-space: nowrap; }
  #ts-meta > * { flex: none; }
  #ts-stop { grid-area: stop; }
  #ts-card { grid-area: card; }
  #ts-out { grid-area: out; }
  .ch, .pp-side { grid-area: main; }
  .pp-side { padding: 12px; border-left: 0; }
  /* The chosen tab stops clear of the fade below, also of one that is only about to be there. */
  .pp-tabs { border-left: 0; scroll-padding-inline-end: 40px; }
  .pp-tabs button { flex: 1 0 auto; min-height: 40px; padding: 0 9px; font-size: 14px; }
  /* More of them than fit: the row fades where it goes on (ppTabsMore). */
  .pp-tabs[data-more] { mask-image: linear-gradient(to right, black calc(100% - 36px), transparent); }
  .pp[data-tab="chat"] .pp-side, .pp:not([data-tab="chat"]) .ch { display: none; }
  .ch-in { padding: 14px 12px 8px; }
  .ch-foot { padding: 0 12px max(10px, env(safe-area-inset-bottom)); }
  .ts-foot { padding-bottom: max(10px, env(safe-area-inset-bottom)); }
  .ts-scroll { padding: 12px; }
}
@media (max-width: 599px) {
  /* The task's own card has its cost (자세히), and 사용량 the cost of all. */
  #pp-cost, #ts-meta > span:not(.ui-status) { display: none; }
}
/* A folded phone on its side: name and tabs share a row. */
@media (min-width: 560px) and (max-width: 899px) and (max-height: 480px) {
  .pp { grid-template: "head tabs" auto "main main" minmax(0, 1fr) / minmax(0, 21em) minmax(0, 1fr); }
  .pp-head { border-bottom: 1px solid var(--border); padding-right: 4px; }
  #pp-cost, #pp-owner { display: none; }
}
/* A mouse that cannot swipe sideways needs something to take hold of. */
@media (pointer: fine) { .pp-tabs, #ts-meta { scrollbar-width: thin; } }
/* Read at arm's length, pressed with a finger. */
@media (pointer: coarse) {
  .mm-tidy-row { min-height: 44px; align-items: center; }
  /* Where the links wrap, the padding of one line does not lie over the next. */
  .pt-foot { row-gap: 16px; }
  .pt-foot a { margin: -8px 0; padding: 11px 0; }
  .pt-title { font-size: 15px; }
  /* The whole row opens the task; what else it has lies over that. */
  .pt { position: relative; }
  a.pt-title::after { content: ''; position: absolute; inset: 0; }
  .pt-say, .pt-foot :is(a, button) { position: relative; z-index: 1; }
  .pt-say { font-size: 14px; }
  .pt-foot { font-size: 13px; }
  .ch-chip { min-height: 40px; }
  .pp-tabs button { min-height: 40px; }
  .ch-act-btns .ui-btn { min-height: 40px; }
  .ch-act-tasks, .ch-act-why, .ch-decided, .ch-link { font-size: 13.5px; }
  .ch-link, .ch-decided summary { min-height: 40px; }
  .ts-ask > .ch-link { margin: -8px 0; }
  .pp :is(.ui-count, .ui-chip, .ui-status.is-pill), .ch-chip .ui-status.is-pill, .pj-count-n, .pp-rail-row .pj-counts, .pp-rail-ago { font-size: 12px; }
  .pp :is(.ch-say, .ch-text), #ts-posts :is(.ch-say, .ch-text) { font-size: 16px; }
  .ch-who, .ch-line, #ts-meta, .ts-added, .ts-host { font-size: 13px; }
  .ch-chip, .ch-idea p, #ts-ask pre { font-size: 14px; }
  #ts-meta { row-gap: 20px; }
  #ts-meta a { margin: -10px 0; padding: 10px 0; }
  #ts-ask:not([hidden]) { font-size: 15px; }
  #ts-ask h3, #ts-ask legend { font-size: 15.5px; }
}
`;

// The app bar: the links every page has (app-bar-nav.test.ts compares the lists), and 프로젝트, which these pages are.
const APP_BAR_JS = `
var APP_BAR_NAV = [
  { id: 'dashboard', label: '대시보드', href: '/dashboard', icon: 'board', title: '에이전트 인박스 — 작업 카드 보드' },
  { id: 'conversations', label: '대화', href: '/conversations', icon: 'chat', title: '지난 대화를 모두 봅니다' },
  { id: 'settings', label: '설정', href: '/dashboard/settings', icon: 'gear', title: 'Slack 명령으로 바꾸던 설정을 여기서 확인하고 바꿉니다' },
  { id: 'memory', label: '기억', href: '/dashboard/settings#memory', icon: 'brain', title: '에이전트가 기억하는 개인 메모리와 관찰 기록을 보고 고칩니다' },
];
${PROJECTS_LINK_JS}
PROJECTS_LINK.current = true;
var _projectsHere = true; // off while the page has not heard whether the viewer has projects on (renderNoProjectPage)
var _appBarAccount = null; // { name, href, role? } once /auth/me answers
function paintAppBar() {
  var bar = document.getElementById('app-bar');
  if (!bar) return;
  var data = {
    brand: { label: 'soma-work', mark: true, href: '/dashboard' },
    nav: _projectsHere ? APP_BAR_NAV.concat([PROJECTS_LINK]) : APP_BAR_NAV,
    navLabel: '주 메뉴',
    // The head's theme script answers the bar's ui-theme-change, its sound script the speaker.
    theme: somaThemeNow().theme,
    palette: somaThemeNow().palette,
    design: somaThemeNow().design,
    designs: SOMA_DESIGNS,
    sound: typeof _somaOn !== 'undefined' && !!_somaOn,
  };
  if (_appBarAccount) data.account = _appBarAccount;
  bar.data = data;
}
`;

function shell(options: {
  title: string;
  css: string;
  body: string;
  js: string;
  elements?: readonly string[];
}): string {
  const html = `<!DOCTYPE html>
<html lang="ko">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${options.title}</title>
<script data-fouc>${themeClientJs()}</script>
<script data-sound>${soundClientJs(UI_LIB_VERSION)}</script>
<style id="ui-kit">
${uiLibKitCss()}
</style>
<style>${PAGE_CSS}${options.css}</style>
<style id="ui-tokens">
${uiLibTokensCss()}
${pageTokenAliases()}
</style>
</head>
<body>
<header class="topbar" id="topbar"><ui-app-bar id="app-bar" lang="ko"></ui-app-bar></header>
${options.body}
<script>${APP_BAR_JS}${options.js}</script>
${['app-bar', ...(options.elements ?? [])].map((name) => `<script type="module" src="/dashboard/ui/${name}.js?v=${UI_LIB_VERSION}"></script>`).join('\n')}
</body>
</html>`;
  return fillUiIcons(html).replace(/<i data-pj-pin><\/i>/g, PIN_SVG);
}

/** The dialogs both pages open, and where their toasts appear. */
const DIALOGS = `<dialog id="confirm" aria-labelledby="confirm-title" aria-describedby="confirm-body">
  <form method="dialog">
    <h3 id="confirm-title"></h3>
    <p id="confirm-body"></p>
    <div class="pj-actions">
      <button type="submit" class="ui-btn" id="confirm-cancel" value="cancel">취소</button>
      <button type="submit" class="ui-btn is-primary" id="confirm-ok" value="ok"></button>
    </div>
  </form>
</dialog>
<dialog id="project-form" aria-labelledby="pf-title">
  <form id="pf" novalidate>
    <h3 id="pf-title">새 프로젝트</h3>
    <div class="pj-field"><label for="pf-name">이름</label><input class="ui-input" type="text" id="pf-name" autocomplete="off" maxlength="80" aria-required="true"></div>
    <div class="pj-field"><label for="pf-channel">기본 Slack 채널</label><select class="ui-input" id="pf-channel" aria-describedby="pf-channel-note"></select><small id="pf-channel-note" role="status"></small></div>
    <details id="pf-more">
      <summary>더 정하기</summary>
      <div class="pf-grid">
        <div class="pj-field"><label for="pf-goal">목표</label><textarea class="ui-input" id="pf-goal" rows="2" maxlength="2000" placeholder="이 프로젝트로 이루려는 것"></textarea></div>
        <div class="pj-field"><label for="pf-repo">저장소</label><input class="ui-input" type="text" id="pf-repo" autocomplete="off" spellcheck="false" placeholder="owner/repo"></div>
        <div class="pf-two">
          <div class="pj-field"><label for="pf-model">작업 모델</label><select class="ui-input" id="pf-model"></select></div>
          <div class="pj-field"><label for="pf-effort">작업 추론 강도</label><select class="ui-input" id="pf-effort"></select></div>
          <div class="pj-field"><label for="pf-chat-model">채팅 모델</label><select class="ui-input" id="pf-chat-model"></select></div>
          <div class="pj-field"><label for="pf-chat-effort">채팅 추론 강도</label><select class="ui-input" id="pf-chat-effort"></select></div>
        </div>
        <p class="pf-about">작업은 실제로 일하는 쪽이고, 채팅은 작업을 고르고 시키고 결과를 알리는 쪽입니다.</p>
      </div>
    </details>
    <div id="pf-note" aria-live="polite"></div>
    <div class="pj-actions">
      <button type="button" class="ui-btn" data-act="pfClose">취소</button>
      <button type="submit" class="ui-btn is-primary" id="pf-save">만들기</button>
    </div>
  </form>
</dialog>
<div class="ui-tok"><ui-toaster id="pj-toaster" lang="ko"></ui-toaster></div>`;

const LIST_BODY = `<div id="pj-trouble" aria-live="polite"></div>
<main class="pl" id="pl-main">
  <header class="pl-head"><h1>프로젝트</h1><button type="button" class="ui-btn is-primary" id="pl-new" data-act="newProject" data-ui-sound="press" hidden><i data-ui-icon="plus"></i>새 프로젝트</button></header>
  <div id="pl-loading" role="status"><span class="ui-sr-only">불러오는 중…</span><div class="ui-skeleton"></div></div>
  <h2 class="pl-h" id="pl-mine-h" hidden>내 프로젝트</h2>
  <ul id="pl-live" hidden></ul>
  <section class="pl-empty" id="pl-empty" hidden>
    <i data-ui-icon="target"></i>
    <h2>아직 내 프로젝트가 없습니다</h2>
    <p>프로젝트는 같은 목표로 하는 작업을 한곳에 모읍니다. 지침과 메모리를 한 번 적어 두면 그 프로젝트의 모든 작업이 읽고 시작합니다.</p>
    <button type="button" class="ui-btn is-primary" data-act="newProject" data-ui-sound="press"><i data-ui-icon="plus"></i>새 프로젝트</button>
  </section>
  <section class="pl-theirs" id="pl-theirs" aria-labelledby="pl-theirs-h" hidden><h2 class="pl-h" id="pl-theirs-h">다른 사람의 프로젝트</h2><ul id="pl-others"></ul></section>
  <details class="pl-shelf" id="pl-shelf" hidden><summary>보관한 프로젝트 <span id="pl-shelf-count"></span></summary><ul id="pl-shelved"></ul></details>
</main>
<section class="pj-none" id="pj-gone" hidden>
  <h2>프로젝트를 볼 수 없습니다</h2>
  <p>프로젝트 기능이 꺼졌습니다. Slack에서 <code>projects on</code>으로 켜거나 대시보드 설정의 프로젝트 (실험)을 켜면 다시 보입니다.</p>
  <a class="ui-btn" href="/dashboard/settings">설정 열기</a>
</section>
${DIALOGS}`;

const GROUPS = [
  { id: 'answer', label: '내 답이 필요함', tone: 'wait' },
  { id: 'review', label: '검토할 것', tone: 'done' },
  { id: 'running', label: '진행 중', tone: 'run' },
  { id: 'resting', label: '쉬는 중', tone: '' },
  { id: 'done', label: '끝난 작업', tone: '' },
] as const;

const groupHtml = ({ id, label, tone }: (typeof GROUPS)[number]) =>
  `<section class="pg" id="pg-${id}" data-label="${label}" aria-labelledby="pg-${id}-h" hidden><h2 id="pg-${id}-h">${id === 'answer' ? `<span id="pg-answer-l">${label}</span>` : label} <span class="ui-count" id="pg-${id}-n"${tone ? ` data-tone="${tone}"` : ''}></span></h2><ul class="pg-rows" id="pg-${id}-rows"></ul>${id === 'done' ? '<button type="button" class="ui-btn is-sm" id="pg-done-all" data-act="ppDoneAll" aria-expanded="false" hidden></button>' : ''}</section>`;

const kindHtml = (id: string, label: string, none: string) =>
  `<section class="mm-kind"><header><h3>${label}</h3><span class="ui-count" id="mm-${id}-n"></span><button type="button" class="ui-btn is-sm" id="mm-${id}-add" data-act="meAdd" data-kind="${id}" aria-label="${label} 추가"><i data-ui-icon="plus"></i>추가</button></header><ul id="mm-${id}"></ul><p class="mm-none" id="mm-${id}-none" hidden>${none}</p></section>`;

const PROJECT_BODY = `<div id="pj-trouble" aria-live="polite"></div>
<section class="pj-none" id="pj-gone" hidden>
  <h2 id="pj-gone-title" tabindex="-1">프로젝트를 찾을 수 없습니다</h2>
  <p>삭제했거나, 만든 사람이 공개하지 않기로 했거나, 프로젝트 기능을 껐습니다.</p>
  <a class="ui-btn" href="/dashboard/projects">프로젝트 목록</a>
</section>
<div class="pp" id="pp" data-tab="chat">
  <nav class="pp-rail" aria-label="프로젝트 목록">
    <div class="pp-rail-head"><a href="/dashboard/projects">프로젝트</a><button type="button" class="ui-btn is-sm" id="pp-rail-new" data-act="newProject" hidden><i data-ui-icon="plus"></i>새 프로젝트</button></div>
    <ul id="pp-rail-live"></ul>
    <h2 class="pp-rail-h" id="pp-rail-others-h" hidden>다른 사람의 프로젝트</h2>
    <ul id="pp-rail-others"></ul>
    <details class="pp-rail-shelf" id="pp-rail-shelf" hidden><summary>보관한 프로젝트 <span id="pp-rail-shelf-n"></span></summary><ul id="pp-rail-shelved"></ul></details>
  </nav>
  <header class="pp-head" id="pp-head" hidden>
    <a class="pp-back" href="/dashboard/projects"><i data-ui-icon="chevron-left"></i><span>프로젝트 목록</span></a>
    <h1 id="pp-name"></h1>
    <span id="pp-cost"></span>
    <div class="pp-head-end">
      <button type="button" class="ui-btn is-sm" id="pp-settings" data-act="ppSettings" hidden><i data-ui-icon="gear"></i><span>설정</span></button>
      <ui-menu id="pp-menu" lang="ko" placement="bottom-end"><button type="button" slot="trigger" class="ui-icon-btn is-sm is-bordered" id="pp-menu-btn" aria-label="더 보기" title="더 보기"><i data-ui-icon="more"></i></button></ui-menu>
    </div>
    <p id="pp-owner" hidden></p>
    <div class="pp-goal-box"><p id="pp-goal" class="is-clamped" data-clamp="pp-goal-more"></p><button type="button" class="ui-btn is-quiet is-sm pj-more" id="pp-goal-more" data-act="clamp" aria-expanded="false" hidden>펼치기</button></div>
  </header>
  <main class="ch" id="pp-chat" aria-label="프로젝트 채팅">
    <div id="pp-banner"></div>
    <div class="ch-scroll" id="ch-scroll" tabindex="0" aria-label="대화">
      <div class="ch-in">
        <button type="button" class="ui-btn is-sm" id="ch-more" data-act="chMore" hidden>앞의 대화 보기</button>
        <div id="ch-loading" role="status"><span class="ui-sr-only">불러오는 중…</span><div class="ui-skeleton is-block"></div><div class="ui-skeleton is-block"></div></div>
        <section id="ch-empty" hidden>
          <h2>무엇을 할까요?</h2>
          <p>여기에 말하면 프로젝트가 바로 답하거나, 하던 작업에 이어서 시키거나, 새 작업을 만들어 시킵니다. 작업이 끝나거나 질문하면 여기에 알려 줍니다.</p>
        </section>
        <ul id="ch-posts" role="log" aria-live="polite" aria-relevant="additions" data-md="/dashboard/ui/ai-answer.js?v=${UI_LIB_VERSION}"></ul>
        <ul id="ch-asks" aria-label="답이 필요한 요청" aria-live="polite" aria-relevant="additions" hidden></ul>
      </div>
    </div>
    <div class="ch-foot">
      <button type="button" class="ui-btn is-sm" id="ch-down" data-act="chDown" hidden>새 글 보기</button>
      <div id="ch-note" role="status"></div>
      <div id="ch-about"></div>
      <div id="ch-heard" role="status"></div>
      <div class="ui-tok"><ui-composer id="ch-composer" lang="ko"><div class="pf-controls" slot="end"><span id="ch-next"></span><ui-model-picker id="ch-picker" lang="ko" side="top" hidden></ui-model-picker></div></ui-composer></div>
    </div>
  </main>
  <div class="pp-tabs" id="pp-tabs" role="tablist" aria-label="프로젝트 보기">
    <button type="button" role="tab" id="pp-tab-chat" data-act="ppTab" data-tab="chat" aria-controls="pp-chat" aria-selected="false" tabindex="-1">채팅</button>
    <button type="button" role="tab" id="pp-tab-tasks" data-act="ppTab" data-tab="tasks" aria-controls="pp-tasks" aria-selected="true">작업 <span class="ui-count" id="pp-tab-tasks-n" data-tone="wait" hidden></span></button>
    <button type="button" role="tab" id="pp-tab-context" data-act="ppTab" data-tab="context" aria-controls="pp-context" aria-selected="false" tabindex="-1" hidden>컨텍스트 <span class="ui-count" id="pp-tab-asks" data-tone="wait" hidden></span></button>
    <button type="button" role="tab" id="pp-tab-crons" data-act="ppTab" data-tab="crons" aria-controls="pp-crons" aria-selected="false" tabindex="-1">크론잡 <span class="ui-count" id="pp-tab-crons-n" hidden></span></button>
    <button type="button" role="tab" id="pp-tab-usage" data-act="ppTab" data-tab="usage" aria-controls="pp-usage" aria-selected="false" tabindex="-1">사용량</button>
    <button type="button" role="tab" id="pp-tab-people" data-act="ppTab" data-tab="people" aria-controls="pp-people" aria-selected="false" tabindex="-1" hidden>공개와 허락</button>
  </div>
  <aside class="pp-side" id="pp-side" aria-label="작업과 설정">
    <section class="ts" id="ts" aria-labelledby="ts-name" hidden>
      <header id="ts-head">
        <button type="button" class="ui-icon-btn is-sm" id="ts-back" data-act="tsClose" aria-label="작업 목록" title="작업 목록"><i data-ui-icon="chevron-left"></i></button>
        <strong id="ts-name"></strong>
        <button type="button" class="ui-btn is-sm" id="ts-stop" data-act="tsStop" hidden>멈추기</button>
        <button type="button" class="ui-btn is-sm" id="ts-card" data-act="tsCard" aria-pressed="false" title="작업 계획, 작업 로그, 변경점, 산출물" hidden>자세히</button>
        <a class="ui-icon-btn is-sm" id="ts-out" href="#" target="_blank" rel="noopener" aria-label="새 탭에서 열기" title="새 탭에서 열기"><i data-ui-icon="external"></i></a>
        <div id="ts-meta"></div>
      </header>
      <p class="pp-none" id="ts-none" hidden></p>
      <div id="ts-talk" hidden>
        <div class="ts-scroll" id="ts-scroll" tabindex="0" aria-label="작업 대화">
          <button type="button" class="ui-btn is-sm" id="ts-more" data-act="tsMore" hidden>앞의 대화 보기</button>
          <div id="ts-loading" role="status" hidden><span class="ui-sr-only">불러오는 중…</span><div class="ui-skeleton is-block"></div><div class="ui-skeleton is-block"></div></div>
          <div id="ts-trouble"></div>
          <ul id="ts-posts" role="log" aria-live="polite" aria-relevant="additions"></ul>
          <section id="ts-ask" class="ts-ask" data-asks="" aria-label="작업이 묻는 것" hidden></section>
        </div>
        <div class="ts-foot">
          <button type="button" class="ui-btn is-sm" id="ts-down" data-act="tsDown" hidden>새 글 보기</button>
          <div id="ts-note" role="status"></div>
          <div id="ts-about"></div>
          <div id="ts-heard" role="status"></div>
      <div class="ui-tok"><ui-composer id="ts-composer" lang="ko"><div class="pf-controls" slot="end"><span id="ts-next"></span><ui-model-picker id="ts-picker" lang="ko" side="top" hidden></ui-model-picker></div></ui-composer></div>
        </div>
      </div>
      <div id="ts-body" hidden></div>
    </section>
    <section class="pp-tasks" id="pp-tasks" aria-label="작업">
      <div class="pp-goal-in" id="pp-goal-in" hidden><h3>목표</h3><p class="is-clamped" data-clamp="pp-goal-in-more"></p><button type="button" class="ui-btn is-quiet is-sm pj-more" id="pp-goal-in-more" data-act="clamp" aria-expanded="false" hidden>펼치기</button></div>
      <section class="ui-card pa" id="pa" aria-labelledby="pa-h" hidden>
        <header><h2 id="pa-h">허락을 기다리는 지시</h2><span class="ui-count" id="pa-n" data-tone="wait"></span></header>
        <ul class="is-body" id="pa-rows"></ul>
      </section>
      <div id="pp-loading" role="status"><span class="ui-sr-only">불러오는 중…</span><div class="ui-skeleton is-block"></div><div class="ui-skeleton is-block"></div></div>
      <div id="pp-groups">${GROUPS.map(groupHtml).join('')}</div>
      <p class="pp-none" id="pp-none" hidden></p>
    </section>
    <section class="pp-panel pp-crons" id="pp-crons" aria-label="크론잡">
      <section class="ui-card" aria-labelledby="cr-h">
        <header><h2 id="cr-h">정한 때마다 시키는 일</h2><button type="button" class="ui-btn is-sm is-end" id="cr-add" data-act="crAdd" hidden><i data-ui-icon="plus"></i>크론잡 더하기</button></header>
        <div class="is-body">
          <p class="mm-about">정한 때가 되면 이 프로젝트의 작업으로 실행합니다. 지침과 메모리를 읽고 시작하고, 더한 사람의 계정과 비용으로 실행합니다.</p>
          <ul id="cr-rows" hidden></ul>
          <p class="mm-none" id="cr-none" hidden>아직 크론잡이 없습니다.</p>
        </div>
      </section>
    </section>
    <section class="pp-panel pp-usage" id="pp-usage" aria-label="사용량">
      <section class="ui-card" aria-labelledby="us-work-h">
        <header><h2 id="us-work-h">활동</h2></header>
        <div class="is-body"><dl class="us-tiles" id="us-work"></dl></div>
      </section>
      <section class="ui-card" aria-labelledby="us-tokens-h">
        <header><h2 id="us-tokens-h">토큰</h2></header>
        <div class="is-body">
          <div class="us-sum"><strong id="us-total"></strong><span id="us-cost"></span></div>
          <div id="us-bar" aria-hidden="true"></div>
          <ul id="us-legend"></ul>
          <div class="us-scroll"><table id="us-table" hidden>
            <thead><tr><th scope="col">작업</th><th scope="col">결과물</th><th scope="col" class="is-num">토큰</th><th scope="col" class="is-num">비용</th><th scope="col" class="is-num">비중</th></tr></thead>
            <tbody id="us-rows"></tbody>
          </table></div>
          <p class="mm-none" id="us-none" hidden>아직 작업이 없습니다.</p>
          <p class="us-note">진행 중인 턴은 끝난 호출까지만 셉니다. 코드 변경은 PR의 줄 수이고, PR이 없는 작업은 작업 폴더에서 바뀐 줄 수입니다.</p>
          <p class="us-note" id="us-mine" hidden>내가 볼 수 있는 작업만 셉니다.</p>
          <p class="us-note" id="us-unread" hidden>프로젝트 채팅의 사용량을 읽지 못해 합계에서 빠졌습니다.</p>
        </div>
      </section>
    </section>
    <section class="pp-panel pp-people" id="pp-people" aria-label="공개와 허락">
      <fieldset class="ui-card pe-share" id="pe-share" hidden>
        <legend>다른 사람에게 보이는 것</legend>
        <label><input type="radio" name="pe-share" value="work"><span><b>작업 진행</b><span>로그인한 모두가 이름, 목표, 작업과 비용을 봅니다. 지침과 메모리는 보이지 않습니다.</span></span></label>
        <label><input type="radio" name="pe-share" value="all"><span><b>작업 진행과 지침, 메모리</b><span>모두가 지침과 메모리도 읽습니다. 고치는 것은 나만 합니다.</span></span></label>
        <label><input type="radio" name="pe-share" value="owner"><span><b>나만</b><span>나와 관리자, 아래에서 허락한 사람만 봅니다.</span></span></label>
        <p>비공개 채널과 DM에서 한 작업은 무엇을 골라도 그 작업을 시킨 사람과 나, 관리자만 봅니다.</p>
      </fieldset>
      <section class="ui-card" aria-labelledby="pe-h">
        <header><h2 id="pe-h">묻지 않고 지시할 수 있는 사람</h2><span class="ui-count" id="pe-n"></span></header>
        <div class="is-body">
          <p class="mm-about">여기 없는 사람이 지시하면 프로젝트를 만든 사람에게 먼저 묻습니다. 지시는 보낸 사람의 계정과 비용으로 실행하고, 그 사람의 작업이 메모리에 저장하려는 것은 제안으로 남깁니다.</p>
          <div id="pe-admin"></div>
          <ul id="pe-rows"></ul>
          <p class="mm-none" id="pe-none" hidden>아직 허락한 사람이 없습니다.</p>
          <div class="pe-add" id="pe-add" hidden><label class="ui-sr-only" for="pe-who">허락할 사람</label><select class="ui-input" id="pe-who"></select><button type="button" class="ui-btn" data-act="peAdd"><i data-ui-icon="plus"></i>전체에 지시하도록 허락</button></div>
        </div>
      </section>
    </section>
    <section class="pp-panel pp-context" id="pp-context" aria-label="목표, 지침, 메모리">
    <section class="ui-card" id="mm-asks" aria-labelledby="mm-asks-h" hidden>
      <header><h2 id="mm-asks-h">확인할 제안</h2><span class="ui-count" id="mm-asks-n" data-tone="wait"></span></header>
      <ul class="is-body" id="mm-asks-rows"></ul>
    </section>
    <section class="ui-card" aria-labelledby="in-h">
      <header><h2 id="in-h">지침</h2><button type="button" class="ui-btn is-sm is-end" id="in-edit-btn" data-act="inEdit" hidden><i data-ui-icon="edit"></i>고치기</button></header>
      <div class="is-body" id="in-view">
        <div class="in-part" id="in-goal-part" hidden><h3>목표</h3><div id="in-goal" class="is-clamped" data-clamp="in-goal-more"></div><button type="button" class="ui-btn is-quiet is-sm pj-more" id="in-goal-more" data-act="clamp" aria-expanded="false" hidden>펼치기</button></div>
        <div class="in-part"><h3>지침</h3><div id="in-text" class="is-clamped" data-clamp="in-text-more" hidden></div><button type="button" class="ui-btn is-quiet is-sm pj-more" id="in-text-more" data-act="clamp" aria-expanded="false" hidden>펼치기</button><p class="mm-none" id="in-none" hidden></p></div>
      </div>
      <form class="is-body in-form" id="in-form" novalidate hidden>
        <div class="pj-field"><label for="in-f-goal">목표</label><textarea class="ui-input" id="in-f-goal" rows="2" data-max="2000"></textarea><span class="pj-count-n" id="in-f-goal-n"></span></div>
        <div class="pj-field"><label for="in-f-instructions">지침</label><textarea class="ui-input" id="in-f-instructions" rows="8" data-max="16000"></textarea><span class="pj-count-n" id="in-f-instructions-n"></span></div>
        <div id="in-note" aria-live="polite"></div>
        <div class="pj-actions"><button type="button" class="ui-btn is-sm" id="in-earlier-btn" data-act="inEarlier" aria-expanded="false" aria-controls="in-earlier" style="margin-right:auto">이전 내용</button><button type="button" class="ui-btn is-sm" data-act="inCancel">취소</button><button type="submit" class="ui-btn is-primary is-sm" id="in-save">저장</button></div>
        <div id="in-earlier"></div>
      </form>
    </section>
    <section class="ui-card" aria-labelledby="mm-h">
      <header><h2 id="mm-h">메모리</h2></header>
      <div class="is-body">
        <div id="mm-trouble" aria-live="polite"></div>
        <div id="mm-loading" role="status"><span class="ui-sr-only">불러오는 중…</span><div class="ui-skeleton is-block"></div></div>
        <div id="mm-usage"></div>
        <p class="mm-about">결정은 모든 작업이 전문을 읽고, 사실은 제목만 읽고 필요할 때 엽니다.</p>
        <div class="mm-tidy" id="mm-tidy" hidden></div>
        <div id="mm-in" hidden>
          ${kindHtml('decision', '결정', '정한 것이 아직 없습니다.')}
          ${kindHtml('fact', '사실', '알아낸 것이 아직 없습니다.')}
          <details class="mm-gone" id="mm-gone" hidden><summary>지운 항목 <span id="mm-gone-n"></span></summary><ul id="mm-gone-rows"></ul></details>
        </div>
      </div>
    </section>
    </section>
  </aside>
</div>
<dialog id="cr-form" aria-labelledby="cr-title">
  <form id="cr-in" novalidate>
    <h3 id="cr-title">새 크론잡</h3>
    <div class="pj-field"><label for="cr-prompt">시킬 일</label><textarea class="ui-input" id="cr-prompt" rows="4" maxlength="4000" placeholder="예: 어제 합친 PR을 훑어보고 문서에 빠진 것이 있으면 정리해 줘"></textarea></div>
    <div class="pf-two">
      <div class="pj-field"><label for="cr-kind">언제</label><select class="ui-input" id="cr-kind"><option value="hourly">매시간</option><option value="daily">매일</option><option value="weekdays">평일마다</option><option value="weekly">매주</option><option value="custom">직접 쓰기</option></select></div>
      <div class="pj-field" id="cr-day-in" hidden><label for="cr-day">요일</label><select class="ui-input" id="cr-day"><option value="0">일요일</option><option value="1">월요일</option><option value="2">화요일</option><option value="3">수요일</option><option value="4">목요일</option><option value="5">금요일</option><option value="6">토요일</option></select></div>
      <div class="pj-field" id="cr-time-in"><label for="cr-time">시각</label><input class="ui-input" type="time" id="cr-time" value="09:00"></div>
      <div class="pj-field" id="cr-minute-in" hidden><label for="cr-minute">몇 분에</label><input class="ui-input" type="number" id="cr-minute" min="0" max="59" value="0"></div>
      <div class="pj-field" id="cr-custom-in" hidden><label for="cr-custom">cron 식 (UTC)</label><input class="ui-input" type="text" id="cr-custom" autocomplete="off" spellcheck="false" placeholder="0 0 * * 1-5"></div>
    </div>
    <div class="pf-two">
      <div class="pj-field"><label for="cr-channel">채널</label><select class="ui-input" id="cr-channel"></select></div>
      <div class="pj-field"><label for="cr-mode">작업</label><select class="ui-input" id="cr-mode"><option value="fastlane">매번 새 작업으로 시작</option><option value="default">같은 작업에서 이어서</option></select></div>
    </div>
    <div id="cr-about"></div>
    <div id="cr-note" aria-live="polite"></div>
    <div class="pj-actions"><button type="button" class="ui-btn" data-act="crCancel">취소</button><button type="submit" class="ui-btn is-primary" id="cr-save">더하기</button></div>
  </form>
</dialog>
<dialog id="pp-del" aria-labelledby="pp-del-h">
  <form id="pp-del-form" novalidate>
    <h3 id="pp-del-h">프로젝트를 삭제할까요?</h3>
    <div class="pp-del-list">
      <p><strong>지워지는 것</strong>프로젝트, 채팅, 지침, 메모리, 작업 목록, 크론잡. 되돌릴 수 없습니다.</p>
      <p><strong>남는 것</strong>Slack 스레드, PR, 작업 대화. 진행 중인 작업은 멈춥니다.</p>
    </div>
    <div class="pj-field"><label for="pp-del-name">삭제하려면 프로젝트 이름을 그대로 써 주세요: <span id="pp-del-what"></span></label><input class="ui-input" type="text" id="pp-del-name" autocomplete="off" spellcheck="false"></div>
    <div id="pp-del-note" aria-live="polite"></div>
    <div class="pj-actions"><button type="button" class="ui-btn" data-act="ppDelClose">취소</button><button type="submit" class="ui-btn is-primary is-danger" id="pp-del-ok" disabled>삭제</button></div>
  </form>
</dialog>
${DIALOGS}`;

const NO_PROJECT_BODY = `<main class="pj-none">
  <i data-ui-icon="target"></i>
  <h1>프로젝트를 찾을 수 없습니다</h1>
  <p>주소가 잘못되었거나 프로젝트가 삭제되었을 수 있습니다. 프로젝트 기능이 꺼져 있으면 Slack에서 <code>projects on</code>을 보내거나 대시보드 설정의 프로젝트 (실험)을 켜 주세요.</p>
  <p>Slack으로 대시보드에 로그인해야 프로젝트를 볼 수 있고, 만든 사람이 공개하지 않은 프로젝트는 보이지 않습니다.</p>
  <a class="ui-btn" href="/dashboard">대시보드로 가기</a>
</main>`;

// Whoever has projects on gets the link to their list; the page itself is none of the bar's links.
const NO_PROJECT_JS = `
_projectsHere = false;
delete PROJECTS_LINK.current;
paintAppBar();
fetch('/auth/me').then(function (res) { return res.ok ? res.json() : null; }).then(function (me) {
  if (!me) return;
  _projectsHere = me.projects === true;
  if (me.user && me.user.name) _appBarAccount = { name: me.user.name, href: '/login' };
  paintAppBar();
}).catch(function () {});
`;

/** `/dashboard/projects`. */
export function renderProjectsPage(): string {
  return shell({
    title: '프로젝트 · soma-work',
    css: LIST_CSS,
    body: LIST_BODY,
    js: PROJECTS_COMMON_JS + PROJECTS_LIST_JS,
    elements: ['toaster', 'elapsed'],
  });
}

/** `/dashboard/projects/:id`. */
export function renderProjectPage(): string {
  return shell({
    title: '프로젝트 · soma-work',
    css: PROJECT_CSS + IMAGE_MARKS_CSS,
    body: PROJECT_BODY,
    js:
      PROJECTS_COMMON_JS +
      PROJECT_MEMORY_JS +
      PROJECT_PEOPLE_JS +
      PROJECT_CRONS_JS +
      PROJECT_USAGE_JS +
      DICTATION_PREF_JS +
      DICTATION_SERVER_JS +
      DICTATION_BROWSER_JS +
      DICTATION_JS +
      IMAGE_MARKS_JS +
      PROJECT_FIELD_JS +
      PROJECT_SHEET_JS +
      `var CH_LIMITS = ${JSON.stringify(NEW_TASK_LIMITS)};` +
      PROJECT_CHAT_JS +
      PROJECT_TASKS_JS,
    elements: ['toaster', 'elapsed', 'menu', 'composer', 'model-picker'],
  });
}

/** What the pages' addresses show to a person who has no such project, or has projects off. */
export function renderNoProjectPage(): string {
  return shell({
    title: '프로젝트 · soma-work',
    css: '',
    body: NO_PROJECT_BODY,
    js: NO_PROJECT_JS,
  });
}
