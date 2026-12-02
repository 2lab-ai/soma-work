import SomaVerify.ToolPolicy.ProofsSsh

/-!
# Proofs of phase 9: the dev-tools gh tool at step 1b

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
* Wherever the arm is silent — every other tool, and an argv the classifier allows — the result is
  `evaluateToolPolicySsh`'s, the function every earlier theorem is about
  (`evaluateToolPolicyGh_of_silent`, `evaluateToolPolicyGh_of_other_tool`,
  `evaluateToolPolicyGh_of_allowed`).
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

/-- With the arm silent the result is `evaluateToolPolicySsh`'s, decision, reason, deny message and
rule ids alike. -/
theorem evaluateToolPolicyGh_of_silent {nw plan : Option (Option String)}
    {inc : Option IncidentReadOnly} {i : Input} (h : devToolsGhGuard i = none) :
    evaluateToolPolicyGh nw plan inc i = evaluateToolPolicySsh nw plan inc i := by
  unfold evaluateToolPolicyGh
  cases ha : abortGuard i with
  | some r => simp [evaluateToolPolicySsh, ha]
  | none => simp [h]

/-- Every other tool: nothing changes. -/
theorem evaluateToolPolicyGh_of_other_tool {nw plan : Option (Option String)}
    {inc : Option IncidentReadOnly} {i : Input} (ht : i.toolName ≠ devToolsGhTool) :
    evaluateToolPolicyGh nw plan inc i = evaluateToolPolicySsh nw plan inc i :=
  evaluateToolPolicyGh_of_silent ((devToolsGhGuard_eq_none_iff i).2 (fun h => absurd h ht))

/-- An argv the classifier allows: nothing changes either. -/
theorem evaluateToolPolicyGh_of_allowed {nw plan : Option (Option String)}
    {inc : Option IncidentReadOnly} {i : Input} (hg : i.prims.ghArgv = none) :
    evaluateToolPolicyGh nw plan inc i = evaluateToolPolicySsh nw plan inc i :=
  evaluateToolPolicyGh_of_silent ((devToolsGhGuard_eq_none_iff i).2 (fun _ => hg))

end SomaVerify.ToolPolicy
