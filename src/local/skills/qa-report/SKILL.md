---
name: qa-report
description: "Use when per-issue QA results must become an evidence report a reviewer can check without asking, called by deploy-qa at its report step or on its own. Triggers: 'qa-report', 'QA 리포트'."
argument-hint: <report-input.json> shots=<dir> [title=<text>]
---

# qa-report — evidence-first QA report

Turn QA results into one HTML file that lets a reviewer re-run every case from the right pane alone. Evidence is embedded (base64 screenshots, raw responses), so the file still works when every server link is dead. The HTML is the only artifact: no PNG preview is rendered or uploaded, because a second file for the same report doubles its entry in the thread and in the dashboard's 산출물 (SSOT 2026-11-09).

Files: [`template.html`](./template.html) holds the layout. The left pane opens with the summary (`#exec`) — a verdict band, one conclusion sentence (`meta.headline`, or one built from the counts), big numbers, an outcome bar, open preconditions drawn as bars by kind, one case bar per QA'd issue, and what a person must do — so the first screen alone tells a reader most of the result; a long precondition table (over 6 rows) is folded under it. Then preconditions, request, KPIs, one row per key, body mentions and excluded PRs; the right pane (sticky) shows the selected key's case blocks. [`scripts/build.mjs`](./scripts/build.mjs) fills the template, and [`scripts/mask.mjs`](./scripts/mask.mjs) is the shared secret masker. Do not run the `zworkflow:html` design pipeline (ui-ux, design, Lottie) on it — this is an evidence document and the template is its contract.

## Input

`<report-input.json>` — one object:

```json
{ "meta": { "title": "…", "ssot": "<requester's instruction, verbatim>", "repo": "acme/app", "target": "<branch>",
            "range": "<before7>..<after7>", "status": "QA complete | deployed, QA incomplete: <reason>",
            "versionStart": "…", "versionEnd": "…", "generatedAt": "<ISO time>",
            "notes": ["provenance rule used", "negative-proof notes"], "repoAbbr": { "acme/app": "app" },
            "lang": "en | ko", "headline": "<optional conclusion, 1–2 sentences>" },
  "issues": [ "<qa-issue JSON, exactly as returned>" ],
  "links": { "PROJ-123": { "issue": "https://tracker.example.com/browse/PROJ-123",
                           "prs": [{ "repo": "acme/app", "number": 42, "url": "optional" }],
                           "commits": [{ "repo": "acme/app", "sha": "<merge commit>", "url": "optional" }] } },
  "nonQa": [{ "key": "PROJ-124", "status": "pass|deferred|not-run|report-only|blocked", "reason": "already passed | open PR | …",
             "needs": "<optional: what a person needs>", "list": "<optional: manual|queued>" }],
  "outcomes": { "PROJ-123": { "outcome": "pass|fail|blocked|partial|deferred|not-run|report-only", "reason": "…",
                              "needs": "<optional>", "list": "<optional: manual|queued>" } },
  "preconditions": [{ "key": "PROJ-123", "id": "P1", "kind": "write-permission", "need": "…", "cases": ["QA-3"],
                     "status": "met|provisionable|missing", "decision": "provided|waived|skipped|pending",
                     "confirmedBy": "…", "confirmRef": "…", "confirmedAt": "…" }],
  "bodyMentions": [{ "key": "PROJ-125", "pr": { "repo": "acme/app", "number": 43 } }],
  "excludedPrs": [{ "repo": "acme/app", "number": 44, "reason": "deploy head" }] }
```

- `meta.title` is plain words a person reads (what and when); the commit range, version and time already show in the provenance line under it. `meta.lang` `ko` renders the reader-facing words (summary, status tags, table headers, hints) in Korean; evidence text stays as recorded; absent = English. `meta.headline` replaces the built conclusion sentence — write it only from the counts and reasons in this input. Provenance (range, time, commits, verdict lines, request, notes, case ids) carries `data-raw`, and so does the evidence pane, so a first-screen checker reads only the summary words.
- `issues[]` is read field by field from the `qa-issue` return schema: `verdict`, `reason`, `qaLevel`, `env.{profile,versionStart,versionEnd}`, `deployConfirm.{version,state,provenance}`, `statusTransition`, `trackerComment`, `dmSent`, and per case `id`, `type`, `desc`, `severity`, `status`, `auth.accountRef`, `steps`, `expected`, `actual`, `evidence.reqResp.{method,url,reqBody,status,respRaw}` (one call or an array of calls), and `evidence.shot` (a file path). Pass the JSON through unchanged and never edit a verdict or a case.
- Row status: `outcomes` is the caller's closeout (deploy-qa writes it for every key). When a key has an outcome, its row status, colour and every count use that outcome and its reason; the raw qa-issue `verdict` and `reason` are shown only as detail.
- Without an outcome (standalone), the status is derived from the qa-issue JSON:
  - `pass` with `statusTransition.to` set and `verified` not `true` → "pass (not moved)", shown as a warning and not counted as pass;
  - `deploy_fail` → fail;
  - `blocked` with a reason starting `superseded:` → superseded;
  - anything else as given; a `nonQa` entry shows its `status`.
