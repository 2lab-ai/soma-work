---
name: UIAskUserQuestion
description: "Use when the user must choose between options or answer a question before work can go on, and the answer should come back as a button click. Triggers: 'ask the user', '선택지 물어봐', 'UIAskUserQuestion'."
---

# UIAskUserQuestion — Structured User Choice

When your turn ends and you need the user to make a real decision, call the `ASK_USER_QUESTION` model-command with a `user_choice` or `user_choice_group` payload. Slack renders it as buttons + a `✏️ 직접 입력` (direct input) button that is **added automatically by the renderer** — the dashboard card offers the same free-text answer. Never put a "직접 입력" / "Other" option in your `choices`.

**A question, not a task.** When the user must *do* something (run a command, verify on a device) rather than decide, and the `user-action` MCP is available, hand it over with `mcp__user-action__instruct_user` (a short script + the machine it runs on) — never as a choice here.

**Every question has one shape (#917):** choice 1 = the recommended action, choices 2–3 (at most 4 in total) = alternative actions, and the host's direct input last. `ASK_USER_QUESTION` refuses fewer than 3 or more than 4 choices, and a `recommendedChoiceId` that is not the first choice; with no `recommendedChoiceId`, choice 1 is the recommended one. Waiting on the user without such a question is never allowed — a turn that stops for the user ends with this call.

## Pre-requisite: decision-gate

First, pass the decision through `decision-gate` §Core Rule.

- **It can be undone cheaply** → decide alone, do it and write it down. Do not use this skill. The number of lines does not matter.
- **It cannot be undone cheaply** (data in use, money, permissions or secrets, anything people outside see or rely on) → use this skill.
- **The user's intent is unclear**, and neither the request, the code nor the conversation settles it → use this skill to ask what they want.
- **Another skill asks for an approval by name** (the merge approval in `zworkflow:z` phase4 and `zworkflow:zcheck` Step 4, the scenario and scope confirmations below) → use this skill.

Asking about a decision you could have taken and undone costs the user attention and stops the work.

## Primary action

Call `mcp__model-command__run`:

```json
{
  "commandId": "ASK_USER_QUESTION",
  "params": {
    "payload": {
      "type": "user_choice",
      "question": "[medium ~50 lines] <question>",
      "context": "<current state · problem · impact · fix code · consult result>",
      "recommendedChoiceId": "1",
      "choices": [
        { "id": "1", "label": "Option A: <recommended action>", "description": "<trade-offs>" },
        { "id": "2", "label": "Option B: <alternative action>", "description": "<trade-offs>" },
        { "id": "3", "label": "Option C: <alternative action>", "description": "<trade-offs>" }
      ]
    }
  }
}
```

If multiple decisions are bundled, use `type: "user_choice_group"` + `choices: [{question, recommendedChoiceId, options:[...]}]` array.

### A decision that belongs to an admin

When the decision belongs to an admin, add `"audience": "admins"` to a `user_choice`. Examples: approving a request, a step that needs an admin's permission, a privileged action on a host.

- The question still goes to the thread.
- It also becomes a card on the dashboard's **관리자 승인** screen, which only admins see.
- An admin's answer there continues the session as an answer in the thread would. It is not held for the session owner, and the turn still runs as the owner.
- That turn's text ends with `(관리자 <@…>가 대시보드 관리자 승인에서 답함)`, naming the admin who decided.
- An answer without that line came from the thread, usually from the owner. When only an admin may decide, treat such an answer as not yet decided by an admin.
- Do not also ask the same thing in a plain thread message.
- Only a single `user_choice` takes `audience`.

## When `mcp__model-command__run` is missing

A turn may run without `mcp__model-command__run` (the model-command server failed to attach, or it is not offered in this context).

Do not stop or give up when the tool is missing. Write the same payload, without the `commandId` / `params` wrapper, as one fenced `json` block at the end of your reply, and end your turn:

```json
{
  "type": "user_choice",
  "question": "[small ~20 lines] <question>",
  "context": "<current state · what happens next>",
  "recommendedChoiceId": "1",
  "choices": [
    { "id": "1", "label": "<recommended action>", "description": "<trade-offs>" },
    { "id": "2", "label": "<alternative action>", "description": "<trade-offs>" },
    { "id": "3", "label": "<another alternative>", "description": "<trade-offs>" }
  ]
}
```

- The host reads the block as the thread's question. The card moves to waiting. The answer comes back as your next turn.
- Never ask in plain text instead. A plain-text question ends the turn as a finished result, and the card shows no question to answer.
- Several decisions at once: the same `user_choice_group` payload as on the Slack path. Use a top-level `question` and `choices: [{question, recommendedChoiceId, options:[...]}]`. The host numbers the questions itself (`q1`, `q2`, …). Do not hand-write `user_choices`: each of its questions needs an `id`, and without one the dashboard answers the form incorrectly, with no error. For example:

```json
{
  "type": "user_choice_group",
  "question": "[small ~20 lines] Two decisions before I continue",
  "choices": [
    { "question": "Which file name?", "recommendedChoiceId": "1",
      "options": [{ "id": "1", "label": "summary.txt" }, { "id": "2", "label": "SUMMARY.md" }, { "id": "3", "label": "notes/summary.md" }] },
    { "question": "Overwrite if it exists?", "recommendedChoiceId": "1",
      "options": [{ "id": "1", "label": "Keep and stop" }, { "id": "2", "label": "Overwrite" }, { "id": "3", "label": "Write next to it with a date suffix" }] }
  ]
}
```

- The question-writing rules below apply unchanged — including the shape (3–4 choices, the recommended one first). No gate runs on this path, so keep the shape and make the `context` self-contained yourself.

## Recommended option

Put the recommended option first and name it with the top-level `recommendedChoiceId` field (single choice) or per-question `recommendedChoiceId` (group). It must be the first option's `id` — any other option is refused; an id that matches no option is dropped and the first option becomes the recommended one.

- **Slack single-choice** renders the recommended option as a solo emphasized row (`style: 'primary'`) with a `⭐ Recommended — <label>` banner above and a divider between the recommended row and the other options.
- **Slack multi-form** styles it inline (reordered to the front of the buttons row with `style='primary'` + `⭐` prefix) so the 50-block per-message budget is preserved.
- **Legacy fallback**: if `recommendedChoiceId` is missing, the renderer scans option labels for a trailing `(Recommended · N/M)` (or plain `(Recommended)`) marker and treats that option as recommended. The marker is auto-stripped from the displayed label. **Prefer explicit `recommendedChoiceId` over the label suffix.**

> Fallback (tool unavailable): see "When `mcp__model-command__run` is missing" above. Write the payload alone, fenced, at the end of the reply. **In PR review context, plain text is strictly prohibited** — always use structured JSON or tool call.

## Decision lines (optional — most questions need none)

A question can carry up to three short lines that let the person answer from the card alone, without reading the
context or scrolling up the thread (#1073). Most questions need none. Add them only when the answer is holding up work,
or when a choice cannot be undone.

| Field | Type | Use it when | The card shows |
|---|---|---|---|
| `blockedWork` | string | the answer is holding up named work | `🚧 막힌 작업 — PR #42 merge` |
| `stakes` | string | something specific is at risk (data, money, a release) | `⚖️ 걸린 것 — 20k user rows` |
| `reversible` | boolean | it matters whether the choice can be undone | `⚠️ 되돌릴 수 없음` (prominent) or `↩️ 되돌릴 수 있음` |
| `reversibleWhy` | string | always with `reversible: false` | ` — a dropped column comes back only from backup` |

- Put them next to `question` (single choice) or inside each question of a `user_choice_group`.
- One line each. The host makes each a single line and cuts it at 160 characters.
- `reversible: false` without `reversibleWhy` gets a quality warning: say why the choice cannot be undone.
- Leave them out for ordinary questions (naming, wording, which of two equal approaches). A card where every question
  says "blocked" or "irreversible" teaches the person to ignore the lines.
- The lines are for the person only. The answer you get back is the same as without them (the choice id, or
  `question: id. label` per line for a group).
- A question with decision lines is never answered by one press on the dashboard card face: the person opens the card
  and sees the lines first.

```json
{
  "type": "user_choice",
  "question": "[medium ~50 lines] Drop the legacy_users table now?",
  "context": "The migration copied every row to users. Nothing reads legacy_users since PR #40.",
  "recommendedChoiceId": "1",
  "blockedWork": "PR #42 merge",
  "stakes": "20k user rows",
  "reversible": false,
  "reversibleWhy": "a dropped table comes back only from last night's backup",
  "choices": [
    { "id": "1", "label": "Keep it one more release, then drop", "description": "PR #42 merges without the drop" },
    { "id": "2", "label": "Drop it now", "description": "Rows written today are lost from the backup path" },
    { "id": "3", "label": "Rename it to legacy_users_old", "description": "Undoable; storage stays" }
  ]
}
```

## Question writing rules

1. **`[tier ~N lines]` prefix** — Every question shows the size of the change behind it. The tier comes from `decision-gate` §Sizing (tiny ~5 / small ~20 / medium ~50 / large ~100 / xlarge ~500). It says how big the change is, not whether to ask.
2. **One question = one decision** — Tightly scoped. Separate multiple decisions using `user_choice_group`.
3. **Self-contained `context`** — The user must be able to decide without scrolling up. Must include:
   - Current state (code snippets)
   - Problem/impact (performance? stability? data loss?)
   - Specific actions for each option (files, changes, workload)
   - Trade-offs for each option
   - The result of the one `zworkflow:trinity` consult, for a decision that cannot be undone (not for a question about intent)
4. **3-4 options** — 1 = the recommended action, the rest = alternatives (refused otherwise). Slack UI renders `1️⃣-4️⃣` buttons up to 4, then the host's `✏️ 직접 입력`. `multiSelect` not supported (single-select only).
5. **Recommended option first** — Set `recommendedChoiceId` to the id of the first option. (Legacy `(Recommended · N/M)` label suffix is still accepted as a fallback and is auto-stripped from display; prefer the explicit field.) N/M is the panel's vote count and should go into the `description` or `context` instead of the label.
6. **Actionable label** — Specific action that can be executed immediately upon selection. Meta options like "I'll think about it" are prohibited.
7. **Do not reference plan text in Claude Code native Plan mode (`ExitPlanMode`)** — The user cannot see the plan in the Plan mode UI, so plan approval there is `ExitPlanMode`'s responsibility, not this tool's.
   - *Outside Plan mode* — In custom controller skills like `zworkflow:z` (phase4 PR approval), `zworkflow:zcheck` (Step 4 PR approve), `zworkflow:ztrace` (Phase 0 scenario confirmation), `zworkflow:zexplore`, and `zworkflow:decision-gate` (a decision that cannot be undone), structured PR/scope/decision confirmation via this tool is the **correct** pattern. Use the pre-built templates below.
8. **Fallback default** — For a choice that can be undone, a line like "If no response, proceeding with Option A" at the end of `context` keeps the work moving (optional). Never write one for a decision that cannot be undone or for a merge approval: no answer is not a yes.

## When to use / not use

### USE this skill when:
- `decision-gate` §Core Rule says to ask: the decision cannot be undone cheaply, or the user's intent is unclear
- A migration or deletion of data in use, a permission or secret, a payment, a published API, a public release
- In PR review, a finding whose fix is on that list: ask **which approach to use for the fix**

### DO NOT use when:
- The decision can be undone → decide it, do it, and write the `decision-gate` decision log. Architecture, library choice and internal interfaces belong here
- Insufficient context → Read more code first and formulate implementation alternatives (in PR review context, **plain text is strictly prohibited**)
- Open-ended questions ("How can I help you?")
- Probing user intent with options that nothing in the request or the code suggests
- Requesting secrets/credentials to be shared in chat
- **Fix/Defer/Skip 3-choice questions like "Should we fix this? / Later / Don't fix"** — This is just a confirmation request, not a real decision. Fixing P1+ issues is self-evident. What you should ask is "**how** to fix it".

---

## Bad Examples

### BAD: Fix/Defer/Skip 3-choice (strictly prohibited)

```
→ Should we fix this issue in this PR? (fix_now / defer_to_followup / not_a_bug)
```

This is a simple confirmation, not a real decision. No implementation approach is offered. The correct question presents Option A vs Option B.

### BAD: Context-free question

```
question: "Found 2 P1 issues in PR #944. How should we handle them?"
choices:  [Proceed with fix, Delegate to PR author, Include P2 as well]
```

No tier, no code snippets, no problem description → User is forced to scroll up → Defeats the entire purpose of this UI.

---

## Good Example

```json
{
  "commandId": "ASK_USER_QUESTION",
  "params": {
    "payload": {
      "type": "user_choice",
      "question": "[small ~20 lines] 90일이 지난 주문 로그를 지우는 배치 — 지우는 방식을 정해 주세요",
      "context": "▸ Current (`src/jobs/order-log.ts:45`): `order_log` 표에 1,200만 행, 매일 4만 행씩 는다.\n▸ Why it cannot be undone: 지운 행은 백업 보관 기간(7일)이 지나면 되살릴 수 없다.\n▸ Trinity consult (3/3 Option A): 정산 분쟁이 90일 뒤에 들어온 적이 있어 바로 지우지 않는 쪽.",
      "recommendedChoiceId": "option_a",
      "stakes": "order_log 1,080만 행",
      "reversible": false,
      "reversibleWhy": "지운 행은 7일이 지나면 백업에도 없다",
      "choices": [
        {
          "id": "option_a",
          "label": "Option A: Archive to storage, then delete",
          "description": "행을 압축 파일로 옮긴 뒤 지운다 — 2 files, ~20 lines. 저장 비용이 조금 든다. (Consult 3/3.)"
        },
        {
          "id": "option_b",
          "label": "Option B: Delete directly",
          "description": "바로 지운다 — 1 file, ~8 lines. 가장 단순하고, 지운 뒤에는 볼 수 없다."
        },
        {
          "id": "option_c",
          "label": "Option C: Keep the rows, add an index",
          "description": "지우지 않고 조회만 빠르게 한다 — 1 migration. 표는 계속 커진다."
        }
      ]
    }
  }
}
```

## Caller templates

Each caller skill has a pre-built JSON template under [`templates/`](./templates/) that satisfies the question shape (3–4 choices, the recommended one first) and all six quality rules from `checkAskUserQuestionQuality` (options 2..4, `[tier]` prefix, context ≥ 80 chars, no forbidden meta labels, exactly one `(Recommended · N/M)` marker, non-empty question). Substitute the `{placeholders}` at call-site and call `mcp__model-command__run`.

| Caller | Template | Use case |
|--------|----------|----------|
| `zworkflow:z` phase4 | [z-phase4-pr-approval.json](./templates/z-phase4-pr-approval.json) | PR merge approval after `ztrace` briefing |
| `zworkflow:zcheck` Step 4 | [zcheck-pr-approve.json](./templates/zcheck-pr-approve.json) | PR approve with 4 RATE-scored options (+1 / −2 / −3 / −5) |
| `zworkflow:ztrace` Phase 0 | [ztrace-ambiguous-scenario.json](./templates/ztrace-ambiguous-scenario.json) | Scenario confirmation when user didn't provide a scenario list |
| `zworkflow:zexplore` | [zexplore-research-scope.json](./templates/zexplore-research-scope.json) | Research scope confirmation (narrow / as-is / broaden) |
| `zworkflow:decision-gate` · `zworkflow:z` phase1 | [decision-gate-irreversible.json](./templates/decision-gate-irreversible.json) | A decision that cannot be undone cheaply, or a plan step that is one |

The two merge-approval templates (`z-phase4-pr-approval`, `zcheck-pr-approve`) and `decision-gate-irreversible` carry decision lines — the answer holds up a merge or cannot be undone. The others do not: see [Decision lines](#decision-lines-optional--most-questions-need-none).

**`zworkflow:zwork` does not own its own template.** When `zwork` needs user input during implementation, it routes through `zworkflow:decision-gate`, which uses `decision-gate-irreversible.json`. This keeps the "when to ask the user" decision in one place and prevents `zwork` from short-circuiting the gate.

## Key Principles

1. **`decision-gate` first** — Do not use this skill for a decision you can take and undo.
2. **Self-contained** — Tier, code, problem, options and the consult result (when there was one) must all be included in `context`.
3. **Actionable Option A/B/C** — Selecting an option triggers immediate execution. No additional input required. The `✏️ 직접 입력` option is added automatically by the host (Slack and the dashboard).
4. **Start from a caller template** — Reference templates live under [`templates/`](./templates/). They pass both `validateModelCommandRunArgs` (hard gate) and `checkAskUserQuestionQuality` (soft gate, 0 warnings) — use them as starting points instead of hand-rolling payloads.
