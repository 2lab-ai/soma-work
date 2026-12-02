import SomaVerify.ToolPolicy.ProofsDevToolsGh

/-!
# Proofs of the node-turn step (step 0, #1531; the node's write boundary, #1534)

Proved for `evaluateToolPolicyNode`, for every input: every tool name, tool input, mode, admin flag,
abort and handoff state, native write boundary value, plan check value, incident context, every
combination of primitive values, and every node id.

* Without a node — `ctx.nodeTurn` undefined — the result is `evaluateToolPolicyGh`'s, the function
  `ProofsDevToolsGh.lean` ties to every earlier theorem (`evaluateToolPolicyNode_none`).
* On a node with the node's write boundary (`ctx.checkNativeWrite` set — #1534, RN-5: the boundary
  judged on the node's facts), the step is silent: the result is `evaluateToolPolicyGh`'s, so the
  boundary decides the writers at step 3b as for any session, admins included
  (`evaluateToolPolicyNode_bounded`); a refused write is denied with the boundary's reason
  (`node_boundary_refuses`).
* On a node, a tool outside `NODE_TURN_REFUSED_TOOLS` is decided as without one
  (`evaluateToolPolicyNode_other`).
* On a node without the boundary, Write, Edit and NotebookEdit are denied with
  `NODE_TURN_WRITE_DENY_MESSAGE`, whatever the mode, the admin flag, the plan check, the incident
  context or the primitives (`node_refuses_writers`, `node_refuses_each`).
* The step only narrows: wherever the result differs from the function without it, it is a deny
  (`evaluateToolPolicyNode_ne_deny`).
-/

namespace SomaVerify.ToolPolicy

/-- Without a node, step 0 is silent. -/
theorem nodeTurnGuard_absent (nativeWrite : Option (Option String)) (i : Input) :
    nodeTurnGuard none nativeWrite i = none := rfl

/-- With the node's write boundary, step 0 is silent. -/
theorem nodeTurnGuard_bounded (node : Option String) (v : Option String) (i : Input) :
    nodeTurnGuard node (some v) i = none := by
  cases node <;> rfl

/-- Without a node, the policy is the one without step 0 (`evaluateToolPolicyGh`). -/
theorem evaluateToolPolicyNode_none (nativeWrite : Option (Option String)) (plan : Option (Option String))
    (incident : Option IncidentReadOnly) (i : Input) :
    evaluateToolPolicyNode none nativeWrite plan incident i = evaluateToolPolicyGh nativeWrite plan incident i :=
  rfl

/-- On a node with its write boundary, the policy is the one without step 0 (`evaluateToolPolicyGh`): the
boundary decides the writers (step 3b), for admins too. -/
theorem evaluateToolPolicyNode_bounded (node : Option String) (v : Option String) (plan : Option (Option String))
    (incident : Option IncidentReadOnly) (i : Input) :
    evaluateToolPolicyNode node (some v) plan incident i = evaluateToolPolicyGh (some v) plan incident i := by
  simp [evaluateToolPolicyNode, nodeTurnGuard_bounded]

/-- On a node, a tool off the list is decided as without a node. -/
theorem evaluateToolPolicyNode_other (n : String) (nativeWrite : Option (Option String))
    (plan : Option (Option String)) (incident : Option IncidentReadOnly) (i : Input)
    (h : nodeTurnRefusedTools.contains i.toolName = false) :
    evaluateToolPolicyNode (some n) nativeWrite plan incident i = evaluateToolPolicyGh nativeWrite plan incident i := by
  have hm : i.toolName ∉ nodeTurnRefusedTools := by simpa using h
  cases nativeWrite <;> simp [evaluateToolPolicyNode, nodeTurnGuard, hm]

/-- On a node without the write boundary, a refused writer is denied with the node's message and a
reason naming the tool and the node — whatever else the input holds. -/
theorem node_refuses_writers (n : String) (plan : Option (Option String)) (incident : Option IncidentReadOnly)
    (i : Input) (h : nodeTurnRefusedTools.contains i.toolName = true) :
    evaluateToolPolicyNode (some n) none plan incident i =
      { decision := .deny,
        reason := "node-turn: " ++ i.toolName ++ " on node " ++ n ++ " has no write boundary for the node's files",
        denyMessage := some nodeTurnWriteDenyMessage } := by
  have hm : i.toolName ∈ nodeTurnRefusedTools := by simpa using h
  simp [evaluateToolPolicyNode, nodeTurnGuard, hm]

/-- Write, Edit and NotebookEdit each are on the list: each is denied on a node without the boundary. -/
theorem node_refuses_each (n : String) (plan : Option (Option String)) (incident : Option IncidentReadOnly)
    (i : Input) (h : i.toolName = "Write" ∨ i.toolName = "Edit" ∨ i.toolName = "NotebookEdit") :
    (evaluateToolPolicyNode (some n) none plan incident i).decision = .deny := by
  have hc : nodeTurnRefusedTools.contains i.toolName = true := by
    rcases h with h | h | h <;> simp [nodeTurnRefusedTools, h]
  rw [node_refuses_writers n plan incident i hc]

/-- On a node with the boundary, a write the boundary refuses is denied with the boundary's reason,
admins and non-admins alike — whatever the node's sandbox (it is not an input: D3 off ≠ D7 off) —
unless an earlier step (abort, devops-secret, the ssh ban, the non-admin block) denied it first. -/
theorem node_boundary_refuses (n : String) (outside : String) (plan : Option (Option String)) (i : Input)
    (hw : i.toolName ∈ nativeWriteTools) (ha : abortGuard i = none) (hd : devopsGuardFor i = none)
    (hs : sshGuardAll i = none) (hadm : i.isAdmin = true) :
    evaluateToolPolicyNode (some n) (some (some outside)) plan none i =
      { decision := .deny, reason := "write-boundary: " ++ outside, denyMessage := some outside } := by
  have hgh : i.toolName ≠ devToolsGhTool := by
    intro h
    rw [h] at hw
    simp [nativeWriteTools, devToolsGhTool] at hw
  rw [evaluateToolPolicyNode_bounded, evaluateToolPolicyGh_of_other_tool hgh]
  simp [evaluateToolPolicySsh, ha, hd, hs, adminNativeWriteGuard, hadm, nativeWriteCheck, hw]

/-- Step 0 only narrows: where the result differs from the policy without a node, it is a deny. -/
theorem evaluateToolPolicyNode_ne_deny (node : Option String) (nativeWrite : Option (Option String))
    (plan : Option (Option String)) (incident : Option IncidentReadOnly) (i : Input)
    (h : evaluateToolPolicyNode node nativeWrite plan incident i ≠ evaluateToolPolicyGh nativeWrite plan incident i) :
    (evaluateToolPolicyNode node nativeWrite plan incident i).decision = .deny := by
  cases node with
  | none => exact absurd (evaluateToolPolicyNode_none nativeWrite plan incident i) h
  | some n =>
    cases nativeWrite with
    | some v => exact absurd (evaluateToolPolicyNode_bounded (some n) v plan incident i) h
    | none =>
      cases hc : nodeTurnRefusedTools.contains i.toolName with
      | true => rw [node_refuses_writers n plan incident i hc]
      | false => exact absurd (evaluateToolPolicyNode_other n none plan incident i hc) h

end SomaVerify.ToolPolicy
