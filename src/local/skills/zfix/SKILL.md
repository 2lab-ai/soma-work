---
name: zfix
description: "Use when an implementation already exists but has gaps against what was asked. Triggers: 'zfix', '구현 빈틈 고쳐'."
---

# zfix — Gap-Driven z Execution

## What zfix Is (and Isn't)

**zfix is not a new workflow.** It is `zworkflow:z` with an added INTAKE step: scenario-trace the gap between user intent and existing implementation, emit a gap-spec issue, then hand off to the standard z pipeline.

- `$z {issue}` — no implementation exists yet.
- `$zfix {issue} {PR...}` — implementation exists but is broken / incomplete / unreachable / misaligned with intent.

Once the gap is detected and written as an issue, zfix is done. Planning, implementation, review, CI, approve — all of that stays in `zworkflow:z` / `zworkflow:zwork` / `zworkflow:zcheck`. If zfix re-implements any of those phases, it is wrong.

## Trigger

- User reports "it doesn't work" on a shipped PR.
- PR merged, but a scenario from the issue is not reachable end-to-end.
- Review finds dead code, unwired registry, missing entry-point hook.
- Explicit: `$zfix {issue-ref} {pr-ref...}` (PR list optional — infer from issue if omitted).

## Process

### Phase INTAKE — Gap Detection (zfix-specific)

1. **Build intent SSOT-TASK-TREE (`zworkflow:using-ssot` Hook 1).** Issue title + body + all user comments form the SSOT-LIST. Decompose into `ssot-task` nodes — one per user-facing scenario (happy path, edge case, error path, integration point). Output the tree.
2. **Build "implemented" tree.** PR body + full diff. For each `ssot-task` from step 1, identify which artifact in the implementation **claims** to cover it. "Function exists" is not evidence — record only artifacts you can trace.
3. **Compute gap = intent tree − implemented tree.** For every `ssot-task`:
   - Run `zworkflow:ztrace` from entry point to side-effect at callstack depth.
   - Classify against the trace result:
     - ✅ Works — full path verified, ztrace scenario passes
     - ⚠️ Partial — path exists but lacks validation / test / edge case
     - ❌ Blocked — path broken, code unreachable, or dead
4. **Gap is the set of `ssot-task` classified ⚠️ or ❌**. This set, not the diff line count, is the scope of the fix work.
5. **Emit gap spec via `stv:new-task`** (without the `stv` plugin, open the issue yourself with the same contents). The new issue contains:
   - The intent SSOT-TASK-TREE (verbatim from step 1)
   - Per-`ssot-task` classification table (✅ / ⚠️ / ❌)
   - For each ⚠️/❌: the exact failing gate + root cause
   - The coverage dimension that was missed (see Meta-Principle below)
   - The gap-set `ssot-task` IDs as the explicit work scope for the downstream `zworkflow:z` session

### Phase DISPATCH — Hand off to zworkflow:z

Input to `zworkflow:z` is the new gap-spec issue.

- Planning → `zworkflow:z` phase1
- Implementation → `zworkflow:zwork`
- Verification / CI / review resolution → `zworkflow:zcheck`
- Approve request → `zworkflow:zcheck`

zfix writes no code, runs no CI, resolves no review comments. It only detects the gap.

## Meta-Principle: End-to-End Trace Discipline

Gaps are not random. They cluster along **coverage dimensions** — places where a new concept must be registered in N layers but only lands in M < N. Scan for these during INTAKE, regardless of language or framework:

- **New enum / union member** → every `switch`, `if/else`, allowlist, schema enum, external tool descriptor must list it.
- **New registry / catalog entry** → every process that boots the app must register it (main, worker, separate MCP / sidecar processes, test harness).
- **New handler / command** → router + test + any LLM-facing prompt or schema.
- **New DI binding** → every site that constructs the container.
- **New entry-point argument / env var** → every launcher (CLI, docker, CI, dev script).

Missing any one of these makes the feature unreachable — the exact shape of "dead code that looks alive in review".

## Rules

- **Trace at callstack depth.** Reachability from the entry point is the only proof.
- **Do not build a parallel pipeline.** INTAKE only. Everything else is `zworkflow:z`.
- **Missing tests are gaps.** Untested reachable code is ⚠️ Partial.
- **Name the miss pattern.** After fixing, record which coverage dimension was missed — so the next feature does not repeat it.
- **If you are writing implementation details in zfix, stop.** Dispatch to `zworkflow:z`.
