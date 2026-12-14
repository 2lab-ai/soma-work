import SomaVerify.ToolPolicy.ProofsNode

/-!
# Proofs of the node-card case (#1532)

Proved for `nodeCard` over every tiers' result, and for `evaluateToolPolicyCard` over every input:
every tool name, tool input, mode, admin flag, abort and handoff state, native write boundary
value, plan check value, incident context, every combination of primitive values, every node id,
and every stage — the hook, or an endpoint with any liveness and any lookup result.

* Without a node or without a stage the result is the tiers' (`evaluateToolPolicyCard_none`,
  `evaluateToolPolicyCard_nostage`): every earlier theorem stands for it.
* At the hook a `pass` is an `ask`, and nothing else changes (`hook_pass_is_ask`,
  `hook_keeps_others`); a `pass` never leaves the hook (`hook_never_passes`). #1534: on the node
  owner's own turn a `pass` of a tool of `NODE_CARD_MCP_ALLOW` is an `allow` (`hook_list_allows`);
  on anyone else's turn the list changes nothing (`hook_other_turn_ignores_list`). Main parity: on
  the node owner's own turn in auto or bypass a `pass` is an `allow`, as the main host's SDK runs it
  (`hook_owner_mode_allows`); in legacy it is still asked (`hook_owner_legacy_asks`); on anyone
  else's turn every mode is asked (`hook_other_turn_ignores_list`).
* At an endpoint the decision is an allow or a deny (`endpoint_allow_or_deny`); the turn over denies
  (`endpoint_turn_ended`); the tiers' deny wins over a record (`endpoint_tiers_deny`); a record makes
  an allow that names it — even when the tiers allow (`endpoint_record_first`); without a record only
  the tiers' allow is an allow (`endpoint_no_record`).
* No allow outside the policy (rules/permission.md check 1): every endpoint allow is the tiers'
  allow, unchanged and naming no record, or names the very record the lookup returned
  (`endpoint_allow_source`); the hook allows only what the tiers allow, or — on the node owner's own
  turn — a call the tiers pass of a listed MCP tool or in auto or bypass mode (`hook_allow_source`);
  on anyone else's turn exactly what the tiers allow (`hook_allow_is_tiers`). The list allows nothing at an endpoint (the endpoint
  theorems hold for every tool).
* Step 0 holds at every stage: on a node without the write boundary, Write, Edit and NotebookEdit
  are denied (`card_refuses_writers`).
-/

namespace SomaVerify.ToolPolicy

/-- Without a node, the result is the tiers'. -/
theorem evaluateToolPolicyCard_none (stage : Option NodeStage) (nativeWrite : Option (Option String))
    (plan : Option (Option String)) (incident : Option IncidentReadOnly) (i : Input) :
    evaluateToolPolicyCard none stage nativeWrite plan incident i =
      (evaluateToolPolicyGh nativeWrite plan incident i).toCard := by
  cases stage <;> rfl

/-- Without a stage, the result is the tiers' (the node case as #1531 left it). -/
theorem evaluateToolPolicyCard_nostage (node : Option String) (nativeWrite : Option (Option String))
    (plan : Option (Option String)) (incident : Option IncidentReadOnly) (i : Input) :
    evaluateToolPolicyCard node none nativeWrite plan incident i =
      (evaluateToolPolicyNode node nativeWrite plan incident i).toCard := by
  cases node <;> rfl

/-- On a node with a stage, the result is the node-card case of the tiers' result. -/
theorem evaluateToolPolicyCard_some (n : String) (s : NodeStage) (nativeWrite : Option (Option String))
    (plan : Option (Option String)) (incident : Option IncidentReadOnly) (i : Input) :
    evaluateToolPolicyCard (some n) (some s) nativeWrite plan incident i =
      nodeCard i.toolName n i.mode s (evaluateToolPolicyNode (some n) nativeWrite plan incident i) :=
  rfl

theorem toCard_decision (r : Result) : r.toCard.decision = r.decision.toCard := rfl

theorem toCard_clearance (r : Result) : r.toCard.clearance = none := rfl

theorem Decision.toCard_ne_ask (d : Decision) : d.toCard ≠ .ask := by
  cases d <;> simp [Decision.toCard]

theorem Decision.toCard_eq_allow (d : Decision) : d.toCard = .allow ↔ d = .allow := by
  cases d <;> simp [Decision.toCard]

theorem Decision.toCard_eq_pass (d : Decision) : d.toCard = .pass ↔ d = .pass := by
  cases d <;> simp [Decision.toCard]

/-! ## The hook -/

/-- At the hook, the tiers' `pass` is an `ask` — unless the owner's own turn calls a listed tool, or runs in auto or
bypass mode (main parity). -/
theorem hook_pass_is_ask (t n : String) (m : Mode) (o : Bool) (r : Result) (h : r.decision = .pass)
    (hl : ¬(o = true ∧ t ∈ nodeCardMcpAllow)) (hm : ¬(o = true ∧ m ≠ .legacy)) :
    nodeCard t n m (.hook o) r =
      { decision := .ask, reason := "node-card: " ++ t ++ " has no policy allow on node " ++ n ++ "; ask the person" } := by
  simp [nodeCard, h, hl, hm]

