import SomaVerify.ToolPolicy.ProofsSsh

/-!
# Proofs of phase 9: the dev-tools gh tool at step 1b, and at step 6

Proved for `evaluateToolPolicyGh`, for every input: every tool name, tool input, mode, admin flag,
abort and handoff state, native write boundary value, plan check value, incident context, and every
combination of primitive values.

* The arm fires exactly on a call of the dev-tools gh tool whose argv the classifier refuses
  (`devToolsGhGuard_eq_none_iff`); the classifier is consulted for that tool only (`ghArgvCall_iff`).
* A refused argv is denied with the reason `devops-secret: <reason>` and the message
  `Blocked: <reason>`, whatever the mode, the admin flag, the abort and handoff state, the boundary,
  the plan check and the incident context (`devToolsGh_refused_denied`).
* The earlier step 1b never fires for the tool (`devopsGuardFor_devToolsGh`), so where the TS puts
  the arm inside `checkDevopsSecretForTool` and the model puts it before `evaluateToolPolicySsh`'s
  step 1b, nothing differs.
* A handoff session's PR create the PR-issue precondition blocks is denied whatever else holds
  (`devToolsGh_unlinked_pr_denied`), and with the precondition's reason and message when no earlier
  step denied it (`devToolsGh_unlinked_pr_reason`): no mode, admin flag, plan check or incident
  allow-list lets it through, as for the other two PR-creating tools.
* Wherever the arm and step 6 are silent — every other tool, and an argv the classifier allows
  without a handoff or with a precondition that passes — the result is `evaluateToolPolicySsh`'s, the
  function every earlier theorem is about (`evaluateToolPolicyGh_of_silent`,
  `evaluateToolPolicyGh_of_other_tool`, `evaluateToolPolicyGh_of_allowed`).
-/

namespace SomaVerify.ToolPolicy

/-- The classifier is consulted exactly for the dev-tools gh tool. -/
theorem ghArgvCall_iff (i : Input) : ghArgvCall i = true ↔ i.toolName = devToolsGhTool := by
  simp [ghArgvCall]

/-- The arm fires exactly on the dev-tools gh tool with a refused argv. -/
theorem devToolsGhGuard_eq_none_iff (i : Input) :
    devToolsGhGuard i = none ↔ (i.toolName = devToolsGhTool → i.prims.ghArgv = none) := by
  unfold devToolsGhGuard
  by_cases ht : i.toolName = devToolsGhTool
  · cases hg : i.prims.ghArgv <;> simp [ht]
  · simp [ht]

/-- Step 1, the abort guard, stops Bash only: it never decides a dev-tools gh call. -/
theorem abortGuard_devToolsGh {i : Input} (ht : i.toolName = devToolsGhTool) : abortGuard i = none := by
  simp [abortGuard, ht, devToolsGhTool]

/-- The earlier step 1b is silent for the dev-tools gh tool: it is not one of `devopsTools`. -/
theorem devopsGuardFor_devToolsGh {i : Input} (ht : i.toolName = devToolsGhTool) :
    devopsGuardFor i = none := by
  simp [devopsGuardFor, checkDevopsSecretForTool, ht, devToolsGhTool]

/-- A refused argv is denied with the classifier's reason, in every mode, for admins and non-admins,
with or without abort, handoff, boundary, plan check and incident context. -/
theorem devToolsGh_refused_denied {nw plan : Option (Option String)} {inc : Option IncidentReadOnly}
    {i : Input} {reason : String} (ht : i.toolName = devToolsGhTool) (hr : i.prims.ghArgv = some reason) :
    evaluateToolPolicyGh nw plan inc i =
      { decision := .deny, reason := "devops-secret: " ++ reason,
        denyMessage := some ("Blocked: " ++ reason) } := by
  simp [evaluateToolPolicyGh, abortGuard_devToolsGh ht, devToolsGhGuard, ht, hr, devToolsGhDenyMessage]

/-- Steps 3 to 4 for the dev-tools gh tool are the MCP grant check alone: it is no Bash, no reader
and no native writer. -/
theorem adminExemptGuardsWith_devToolsGh {nw : Option (Option String)} {inc : Option IncidentReadOnly}
    {i : Input} (ht : i.toolName = devToolsGhTool) :
    adminExemptGuardsWith nw inc i =
      if i.isAdmin = false ∨ inc.isSome = true then mcpCheck i else none := by
  have h1 : sshCheck i = none := by simp [sshCheck, ht, devToolsGhTool]
  have h2 : sensitiveCheck i = none := by
    simp [sensitiveCheck, checkSensitiveForTool, ht, devToolsGhTool]
  have h3 : nativeWriteCheck nw i = none := by
    cases nw with
    | none => rfl
    | some v => cases v <;> simp [nativeWriteCheck, ht, devToolsGhTool, nativeWriteTools]
  simp [adminExemptGuardsWith, h1, h2, h3]

/-- Step 6 is silent for every other tool. -/
theorem devToolsGhPrGuard_of_other_tool {nw : Option (Option String)} {inc : Option IncidentReadOnly}
    {i : Input} (ht : i.toolName ≠ devToolsGhTool) : devToolsGhPrGuard nw inc i = none := by
  simp [devToolsGhPrGuard, ht]

