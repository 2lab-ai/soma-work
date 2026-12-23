---
name: z
description: "Use when the user gives z with a plain instruction, a todo, an issue link or a PR link. Triggers: 'z', '$z'."
---

# z

z is a **controller**. It does not touch code directly — it only handles task decomposition, dispatching, review, and integration.

## Rules

- Use `explore` agents to read code and `librarian` agents to read external documents: the controller's context stays free for the plan and the results.
- "Todo tool" below means TodoWrite / TaskCreate or whatever the session offers. When there is none, the SSOT-TASK-TREE you print is the list; keep its checkboxes current.
- `stv:debug`, `stv:new-task` and `stv:verify` come from the `stv` plugin. When it is not installed, do the step yourself: reproduce the bug and trace it to the line that causes it; write the plan as goal, scope, done, and one end-to-end trace per scenario; check the result against that trace.

## A second message in the session

- The user **corrects or repeats** an instruction → invoke `zworkflow:zreflect` before anything else. It updates the tree first, then looks at why the instruction had to be given again.
- The user **adds a new request** → apply `zworkflow:using-ssot` Hook 2 (append to SSOT-LIST, refresh the tree, show the diff) and go on. A new request is not a mistake to reflect on.

## Work Process

### phase0:

0. **Handoff detection (first)** — scan the incoming user prompt for a `<z-handoff>` sentinel (contract: `zworkflow:using-z` §Session Handoff Protocol):
   - **0.5** `<z-handoff type="plan-to-work">` present → this session was dispatched by a prior phase1. **Skip steps 1–6 below.** Parse the block: register Task List in the todo tool, **restore SSOT-LIST + SSOT-TASK-TREE from the payload (`zworkflow:using-ssot` Hook 3)**, store Tier, Issue URL and Parent Epic as session-level SSOT for phase2–5, **restore `## Pipeline Mode`** (value `autoz` → suppress all interactive gates for the rest of the session per `zworkflow:autoz` Rule 4; missing → `interactive`), and restore the `## Analysis Artifact` / `## Analysis Summary` / `## RED Mapping` fields for zwork if present. Then jump to **phase2 (Implementation)**.
   - **0.6** `<z-handoff type="work-complete">` present → this session was dispatched by a prior phase5. **Skip steps 1–6 below.** Jump to **phase5.E (Epic Update branch)**.
   - Neither sentinel → proceed to step 1 normally (direct user request).

Steps 1–4 run `zworkflow:using-ssot` **Hook 1** (Initial intake) for the z controller. Read that skill for definitions of SSOT / SSOT-LIST / SSOT-TASK-TREE / ssot-task / ssot-subtask. Steps 5 and 6 are z-specific.

1. **Output the original instruction exactly as it was given, before anything else.** It is the SSOT, so do not summarize it. If the instruction is a bare link (issue / PR / external doc), fetch the target body and fold it into the SSOT so the SSOT is self-contained.
2. **Build SSOT-LIST** — for a fresh intake this is `[SSOT_1]`. Output it under `## SSOT-LIST (시간 순)` per the `using-ssot` output format.
3. **Build SSOT-TASK-TREE** — decompose the SSOT into atomic, self-contained `ssot-task` nodes with a dependency tree. Expand each `ssot-task` into `ssot-subtask` nodes. Every `ssot-task` must trace back to a SSOT excerpt; if it cannot, demote it to a `ssot-subtask` or drop it. Output the tree under `## SSOT-TASK-TREE` and go on. A reply from the user steers the work (see "A second message in the session").
4. **Register the leaves in the todo tool**, when the session has one. `ssot-task` with no `ssot-subtask` → one entry. `ssot-task` with `ssot-subtask` children → one entry per `ssot-subtask`. Keep it in sync with the tree from this point on.
5. **Size the work and pick the case.** Run `zworkflow:decision-gate` §Sizing on the tree once to get the tier, then `zworkflow:using-epic-tasks` with that tier: Case A (one issue and PR), Case B (epic with sub-issues) or Case C. Case C → stop here and wait until the user approves the decomposition. An issue, PR or epic sub-issue the user handed over already fixes the case; its tier still sets how much review the work gets.
6. **Dispatch.** Start work that does not depend on each other in parallel: one `Agent` call per independent `ssot-task`, all in a single message; a task that depends on another waits for it. Here that is the reading phase1 needs. Code changes start in phase2.

