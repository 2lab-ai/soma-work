# ADR 0004: Remote execution node — the Claude Code CLI runs on the owner's machine, decisions stay on the main host

Status: Proposed (becomes Accepted once the RN-1 gate passes with a real CLI)
Date: 2026-11-30

## In short

A work card can run on another machine. What moves is one Claude Code CLI process and everything under it (tools,
subagents, builds, tests). The SDK call, every permission decision, Slack, the dashboard and the records stay on the
main host. The node is the card owner's own Mac, registered with one install line. It dials out over one WebSocket
and carries the CLI's input and output. The node is not trusted: every path from the node into the main host is
enforced again at the main host's end, and the node never receives the main host's long-lived credentials. Two
switches, both off by default, gate the feature; with them off the remote code is not even loaded.

## Context

- The owner reported that cards of several people running at once exhaust the main host's CPU, so a non-admin may
  run one card at a time (`DEFAULT_TASK_LIMIT = 1`, `src/user-task-queue/user-task-queue.ts:63`) and each card is
  held to one core (ADR 0003 §9). The owner asked for cards to run on other machines, installed GitHub-runner style
  from a script the user gets from soma-work, Mac first, with every record kept on the main host
  ([ssot](../../.prd/remote-node/ssot.md)).
- The owner fixed seven decisions on 2026-11-27 (D1–D7 in [.prd/41](../../.prd/41-remote-node-spec.md) §5.1). Two
  differ from the first recommendation: admin-mode instructions reach a personal node's card exactly as they reach a
  main card (D4), and a personal node has no concurrency limit (D5).
- The Agent SDK (0.3.321) spawns the CLI through `spawnClaudeCodeProcess`, documented for running Claude Code "in VMs,
  containers, or remote environments" (`sdk.d.ts:2540–2559`). `SpawnedProcess` is small: stdin, stdout, `killed`,
  `exitCode`, `kill`, and `exit`/`error` events (`sdk.d.ts:10037`). A host that runs the CLI elsewhere must pass an
  `options.cwd` that exists there (`sdk.d.ts:2882–2883`). soma-work already owns that hook
  (`createTrackedClaudeProcessSpawner`, `src/agent-runtime/claude-child-process-registry.ts:330`, wired at
  `src/agent-runtime/claude-code/build-stream-options.ts:1296`), and ADR 0003 left room for worker nodes that
  implement `ProcessHost` over their own transport.
- The PreToolUse policy hook (`build-stream-options.ts:456–678`, deciding through `evaluateToolPolicy`), the
  permission prompt (a type `'sdk'` MCP server, `src/mcp-config-builder.ts:384`) and the other in-process MCP servers
  run inside the SDK host and talk to the CLI only through control messages on stdio. Read from the SDK's code, they
  should work unchanged over a tunnel. No official statement says so, which is why RN-1 measures it first.
- More than 70 places in the daemon assume the CLI shares its disk or process table. They fall into six seams:
  working directory, processes, MCP servers, settings and plugins, transcripts, credentials
  ([.prd/41](../../.prd/41-remote-node-spec.md) §2.2).
- A three-engine scope review (three rounds, unanimous, 2026-11-30) turned the plan into contract terms. These are
  R1–R21 in .prd/41 §5.2. Its core point: a node is an untrusted machine, so hooks running in the node's CLI protect the
  main host only while that CLI cooperates.

## Decision

1. **Cut at the CLI process (D1).** For a card placed on a node, `RemoteClaudeProcess` implements `SpawnedProcess`
   over WebSocket and the node agent spawns the CLI. Everything else in the turn stays as it is: the stream
   handling, Slack, the permission UI, and the hook, prompt and in-process MCP callbacks, which are still answered on
   the main host. The rejected alternatives: sending only Bash remote splits the file tools and Bash across two disks,
   and moving the whole harness moves permission decisions onto the user's machine.
