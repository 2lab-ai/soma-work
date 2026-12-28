---
name: using-human-readable
description: "Use when building or republishing a page, document or PDF a person reads to know what happened or what to do next (report, dashboard, status board, QA or deploy result), and before publishing one. Triggers: 'using-human-readable', '사람이 읽을 수 있게', '인포그래픽으로 시작', 'human-readable report', '문서', 'PDF'. Not for machine-read payloads, logs or code."
---

# using-human-readable — a page a person understands in one look

A report exists so a person can see what happened and what to do next. If the reader must dig, decode ids or scroll through history to learn that, the page has failed, however complete it is. This skill is the page contract. `using-zwriting` governs the words; `ui-ux` (default reference `openai`) governs the look; this skill governs the order and what may appear where, and wins where their layout differs. `qa-report` and `security-change-note` are older than this contract.

The `html` skill (its Step 0) then checks and publishes the page; its templates and its design steps are not used for a report. A design the user named replaces the palette and type under Look, never the order.

## Special cases live in their own skills

This skill holds only what is true for every page, in its normal form: one page on the web. Before you build, go down the table and load every skill whose case applies:

| Case | Skill |
|---|---|
| The request does not say that only the owner reads it | `zworkflow:human-readable-readers` |
| An HTML page | `zworkflow:human-readable-listen` |
| It reports an incident, or a blocked item whose cause must be explained | `zworkflow:human-readable-incident` |
| The result is a PDF, a print or a document, not a web page | `zworkflow:human-readable-document` |

- Load it with the Skill tool, for example `skill="zworkflow:human-readable-listen"`. Without that tool, read `../human-readable-listen/SKILL.md`, next to this skill's folder.
- A special case changes only the part it names. Everything else here still holds.
- To change a special case, edit its skill and nothing here. For a new one, add a skill named `human-readable-<case>` and one row to this table. A rule that is true for every page belongs here, not there.

A chat reply or message is not a page: write it by `using-zwriting`, and use this shape only when a report is asked for in the chat itself.

## The reader

Decide who reads the page before you write it, and which one question it answers for them. Unless the request names someone else, the reader is the owner: the person the work is done for, who decides. Their question is "what must I decide?".

## The shape (top-down, self-contained)

One HTML file. It holds the whole story and every detail, with the detail folded at the bottom; nothing says "see the thread". Fonts come from the system stack. A link the reader may follow is fine. From top to bottom:

1. **Infographic first: the first screen.** It goes above every other element except the title, and it should fit a desktop screen and a phone screen. It holds:
   - a **band**: the state in one or two words (on track / needs you / blocked / done), plus when it was true ("as of" a date and time);
   - **the headline**, one plain sentence that states the conclusion. It is the largest thing on the page, and nothing else is near its size;
   - **one picture of the headline** right under it, such as one bar split into stuck, nearly done and done, or the steps a single item has passed. No row of big numbers. Only where several numbers are themselves the answer may they stand side by side;
   - **the ask**: at most three rows. Pick the ones where most is lost if nobody acts; a deadline or a person who is waiting counts for more than a small choice that happens to be due sooner. Then order them by date, undated last. Each row says what to do, starting with the action; by when, or "no date set"; what happens if it is not done; and a link to the place to do it, or to its entry in the record when there is no such place. Never make up a date or a consequence: write "not known". Further asks go in the first section under the map, grouped, the small ones as a count. If there are none, write "nothing needed from you".

   What a special case adds to this screen comes after the ask, unless its skill says otherwise. The test: from this screen alone the reader understands about 80% of the page.
2. **The map: the whole picture as one drawing,** not a list of sentences. First decide what counts as an item: the work the page is about, all of one kind. What is of another kind (a question that waits, a routine check) gets no tile; it goes to the ask or to its own section. A page about one single thing counts its parts or steps. One row per area, one tile per item. Every item is on it once, in one row, and the tiles of each kind add up to the numbers in the headline and its picture:
   - **stuck**: it does not move until someone steps in, also when only a decision or an approval is missing. `!`, a few words of name, filled with the accent;
   - **nearly done**, or moving without help: `◐`, a few words of name, outlined;
   - **not started**, and nobody is needed yet: `○`, a few words of name, a thin grey outline;
   - **done**: a small grey `✓` with no visible name. Its name is in the accessible label. From five in a row on, one `✓` tile with the count.

   When a quarter of the tiles or more are filled, the accent no longer points anywhere: keep it for the ones in the ask, and give the other stuck tiles a `!` and a thick ink outline. A line under the map explains the marks that are used. A tile is a link: it goes to its item in the record and opens the fold that holds it.
