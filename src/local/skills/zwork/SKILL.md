---
name: zwork
description: "Use when zworkflow:z has finished planning and implementation should start. Triggers: 'zwork'."
---

# zwork — Implementation

Receives a confirmed plan and task list from `zworkflow:z`. Executes implementation through subagents, turns the RED tests GREEN and creates a PR.

## Input

- Confirmed plan
- Task list (in the todo tool when the session has one, else the SSOT-TASK-TREE)
- **Tier** — from z phase0 (`zworkflow:decision-gate` §Sizing). It sets how much review the work gets, see below. No tier reached this session (a direct call, or a handoff without `## Tier`) → count it as xlarge: a missing review of a large change costs more than an extra one of a small change
- **Issue URL** — required for `using-epic-tasks` Case A / Case B (sub-issue of an epic)
- **Case A escape marker** — Case A escape 조건: `zworkflow:using-z` §Case A escape (3 conditions)를 단일 진실원으로 따른다 — 여기서 재정의하지 않는다 (tier / user demand / repo policy 게이트). Receiving sessions must re-verify against the `## Original Request Excerpt` and `## Repository Policy` fields in the `<z-handoff>` payload — the marker alone proves nothing.
- **Parent Epic URL** (optional) — present when this work is a sub-issue of an epic; carried forward for z phase5 Handoff #2

