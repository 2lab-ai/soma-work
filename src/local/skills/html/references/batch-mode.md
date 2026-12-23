# Batch mode — one page, many references

The steps named here are those of [`../SKILL.md`](../SKILL.md); `<base directory>` and
`<dir>` mean the same as there.

Use this when the user wants the same content shown in many designs ("레퍼런스마다
하나씩 다 만들어서", every `omd-*` reference, a comparison set). Writing hundreds of
pages by hand is not possible and would not be comparable; batch mode keeps the
content fixed and changes only the design tokens, through the same resolver
and adapter a single run uses.

1. **Author the page once** with Steps 1–4 against the design-md-v3 token
   contract ([`omd-references.md`](./omd-references.md)): every colour, font, size,
   radius and space comes from a contract token, never a raw value. Put four
   slots in it: `<!--__AUDIT__-->` (first line), `<!--__FONT_LINKS__-->` (in
   `<head>`), `/*__TOKENS__*/` (first thing in `<style>`) and
   `<!--__ATTRIBUTION__-->` (before `</body>`). Small text (badges, chips, table
   labels) uses `--color-accent-text` or `--button-text` on `--button-bg` —
   never `--color-accent` as a text colour.
2. **Render every reference:**
   ```bash
   export CLAUDE_PLUGIN_ROOT="${CLAUDE_PLUGIN_ROOT:-<base directory>/../..}"
   python3 "$CLAUDE_PLUGIN_ROOT/skills/html/renderer/batch.py" --page "<dir>/page.html" --refs 'omd-*' --out "<dir>/batch" --scripts hangul,latin
   ```
   `--refs` takes `omd-*` or a comma list. Each page gets the Step 3.4 audit
   comment (reference, upstream commit, `design_sha256`, `content_sha256`,
   adapter version), the adapter's tokens and font links, and the footer
   (attribution as "레퍼런스 토큰 적용본", font layers, every derived value).
   An unknown name stops the batch; nothing is skipped.
3. **Gate it:**
   ```bash
   export CLAUDE_PLUGIN_ROOT="${CLAUDE_PLUGIN_ROOT:-<base directory>/../..}"
   node "$CLAUDE_PLUGIN_ROOT/skills/html/renderer/batch-qa.mjs" "<dir>/batch"
   python3 "$CLAUDE_PLUGIN_ROOT/skills/html/renderer/batch.py" --index-only --out "<dir>/batch"
   ```
   `batch-qa.mjs` exits non-zero on a missing or extra page, a console or load
   error, changed `<main>` text, horizontal overflow at 1440 or 390 px, any text
   below its WCAG contrast, Korean drawn without a Hangul face, or a dead
   anchor. Fix the page or the adapter and re-run; never deliver while it fails.
   The rebuilt `index.html` is the result list, with each page's QA status —
   failed pages stay in the list, marked, and the run is not done.
4. **Deliver** the HTML pages and `index.html` (publish the directory's files
   with Step 7, or zip them). Say how many passed out of how many.
