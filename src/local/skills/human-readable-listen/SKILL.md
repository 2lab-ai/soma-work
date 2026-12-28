---
name: human-readable-listen
description: "Use when zworkflow:using-human-readable builds a web page, or when the spoken summary of such a page must be added, changed or removed."
---

# human-readable-listen — hear the summary while looking at the page

One special case of `zworkflow:using-human-readable`, which owns the page: its order, its rules and its look. Load that skill first if you have not. This one changes only what it names here.

A button under the ask, on the first screen, plays a short spoken summary while the reader looks at the page. It helps only together with the picture, so it is never the only place a fact stands.

- **What it says:** the headline, then up to three stuck items by name and the count of the rest (skip this when nothing is stuck), then the asks. About 40 seconds at most. Numbers and names are written the way they are spoken.
- **What the page does:** the part being spoken stays lit and the rest dims. The words show as a caption while they are spoken. The button turns into stop.
- **Never play by itself.** It starts when the reader presses it.
- **The voice** is the browser's own speech, in the language of the page, and only a voice with `localService` true: other voices send the text to a server. With no such voice, or when no sound comes, the captions and the light run through at reading speed and the page says there is no sound.
- **On a page with several views,** it speaks the view that is open, and changing the view stops it.
- No audio or video file beside the page.

## Check

Press the button once and watch that the light and the caption follow the words. If you could not hear it, say so.