/-- #1534 — on the node owner's own turn, a listed tool the tiers pass is allowed (no person asked), in every mode. -/
theorem hook_list_allows (t n : String) (m : Mode) (r : Result) (h : r.decision = .pass) (hl : t ∈ nodeCardMcpAllow) :
    nodeCard t n m (.hook true) r =
      { decision := .allow, reason := "node-card: " ++ t ++ " on node " ++ n ++ " is on the node owner’s list" } := by
  simp [nodeCard, h, hl]

/-- Main parity — on the node owner's own turn in auto or bypass mode, a call the tiers pass is allowed (no person
asked), as the main host's SDK runs a `pass` in those modes. -/
theorem hook_owner_mode_allows (t n : String) (m : Mode) (r : Result) (h : r.decision = .pass)
    (hl : t ∉ nodeCardMcpAllow) (hm : m ≠ .legacy) :
    nodeCard t n m (.hook true) r =
      { decision := .allow,
        reason := "node-card: " ++ t ++ " on node " ++ n ++ " runs as on the main host (" ++ m.name ++
          ", the node owner’s own turn)" } := by
  simp [nodeCard, h, hl, hm]

/-- Main parity — on the node owner's own legacy turn, a call the tiers pass of a tool off the list is still asked. -/
theorem hook_owner_legacy_asks (t n : String) (r : Result) (h : r.decision = .pass) (hl : t ∉ nodeCardMcpAllow) :
    (nodeCard t n .legacy (.hook true) r).decision = .ask := by
  simp [nodeCard, h, hl]

/-- #1534 · R16 — on anyone else's turn (an admin's instruction), neither the list nor the mode changes anything: a
`pass` is asked, in every mode. -/
theorem hook_other_turn_ignores_list (t n : String) (m : Mode) (r : Result) (h : r.decision = .pass) :
    (nodeCard t n m (.hook false) r).decision = .ask := by
  simp [nodeCard, h]

/-- At the hook, any other decision of the tiers stands as it is. -/
theorem hook_keeps_others (t n : String) (m : Mode) (o : Bool) (r : Result) (h : r.decision ≠ .pass) :
    nodeCard t n m (.hook o) r = r.toCard := by
  simp [nodeCard, h]