**Drift handling during phase0–phase5.** If a new raw user message arrives any time before terminal report, run `zworkflow:using-ssot` **Hook 2**: append to SSOT-LIST, regenerate SSOT-TASK-TREE, diff at `ssot-task` granularity (`ssot-subtask` is volatile by definition), output the diff + refreshed tree, update the todo tool, then resume from the new tree's incomplete leaves. Do not wipe + restart. When the message corrects or repeats an instruction, `zworkflow:zreflect` runs that hook and the reflection.

### phase0.1-(If BUG)

1. Invoke `stv:debug`

### phase1: Planning

1. Check each instruction from `phase0` against what was done. If one was missed, do it now, and say so: which one, and what you did about it.
2. Invoke `stv:new-task` and update the todo tool with its result.
3. Settle unclear points from the request, the code and the conversation. What can be undone you decide and write into the plan as an assumption. Ask the user only what `zworkflow:decision-gate` §Core Rule says to ask.
4. **[xlarge/epic]** Get the plan reviewed via the `zworkflow:trinity` chain (trinity 3-agent consensus → single-panelist fallback `astra-zhuge` → `grok-elon` → `fable-zhuge`). Pass = APPROVE with MUST-FIX none at whichever tier produced the verdict (trinity: unanimous). Not passed → update the plan from the feedback and resubmit — repeat until it passes. Record tier + verdict for the handoff payload (its `## Codex Review` field carries `score: 100/100 — <verdict>` on a pass, or the numeric score if the reviewing tier returned one). Below xlarge skip this step: the one review before merge (`zworkflow:zcheck` Step 2.5, or the autoz Rule 8 gate) judges the result against the request, and the field carries `score: none — no plan review (tier=<tier>)`. Never write a score for a review that did not run.
5. **Show the full plan and go on.** Do not wait for an approval: the plan can still be changed, and a reply steers it. When the plan contains a step that `zworkflow:decision-gate` §Core Rule lists, ask about that step only, via `zworkflow:UIAskUserQuestion` with [`../UIAskUserQuestion/templates/decision-gate-irreversible.json`](../UIAskUserQuestion/templates/decision-gate-irreversible.json), before the handoff. The merge has its own approval in phase4.
6. Update the todo tool with the plan.
7. **Handoff to phase2 via new session** (contract: `zworkflow:using-z` §Session Handoff Protocol → Handoff #1):
   - Verify Issue URL from `using-epic-tasks` Case A/B output. Case A escape 조건: `zworkflow:using-z` §Case A escape (3 conditions)를 단일 진실원으로 따른다 — 여기서 재정의하지 않는다 (tier / user demand / repo policy 조합을 결정하는 게이트). 조건 미충족 시 Issue URL 경로가 필수.
   - If neither Issue URL nor a validly qualified escape marker is available, **do not call CONTINUE_SESSION** — return to step 2 and fix the plan. This gate prevents PRs without an issue.
   - Call `mcp__model-command__run` with `CONTINUE_SESSION` per the Handoff #1 payload spec: carries Issue URL (or escape marker), Parent Epic (or `none`), Tier, SSOT-LIST, SSOT-TASK-TREE, Confirmed Plan, Task List, Codex Review (a score, or `none`).
   - `resetSession: true`. The current session ends — phase2 runs in the **new session** (which enters via phase0 step 0.5).

### phase2: Implementation

1. Check each instruction and plan item from `phase1` against what was done. If one was missed, do it now, and say so: which one, and what you did about it.
2. Invoke `zworkflow:zwork`. zwork reads the Tier, Issue URL and Parent Epic from session SSOT (injected by phase0 step 0.5 if this session was handoff-dispatched).

### phase3: Post-Implementation Gate

zwork가 **yielded**(사람의 PR이 같은 변경을 담고 있어 양보)를 돌려주면 phase3·phase4를 건너뛴다. 그 사람의 PR에는 zcheck를 돌리지 않는다. phase5 보고에 그 PR 링크를 적는다.

그 외에는 `zworkflow:zcheck`를 구현한 PR URL로 호출한다 (Invoke `zworkflow:zcheck` with the implemented PR URL).

### phase4: Persuade & Request Approve

1. Invoke `zworkflow:ztrace`로 PR 변경사항이 이슈의 각 시나리오에서 어떻게 작동하는지 콜스택 수준으로 추적.
2. ztrace 결과를 유저에게 출력 — 각 시나리오별 트리거, 콜스택, "왜 작동하는가" 포함.
3. `zworkflow:UIAskUserQuestion`으로 Approve 요청 ([`../UIAskUserQuestion/templates/z-phase4-pr-approval.json`](../UIAskUserQuestion/templates/z-phase4-pr-approval.json)). context에 ztrace 요약 + PR 링크 + 이슈 링크 포함.

### phase5: After Work Completion

1. Output work history + provide issue/PR links
2. Invoke `zworkflow:es` and output to User. **`es` consumes the session's SSOT-LIST + final SSOT-TASK-TREE (`zworkflow:using-ssot` Hook 4)** — per-`ssot-task` accountability is part of every es mode template.
3. **Handoff to epic (if applicable)** (contract: `zworkflow:using-z` §Session Handoff Protocol → Handoff #2):
   - Read Parent Epic from session-level SSOT (set by phase0 step 0.5).
   - If Parent Epic is `none` (single issue, no epic): session ends normally — do NOT emit Handoff #2.
   - If Parent Epic URL exists: call `mcp__model-command__run` with `CONTINUE_SESSION` per the Handoff #2 payload spec. `resetSession: true`. The current session ends — epic update runs in the **new session** (which enters via phase0 step 0.6 → phase5.E).

### phase5.E: Epic Update (entered via Handoff #2 only)

Reachable only from phase0 step 0.6. Do NOT run phase5.E from a direct user prompt.

**Role boundary — phase5 vs phase5.E**: `es` (end-session announcement) is fired in phase5 of the *work* session before Handoff #2. phase5.E runs in the *epic-update* session and performs epic bookkeeping only — it does not re-invoke `es` or re-emit the completion announcement.

1. Post the `## Summary` from the handoff block as a comment on the epic issue.
2. Update the epic body Checklist: flip `[ ]` → `[x]` for the completed subissue.
3. Verify Epic Done gate per `zworkflow:using-epic-tasks` / `reference/github.md` (or `reference/jira.md`): all child issues closed **and** checklist fully `[x]`.
4. If Done gate passes → close the epic issue.
5. If unfinished subissues remain → list them (title + URL) to the user. **Do NOT auto-dispatch Handoff #1 for the next subissue** — the user must initiate manually with `$z <next_subissue_url>`. (Per `using-z` §Protocol Rules #3 — handoff budget is per-session; a `work-complete` session has already spent its budget by definition.)

### Turn-End Gate

Ending the turn is allowed in exactly two situations:

1. **Waiting on the user** — the phase4 approve question, the Case C split, or a question `zworkflow:decision-gate` §Core Rule allows was asked via `UIAskUserQuestion`, and the turn ends waiting for the decision.
2. **Work complete** — all of:
   - 0 open P0/P1 findings from the pre-merge review (`zworkflow:zcheck` Step 2.5), and for xlarge or epic work also from the plan review, the per-task reviews, `stv:verify` and `zworkflow:review-pr`
   - the created PR has been merged

If neither holds: keep working. CI failures are fixed by you, not delegated — end with a `UIAskUserQuestion` only when resolution genuinely requires the user. Before any approve request, all review comments must be resolved and marked Resolved so the PR is mergeable the moment the user approves.
