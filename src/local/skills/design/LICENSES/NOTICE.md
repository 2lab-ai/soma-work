# Attribution

The `design` skill is a distilled, HTML-focused adaptation of
[`alchaincyf/huashu-design`](https://github.com/alchaincyf/huashu-design) (MIT License,
Copyright (c) 2026 alchaincyf). The license text is kept in
[`huashu-design-MIT.txt`](./huashu-design-MIT.txt). The upstream commit it was distilled
from was not recorded at import (2026-05-31).

## Local changes

- Only the design knowledge is here; the upstream video, speech and slide pipelines are not.
- `SKILL.md`: the skill decides, builds and explains instead of asking 5–10 questions and
  waiting for a confirmation. It asks once, when the purpose or the reader of the page is
  unknown. The automatic style selector is removed, because the `html` skill hands over a
  resolved design.
- `references/workflow.md` (the question-first procedure) is removed.
- `references/design-context.md` and `references/content-guidelines.md`: the steps that
  asked the user first or waited for a confirmation now look for the material, decide and
  state the reason.
