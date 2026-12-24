import SomaVerify.Support.Json
import SomaVerify.Support.Vectors
import SomaVerify.ToolPolicy.Model

/-!
# Conformance vectors for `SomaVerify.ToolPolicy`

`verification/vectors/tool-policy.json` holds twelve kinds of case, told apart by `kind`.

Replayed by `tool-policy.lean-conformance.test.ts`, which mocks the guard primitives with each
row's `prims` and calls the real `evaluateToolPolicy` once per entry of `calls`. Every call also
carries `sensitiveCall`, the sensitive-path check and arguments the model says the policy passes
it (`sensitiveCall`, `null` for none), and `devopsCall`, the devops-secret check and arguments
(`devopsCall`, `null` for none); the mocked checks answer only those exact calls and throw on any
other, so a wrong argument or a wrong check fails the replay. A call for which the policy calls
`classifyGhArgv` (the dev-tools gh arm of step 1b) carries `ghArgvCall: true` (left out otherwise);
the mocked classifier answers only such a call, with the call's own `input.args`, and throws on any
other.

* `table`: the truth table. Every combination of mode, `isAdmin`, `aborted`, handoff presence
  and the seven primitive values, each either silent or firing with a fixed payload:
  3 × 2^10 = 3072 rows. Each row has nine calls, one per path through the tool-name tests of the
  TS: Bash, Read, Glob, Grep with and without a path, a native tool without a sensitive-path
  check but with a devops-secret check (Write, the path Edit shares), the PR-create MCP tool,
  another `mcp__` tool, and `Skill`. The environment-skill check (phase 4) comes back clear in
  every table row: it is consulted for a non-admin `Skill` call only, which the `tool-names`,
  `boundary` and `concrete` rows fire it on.
* `tool-names`: every native tool and a set of near misses (case, spacing, look-alike letters,
  prefixes, the empty name), with no primitive firing, each firing alone, and all firing, in
  every mode, for admins and non-admins.
