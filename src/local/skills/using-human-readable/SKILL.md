---
name: using-human-readable
description: "Use when building or republishing a page a person reads to know what happened or what to do next (report, dashboard, status board, QA or deploy result), and before publishing one. Triggers: 'using-human-readable', '사람이 읽을 수 있게', '인포그래픽으로 시작', 'human-readable report'. Not for machine-read payloads, logs or code."
---

# using-human-readable — a page a person understands in one look

A report exists so a person can see what happened and what to do next. If the reader must dig, decode ids or scroll through history to learn that, the page has failed, however complete it is. This skill is the page contract. `using-zwriting` governs the words; `ui-ux` (default reference `openai`) governs the look; this skill governs the order and what may appear where. `qa-report` and `security-change-note` were written before this gate and do not pass it yet.

## Before building

The caller gives the reader and the decision the page serves, plus the facts (source files, logs, measurements).

Write two lines and keep them on screen while you build:
- **Reader and decision:** who opens this page and what they decide from it ("the owner decides whether to wait, step in, or approve").
- **The one sentence:** if the reader saw only one sentence, which one? That sentence is the headline.

## The shape (top-down, self-contained)

One HTML file. Everything it claims is on the page; nothing says "see the thread". Pictures are drawn in the file (inline SVG or `data:`), never loaded from another address. From top to bottom:

1. **Infographic first: the first screen, `#exec`.** It goes above every other element except the title. It holds:
   - a **band** (`data-hr="band"`): the state in one or two words (on track / needs you / blocked / done), plus "as of" with an absolute date, time and zone;
   - **the headline**, one plain sentence that states the conclusion, marked `data-hr="headline"`;
   - **2 to 5 big numbers**, each with a plain label (`data-hr="big"`);
   - **graphic marks**: bars, progress, a flow or a timeline strip. At least 3 drawn marks (`data-hr="mark"`, SVG shapes, `<progress>` or `<meter>` inside `#exec`);
   - **the ask** (`data-hr="ask"`): what a person must do — who, what, by when. Or the words "nothing needed from you".

   The test: from this screen alone the reader understands about 80% of the page.
2. **The map:** the whole picture in a few rows. Each area, workstream or item gets one row with its state as a mark and one plain sentence. This is not a drawn map; it is every part at one altitude, so nothing important hides below.
3. **Progressively more detail, each section still a summary.** Each section below is more specific than the one above. It is a conclusion sentence plus marks, a short list or a few rows. Explanations, step lists, logs and anything long do not go here: they go folded into the record.
4. **The record at the bottom, folded.** It holds every detail: long lists, tables, logs, event history, evidence, ids, commits, paths, setting names and error codes. It is the last thing on the page and carries `data-raw`. Its content sits in closed `<details>` or in a tab view whose panels (`role="tabpanel"`) start `hidden`; only its headings and fold or tab labels show before a click, and those are plain words too. A reader who never opens it still has the whole story.

## Rules

- **Plain words in every layer above the record.** No commit hashes, ticket or run ids standing alone, file paths, setting or env names, error codes, internal codenames or status enums. An item may carry its id as a small trailing link after its plain sentence ("Stall timeout is live · #12").
- **Rebuild, never append.** On republish, rebuild the top layers from the current state. Never add sentences to an existing paragraph. History goes into the record, newest first, each entry with an absolute time.
- **No table over 6 rows above the record.** Use a chart, bars or a short list instead.
- **Numbers are counted from the source,** never typed by eye. Tabular figures.
- **One page, one artifact.** No PNG copy of the same report.

## Look

Load `ui-ux` and apply its default reference, `openai`:
- **Palette:** a white canvas and black ink, with no chromatic accent. Grey tiers come only from opacity of the ink.
- **Emphasis:** weight, size, inversion (a black fill with white text) and hatching. State is carried by words plus marks, never by colour alone.
- **Shape and type:** 0px corners and hairline rules. One grotesque sans (Inter as the stand-in), with tabular numbers.
- **Dark theme:** the same page inverted (black canvas, white ink), defined as tokens.
- **Phone width:** about 400px, without horizontal scroll. Wide tables scroll inside their own box.

## Gate (before every publish)

All three steps are required. A miss in any of them blocks publishing.

1. `node "$CLAUDE_PLUGIN_ROOT/skills/using-human-readable/scripts/check-first-screen.mjs" <page.html>` must print `PASS` (exit 0). On `FAIL` (exit 1) it prints one line per failed check with the offending text; exit 2 means it could not read the file. `$CLAUDE_PLUGIN_ROOT` is two directories above this skill's base directory; shells usually do not set it, so write the absolute path. It reads the HTML as written, so the first screen must be in the file, not added by a script at load time. It checks:
   - the markup reads the way a browser reads it (`parse`);
   - an `h1`;
   - `#exec` exists once, is not hidden, and comes before any other section: above it there is only the title;
   - inside `#exec`: one `data-hr="band"` with an absolute date and a time, one `data-hr="headline"`, 2 to 5 `data-hr="big"`, at least 3 marks, and a `data-hr="ask"`;
   - `#exec` text is at most 1000 letters, and everything that shows before a click is at most 3000. Spaces do not count; a Hangul, kana or CJK letter counts 2;
   - no internal tokens in the text above the record or in the record's headings and fold or tab labels: a hex run of 7 or more characters with a digit and a letter, a bare number of 12 or more digits, a `snake_case` or `SCREAMING_SNAKE` name, a file path, `NAME=value`, or a URL written out (a link's words are checked, not its address). Markup inside a word does not hide it, and neither do invisible characters: a word is read as it shows, so leave a space between a number and its label (`<b>120</b> <span>added</span>`);
   - no table of 7 or more rows above the record;
   - every `data-raw` element is a real record (`record`): it is not in or around `#exec`, no text follows it, and outside its fold labels it shows at most 120 letters before a click;
   - every `<details>` and `role="tabpanel"` is in or after the first `data-raw` element;
   - no `<details open>`;
   - no picture, frame, video or sound loaded from outside the file (`self-contained`); stylesheets and scripts may load from outside;
   - no colour (`mono`): every colour in a `<style>`, a `style` attribute or an SVG colour attribute is black, white or a grey, at any opacity.

   `--selftest` proves the checker on its own fixtures. The checker is a floor: it cannot tell a ticket key or an internal codename from plain writing, and it does not read stylesheets loaded from outside, so the rules above still apply to what it lets through.
2. Render the page at 1440px and at 400px wide, and **look at both screenshots yourself** before publishing. Look for:
   - overlapping labels;
   - words broken mid-word;
   - a band that wraps into noise;
   - contrast below AA;
   - any colour the browser adds by itself: unstyled links, `<progress>`, `<meter>` and form controls must be set to ink, because the checker reads only the colours written in the file.
3. **The first-screen read.** Capture `#exec` alone at 1440px and give only that picture to a fresh agent that has seen nothing else about the work: no page text, no brief, no thread. Ask it three questions: what is the state, what is the conclusion, and what must the reader do. Compare its answers with the band, the headline and the ask. If any of the three is missed or wrong, the first screen has failed: rebuild it and run the gate again.