2. **One lasting control connection, one data connection per turn** (amended 2026-11-30 by a decision consult,
   trinity unanimous, conditions C1–C11 in [.prd/42](../../.prd/42-remote-node-architecture.md) §3; it replaced "one
   outbound connection, five channels"). The node only dials out. Its control connection,
   `wss://<dashboard>/agent/connect`, authenticates with a challenge signed by its Ed25519 key (the main host keeps
   only the public key) and carries node-scoped frames: hello with the turns not yet confirmed ended, liveness, the
   request to open a turn, `turn-ended`, revocation. Each turn gets its own data connection,
   `wss://<dashboard>/agent/channel/<id>`, opened by the node with a one-time channel token that the main host issued
   over control and that travels only in the `Authorization` header. The turn's channels ride that connection by `ch`:
   `stdio` (RN-1 frames, stderr always drained, back-pressure per connection), later `api` (LLM calls), `mcp` (relay)
   and `rpc` (path facts, git credentials, file bridge, process control, reads). No channel gets a connection of its
   own. Control lost: after a fixed grace G (10 s) the node ends every turn whose CLI was running, and closes at once
   a turn whose CLI had not started (it takes no spawn); the main host fails them; a reconnect does not save them.
   Every turn's final result is reported as `turn-ended {cleared}` over control — how the data connection closed proves
   nothing (a channel the main host closed takes no later `exit`) — kept on the node's disk before the CLI's record goes
   and re-sent after each accepted auth (an agent restart included) until the main host answers `turn-ended-ack`;
   repeats are ignored. The node decides `cleared` once per turn, and the `exit`, its own record and `turn-ended` all
   carry it; the main host starts no new turn in that session before `cleared: true`.
   Revocation ends everything without grace. RN-10b (#1676) added resuming a dropped turn for agents from 0.6.0: such a
   turn's data channel is a resumable turn link (per-direction sequence numbers, acks, resend of what the peer has not
   seen) that survives a drop for a 120 s window — its CLI keeps running, and the same node re-attaches it with the
   turn's secret over a fresh one-time token of its new control generation. A data connection still never outlives its
   control generation; past the window the turn fails with a fixed reason; older agents keep the behaviour above.
3. **The node is untrusted. Enforce at the main host's end (R3–R9).** The node's native tools act only on the owner's
   machine. Every path into the main host is checked where it lands:
   - **Clearance, used once; `pass` is not an allow (R4, R5).** A hook's `pass` means "no policy opinion, leave it to
     the SDK or a person" (`build-stream-options.ts:663–667`). In legacy mode the SDK then asks a person, and only in
     auto and bypass mode does it run the call at once (`tool-policy.ts:415–448`). So a node card never records a
     `pass` as cleared. A clearance, keyed by (tool name, SHA-256 of the canonical input JSON) and bound to the turn,
     is created in two cases only: (a) the decision pipeline ended in `allow` (a static allow, or the classifier's
     allow), or (b) a person approved the call in the permission prompt. `evaluateToolPolicy` makes the decision
     through a node-card case. At the hook it turns `pass` into `ask`, whatever the mode, so a person is asked. At an
     endpoint it looks for a matching clearance first. A call the policy explicitly allows is accepted even without
     one, but a matching clearance is consumed at that first enforcement, so it cannot admit the same call again later
     in the turn after the policy has changed to `pass`. Any other call with no clearance gets `deny`. The endpoints are the MCP relay and in-process SDK MCP
     calls, which arrive as control messages the node could forge. They only enforce: they consume the clearance the
     decision names, atomically, and refuse when it is already gone. A replayed call therefore finds nothing and is
     refused. A permission prompt with no awaiting-approval record is answered `deny` without asking anyone.
     Clearances die with the turn. The fixed counts are zero calls before approval, zero after a refusal, and exactly
     one after approval, on both the relay and the SDK MCP path. After one call enforced as `allow`, a re-evaluation
     in the same turn under a policy that now says `pass` runs it zero more times. RN-4b decides, as part of its
     acceptance, which MCP tools get an explicit allow in `evaluateToolPolicy`. Today only incident sessions do
     (`tool-policy.ts:277`).
   - **MCP relay (R6).** soma-work's internal stdio servers keep running on the main host, unchanged. The node's CLI
     gets only `soma-agent mcp-relay`. Servers whose env or headers the main host fills with a value (the GitHub MCP
     server receives an installation token, `src/mcp/server-factory.ts:18–29`) are relayed too. Only external servers
     that need no such value run on the node.
   - **LLM proxy (R7).** The node's CLI talks to a loopback proxy. A turn token, bound to (node, session, turn),
     opens the proxy and is revoked at turn end, on disconnect, or when the node is deleted. The main host accepts
     only the Messages path and only the models the turn's options name. It fixes the upstream and the tenant, and it
     attaches the real credential itself.
   - **git (R8, narrowing D2).** The credential helper receives a GitHub App installation token scoped to the
     session's repository, which the main host knows from the card. A repository the node names counts for nothing.
     The token has contents and pull_requests permissions, is issued only while a turn is alive, and is never written
     to the node's disk or logs. The issuance ledger is kept in `DATA_DIR` with atomic writes and survives a restart.
     Tokens still live at turn end, node deletion or a main restart are revoked through GitHub's revoke API.
   - **File bridge (R9).** Transfers must stay inside the session folder, under 1 GB, while the turn is alive.
4. **A wire env allow-list (R10).** The remote spawner does not forward the host environment. Only non-secret session
   keys cross the wire, and the node merges them over its own environment. From RN-1, the check covers the whole spawn frame
   (env, args, cwd), including MCP server env and headers in the arguments: no OAuth token, API key, auth header, GitHub token or gh
   config, and none of the main host's `HOME`, `DATA_DIR`, `SOMA_CONFIG_DIR` or `CLAUDE_CONFIG_DIR`, as names, values or paths.
5. **The node answers facts. The main host's policy decides writes (D7).** From RN-5, Write and Edit checks on a
   node card take the real path, link status and git root from the node over `rpc`, and the existing write boundary
   and secret-path guard decide. A slow or incomplete answer is a refusal. Until RN-5, a node turn's Write, Edit and
   NotebookEdit are refused outright (R15). The proof comes in two parts. RN-1 shows the tunnel can enforce the
   refusal: the harness's host hook refuses all three tools, and none of them changes its target file. RN-4a, the
   first PR that puts placement in code, shows the production policy (the node-card case of `evaluateToolPolicy`)
   decides it.
6. **Node defaults (D3, D6, R16).** The sandbox is on and writes are limited to the work root (default
   `~/soma-work/<session>`). The owner may switch the sandbox off; that does not lift the main host's policy. A turn
   an admin directs in admin mode is allowed as on a main card (D4), but it runs with the default sandbox profile, not
   the owner's sandbox-off. The owner is told before the turn runs, and the director and the node are recorded. These are required tests of RN-5,
   the first PR that runs turns on real nodes.
7. **Placement (D5, R17).** A session's placement is fixed before its first turn and persisted. After one node turn
   the session is pinned to that node, because its transcript and folder are there. Every spawn checks that the
   node's owner is the session's owner, a required test of RN-5. A node that is offline before the first turn sends the card back to the main
   host with a notice and the main host's limits. A pinned card is never restarted on the main host. Personal-node
   cards sit outside the task-queue and CPU limits.
8. **Remote children and no double run (R12, R13).** Remote children are tracked by session key and `turnId`; they have
   no local pid. The next turn's cleanup waits for them or kills them over RPC, and a new turn does not start while
   the previous remote CLI's exit is unconfirmed. The main host never creates a node card's folder on its own disk.
9. **Two switches, user exposure last (R1, R2, R14).** `remoteNodes.registration` (RN-2b) gates registration, connection
   and the install script. `remoteNodes.dispatch` (RN-5) gates sending turns to real nodes; the path does not exist
   before RN-5. Both default to `false`, and when off the remote modules are not imported. RN-4a to RN-4c are proved
   with a loopback agent and a test harness only, and ordinary cards never spawn remotely. User-facing placement comes
   last (RN-3). A golden test in every PR pins the unplaced path: same options, local spawn, same arguments, stderr
   drained.
10. **The RN-1 gate is a real CLI (R11).** The receipt is the real SDK, a pinned real CLI and a local mock Messages API.
    A fake CLI only guards against regressions and never passes the gate alone. The gate measures hooks, the
    permission prompt, in-process MCP, abort order and single exit, resume, stderr and backpressure, and hook
    round-trip latency.
11. **Deploying a self-restarting bot (R19).** The bot runs on the dev host, so a dev deploy restarts it. The deploy is
    the turn's last action, after the in-flight cards are written down. After the restart three things must hold: the
    cards were resolved with no double run, two new unplaced cards were each traced by their `sessionKey` from local
    placement through turn start to turn end (not by counting log lines), and the workflow's Verify step passed. If
    the dispatcher does not come back, a person rolls back without the bot. They first fix one SHA and one target host,
    then follow [.prd/42](../../.prd/42-remote-node-architecture.md) §10.2 up to a created run whose Verify passed. The agent is never installed on the daemon's host.

## Consequences

- **The wire's costs (C10).** Connections = turns + 1, and each turn pays one connection set-up (a TLS handshake). The
  control connection is a single point of failure for every turn on the node: when it drops, all of them end after
  the grace. Within a turn, one channel can still hold back another on the same data connection (stdout piling up
  delays an `api` answer); each PR that adds `api`, `mcp` or `rpc` tests that channel's response time while the same
  turn's stdout is backed up. Resource limits are numbers (data connections per node, pending handshakes, unused
  tokens, handshake time, buffers — .prd/42 §3): over a limit, a new connection or `open-channel` is refused
  explicitly and running turns are kept. A personal node with no policy limit (D5) still has these resource limits.
