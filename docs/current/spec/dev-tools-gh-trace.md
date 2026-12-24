# dev-tools `gh` — vertical trace

The `dev-tools` internal MCP server has one tool, `gh` (`mcp__dev-tools__gh`, input `{ "args": string[] }`). It runs the
GitHub CLI with an argv, no shell, outside the sandbox, as the bot. A non-admin session needs it because its sandboxed
`gh` fails TLS verification (`x509: OSStatus -26276`: only the admin sandbox profile sets `enableWeakerNetworkIsolation`;
`api.github.com` is on the allowlist, so this is not a domain block), and resolving a review thread is GraphQL-only
(`resolveReviewThread`), which neither server-tools `gh_pr` nor a `github` MCP server offers. No GitHub MCP server starts
by default (it cost every session two Node processes), so this tool is how a session reads and writes GitHub.

Policy summary and the refused set: [07-permission-system.md §6a-2](./07-permission-system.md) (row "dev-tools `gh`").

## Pieces

| Piece | Where |
|---|---|
| Argv classifier (allowlist; one sentence per refusal) | `packages/process-shared/src/dev-tools/gh-argv.ts` `classifyGhArgv` |
| Policy step 1b (every mode, admins too) | `src/agent-runtime/policy/tool-policy.ts` `checkDevopsSecretForTool` (`DEV_TOOLS_GH_TOOL` arm), `devopsSecretDenyMessage` |
| Server: refuse again, identity, run | `packages/mcp-servers/dev-tools/dev-tools-mcp-server.ts` |
| PR-issue precondition (step 6) | `src/hooks/pr-issue-guard.ts` `handlePrIssuePrecondition`, the body from `ghPrCreateBody` (`gh-argv.ts`) |
| Plan mode (step 6c) | `src/agent-runtime/policy/plan-pending-guard.ts` `checkPlanPendingCall` |
| Registration (Slack context + bot GitHub identity) | `src/mcp-config-builder.ts` `devToolsSettings`, `src/internal-mcp-servers.ts` |
| Link capture | `packages/slack/src/session-link-capture.ts` `githubWritesOf` (argv → quoted `gh …`), `githubEffectsOf` (reads `stdout` then `stderr`) |
| Model-facing text | `src/prompt/workflows/{deploy,pr-review,jira-create-pr}.prompt`, `src/local/skills/{deploy-qa,qa-issue,github-pr,zcheck}/SKILL.md` |

## S1 — a non-admin session resolves a review thread (happy path)

0. **Client surface.** The model in a non-admin Slack session calls
   `mcp__dev-tools__gh {"args":["api","graphql","-f","query=mutation($id:ID!){resolveReviewThread(input:{threadId:$id}){thread{isResolved}}}","-f","id=PRRT_x"]}`
   (the recipe in `src/local/skills/github-pr/SKILL.md`, Workflow Actions Reference).
1. **Entry.** The SDK `PreToolUse` hook (matcher `^mcp__`, `TOOL_POLICY_MATCHERS`) calls `evaluateToolPolicy`. Step 1b
   calls `checkDevopsSecretForTool('mcp__dev-tools__gh', input)`, whose arm returns `null` when
   `classifyGhArgv(input.args).ok` — here a `write` (`gh api graphql mutation resolveReviewThread`). No later step has an
   opinion on an MCP tool with no grant gate, so the decision is `pass` (the SDK runs it).
2. **Input.** `args`: an array of 1–100 strings, each at most 65 536 characters, no NUL. Anything else is refused
   (`argv-invalid`), a missing `args` included.
3. **Layer flow.** The server's `gh` handler calls `classifyGhArgv(args)` again (a refusal returns `isError` with the
   reason and spawns nothing), resolves the identity on every call (one source: the bot-owned config dir the host
   passes as `SOMA_DEV_TOOLS_GH_CONFIG_DIR`, absolute, whose regular `hosts.yml` holds one `github.com:` block with one
   `oauth_token: <safe word>` — without it gh would fall back to the OS keyring → else refuse), then spawns the
   absolute `gh` with the argv and no shell: stdin closed, a fresh 0700 private temp directory as cwd, `HOME` and
   `GH_CONFIG_DIR` holding only a new 0600 `hosts.yml` that pins the token just checked (gh never reads the served dir,
   so a served file that loses its token after the check cannot send gh to the OS keyring), an environment built from
   an allowlist, a 120 s timeout, each stream capped at 200 000 characters. gh
   calls GitHub GraphQL as the bot App.
4. **Side effects.** The thread is resolved on GitHub, as the bot. The temp directory is removed. Nothing is written
   under the deployment.
5. **Error paths.** Refused argv → `isError` with the classifier's sentence, no process. No identity → a fixed error, no
   process. gh exits non-zero → `isError` with `exitCode` and the scrubbed `stderr`. Timeout → killed, error.
