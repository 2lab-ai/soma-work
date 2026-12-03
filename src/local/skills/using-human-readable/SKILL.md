---
name: using-human-readable
description: "Use when building or republishing a page a person reads to know what happened or what to do next (report, dashboard, status board, QA or deploy result), and before publishing one. Triggers: 'using-human-readable', '사람이 읽을 수 있게', '인포그래픽으로 시작', 'human-readable report'. Not for machine-read payloads, logs or code."
---

# using-human-readable — a page a person understands in one look

A report exists so a person can see what happened and what to do next. If the reader must dig, decode ids or scroll through history to learn that, the page has failed, however complete it is. This skill is the page contract. `using-zwriting` governs the words; `ui-ux` (default reference `openai`) governs the look; this skill governs the order and what may appear where. `qa-report` and `security-change-note` were written before this gate and do not pass it yet.

## Before building

The caller gives the reader and the decision the page serves, plus the facts (source files, logs, measurements).

Write `key.json` from those facts, before any page exists, and do not change it after you have seen the page:

```json
{ "state": "<one line: on track / needs you / blocked / done, in the page's words>",
  "conclusion": "<one line: the one sentence the reader must take away>",
  "action": "<one line: who must do what by when, or \"no action needed\">" }
```

The conclusion is the headline. The gate's reader stage tests the page against this key.

## The shape (top-down, self-contained)

One HTML file. Everything it claims is on the page; nothing says "see the thread". Nothing is loaded from another address: pictures are inline SVG or `data:`, styles and scripts are in the file, and fonts are inline or a system stack. From top to bottom:

1. **Infographic first: the first screen, `#exec`.** It goes above every other element except the title, and its whole box fits one screen at 1440×900 and at 390×844. It holds:
   - a **band**: the state in one or two words (on track / needs you / blocked / done), plus "as of" with an absolute date, time and zone;
   - **the headline**, one plain sentence that states the conclusion;
   - **2 to 5 big numbers**, each with a plain label;
   - **graphic marks**: bars, progress, a flow or a timeline strip;
   - **the ask**: what a person must do — who, what, by when. Or the words "nothing needed from you".

   Only `id="exec"` is required. You may mark the parts with `data-hr="band|headline|big|mark|ask"`; the checker then names them in its failure lines. The test: from this screen alone the reader understands about 80% of the page.
2. **The map:** the whole picture in a few rows. Each area, workstream or item gets one row with its state as a mark and one plain sentence. This is not a drawn map; it is every part at one altitude, so nothing important hides below.
3. **Progressively more detail, each section still a summary.** Each section below is more specific than the one above. It is a conclusion sentence plus marks, a short list or a few rows. Explanations, step lists, logs and anything long do not go here: they go folded into the record.
4. **The record at the bottom, folded.** It holds every detail: long lists, tables, logs, event history, evidence, ids, commits, paths, setting names and error codes. It is the last thing on the page: a group of closed `<details>`, or tabs (`role="tab"` naming a `role="tabpanel"`) whose panels all start hidden. Before a click only the fold and tab labels show, and those are plain words too. Nothing follows it. A reader who never opens it still has the whole story.

## Rules

- **Plain words in every layer above the record.** No commit hashes, ticket or run ids standing alone, file paths, setting or env names, error codes, internal codenames or status enums. An item may carry its id as a small trailing link after its plain sentence ("Stall timeout is live · #12").
- **Rebuild, never append.** On republish, rebuild the top layers from the current state. Never add sentences to an existing paragraph. History goes into the record, newest first, each entry with an absolute time.
- **No table over 6 rows above the record.** Use a chart, bars or a short list instead.
- **Numbers are counted from the source,** never typed by eye. Tabular figures.
- **One page, one artifact.** No PNG copy of the same report.

## Look

Load `ui-ux` and apply its default reference, `openai`:
- **Palette:** a white canvas and black ink, with no chromatic accent. Grey tiers come only from opacity of the ink. That includes what the browser colours by itself: set links, `<progress>`, `<meter>`, form controls and focus rings to ink.
- **Emphasis:** weight, size, inversion (a black fill with white text) and hatching. State is carried by words plus marks, never by colour alone.
- **Shape and type:** 0px corners and hairline rules. One grotesque sans from a system stack, with tabular numbers.
- **Dark theme:** the same page inverted (black canvas, white ink), defined as tokens.
- **Phone width:** 390px, without horizontal scroll and without boxes that scroll inside themselves above the record.

## Gate (before every publish)

Two stages. Both are required; a page that has not been through both is not published.

### 1. Machine stage

```bash
node "$CLAUDE_PLUGIN_ROOT/skills/using-human-readable/scripts/check-page.mjs" <page.html> --captures <dir>
```

