# Color Palette

**This is the single source of truth for the colors of a diagram.** The component pairs below repeat the table in `SKILL.md` Step 2; to use another brand's colors, change both together.

---

## Canvas

| Property | Value |
|----------|-------|
| Canvas background | `#020617` (slate-950) |

---

## Component Colors (Semantic)

Colors encode meaning, not decoration. Each component type has one fill/stroke pair.

| Component | Fill | Stroke (border/text) |
|-----------|------|----------------------|
| Frontend | `#083344` | `#22d3ee` (cyan-400) |
| Backend | `#064e3b` | `#34d399` (emerald-400) |
| Database | `#4c1d95` | `#a78bfa` (violet-400) |
| AWS / Cloud | `#78350f` | `#fbbf24` (amber-400) |
| Security | `#881337` | `#fb7185` (rose-400) |
| Message Bus | `#7c2d12` | `#fb923c` (orange-400) |
| External | `#1e293b` | `#94a3b8` (slate-400) |

**Rule**: a dark fill with a lighter stroke, so both stand out from the canvas. A component that fits no row takes the pair of the row it behaves like; a queue for failed messages, for example, is drawn in the Security pair (rose).

---

## Text and Lines

| Element | Color |
|---------|-------|
| Title, section heading, free-floating label | `#e2e8f0` (slate-200); show rank by size, not by color |
| Text inside a shape | `#e2e8f0`, or the shape's own stroke color. Use `#e2e8f0` for small text in the Database, Security and Message Bus shapes: their stroke on their own fill is under 4.5:1 |
| Arrows | The stroke color of the source component |
| Structural lines (dividers, trees, timelines, region borders) | `#94a3b8` (slate-400) |
| Marker dots (fill + stroke) | The stroke color of the component they mark, else `#94a3b8` |

---

## Evidence Artifact Colors

Used for code snippets, data examples, and other concrete evidence inside technical diagrams.

| Artifact | Background | Text Color |
|----------|-----------|------------|
| Code snippet | `#1e293b` | Syntax-colored (language-appropriate) |
| JSON/data example | `#1e293b` | `#22c55e` (green) |
