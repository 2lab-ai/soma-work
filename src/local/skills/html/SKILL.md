---
name: html
description: "Use when content (markdown, notes, JSON, CSV) should become a styled web page, card, deck or poster, or a PNG of one, or when a finished page must be checked and published. Triggers: 'html로 만들어줘', 'HTML로 변환', '이걸 페이지로', 'render as html', 'make a card', 'make a deck', 'make a poster'. Not for the order and look of a report (using-human-readable)."
allowed-tools: Read, Write, Edit, Bash, Glob, Grep
version: 0.8.0
license: ISC
---

# HTML Anything — Local Skill

Turn any blob of content into a ship-ready single-file HTML, publish it on a
local web server, then drop the HTML **and the live access link** into the
current Slack thread. The HTML is the artifact — the only file uploaded; the
served URL is where the page actually *lives* — Lottie motion (Step 3.7) only
exists in a real browser tab, so the link is a first-class deliverable, not a
nicety. The page is checked in a headless browser before it ships (Steps
5–6) and no image of it is made for the thread or the dashboard: one page is
one artifact there (SSOT 2026-11-02, 2026-11-09). Render and send a PNG only
when the user explicitly asks for an image. The pictures you take to look at a
report yourself (Step 0) are never uploaded.

This skill is a thin, vendored adaptation of
[`nexu-io/html-anything`](https://github.com/nexu-io/html-anything) (Apache-2.0).
See [`LICENSES/NOTICE.md`](./LICENSES/NOTICE.md) for attribution. Only 8
templates are bundled in v1; adding more is "drop a folder + one index entry".

## Prerequisites

- Node.js (already installed; soma-work ships with it).
- `playwright` is a real `dependencies` entry in the project's `package.json`,
  so it's present after `npm ci`. The Chromium **binary**, however, is not
  bundled — see the bootstrap step below.

### Bootstrap (idempotent — safe to re-run)

```bash
npx playwright install chromium 2>/dev/null || true
```

Run this once per machine. On a fresh container/host the renderer will print
`browserType.launch: Executable doesn't exist at …` if this step was skipped.
The bootstrap downloads ~150 MB; do it during image build, not on the
critical path of a Slack request.

## Inputs

| Input | Source |
|---|---|
| **Content** | The raw text, markdown, JSON, CSV, SQL, or notes the user pasted into the thread. Always required. |
| **Template name** (optional) | One of the entries under [`templates/index.json`](./templates/index.json). If omitted, the classifier in Step 2 picks one. |
| **Override viewport** (optional) | The user can override `width`/`height`/`fullPage` for the render step. |
| **Design** (optional) | `design=<value>` picks the design driver: `default` (the registry default reference, currently `openai`), any reference name registered in `ui-ux/references/index.json` (`openai`, `claude`, `il-capo-production`, `toss-blue`, `toss-black`, …), or `impeccable`. Callers (for example `autoz`) can pass it explicitly; users may also just name a reference. Resolved in Step 3.4 — an unknown value stops the run. |

## Workflow

**Commands.** Bot shells do not set `CLAUDE_PLUGIN_ROOT`, and every Bash call
starts a fresh shell, so each block below sets it on its first line.
`<base directory>` is the path in this skill's
`Base directory for this skill: …` header (`<plugin root>/skills/html`).
`<dir>` is the session working directory: run `pwd` once and write that
absolute path out in full. A command result over 30,000 characters is cut to a
short preview, so print one file per call and a longer file in parts.

### 0. A report follows `using-human-readable`

First ask what the page is for. If a person opens it to learn **what happened or
what to do next** — a report, a plan, a dashboard or status board, a QA or
deploy result, an analysis, data that is there to show a conclusion — the
[`using-human-readable`](../using-human-readable/SKILL.md) skill owns its order,
its look and the look at the rendered page. Read it and follow it, with each
special-case skill its table names for this page:

```bash
export CLAUDE_PLUGIN_ROOT="${CLAUDE_PLUGIN_ROOT:-<base directory>/../..}"
cat "$CLAUDE_PLUGIN_ROOT/skills/using-human-readable/SKILL.md"
```

This skill then only checks and publishes the page:

- **Skip Steps 1–3.5 and 3.7:** no template, no second design driver, no
  decorative motion. A design the user named (`design=` or a reference) replaces
  that skill's palette and type — resolve it with Step 3.4 — but not its order.
- **Step 4** gives the file name, the single-file rule, Korean line breaking,
  contrast and the real-data rule. Where one of its defaults (colours, fonts,
  corners) differs from that skill, that skill wins. Step 3.6 applies only if
  the page moves at all.
- **Look at the page** at desktop and phone width, as that skill says, before
  Step 5. The pictures go to a temporary folder and are only for you. For the
  first screen alone add `--no-full-page --selector none` (no element has that
  name, so the renderer takes just the viewport and says `selector "none" not found`):

  ```bash
  export CLAUDE_PLUGIN_ROOT="${CLAUDE_PLUGIN_ROOT:-<base directory>/../..}"
  LOOK="$(mktemp -d)"
  for size in 1440x900 390x844; do
    node "$CLAUDE_PLUGIN_ROOT/skills/html/renderer/render.mjs" \
      --input "<dir>/html-<slug>-<ts>.html" --output "$LOOK/$size.png" \
      --width "${size%x*}" --height "${size#*x}"
  done
  echo "$LOOK"
  ```
- **Steps 5–9** run as written, without a template: check once with
  `--width 1440 --height 900` and once with `--width 390 --height 844`.

Everything else — a résumé, a deck, a landing page, a card, a letter, an essay,
meeting notes, a runbook, data the user wants to see as charts, or any page for
which the user named a template — goes on with Step 1.

### 1. Read the catalog

```bash
export CLAUDE_PLUGIN_ROOT="${CLAUDE_PLUGIN_ROOT:-<base directory>/../..}"
cat "$CLAUDE_PLUGIN_ROOT/skills/html/templates/index.json"
```

This produces the list of valid template names + their per-template viewport
overrides. The default viewport is `1200 × 1600`, `fullPage=true`,
`deviceScaleFactor=1`.

### 2. Pick a template (deterministic classifier)

If the user passed a template name and it exists in the catalog → use it.
Otherwise score the content against these buckets in order; first match wins.

| Bucket | Signal | Template |
|---|---|---|
| **Tabular data** | CSV / TSV header row, JSON array of objects, markdown table with ≥ 2 columns × ≥ 3 rows, SQL `SELECT … FROM` with sample rows, numeric metric stream. | `data-report` |
| **Meeting** | Words "agenda", "attendees", "action items", "decisions", or transcript shape (speaker labels + lines). | `meeting-notes` |
| **Résumé** | Words "experience", "education", "skills", "summary" + dated work history bullets. | `resume-modern` |
| **Deck outline** | Numbered slide headers, "slide 1", "intro / agenda / cta" pattern, or the user said "make a deck". | `deck-simple` |
| **Runbook** | Step-numbered procedure, "rollback", "on-call", "incident", "runbook", "deploy", `bash`/`sql`/`kubectl` blocks dominant. | `eng-runbook` |
| **Marketing one-pager** | Product feature list, pricing tiers, hero copy + CTA verbs ("Get started", "Sign up", "Pricing", "Features"). | `saas-landing` |
| **Single short quote** | Single paragraph or single quoted line, ≤ 280 effective characters, no headings. | `social-x-post-card` |
| **Default** | Anything else — long-form prose, memo, letter, raw notes. | `doc-kami-parchment` |

**Do not ask the user a follow-up.** If the classifier is ambiguous, fall
through to `doc-kami-parchment` and mention the fallback in Step 8's upload
comment ("classifier fell back to doc-kami-parchment — pass --template=… to
override").

### 3. Read the chosen template's SKILL.md

```bash
export CLAUDE_PLUGIN_ROOT="${CLAUDE_PLUGIN_ROOT:-<base directory>/../..}"
cat "$CLAUDE_PLUGIN_ROOT/skills/html/templates/skills/<name>/SKILL.md"
```

Take the **layout** from it: which sections the page has, their order, what goes
into each, and technical notes such as a fixed height around a chart. The
**colours and fonts come from the design driver** (Step 3.4), and Step 3.5 rules
out decorative emoji. That holds even where a template file calls its palette
or typeface unchangeable (`doc-kami-parchment`) or asks for lines that start
with an emoji (`data-report`): the files are kept as upstream wrote them, for use
without a design driver. If the file is in Chinese or mixed CJK, that's fine —
the structural intent translates.

### 3.4. Resolve the design driver (`design=`) — `ui-ux` registry, always on

The **`ui-ux`** skill and its named-reference registry are the **main design
driver** for this skill, and this step is **not opt-in**: run it on every
invocation, even when the user says nothing about design, style, or
references. The user asking for "HTML" IS the request for a designed page — do
not wait for a design keyword, and do not skip to raw markup because the
content seems plain. Skip this step only for a report for which the user named no
design (Step 0), or when the user explicitly opts out (e.g. asks for "unstyled/bare
HTML"). You are on the critical path of one
Slack request — *do not ask the user anything* in this step.

**One driver per page.** Resolve the driver in this fixed order:

1. explicit `design=` input (Inputs table) — `default`, a registered reference
   name, or `impeccable`;
2. user-named reference ("use the `<name>` reference", "토스 스타일로" →
   `toss-blue`);
3. brand context the user supplied (palette / codebase / screenshot) — lift that
   real system per the `design` skill's design-context rules;
4. registry default — the entry with `"default": true` in
   `ui-ux/references/index.json` (currently **`openai`**). `design=default`
   selects it explicitly.

An unknown value is an error: stop, print the valid values, and render nothing.
Never silently fall back to another driver or to the default.

How the order becomes a driver:

- Rule 1 or 2 → set `DESIGN` to that value (map a named style to its registry
  name, for example "토스 스타일" → `toss-blue`, "토스 블랙" → `toss-black`) and
  run the resolver below.
- Rule 3 → the **brand-context driver** (below). Do not run the resolver — the
  registry default must not override the user's own brand.
- Rule 4 → run the resolver with `DESIGN` unset (it means `default`).

```bash
export CLAUDE_PLUGIN_ROOT="${CLAUDE_PLUGIN_ROOT:-<base directory>/../..}"
UIUX="$CLAUDE_PLUGIN_ROOT/skills/ui-ux"
[ -d "$UIUX" ] || UIUX="$(git rev-parse --show-toplevel 2>/dev/null)/src/local/skills/ui-ux"
python3 - "$UIUX" "${DESIGN:-default}" <<'RESOLVE'
import json, os, sys
root, want = sys.argv[1], sys.argv[2]
refs = json.load(open(os.path.join(root, "references", "index.json")))["references"]
gen, upstream = [], None
omd_ix = os.path.join(root, "references", "omd", "index.json")
if os.path.isfile(omd_ix):  # generated oh-my-design set, names omd-<id>
    omd = json.load(open(omd_ix))
    gen, upstream = omd["references"], omd["upstream"]["commit"]
seen = set()
for r in refs + gen:
    if r["name"] in seen:
        sys.exit("duplicate reference name: " + r["name"])
    seen.add(r["name"])
if want == "impeccable":
    print("driver=impeccable"); sys.exit(0)
if want == "default":
    want = next(r["name"] for r in refs if r.get("default"))
hit = next((r for r in refs + gen if r["name"] == want), None)
if hit is None:
    sys.exit(f"unknown design={want}; valid: default, impeccable, " + ", ".join(r["name"] for r in refs)
             + (f", and omd-<id> ({len(gen)} names in references/omd/index.json)" if gen else ""))
print("driver=reference"); print("reference=" + hit["name"])
print("design_md=" + os.path.normpath(os.path.join(root, hit['path'])))
if hit.get("tokens"): print("tokens_css=" + os.path.normpath(os.path.join(root, hit["tokens"])))
if hit.get("family"): print("family=" + hit["family"])
if hit.get("format"): print("format=" + hit["format"])
if hit in gen: print("upstream=" + upstream)
RESOLVE
```

Every reference file is resolved through the index `path` field (relative to
the `ui-ux` skill root) — never by assembling `references/<name>/…` yourself,
because some references live in another skill (the toss themes live in
`toss-design`). The resolver merges two registries: the hand-kept
`ui-ux/references/index.json` and the generated oh-my-design set
`ui-ux/references/omd/index.json` (names `omd-<id>`, for example `omd-toss`,
`omd-stripe`, `omd-linear-app`). A name that appears in both is an error, never
a silent precedence; a bare brand name such as `toss` is not an oh-my-design
alias.

**The selected design system owns font, spacing, radius and material.** Step
4's global defaults (font stack, spacing grid, pure-black/white rule, rounded corners) and
the Step 3.6 Apple material treatment apply only where the selected system is
silent. The shared floor on every path is accessibility, reduced motion, and
content preservation (real data only, nothing invented).

#### Reference driver (`default`, `openai`, `claude`, `il-capo-production`, `toss-blue`, `toss-black`, …)

1. **Read `ui-ux`, then run its design-system engine (REQUIRED).** The engine is
   `ui-ux` Step 2 — it returns the pattern, style, colors, typography, and effects
   with reasoning. Two calls, so that neither result is cut:
   ```bash
   export CLAUDE_PLUGIN_ROOT="${CLAUDE_PLUGIN_ROOT:-<base directory>/../..}"
   cat "$CLAUDE_PLUGIN_ROOT/skills/ui-ux/SKILL.md"
   ```
   ```bash
   export CLAUDE_PLUGIN_ROOT="${CLAUDE_PLUGIN_ROOT:-<base directory>/../..}"
   python3 "$CLAUDE_PLUGIN_ROOT/skills/ui-ux/scripts/search.py" "<product/content type> <industry> <keywords>" --design-system -f markdown
   ```
   Derive the keywords from the content + the template chosen in Step 2 (a report has none: the content alone).
2. **Apply the resolved reference as the visual North Star.** `cat` the
   `design_md` path printed above. Its palette, typography, layout, and motion
   language **override** the engine's generic output and this skill's default
   palette when they conflict (per the `ui-ux` skill's Named Design References
   contract). The engine output fills only the gaps the reference is silent on.
3. **Theme tokens.** When the entry has a `tokens` field, inline that
   `tokens.css` into the page's `<style>` and use its semantic tokens
   (`--color-primary`, `--color-text`, …) instead of raw hex. When the entry's
   `family` is `toss-design`, also read
   `$CLAUDE_PLUGIN_ROOT/skills/toss-design/SKILL.md` in its programmatic mode
   (it is longer than one command result: print it in two calls,
   `sed -n '1,180p'` and `sed -n '181,$p'`)
   and build with its component recipes (Top, ListRow, Badge, Button,
   BottomCTA …). The toss `theme` is the reference name (`design=toss-black`
   → `theme=toss-black`), and the html audit comment below records it as
   `theme=<name>` — write that one comment, not toss-design's own. The toss tokens and components have final visual authority —
   generic engine output never overrides them.
4. **Honor ui-ux quality gates.** The reference sets aesthetic direction, never
   permission to break ui-ux Quick Reference §1–§3 (accessibility, touch targets,
   performance) — verify color pairs meet the §1 contrast rules.
5. **`format=design-md-v3` (the oh-my-design `omd-*` set)** → read
   [`references/omd-references.md`](./references/omd-references.md) before you
   build. The tokens come from an adapter, never from reading hex values, and the
   page must show whose design it is and which values were derived.

#### Brand-context driver (rule 3: the user supplied a palette, codebase or screenshot)

Lift the real system per the `design` skill's
[`references/design-context.md`](../design/references/design-context.md):
exact hex values, font stack, radius and spacing from the user's material —
never redraw them from memory. Run the `ui-ux` engine (step 1 of the reference
driver) only to fill what the brand material leaves open. Step 3.5 runs as for
a reference driver, and the brand's own fonts win over the `design` skill's
"tired fonts" list. Record `driver=brand · reference=none` in the audit
comment.

#### Impeccable driver (`design=impeccable`)

Read `$CLAUDE_PLUGIN_ROOT/skills/impeccable/SKILL.md` and follow its
**soma-work local additions → html driver mode** section exactly: the
positive read list (mode file for the template, then `craft-floor.md`), no
questions, no launcher, no `new-work.md`. On this path the `ui-ux` engine and
named references are **not used** (one visual owner), Step 3.5 does not run,
and Step 3.7 changes as noted there. Label the upload "Impeccable —
document-based application".

#### Record the choice

Write a one-line HTML comment at the top of the file, e.g.
`<!-- ui-ux: driver=reference · reference=openai · theme=none · design-system=Dark Mode/Inter · template=data-report -->`,
`<!-- ui-ux: driver=brand · reference=none · source=<palette|codebase|screenshot> · template=data-report -->`
or `<!-- ui-ux: driver=impeccable · mode=Read · world=<one line> · template=data-report -->`,
so the decision is auditable. A report has no template: write `template=none`. Do not narrate it in the Slack reply.

This step never blocks and never asks a question — it is a deterministic
registry lookup + file read. The classifier in Step 2 and the auto-flow are
unchanged.

### 3.5. Apply the `design` skill as the anti-AI-slop layer

**Reference drivers only.** On the impeccable driver this step is skipped —
impeccable's own `craft-floor.md` is that path's anti-slop layer, and running
both rule sets would give the page two owners.

After the reference driver (Step 3.4) has set the visual voice, read the
**`design`** skill and apply it *on top* — it is the anti-AI-slop discipline that
stops the output from sliding back into a model's reflexive default.

```bash
export CLAUDE_PLUGIN_ROOT="${CLAUDE_PLUGIN_ROOT:-<base directory>/../..}"
cat "$CLAUDE_PLUGIN_ROOT/skills/design/SKILL.md"
```

Operate the `design` skill in its **programmatic mode** (Mode A — *do not ask
the user anything*; you are on the critical path of one Slack request):

1. **The visual direction is already set by `ui-ux` (Step 3.4).** Use the
   `design` skill only to *enforce* its **anti-AI-slop hard rules** on top of the
   ui-ux palette/type; do not pick another direction from its style library.
   Priority order: the active **ui-ux reference governs the
   visual voice**, the template SKILL.md governs *structure/layout*, and the
   `design` skill's anti-slop rules govern *what never to do* (no rainbow
   gradients, no left-border accent cards, no decorative emoji, no SVG hero
   imagery, no invented stats/fonts/colors).
   **Font priority:** a font the active reference names (for example the
   `openai` reference's Inter stand-in, or Pretendard for `toss-*`) wins over the
   `design` skill's "tired fonts" list. That list governs fonts *you* pick where
   the reference is silent.
2. **Record nothing extra** — the auditable choice line is already written in
   Step 3.4. Do not narrate the design decision in the Slack reply.

This step never blocks and never asks a question — it is a deterministic anti-slop
pass layered on the ui-ux driver. The classifier in Step 2 and the auto-flow are
unchanged.

### 3.6. CSS motion & typography craft (`motion-design` + `apple-design` layer)

Lottie (Step 3.7) is the *decorative* motion layer. Every **authored CSS
transition/animation** on the page (entrances, hover states, links, buttons)
is governed by the motion-design standards instead. On the impeccable driver,
`craft-floor.md` owns motion (one authored moment) and these standards only
fill what it leaves open; the reduced-motion rule below and "no layout
properties" stay as html's local limits on every path. Read the shared source of
truth before writing any `transition`/`@keyframes`/`@starting-style` rule:

```bash
export CLAUDE_PLUGIN_ROOT="${CLAUDE_PLUGIN_ROOT:-<base directory>/../..}"
cat "$CLAUDE_PLUGIN_ROOT/skills/motion-design/references/motion-standards.md"
```

Apply these non-negotiables to all authored CSS motion:

- **Entrances** use `@starting-style` (no JS) with a strong custom ease-out —
  `cubic-bezier(0.23, 1, 0.32, 1)`, never a weak built-in easing and never
  `ease-in`. Never enter from `scale(0)` — start `scale(0.95–0.97)` + opacity.
  Groups of items (cards, list rows, KPI tiles) get a 30–80ms stagger, not an
  everything-at-once pop.
- **Durations**: UI elements ≤ 300ms; only slow ambient/decorative motion may
  exceed it. Never `transition: all` — name exact properties.
- **Compositor-only**: animate `transform` and `opacity`; never layout
  properties (`width`/`height`/`margin`/`top`…).
- **Hover/press**: hover motion gated behind
  `@media (hover: hover) and (pointer: fine)`; pressable elements get
  `transform: scale(0.97)` on `:active`.
- **Reduced motion**: one `@media (prefers-reduced-motion: reduce)` block
  covers *both* the CSS motion and the Lottie layer — keep opacity/color
  changes, drop movement.

Typography refinement, from the [`apple-design`](../apple-design/SKILL.md)
skill (§15 Typography, §12 Materials): tracking is **size-specific** — display
headings get negative letter-spacing (≈ `-0.02em`) and tight leading
(`1.05–1.15`); body copy stays near `0` tracking with comfortable leading
(`1.5`). Sticky headers/toolbars may use the translucent-material treatment
(`backdrop-filter: blur() + semi-transparent background`) — never stack two
light translucent surfaces, and pair it with `prefers-reduced-transparency`
fallback when used. The material treatment is optional styling: skip it when
the selected system defines its own surfaces (the toss tokens do).

This step is deterministic reference reading — it never blocks and never asks
the user anything.

### 3.7. Plan the motion layer (`lottie` skill)

Every page gets a **Lottie motion layer** unless the user opts out
(`--no-motion`), the page is a report (Step 0), the surface is print-shaped
(`resume-modern`), or the driver is `impeccable` — there the automatic layer is off and at most one Lottie may serve
as craft-floor's single authored moment. Reference drivers, the toss themes
included, keep this step unchanged. Read the
**`lottie`** skill — it is the authoring contract (vendored from
[`diffusionstudio/lottie`](https://github.com/diffusionstudio/lottie)) for
writing valid Bodymovin JSON by hand:

```bash
export CLAUDE_PLUGIN_ROOT="${CLAUDE_PLUGIN_ROOT:-<base directory>/../..}"
cat "$CLAUDE_PLUGIN_ROOT/skills/lottie/SKILL.md"
```

Operate it in **embed mode**: author 1–3 small shape-layer animations
yourself, inline each as `animationData`, and load them with the pinned
lottie-web CDN snippet from that skill. Placement is template-driven:

| Template | Motion job (pick 1–2) |
|---|---|
| `data-report` | KPI pulse on the headline number; a drawing-in trim-path underline on the title. |
| `deck-simple` | Cover-slide hero accent (looping geometric motif); subtle slide-marker pulse. |
| `saas-landing` | Hero accent next to the headline; animated checkmark on the primary feature. |
| `meeting-notes` / `eng-runbook` | One status cue: animated check (decisions/done) or pulsing dot (open items / on-call). |
| `social-x-post-card` | One ambient accent behind/beside the quote — slow, ≤ 6 s loop. |
| `doc-kami-parchment` | A single subtle ambient texture or header ornament — or none if it fights the parchment calm. |
| `resume-modern` | **None.** Print surface. |

Hard rules (the `design` skill's anti-slop discipline extends to motion):
palette-locked colors (0–1 RGBA from the chosen direction), eased keyframes,
seamless loops, `prefers-reduced-motion` honored, `aria-hidden="true"` on
decorative containers, **never** hotlink animation URLs at runtime. Validate
each authored JSON with the lottie skill's `validate.mjs` before inlining
when the animation is non-trivial (> 2 layers).

### 4. Generate HTML

Write a **single self-contained `.html` file** to the current session
working directory:

```
<dir>/html-<slug>-<ts>.html
```

The `<slug>` is a 2-4 word ASCII kebab from the content's title or first
heading; `<ts>` is `YYYYMMDD-HHMMSS`. `<dir>` is the runtime-guaranteed
`/tmp/{slackId}/session_…` directory — safe for both render and Slack upload.

**A revision keeps its slug.** Re-rendering a report you already sent in this
session (fixes, new data, the user's corrections) is the next version of that
report, not a new one: keep the same `<slug>` — only `<ts>` changes — and send
it with the same `artifact_key` (Step 8). The dashboard then lists it once with
"판 N · 이전 판 이후 바뀜", the earlier version still opens, and the two
compare line by line. A different report gets a different slug.

**Global hard constraints** (apply to every template — these are what stops
the model from freestyling AI-slop defaults). The font stack, the spacing grid,
the pure-black/white rule and the rounded-corner rule are *defaults*: the selected
design system (Step 3.4) overrides them where it specifies its own values.
Contrast, real data and reduced motion are never overridden:

- **CJK-first font stack** — `"Noto Sans SC", "Noto Sans KR", "Noto Sans JP",
  source-han-sans, Inter, Manrope, system-ui, sans-serif`. For headings,
  swap in `"Noto Serif SC"` / `"Noto Serif KR"` when the template calls for
  a serif voice.
- **CJK line breaking (hard rule, owned by this skill — reference files do not
  carry it).** Korean must wrap between words, never inside one (`있어요` never
  splits across lines). Set `lang` on `<html>` (and on any passage in another
  language), then:
  `:lang(ko) { word-break: keep-all; line-break: strict; overflow-wrap: break-word; }`
  `:lang(ja), :lang(zh) { word-break: normal; line-break: strict; overflow-wrap: anywhere; }`
  — never `keep-all` for Japanese or Chinese (they have no spaces, so keep-all
  stops wrapping and overflows). Code, paths and URLs get
  `overflow-wrap: anywhere; word-break: normal` so they never push the page
  wider than the viewport.
- **8 px spacing grid** — every margin, padding and gap is a multiple of 8
  (allowed mid-step: 4 for hairline details). Font sizes and line heights come
  from the design system's type scale, which rarely lands on multiples of 8.
- **Contrast ≥ 4.5** for any body text against its background. WCAG AA.
- **No pure black / pure white** — use `#0f172a` (slate-900) for ink,
  `#fafaf9` (stone-50) for paper, **unless** the template's palette or the active
  `ui-ux` reference (Step 3.4) intentionally specifies pure values. A named
  reference's palette wins over this default (e.g. the `openai` reference uses
  true `#000`/`#FFF`) as long as it still clears the contrast gate.
- **No lorem ipsum** — use the user's real data. If the user's data has a
  hole the template requires, leave it blank with a visible placeholder
  (e.g., `[—]`), do **not** invent content.
- **Rounded corners + soft shadow + real `:focus`** on interactive elements
  (buttons / links).
- **CSS motion follows Step 3.6** — strong custom easing (never `ease-in`,
  never `transition: all`), UI durations ≤ 300ms, `transform`/`opacity` only,
  entrances ≥ `scale(0.95)` via `@starting-style`, 30–80ms stagger on groups,
  hover gated behind `@media (hover: hover) and (pointer: fine)`,
  `prefers-reduced-motion` honored.
- **Display typography is size-specific** (Step 3.6) — negative tracking
  (≈ `-0.02em`) + tight leading on large headings; body near `0` tracking.
- **Motion stays inline and quiet** — Lottie JSON from Step 3.7 is embedded
  as `animationData` (single-file rule: no `path:` fetches of separate
  `.json` files), ≤ 3 animations per page, each loop seamless and
  `prefers-reduced-motion`-guarded. The only allowed motion runtime is the
  pinned `lottie-web@5.13.0` CDN script from the `lottie` skill.

You may use a Tailwind CDN (`https://cdn.tailwindcss.com`) and Google Fonts
(`https://fonts.googleapis.com/css2?family=Noto+Sans+SC…`). Both are
allowed at check time — Playwright waits for `networkidle` before it
measures the page.

### 5. Check the page in a headless browser (no image)

This step makes no image (SSOT 2026-11-09: one page is one artifact, and a PNG
beside it doubled every entry). The renderer opens the page in headless
Chromium and measures it instead:

```bash
export CLAUDE_PLUGIN_ROOT="${CLAUDE_PLUGIN_ROOT:-<base directory>/../..}"
node "$CLAUDE_PLUGIN_ROOT/skills/html/renderer/render.mjs" \
  --input "<dir>/html-<slug>-<ts>.html" \
  --check \
  --template "<name>"
```

The renderer pulls geometry from `templates/index.json` based on
`--template <name>`. Pass `--width` / `--height` to override, and instead of
`--template` for a report (Step 0). A fixed-canvas
template (a swipe deck, a social card) may scroll sideways on purpose: its
`overflowX` is reported, not failed — still set `body { margin: 0 }` so a
card fits its viewport exactly. If the page
starts from opacity 0 (an entrance animation), pass `--wait-ms 1500` so the
measurement lands on a populated frame.

It prints three lines for Step 6: `fonts loaded: <families>` (web fonts that
finished loading), `fonts used: <families>` (the fonts Chromium actually drew
a sample of headings, paragraphs, list items and table cells with — `unknown`
when the probe failed), and `check: <json>` — `{ ok, textChars, overflowX,
overlaps, overlapSamples, brokenImages, pageErrors, width, height }`. Exit 3
means the check failed.

### 6. Validate the page

1. **Check verdict.** `ok: false` (exit 3) names what is wrong: under 20
   characters of text (an empty or unrendered page), `overflowX` > 0 (a
   horizontal scroll — something is wider than the viewport), `overlaps` > 0
   (text boxes drawn on top of each other; `overlapSamples` quotes them), a
   broken image, or an uncaught script error (`pageErrors`). Fix what it
   names, check once more, then move on — this is a delivery check, not a
   design critique loop.
2. **Font check.** Compare the `fonts used:` line with the display and body
   families the driver declared (for example `Pretendard` for `toss-*`,
   `Inter` for `openai`). A declared family absent from `fonts used` means
   the text was drawn with something else: name what was used in the Step 8
   upload comment (`font fallback: <declared> → <used>`) and never present
   the page as rendered in the declared font. A locally installed face counts
   as used. If either line reads `unknown`, say the font check was
   unavailable — do not claim success or fallback.

### 7. Publish to the local web server (access link + durable archive)

```bash
export CLAUDE_PLUGIN_ROOT="${CLAUDE_PLUGIN_ROOT:-<base directory>/../..}"
node "$CLAUDE_PLUGIN_ROOT/skills/html/server/serve.mjs" \
  --file "<dir>/html-<slug>-<ts>.html"
```

This copies the HTML into the **serve root, which doubles as the permanent
artifact archive**, ensures a long-lived static-server daemon is listening
(spawned detached on first use — idempotent, survives the agent turn, reused
across sessions), and prints JSON:

```json
{ "url": "http://<lan-ip>:8763/html-<slug>-<ts>.html",
  "localUrl": "http://localhost:8763/html-<slug>-<ts>.html",
  "port": 8763, "file": "<serve-root>/html-<slug>-<ts>.html" }
```

The serve root is the permanent archive (`SOMA_HTML_SERVE_ROOT`, else a folder in
the user's data directory). Never point it at a system temp directory: OS temp
cleanup deletes every published artifact. Nothing is pruned automatically, and
reclaiming disk is a human decision. Publishing the same filename again refreshes
that page in place and keeps the earlier bytes in `.versions/<name>/v<N><ext>` (the
newest 10; the JSON says `version`, or `unchanged`). When the JSON carries a
`note` or `migrationErrors`, when a published page is missing, or before you change
where pages are kept, read [`references/archive.md`](./references/archive.md).

**The archive is LAN-readable, indefinitely.** With the default `0.0.0.0`
bind, everything published is listable and readable by anyone on the local
network for as long as it stays in the archive — never publish pages
containing secrets, tokens, or personal data. If something sensitive was
published, delete that file from the serve root yourself (that is the
removal procedure; there is no expiry).

Use `url` (LAN IP) as the access link you hand to the user — `localhost`
only works on the host machine itself; include it as a secondary mention.
Verify the link before sharing it:

```bash
curl -fsS -o /dev/null -w '%{http_code}' "<url>"   # must print 200
```

If the server cannot start (exit 2), report it in the upload comment and
fall back to file-only delivery — do not block the artifact on the link.

### 8. Upload the HTML to Slack (+ the link)

```
mcp__slack-mcp__send_file(
  file_path="<absolute path to HTML>",
  url="<url from Step 7>",
  title="<meaningful artifact title>",
  artifact_key="<slug>",
  initial_comment="<template + design driver used (+ 'Impeccable — document-based application' on that driver) + any fallback note, or for a report its conclusion in one sentence> — live (with motion): <url from Step 7>"
)
```

`url` ties the served page to the same artifact: the dashboard's 산출물 card
opens the uploaded copy, and its viewer offers 라이브로 열기 for the live page
(with motion). Do not also `send_link` the page — one page, one artifact.
Leave `url` out when Step 7 could not start the server.

`artifact_key` is the Step 4 `<slug>`: the same report sent again is its next
version. The upload's comment and the tool's reply say the version and whether
it changed since the previous one (`version`, `changed`; "바뀐 것 없음" when
the bytes are the same — then say so instead of claiming a new report).

No PNG is made and none is uploaded: one page is one artifact in the thread
and in the dashboard's artifact list (SSOT 2026-11-02, 2026-11-09). The one
exception is a user who explicitly asked for an image (`png로도`, "as an
image") — then render one (`render.mjs --input <html> --output <png>
--template <name>`) and also send it with `mcp__slack-mcp__send_media`.

If the slack-mcp tools are not available in this session (e.g., the skill
was invoked outside a Slack-mention context), skip the upload, print the
HTML's absolute path plus the served URL, and end the turn.

### 9. End the turn

One-line confirmation: `template used` (or `report`), `HTML path`, **served URL**. No
preamble. No follow-up question — the classifier resolves
ambiguity by falling through to `doc-kami-parchment`, and the user can
re-invoke with an explicit `--template=<name>` if they want a different
look.

### Batch mode — one page, many references

When the user wants the same content shown in many designs ("레퍼런스마다 하나씩 다
만들어서", every `omd-*` reference, a comparison set), do not write the pages by hand:
follow [`references/batch-mode.md`](./references/batch-mode.md).

## Anti-patterns

- Do **not** ask the user "which template?" — the classifier is the
  contract. Fall through to `doc-kami-parchment` if nothing scores.
- Do **not** substitute a driver for an unknown `design=` value, and do not
  run two visual owners on one page (impeccable + the `design` layer, or a
  toss theme recoloured by the generic engine palette).
- Do **not** invent missing data ("lorem ipsum", placeholder companies,
  fake metrics) to fill template sections. Leave them blank with `[—]`.
- Do **not** inline a 200-line Playwright script into the agent's response —
  call `renderer/render.mjs` instead.
- Do **not** `npm install` at request time. Treat `playwright` as a hard
  runtime dep; failing import → tell the user to rebuild the image.
- Do **not** upload the HTML as inline mrkdwn — Slack mangles `<style>` and
  long lines. Always `send_file`.
- Do **not** upload a PNG of the page unless the user asked for an image — the
  page is the artifact, and a second file doubles every entry in the dashboard's
  list. The pictures taken to look at a report (Step 0) stay with you.
- Do **not** loop on render failure. One retry on transient
  `networkidle`/`navigation` errors; if the second attempt fails, report
  the error and stop.
- Do **not** mix two templates into one HTML. If the input has two clearly
  different shapes, render twice and upload both.
- Do **not** decorate with stock-sticker motion — every Lottie animation
  needs a job (Step 3.7's table). More than 3 per page, hotlinked `.json`
  URLs, or off-palette colors are all slop.
- Do **not** hand the user a link you haven't `curl`-verified, and do not
  ship `localhost` as the primary link — it only resolves on the host.
- Do **not** point `SOMA_HTML_SERVE_ROOT` at a system temp directory, and do
  not "clean up" the serve root as part of a task — it is the artifact
  archive; pruning it is the user's call.

## Adding more templates

To add a template from the html-anything catalog, follow
[`references/adding-templates.md`](./references/adding-templates.md).

## References

- [`../using-human-readable/SKILL.md`](../using-human-readable/SKILL.md) — owns the
  order, the look and the look at the rendered page of every report (Step 0).
- [`../ui-ux/SKILL.md`](../ui-ux/SKILL.md) — the `ui-ux` skill, the **main
  design driver**. Step 3.4 runs its `--design-system` engine and applies its
  active named reference (default `openai`) as the visual North Star before
  generating HTML.
- [`../ui-ux/references/index.json`](../ui-ux/references/index.json) — the named
  design reference registry; the entry with `"default": true` is what Step 3.4
  applies when the user names no reference.
- [`../design/SKILL.md`](../design/SKILL.md) — the `design` skill. Step 3.5
  applies it *on top of* a reference driver as the anti-AI-slop discipline before
  generating HTML.
- [`../impeccable/SKILL.md`](../impeccable/SKILL.md) — the vendored Impeccable
  skill (pbakaus/impeccable, Apache-2.0, docs-only). Step 3.4 uses its html
  driver mode when `design=impeccable`.
- [`../toss-design/SKILL.md`](../toss-design/SKILL.md) — Toss TDS design skill
  with selectable themes `toss-blue` (its default) and `toss-black`; both are
  registered as ui-ux references that point at its theme files.
- [`../motion-design/references/motion-standards.md`](../motion-design/references/motion-standards.md)
  — the shared motion standards (easing curves, duration budgets, reduced-motion
  rules). Step 3.6 applies them to every authored CSS transition/animation.
- [`../apple-design/SKILL.md`](../apple-design/SKILL.md) — Apple's fluid-interface
  craft (vendored from emilkowalski/skills, MIT). Step 3.6 pulls its
  size-specific typography (§15) and translucent-material (§12) rules.
- [`../lottie/SKILL.md`](../lottie/SKILL.md) — the `lottie` skill
  (vendored from diffusionstudio/lottie). Step 3.7 consults it to author the
  inline motion layer.
- [`references/`](./references/) — read only when the step that names one applies:
  `omd-references.md`, `batch-mode.md`, `archive.md`, `adding-templates.md`.
- [`server/serve.mjs`](./server/serve.mjs) — local static web server CLI.
  Step 7 publishes the HTML and returns the access link.
- [`templates/index.json`](./templates/index.json) — template catalog with
  per-template viewport overrides.
- [`templates/skills/<name>/SKILL.md`](./templates/skills/) — vendored
  template specs from html-anything (Apache-2.0).
- [`renderer/render.mjs`](./renderer/render.mjs) — Playwright page check
  (`--check`, Step 5) and HTML → PNG (`--output`: when an image is asked for, or
  for your own look at a report in Step 0).
- [`LICENSES/NOTICE.md`](./LICENSES/NOTICE.md) — third-party attribution.
- [`__tests__/html-skill.test.ts`](./__tests__/html-skill.test.ts) — RED
  contract that pins the v1 surface (frontmatter, classifier templates,
  renderer presence, license attribution).