- **The integrity of the record is limited (R20).** The messages and tool results kept on the main host are the
  stream the node sent. The owner of a node can falsify their own card's record. We accept this for personal nodes,
  because the card is theirs. Permission decisions, endpoint verdicts and token issuance are made by the main host
  itself and are not affected. Shared nodes (out of scope here) must decide this again.
- The owner of a node can read the turn token, the session-scoped git token the helper prints, and everything the CLI
  sends and receives. This is the price of D2 on a machine they control.
- Until epic 2 lands, a node card shows "not supported on node cards yet" for code changes, PR auto-linking, file view,
  artifact snapshots, rewind, dashboard restore, summary fork and the process tab (R21). It does not quietly break.
  Restart redelivery, which reads the transcript, is off for node cards, so a restart never resends a node turn.
- On a node card, an MCP tool that the policy does not explicitly allow asks a person, even in auto and bypass mode. To reduce that,
  add explicit allow cases to `evaluateToolPolicy`, never to an endpoint.
- Each Write and Edit on a node card costs one round trip for path facts from RN-5 on. Each relayed MCP call costs one
  hop plus a policy evaluation. Each hook call costs one round trip, measured and recorded by RN-1.
- Operator-added CLI env (`config.json#claude.env`) and the plugin hook proxy (`HOOKS_PROXY_ENABLED`) do not reach a
  node. A node runs plugin hooks in their standalone mode.
