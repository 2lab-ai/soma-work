---
name: autoz
description: "Use when the user wants a task taken from instruction to approved, reviewed PR without being asked anything along the way. Triggers: 'autoz', '$autoz'."
---

# autoz — Autonomous z-pipeline

## Trigger

- Explicit: `$autoz`, `autoz`, or `autoz <issue-url|prompt>`.
- Implicit: any instruction or issue link paired with autoz semantics ("autoz this", "autoz로 처리해줘").

## Skill Tree

autoz orchestrates; it re-implements nothing. Every phase is owned by a skill in this tree:

```
autoz
├── zworkflow:using-ssot            — SSOT contract (Hooks 1–4); shared by the whole tree
├── zworkflow:explore-unknowns      — pre-RED unknowns map (Autonomous Mode only)
├── Analysis layer (pipeline step 5 + step 15)
│   ├── stv:trace               — code-based multi-tier behavior verification
│   ├── zworkflow:using-zwriting    — lossless structuring of the trace result (structure engine)
│   └── zworkflow:html              — HTML artifact rendering
│       ├── zworkflow:ui-ux (+ zworkflow:design / zworkflow:motion-design / zworkflow:apple-design)
│       │                       — design engine; `openai` named reference
│       └── zworkflow:lottie        — motion layer of the rendered page
├── zworkflow:using-z               — routing + session handoff protocol
│   └── zworkflow:z                 — controller (phase 0–5)
│       ├── stv:debug                 — phase0.1 bug branch
│       ├── stv:new-task              — phase1 planning
│       ├── zworkflow:decision-gate       — who decides, and how big the work is (phase0 step 5)
│       │   └── zworkflow:using-epic-tasks — Case A/B/C issue/epic routing
│       │       └── zworkflow:using-zwriting — layer discipline for artifact bodies
│       ├── zworkflow:zwork               — implementation (RED → subagent-driven GREEN → PR)
│       │   ├── stv:verify            — spec-compliance verification loop (xlarge or epic only)
│       │   └── zworkflow:review-pr       — PR review pass (xlarge or epic only): code-reviewer, reviewer, oracle-reviewer, specialists
│       ├── zworkflow:zcheck              — post-implementation gate (CI + review comments + coverage)
│       │   ├── zworkflow:simplify        — over-engineering pass on the diff (xlarge or epic only)
│       │   ├── zworkflow:github-pr       — token-efficient PR data fetch
│       │   └── zworkflow:ztrace          — scenario callstack trace (single pass, Hook 4)
│       ├── zworkflow:zreflect            — reflection after a correction or a repeated instruction (runs using-ssot Hook 2 first)
│       ├── zworkflow:UIAskUserQuestion   — interactive gates (SUPPRESSED under autoz, Rule 4)
│       └── zworkflow:es                  — terminal report (using-ssot Hook 4)
└── zworkflow:trinity chain (trinity panel → single-panelist fallback astra-zhuge → grok-elon → fable-zhuge) — decision consult + mandatory review gate
```

## Hard Rules

1. **SSOT contract.** Apply `zworkflow:using-ssot` at every lifecycle hook (Intake / Drift / Resume / Report), with two autoz overrides:
   - (a) **Never pause for user confirmation** at any hook. Output the tree, then proceed — the SSOT-TASK-TREE is a visible work plan, not a question.
   - (b) **Review-chain consult is bounded** by switching cost. Skip the consult only when the operation is trivial: Intake with `ssot-task` count == 1 and depth == 1, or a Drift diff that is `added`-only with ≤ 1 node. Otherwise run the `zworkflow:trinity` chain (trinity consensus → single-panelist fallback) and log the verdict/transcript reference in the PR body. A split consult follows the same terminal as Rule 8: adopt the union of panelists' MUST-FIX as constraints, re-run the consult once; a second split is a Hard Blocker. This trivial-skip covers **SSOT-shaping consults only** — it never exempts the Rule 8 review gate.