/-- An unlinked PR create through the dev-tools gh in a handoff session, no earlier step denying it:
the deny, with the precondition's reason and message. -/
theorem devToolsGh_unlinked_pr_reason {nw plan : Option (Option String)} {inc : Option IncidentReadOnly}
    {i : Input} (ht : i.toolName = devToolsGhTool) (hg : i.prims.ghArgv = none)
    (hh : i.handoff = true) (hb : i.prims.prIssue.blocked = true)
    (he : adminExemptGuardsWith nw inc i = none) :
    evaluateToolPolicyGh nw plan inc i =
      { decision := .deny, reason := "pr-issue: " ++ i.prims.prIssue.reason.getD "precondition failed",
        denyMessage := i.prims.prIssue.message } := by
  simp [evaluateToolPolicyGh, abortGuard_devToolsGh ht, devToolsGhGuard, hg, devToolsGhPrGuard, ht, hh,
    hb, he]

/-- An unlinked PR create through the dev-tools gh in a handoff session is denied, whatever the mode,
the admin flag, the argv verdict, the grant, the boundary, the plan check and the incident context. -/
theorem devToolsGh_unlinked_pr_denied {nw plan : Option (Option String)} {inc : Option IncidentReadOnly}
    {i : Input} (ht : i.toolName = devToolsGhTool) (hh : i.handoff = true)
    (hb : i.prims.prIssue.blocked = true) :
    (evaluateToolPolicyGh nw plan inc i).decision = .deny := by
  cases hg : i.prims.ghArgv with
  | some reason => rw [devToolsGh_refused_denied ht hg]
  | none =>
    cases he : adminExemptGuardsWith nw inc i with
    | none => rw [devToolsGh_unlinked_pr_reason ht hg hh hb he]
    | some r =>
      -- An earlier deny: the MCP grant check, which `evaluateToolPolicySsh` returns.
      have hssh : sshGuardAll i = none := by simp [sshGuardAll, ht, devToolsGhTool]
      have hnw : adminNativeWriteGuard nw inc i = none := by
        have h3 : nativeWriteCheck nw i = none := by
          cases nw with
          | none => rfl
          | some v => cases v <;> simp [nativeWriteCheck, ht, devToolsGhTool, nativeWriteTools]
        simp [adminNativeWriteGuard, h3]
      have hdg : devopsGuard i = none := by
        simp [devopsGuard, checkDevopsSecretForTool, ht, devToolsGhTool]
      have hr : r.decision = .deny := by
        rw [adminExemptGuardsWith_devToolsGh ht] at he
        split at he
        · unfold mcpCheck at he
          split at he
          · split at he <;> simp_all
            · subst he; rfl
          · simp at he
        · simp at he
      simp [evaluateToolPolicyGh, abortGuard_devToolsGh ht, devToolsGhGuard, hg, devToolsGhPrGuard, ht, hh,
        he, evaluateToolPolicySsh, devopsGuardFor_devToolsGh ht, hssh, hnw, evaluateToolPolicyMcp, hdg, hr]

/-- With the arm and step 6 silent the result is `evaluateToolPolicySsh`'s, decision, reason, deny
message and rule ids alike. -/
theorem evaluateToolPolicyGh_of_silent {nw plan : Option (Option String)}
    {inc : Option IncidentReadOnly} {i : Input} (h : devToolsGhGuard i = none)
    (hp : devToolsGhPrGuard nw inc i = none) :
    evaluateToolPolicyGh nw plan inc i = evaluateToolPolicySsh nw plan inc i := by
  unfold evaluateToolPolicyGh
  cases ha : abortGuard i with
  | some r => simp [evaluateToolPolicySsh, ha]
  | none => simp [h, hp]

/-- Every other tool: nothing changes. -/
theorem evaluateToolPolicyGh_of_other_tool {nw plan : Option (Option String)}
    {inc : Option IncidentReadOnly} {i : Input} (ht : i.toolName ≠ devToolsGhTool) :
    evaluateToolPolicyGh nw plan inc i = evaluateToolPolicySsh nw plan inc i :=
  evaluateToolPolicyGh_of_silent ((devToolsGhGuard_eq_none_iff i).2 (fun h => absurd h ht))
    (devToolsGhPrGuard_of_other_tool ht)

/-- An argv the classifier allows, in a session without a handoff or with a precondition that passes:
nothing changes either. -/
theorem evaluateToolPolicyGh_of_allowed {nw plan : Option (Option String)}
    {inc : Option IncidentReadOnly} {i : Input} (hg : i.prims.ghArgv = none)
    (hp : i.handoff = false ∨ i.prims.prIssue.blocked = false) :
    evaluateToolPolicyGh nw plan inc i = evaluateToolPolicySsh nw plan inc i := by
  refine evaluateToolPolicyGh_of_silent ((devToolsGhGuard_eq_none_iff i).2 (fun _ => hg)) ?_
  unfold devToolsGhPrGuard
  rcases hp with hp | hp
  · simp [hp]
  · split
    · split <;> simp [hp]
    · rfl

end SomaVerify.ToolPolicy