- New state on the main host: the node registry and the git token ledger, both in `DATA_DIR`, which a deploy keeps. The
  ledger is closed to sandboxed reads and to the model's file tools.
- A second consumer of the process sampler (the agent) moves its core into a package in RN-6 (`rules/packaging.md`).
- **"No orphans" on a node is bounded (RN-1).** When a turn's CLI ends, the node ends and checks this set: every
  process of the CLI's session (the CLI leads its own), every descendant it saw while the CLI ran (pid and start
  time), and every same-user process carrying the turn's marker env (`SOMA_NODE_TURN`). Only when the whole set is
  read as empty does the exit say `cleared`; otherwise the main host keeps the session held until the node confirms.
  A process that drops the marker and changes session escapes this — macOS has no cgroups, and it withholds the
  environment of Apple's own programs (and of hardened apps), so a marked system binary that left the session is not
  found either. An unreadable environment is skipped only for an Apple program (`/bin`, `/sbin`, `/usr/bin`,
  `/usr/sbin`, `/usr/libexec`, `/System` — not the writable `/System/Volumes/Data`; paths normalised first), a process older than the turn, one with a live parent other than launchd,
  or the program of a signed app the user launched from the Dock or Finder: parent launchd, executable
  `<bundle>.app/Contents/MacOS/<name>` (normalised, innermost `.app`), the bundle under `/Applications`,
  `/System/Applications` or `~/Applications`, and `codesign --verify --strict -R='anchor apple generic'` passing on the
  bundle (its seal, and a chain to Apple's CA: Apple, App Store or Developer ID). The check runs each time the
  exception would apply and no verdict is kept, so a bundle changed after a check is judged as it is; a failed check,
  or one not done within the scan's deadline, does not excuse it. A signed binary copied into a made-up `X.app` fails
  the seal; that bundle re-signed ad hoc fails the anchor. Any other same-user orphan from during the turn that stays
  unreadable makes the exit `cleared: false`. The accepted residual: a turn process that is the program of a verified
  app bundle, escaped to launchd and hides its environment, is not found. Scan records are read whole: a malformed
  one fails the scan, and a path carrying a control character (a newline) excuses nothing. An incomplete scan still
  hands over the processes it found marked; they are ended like the rest, and the exit says `cleared: false`. The
  marker counts wherever the exact string
  `SOMA_NODE_TURN=<value>` is a NUL-delimited string after the executable path (argument or environment): an empty
  argv[0] cannot be told from the padding, so the buffer is not walked by argc. `cleared: true` takes
  `MIN_CONFIRMATION_SCANS` (3) complete scans in a row with all three lookups empty, before any signal as after one —
  one scan is not atomic. A lost channel's delayed SIGKILL is cancelled once the cleanup is confirmed (its session id
  may belong to another program by then). Zombies count as gone. A lookup that fails does
  not spare what the others found: it (noted descendants after their pid and start time are checked) and the CLI's
  process group still get SIGTERM, the grace and SIGKILL, and the exit says `cleared: false`. Linux nodes (epic 3)
  close this with cgroups.
