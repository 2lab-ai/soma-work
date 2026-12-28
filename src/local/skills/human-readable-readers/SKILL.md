---
name: human-readable-readers
description: "Use when zworkflow:using-human-readable builds a page and the request does not say that only the owner reads it, or when the names or views of its readers change."
---

# human-readable-readers — one page, a first screen for each reader

One special case of `zworkflow:using-human-readable`, which owns the page: its order, its rules and its look. Load that skill first if you have not. This one changes only what it names here.

## The readers

The names, their order, the default and what is special to one reader stand in this table and nowhere else. The buttons carry the names as they are, without the brackets 「」; the second name is for a page that is not in Korean:

| Reader | Who | Their question | What their first screen holds |
|---|---|---|---|
| 「Z」 / 「Z」, the default | the owner, who decides | What must I decide? | decisions that wait for them, and what is stuck |
| 「너(아마도)」 / 「You (probably)」 | another worker, who picks the work up | What do I take over? | every item that is theirs, by name, with its stage and its issue or thread link; what does not fit goes on in the first section. The line above the band names the worker |
| 「뉴비」 / 「Newbie」 | someone new to the work | What does it mean for me? | the effect on them, in up to three lines after "nothing needed from you"; no server names, ids or people's names on this screen |

## The switch

If the request names one reader, build only the view in their row, and no switch. Otherwise:

- The page opens on the default reader.
- One button per reader beside the title, in the order of the table, switches the first screen: band, headline, its picture and the ask. Everything below it is the same for all of them.
- One small line above the band says who the view is for and what it answers.
- Leave out a button whose view would have nothing to say. If one view is left, there is no switch.
- All views state the same facts. A simpler view says less, never something different.
- There is one map. Its tiles add up to the numbers in the default reader's headline, and its accent covers the asks of every view, not only the open one.
- The switch hides, it does not protect: every view is in the file. For a reader who may not see the rest, build a separate page that holds only their view.

## Check

Open every view at desktop and at phone width. From that first screen alone, answer that reader's own question.
