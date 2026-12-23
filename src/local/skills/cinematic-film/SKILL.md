---
name: cinematic-film
description: "Use when screen recordings should become a cinematic product-ad or launch film, or when make-product-demo needs its look. Triggers: 'cinematic', '시네마틱', '아웃오브포커스', 'out-of-focus', 'depth of field', '광고 영상처럼', 'launch film'."
allowed-tools: Read, Grep, Glob, Bash, Write, Edit
version: 1.0.0
---

# Cinematic film from real screen recordings

A screen recording looks like a product ad when the screen stops being a flat rectangle. The page sits on a plane in
3D space, tilted back. The camera moves slowly over it. One element is sharp and bright, and the rest of the page falls
into smooth bokeh. Cuts land on the music's beats, and titles are a few words on black. This skill is that look and
the pipeline that makes it from real takes. It does not decide what to film; for that, use `make-product-demo`.

## The look, as rules

1. **The page is a plane in 3D.** Tilt it back (rotateX 20-35°), keep it straight (rotateY 0), and put a small roll
   on the whole picture (rotate 2-3°, one direction for the whole film). A side tilt (rotateY) lays the focus band
   diagonally across lines of text and looks broken.
2. **Depth of field is three copies, not an animated blur.** Draw the page three times: far (heavy blur, dimmed),
   near (light blur) and sharp. Each copy has a fixed blur level from a ladder (0.75, 1, 1.5, 2 … 128 px). Focus
   moves by moving masks on the near and sharp copies. **Never animate the blur radius**: Chromium steps it, and a
   large blurred layer re-rasterises every frame.
3. **Focus is on one thing.** The sharp area is an ellipse, a union of ellipses, or a feathered rectangle around one
   element: the line being typed, the card that landed, the step that is running. Grow the sharp area with a line
   as it is typed. A line of text is sharp end to end: the focus edge never cuts a line mid-word.
4. **Rack focus between ideas.** To move focus to another element, fade the sharp and near copies out for 3-6
   frames (the whole page soft), move the masks, and fade them back in. Open a shot on a soft rack when it cuts from
   a similar frame, so the cut reads as a focus pull and not a jump.
5. **Oversampled plane.** Lay the page out at R = 3 times the frame and scale it down by the camera. Chromium then
   rasterises the text at full detail before the zoom. Without this, zoomed text is soft.
6. **Record at 4x.** Capture the screen at device scale 4 (1280x720 css → 5120x2880 frames), so macro shots stay
   crisp at 3-4x zoom.
7. **Open or macro, on purpose.** Macro (3-4x zoom, heavy blur) is an ad. "Open" (0.7-0.8x of that, a light blur,
   far field barely dimmed) keeps the work readable. When the content is the point (an open-source product, real
   work on screen), go open. Close it down only where private content would show.
8. **Cuts on the beat.** Pick a track, find its tempo (118 BPM → a beat is 15.25 frames at 30 fps), and make every
   shot a whole number of beats. Start the music on a downbeat at frame 0. Land the end card's line on the drop.
9. **Titles: 1-4 words, centred on black.** They blur in over 12 frames (a soft copy fading out over a sharp one
   fading in). Don't use a cursor, bloom, chromatic aberration or letterbox.
10. **Grade and texture.** Use a mono or restrained palette, a vignette (radial, about 0.55 at the corners) and fine
    grain. Lift the sharp copy (brightness 1.1-1.4) so secondary grey UI text reads.
11. **Sound.** Use one licensed track, a soft key tick per typed character, and a whoosh and click on send. Duck the
    music by about 13 dB under speech. Use a limiter, then two-pass loudnorm to **-14 LUFS** integrated and -1.5 dBTP.

## Pipeline

```
takes (screencast frames + markers)
  → scripts/cut.py         CFR 30 fps clips, small frames dropped
  → templates/remotion/    Plate.tsx.template (the rig) + Film.example.tsx.template (title → plates → end card,
                           open()); copy both into a Remotion project as .tsx
  → stills                 npx remotion still <Comp> out/s-<f>.png --frame=<f>  (tune every focus spot here)
  → render                 npx remotion render <Comp> out/picture.mp4 --muted --crf=15
  → scripts/mix_audio.py   cue sheet → music + ticks + voice + sfx → -14 LUFS
  → mux                    ffmpeg -i picture.mp4 -i mix.wav -c:v libx264 -crf 18 -c:a aac -b:a 256k -shortest
  → privacy scan + one independent review → fix the must-fixes → re-render → check them → deliver
```

- **Plate spec** (`templates/remotion/Plate.tsx.template`): `segs` (which clip, from which frame), `vw` (the recording's css
  width), `cam` keys (`{f, x, y, s, rx, rz, ox, oy}`: the page point held at frame centre, zoom, tilt, roll, and a
  settle offset), `focus` keys (`{f, spots, soft, rect}`), `blur` / `nearBlur` / `far` / `lift`. The last camera
  segment runs linear, so the camera never eases to a stop right before a cut.
- **Finding spots:** take a still of the recording (or the browser's own element box), read the element's box in css
  px, and write `sp(cx, cy, halfW, halfH)`. For a line of text, use `line(x0, rightEdge, y)`. Check every spot on
  rendered stills before a full render.
- **README GIFs** come from the same takes: `scripts/make_gif.py <take> out.gif --start <marker>[+s] --end <marker>
  [--crop x,y,w,h] [--speed 1.5]`. Keep each GIF 8-12 s and about 1 MB, and crop to where the action is.

## Privacy: every readable word is published

Opening up the depth of field makes the background readable. Before a film or a GIF ships:

- Extract frames every 10-15 frames through every plate (and both sides of every cut). Read every readable piece of
  text: host names, internal domains, private repository or channel names, people's IDs, tokens, file paths with
  user names.
- Keep private content out of focus (a landing shot's cards below the new card are the usual leak). Filter the source
  view first (one repository, hide cards naming private things) rather than blurring after.
- Say what was hidden in the caption or report ("private cards hidden"). Don't silently curate.

## One independent review

Get one fresh reviewer (a subagent that did not make the film) for the finished cut. Give it the film path, the shot
list with frame ranges, the owner's words, and `references/review-rubric.md`. It extracts frames, scores the cut out of
10 and ends with SHIP or FIX, a must-fix list and the other notes.

Fix only the must-fixes: readable private content, a shot that claims what the footage does not show, broken frames.
Re-render and check them yourself on extracted frames, both sides of every cut you touched; after a privacy fix, run the
whole privacy scan again. A film does not go out while one of these three is left.

Then deliver the film with the score and the notes that are still open, so the owner can say which ones matter. Do not
send it to a second reviewer: a fresh one always finds something new, the score stops moving, and meanwhile the owner
has no film to look at.

## License

The rig and scripts here are plain React/CSS and ffmpeg. The templates target **Remotion**: Remotion's license is
free for individuals and companies of up to 3 people; larger companies need a Remotion company license. Check it
before you use these templates commercially. Music and sound effects need their own licenses. Keep a CREDITS file next
to the delivered film.