- A turn's background processes (a dev server, a watcher) do not outlive the turn on a node: they are ended with it.
- A macOS node requires Apple's `/usr/bin/perl` (built with `syscall`). The node reads session ids (getsid) and
  environments (sysctl `KERN_PROCARGS2`) through it, by that absolute path; a Perl first on PATH (Homebrew's, say) may
  be built without `syscall` and is not used. Before it takes work the node runs both reads on itself; until they pass,
  it refuses every spawn and the refusal says which read failed and why.
- Linux nodes, shared nodes, automatic placement and moving sessions between nodes are not decided here.

## Evidence

- Spec and design: [.prd/41-remote-node-spec.md](../../.prd/41-remote-node-spec.md) (current turn path with code
  locations, the six seams, D1–D7, R1–R21, acceptance A1–A53) and
  [.prd/42-remote-node-architecture.md](../../.prd/42-remote-node-architecture.md) (module layout, wire, enforcement,
  env allow-list, token lifetimes, switch stages, failure states, the decision-to-test table, deploy and rollback).
  Owner instructions verbatim: [.prd/remote-node/ssot.md](../../.prd/remote-node/ssot.md).
- Code on main `685d7224`: `src/agent-runtime/claude-child-process-registry.ts:330–363`,
  `src/agent-runtime/claude-code/build-stream-options.ts:382–389, 456–678, 1044, 1058, 1090–1091, 1296`,
  `src/claude-handler.ts:1697, 1740–1751, 1786, 1833, 1925`, `src/auth/query-env-builder.ts:337–402`,
  `src/agent-runtime/policy/tool-policy.ts:286` (`evaluateToolPolicy`), `src/mcp/server-factory.ts:18–29, 86–91`.
- SDK: `@anthropic-ai/claude-agent-sdk` 0.3.321 `sdk.d.ts:2540–2559, 2882–2883, 10037–10123`.
- Deploy path the rollback relies on: `.github/workflows/deploy.yml` (Verify step), `scripts/deploy/sync-bundle.sh`
  (`dist/previous-version.json`), `scripts/version-bump.sh` (rollback detection), `scripts/service.sh`.
- Related decision: [ADR 0003](0003-session-process-monitor.md) (spawn owner, per-node snapshot, `ProcessHost`).
- Issues: epic #1524 (RN-0 #1525 · RN-1 #1526 · RN-2 #1527 = #1528 + #1529 · RN-4 #1530 = #1531 + #1532 + #1533 ·
  RN-5 #1534 · RN-3 #1535) and epic #1536 (RN-6 #1537 · RN-7 #1538 · RN-8 #1539 · RN-9 #1540 · RN-10 #1541).