When invoked via session handoff from z phase1, the initial session prompt carries a `<z-handoff type="plan-to-work">` block (contract: `zworkflow:using-z` §Session Handoff Protocol → Handoff #1). z phase0 step 0.5 parses the block and registers the Task List — zwork reads Issue URL / Parent Epic from session-level SSOT set by phase0. If neither Issue URL nor Case A escape marker is present, zwork must not proceed to PR creation (see step 5 below).

## How much review

- **Below xlarge:** the RED→GREEN tests in this skill, then one review before merge. That review covers spec match, bugs and over-engineering in one pass. It runs in `zworkflow:zcheck` Step 2.5, and under `zworkflow:autoz` it is the Rule 8 gate. Nothing in between: each extra pass reads the same small diff again.
- **xlarge, an unknown tier, or a sub-issue of an epic:** also the steps marked **[xlarge/epic]** below. A large diff hides more than one pass can find, and its parts have to fit each other.

The tier is an estimate made before the code. `zworkflow:zcheck` Step 0 sizes the finished diff again and catches up on the review a low estimate skipped.

## Process

0. **SSOT restore (`zworkflow:using-ssot` Hook 3).** Read `## SSOT-LIST` and `## SSOT-TASK-TREE` from the `<z-handoff type="plan-to-work">` block (already parsed into session-level SSOT by z phase0 step 0.5). Emit a **one-line ack** at session start: `SSOT restored — N ssot-tasks, M still open` (no full re-render — phase0 already printed the tree on the producer side). When the two sections are missing, rebuild them from `## Original Request Excerpt`, `## Confirmed Plan` and `## Task List`, and print the rebuilt tree once. Re-render the full tree otherwise only if the user explicitly asks. Every subsequent RED test, every implementer dispatch, and the final PR body must trace back to one or more `ssot-task` IDs from this tree. If a drift instruction arrives mid-implementation, **do not mutate the tree locally** — bounce to the z controller (`zworkflow:using-ssot` Hook 2, plus `zworkflow:zreflect` when it was a correction) and resume from the regenerated tree.

1. Write RED tests covering all user scenarios (tag each with the `ssot-task` IDs it covers). Run them and confirm they fail. **If RED tests were already authored upstream** (autoz Analysis/RED intake, carried via the Handoff #1 `## Analysis Artifact` / `## Analysis Summary` / `## RED Mapping` fields) — reuse and extend them; do not re-author from scratch. RED authorship has one owner: the session that ran the intake. Link the carried analysis artifact in the PR body.

2. **[xlarge/epic]** Review RED-test coverage of the user scenarios via the `zworkflow:trinity` chain (trinity consensus → single-panelist fallback `astra-zhuge` → `grok-elon` → `fable-zhuge`). If coverage is incomplete, extend the tests and re-review — loop until the review passes.

3. Split the confirmed plan into independent implementer briefs (one per `ssot-task` where possible), each carrying the full task text, its RED tests, and the shared context needed to work in isolation.

4. **Per-task loop.** Start independent briefs in parallel, one `Agent` call each in a single message. Briefs that touch the same files run one after another.
   a. **Dispatch Implementer subagent** — include full task text + context + RED tests
      - If there are questions, answer them and re-dispatch
   b. **Run the task's tests yourself** — its RED tests are GREEN, and lint and type check pass. A subagent's report is not the evidence.
      - If fail, the implementer fixes and the tests run again
   c. **[xlarge/epic] Dispatch Spec compliance reviewer subagent** — verify implementation matches requirements
      - If fail, implementer fixes and re-reviews
   d. **[xlarge/epic] Dispatch Code quality reviewer subagent** — verify code quality (only after spec passes)
      - If fail, implementer fixes and re-reviews
   e. Mark the task complete in the todo tool, or in the tree
   - **Loop exit**: after 3 failed tries on one task, go to §When a loop is used up.

5. Create PR.
   - **중복 양보:** PR을 열기 전에 같은 변경을 담은 사람의 브랜치나 PR이 이미 있는지 본다. 이슈에 연결된 PR과 `gh pr list --state open --search "<issue number or key words>"`를 확인한다. 있으면 내 PR을 열지 않는다. 이미 열었다면 닫고, 그 PR을 가리키는 한 문장을 남긴다: `Closing in favour of #N, which makes the same change.` 같은 일을 두 번 리뷰하게 하지 않는다. 양보하면 6~8단계를 건너뛰고 `zworkflow:z`에 결과를 **yielded**(사람의 PR 링크 포함)로 돌려준다. 이 작업의 리뷰·approve·머지 파이프라인은 여기서 멈추고, 보고에는 그 PR 링크를 적는다. 그 사람의 PR에 `zworkflow:zcheck`를 돌리지 않고, 그 브랜치에 push하지 않는다.
   - **Precondition**: Issue URL must be present in session-level SSOT (Case A/B), **or** a validly qualified Case A escape marker must be set. Case A escape 조건: `zworkflow:using-z` §Case A escape (3 conditions)를 단일 진실원으로 따른다 — 여기서 재정의하지 않는다 (tier / user demand / repo policy 게이트, 재검증은 `## Original Request Excerpt` + `## Repository Policy` 대조). Missing or invalid → abort PR creation and return control to `zworkflow:z` phase1 with the reason. This prevents orphan PRs with no linked issue.
   - PR body MUST include `Closes #<issue>` for Case A/B, or an explicit `Case A escape (tier=tiny|small, no issue by policy)` note when the qualified escape marker is used. **Inline only** — body must be passed as inline content to `--body` (literal string or heredoc). Shell variable indirection (e.g. `--body "$VAR"`) is host-rejected because the static check cannot see the runtime value.
   - PR body MUST open with the `zworkflow:calldiff` call-flow report as its **first** section (`## Summary`), per `src/prompt/default.prompt` §On Pull Request Creation and `zworkflow:calldiff` §In a pull request body. Diff against the ref you pass to `--base`. The block is never omitted — the no-change / unavailable / no-source-files lines stand in for it. It never blocks PR creation.
   - PR body MUST include a `## SSOT-TASK-TREE coverage` section listing every `ssot-task` ID from the session tree with the artifact (commit / file / RED→GREEN) that satisfies it. **`ssot-task` layer only — `ssot-subtask` is volatile (`using-ssot` Invariant 4) and lives in commit messages, not in the PR body.**
   - *(Host-enforced via in-process SDK PreToolUse hook — `src/hooks/pr-issue-guard.ts` wired through `src/agent-runtime/policy/tool-policy.ts`. Bash `gh pr create`, `pr create` through `mcp__dev-tools__gh`, and the PR-create tool of a `github` MCP server (where one is configured) are all covered. This prompt rule remains as defense-in-depth.)*

6. **[xlarge/epic]** Invoke `stv:verify` — repeat until passing, at most 5 times; then go to §When a loop is used up. Without the `stv` plugin, check each `ssot-task` against its scenario trace yourself: is it met, and was anything added, dropped or built differently than asked?

7. **[xlarge/epic]** Invoke `zworkflow:review-pr`

8. RED→GREEN verification: every RED test from step 1 now passes, together with the full suite. Any test still red → return to step 4 for the owning `ssot-task`.

## When a loop is used up

Three failed tries on one task (step 4) or five failed runs of `stv:verify` (step 6): stop patching. The approach is wrong, not the wording.

1. **One other approach.** Take the choice through `zworkflow:decision-gate`: an approach that can be undone is yours to pick and record; only what its §Core Rule lists goes to the user. `zwork` owns no UIAskUserQuestion template, so the "when to ask" decision stays in one place. The new approach gets the same number of tries, once. Coming back from step 8 does not start the count again.
2. **Still failing → stop and report.** Return **failed** to `zworkflow:z` with the `ssot-task` concerned, the output that shows the failure, and both approaches with the reason each one failed. Tasks that passed stay committed on the branch.

A failed task or a failed `stv:verify` is never passed on. It is not marked complete, no PR is opened for it, and no `zcheck`, approval, merge or handoff follows. A PR that is already open stays open, with the failure in a comment.

## Exit

When every step has passed, hand off to `zworkflow:z`, which dispatches `zworkflow:zcheck` for the post-implementation gate. After **yielded** or **failed** it does not.
Do NOT handle CI polling, review comment resolution, or approve requests — that is `zworkflow:zcheck`'s responsibility.
