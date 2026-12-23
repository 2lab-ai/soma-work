---
description: "Use when an architecture decision, a design choice or a failure analysis needs a deep second opinion."
argument-hint: "QUESTION"
allowed-tools:
  - Agent
  - Task
  - Skill
  - TaskOutput
  - Read
  - Grep
  - Glob
  - AskUserQuestion
---

# /oracle — strategic technical advisor

Question: $ARGUMENTS

**Primary — `zworkflow:trinity`.** Run the 3-agent consensus panel (`astra-zhuge` / `grok-elon` / `fable-zhuge`) on the
question. Fall through to one panelist only when the panel cannot field 3 engines, and say so:
`⚠️ TRINITY DEGRADED → fallback single-panelist(<agent>) — <reason>`.

**Fallback — one panelist.** Send the question to one agent, in the fixed order `astra-zhuge` → `grok-elon` →
`fable-zhuge`. Go to the next only when the previous one is unusable after one retry (spawn failure, timeout, empty
output). Label the verdict `trinity-fallback (<agent>)`. The panel agents carry their own instructions.

```
Agent({
  subagent_type: "zworkflow:astra-zhuge",      // → "zworkflow:grok-elon" → "zworkflow:fable-zhuge"
  description: "oracle consult",
  prompt: "$ARGUMENTS" + "Working path: <absolute repo root>"
})
```

**All three unavailable.** Report the raw failures and stop. Do not answer the consult yourself under a fallback label:
that would forge the audit tier.
