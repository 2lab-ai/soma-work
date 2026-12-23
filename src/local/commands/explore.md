---
description: "Use when something must be found in this codebase: an implementation, a pattern, a code path."
argument-hint: "QUESTION"
allowed-tools:
  - Agent
  - Task
  - TaskOutput
  - Read
  - Grep
  - Glob
---

# /explore

Start the `explore` agent with the question and report its answer. The agent carries its own instructions.

```
Agent({
  subagent_type: "zworkflow:explore",
  description: "explore: <question slug>",
  prompt: "$ARGUMENTS" + "Repo root: <absolute path>"
})
```

If the agent fails after one retry (spawn error, engine error, empty output), run the exploration yourself with Read,
Grep and Glob instead of returning nothing. Open that answer with `explore-fallback (session model)` and the reason the
engine failed.
