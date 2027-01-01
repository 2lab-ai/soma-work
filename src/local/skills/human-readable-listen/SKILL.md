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
- **The voice** is the browser's own speech (`speechSynthesis`), chosen by the code under The voice. Never take the first voice in the list and never leave `voice` unset: on a Mac the first Korean voice is a robotic one.
- **Without sound:** when no voice is left, or no sound comes, the captions and the light run through at reading speed and the page says there is no sound.
- **On a page with several views,** it speaks the view that is open, and changing the view stops it.
- No audio or video file beside the page.

## The voice

Copy this as it is. It takes only a voice with `localService` true, because other voices send the text to a server. It leaves out the robotic and joke voices that macOS lists first, and takes the voice the reader set as the system voice, then a premium one, then an enhanced one.

```js
function pickVoice(voices, lang) {
  const robotic =
    /^(Eddy|Flo|Grandma|Grandpa|Reed|Rocko|Sandy|Shelley|Albert|Bad News|Bahh|Bells|Boing|Bubbles|Cellos|Fred|Good News|Jester|Junior|Kathy|Organ|Ralph|Superstar|Trinoids|Whisper|Wobble|Zarvox)\b/;
  const own = voices.filter((v) => v.localService && v.lang.toLowerCase().startsWith(lang) && !robotic.test(v.name));
  const named = (quality) => own.find((v) => quality.test(v.name));
  return own.find((v) => v.default) || named(/premium|프리미엄/i) || named(/enhanced|natural|고품질/i) || own[0];
}
```

- Call it when the button is pressed, not when the page loads: `pickVoice(speechSynthesis.getVoices(), 'ko')`. The list can be empty at first, so if it is, wait for `voiceschanged`, one second at most.
- Set both `voice` and `lang` on every utterance.
- Show the name of the voice beside the button while it speaks, so the reader can see which one it is.

## Check

Read the name beside the button: on a Mac with Korean it is Yuna or the voice the reader set, never Eddy. Press the button once and watch that the light and the caption follow the words. If you could not hear it, say so.