- `list` and `needs` are the caller's ledger lists (deploy-qa): `manual` = a person QA's that key, `needs` says what they need; `queued` = the next automatic run takes it. A key's `outcomes` entry wins over its `nonQa` entry. The summary shows both lists under what a person must do, and a row shows its `needs`; any other `list` value is refused.
- `preconditions` is the run gate's list (deploy-qa writes it, each entry with its `key`); each qa-issue JSON may carry its own `preconditions[]`, which wins for the same key and id. The report renders them first, as a table — what was needed, which cases it blocked, its status, and the requester's decision with who, where (`confirmRef`, the answer's message ts) and when — so the reason QA could not test something is the first thing a reader sees. A precondition is open while its status is not `met` or `provisionable`. A precondition for a key with no row is refused. A case carrying `precondition` shows that it was not run for real; a case with `evidence.mocked` shows that it does not prove server behaviour.
- Every key the caller handled appears exactly once, in `issues` or in `nonQa`. The build refuses duplicate keys and outcomes for keys with no row.
- `links` is provenance the caller already holds; `qa-issue` does not return it. Render only what is given. A PR or commit without `url` links to `https://github.com/<owner/repo>/pull|commit/…`. Only `http(s)` links become anchors. An absent link shows "no … link". Never look one up or guess one here.
- Never invent fields. The call line shows each case's endpoint (method + URL), and each row shows its case tally plus `reason`. An empty `auth.accountRef`, `steps`, `expected`, or `actual` renders as `[—]` and counts in the "missing case fields" KPI.

## Steps

Each step is a separate shell call, and shell variables do not carry over between them: paste the paths step 1 prints. Bundled files are reached through `$CLAUDE_PLUGIN_ROOT/skills/<skill>/…`. `$CLAUDE_PLUGIN_ROOT` is two directories above this skill's base directory (`…/skills/qa-report` → `…`); shells usually do not set it, so write the absolute path.

**1. Build the HTML.** `shots` is the calling profile's screenshots directory (`qaEnv`); standalone, use the `shots=` argument:

```bash
node "$CLAUDE_PLUGIN_ROOT/skills/qa-report/scripts/build.mjs" --input <report-input.json> \
  --out "$(pwd)/qa-report-<slug>-<YYYYMMDD-HHMMSS>.html" --shots <screenshots dir> [--title "<text>"]
```

It prints one JSON line: `html`, `keys`, `pass`, `fail`, `other`, `missingFields`, `masked`, `shots`, `shotProblems`, `preconditions`, `preconditionsOpen`, `manual`, `queued`. A non-zero exit means bad input (the message says which). Fix the input; never hand-write the HTML instead.

**2. Return one line**, with every count copied from step 1's output (never counted by eye):
`qa-report: html=<abs> keys=<n> pass=<n> fail=<n> other=<n> missing-fields=<n> masked=<n> shot-problems=<n> preconditions-open=<n>`
When a skill called qa-report, stop here. Serving and posting (the calling thread, then the summary channel when the profile's `report` names one) belong to the caller and its profile's `report`, so qa-report never posts in that case and nothing is posted twice. A served link is not required: uploading the HTML to the thread with the session's Slack file tool (slack-mcp `send_file`) is an equal alternative. Standalone only: upload the HTML to the current thread as in `zworkflow:html` Step 8 — the HTML alone, never a PNG of it. Without Slack tools, print the path.

## Shared masker

`node "$CLAUDE_PLUGIN_ROOT/skills/qa-report/scripts/mask.mjs" < in > out` reads JSON or plain text on stdin and writes the same format to stdout, with secrets replaced by `***`. The count goes to stderr, and the exit code is 2 when stdin is unreadable or not UTF-8. `qa-issue` runs every tracker comment and its returned JSON through it before writing them. `build.mjs` imports the same `mask()` function. It masks:

- the value of a sensitive key (authorization, cookie, csrf/xsrf, password, secret, token, api/access/private key, session id, credential, signature), whatever its type, including JSON serialized inside strings and JSON embedded in plain text (fenced, quoted, or comment-prefixed). When a fragment does not parse, the value after a quoted sensitive key is still masked (fail closed);
- `Authorization`, `Cookie`, `Set-Cookie` and token-like `X-…` header lines, plus Bearer/Basic credentials (only token-like values; prose such as "Basic authentication" is left alone);
- query and form parameters named `…token|key|secret|sig|passw…`;
- JWT-shaped strings.

Unmasked bytes stay exact, and masking twice changes nothing.

## Evidence rules (this skill owns them)

1. No evidence, no PASS. A `pass` case with neither a call nor a screenshot is flagged "pass without evidence". The report does not fix it: send it back to `qa-issue`.
2. Backend proof is the raw request plus the full response body of a real call. For a huge list, use the first item plus the total count, and the case says so. Bodies are re-indented for reading; their bytes are never re-parsed.
3. Front-end proof is a screenshot of the real render. A bundle or source grep never counts.
4. Every key links to its tracker issue. Every row and panel header shows its commit and PR links.
5. Each QA'd key shows the environment version at QA start and end, and a change is flagged.
6. Negative proof: when a case is blocked or partial because of empty data or a login gate, the empty response, 401, or gate screenshot is the evidence shown. It is never a PASS. A case blocked by a missing precondition is never a PASS either, waived or not; it stays in every count.
7. Never fabricate evidence, links, or fields. Missing stays visibly missing.
8. The report is self-contained. All evidence is embedded and the page loads nothing from any host.
9. Images: a screenshot is embedded only from inside the screenshots directory and only with PNG/JPEG/WebP magic bytes. Anything else shows its rejection reason instead.
10. Secrets: masked as above. That is the only change made to evidence text, and the KPI shows the count. Accounts appear as references only, never as credentials.

## Do not

- Do not write hosts, accounts, or channels into this skill or its files. They come from the caller's profile.
- Do not truncate or summarize response bodies beyond rule 2, and do not reorder the caller's keys.
- Do not drop keys that have no cases (deferred, not-run, report-only, already passed). Each one is a row with its reason.