6. **Output.** `{"exitCode":0,"stdout":"{\"data\":{\"resolveReviewThread\":{\"thread\":{\"isResolved\":true}}}}","stderr":"","truncated":false}`.
   Link capture: `githubWritesOf` reads the call as `gh api graphql -f '…' -f id=PRRT_x` — no PR or issue write, so no
   card change.

## S2 — a mutation outside the allowlist (sad)

`{"args":["api","graphql","-f","query=mutation{mergePullRequest(input:{pullRequestId:\"x\"}){clientMutationId}}"]}`:
`classifyGhArgv` refuses (`graphql-mutation-not-allowlisted`). Step 1b denies in every permission mode, for admins too,
with reason `devops-secret: <sentence>` and the message `Blocked: <sentence>`; had the hook decision been lost, the
server refuses the same argv before spawning. A merge has one form, `gh pr merge` pinned to a commit (S8).

## S3 — a body read from a file (sad)

`{"args":["issue","create","-R","o/r","--body-file","/etc/passwd"]}`: `--body-file` is never allowed (a file path the bot
would read outside the sandbox). Denied at step 1b and in the server; nothing is spawned.

## S4 — the identity is the bot's config dir, and only that (identity)

The host names one directory in the server's own `env`: the served App dir (`getAgentGhConfigDir()`, its `hosts.yml`
rewritten on every token refresh), or — in a PAT setup with no App dir — `DATA_DIR/dev-tools-gh`, where the builder
writes the daemon's own `GITHUB_TOKEN` into a `hosts.yml` (the symlink-hardened writer `writeGhHostsFile`, file 0600,
dir 0700, rewritten only when it changed; a failed write offers no dev-tools that turn). The token is read in the daemon,
never from the agent environment: there the operator's `config.json#claude.env` may set `GITHUB_TOKEN` to someone else's
(layer 2 overrides layer 1b), and the server inherits that environment. No model session reads `DATA_DIR`. The server
config carries a path, never a token (the SDK puts it on the CLI's command line). Proof:
`src/__tests__/dev-tools-gh-identity.e2e.test.ts` (an operator `GITHUB_TOKEN` in the agent env; gh still uses the bot's).

Without that variable — even with the OS user's `HOME` holding a personal `~/.config/gh/hosts.yml` and an inherited
`GITHUB_TOKEN`, `GH_TOKEN` or `GH_CONFIG_DIR` — the call fails with the fixed `no bot GitHub identity` error and gh is
never spawned. gh's environment is built from scratch with no token variable (gh would prefer one over `hosts.yml`), so
`GH_HOST` and enterprise tokens never reach it either.

## S5 — refused runs, bracketed GraphQL fields, repository data paths (argv)

- `["run","rerun","42","-R","acme/widgets"]` and `["run","cancel","42","-R","acme/widgets"]` are refused: re-running a
  past deploy or release run redeploys it (the REST `actions/runs/{id}/rerun…`, `actions/jobs/{id}/rerun` and GraphQL
  `rerequestCheckSuite` are refused for the same reason), and cancelling a run mid-deploy can leave a half-done deploy.
  Both stay where the permission prompt asks first (a Bash gh in an admin session).
- `gh api graphql` takes `query` and `operationName` as plain fields, each at most once. A bracketed spelling
  (`query[]=…`, `operationName[x]=…`) would send a second document the check never parsed, so it is refused.
- Under `repos/{owner}/{repo}/`, the file path or ref after `contents`, `branches`, `commits`, `compare`, `tags`,
  `readme`, `git/ref(s)`, `git/matching-refs` or `git/trees`, the owner and repository names, and the one name after
  `labels`, `environments` or `variables` are data, not API areas: a file named `keys` or a repository named `app` is
  read, while `environments/{name}/secrets` stays refused.
- File inputs are refused (`-F key=@file`, `--body-file`, `--input`, `-` for stdin); a `-f key=value` value is literal.

## S6 — gh version drift (startup)

When the server starts it runs `<gh> --version` once, through the same executor as a call but with no identity (an
empty private config dir), no shell and a 5 s limit, and does not wait for it. If the version is not
`GH_ARGV_GH_VERSION` — the gh whose `--help` the flag tables were read from — or cannot be read, it logs a warning
naming only the two versions. Calls are never blocked: a flag a newer gh adds is already refused by the allowlist; a
flag it changes needs the tables re-read.

## S7 — a PR (happy and sad)

0. **Client surface.** The model calls
   `{"args":["pr","create","-R","acme/widgets","--head","feature/x","--title","Add x","--body","Closes #7"]}` after it pushed
   `feature/x` (`git` over https works in every sandbox).
1. **Entry.** Step 1b: `classifyGhArgv` allows it (`write`). `-R`, `--head`, `--title` and `--body` are required, `--base`,
   `--draft`, `--label`, `--assignee` and `--reviewer` optional, in the value forms `pr edit` takes; `--head` may be
   `user:branch`. With `--head` gh takes the branch as it is on GitHub: it asks no checkout, forks nothing and pushes
   nothing (gh `pkg/cmd/pr/create`, `skipPushRefs`), and with `--title` and `--body` it never prompts.
2. **Refused** (`flag-required`, `flag-never-allowed`, `flag-not-allowed`): a missing required flag; `--body-file`,
   `--template`, `--attach`, `--recover`, `--editor`, `--web`, `--fill*`, `--dry-run`. `gh api` POST `…/pulls` and the GraphQL
   `createPullRequest` stay refused and name this form, so a PR's body is read in one place.
3. **Step 6.** In a handoff session `handlePrIssuePrecondition` reads the body with `ghPrCreateBody` — the check's own parser,
   so `--body x`, `--body=x` and `-b x` are one thing and a link in the title is none. A body without the source issue's
   link → deny with `pr-issue: <reason>`, in every mode, for admins too (Lean: `devToolsGh_unlinked_pr_denied`).
4. **Step 6c.** While a plan is not started the call waits (`plan-pending: …`).
5. **Side effects.** The PR exists, by the bot. gh prints its URL on stdout; `githubEffectsOf` proposes it as the session's PR
   link, and the GitHub receipt confirms it by the head the argv names.
6. **Error paths.** A PR already open for the branch, or a head GitHub does not know → gh exits non-zero, `isError`, nothing
   recorded.

## S8 — a merge (happy and sad)

0. **Client surface.** The model calls
   `{"args":["pr","merge","12","-R","acme/widgets","--match-head-commit","<40-hex SHA>","--squash"]}` with the SHA whose checks
   and review it read. It does what the `github` MCP server's `merge_pull_request` did for every session — the same bot
   identity, the repositories the App can write — and holds one thing more: the commit.
1. **Entry.** Step 1b: `classifyGhArgv` allows it (`write`) with the PR (a number, or a URL in the `-R` repository — gh
   follows a URL and ignores `-R`), `-R`, the full lowercase SHA and exactly one of `--merge`, `--squash`, `--rebase`;
   `--subject` and `--body` are optional. With a method gh never prompts, and with a PR and `-R` it asks no checkout
   (gh `pkg/cmd/pr/merge`).
2. **Refused**: a missing or short SHA, no method or two, `--admin` (it bypasses branch protection), `--auto` and
   `--disable-auto`, `--delete-branch`, `--body-file`, `--author-email`. REST `PUT …/merge` and the GraphQL merge mutations
   stay refused and name this form.
3. **Server.** On a base branch with a merge queue gh turns on auto-merge by itself, without `--auto`, and later commits
   would merge with it. So the server first reads `isMergeQueueEnabled` for the PR (one GraphQL query through the same gh) and
   runs the merge only on the answer `false`; `true`, a failed read or any other answer → `isError`, nothing merged.
4. **Policy.** No opinion on an ordinary turn, as for the MCP tool. Where the operator gated the `github` server by grant
   (`config.json#github.permission`), step 4 holds this call to the grant of its `merge_pull_request` (and a PR create to
   `create_pull_request`; `githubMcpToolOf`). Denied while a plan is not started (6c), denied in an
   incident session (its list holds the evidence tool only), and on a node asked or run on a clearance of that very call. Where
   a prompt is raised, its Approve asks twice (`somalib/permission/irreversible.ts`, `pr-merge`).
5. **Side effects.** The PR is merged, by the bot. gh prints `✓ Squashed and merged pull request acme/widgets#12 (…)`;
   `githubEffectsOf` records the merge on the session's card once the GitHub receipt confirms it.
6. **Error paths.** Another head than the pinned one, a base that blocks or is ahead, conflicts → gh exits non-zero, `isError`.
   A PR merged before → exit 0, `was already merged`, nothing recorded.

A call with `account` is not this one: an environment's GitHub account merges under its own conditions and ledger
(`gh-account-argv.ts`, `runEnvPrAction`).

## Also held

- Plan mode (step 6c): a turn whose plan is not started may run the calls `classifyGhArgv` classifies as a read, and nothing
  else of this tool — no write, no `account` (`src/agent-runtime/__tests__/plan-pending-guard.test.ts`,
  `tool-policy-dev-tools-gh.test.ts`).
- Link capture: an issue create and a PR or issue close through dev-tools record like Bash `gh` (an argv element is one
  quoted word, so shell syntax inside a body is text); a non-zero `exitCode` proves nothing
  (`packages/slack/src/__tests__/session-link-capture.writes.test.ts`, W18).
