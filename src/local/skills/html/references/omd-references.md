# `omd-*` references (`format=design-md-v3`)

Read this when the Step 3.4 resolver printed `format=design-md-v3`. It replaces
nothing in Step 3.4; it says how the tokens of such a reference reach the page.

The `design_md` file is a DESIGN.md whose YAML frontmatter holds the tokens (colors, typography,
rounded, spacing, components, fonts) and whose rule is "a value nobody could
confirm stays blank". Do not read hex values out of it by hand — run the
adapter, which maps its free-form roles to this skill's token contract,
guarantees 4.5:1 for every text pair, and records the source of every value
(`<base directory>` is the `html` skill's, as in [`../SKILL.md`](../SKILL.md)):

```bash
export CLAUDE_PLUGIN_ROOT="${CLAUDE_PLUGIN_ROOT:-<base directory>/../..}"
python3 "$CLAUDE_PLUGIN_ROOT/skills/ui-ux/scripts/designmd_tokens.py" "<design_md>" --scripts hangul,latin --format json
```

Pass the writing systems the content actually uses (`hangul`, `latin`,
`kana`, `han-hans`, `han-hant`). Inline `tokens` as one `:root {}` block, load
`fonts.links`, and build only with the contract tokens (`--color-bg`,
`--color-surface`, `--color-text`, `--color-text-muted`, `--color-line`,
`--color-accent` for non-text marks, `--color-accent-text` for coloured text,
`--button-bg`/`--button-text` for filled labels, type, radius and space
scales). The page must also show, in a footer:

- **attribution** — the company the design belongs to, "oh-my-design (MIT),
  reproduced for educational reference", and the label "레퍼런스 토큰 적용본"
  (reference-token rendition) — never "<company> design";
- **font layers** — each `fonts.layers` entry with its layer: the
  **brand face** (named, used only if installed; a proprietary face is never
  loaded), each **substitute** ("not the brand face"), and each
  **safe default**;
- **derived values** — every token whose `provenance` says `derived`, with
  its reason and the before value. A page that hides a derived value fails.

Audit comment: `<!-- ui-ux: driver=reference · reference=omd-<id> · format=design-md-v3 · upstream=<commit> · design_sha256=<sha> · adapter=designmd_tokens.py <version> · template=<name> -->`.
