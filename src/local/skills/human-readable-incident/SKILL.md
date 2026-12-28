---
name: human-readable-incident
description: "Use when a page built with zworkflow:using-human-readable reports an incident, an outage or a blocked item whose cause must be explained."
---

# human-readable-incident — draw the cause, do not write it out

One special case of `zworkflow:using-human-readable`, which owns the page: its order, its rules and its look. Load that skill first if you have not. This one changes only what it names here.

The section about the incident or the blocked item gets a cause picture when at least two steps of its cause are known. It is the one chain of steps allowed in the sections between the map and the record. An item that only waits for an approval has no cause to draw.

- Boxes joined by arrows from cause to effect, the effect last. Each box holds a few plain words, and the time if the source has it.
- Draw every cause that led there. Two causes that met are two lines of boxes that join.
- A link nobody has confirmed is dashed and says "not confirmed". Never draw a guess as a fact.
- With fewer than two known steps, write one sentence instead: what happened, and that the cause is not known yet.
- Only for an incident or a blocked item. Finished work and plans get no cause picture.

## Check

Cover the text and follow the arrows. If they alone do not tell what led to what, a box or a cause is missing.
