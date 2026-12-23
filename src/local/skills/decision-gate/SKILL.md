---
name: decision-gate
description: "Use when a decision has to be made and it is unclear whether to decide alone, ask the user, or stop and split the work. Also when an implementation request must be sized before using-epic-tasks. Triggers: 'decision-gate', '판단 게이트'."
---

# Decision Gate — decide alone, or ask

Two questions, answered separately: **who decides** (§Core Rule) and **how big is the work** (§Sizing). Size never decides
who decides: a wide refactor on a branch is undone with one revert, while a one-line change to a retention setting can
lose data for good.

## Core Rule

Ask the user only when the decision cannot be undone cheaply:

- it deletes, rewrites or changes the meaning of stored data that is already in use;
- it spends or moves money;
- it changes permissions, security or secrets;
- people outside will see or rely on it once it is out: a message sent, a public release or production deploy, a published
  API or wire contract that others already use.

Also ask when the user's intent itself is unclear and neither the request, the code nor the earlier conversation settles
it. That is a question about what they want, not a request for permission.

Everything else is decided, done and written down: names, file layout, styling, error text, internal interfaces, library
choice, a schema on a branch that nobody runs yet.

A step the user already named in the instruction is decided. Do it; do not ask for it a second time. This does not replace
an approval another skill asks for by name, such as the merge approval in `zworkflow:z` phase4 or a deploy confirmation.

When no user is available (an unattended run such as `zworkflow:autoz`), an irreversible decision goes to the `zworkflow:trinity`
consult. It is never silently taken.

## Decision Algorithm

```
for each decision:
  1. Is it on the Core Rule list?
       yes, a user is available → one `zworkflow:trinity` consult on the options, then ask with UIAskUserQuestion
                                  (template ../UIAskUserQuestion/templates/decision-gate-irreversible.json)
       yes, no user available   → the `zworkflow:trinity` consult decides; log verdict and tier
  2. Is the intent unclear after reading the request, the code and the conversation?
       yes, a user is available → ask with UIAskUserQuestion: the readings you found are the choices.
                                  No consult: a panel cannot know what the user wants
       yes, no user available   → the `zworkflow:trinity` consult picks the reading; log it as an assumption
  3. Otherwise → decide alone, do it, write the decision log below
```

The consult is one `zworkflow:trinity` run (its own fallback order applies). Do not add another reviewer or a vote on top of
it: the panel already is three engines.

### Decision log (decided alone)

Put it where the work is recorded: the PR body, the issue, or the report.

```markdown
### Auto-Decision: [Title]
- **Decision**: [Chosen option]
- **Undo**: [How it is undone — revert the commit, rename, drop the branch]
- **Rationale**: [Why this direction, 1-2 lines]
```

### Question (asked of the user)

1. **`[tier ~N lines]` prefix** — the size of the change behind the choice; the host's question check expects it
2. **Current state** — include code snippets
3. **Why it cannot be undone** — what is lost, who sees it, what it costs. For an unclear intent: which readings are open
   and what each would produce
4. **Specific actions for each option** — which files, what changes, workload
5. **Trade-offs** — pros, cons, risks
6. **Consult result** — the panel's verdict and recommendation (irreversible decisions only)

```
"[small ~20 lines] Shorten log retention from 90 to 30 days — older rows are deleted for good"
"[large ~100 lines] Rename a field in the public API — existing clients break without a second version"
```

## Sizing

Estimate how many lines the work changes. Size decides two things: how the work is split, and how much review it gets.
The estimate is made before the code, so `zworkflow:zcheck` sizes the finished diff again. That second size sets the review
only; the split stays. For the review, an unknown size counts as xlarge.

