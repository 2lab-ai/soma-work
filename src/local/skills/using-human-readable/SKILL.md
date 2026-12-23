---
name: using-human-readable
description: "Use when building or republishing a page, document or PDF a person reads to know what happened or what to do next (report, plan, dashboard, status board, QA or deploy result), and before publishing one. Triggers: 'using-human-readable', '사람이 읽을 수 있게', '인포그래픽으로 시작', 'human-readable report', '보고서', '문서', 'PDF'. Not for machine-read payloads, logs or code."
---

# using-human-readable — a page a person understands in one look

A report exists so a person can see what happened and what to do next. If the reader must dig, decode ids or scroll through history to learn that, the page has failed, however complete it is. This skill is the page contract. `using-zwriting` governs the words; `ui-ux` (default reference `openai`) governs the look; this skill governs the order and what may appear where. `qa-report` and `security-change-note` are older than this contract.

The `html` skill (its Step 0) then checks and publishes the page; its templates and its design steps are not used for a report. A design the user named replaces the palette and type under Look, never the order.

## The shape (top-down, self-contained)

One HTML file. It holds the whole story and every detail, with the detail folded at the bottom; nothing says "see the thread". Fonts come from the system stack. A link the reader may follow is fine. From top to bottom:

1. **Infographic first: the first screen.** It goes above every other element except the title, and it should fit a desktop screen and a phone screen. It holds:
   - a **band**: the state in one or two words (on track / needs you / blocked / done), plus when it was true ("as of" a date and time);
   - **the headline**, one plain sentence that states the conclusion;
   - **the big numbers** the reader needs, each with a plain label;
   - **graphic marks**: bars, progress, a flow or a timeline strip;
   - **the ask**: what a person must do — who, what, by when. Or the words "nothing needed from you".

   The test: from this screen alone the reader understands about 80% of the page.
2. **The map:** the whole picture in a few rows. Each area, workstream or item gets one row with its state as a mark and one plain sentence. This is not a drawn map; it is every part at one altitude, so nothing important hides below.
3. **Progressively more detail, each section still a summary.** Each section below is more specific than the one above. It is a conclusion sentence plus marks, a short list or a few rows. Explanations, step lists, logs and anything long do not go here: they go folded into the record.
4. **The record at the bottom, folded.** It holds every detail: long lists, tables, logs, event history, evidence, ids, commits, paths, setting names and error codes. It is the last thing on the page: a group of closed `<details>`, or tabs whose panels all start hidden. Before a click only the fold and tab labels show, and those are plain words too. Nothing follows it. A reader who never opens it still has the whole story.

## Rules

- **Plain words in every layer above the record.** No commit hashes, ticket or run ids standing alone, file paths, setting or env names, error codes, internal codenames or status enums. An item may carry its id as a small trailing link after its plain sentence ("Stall timeout is live · #12").
- **Rebuild, never append.** On republish, rebuild the top layers from the current state. Never add sentences to an existing paragraph. History goes into the record, newest first, each entry with an absolute time.
- **No long table above the record.** Use a chart, bars or a short list instead.
- **Numbers are counted from the source,** never typed by eye. Tabular figures.
- **One page, one artifact.** No PNG copy of the same report.

## Look

Load `ui-ux` and apply its default reference, `openai`:
- **Palette:** a white canvas and black ink, with no chromatic accent. Grey tiers come only from opacity of the ink. That includes what the browser colours by itself: set links, `<progress>`, `<meter>`, form controls and focus rings to ink.
- **Emphasis:** weight, size, inversion (a black fill with white text) and hatching. State is carried by words plus marks, never by colour alone.
- **Shape and type:** 0px corners and hairline rules. One grotesque sans from a system stack, with tabular numbers.
- **Dark theme:** the same page inverted (black canvas, white ink), defined as tokens.
- **Phone width:** no horizontal scroll, and no boxes that scroll inside themselves above the record.

## Other media

The order above holds wherever the result lands. Only the folding and the look change.

- **PDF or print.** Print the page. Page 1 is the first screen: break the page after it, and look at it at full size and at phone width. A PDF cannot unfold, so the record prints opened, still last. Keep page numbers in the footer and the headings as bookmarks.
- **Document** (a doc, Word, Google Docs, Notion). The top block is the first screen: band, headline, big numbers, marks where the medium allows, the ask. Then the map, the summaries, and the record under one last heading. The look is the medium's own.
- **Chat reply or message.** No page. Write it by `using-zwriting`: one line first, then the detail. Use this shape only when the reply is itself a report.

## Before publishing — look at the page

No script decides whether a page is readable. A reader does.

1. Render the page at desktop and at phone width and look at both pictures yourself. Any tool that turns a page into a picture will do; the `html` skill's renderer is one (the command is in its Step 0). The pictures are for you: keep them in a temporary folder and never upload them, because one page is one artifact.
2. From the first screen alone, answer: what is the state, what is the conclusion, what must the reader do? If you cannot, or the answers are not what you meant, rebuild the first screen.
3. Look for what this contract rules out: colour, a first screen that runs past the phone screen, detail that is not folded at the bottom, a long table or an id above the record.
4. For a new page or a redesigned first screen, give the two first-screen pictures and nothing else to a fresh agent and ask the same three questions. If its answers differ from yours, rebuild the first screen.

Report what you saw. Do not write "checked" or "passed".
Do not add a checker script or a pass/fail gate to this skill; the owner decides gates.