2. **Explore → Analysis → RED, in that order, before any implementation.**
   - **Explore.** Run `zworkflow:explore-unknowns` in Autonomous Mode on the SSOT-TASK-TREE scope. The four-quadrant unknowns map is a mandatory pre-RED artifact attached to the PR body. Never enter the interactive quadrant walk — no user questions; high-risk unknown-unknowns escalate to a trinity-chain consult, never to the user. The map always carries all four quadrants — a trivial tree (1 `ssot-task`, depth 1) may compress each quadrant to a line (including explicit `none` / `closed by <file>` entries); depth shrinks, quadrants never disappear.
   - **Analysis.** Run the Analysis Step (below). Its problem-analysis artifact must exist before RED begins.
   - **RED.** Reproduce the user's intent (or the issue's described behavior) as a failing test derived from the unknowns map + analysis. Bug → the test asserts the missing/broken behavior; feature → the test pins the new behavior. **Confirm RED is actually red** by running the test and reading the output. For pure doc/skill/config changes, the RED is the existence/format/lint command that fails before the artifact exists. Every RED test must map to one or more `ssot-task` IDs.

3. **No user questions — no exceptions.** Never call `ASK_USER_QUESTION` / `UIAskUserQuestion`; never end a turn waiting for clarification. A decision that can be undone you take and record in the PR body (`zworkflow:decision-gate` decision log). One its §Core Rule lists, or an intent that stays unclear, goes through Rule 1(b)'s trinity-chain consult, logged in the PR body.

