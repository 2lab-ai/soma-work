import SomaVerify.ToolPolicy.ProofsDevToolsGh

/-!
# Proofs of the node-turn step (step 0, #1531)

Proved for `evaluateToolPolicyNode`, for every input: every tool name, tool input, mode, admin flag,
abort and handoff state, native write boundary value, plan check value, incident context, every
combination of primitive values, and every node id.

* Without a node — `ctx.nodeTurn` undefined — the result is `evaluateToolPolicyGh`'s, the function
  `ProofsDevToolsGh.lean` ties to every earlier theorem (`evaluateToolPolicyNode_none`).
* On a node, a tool outside `NODE_TURN_REFUSED_TOOLS` is decided as without one
  (`evaluateToolPolicyNode_other`).
* On a node, Write, Edit and NotebookEdit are denied with `NODE_TURN_WRITE_DENY_MESSAGE`, whatever
  the mode, the admin flag, the write boundary, the plan check, the incident context or the
  primitives (`node_refuses_writers`, `node_refuses_each`).
* The step only narrows: wherever the result differs from the function without it, it is a deny
  (`evaluateToolPolicyNode_ne_deny`).
-/

namespace SomaVerify.ToolPolicy

/-- Without a node, step 0 is silent. -/
theorem nodeTurnGuard_absent (i : Input) : nodeTurnGuard none i = none := rfl

/-- Without a node, the policy is the one without step 0 (`evaluateToolPolicyGh`). -/
theorem evaluateToolPolicyNode_none (nativeWrite : Option (Option String)) (plan : Option (Option String))
    (incident : Option IncidentReadOnly) (i : Input) :
    evaluateToolPolicyNode none nativeWrite plan incident i = evaluateToolPolicyGh nativeWrite plan incident i :=
  rfl

/-- On a node, a tool off the list is decided as without a node. -/
theorem evaluateToolPolicyNode_other (n : String) (nativeWrite : Option (Option String))
    (plan : Option (Option String)) (incident : Option IncidentReadOnly) (i : Input)
    (h : nodeTurnRefusedTools.contains i.toolName = false) :
    evaluateToolPolicyNode (some n) nativeWrite plan incident i = evaluateToolPolicyGh nativeWrite plan incident i := by
  have hm : i.toolName ∉ nodeTurnRefusedTools := by simpa using h
  simp [evaluateToolPolicyNode, nodeTurnGuard, hm]

/-- On a node, a refused writer is denied with the node's message and a reason naming the tool and
the node — whatever else the input holds. -/
theorem node_refuses_writers (n : String) (nativeWrite : Option (Option String))
    (plan : Option (Option String)) (incident : Option IncidentReadOnly) (i : Input)
    (h : nodeTurnRefusedTools.contains i.toolName = true) :
    evaluateToolPolicyNode (some n) nativeWrite plan incident i =
      { decision := .deny,
        reason := "node-turn: " ++ i.toolName ++ " on node " ++ n ++ " waits for the node write boundary (RN-5)",
        denyMessage := some nodeTurnWriteDenyMessage } := by
  have hm : i.toolName ∈ nodeTurnRefusedTools := by simpa using h
  simp [evaluateToolPolicyNode, nodeTurnGuard, hm]

/-- Write, Edit and NotebookEdit each are on the list: each is denied on a node. -/
theorem node_refuses_each (n : String) (nativeWrite : Option (Option String)) (plan : Option (Option String))
    (incident : Option IncidentReadOnly) (i : Input)
    (h : i.toolName = "Write" ∨ i.toolName = "Edit" ∨ i.toolName = "NotebookEdit") :
    (evaluateToolPolicyNode (some n) nativeWrite plan incident i).decision = .deny := by
  have hc : nodeTurnRefusedTools.contains i.toolName = true := by
    rcases h with h | h | h <;> simp [nodeTurnRefusedTools, h]
  rw [node_refuses_writers n nativeWrite plan incident i hc]

/-- Step 0 only narrows: where the result differs from the policy without a node, it is a deny. -/
theorem evaluateToolPolicyNode_ne_deny (node : Option String) (nativeWrite : Option (Option String))
    (plan : Option (Option String)) (incident : Option IncidentReadOnly) (i : Input)
    (h : evaluateToolPolicyNode node nativeWrite plan incident i ≠ evaluateToolPolicyGh nativeWrite plan incident i) :
    (evaluateToolPolicyNode node nativeWrite plan incident i).decision = .deny := by
  cases node with
  | none => exact absurd (evaluateToolPolicyNode_none nativeWrite plan incident i) h
  | some n =>
    cases hc : nodeTurnRefusedTools.contains i.toolName with
    | true => rw [node_refuses_writers n nativeWrite plan incident i hc]
    | false => exact absurd (evaluateToolPolicyNode_other n nativeWrite plan incident i hc) h

end SomaVerify.ToolPolicy