* Every `expect` is the output of `evaluateToolPolicyCard` (#1532: the tiers, then the node-card
  case when `nodeTurn.stage` is set; a row without a stage gets the tiers' result,
  `ProofsNodeCard.lean`), that is of `evaluateToolPolicyNode` (#1531: the node-turn step 0, then
  `evaluateToolPolicyGh`; a row without `nodeTurn` gets the latter's, `ProofsNode.lean`), the model of the whole TS function
  (phase 4 with the native write boundary, plan mode, the environment plugin MCP step, phase 8:
  the ssh ban for every user and a message per devops-secret reason, and phase 9: the dev-tools gh
  arm of step 1b); a call the dev-tools gh arm leaves alone gets `evaluateToolPolicySsh`'s
  (`ProofsDevToolsGh.lean`), a row whose call is not a
  Bash ssh and whose devops-secret reason keeps the old message gets `evaluateToolPolicyMcp`'s
  (`ProofsSsh.lean`), one whose `envMcpDenied` is null `evaluateToolPolicyPlan`'s (`ProofsEnvMcp.lean`), one without
  `checkPlanPending` `evaluateToolPolicyWith`'s (`ProofsPlan.lean`), and one without
  `checkNativeWrite` either `evaluateToolPolicyEnv`'s (`ProofsNativeWrite.lean`).
* `boundary`: the payloads the table holds fixed. A sensitive result without a reason or with
  an empty one, an empty MCP, devops-secret or environment-skill reason (and the environment-skill
  check firing for admins and alongside every other primitive), PR-issue results without a reason or a message,
  empty and longer rule-id lists, Grep `path` values that are empty, blank, not strings or
  missing, and undefined tool inputs.
* `arguments`: Glob, Read, Edit, Write, Bash and Grep inputs that differ only in the properties
  the sensitive-path and devops-secret calls take their arguments from (a string, the empty
  string, other values, a missing property), with the other candidate properties present, so an
  argument read from the wrong property changes the call.
* `incident`: the only rows with an `incidentReadOnly` context. Every allowlist of
  `incidentAllowLists` (the live one, exact names, an empty list, a wildcard-looking entry, a
  prefix, native tool names, the PR-create tool) with every pattern of `patterns` (nothing
  firing, each deny condition alone, a dangerous Bash, everything at once), in every mode, for
  admins and non-admins. Each row calls the allow-listed tools, near misses of them, native tools
  including `Task` and `Agent`, and tools the policy has never heard of.
* `native-write`: the only rows with `ctx.checkNativeWrite` set, as `checkNativeWrite`: what it
  returns (`null`, a reason, the empty reason) with every pattern of `patterns`, in every mode, for
  admins and non-admins, with and without the live incident context. Each row calls the six
  native write tools, with and without a target, near misses of their names, and the tools of the
  other steps. The replay answers every call with the row's value and fails when the policy asks
  for a tool outside `NATIVE_WRITE_TOOLS`.
* `plan-pending`: the only rows with `ctx.checkPlanPending` set, as `checkPlanPending`: what it
  returns (`null`, a reason, the empty reason) with every pattern of `patterns`, in every mode, for
  admins and non-admins, with and without the live incident context, over the calls of the
  `native-write` rows. The replay answers every call with the row's value.
* `env-plugin-mcp`: the only rows whose `envMcpDenied` (what `ctx.checkEnvPluginMcpPermission`
  returns, step 6d) is not null: a reason and the empty reason, and null for contrast, with every
  pattern of `patterns`, in every mode, for admins and non-admins, with and without the live
  incident context. Each row calls tools of the `mcp__plugin_` prefix, near misses of it, other
  `mcp__` tools and the tools of the other steps. The replay fails when the policy asks the check
  about a tool outside the prefix, or for an admin.
* `dev-tools-gh`: the only rows whose `ghArgv` (what `classifyGhArgv` gives the dev-tools gh arm of
  step 1b) is not null: a reason and the empty reason, and null for contrast, with every pattern of
  `patterns`, in every mode, for admins and non-admins, without and with an incident context that
  allow-lists the tool. Each row calls the tool with a read, a PR create, an empty input, no input, a
  non-array `args` and a `command` beside `args`, near misses of its name, Bash and another `mcp__` tool. The
  replay fails when the policy asks the classifier about another tool or another argument.

* `node-turn` (#1531): rows with `ctx.nodeTurn` set and no stage, as `nodeTurn`: every pattern of
  `patterns`, in every mode, for admins and non-admins, with and without the live incident context,
  over the calls of the `native-write` rows. Write, Edit and NotebookEdit are denied on every row
  without `checkNativeWrite`.
* `node-boundary` (#1534): `node-turn` rows with the node's write boundary (`checkNativeWrite`: every
  value of `nativeWriteValues`), without the incident context: the boundary decides the writers.

* `node-card` (#1532): the only rows with `ctx.nodeTurn.stage` set — the hook (#1534: on the node
  owner's own turn or not, `ownerTurn`), and an endpoint alive or not with the lookup finding a
  record or none (`cleared`: what the replay's lookup returns) — over every pattern, mode and admin
  flag, with and without the live incident context, on MCP tools (a tool of `NODE_CARD_MCP_ALLOW`
  and near misses of it among them), native tools, the other steps' tools and the empty name.

Replayed by `tool-policy.concrete.lean-conformance.test.ts` against the real modules, no mocks:

* `constants`: `NATIVE_BYPASS_TOOLS`, `NATIVE_WRITE_TOOLS`, `TOOL_POLICY_MATCHERS` and
  `INCIDENT_TOOL_POLICY_MATCHERS` as the model has them.
* `concrete`: real tool calls, some in an incident session. Each lists the primitive calls the
  policy makes for it, with the values the test first checks against the real primitives; the
  model's input is built from the same values, so a vector cannot assert one thing and model
  another. The sensitive-path entry is the model's `sensitiveCall` for the case's input, and the
  devops-secret entry, listed first for every case whose tool consults that check, the model's
  `devopsCall`; neither is written by hand. The last of them (`accountCases`, #1578 D1) call the
  dev-tools gh tool with an `account` key: the two forms allowed, out-of-form argvs and malformed
  names refused, for admins too. Their `ghArgv` is the refusal the real `isAccountName` and
  `classifyAccountGhArgv` give, byte for byte, which only an unmocked replay can hold them to.

Run by `scripts/verification/lean-verify.sh` (`lake env lean --run`); the output is
`verification/vectors/tool-policy.json`.
-/

namespace SomaVerify.ToolPolicy.Vectors

open SomaVerify SomaVerify.ToolPolicy

/-! ## JSON for the values the tests pass to the TS or compare with its result -/

def modeName : Mode → String
  | .auto => "auto"
  | .bypass => "bypass"
  | .legacy => "legacy"

def decisionName : Decision → String
  | .allow => "allow"
  | .deny => "deny"
  | .classify => "classify"
  | .pass => "pass"

/-- An optional string property: present with its value, or left out. -/
def opt (key : String) : Option String → List (String × Json)
  | some v => [(key, .str v)]
  | none => []

def strs (xs : List String) : Json :=
  .arr (xs.map .str)

/-- `ToolPolicyResult`, without the properties the TS leaves `undefined`. -/
def resultJson (r : Result) : Json :=
  .obj ([("decision", .str (decisionName r.decision)), ("reason", .str r.reason)] ++
    opt "denyMessage" r.denyMessage ++
    match r.matchedRuleIds with
    | some ids => [("matchedRuleIds", strs ids)]
    | none => [])

def sensitiveJson (s : SensitivePathResult) : Json :=
  .obj ([("isSensitive", .bool s.isSensitive)] ++ opt "reason" s.reason)

def prIssueJson (p : PrIssueGuardResult) : Json :=
  .obj ([("blocked", .bool p.blocked)] ++ opt "reason" p.reason ++ opt "message" p.message)

def bashJson (b : BashPermission) : Json :=
  .obj [("decision", .str (match b.decision with | .allow => "allow" | .ask => "ask")),
    ("matchedRuleIds", strs b.matchedRuleIds)]

def mcpJson : Option String → Json
  | some s => .str s
  | none => .null

/-- A devops-secret call as the tests expect it: the check's name and its arguments; `null` for no
call. -/
def devopsCallJson : Option DevopsCall → Json
  | some (.command command) =>
    .obj [("fn", .str "checkDevopsSecretCommand"), ("args", strs [command])]
  | some (.path filePath) => .obj [("fn", .str "checkDevopsSecretPath"), ("args", strs [filePath])]
  | some (.glob pattern basePath) =>
    .obj [("fn", .str "checkDevopsSecretGlob"), ("args", strs [pattern, basePath])]
  | none => .null

/-- A sensitive-path call as the tests expect it: the check's name and its arguments, a Glob base
path that is `undefined` written as `null`; `null` for no call. -/
def sensitiveCallJson : Option SensitiveCall → Json
  | some (.bash command) => .obj [("fn", .str "checkBashSensitivePaths"), ("args", strs [command])]
  | some (.path filePath) => .obj [("fn", .str "checkSensitivePath"), ("args", strs [filePath])]
  | some (.glob pattern basePath) =>
    .obj [("fn", .str "checkSensitiveGlob"), ("args", .arr [.str pattern, (basePath.map .str).getD .null])]
  | none => .null

/-- `IncidentReadOnlyContext`, with the TS field name. -/
def incidentJson (inc : IncidentReadOnly) : Json :=
  .obj [("allowedMcpTools", strs inc.allowedMcpTools)]

/-- The `incidentReadOnly` property: present with its value, or left out. -/
def incidentProp : Option IncidentReadOnly → List (String × Json)
  | some inc => [("incidentReadOnly", incidentJson inc)]
  | none => []

/-- The `checkNativeWrite` property: what `ctx.checkNativeWrite` returns (`null` for `none`), or
left out when the property is undefined. -/
def nativeWriteProp : Option (Option String) → List (String × Json)
  | some v => [("checkNativeWrite", (v.map .str).getD .null)]
  | none => []

/-- The `checkPlanPending` property: what `ctx.checkPlanPending` returns (`null` for `none`), or
left out when the property is undefined. -/
def planProp : Option (Option String) → List (String × Json)
  | some v => [("checkPlanPending", (v.map .str).getD .null)]
  | none => []

/-- `NodeTurnStage` as the replay builds it: `cleared` is what its lookup returns (`null` for none). -/
def stageJson : NodeStage → Json
  | .hook ownerTurn => .obj [("at", .str "hook"), ("ownerTurn", .bool ownerTurn)]
  | .endpoint alive cleared =>
    .obj [("at", .str "endpoint"), ("turnAlive", .bool alive), ("cleared", (cleared.map .str).getD .null)]

/-- The `nodeTurn` property (#1531): present with its node id (and #1532's stage, when set), or left out. -/
def nodeProp : Option String → Option NodeStage → List (String × Json)
  | some n, some s => [("nodeTurn", .obj [("nodeId", .str n), ("stage", stageJson s)])]
  | some n, none => [("nodeTurn", .obj [("nodeId", .str n)])]
  | none, _ => []

def cardDecisionName : CardDecision → String
  | .allow => "allow"
  | .deny => "deny"
  | .classify => "classify"
  | .pass => "pass"
  | .ask => "ask"

/-- A `CardResult` as the TS object (#1532); for a result of the tiers, `resultJson`'s object. -/
def cardResultJson (r : CardResult) : Json :=
  .obj ([("decision", .str (cardDecisionName r.decision)), ("reason", .str r.reason)] ++
    opt "denyMessage" r.denyMessage ++
    (match r.matchedRuleIds with
    | some ids => [("matchedRuleIds", strs ids)]
    | none => []) ++
    opt "clearance" r.clearance)

def primsJson (p : Primitives) : Json :=
  .obj [("ssh", .bool p.ssh), ("sensitive", sensitiveJson p.sensitive),
    ("crossUser", .bool p.crossUser), ("mcpDenied", mcpJson p.mcpDenied),
    ("prIssue", prIssueJson p.prIssue), ("bash", bashJson p.bash),
    ("devopsSecret", mcpJson p.devopsSecret), ("envSkillDenied", mcpJson p.envSkillDenied),
    ("envMcpDenied", mcpJson p.envMcpDenied), ("ghArgv", mcpJson p.ghArgv)]

/-! ## Mocked rows -/

/-- A context and the primitive values its calls share. -/
structure Row where
  mode : Mode
  isAdmin : Bool
  aborted : Bool
  handoff : Bool
  prims : Primitives
  /-- `ctx.incidentReadOnly`; `none` leaves it undefined -/
  incident : Option IncidentReadOnly := none
  /-- what `ctx.checkNativeWrite` returns; `none` leaves it undefined -/
  nativeWrite : Option (Option String) := none
  /-- what `ctx.checkPlanPending` returns; `none` leaves it undefined -/
  plan : Option (Option String) := none
  /-- `ctx.nodeTurn.nodeId`; `none` leaves `ctx.nodeTurn` undefined (#1531) -/
  node : Option String := none
  /-- `ctx.nodeTurn.stage`; `none` leaves it undefined (#1532) -/
  stage : Option NodeStage := none

/-- A call: the tool name and the exact `toolInput` handed to the TS (`none` is `undefined`). -/
structure Call where
  tool : String
  input : Option Json

def Row.toInput (r : Row) (c : Call) : Input :=
  { toolName := c.tool, command := jsonField "command" c.input,
    filePath := jsonField "file_path" c.input, pattern := jsonField "pattern" c.input,
    path := jsonField "path" c.input, isAdmin := r.isAdmin, mode := r.mode,
    aborted := r.aborted, handoff := r.handoff, prims := r.prims }

/-- `ghArgvCall: true` when the policy calls `classifyGhArgv` for the call; left out otherwise. -/
def ghArgvCallProp (i : Input) : List (String × Json) :=
  if ghArgvCall i then [("ghArgvCall", .bool true)] else []

def callJson (r : Row) (c : Call) : Json :=
  .obj ([("tool", .str c.tool), ("input", c.input.getD .null),
    ("sensitiveCall", sensitiveCallJson (sensitiveCall (r.toInput c))),
    ("devopsCall", devopsCallJson (devopsCall (r.toInput c)))] ++
    ghArgvCallProp (r.toInput c) ++
    [("expect",
      cardResultJson (evaluateToolPolicyCard r.node r.stage r.nativeWrite r.plan r.incident (r.toInput c)))])

def rowJson (kind : String) (calls : List Call) (r : Row) : Json :=
  .obj ([("kind", .str kind), ("mode", .str (modeName r.mode)), ("isAdmin", .bool r.isAdmin),
    ("aborted", .bool r.aborted), ("handoff", .bool r.handoff), ("prims", primsJson r.prims)] ++
    incidentProp r.incident ++ nativeWriteProp r.nativeWrite ++ planProp r.plan ++ nodeProp r.node r.stage ++
    [("calls", .arr (calls.map (callJson r)))])

/-- Every primitive silent: nothing sensitive, no deny reason, not blocked, not dangerous. -/
def quiet : Primitives :=
  { ssh := false, sensitive := { isSensitive := false }, crossUser := false, mcpDenied := none,
    prIssue := { blocked := false }, bash := { decision := .allow, matchedRuleIds := [] },
    devopsSecret := none, envSkillDenied := none }

def devopsReason : String := "devops-reason"

def sensitiveHit : SensitivePathResult :=
  { isSensitive := true, reason := some "sensitive-reason" }

def mcpReason : String := "mcp-reason"

def envSkillReason : String := "acme-env:post-deploy"

/-- A block with a `PrIssueGuardReason` and a message. -/
def prBlocked : PrIssueGuardResult :=
  { blocked := true, reason := some "missing-closes-issue", message := some "pr-message" }

def bashAsk : BashPermission :=
  { decision := .ask, matchedRuleIds := ["rule-a"] }

def bools : List Bool := [false, true]

def modes : List Mode := [.auto, .bypass, .legacy]

/-- The 128 combinations of the seven primitive values. -/
def tablePrims : List Primitives :=
  bools.flatMap fun ssh =>
  bools.flatMap fun sensitive =>
  bools.flatMap fun crossUser =>
  bools.flatMap fun mcp =>
  bools.flatMap fun pr =>
  bools.flatMap fun ask =>
  bools.map fun devops =>
    { ssh,
      sensitive := if sensitive then sensitiveHit else quiet.sensitive,
      crossUser,
      mcpDenied := if mcp then some mcpReason else none,
      prIssue := if pr then prBlocked else quiet.prIssue,
      bash := if ask then bashAsk else quiet.bash,
      devopsSecret := if devops then some devopsReason else none }

/-- The truth table's rows: mode × `isAdmin` × `aborted` × handoff × `tablePrims`. -/
def tableRows : List Row :=
  modes.flatMap fun mode =>
  bools.flatMap fun isAdmin =>
  bools.flatMap fun aborted =>
  bools.flatMap fun handoff =>
  tablePrims.map fun prims => { mode, isAdmin, aborted, handoff, prims }

/-- An empty tool input, `{}`. -/
def empty : Option Json := some (.obj [])

/-- A Grep input whose `path` is a non-empty string, so the sensitive-path check runs. -/
def grepPath : Option Json := some (.obj [("path", .str "/tmp/U0VECTOR01/src")])

/-- One call per path through the TS tests on the tool name. -/
def tableCalls : List Call :=
  [⟨"Bash", empty⟩, ⟨"Read", empty⟩, ⟨"Glob", empty⟩, ⟨"Grep", grepPath⟩, ⟨"Grep", empty⟩,
    ⟨"Write", empty⟩, ⟨prCreateMcpTool, empty⟩, ⟨"mcp__server-tools__db_query", empty⟩,
    ⟨"Skill", empty⟩]

/-- Every native tool, then names that must not be mistaken for Bash, a native tool or the
PR-create tool, and names that must count as `mcp__` tools. `"Bаsh"` has a Cyrillic `а`. -/
def toolNames : List Call :=
  nativeBypassTools.map (fun t => ⟨t, if t = "Grep" then grepPath else empty⟩) ++
  ["Bash", prCreateMcpTool, "mcp__server-tools__db_query", "mcp__x__y", "mcp__",
    "mcp__github__create_pull_requests", "mcp__github__create_pull_reques", "bash", "BASH",
    "Bash ", " Bash", "BashOutput", "Bаsh", "read", "WRITE", "Grep2", "Web Fetch", "mcp_",
    "mcp_github_create_pull_request", "MCP__x__y", "xmcp__y", "", "Skill", "ExitPlanMode",
    "AskUserQuestion"].map (fun t => ⟨t, empty⟩)

def allFiring : Primitives :=
  { ssh := true, sensitive := sensitiveHit, crossUser := true, mcpDenied := some mcpReason,
    prIssue := prBlocked, bash := bashAsk, devopsSecret := some devopsReason,
    envSkillDenied := some envSkillReason }

/-- `(aborted, handoff, prims)`: nothing firing, each deny condition's inputs alone, a dangerous
Bash alone, and everything at once. -/
def patterns : List (Bool × Bool × Primitives) :=
  [(false, false, quiet),
    (true, false, quiet),
    (false, false, { quiet with devopsSecret := some devopsReason }),
    (false, false, { quiet with devopsSecret := some "secret store path" }),
    (false, false, { quiet with devopsSecret := some "approval record" }),
    (false, false, { quiet with ssh := true }),
    (false, false, { quiet with sensitive := sensitiveHit }),
    (false, false, { quiet with crossUser := true }),
    (false, false, { quiet with mcpDenied := some mcpReason }),
    (false, true, { quiet with prIssue := prBlocked }),
    (false, false, { quiet with bash := bashAsk }),
    (false, false, { quiet with envSkillDenied := some envSkillReason }),
    (true, true, allFiring)]

def namesRows : List Row :=
  modes.flatMap fun mode =>
  bools.flatMap fun isAdmin =>
  patterns.map fun (aborted, handoff, prims) => { mode, isAdmin, aborted, handoff, prims }

/-- A non-admin auto-mode row without abort or handoff. -/
def autoRow (prims : Primitives) : Row :=
  { mode := .auto, isAdmin := false, aborted := false, handoff := false, prims }

def sensitiveCalls : List Call :=
  [⟨"Bash", empty⟩, ⟨"Read", empty⟩, ⟨"Glob", empty⟩, ⟨"Grep", grepPath⟩, ⟨"Write", empty⟩]

def mcpCalls : List Call :=
  [⟨"mcp__server-tools__db_query", empty⟩, ⟨prCreateMcpTool, empty⟩, ⟨"mcp__", empty⟩,
    ⟨"Bash", empty⟩, ⟨"Read", empty⟩]

/-- Every tool the devops-secret check covers, a native tool and `mcp__` tools it does not, and a
tool the policy does not govern. -/
def devopsCalls : List Call :=
  [⟨"Bash", empty⟩, ⟨"Read", empty⟩, ⟨"Edit", empty⟩, ⟨"Write", empty⟩, ⟨"Grep", grepPath⟩,
    ⟨"Grep", empty⟩, ⟨"Glob", empty⟩, ⟨"NotebookEdit", empty⟩, ⟨prCreateMcpTool, empty⟩,
    ⟨"mcp__server-tools__db_query", empty⟩, ⟨"Skill", empty⟩]

/-- The `Skill` tool with and without a `skill` input, the tools before it in the deny tier, an
`mcp__` tool and a tool the policy does not govern. -/
def envSkillCalls : List Call :=
  [⟨"Skill", some (.obj [("skill", .str "acme-env:post-deploy"), ("args", .str "--preflight")])⟩,
    ⟨"Skill", empty⟩, ⟨"Skill", none⟩, ⟨"Bash", empty⟩, ⟨"Read", empty⟩, ⟨"Glob", empty⟩,
    ⟨"Grep", grepPath⟩, ⟨"Write", empty⟩, ⟨"Edit", empty⟩, ⟨"NotebookEdit", empty⟩,
    ⟨"mcp__server-tools__db_query", empty⟩, ⟨"ExitPlanMode", empty⟩, ⟨"skill", empty⟩]

def prCalls : List Call :=
  [⟨"Bash", empty⟩, ⟨prCreateMcpTool, empty⟩, ⟨"Read", empty⟩,
    ⟨"mcp__server-tools__db_query", empty⟩]

/-- Grep `path` values of every kind `typeof v === 'string' && v` distinguishes, and undefined
tool inputs for the tools whose checks read the input. -/
def pathCalls : List Call :=
  [⟨"Grep", some (.obj [("path", .str "")])⟩, ⟨"Grep", some (.obj [("path", .str " ")])⟩,
    ⟨"Grep", some (.obj [("path", .num 7)])⟩, ⟨"Grep", some (.obj [("path", .null)])⟩,
    ⟨"Grep", some (.obj [("path", .bool true)])⟩, ⟨"Grep", some (.obj [("path", .obj [])])⟩,
    ⟨"Grep", some (.obj [("pattern", .str "TODO")])⟩, ⟨"Grep", none⟩, ⟨"Grep", grepPath⟩,
    ⟨"Read", none⟩, ⟨"Glob", none⟩, ⟨"Bash", none⟩, ⟨"Write", none⟩]

/-- The devops-secret check firing together with the ssh, sensitive-path and cross-user checks. -/
def devopsWithOthers : Primitives :=
  { quiet with devopsSecret := some devopsReason, sensitive := sensitiveHit, crossUser := true,
               ssh := true }

def boundaryRows : List (Row × List Call) :=
  ([{ isSensitive := true }, { isSensitive := true, reason := some "" },
      { isSensitive := false, reason := some "ignored-reason" }] : List SensitivePathResult).map
    (fun s => (autoRow { quiet with sensitive := s }, sensitiveCalls)) ++
  [(autoRow { quiet with mcpDenied := some "" }, mcpCalls),
    ({ autoRow { quiet with mcpDenied := some "" } with isAdmin := true }, mcpCalls)] ++
  ([.auto, .bypass, .legacy] : List Mode).flatMap (fun mode =>
    [({ autoRow { quiet with envSkillDenied := some "" } with mode }, envSkillCalls),
      ({ autoRow { quiet with envSkillDenied := some envSkillReason } with mode, isAdmin := true },
        envSkillCalls),
      ({ autoRow { allFiring with envSkillDenied := some envSkillReason } with mode, handoff := true },
        envSkillCalls)]) ++
  [(autoRow { quiet with devopsSecret := some "" }, devopsCalls),
    ({ autoRow { quiet with devopsSecret := some "" } with isAdmin := true, mode := .bypass },
      devopsCalls),
    ({ autoRow devopsWithOthers with mode := .legacy }, devopsCalls)] ++
  ([{ blocked := true }, { blocked := true, reason := some "wrong-issue-number" },
      { blocked := true, message := some "pr-message" },
      { blocked := true, reason := some "", message := some "" },
      { blocked := false, reason := some "wrong-issue-number", message := some "pr-message" }] :
      List PrIssueGuardResult).map
    (fun p => ({ mode := .bypass, isAdmin := false, aborted := false, handoff := true,
                 prims := { quiet with prIssue := p } }, prCalls)) ++
  ([{ decision := .ask, matchedRuleIds := [] },
      { decision := .ask, matchedRuleIds := ["rule-a", "rule-b", "rule-c"] },
      { decision := .allow, matchedRuleIds := ["rule-a"] }] : List BashPermission).map
    (fun b => (autoRow { quiet with bash := b }, [⟨"Bash", empty⟩, ⟨"Bash", none⟩])) ++
  [(autoRow { quiet with sensitive := sensitiveHit }, pathCalls),
    ({ autoRow { quiet with sensitive := sensitiveHit } with isAdmin := true }, pathCalls)]

/-- A tool input with the given properties. -/
def inputOf (props : List (String × Json)) : Option Json :=
  some (.obj props)

/-- Inputs that differ only in the properties the sensitive-path call takes its arguments from:
a string, the empty string, other values and a missing property, often with the other candidate
properties present, so an argument read from the wrong property changes the call. The first two
Glob inputs are the pair a reviewer found the phase-1 model could not tell apart. -/
def argumentCalls : List Call :=
  [⟨"Glob", inputOf [("pattern", .str "*"), ("path", .str "SECRETBASE")]⟩,
    ⟨"Glob", inputOf [("pattern", .str "*"), ("path", .str "/tmp")]⟩,
    ⟨"Glob", inputOf [("pattern", .str "*"), ("path", .str "")]⟩,
    ⟨"Glob", inputOf [("pattern", .str "*"), ("path", .num 7)]⟩,
    ⟨"Glob", inputOf [("pattern", .str "*"), ("path", .null)]⟩,
    ⟨"Glob", inputOf [("pattern", .str "*"), ("path", .obj [])]⟩,
    ⟨"Glob", inputOf [("pattern", .str "*")]⟩,
    ⟨"Glob", inputOf [("pattern", .str ""), ("path", .str "/tmp")]⟩,
    ⟨"Glob", inputOf [("pattern", .num 7), ("path", .str "/tmp")]⟩,
    ⟨"Glob", inputOf [("path", .str "/tmp")]⟩,
    ⟨"Glob", inputOf [("pattern", .str "*"), ("path", .str "/tmp"), ("file_path", .str "/x"),
      ("command", .str "cat /y")]⟩,
    ⟨"Read", inputOf [("file_path", .str "/a")]⟩,
    ⟨"Read", inputOf [("file_path", .str "/a"), ("path", .str "/b"), ("pattern", .str "/c")]⟩,
    ⟨"Read", inputOf [("file_path", .str "")]⟩,
    ⟨"Read", inputOf [("file_path", .num 7)]⟩,
    ⟨"Read", inputOf [("file_path", .null)]⟩,
    ⟨"Read", inputOf [("path", .str "/b")]⟩,
    ⟨"Bash", inputOf [("command", .str "cat /a")]⟩,
    ⟨"Bash", inputOf [("command", .str "cat /a"), ("file_path", .str "/b"), ("path", .str "/c")]⟩,
    ⟨"Bash", inputOf [("command", .str "")]⟩,
    ⟨"Bash", inputOf [("command", .num 7)]⟩,
    ⟨"Bash", inputOf [("command", .obj [])]⟩,
    ⟨"Bash", inputOf [("file_path", .str "/b")]⟩,
    ⟨"Grep", inputOf [("path", .str "/a"), ("file_path", .str "/b"), ("pattern", .str "TODO")]⟩,
    ⟨"Grep", inputOf [("file_path", .str "/b"), ("pattern", .str "TODO")]⟩,
    ⟨"Grep", inputOf [("path", .num 7), ("file_path", .str "/b")]⟩,
    ⟨"Edit", inputOf [("file_path", .str "/a"), ("path", .str "/b"), ("command", .str "cat /c")]⟩,
    ⟨"Edit", inputOf [("path", .str "/b"), ("pattern", .str "/c")]⟩,
    ⟨"Edit", inputOf [("file_path", .null)]⟩,
    ⟨"Write", inputOf [("file_path", .str "/a"), ("pattern", .str "/c")]⟩,
    ⟨"Write", inputOf [("file_path", .num 7), ("path", .str "/b")]⟩,
    ⟨"Write", inputOf [("file_path", .str "")]⟩]

/-- The argument calls, for a non-admin whose sensitive-path check comes back clear and one whose
check comes back sensitive. -/
def argumentRows : List Row :=
  [autoRow quiet, autoRow { quiet with sensitive := sensitiveHit },
    autoRow { quiet with devopsSecret := some devopsReason }]

/-- The one tool an incident attempt may call, `INCIDENT_EVIDENCE_TOOL`
(src/incident/sdk-options.ts:66). -/
def evidenceTool : String := "mcp__incident_evidence__collect"

/-- The live allowlist (src/incident/sdk-options.ts:389), two exact names, and lists that must
allow nothing beyond the exact `mcp__` names they hold: empty, a wildcard-looking entry, a prefix
of the evidence tool, native tool names with the bare `mcp__` prefix, and the PR-create tool,
which the PR-issue guard still checks first. -/
def incidentAllowLists : List IncidentReadOnly :=
  [{ allowedMcpTools := [evidenceTool] },
    { allowedMcpTools := [evidenceTool, "mcp__server-tools__db_query"] },
    { allowedMcpTools := [] },
    { allowedMcpTools := ["mcp__incident_evidence__*"] },
    { allowedMcpTools := ["mcp__incident_evidence"] },
    { allowedMcpTools := ["Bash", "Read", "Glob", "Grep", "Write", "Task", "Agent", "Skill",
        "mcp__"] },
    { allowedMcpTools := [prCreateMcpTool] }]

/-- The allow-listed tools, near misses of them (a prefix, an extension, another tool of the same
server, case, a trailing space, the wildcard entry's own name, the bare prefix), the PR-create
tool, native tools including the subagent tools `Task` and `Agent`, and tools the policy does not
know. -/
def incidentCalls : List Call :=
  [⟨evidenceTool, some (.obj [("incident", .str "INC-42")])⟩,
    ⟨"mcp__server-tools__db_query", empty⟩,
    ⟨"mcp__incident_evidence__*", empty⟩,
    ⟨"mcp__incident_evidence", empty⟩,
    ⟨"mcp__incident_evidence__", empty⟩,
    ⟨"mcp__incident_evidence__collect_all", empty⟩,
    ⟨"mcp__incident_evidence__restart", empty⟩,
    ⟨"MCP__incident_evidence__collect", empty⟩,
    ⟨"mcp__incident_evidence__collect ", empty⟩,
    ⟨"mcp__", empty⟩,
    ⟨prCreateMcpTool, empty⟩,
    ⟨"Bash", empty⟩, ⟨"Read", empty⟩, ⟨"Glob", empty⟩, ⟨"Grep", grepPath⟩, ⟨"Write", empty⟩,
    ⟨"Task", empty⟩, ⟨"Agent", empty⟩, ⟨"Skill", empty⟩, ⟨"WebFetch", empty⟩,
    ⟨"SomeFutureTool", empty⟩, ⟨"", empty⟩]

/-- Every incident allowlist × `patterns` × mode × `isAdmin`. -/
def incidentRows : List Row :=
  incidentAllowLists.flatMap fun inc =>
  modes.flatMap fun mode =>
  bools.flatMap fun isAdmin =>
  patterns.map fun (aborted, handoff, prims) =>
    { mode, isAdmin, aborted, handoff, prims, incident := some inc }

/-- What `ctx.checkNativeWrite` returns on the `native-write` rows: inside, a reason, the empty
reason (still a denial: `outside !== null`). -/
def nativeWriteValues : List (Option String) :=
  [none, some "outside-reason", some ""]

/-- The three native write tools with a target, without one and with no input at all; near misses
of their names; and the tools the other steps look at. -/
def nativeWriteCalls : List Call :=
  [⟨"Write", some (.obj [("file_path", .str "/tmp/U0VECTOR01/a.txt"), ("content", .str "x")])⟩,
    ⟨"Edit", some (.obj [("file_path", .str "/tmp/U0VECTOR01/a.txt"), ("old_string", .str "a"),
      ("new_string", .str "b")])⟩,
    ⟨"NotebookEdit", some (.obj [("notebook_path", .str "/tmp/U0VECTOR01/n.ipynb"),
      ("new_source", .str "x")])⟩,
    ⟨"Artifact", some (.obj [("action", .str "read_asset"), ("url", .str "u"), ("asset_id", .str "a"),
      ("out_dir", .str "/tmp/U0VECTOR01")])⟩,
    ⟨"EnterWorktree", some (.obj [("name", .str "feat")])⟩,
    ⟨"Agent", some (.obj [("description", .str "d"), ("prompt", .str "p"), ("isolation", .str "worktree")])⟩,
    ⟨"Write", empty⟩, ⟨"Edit", none⟩, ⟨"Artifact", empty⟩, ⟨"Agent", empty⟩,
    ⟨"write", empty⟩, ⟨"WRITE", empty⟩, ⟨"Write ", empty⟩, ⟨"MultiEdit", empty⟩,
    ⟨"NotebookEdit2", empty⟩, ⟨"Edits", empty⟩, ⟨"mcp__x__Write", empty⟩, ⟨"artifact", empty⟩,
    ⟨"ExitWorktree", empty⟩, ⟨"Monitor", empty⟩,
    ⟨"Bash", empty⟩, ⟨"Read", some (.obj [("file_path", .str "/tmp/U0VECTOR01/a.txt")])⟩,
    ⟨"Glob", empty⟩, ⟨"Grep", grepPath⟩, ⟨"TodoWrite", empty⟩, ⟨"Task", empty⟩,
    ⟨"mcp__server-tools__db_query", empty⟩, ⟨prCreateMcpTool, empty⟩, ⟨"Skill", empty⟩,
    ⟨"", empty⟩]

/-- Every `nativeWriteValues` × `patterns` × mode × `isAdmin`, without and with the live incident
context. -/
def nativeWriteRows : List Row :=
  nativeWriteValues.flatMap fun v =>
  [none, some { allowedMcpTools := [evidenceTool] }].flatMap fun incident =>
  modes.flatMap fun mode =>
  bools.flatMap fun isAdmin =>
  patterns.map fun (aborted, handoff, prims) =>
    { mode, isAdmin, aborted, handoff, prims, incident, nativeWrite := some v }

/-! ## Plan mode (step 6c) -/

/-- What `ctx.checkPlanPending` returns on the `plan-pending` rows: clear, a reason, the empty
reason (still a denial: `planDenied !== null`). -/
def planValues : List (Option String) :=
  [none, some "plan-reason", some ""]

/-- Every `planValues` × `patterns` × mode × `isAdmin`, without and with the live incident
context: the step runs after every other deny step and before the incident and mode tiers. -/
def planRows : List Row :=
  planValues.flatMap fun v =>
  [none, some { allowedMcpTools := [evidenceTool] }].flatMap fun incident =>
  modes.flatMap fun mode =>
  bools.flatMap fun isAdmin =>
  patterns.map fun (aborted, handoff, prims) =>
    { mode, isAdmin, aborted, handoff, prims, incident, plan := some v }

/-! ## Node turns (step 0, #1531) -/

/-- Every `patterns` × mode × `isAdmin`, on a node, without and with the live incident context:
the step comes before every other, the incident tier included. The calls are the `native-write`
rows': the three refused writers, the other native write tools, near misses of the names, and the
tools of the other steps. -/
def nodeRows : List Row :=
  [none, some { allowedMcpTools := [evidenceTool] }].flatMap fun incident =>
  modes.flatMap fun mode =>
  bools.flatMap fun isAdmin =>
  patterns.map fun (aborted, handoff, prims) =>
    { mode, isAdmin, aborted, handoff, prims, incident, node := some "node_vector" }

/-- #1534 — node turns with the node's write boundary: every `nativeWriteValues` × `patterns` × mode ×
`isAdmin`, without the incident context. -/
def nodeBoundaryRows : List Row :=
  nativeWriteValues.flatMap fun v =>
  modes.flatMap fun mode =>
  bools.flatMap fun isAdmin =>
  patterns.map fun (aborted, handoff, prims) =>
    { mode, isAdmin, aborted, handoff, prims, nativeWrite := some v, node := some "node_vector" }

/-! ## Node cards (the node-card case, #1532) -/

/-- The stages a node card's call is judged at: the hook, and an endpoint alive or not, the lookup
finding a record or none. -/
def nodeStages : List NodeStage :=
  [.hook false, .hook true, .endpoint true none, .endpoint true (some "rec_vector"), .endpoint false none,
    .endpoint false (some "rec_vector")]

/-- MCP tools (one the tiers pass, the evidence tool the incident tier allows, #1534's listed tools and
near misses of one, a grant-checked one, the PR-create tool), native tools (one the mode allows, a refused writer, Bash for the classifier),
`Skill`, and the empty name. -/
def nodeCardCalls : List Call :=
  [⟨"mcp__model-command__run", some (.obj [("command", .str "GET_SESSION")])⟩, ⟨evidenceTool, empty⟩,
    ⟨"mcp__model-command__list", empty⟩, ⟨"mcp__slack-mcp__get_thread_messages", empty⟩,
    ⟨"mcp__model-command__lis", empty⟩, ⟨"MCP__model-command__list", empty⟩, ⟨"mcp__model-command__list ", empty⟩,
    ⟨"mcp__server-tools__db_query", empty⟩, ⟨prCreateMcpTool, empty⟩,
    ⟨"Read", some (.obj [("file_path", .str "/tmp/U0VECTOR01/a.txt")])⟩, ⟨"Write", empty⟩,
    ⟨"Bash", empty⟩, ⟨"Skill", empty⟩, ⟨"", empty⟩]

/-- Every stage × `patterns` × mode × `isAdmin`, without and with the live incident context, on a
node. -/
def nodeCardRows : List Row :=
  nodeStages.flatMap fun stage =>
  [none, some { allowedMcpTools := [evidenceTool] }].flatMap fun incident =>
  modes.flatMap fun mode =>
  bools.flatMap fun isAdmin =>
  patterns.map fun (aborted, handoff, prims) =>
    { mode, isAdmin, aborted, handoff, prims, incident, node := some "node_vector", stage := some stage }

/-! ## Environment plugin MCP tools (step 6d) -/

/-- What `ctx.checkEnvPluginMcpPermission` returns on the `env-plugin-mcp` rows: clear, a reason (an
environment plugin name), the empty reason (still a denial: `pluginDenied !== null`). -/
def envMcpValues : List (Option String) :=
  [none, some "acme-env", some ""]

/-- Tools of the `mcp__plugin_` prefix (an environment plugin's, another plugin's, the bare prefix),
near misses of the prefix (case, spacing, a missing or extra letter, no `__`), other `mcp__` tools
including the PR-create tool, and the tools of steps 6b and the mode tier. -/
def envMcpCalls : List Call :=
  [⟨"mcp__plugin_acme-env_browser__probe", some (.obj [("url", .str "https://example.test")])⟩,
    ⟨"mcp__plugin_acme-env_browser__probe", none⟩, ⟨"mcp__plugin_stv_srv__t", empty⟩,
    ⟨"mcp__plugin_", empty⟩, ⟨"mcp__plugin", empty⟩, ⟨"mcp__plugins_acme-env__probe", empty⟩,
    ⟨"mcp__pluginacme-env_browser__probe", empty⟩, ⟨"MCP__plugin_acme-env_browser__probe", empty⟩,
    ⟨"mcp__Plugin_acme-env_browser__probe", empty⟩, ⟨" mcp__plugin_acme-env_browser__probe", empty⟩,
    ⟨"xmcp__plugin_acme-env_browser__probe", empty⟩, ⟨"mcp_plugin_acme-env_browser__probe", empty⟩,
    ⟨"mcp__server-tools__db_query", empty⟩, ⟨prCreateMcpTool, empty⟩, ⟨"mcp__", empty⟩,
    ⟨"Skill", some (.obj [("skill", .str "acme-env:post-deploy")])⟩, ⟨"Bash", empty⟩,
    ⟨"Read", empty⟩, ⟨"Write", empty⟩, ⟨"ExitPlanMode", empty⟩]

/-- Every `envMcpValues` × `patterns` × mode × `isAdmin`, without and with the live incident
context: the step runs after step 6b, below the incident tier and above the mode tier. -/
def envMcpRows : List Row :=
  envMcpValues.flatMap fun v =>
  [none, some { allowedMcpTools := [evidenceTool, "mcp__plugin_acme-env_browser__probe"] }].flatMap
    fun incident =>
  modes.flatMap fun mode =>
  bools.flatMap fun isAdmin =>
  patterns.map fun (aborted, handoff, prims) =>
    { mode, isAdmin, aborted, handoff, prims := { prims with envMcpDenied := v }, incident }

/-! ## The dev-tools gh tool (steps 1b and 6, phase 9) -/

/-- An allowed `gh pr create` argv with this body. -/
def ghPrCreateArgs (body : String) : List String :=
  ["pr", "create", "-R", "acme/widgets", "--head", "feature/x", "--title", "x", "--body", body]

/-- What `classifyGhArgv` gives on the `dev-tools-gh` rows: an allowed argv, a refusal's reason, the
empty reason (still a refusal: the arm tests `ok`, not the reason). -/
def ghArgvValues : List (Option String) :=
  [none, some "gh-reason", some ""]

/-- The dev-tools gh tool with a read, with a PR create (step 6 asks the precondition about every call
of the tool in a handoff session), with an empty input, with no input, with a non-array `args`
and with a `command` beside `args` (the Bash devops-secret check must not read it); near misses of
its name (an extension, case, `_` for `-`, a trailing space, a plugin's tool of the same name); and
Bash and another `mcp__` tool. -/
def devToolsGhCalls : List Call :=
  [⟨devToolsGhTool, some (.obj [("args", strs ["pr", "view", "5", "-R", "acme/widgets"])])⟩,
    ⟨devToolsGhTool, some (.obj [("args", strs (ghPrCreateArgs "x"))])⟩,
    ⟨devToolsGhTool, empty⟩, ⟨devToolsGhTool, none⟩,
    ⟨devToolsGhTool, some (.obj [("args", .str "pr view 5")])⟩,
    ⟨devToolsGhTool, some (.obj [("args", strs ["auth", "token"]), ("command", .str "gh auth token")])⟩,
    ⟨"mcp__dev-tools__gh2", empty⟩, ⟨"mcp__dev-tools__GH", empty⟩, ⟨"mcp__dev_tools__gh", empty⟩,
    ⟨"mcp__dev-tools__gh ", empty⟩, ⟨"mcp__plugin_x_dev-tools__gh", empty⟩,
    ⟨"Bash", empty⟩, ⟨"mcp__server-tools__db_query", empty⟩]

/-- Every `ghArgvValues` × `patterns` × mode × `isAdmin`, without and with an incident context that
allow-lists the tool: the arm runs in step 1b, before every other step but the abort guard. -/
def devToolsGhRows : List Row :=
  ghArgvValues.flatMap fun v =>
  [none, some { allowedMcpTools := [evidenceTool, devToolsGhTool] }].flatMap fun incident =>
  modes.flatMap fun mode =>
  bools.flatMap fun isAdmin =>
  patterns.map fun (aborted, handoff, prims) =>
    { mode, isAdmin, aborted, handoff, prims := { prims with ghArgv := v }, incident }

/-! ## Constants -/

def constantsJson : Json :=
  .obj [("kind", .str "constants"), ("nativeBypassTools", strs nativeBypassTools),
    ("nativeWriteTools", strs nativeWriteTools),
    ("toolPolicyMatchers", strs toolPolicyMatchers),
    ("incidentToolPolicyMatchers",
      .arr (incidentToolPolicyMatchers.map fun m => (m.map .str).getD .null))]

/-! ## Concrete calls, replayed without mocks -/

/-- A primitive call a concrete case makes. Its expected value is taken from the case's `prims`,
the same values the model input is built from. -/
inductive Pre where
  | isSshCommand (command : String)
  /-- the sensitive-path call the model says the policy makes for the case's input
  (`sensitiveCall`); a case lists it only when there is one -/
  | sensitive
  | isCrossUserAccess (command user : String)
  /-- called with the case's tool name, tool input and handoff context -/
  | handlePrIssuePrecondition
  /-- called with the case's disabled rules as the `isRuleDisabled` predicate -/
  | bypassBashPermissionDecision (command : String)

/-- The session owner of every concrete case (the user id of `tool-policy.test.ts`). -/
def sessionUser : String := "U0PARITY01"

/-- Stands for `os.homedir()`. The test substitutes it before calling anything, so the vector
file names no home directory and holds on any machine. -/
def home : String := "{{HOME}}"

structure Concrete where
  name : String
  tool : String
  input : Json
  isAdmin : Bool := false
  mode : Mode
  aborted : Bool := false
  handoff : Option Json := none
  disabledRules : List String := []
  prims : Primitives := quiet
  /-- `ctx.incidentReadOnly`; `none` leaves it undefined -/
  incident : Option IncidentReadOnly := none
  pre : List Pre

def Concrete.toInput (c : Concrete) : Input :=
  { toolName := c.tool, command := jsonField "command" (some c.input),
    filePath := jsonField "file_path" (some c.input), pattern := jsonField "pattern" (some c.input),
    path := jsonField "path" (some c.input), isAdmin := c.isAdmin, mode := c.mode,
    aborted := c.aborted, handoff := c.handoff.isSome, prims := c.prims }

/-- The model's devops-secret call for a concrete case, with the value the case gives it; none when
the case's tool consults no such check. Listed first for every case that has one, so no case can
leave it out. -/
def devopsPreJson (c : Concrete) : List Json :=
  match devopsCallJson (devopsCall c.toInput) with
  | .obj fields => [.obj (fields ++ [("result", mcpJson c.prims.devopsSecret)])]
  | _ => []

/-- The model's sensitive-path call for a concrete case, with the value the case gives it. A case
that lists `.sensitive` without making a call gets `fn: "no-sensitive-call"`, which the test
rejects. -/
def sensitivePreJson (c : Concrete) : Json :=
  match sensitiveCallJson (sensitiveCall c.toInput) with
  | .obj fields => .obj (fields ++ [("result", sensitiveJson c.prims.sensitive)])
  | _ => .obj [("fn", .str "no-sensitive-call")]

def preJson (c : Concrete) : Pre → Json
  | .isSshCommand command =>
    .obj [("fn", .str "isSshCommand"), ("args", strs [command]), ("result", .bool c.prims.ssh)]
  | .sensitive => sensitivePreJson c
  | .isCrossUserAccess command user =>
    .obj [("fn", .str "isCrossUserAccess"), ("args", strs [command, user]),
      ("result", .bool c.prims.crossUser)]
  | .handlePrIssuePrecondition =>
    .obj [("fn", .str "handlePrIssuePrecondition"),
      ("args", .arr [.obj [("toolName", .str c.tool), ("toolInput", c.input),
        ("handoffContext", c.handoff.getD .null)]]),
      ("result", prIssueJson c.prims.prIssue)]
  | .bypassBashPermissionDecision command =>
    .obj [("fn", .str "bypassBashPermissionDecision"), ("args", strs [command]),
      ("disabledRules", strs c.disabledRules), ("result", bashJson c.prims.bash)]

def concreteJson (c : Concrete) : Json :=
  .obj [("kind", .str "concrete"), ("name", .str c.name), ("tool", .str c.tool),
    ("input", c.input),
    ("ctx", .obj ([("user", .str sessionUser), ("isAdmin", .bool c.isAdmin),
      ("mode", .str (modeName c.mode)), ("aborted", .bool c.aborted),
      ("handoffContext", c.handoff.getD .null), ("mcpDenied", mcpJson c.prims.mcpDenied),
      ("envSkillDenied", mcpJson c.prims.envSkillDenied),
      ("envMcpDenied", mcpJson c.prims.envMcpDenied),
      ("disabledRules", strs c.disabledRules)] ++ incidentProp c.incident)),
    ("pre", .arr (devopsPreJson c ++ c.pre.map (preJson c))),
    ("expect", resultJson (evaluateToolPolicyGh none none c.incident c.toInput))]

def bashInput (command : String) : Json :=
  .obj [("command", .str command)]

/-- The primitives a Bash call consults, in the order the policy consults them. -/
def bashPre (command : String) : List Pre :=
  [.isSshCommand command, .sensitive, .isCrossUserAccess command sessionUser,
    .bypassBashPermissionDecision command]

/-- The primitives a Bash call consults before the incident tier, in that order:
`bypassBashPermissionDecision` belongs to the mode tier, which an incident session never
reaches. -/
def incidentBashPre (command : String) : List Pre :=
  [.isSshCommand command, .sensitive, .isCrossUserAccess command sessionUser]

def issueUrl : String := "https://github.com/2lab-ai/soma-work/issues/696"

/-- The blocking handoff context of `tool-policy.test.ts`, with a `handoffKind` from the
`HandoffKind` union: a GitHub source issue, so a PR body must contain `Closes #696`. -/
def blockingHandoff : Json :=
  .obj [("handoffKind", .str "plan-to-work"), ("sourceIssueUrl", .str issueUrl),
    ("escapeEligible", .bool false), ("tier", .null), ("issueRequiredByUser", .bool false),
    ("parentEpicUrl", .null), ("chainId", .str "chain-1"), ("hopBudget", .num 3)]

/-- U+1F6AB NO ENTRY SIGN, which starts every PR-issue block message (pr-issue-guard.ts:188). -/
def noEntrySign : Char := Char.ofNat 0x1F6AB

/-- `Char.ofNat` maps an invalid code point to U+0000; this one is valid. -/
theorem noEntrySign_spec : noEntrySign.toNat = 0x1F6AB := by
  decide

/-- `formatBlockMessage(reason, blockingHandoff, tool)` — pr-issue-guard.ts:180-277 — for the
given cause-and-fix lines. -/
def blockMessage (tool reason : String) (causeAndFix : List String) : String :=
  "\n".intercalate
    ([String.singleton noEntrySign ++
        " PR creation blocked: handoff session lacks linked-issue evidence.",
      "", "Tool: " ++ tool, "Reason: " ++ reason, "",
      "handoffContext:", "  sourceIssueUrl: " ++ issueUrl, "  escapeEligible: false",
      "  issueRequiredByUser: false", "  chainId: chain-1", ""] ++ causeAndFix)

def ghPrCreateNoMarker : String := "gh pr create --title x --body \"no marker\""

def ghPrCreateCloses : String := "gh pr create --body \"Closes #696\""

def missingClosesMessage (tool : String) : String :=
  blockMessage tool "missing-closes-issue"
    ["Cause: handoff session has `sourceIssueUrl=" ++ issueUrl ++ "` but the PR body does",
      "not contain `Closes #696`.",
      "",
      "Fix: include `Closes #696` in the PR body. Use inline content (literal string or",
      "heredoc) — shell variable indirection (`--body \"$VAR\"`) is not visible to the static check."]

def unknownShapeMessage : String :=
  blockMessage prCreateMcpTool "unknown-tool-shape"
    ["Cause: tool input did not have the expected shape (missing or non-string body field).",
      "Cannot validate marker presence.",
      "",
      "Fix: ensure the tool call provides a string body field."]

/-- The one sensitive path the concrete cases use, spelled plainly (no `..`, `.`, `//`, `~` or
`$HOME` forms, which the sensitive-path check may normalize differently over time). -/
def sshKey : String := home ++ "/.ssh/id_rsa"

/-- What the sensitive-path checks return for `sshKey`. -/
def sshKeySensitive : SensitivePathResult :=
  { isSensitive := true, reason := some ("Access to " ++ home ++ "/.ssh/ is restricted") }

def rmRules : List String := ["rm-recursive", "rm-force"]

/-- The devops broker's data root and code root (`devops-secret-guard.ts`). -/
def brokerData : String := "/usr/local/var/soma-devops"

def brokerCode : String := "/usr/local/libexec/soma-devops"

/-- The incident context of a live incident attempt (src/incident/sdk-options.ts:389). -/
def liveIncident : IncidentReadOnly :=
  { allowedMcpTools := [evidenceTool] }

def concreteCases : List Concrete :=
  [{ name := "read-sensitive-nonadmin-auto", tool := "Read",
     input := .obj [("file_path", .str sshKey)], mode := .auto,
     prims := { quiet with sensitive := sshKeySensitive }, pre := [.sensitive] },
   { name := "read-sensitive-admin-bypass", tool := "Read",
     input := .obj [("file_path", .str sshKey)], isAdmin := true, mode := .bypass,
     prims := { quiet with sensitive := sshKeySensitive }, pre := [.sensitive] },
   { name := "read-safe-legacy", tool := "Read",
     input := .obj [("file_path", .str ("/tmp/" ++ sessionUser ++ "/notes.txt"))],
     mode := .legacy, pre := [.sensitive] },
   { name := "grep-sensitive-nonadmin-auto", tool := "Grep",
     input := .obj [("pattern", .str "BEGIN"), ("path", .str sshKey)], mode := .auto,
     prims := { quiet with sensitive := sshKeySensitive }, pre := [.sensitive] },
   { name := "glob-sensitive-nonadmin-bypass", tool := "Glob",
     input := .obj [("pattern", .str sshKey)], mode := .bypass,
     prims := { quiet with sensitive := sshKeySensitive }, pre := [.sensitive] },
   { name := "glob-sensitive-base-nonadmin-auto", tool := "Glob",
     input := .obj [("pattern", .str "*"), ("path", .str (home ++ "/.ssh"))], mode := .auto,
     prims := { quiet with sensitive := sshKeySensitive }, pre := [.sensitive] },
   { name := "glob-safe-base-nonadmin-auto", tool := "Glob",
     input := .obj [("pattern", .str "*"), ("path", .str "/tmp")], mode := .auto,
     pre := [.sensitive] },
   { name := "bash-ssh-nonadmin-bypass", tool := "Bash", input := bashInput "ssh prod-host",
     mode := .bypass, prims := { quiet with ssh := true }, pre := bashPre "ssh prod-host" },
   { name := "bash-ssh-admin-auto", tool := "Bash", input := bashInput "ssh prod-host",
     isAdmin := true, mode := .auto, prims := { quiet with ssh := true },
     pre := bashPre "ssh prod-host" },
   { name := "bash-cross-user-admin-bypass", tool := "Bash",
     input := bashInput "cat /tmp/U0OTHERUSR9/secret", isAdmin := true, mode := .bypass,
     prims := { quiet with crossUser := true }, pre := bashPre "cat /tmp/U0OTHERUSR9/secret" },
   { name := "bash-cross-user-nonadmin-legacy", tool := "Bash",
     input := bashInput "cat /tmp/U0OTHERUSR9/secret", mode := .legacy,
     prims := { quiet with crossUser := true }, pre := bashPre "cat /tmp/U0OTHERUSR9/secret" },
   { name := "bash-rm-auto-classify", tool := "Bash", input := bashInput "rm -rf /tmp/x",
     mode := .auto, prims := { quiet with bash := { decision := .ask, matchedRuleIds := rmRules } },
     pre := bashPre "rm -rf /tmp/x" },
   { name := "bash-rm-auto-rules-disabled", tool := "Bash", input := bashInput "rm -rf /tmp/x",
     mode := .auto, disabledRules := rmRules, pre := bashPre "rm -rf /tmp/x" },
   { name := "bash-rm-bypass", tool := "Bash", input := bashInput "rm -rf /tmp/x",
     mode := .bypass, prims := { quiet with bash := { decision := .ask, matchedRuleIds := rmRules } },
     pre := bashPre "rm -rf /tmp/x" },
   { name := "bash-rm-legacy", tool := "Bash", input := bashInput "rm -rf /tmp/x",
     mode := .legacy, prims := { quiet with bash := { decision := .ask, matchedRuleIds := rmRules } },
     pre := bashPre "rm -rf /tmp/x" },
   { name := "bash-ls-auto", tool := "Bash", input := bashInput "ls", mode := .auto,
     pre := bashPre "ls" },
   { name := "bash-ls-aborted-bypass", tool := "Bash", input := bashInput "ls", mode := .bypass,
     aborted := true, pre := bashPre "ls" },
   { name := "mcp-denied-nonadmin-auto", tool := "mcp__server-tools__db_query", input := .obj [],
     mode := .auto, prims := { quiet with mcpDenied := some "no active grant" }, pre := [] },
   { name := "mcp-denied-admin-auto", tool := "mcp__server-tools__db_query", input := .obj [],
     isAdmin := true, mode := .auto, prims := { quiet with mcpDenied := some "no active grant" },
     pre := [] },
   { name := "pr-create-bash-blocked-bypass", tool := "Bash", input := bashInput ghPrCreateNoMarker,
     mode := .bypass, handoff := some blockingHandoff,
     prims := { quiet with prIssue := { blocked := true, reason := some "missing-closes-issue",
                                        message := some (missingClosesMessage "Bash") } },
     pre := bashPre ghPrCreateNoMarker ++ [.handlePrIssuePrecondition] },
   { name := "pr-create-bash-closes-auto", tool := "Bash", input := bashInput ghPrCreateCloses,
     mode := .auto, handoff := some blockingHandoff,
     pre := bashPre ghPrCreateCloses ++ [.handlePrIssuePrecondition] },
   { name := "pr-create-mcp-no-body-auto", tool := prCreateMcpTool,
     input := .obj [("title", .str "x")], mode := .auto, handoff := some blockingHandoff,
     prims := { quiet with prIssue := { blocked := true, reason := some "unknown-tool-shape",
                                        message := some unknownShapeMessage } },
     pre := [.handlePrIssuePrecondition] },
   { name := "pr-create-dev-tools-gh-blocked-nonadmin-auto", tool := devToolsGhTool,
     input := .obj [("args", strs (ghPrCreateArgs "no marker"))], mode := .auto,
     handoff := some blockingHandoff,
     prims := { quiet with prIssue := { blocked := true, reason := some "missing-closes-issue",
                                        message := some (missingClosesMessage devToolsGhTool) } },
     pre := [.handlePrIssuePrecondition] },
   { name := "pr-create-dev-tools-gh-blocked-admin-bypass", tool := devToolsGhTool,
     input := .obj [("args", strs (ghPrCreateArgs "no marker"))], isAdmin := true, mode := .bypass,
     handoff := some blockingHandoff,
     prims := { quiet with prIssue := { blocked := true, reason := some "missing-closes-issue",
                                        message := some (missingClosesMessage devToolsGhTool) } },
     pre := [.handlePrIssuePrecondition] },
   { name := "pr-create-dev-tools-gh-closes-auto", tool := devToolsGhTool,
     input := .obj [("args", strs (ghPrCreateArgs "Closes #696"))], mode := .auto,
     handoff := some blockingHandoff, pre := [.handlePrIssuePrecondition] },
   { name := "pr-create-dev-tools-gh-no-handoff-auto", tool := devToolsGhTool,
     input := .obj [("args", strs (ghPrCreateArgs "no marker"))], mode := .auto, pre := [] },
   { name := "incident-evidence-tool-legacy", tool := evidenceTool,
     input := .obj [("incident", .str "INC-42")], mode := .legacy, incident := some liveIncident,
     pre := [] },
   { name := "incident-evidence-tool-grant-denied", tool := evidenceTool, input := .obj [],
     mode := .legacy, incident := some liveIncident,
     prims := { quiet with mcpDenied := some "no active grant" }, pre := [] },
   { name := "incident-evidence-tool-grant-denied-admin-bypass", tool := evidenceTool,
     input := .obj [], isAdmin := true, mode := .bypass, incident := some liveIncident,
     prims := { quiet with mcpDenied := some "no active grant" }, pre := [] },
   { name := "incident-read-sensitive-admin-bypass", tool := "Read",
     input := .obj [("file_path", .str sshKey)], isAdmin := true, mode := .bypass,
     incident := some liveIncident, prims := { quiet with sensitive := sshKeySensitive },
     pre := [.sensitive] },
   { name := "incident-bash-ssh-admin-auto", tool := "Bash", input := bashInput "ssh prod-host",
     isAdmin := true, mode := .auto, incident := some liveIncident,
     prims := { quiet with ssh := true }, pre := incidentBashPre "ssh prod-host" },
   { name := "incident-bash-ls-admin-bypass", tool := "Bash", input := bashInput "ls",
     isAdmin := true, mode := .bypass, incident := some liveIncident,
     pre := incidentBashPre "ls" },
   { name := "incident-read-safe-legacy", tool := "Read",
     input := .obj [("file_path", .str ("/tmp/" ++ sessionUser ++ "/notes.txt"))],
     mode := .legacy, incident := some liveIncident, pre := [.sensitive] },
   { name := "incident-read-sensitive-nonadmin-auto", tool := "Read",
     input := .obj [("file_path", .str sshKey)], mode := .auto, incident := some liveIncident,
     prims := { quiet with sensitive := sshKeySensitive }, pre := [.sensitive] },
   { name := "incident-bash-cross-user-admin-bypass", tool := "Bash",
     input := bashInput "cat /tmp/U0OTHERUSR9/secret", isAdmin := true, mode := .bypass,
     incident := some liveIncident, prims := { quiet with crossUser := true },
     pre := incidentBashPre "cat /tmp/U0OTHERUSR9/secret" },
   { name := "incident-agent-admin-bypass", tool := "Agent",
     input := .obj [("prompt", .str "read evidence")], isAdmin := true, mode := .bypass,
     incident := some liveIncident, pre := [] },
   { name := "bash-gh-auth-token-admin-bypass", tool := "Bash", input := bashInput "gh auth token",
     isAdmin := true, mode := .bypass,
     prims := { quiet with devopsSecret := some "gh auth token" }, pre := [] },
   { name := "bash-gh-auth-token-nonadmin-auto", tool := "Bash", input := bashInput "gh auth token",
     mode := .auto, prims := { quiet with devopsSecret := some "gh auth token" }, pre := [] },
   { name := "bash-gh-auth-token-admin-legacy", tool := "Bash", input := bashInput "gh auth token",
     isAdmin := true, mode := .legacy,
     prims := { quiet with devopsSecret := some "gh auth token" }, pre := [] },
   { name := "bash-gh-auth-token-aborted-bypass", tool := "Bash", input := bashInput "gh auth token",
     mode := .bypass, aborted := true,
     prims := { quiet with devopsSecret := some "gh auth token" }, pre := [] },
   { name := "bash-gh-git-credential-admin-auto", tool := "Bash",
     input := bashInput "gh auth git-credential get", isAdmin := true, mode := .auto,
     prims := { quiet with devopsSecret := some "gh auth git-credential" }, pre := [] },
   { name := "bash-keychain-admin-bypass", tool := "Bash",
     input := bashInput "security find-generic-password -w -s x", isAdmin := true, mode := .bypass,
     prims := { quiet with devopsSecret := some "keychain secret read" }, pre := [] },
   { name := "bash-broker-code-path-admin-bypass", tool := "Bash",
     input := bashInput ("ls " ++ brokerCode), isAdmin := true, mode := .bypass,
     prims := { quiet with devopsSecret := some "devops broker path" }, pre := [] },
   { name := "bash-gh-pr-list-auto", tool := "Bash", input := bashInput "gh pr list", mode := .auto,
     pre := bashPre "gh pr list" },
   { name := "bash-gh-auth-status-bypass", tool := "Bash", input := bashInput "gh auth status",
     isAdmin := true, mode := .bypass, pre := bashPre "gh auth status" },
   { name := "read-broker-policy-admin-bypass", tool := "Read",
     input := .obj [("file_path", .str (brokerData ++ "/policy.json"))], isAdmin := true,
     mode := .bypass, prims := { quiet with devopsSecret := some "devops broker path" }, pre := [] },
   { name := "read-broker-policy-nonadmin-legacy", tool := "Read",
     input := .obj [("file_path", .str (brokerData ++ "/policy.json"))], mode := .legacy,
     prims := { quiet with devopsSecret := some "devops broker path" }, pre := [] },
   { name := "edit-broker-code-admin-auto", tool := "Edit",
     input := .obj [("file_path", .str (brokerCode ++ "/gh")), ("old_string", .str "a"),
       ("new_string", .str "b")], isAdmin := true, mode := .auto,
     prims := { quiet with devopsSecret := some "devops broker path" }, pre := [] },
   { name := "write-safe-auto", tool := "Write",
     input := .obj [("file_path", .str ("/tmp/" ++ sessionUser ++ "/notes.txt")),
       ("content", .str "x")], mode := .auto, pre := [] },
   { name := "grep-broker-path-admin-bypass", tool := "Grep",
     input := .obj [("pattern", .str "token"), ("path", .str brokerData)], isAdmin := true,
     mode := .bypass, prims := { quiet with devopsSecret := some "devops broker path" }, pre := [] },
   { name := "glob-broker-base-nonadmin-auto", tool := "Glob",
     input := .obj [("pattern", .str "secrets/**"), ("path", .str brokerData)], mode := .auto,
     prims := { quiet with devopsSecret := some "devops broker path" }, pre := [] },
   { name := "skill-env-denied-nonadmin-auto", tool := "Skill",
     input := .obj [("skill", .str "acme-env:post-deploy"), ("args", .str "--preflight")],
     mode := .auto, prims := { quiet with envSkillDenied := some "acme-env:post-deploy" }, pre := [] },
   { name := "skill-env-denied-nonadmin-bypass", tool := "Skill",
     input := .obj [("skill", .str "acme-env:staging-qa")], mode := .bypass,
     prims := { quiet with envSkillDenied := some "acme-env:staging-qa" }, pre := [] },
   { name := "skill-env-denied-admin-bypass", tool := "Skill",
     input := .obj [("skill", .str "acme-env:post-deploy")], isAdmin := true, mode := .bypass,
     prims := { quiet with envSkillDenied := some "acme-env:post-deploy" }, pre := [] },
   { name := "skill-env-granted-nonadmin-legacy", tool := "Skill",
     input := .obj [("skill", .str "acme-env:post-deploy")], mode := .legacy, pre := [] },
   { name := "skill-plain-nonadmin-auto", tool := "Skill",
     input := .obj [("skill", .str "zworkflow:deploy-qa")], mode := .auto, pre := [] },
   { name := "incident-skill-env-denied-nonadmin-auto", tool := "Skill",
     input := .obj [("skill", .str "acme-env:post-deploy")], mode := .auto,
     incident := some liveIncident,
     prims := { quiet with envSkillDenied := some "acme-env:post-deploy" }, pre := [] },
   { name := "incident-bash-gh-auth-token-admin-bypass", tool := "Bash",
     input := bashInput "gh auth token", isAdmin := true, mode := .bypass,
     incident := some liveIncident,
     prims := { quiet with devopsSecret := some "gh auth token" }, pre := [] },
   { name := "mcp-env-plugin-denied-nonadmin-bypass", tool := "mcp__plugin_acme-env_browser__probe",
     input := .obj [("url", .str "https://example.test")], mode := .bypass,
     prims := { quiet with envMcpDenied := some "acme-env" }, pre := [] },
   { name := "mcp-env-plugin-denied-nonadmin-auto", tool := "mcp__plugin_acme-env_browser__probe",
     input := .obj [], mode := .auto, prims := { quiet with envMcpDenied := some "acme-env" }, pre := [] },
   { name := "mcp-env-plugin-denied-admin-bypass", tool := "mcp__plugin_acme-env_browser__probe",
     input := .obj [], isAdmin := true, mode := .bypass,
     prims := { quiet with envMcpDenied := some "acme-env" }, pre := [] },
   { name := "mcp-env-plugin-granted-nonadmin-auto", tool := "mcp__plugin_acme-env_browser__probe",
     input := .obj [], mode := .auto, pre := [] },
   { name := "mcp-env-plugin-gated-server-nonadmin-auto", tool := "mcp__plugin_acme-env_browser__probe",
     input := .obj [], mode := .auto,
     prims := { quiet with mcpDenied := some "gated server", envMcpDenied := some "acme-env" }, pre := [] }]

/-! ## The dev-tools gh tool with `account` (#1578 D1, step 1b)

An `account` key sends the dev-tools gh arm of step 1b to `isAccountName` and `classifyAccountGhArgv`
(`packages/process-shared/src/dev-tools/gh-account-argv.ts`) instead of `classifyGhArgv`. The mocked
replay answers `classifyGhArgv` only, so these calls are concrete: each case's `ghArgv` is the
refusal the real checks give for its input, written out here, and the replay of the real
`evaluateToolPolicy` fails if a single byte differs. -/

/-- `ACCOUNT_GH_FORMS`: every argv refusal of an `account` call ends with it. -/
def accountGhForms : String :=
  "With account, gh does one of two things. Approve: [\"api\",\"-X\",\"POST\"," ++
  "\"repos/<owner>/<repo>/pulls/<n>/reviews\",\"-f\",\"event=APPROVE\",\"-f\",\"commit_id=<head SHA>\"] " ++
  "(optional \"-f\",\"body=<text>\"). Merge: [\"pr\",\"merge\",\"<n>\",\"-R\",\"<owner>/<repo>\"," ++
  "\"--match-head-commit\",\"<head SHA>\",\"--squash\"] (or --merge or --rebase). The head SHA is the " ++
  "full 40-character lowercase SHA."

/-- `ACCOUNT_NAME_REASON`: the refusal of an `account` that `isAccountName` rejects. -/
def accountNameReason : String :=
  "account must be the name of a server with a GitHub account: a letter or digit, then up to 62 " ++
  "letters, digits, \".\", \"_\" or \"-\". Leave account out to run gh as the bot."

/-- A refusal of `classifyAccountGhArgv`: what is wrong, then both forms. -/
def accountArgvReason (problem : String) : String :=
  problem ++ " " ++ accountGhForms

def accountSha : String := "0123456789abcdef0123456789abcdef01234567"

/-- The approve form. -/
def accountApprove : List String :=
  ["api", "-X", "POST", "repos/acme/app/pulls/12/reviews", "-f", "event=APPROVE", "-f",
    "commit_id=" ++ accountSha]

/-- The merge form. -/
def accountMerge : List String :=
  ["pr", "merge", "12", "-R", "acme/app", "--match-head-commit", accountSha, "--squash"]

def accountInput (account : Json) (args : List String) : Json :=
  .obj [("account", account), ("args", strs args)]

/-- The two forms pass step 1b, and a non-admin's call then meets step 4 like any `mcp__` call;
anything else with an `account` is refused at step 1b in every mode, for admins too, before step 4:
an argv outside the forms (a review, a merge flag the form lacks, a key given twice, a read), and a
name that is empty, has a space, or is not a string. -/
def accountCases : List Concrete :=
  [{ name := "gh-account-approve-nonadmin-auto", tool := devToolsGhTool,
     input := accountInput (.str "acme-dev2") accountApprove, mode := .auto, pre := [] },
   { name := "gh-account-merge-nonadmin-legacy", tool := devToolsGhTool,
     input := accountInput (.str "acme-dev2") accountMerge, mode := .legacy, pre := [] },
   { name := "gh-account-merge-admin-bypass", tool := devToolsGhTool,
     input := accountInput (.str "acme-dev2") accountMerge, isAdmin := true, mode := .bypass, pre := [] },
   { name := "gh-account-approve-grant-denied-nonadmin-bypass", tool := devToolsGhTool,
     input := accountInput (.str "acme-dev2") accountApprove, mode := .bypass,
     prims := { quiet with mcpDenied := some "no active grant" }, pre := [] },
   { name := "gh-account-approve-grant-denied-admin-auto", tool := devToolsGhTool,
     input := accountInput (.str "acme-dev2") accountApprove, isAdmin := true, mode := .auto,
     prims := { quiet with mcpDenied := some "no active grant" }, pre := [] },
   { name := "gh-account-pr-review-admin-bypass", tool := devToolsGhTool,
     input := accountInput (.str "acme-dev2") ["pr", "review", "12", "--approve"], isAdmin := true,
     mode := .bypass,
     prims := { quiet with ghArgv := some (accountArgvReason "gh \"pr\" \"review\" is not one of the two forms.") },
     pre := [] },
   { name := "gh-account-merge-admin-flag-nonadmin-auto", tool := devToolsGhTool,
     input := accountInput (.str "acme-dev2") (accountMerge ++ ["--admin"]), mode := .auto,
     prims := { quiet with mcpDenied := some "no active grant",
                           ghArgv := some (accountArgvReason "\"--admin\" is not part of the merge form.") },
     pre := [] },
   { name := "gh-account-repo-twice-admin-legacy", tool := devToolsGhTool,
     input := accountInput (.str "acme-dev2")
       ["pr", "merge", "12", "-R", "acme/app", "--repo", "acme/other", "--match-head-commit", accountSha,
        "--squash"],
     isAdmin := true, mode := .legacy,
     prims := { quiet with ghArgv := some (accountArgvReason "\"repo\" is given more than once.") }, pre := [] },
   { name := "gh-account-read-admin-auto", tool := devToolsGhTool,
     input := accountInput (.str "acme-dev2") ["pr", "view", "12", "-R", "acme/app"], isAdmin := true,
     mode := .auto,
     prims := { quiet with ghArgv := some (accountArgvReason "gh \"pr\" \"view\" is not one of the two forms.") },
     pre := [] },
   { name := "gh-account-name-empty-admin-bypass", tool := devToolsGhTool,
     input := accountInput (.str "") accountApprove, isAdmin := true, mode := .bypass,
     prims := { quiet with ghArgv := some accountNameReason }, pre := [] },
   { name := "gh-account-name-space-nonadmin-auto", tool := devToolsGhTool,
     input := accountInput (.str "a b") accountMerge, mode := .auto,
     prims := { quiet with ghArgv := some accountNameReason }, pre := [] },
   { name := "gh-account-name-null-admin-legacy", tool := devToolsGhTool,
     input := accountInput .null accountApprove, isAdmin := true, mode := .legacy,
     prims := { quiet with ghArgv := some accountNameReason }, pre := [] },
   { name := "gh-account-name-number-nonadmin-bypass", tool := devToolsGhTool,
     input := accountInput (.num 1) accountMerge, mode := .bypass,
     prims := { quiet with ghArgv := some accountNameReason }, pre := [] }]

/-- The cases written to `verification/vectors/tool-policy.json`. -/
def cases : List Json :=
  tableRows.map (rowJson "table" tableCalls) ++
  namesRows.map (rowJson "tool-names" toolNames) ++
  boundaryRows.map (fun (r, calls) => rowJson "boundary" calls r) ++
  argumentRows.map (rowJson "arguments" argumentCalls) ++
  incidentRows.map (rowJson "incident" incidentCalls) ++
  nativeWriteRows.map (rowJson "native-write" nativeWriteCalls) ++
  planRows.map (rowJson "plan-pending" nativeWriteCalls) ++
  envMcpRows.map (rowJson "env-plugin-mcp" envMcpCalls) ++
  nodeRows.map (rowJson "node-turn" nativeWriteCalls) ++
  nodeBoundaryRows.map (rowJson "node-boundary" nativeWriteCalls) ++
  nodeCardRows.map (rowJson "node-card" nodeCardCalls) ++
  devToolsGhRows.map (rowJson "dev-tools-gh" devToolsGhCalls) ++
  [constantsJson] ++
  concreteCases.map concreteJson ++
  accountCases.map concreteJson

end SomaVerify.ToolPolicy.Vectors

def main : IO Unit :=
  IO.print (SomaVerify.Vectors.render "tool-policy" ``SomaVerify.ToolPolicy.Vectors.cases
    SomaVerify.ToolPolicy.Vectors.cases)