3. **Progressively more detail, each section still a summary.** Each section below is more specific than the one above. Its heading, like those of the map and the record, is the conclusion, a full sentence ("Failed sign-ins fell from 400 a day to 3"), never a topic ("Failed sign-ins"). Under it: marks, a short list or a few rows.
   - **Only exceptions are named.** Give words to what is stuck or waits for someone. Finished and nearly done items are a count here; their lists are the first folds of the record.
   - **A chart shows what its heading says.** The bars or points the heading speaks of are dark and carry their number, the rest are grey without one, and the event that explains the change is marked where it happened, if the source dates it.

   Explanations, step lists, logs and anything long do not go here: they go folded into the record.
4. **The record at the bottom, folded.** It holds every detail: long lists, tables, logs, event history, evidence, ids, commits, paths, setting names and error codes. It is the last thing on the page: a group of closed `<details>`, or tabs whose panels all start hidden. Before a click only the fold and tab labels show, and those are plain words too. Nothing follows it. A reader who never opens it still has the whole story.

## Rules

- **Plain words in every layer above the record.** No commit hashes, ticket or run ids standing alone, file paths, setting or env names, error codes, internal codenames or status enums. An item may carry its id as a small trailing link after its plain sentence ("Stall timeout is live · #12").
- **Rebuild, never append.** On republish, rebuild the top layers from the current state. Never add sentences to an existing paragraph. History goes into the record, newest first, each entry with an absolute time.
- **No long table above the record.** Use a chart, bars or a short list instead.
- **Numbers are counted from the source,** never typed by eye. Tabular figures.
- **One page, one artifact.** No PNG copy of the same report.

## Look

Load `ui-ux` and apply its default reference, `openai`:
- **Palette:** a white canvas and black ink. Grey tiers come only from opacity of the ink. That includes what the browser colours by itself: set links, `<progress>`, `<meter>`, form controls and focus rings to ink.
- **One accent colour**, the one departure from that reference: burnt orange, `#a84314` on white and `#e88a4a` on black. It means "look here" and marks only what is stuck or waits for this reader: the `!` tile, its part of the bar, the date of an ask that has one. Not for links, headings, decoration or a second meaning. A page where nothing is stuck or waiting has no colour.
- **Emphasis:** weight, size, inversion (a black fill with white text) and hatching. State is carried by words plus marks, never by colour alone: the page must still read in greyscale.
- **Shape and type:** 0px corners and hairline rules. One grotesque sans from a system stack, with tabular numbers.
- **Dark theme:** the same page inverted (black canvas, white ink, the lighter accent), defined as tokens.
- **Phone width:** no horizontal scroll, and no boxes that scroll inside themselves above the record.

## Before publishing — look at the page

No script decides whether a page is readable. A reader does.

1. Render the page at desktop and at phone width and look at both pictures yourself. Any tool that turns a page into a picture will do; the `html` skill's renderer is one (the command is in its Step 0). The pictures are for you: keep them in a temporary folder and never upload them, because one page is one artifact.
2. From the first screen alone, answer: what is the state, what is the conclusion, what must the reader do? If you cannot, or the answers are not what you meant, rebuild the first screen.
3. Look for what this contract rules out: a second colour, or the accent on something that is neither stuck nor waiting for the reader; a second large number beside the headline; a heading that names a topic; a row in the ask without a date or a consequence; a first screen that runs past the phone screen, detail that is not folded at the bottom, a long table or an id above the record.
4. Do the check that each special-case skill you loaded adds.
5. For a new page or a redesigned first screen, give the two first-screen pictures and nothing else to a fresh agent and ask the same three questions. If its answers differ from yours, rebuild the first screen.

Report what you saw. Do not write "checked" or "passed".
Do not add a checker script or a pass/fail gate to this skill; the owner decides gates.