`$CLAUDE_PLUGIN_ROOT` is two directories above this skill's base directory; shells usually do not set it, so write the absolute path. The checker renders the page in headless Chromium and measures what is painted, so a first screen drawn by a script is measured like any other. It prints one of three things:

- **`MEASURED <sha256 of the file>`** (exit 0): every rule was measured and none failed. With `--captures` it also writes the two light-theme first-screen pictures and prints `capture <size> <sha256> <path>` for each. This is a measurement, not approval: the reader stage follows.
- **`FAIL <sha256>`** (exit 1) and one line per failure: `<rule>: <what> — <element> @x,y [<sizes and themes>]`. Fix the page and run again.
- **`NOT_VERIFIED <reason>`** (exit 2): the page could not be measured. Nothing was decided; do not publish on it. Causes: no browser or no Playwright, a page that never holds still, text over a picture or gradient whose background cannot be worked out, a frame (its content is a second document and is not measured), a page that starts a worker, a canvas inside a fold or tab whose pixels cannot be read.

It loads the page offline at 1440×900 and 390×844, in the light and the dark theme, waits until `#exec` has held still for half a second (10 s at most), and measures:

- **First screen** (`exec`, `exec-fold`, `exec-first`, `exec-text`, `exec-date`, `exec-graphic`): `#exec` exists once; its whole box is inside the first screen at both sizes with only the title above it; every piece of its text is rendered, inside the first screen, not hidden, at least 12px, not cut off, not covered and not drawn over other text; its text has an absolute date and a time; it holds at least one drawn graphic.
- **Record** (`record`, `table-rows`): every `<details>` is closed and every tab panel hidden at load; only fold and tab labels show; no text follows the record; no table of 7 or more rows shows above it.
- **Interaction** (`interaction`): every fold and every tab is pressed by click and by keyboard; the content must appear and then hide again.
- **Black and white** (`mono`): every pixel of the page as loaded, with every fold open and with each tab shown, in both themes. One coloured pixel fails.
- **Contrast** (`contrast`): text at 4.5:1, large text at 3:1, against what is painted under it.
- **Words** (`token-hex`, `token-id`, `token-code`, `token-path`, `token-env`, `token-url`): the text a reader sees above the record and in the fold and tab labels, joined across inline markup, with SVG labels and CSS-generated text: no hex run of 7 or more characters with a digit and a letter, bare number of 12 or more digits, `snake_case` or `SCREAMING_SNAKE` name, file path, `NAME=value`, or URL written out. Inside an opened fold they are allowed.
- **Width** (`overflow`, `clip`): no sideways scroll, no box scrolling inside itself above the record, no text cut off by a box.
- **Self-contained** (`self-contained`): the page asks for nothing: no font, stylesheet, script, image or frame from another address or file, and no socket or peer connection. A link the reader may follow is fine.

Playwright is loaded from two fixed folders only: the plugin's own (`$CLAUDE_PLUGIN_ROOT/node_modules/playwright`), then the `node_modules/playwright` of the repository the plugin ships inside, when its `package.json` names it. It is never downloaded during a check; when it or its Chromium is missing the result is `NOT_VERIFIED`. To give a plugin its own copy, once: `npm install --prefix "$CLAUDE_PLUGIN_ROOT" playwright`, then `"$CLAUDE_PLUGIN_ROOT/node_modules/.bin/playwright" install --only-shell chromium`.

`--selftest` proves the checker on its own fixtures in the same browser.

### 2. Reader stage

A proxy test of first-look comprehension. It does not measure what a person understands; it catches a first screen that does not say what the author meant.

1. After `MEASURED`, dispatch a fresh agent that has seen nothing about the work: no brief, no page text, no thread, no `key.json`.
2. Give it the two captures, `first-screen-1440x900.png` and `first-screen-390x844.png`, one at a time, and for each ask three questions: what is the state, what is the conclusion, and what must the reader do.
3. Compare each of the six answers with `key.json`. The result is `match` only when all three answers agree with the key on both captures; anything missed or wrong is `miss`.
4. Write `verdict.json` next to the page:

   ```json
   { "file_sha256": "<from the MEASURED line>",
     "captures": { "1440x900": "<sha256>", "390x844": "<sha256>" },
     "key": { "state": "…", "conclusion": "…", "action": "…" },
     "answers": { "1440x900": { "state": "…", "conclusion": "…", "action": "…" },
                  "390x844":  { "state": "…", "conclusion": "…", "action": "…" } },
     "result": "match | miss" }
   ```
5. On `miss`, rebuild the first screen (not the key) and run both stages again.
6. Publish only when `node "$CLAUDE_PLUGIN_ROOT/skills/using-human-readable/scripts/check-page.mjs" --verdict verdict.json <page.html> <dir>` prints `VERDICT_OK`, where `<dir>` is the captures folder. Any change to the file, or pictures other than the ones the verdict names, makes it void.
