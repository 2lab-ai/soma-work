---
name: using-human-readable
description: "Use when building or republishing a page, document or PDF a person reads to know what happened or what to do next (report, dashboard, status board, QA or deploy result), and before publishing one. Triggers: 'using-human-readable', '사람이 읽을 수 있게', '인포그래픽으로 시작', 'human-readable report', '문서', 'PDF'. Not for machine-read payloads, logs or code."
---

# using-human-readable — a page a person understands in one look

A report exists so a person can see what happened and what to do next. If the reader must dig, decode ids or scroll through history to learn that, the page has failed, however complete it is. This skill is the page contract. `using-zwriting` governs the words; `ui-ux` (default reference `openai`) governs the look; this skill governs the order and what may appear where. `qa-report` and `security-change-note` are older than this contract.

The `html` skill (its Step 0) then checks and publishes the page; its templates and its design steps are not used for a report. A design the user named replaces the palette and type under Look, never the order.

## The reader

Decide who reads the page before you write it. There are three readers, and each comes with one question. The buttons carry these names as they are, without the brackets 「」 (on a page that is not in Korean: "Z", "You (probably)", "Newbie"):

| Reader | Who | Their question | What their first screen holds |
|---|---|---|---|
| 「Z」 | the owner, who decides | What must I decide? | decisions that wait for them, and what is stuck |
| 「너(아마도)」 | another worker, who picks the work up | What do I take over? | the items that are theirs, the stage each is at, and its issue or thread link |
| 「뉴비」 | someone new to the work | What does it mean for me? | the effect on them; no server names, ids or people's names |

- The page opens on 「Z」 unless the request names another reader.
- Three buttons beside the title, in that order, switch the first screen: band, headline, ask and spoken text. Everything below it is the same for all three, so the limits on 「뉴비」 hold for their first screen only.
- One small line above the band says who the view is for and what it answers. For 「너(아마도)」 it names the worker.
- Leave out a button whose view would have nothing to say. If one view is left, there is no switch.
- All views state the same facts. A simpler view says less, never something different.
- The switch hides, it does not protect: every view is in the file. For a reader who may not see the rest, build a separate page that holds only their view.

## The shape (top-down, self-contained)

One HTML file. It holds the whole story and every detail, with the detail folded at the bottom; nothing says "see the thread". Fonts come from the system stack. A link the reader may follow is fine. From top to bottom:

1. **Infographic first: the first screen.** It goes above every other element except the title with its reader buttons, and it should fit a desktop screen and a phone screen. It holds:
   - a **band**: the state in one or two words (on track / needs you / blocked / done), plus when it was true ("as of" a date and time);
   - **the headline**, one plain sentence that states the conclusion. It is the largest thing on the page, and nothing else is near its size;
   - **one picture of the headline** right under it, such as one bar split into stuck, nearly done and done, or the steps a single item has passed. No row of big numbers. Only where several numbers are themselves the answer, as in a cost report, may they stand side by side;
   - **the ask**: at most three rows. Pick the ones where most is lost if nobody acts; a deadline or a person who is waiting counts for more than a small choice that happens to be due sooner. Then order them by date, undated last. Each row says what to do, starting with the action; by when, or "no date set"; what happens if it is not done; and a link to the place to do it, or to its entry in the record when there is no such place. Never make up a date or a consequence: write "not known". Further asks go in the first section under the map, grouped, the small ones as a count. If there are none, write "nothing needed from you"; for 「뉴비」 up to three lines on what changes for them follow;
   - **a listen button** (see The listen button).

   The test: from this screen alone the reader understands about 80% of the page.
