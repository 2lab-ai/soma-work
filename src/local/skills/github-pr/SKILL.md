---
name: github-pr
description: "Use when reviewing a GitHub PR, checking its status, or preparing a PR summary. Triggers: 'github-pr', 'PR 상태', 'PR 데이터'."
argument-hint: <PR_URL or owner/repo#number>
allowed-tools: Bash, Read, mcp__github__get_pull_request, mcp__github__get_pull_request_reviews, mcp__github__get_pull_request_comments, mcp__github__get_pull_request_files, mcp__dev-tools__gh
---

# GitHub PR Data Extractor

Fetches PR information from GitHub and returns a compact, token-efficient representation.

## Input

**PR Identifier:** `$ARGUMENTS`

Supported formats:
- `https://github.com/owner/repo/pull/123`
- `owner/repo/123` or `owner/repo#123`

## Workflow

### 1. Parse PR Identifier

Extract `owner`, `repo`, and `pr_number` from the input. If ambiguous, ask user for clarification.

### 2. Fetch PR Data (parallel)

Call these MCP tools in parallel:
- `mcp__github__get_pull_request` - PR metadata
- `mcp__github__get_pull_request_reviews` - Review status
- `mcp__github__get_pull_request_comments` - Line comments
- `mcp__github__get_pull_request_files` - Changed files

Do not read the raw responses into your context: they are mostly URLs and user objects. Extract the essential data first (next step) and read that.

### 3. Extract Essential Data

Use the bundled extraction script for large responses. `<base directory>` is this skill's base directory, the folder
that holds this SKILL.md:

```bash
node "<base directory>/scripts/extract-pr-data.js" pr /path/to/pr.json
node "<base directory>/scripts/extract-pr-data.js" comments /path/to/comments.json
node "<base directory>/scripts/extract-pr-data.js" reviews /path/to/reviews.json
node "<base directory>/scripts/extract-pr-data.js" files /path/to/files.json
```

A plugin install may hold only the TypeScript source (`extract-pr-data.ts`) and not the compiled `.js`. When the `.js`
is not there, extract the fields below yourself, for example with `jq`:

| Data Type | Keep | Remove |
|-----------|------|--------|
| PR | number, title, state, user.login, body, dates, stats, labels | Most URLs, full user objects |
| Comments | id, node_id, path, line, body, user.login, html_url, in_reply_to_id | diff_hunk, _links, avatar_url |
| Reviews | id, user.login, state, body, submitted_at | All URLs except html_url |
| Files | filename, status, additions, deletions | patch, blob_url |

**Important IDs to keep:**
- `id` - REST API reply
- `node_id` - GraphQL thread resolve
- `html_url` - User permalinks

### 4. Format Output

```markdown
# PR #{number}: {title}

| Field | Value |
|-------|-------|
| **State** | {state} |
| **Author** | @{user} |
| **Branch** | `{head}` -> `{base}` |
| **Stats** | +{add} -{del} ({files} files) |

## Description
{body}

## Files Changed ({count})
| File | Status | +/- |
|------|--------|-----|
| `{filename}` | {status} | +{add}/-{del} |

## Reviews ({count})
| Reviewer | State | Comment |
|----------|-------|---------|
| @{user} | {state} | {body preview} |

## Comments ({count})
### `{path}:{line}` - @{user} [link]({html_url})
{body}
```

## Error Handling

- **Invalid format**: Ask user for correct PR URL
- **PR not found**: Report 404 with owner/repo/number
- **Rate limited**: Report GitHub API rate limit
- **Invalid JSON**: Report parsing error with content preview
- **Missing fields**: Report which field is missing

## Workflow Actions Reference

In a session whose sandbox `gh` fails TLS (non-admin), call `mcp__dev-tools__gh` with the same arguments as an argv array (it runs as the bot outside the sandbox; repository commands need `-R owner/name`; a refused command says what to use instead). The calls below are its input. In an admin session run the same arguments as `gh` in Bash, the query in single quotes: `gh api graphql -f query='mutation($id: ID!) { … }' -f id="$THREAD_ID"`.

### Reply to Comment
```json
{"args": ["api", "repos/<owner/repo>/pulls/<pr-number>/comments/<comment id>/replies", "-X", "POST", "-f", "body=Reply"]}
```

### Resolve Thread
Query the thread ID first (`comment.node_id` is not the thread ID; `<PR_NODE_ID>` is the PR's `node_id`):
```json
{"args": ["api", "graphql", "-f", "query=query($id: ID!) { node(id: $id) { ... on PullRequest { reviewThreads(first: 100) { nodes { id comments(first: 1) { nodes { id } } } } } } }", "-f", "id=<PR_NODE_ID>"]}
```

Then resolve:
```json
{"args": ["api", "graphql", "-f", "query=mutation($id: ID!) { resolveReviewThread(input: { threadId: $id }) { thread { isResolved } } }", "-f", "id=<THREAD_ID>"]}
```
