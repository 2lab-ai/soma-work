---
name: using-human-readable
description: "Use when building or republishing a page a person reads to know what happened or decide what to do next (report, dashboard, status or owner board, QA or deploy result, audit, incident or change note), and before publishing one. Triggers: 'using-human-readable', '사람이 읽을 수 있게', '인포그래픽으로 시작', '대시보드 다시 만들어', 'human-readable report'. Not for machine-read payloads, logs, code, or one-line chat answers."
---

# using-human-readable — a page a person understands in one look

A report exists so a person can see what happened and what to do next. If the reader must dig, decode ids or scroll through history to learn that, the page has failed, however complete it is. This skill is the page contract. `using-zwriting` governs the words; `ui-ux` (default reference `openai`) governs the look; this skill governs the order and what may appear where. `qa-report` and `security-change-note` follow the same shape (`#exec` first screen, `data-raw` record) with their own builders and checks; they do not carry the `data-hr` marks, so the gate below is not run on them.

## Before building

The caller gives the reader and the decision the page serves, plus the facts (source files, logs, measurements).

Write two lines and keep them on screen while you build:
- **Reader and decision:** who opens this page and what they decide from it ("the owner decides whether to wait, step in, or approve").
- **The one sentence:** if the reader saw only one sentence, which one? That sentence is the headline.

## The shape (top-down, self-contained)

One HTML file. Everything it claims is on the page; nothing says "see the thread". From top to bottom:

1. **Infographic first: the first screen, `#exec`.** It goes above every other element except the title. It holds:
   - a **band**: the state in one or two words (on track / needs you / blocked / done), plus "as of" with an absolute time and zone;
   - **the headline**, one plain sentence that states the conclusion, marked `data-hr="headline"`;
   - **2 to 5 big numbers**, each with a plain label (`data-hr="big"`);
   - **graphic marks**: bars, progress, a flow or a timeline strip. At least 3 drawn marks (`data-hr="mark"`, or SVG shapes inside `#exec`);
   - **what a person must do**: who, what, by when. Or the words "nothing needed from you".

   The test: from this screen alone the reader understands about 80% of the page.
2. **The map:** the whole picture in a few rows. Each area, workstream or item gets one row with its state as a mark and one plain sentence. This is not a drawn map; it is every part at one altitude, so nothing important hides below.
3. **Progressively more detail.** Each section below is more specific than the one above, and opens with its own conclusion sentence.
4. **The record at the bottom, folded.** It holds every long list, table, log, event history, evidence, id, commit, path, setting name and error code. It sits at the end inside `<details>` (closed) or a tab view (`role="tabpanel"`), and that element carries `data-raw` or sits inside the element that does. A reader who never opens it still has the whole story.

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

1. `node "$CLAUDE_PLUGIN_ROOT/skills/using-human-readable/scripts/check-first-screen.mjs" <page.html>` must print `PASS` (exit 0). On `FAIL` (exit 1) it prints one line per failed check with the offending text; exit 2 means it could not read the file. `$CLAUDE_PLUGIN_ROOT` is two directories above this skill's base directory; shells usually do not set it, so write the absolute path. It reads the HTML as written, so the first screen must be in the file, not added by a script at load time. It checks:
   - an `h1`;
   - `#exec` comes before any other section: above it there is only the title;
   - inside `#exec`: one `data-hr="headline"`, at least 2 `data-hr="big"`, and at least 3 marks;
   - `#exec` text is at most 1000 letters, not counting spaces;
   - no internal tokens in the text outside `data-raw`: a hex run of 7 or more characters with a digit in it (so write a large number with separators: 1,250,000), a `snake_case` or `SCREAMING_SNAKE` name, a file path, `NAME=value`, or a URL written out (a link's words are checked, not its address);
   - no table of 7 or more rows outside `data-raw`;
   - every `<details>` and `role="tabpanel"` is in or after the first `data-raw` element;
   - no `<details open>`.

   `--selftest` proves the checker on its own fixtures. The checker is a floor: it cannot tell a ticket key or an internal codename from plain writing, so the rules above still apply to what it lets through.
2. Render the page at 1440px and at 400px wide, and **look at both screenshots yourself** before publishing. Look for:
   - overlapping labels;
   - words broken mid-word;
   - a band that wraps into noise;
   - contrast below AA.
3. When a reviewer other than the author is available, they judge the 1440px first screen against "Before building". The test is whether they can say the one sentence and the action after a few seconds.