/-- A `pass` never leaves the hook of a node card — in legacy, auto and bypass alike. -/
theorem hook_never_passes (t n : String) (m : Mode) (o : Bool) (r : Result) :
    (nodeCard t n m (.hook o) r).decision ≠ .pass := by
  by_cases h : r.decision = .pass
  · by_cases hl : o = true ∧ t ∈ nodeCardMcpAllow
    · simp [nodeCard, h, hl]
    · by_cases hm : o = true ∧ m ≠ .legacy
      · obtain ⟨ho, hm'⟩ := hm
        subst ho
        by_cases ht : t ∈ nodeCardMcpAllow
        · simp [nodeCard, h, ht]
        · simp [nodeCard, h, ht, hm']
      · simp [nodeCard, h, hl, hm]
  · rw [hook_keeps_others t n m o r h, toCard_decision]
    exact fun e => h ((Decision.toCard_eq_pass _).mp e)

/-- On anyone else's turn, the hook allows exactly what the tiers allow. -/
theorem hook_allow_is_tiers (t n : String) (m : Mode) (r : Result) :
    (nodeCard t n m (.hook false) r).decision = .allow ↔ r.decision = .allow := by
  by_cases h : r.decision = .pass
  · simp [nodeCard, h]
  · rw [hook_keeps_others t n m false r h, toCard_decision, Decision.toCard_eq_allow]

/-- No allow outside the policy at the hook (rules/permission.md check 1): an allow there is the tiers' allow, or — on
the node owner's own turn, for a call the tiers pass — #1534's list or the owner's auto or bypass mode (main parity). -/
theorem hook_allow_source (t n : String) (m : Mode) (o : Bool) (r : Result)
    (h : (nodeCard t n m (.hook o) r).decision = .allow) :
    r.decision = .allow ∨ (r.decision = .pass ∧ o = true ∧ (t ∈ nodeCardMcpAllow ∨ m ≠ .legacy)) := by
  by_cases hp : r.decision = .pass
  · by_cases hl : o = true ∧ t ∈ nodeCardMcpAllow
    · exact Or.inr ⟨hp, hl.1, Or.inl hl.2⟩
    · by_cases hm : o = true ∧ m ≠ .legacy
      · exact Or.inr ⟨hp, hm.1, Or.inr hm.2⟩
      · simp [nodeCard, hp, hl, hm] at h
  · rw [hook_keeps_others t n m o r hp, toCard_decision, Decision.toCard_eq_allow] at h
    exact Or.inl h

/-! ## An endpoint -/

/-- At an endpoint, a call is allowed or denied — never passed, asked or classified. -/
theorem endpoint_allow_or_deny (t n : String) (m : Mode) (alive : Bool) (cleared : Option String) (r : Result) :
    (nodeCard t n m (.endpoint alive cleared) r).decision = .allow ∨
      (nodeCard t n m (.endpoint alive cleared) r).decision = .deny := by
  cases alive <;> cases cleared <;> cases hd : r.decision <;>
    simp [nodeCard, hd, Result.toCard, Decision.toCard]

/-- The turn over: deny, whatever the record and the tiers. -/
theorem endpoint_turn_ended (t n : String) (m : Mode) (cleared : Option String) (r : Result) :
    nodeCard t n m (.endpoint false cleared) r =
      { decision := .deny, reason := "node-card: the turn on node " ++ n ++ " has ended",
        denyMessage := some nodeCardTurnEndedMessage } := by
  simp [nodeCard]

/-- The tiers' deny wins over a record. -/
theorem endpoint_tiers_deny (t n : String) (m : Mode) (cleared : Option String) (r : Result) (h : r.decision = .deny) :
    nodeCard t n m (.endpoint true cleared) r = r.toCard := by
  simp [nodeCard, h]

/-- A record makes an allow that names it — even when the tiers allow outright (it is consumed with the first run). -/
theorem endpoint_record_first (t n id : String) (m : Mode) (r : Result) (h : r.decision ≠ .deny) :
    nodeCard t n m (.endpoint true (some id)) r =
      { decision := .allow, reason := "node-card: cleared by record " ++ id, clearance := some id } := by
  simp [nodeCard, h]

/-- Without a record, the tiers' allow stands and anything else (`pass`, `classify`) is denied. -/
theorem endpoint_no_record (t n : String) (m : Mode) (r : Result) (h : r.decision ≠ .deny) :
    nodeCard t n m (.endpoint true none) r =
      if r.decision = .allow then r.toCard
      else
        { decision := .deny,
          reason := "node-card: no clearance for " ++ t ++ " on node " ++ n ++ " (policy: " ++
            decisionWord r.decision ++ ")",
          denyMessage := some nodeCardNoClearanceMessage } := by
  simp [nodeCard, h]

/-- No allow outside the policy (rules/permission.md check 1, V4b.5): an endpoint allow happens only with the turn
alive and the tiers not denying, and it is either the very record the lookup returned or the tiers' own allow,
unchanged, naming no record. -/
theorem endpoint_allow_source (t n : String) (m : Mode) (alive : Bool) (cleared : Option String) (r : Result)
    (h : (nodeCard t n m (.endpoint alive cleared) r).decision = .allow) :
    alive = true ∧ r.decision ≠ .deny ∧
      ((∃ id, cleared = some id ∧ (nodeCard t n m (.endpoint alive cleared) r).clearance = some id) ∨
        (cleared = none ∧ r.decision = .allow ∧ nodeCard t n m (.endpoint alive cleared) r = r.toCard)) := by
  cases alive with
  | false => simp [nodeCard] at h
  | true =>
    by_cases hd : r.decision = .deny
    · rw [endpoint_tiers_deny t n m cleared r hd, toCard_decision, hd] at h
      simp [Decision.toCard] at h
    · refine ⟨rfl, hd, ?_⟩
      cases cleared with
      | some id => exact Or.inl ⟨id, rfl, by simp [nodeCard, hd]⟩
      | none =>
        by_cases ha : r.decision = .allow
        · exact Or.inr ⟨rfl, ha, by simp [nodeCard, ha]⟩
        · simp [nodeCard, hd, ha] at h

/-- Step 0 at every stage: on a node with a stage and without the write boundary, Write, Edit and NotebookEdit are
denied. -/
theorem card_refuses_writers (n : String) (s : NodeStage)
    (plan : Option (Option String)) (incident : Option IncidentReadOnly) (i : Input)
    (h : i.toolName = "Write" ∨ i.toolName = "Edit" ∨ i.toolName = "NotebookEdit") :
    (evaluateToolPolicyCard (some n) (some s) none plan incident i).decision = .deny := by
  have hd := node_refuses_each n plan incident i h
  rw [evaluateToolPolicyCard_some]
  cases s with
  | hook o =>
    have hp : (evaluateToolPolicyNode (some n) none plan incident i).decision ≠ .pass := by
      rw [hd]; decide
    rw [hook_keeps_others _ _ _ _ _ hp, toCard_decision, hd]; rfl
  | endpoint alive cleared =>
    cases alive with
    | false => simp [nodeCard]
    | true => rw [endpoint_tiers_deny _ _ _ _ _ hd, toCard_decision, hd]; rfl

end SomaVerify.ToolPolicy
