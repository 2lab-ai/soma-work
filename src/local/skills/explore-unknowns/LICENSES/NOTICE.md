# Third-party attribution — explore-unknowns

This skill is adapted from the `explore-unknowns` skill in
[dzhng/skills](https://github.com/dzhng/skills)
(`skills/engineering/explore-unknowns/`), licensed under the MIT License.

Vendored files:

- `references/stage-1-known-knowns.md`
- `references/stage-2-known-unknowns.md`
- `references/stage-3-unknown-knowns.md`
- `references/stage-4-unknown-unknowns.md`
- `references/stage-5-hand-over-the-map.md`
- `references/after-the-walk.md`

Local modifications: the `SKILL.md` body was adapted for the soma-work
zworkflow plugin (trigger phrasing, Korean trigger aliases) and extended with
an **Autonomous Mode** section so no-question pipelines (`zworkflow:autoz`) can
run the quadrant walk without user interaction, and with a **Default walk** that
decides what can be undone instead of asking at every stage; the upstream walk is
the **Interactive walk**. The vendored reference files are unmodified, apart from
one local note in `stage-2-known-unknowns.md` that says when its interview applies.

## MIT License (dzhng/skills)

Copyright (c) 2026 David Zhang

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

## Local changes

- 2026-11-12: the frontmatter `description` was rewritten to say only when to use the skill (zworkflow `skill-description` rule). What the skill does stays in the body.
