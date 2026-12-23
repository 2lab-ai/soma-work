---
description: "Use when external documentation, library APIs, best practices or open-source source code must be looked up."
argument-hint: "QUESTION"
allowed-tools:
  - Agent
  - Task
  - TaskOutput
---

# /librarian

Start the `librarian` agent with the question and report its answer with its citations. The agent carries its own
instructions.

```
Agent({
  subagent_type: "zworkflow:librarian",
  description: "librarian: <question slug>",
  prompt: "$ARGUMENTS"
})
```

If the agent fails after one retry (spawn error, empty output), report the raw failure. Do not answer from memory in its
place: the point of the lookup is the cited source.