| Tier   | Lines  | Examples                              | Split (`using-epic-tasks`) | Review |
|--------|--------|---------------------------------------|---|---|
| tiny   | ~5     | Config values, constants, string literals | Case A | RED→GREEN, then one review before merge |
| small  | ~20    | Single function, single file, local refactor | Case A | same |
| medium | ~50    | Multiple files, interface changes      | Case A | same |
| large  | ~100   | Cross-cutting concerns, schema migrations | Case A | same |
| xlarge | ~500   | Architecture transitions, framework replacements | Case B | adds the plan review (`zworkflow:z` phase1), the RED-coverage consult, the per-task reviewers, `stv:verify` and `zworkflow:review-pr` (`zworkflow:zwork`) |
| xxlarge | ~1000+ | Multi-epic programs, entire subsystem rewrites | Case C: stop and split first | — |

Work inside an epic gets the xlarge review whatever the size of the single sub-issue, because the parts have to fit.

### Stop and split (xxlarge)

- Do not start it as a single work unit: one session cannot design it with a consistent context.
- Propose a decomposition into N epics (each ≤ xlarge) from the SSOT-TASK-TREE, and have `zworkflow:trinity` review it once.
- Ask the user to approve the decomposition: which epics exist, and in what order, is their call.
- On approval, hand each epic to `using-epic-tasks` Case B in its own session.
- Create no epic, issue or PR before the approval.

### SSOT-TASK-TREE shape as a tier signal

When line-count estimation is hard, the **shape** of the SSOT-TASK-TREE produced by `zworkflow:using-ssot` Hook 1 is a leading indicator. The tier table above does not stand alone — combine the line-count guess with these shape signals.

| Shape signal | Interpretation |
|---|---|
| `ssot-task` count ≤ 2, depth ≤ 1, no cross-task dependency | tiny / small candidate. |
| `ssot-task` count 3–4, depth ≤ 2, ≤ 1 cross-task dependency | medium candidate. |
| `ssot-task` count 5–7, depth ≤ 2, multiple cross-task dependencies | large / xlarge — strong signal for Case B (epic + sub-issues). |
| `ssot-task` count ≥ 8 **OR** depth ≥ 3 **OR** an `ssot-task` has > 2 incoming dependencies | xxlarge / Case C — stop and split. The tree is the proposed decomposition. |
| Any `ssot-task` cannot be traced to a single SSOT excerpt | The decomposition is wrong, not the tier — return to Hook 1 and re-decompose before judging tier. |

Use these signals in addition to (not instead of) the line-count heuristic. If line-count says `medium` but tree shape says `xlarge`, default up — large/xlarge work pretending to be medium is the more expensive mistake.

## Who Decides, by Category

| Category | Who | Why |
|----------|-----|-----|
| Variable, function and file names, file layout | you | Renamed with a tool |
| UI styling, error text, config values on a branch | you | One edit |
| Implementation approach, internal interface, shared type | you | Nobody outside the repository depends on it |
| Library or architecture pattern inside the repository | you | A revert or a follow-up change undoes it; log the reason |
| New schema on a branch nobody runs | you | No stored data depends on it yet |
| Migration, deletion or new meaning of data in use | user | The old value or meaning is gone |
| Permissions, security approach, secrets | user | A mistake is exposed before it is undone |
| Purchase, paid plan, payment | user | The money is spent |
| Published API or wire contract others already use | user | Others break when it changes |
| Production deploy, public release, message to others | user | It has been seen or relied on once it is out |

## When to Use

This skill is not called directly — it is referenced whenever a decision is needed:

- `zworkflow:z` phase0 — size the request once (§Sizing) and pass the tier to `using-epic-tasks`
- `zworkflow:zcheck` Step 0 — size the real diff (§Sizing table) to set the review
- `UIAskUserQuestion` — pass through §Core Rule before creating a question for the user
- `stv:new-task` — while resolving ambiguity
- Code review and general work — while choosing an implementation approach

## Never

- Take a decision from the Core Rule list without the user, or without the consult when no user is available
- Ask the user about something you can undo
- Ask the user without the tier prefix and the reason it cannot be undone
- Proceed with xxlarge work as a single unit — split it into xlarge-or-smaller epics first