2. **The map: the whole picture as one drawing,** not a list of sentences. First decide what counts as an item: the work the page is about, all of one kind. What is of another kind (a question that waits, a routine check) gets no tile; it goes to the ask or to its own section. One row per area, one tile per item. Every item is on it once, in one row, and the tiles of each kind add up to the numbers in the 「Z」 headline and its bar:
   - **stuck**: it does not move until someone steps in, also when only a decision or an approval is missing. `!`, a few words of name, filled with the accent;
   - **nearly done**, or moving without help: `◐`, a few words of name, outlined;
   - **done**: a small grey `✓` with no visible name. Its name is in the accessible label. From five in a row on, one `✓` tile with the count.

   When a quarter of the tiles or more are filled, the accent no longer points anywhere: keep it for the ones in the ask of any view, and give the other stuck tiles a `!` and a thick ink outline. A line under the map explains the three marks. A tile is a link: it goes to its item in the record and opens the fold that holds it.
3. **Progressively more detail, each section still a summary.** Each section below is more specific than the one above. Its heading, like those of the map and the record, is the conclusion, a full sentence ("Failed sign-ins fell from 400 a day to 3"), never a topic ("Failed sign-ins"). Under it: marks, a short list or a few rows.
   - **Only exceptions are named.** Give words to what is stuck or waits for someone. Finished and nearly done items are a count here; their lists are the first folds of the record.
   - **A chart shows what its heading says.** The bars or points the heading speaks of are dark and carry their number, the rest are grey without one, and the event that explains the change is marked where it happened, if the source dates it.
   - **An incident or a blocked item gets a cause picture** when at least two steps of its cause are known: boxes joined by arrows from cause to effect, each with a few plain words and the time if the source has it, the effect last. Draw every cause that led there. A link nobody has confirmed is dashed and says "not confirmed". Use it for nothing else.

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

## The listen button

A short spoken summary while the reader looks at the page. It helps only together with the picture, so it is never the only place a fact stands.

- **What it says:** the headline, then up to three stuck items by name and the count of the rest, then the asks. About 40 seconds at most, in the words of the view that is open. Numbers and names are written the way they are spoken.
- **What the page does:** the part being spoken stays lit and the rest dims. The words show as a caption while they are spoken. The button turns into stop, and switching the reader stops it.
- **Never play by itself.** It starts when the reader presses it.
- **The voice** is the browser's own speech, in the language of the page, and only a voice with `localService` true: other voices send the text to a server. With no such voice, or when no sound comes, the captions and the light run through at reading speed and the page says there is no sound.
- No audio or video file beside the page.

## Other media

The order above holds wherever the result lands. Only the folding and the look change.

In all of these there is no switch and no listen button: write for one reader, 「Z」 unless the request names another.

- **PDF or print.** Print the page. Page 1 is the first screen: break the page after it, and look at it at full size and at phone width. A PDF cannot unfold, so the record prints opened, still last. Keep page numbers in the footer and the headings as bookmarks.
- **Document** (a doc, Word, Google Docs, Notion). The top block is the first screen: band, headline, its picture where the medium allows, the ask. Then the map, the summaries, and the record under one last heading. The look is the medium's own.
- **Chat reply or message.** No page. Write it by `using-zwriting`: one line first, then the detail. Use this shape only when the reply is itself a report.

## Before publishing — look at the page

No script decides whether a page is readable. A reader does.

1. Render the page at desktop and at phone width and look at both pictures yourself. Any tool that turns a page into a picture will do; the `html` skill's renderer is one (the command is in its Step 0). The pictures are for you: keep them in a temporary folder and never upload them, because one page is one artifact.
2. From the first screen alone, answer: what is the state, what is the conclusion, what must the reader do? If you cannot, or the answers are not what you meant, rebuild the first screen. Do the same for each reader the page has a button for, with that reader's own question.
3. Press the listen button once and watch that the light follows the words. If you could not hear it, say so.
4. Look for what this contract rules out: a second colour, or the accent on something that is neither stuck nor waiting for the reader; a second large number beside the headline; a heading that names a topic; a row in the ask without a date or a consequence; a first screen that runs past the phone screen, detail that is not folded at the bottom, a long table or an id above the record.
5. For a new page or a redesigned first screen, give the two first-screen pictures and nothing else to a fresh agent and ask the same three questions. If its answers differ from yours, rebuild the first screen.

Report what you saw. Do not write "checked" or "passed".
Do not add a checker script or a pass/fail gate to this skill; the owner decides gates.
