---
name: security-change-note
description: "Use when a security fix reached a shared environment and people there must be told in words they can read. Triggers: 'security change note', '보안 변경점', '변경점 글'."
argument-hint: <note-input.json>
---

# security-change-note — a security change people can read

A security fix that reaches a shared environment is announced with one channel post, one thread reply and one HTML report. Everything a person reads is in plain words, the report opens with a summary picture, and the technical record (PR, commits, error codes, queries, file paths, test runs) is folded at the end of the report. This is the report standard: a reader understands most of the change from the first screen alone.

The builder makes every word people read. Never hand-write the post, the thread or the HTML, and never edit the builder's text before posting: if a sentence must change, change the input and build again.

Files: [`scripts/build.mjs`](./scripts/build.mjs) checks the input and writes the report and the Slack texts; [`scripts/plain.mjs`](./scripts/plain.mjs) is the plain-words check; [`template.html`](./template.html) holds the layout. Secrets are masked with the qa-report masker (`../qa-report/scripts/mask.mjs`).

## What the caller gives

The channel, the language and the readers' time zone come from the caller (its profile or memory); this skill names no host, channel or account. The caller also says how it posts to that channel and whether the note is copied to the tracker issue.

## Input

`<note-input.json>` — one object. Every field outside `raw`, `links` and `allowWords` is read by people and must be plain words.

```json
{ "meta": { "lang": "ko | en", "env": "<environment name people know>", "deployedAt": "<ISO time with zone>",
            "timeZone": "<IANA zone of the readers>", "severity": "high | medium | low",
            "issue": { "key": "PROJ-123", "url": "https://tracker.example.com/browse/PROJ-123" } },
  "title":   "<what changed for people, ≤ 80 characters>",
  "before":  "<one sentence: what could go wrong before the fix>",
  "after":   "<one sentence: what is true now>",
  "affects": "<one sentence: who notices, and what changes for them>",
  "checks":  ["<what was checked, and where — 1 to 5 sentences>"],
  "todo":    ["<what a person must do — 0 to 5 sentences>"],
  "details": [{ "heading": "<plain>", "text": "<plain, one paragraph, ≤ 600 characters>" }],
  "raw":     [{ "label": "<name>", "text": "<the technical record: PR, commits, error codes, queries, paths, test runs>" }],
  "links":   [{ "label": "<name>", "url": "https://…" }],
  "allowWords": ["<a product name the identifier rule would refuse, e.g. GitHub>"] }
```

- Write `before`, `after` and `affects` so the three lines alone tell the change: the risk, the fix and who it touches.
- `meta.deployedAt` is the time the fix went live; the builder writes it in `meta.timeZone`. Do not put a time in the words.
- `meta.lang` `ko` renders the labels in Korean; absent = English.
- Every reader field is one line: a line break is refused, so the header stays the title plus three lines and a detail cannot pose as another section of the thread.

## Plain words — what the build refuses

The build checks every reader field and refuses a technical token there, one line per problem (`<field>: <rule> at character <n> — <fix>`; the token itself is never printed, so a pasted secret stays out of the log). Move the token into `raw[]` or `links[]` and say the same thing in words. There is no flag to skip the check.

| Rule | Refused in the words people read |
|---|---|
| `pr-number` | `#1234`, `PR 1234`, `pull/1234` |
| `utc-time` | `05:20Z`, `UTC`, ISO times |
| `error-code` | `SQLSTATE`, `UPPER_SNAKE_CODE`, `…Exception`, `…Error` |
| `sql` | `WHERE`, `IS NULL`, `SELECT` … |
| `code` | backticks, `name()` |
| `identifier` | `ExpiresAt`, `isRevoked`, `used_at` (a product name may go in `allowWords`, which exempts this rule only) |
| `path` | `ResetTokenService.ts:212`, `src/app`, branch names |
| `test-count` | `RED` / `GREEN`, `12 passed` |
| `run-id` · `commit` · `url` | long run numbers, commit hashes, addresses |

## Steps

Each step is a separate shell call. `$CLAUDE_PLUGIN_ROOT` is two directories above this skill's base directory; shells usually do not set it, so write the absolute path.

**1. Write the input** from the fix you shipped: the issue, the PR and its tests, and what you checked on the environment. Plain sentences go in the reader fields, the record goes in `raw[]` and `links[]`.

**2. Build.**

```bash
node "$CLAUDE_PLUGIN_ROOT/skills/security-change-note/scripts/build.mjs" --input <note-input.json> \
  --out "$(pwd)/security-change-note-<issue-key>-<YYYYMMDD-HHMMSS>.html"
```

It writes the HTML and `<same name>.slack.json` — `{ header, thread[], fileComment }` — and prints one JSON line: `html`, `slack`, `header`, `thread`, `fileComment`, `raw`, `links`, `masked`. A non-zero exit names each field to fix; fix the input and build again.

**3. Check the page** in a headless browser with the html skill's checker: `node "$CLAUDE_PLUGIN_ROOT/skills/html/renderer/render.mjs" --input <html> --check`. When Chromium is missing, say so and go on.

**4. Post**, through the channel and tool the caller names, each text verbatim:

1. `header` as a new message in the channel;
2. each `thread[]` entry as a reply in that message's thread;
3. the HTML uploaded to the same thread with `fileComment` as its comment (slack-mcp `send_file` when the thread is this session's).

No PNG is made and none is uploaded: the HTML opens with its summary picture, and one visual is one artifact in the thread and in the dashboard. When the caller copies the note to the tracker issue, post the same `header` and `thread[]` text there.

**5. Return one line** with the values from step 2: `security-change-note: html=<abs> slack=<abs> raw=<n> links=<n> masked=<n> posted=<message link or "no">`.

## What the report shows

- First screen (`#exec`): a band with the environment, the reader time and the severity; the title; what was wrong → what is true now, side by side; a number strip of three big numbers counted from the input — what was checked, what people must do (0 when nothing) and the folded technical records (the same count as the folded block); who it affects; what was checked; what people must do (or that nothing is needed); the issue link.
- Below it: the plain `details`.
- At the end: the technical record and the links in `<details data-raw="raw">`, folded and masked. `data-raw` marks it as the record, so a first-screen checker reads only the summary words.

## Do not

- Do not write hosts, channels or accounts into this skill or its files.
- Do not put the technical record in the post or the thread: Slack cannot fold text, so the record lives only in the report's folded block.
- Do not post a picture of the report, and do not post anything the builder did not write.
