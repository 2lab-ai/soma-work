# NOTICE — ui-ux skill

The core of this skill (SKILL.md design intelligence, `scripts/`, and `data/`) is
vendored from the **UI/UX Pro Max** skill:

- Project: UI/UX Pro Max — `https://github.com/nextlevelbuilder/ui-ux-pro-max-skill`
- Version vendored: **2.6.2**
- Author: NextLevelBuilder
- License: **MIT** (see `LICENSE`)
- Homepage: https://uupm.cc

## Local modifications (soma-work)

- Renamed the skill `ui-ux-pro-max` → **`ui-ux`** and adjusted script paths to
  resolve from the skill's own folder.
- Added "Which design applies": the user's word, then the design the product already
  uses, then the default reference.
- Corrected the domain list to what `scripts/core.py` takes (`icons`, no `prompt`),
  removed the counts from the introduction, and held secondary text to 4.5:1 like the
  Quick Reference does (upstream's app checklist said 3:1).
- Moved Quick Reference §4–§10 to `guides/quick-reference.md` and the app-only rules
  with their checklist to `guides/app-ui.md`, so that `SKILL.md` can be read in one go.
  Removed the Python install instructions, the "When to Apply" lists and the worked
  example that repeated the workflow.
- Added the **Named Design References** capability: `references/<name>/design.md`
  files + `references/index.json`, applied by name from the `ui-ux` skill and
  authored by the companion **`ui-ux-reference`** skill.
- Shipped a default reference: `references/il-capo-production/design.md`.

The upstream data set (84 UI styles, 161 color palettes, font pairings, UX
guidelines, chart types, per-stack guidance) is unmodified.