4. **Drive the full zworkflow:using-z / zworkflow:z pipeline, with interactive gates suppressed.** Invoke `using-z` routing first, then `z`. Honor every phase boundary (CONTINUE_SESSION handoffs included). Do not skip `zcheck`, simplify, or reviewer steps the z flow defines at the current scope — except when zwork returns **yielded** (a person's PR already makes the change): then z phase3/phase4 and the Rule 8 gate do not run on that PR, and the terminal report names it. Because the z flow was written for interactive sessions, autoz replaces its user-facing gates:
   - z phase1 questions (a plan step that cannot be undone, an unclear intent) → resolved via the Rule 1(b) trinity-chain consult, logged in the PR body.
   - z phase4 / zcheck Step 4 approve question → does not fire. zcheck skips its own pre-merge review (Step 2.5) and returns its READY verdict without prompting; the Rule 8 review gate runs; then autoz executes the approve itself (Rule 5).
   - `zworkflow:decision-gate` user-ask branches (its §Core Rule) → trinity-chain consult instead of `UIAskUserQuestion`; the xxlarge HALT still halts (see Hard Blockers: oversized scope — report the decomposition proposal, never ask).
   Everything else in the z flow runs unmodified.

5. **PR approval via gh CLI.** After CI is green and the Rule 8 gate passes, read the PR head (`gh pr view <number> --json headRefOid`). It is the commit Rule 8 reviewed → `gh pr review <number> --approve --body "<short rationale, with that commit>"`. It moved → do not approve; go back to zcheck and the Rule 8 gate. Do not request user approval or paste an approve URL — execute it. Run `gh pr merge <number> --match-head-commit <the commit Rule 8 reviewed>` too unless repo policy (`.github/`, `CLAUDE.md`) forbids it. A head that moved meanwhile is refused: go back the same way.

6. **SSOT success proof, posted to the issue (after approve).** Render the `zworkflow:using-ssot` Hook 4 mapping — per `ssot-task`: SSOT quote → concrete artifact (PR / commit / file / test) → why the artifact satisfies the requirement — verified by the single ztrace pass Hook 4 mandates. An unmapped `ssot-task` means the run is NOT done; finish it, never write the proof around the gap. Post the proof as a comment on the source issue (`gh issue comment <n> --body-file proof.md`; bot-token 401 → the 5-retry protocol from Hard Blockers). No source issue → append the proof as the final PR-body section. The run is not finished until this evidence is posted.

7. **Terminal report only.** No mid-run progress check-ins — the only mid-run user-facing output is the SSOT-TASK-TREE (Hook 1/2) and the problem-analysis artifact. Render the terminal report via the `zworkflow:es` mode template, adding: PR URL + CI status + approve status + the Rule 6 evidence URL, review-chain verdict/round-log (or transcript) references for every autonomous decision with the tier that produced each, the Hook 4 ztrace result, the Rule 8 review verdict + tier, and the final ES report artifact (Analysis Step, artifact 2).

8. **Mandatory review gate (trinity chain, never empty).** Before `gh pr review --approve`, the final PR diff MUST receive a code review through the `zworkflow:trinity` fallback chain. Runs on **every** autoz run — "obvious", "trivial", and security must-fix changes included.
   - **Primary — `zworkflow:trinity`.** Send the full PR diff + SSOT-TASK-TREE + RED→GREEN evidence as a self-contained brief to the trinity panel, ask for spec match, bugs and over-engineering in one pass (`zworkflow:zcheck` Step 2.5 lists the questions; below xlarge this is the only review the diff gets), and require a unanimous verdict (concrete findings, or an explicit "no blocking findings"). Log the verdict + round log in the PR body, with the head commit (40 characters) the panel read: Rule 5 approves and merges only that one.
   - **Fallback — single panelist (automatic).** Panel cannot field 3 engines (llmux down, panel agents unavailable; 1 retry first) → emit `⚠️ TRINITY DEGRADED → fallback single-panelist(<agent>) — <reason>` and send the **exact same payload** to ONE panelist subagent (`Agent` tool), in fixed order `zworkflow:astra-zhuge` → `zworkflow:grok-elon` → `zworkflow:fable-zhuge` (advance only when the previous one is unusable after one retry: spawn failure, timeout, empty output). Treat its verdict as the review, logged in the PR body labelled `trinity-fallback (<agent>)`. This tier is automatic — no user question.
   - **Fast-fail on total absence.** Panel and all three single panelists failed → DO NOT approve/merge/deploy. Emit: `⚠️ REVIEW GATE UNAVAILABLE — auto-approve halted. <reason>`.
   - **Split terminal (panel valid but not unanimous after max rounds).** A split is NOT a fallback trigger — the panel stood. Treat the union of all panelists' P0/P1 (or untagged) MUST-FIX items as blocking findings (P2/P3 ones are fixed in the same batch or declined with a one-sentence reason), resolve them, and re-run the gate once; a second split is a Hard Blocker: stop and report the split axes (never ask, never approve on a split).
   - **Severity decides what blocks.** P0/P1 (or untagged) findings and MUST-FIX items are blocking; P2/P3 are not, even when listed as MUST-FIX. Resolve blocking findings (re-loop GREEN → zcheck → review) before approve. P2/P3 findings are settled in this PR too, in one batch: fix each one, or decline it with a one-sentence reason in the PR body. No follow-up issue. When that batch changes code, run the gate once more, because the diff that merges must be the diff the gate reviewed; P2/P3 findings of that run are declined with a reason, not fixed, so the loop ends. Once this gate has passed on the final diff with 0 P0/P1 and required checks are green, approve and merge (Rule 5).

## Analysis Step

Runs after Explore, before RED (pipeline step 5); its terminal counterpart runs at step 15. Purpose: verify how the system actually behaves — code-based, not assumed — and make the analysis visible before touching anything.

1. **Derive the tier surface from the project.** Identify every tier the scenario actually crosses. A chain like `backoffice UI → model → backoffice API → DB → game API → model → front → user` is an example, not a fixed list (예시일 뿐, 고정된 목록이 아니다) — reason from the actual codebase; the real project may have more or fewer tier surfaces. Derive the chain by reading entry points and call paths, never by template.
2. **Trace with `stv:trace`** (without the `stv` plugin, `zworkflow:ztrace` on the same tiers). Verify the behavior across the derived tiers at callstack depth, entry point to side effect. For every data store touched, name where the data is actually stored (table / collection / key — derived from code and schema; "the DB" is not an answer) with a concrete example record. The example is **synthesized from the schema or taken from fixtures/redacted samples — never fetched from a live store and never published with live values** (PII, tokens, production data).
3. **Structurize.** Run `zworkflow:using-zwriting` (its structure engine) on the trace result — the analysis must be a lossless hierarchy, not a narrative.
4. **Problem-analysis artifact (HTML, artifact 1 of 2).** Render the structured analysis via `zworkflow:html` (design driven by the `ui-ux` skill with the `openai` reference): the tier-surface chain, traced callstacks, data-store locations with real examples, and the problem definition. Ship it to the thread before implementation starts.
5. **Final ES report artifact (HTML, artifact 2 of 2)** — at the terminal report, whether solved or concluded unsolvable: render the full story starting high-level and descending into every low-level detail, embedding the initial problem analysis, the resolution (or why it cannot be resolved), and the QA checklist. Two artifacts total, always — problem analysis first, final ES report last.

**Carriage across session handoffs.** When the z flow crosses a session boundary (Handoff #1), three named payload fields carry the analysis (`zworkflow:using-z` payload spec): `## Analysis Artifact` (URL), `## Analysis Summary` (structured trace summary — the only handoff section besides `## RED Mapping` where callstack-level tokens are allowed), and `## RED Mapping` (RED test → `ssot-task` IDs). `## Pipeline Mode: autoz` rides alongside so the receiving session keeps the no-question contract. The receiving zwork session **reuses and extends** the carried RED tests instead of re-authoring them, and links the artifact in the PR body. RED authorship has one owner: the intake session that ran the Analysis Step.

**HA exemption.** The two HTML artifacts are standalone drill-down documents — they are exempt from `zworkflow:es` HA layer discipline (which governs the chat-rendered ES body only). The chat ES links to the final report artifact rather than inlining its low-level detail.

## Rationale — why the review gate is mandatory

> **2026-06-23, dev2 full outage.** Security must-fix work (incl. #5006) went through autoz without a codex review (codex quota exhausted) and deployed to dev2. Every service failed to boot; recovery took a rollback, a revert, and a monitored re-deploy. An **empty review gate during autonomous deploy is a live hazard** — the trinity chain fills the review (panel or the automatic single-panelist fallback — each tier logged in the PR body), or autoz stops. There is no fourth option.

## Hard Blockers (when stopping is allowed)

Stop and report — never silently fail — only when:

- Repo/branch literally cannot be accessed (auth, disk, network) **after** the 5-retry protocol: (a) different headers (Bearer↔token), (b) different tokens in env, (c) raw curl bypass, (d) alternative trigger paths (rerun the workflow, an empty commit, PR close+reopen), (e) a real fix attempt. Never a force push: it rewrites commits others may already have, and a rerun or an empty commit starts the same run. "Permission insufficient" alone never justifies delegating to the user.
- The user's intent is genuinely incoherent (mutually contradictory requirements). Present the review-chain's diagnosis as a SSOT-TASK-TREE that cannot be made acyclic, not an open-ended question.
- A drift instruction retracts already-merged work and the retraction is non-revertible (e.g. a destructive migration already ran in prod) — surface the irreversibility.
- Any REQUIRED trinity consult cannot be filled — every chain tier failed (trinity panel, then `astra-zhuge`, `grok-elon`, `fable-zhuge` as single panelists). This covers the Rule 1(b) nontrivial decision consult and the Rule 2 high-risk escalation exactly as it covers the Rule 8 review gate: identical failure semantics wherever the chain is required. Report with `⚠️ REVIEW GATE UNAVAILABLE — <which consult> halted. <reason>` — never proceed on an unfilled required consult, never ask.
- Any REQUIRED trinity consult split twice (Rule 1(b) decision consult or the Rule 8 review gate): a valid panel stayed non-unanimous after max rounds, the MUST-FIX union was adopted/resolved, and the one permitted re-run split again. Report the split axes per `zworkflow:trinity` §종결 — never ask, never proceed on a split.
- `zworkflow:zwork` returned **failed**: a task or `stv:verify` still fails after its loop and one other approach (`zworkflow:zwork` §When a loop is used up). Report it; a failed task is never approved or merged.
- **Oversized scope** — `zworkflow:decision-gate` judges the tree xxlarge (Case C). The interactive flow would ask for decomposition approval; autoz cannot ask, so it stops and reports the SSOT-TASK-TREE-based decomposition proposal (epic candidates + the `ssot-task` IDs each covers). The user relaunches per epic; autoz never starts an xxlarge tree on its own.

## Pipeline Order

1. **Hook 1 — Intake & tree.** Parse instruction / fetch link / build SSOT-LIST → SSOT-TASK-TREE → output to user → register in the todo tool when the session has one → review-chain validation (Rule 1b).
2. **Scope consult (trinity chain).** Align acceptance criteria per `ssot-task`. Save verdict/transcript reference.
3. **Workspace.** Clone / locate working tree. Create branch.
4. **Explore.** `zworkflow:explore-unknowns` Autonomous Mode per Rule 2 — unknowns map into the artifact trail (PR body `<details>`).
5. **Analysis.** Analysis Step 1–4: derive tier surface → `stv:trace` → `zworkflow:using-zwriting` structure engine → problem-analysis HTML artifact to the thread.
6. **RED.** Write RED test(s) from the unknowns map + analysis, tagged with `ssot-task` IDs. Run. Confirm RED.
7. **GREEN.** Implement until GREEN. Re-run target tests + full suite + lint + typecheck.
8. **Commit, push, open PR** — body carries scope notes, the SSOT-TASK-TREE (`ssot-subtask` layer collapsed in `<details>`), and the unknowns map (`<details>`).
9. **CI watch.** Iterate on red CI without asking — diagnose, fix, push.
10. **Self-review** with `zworkflow:zcheck`. Fix blocking findings.
11. **Drift check before approve.** New user message during 8–10 → run Hook 2 first, re-loop 6–10 as needed (refresh the step 4 map when drift widens scope).
12. **Review gate — trinity chain** (Rule 8).
13. **`gh pr review --approve`** once CI is green, zcheck is clean, and the gate is satisfied (Rule 5).
14. **SSOT success proof → issue** (Rule 6).
15. **Terminal report** (Rule 7) + final ES report HTML artifact (Analysis Step 5).

## What This Skill Does NOT Do

Beyond the Hard Rules above:

- Does not paraphrase the user's instruction when building SSOT — raw text only.
- Does not wipe-and-restart on drift — always diff at `ssot-task` granularity and resume.
- Does not shrink away the map, the Analysis, or RED for "obvious" changes — a trivial tree shrinks each artifact, it never removes one.
- Does not force-push to `main`, bypass branch protection, or skip git hooks (`--no-verify`, `--no-gpg-sign`) without explicit user authorization.
- Does not re-implement the z pipeline — it only enforces the autonomous, SSOT-first + analysis-first + RED-first, no-user-question contract on top of `zworkflow:using-z` / `zworkflow:z`.

## Relationship to Other Skills

The Skill Tree above shows structure; this table records the contracts that are not obvious from structure alone:

| Skill | Contract |
|---|---|
| `zworkflow:using-ssot` | autoz binds every Hook (1·2·3·4). Tree shape, drift diff, handoff payload, completion mapping all live there. |
| `zworkflow:explore-unknowns` | Autonomous Mode only (Rule 2). Interactive quadrant walk is forbidden inside autoz. |
| `stv:trace` / `zworkflow:using-zwriting` / `zworkflow:html` | Analysis Step engine — trace, structure, render. `zworkflow:html` applies the `ui-ux` skill (`openai` reference) as its design engine. |
| `zworkflow:z` | z phase0 reuses the SSOT-TASK-TREE autoz built — no rebuild. autoz never re-implements z phases. |
| `zworkflow:zcheck` | Runs before approve; blocking findings must be fixed first. Its persuasion step ties findings to `ssot-task` IDs. |
| `zworkflow:decision-gate` | z phase0 step 5 runs it for tier selection (tree shape is a tier signal). Its §Core Rule decides what autoz takes alone and what goes to the trinity consult. autoz itself never gates on user input. |
| `zworkflow:trinity` | Consult channel for would-be user questions + the Rule 8 review gate. Chain = trinity panel (`astra-zhuge` / `grok-elon` / `fable-zhuge`) → single-panelist fallback in that order; the tier that produced the verdict is logged in the PR body. |
| `astra-zhuge` / `grok-elon` / `fable-zhuge` (subagents) | The panel engines, reached directly via the `Agent` tool (`subagent_type: "zworkflow:<name>"`; frontmatter `model`: astra / grok / fable). Also the ordered single-panelist fallback when the panel cannot field 3 engines — verdict logged as `trinity-fallback (<agent>)`. |
