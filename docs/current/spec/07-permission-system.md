# Permission System Specification

## Version
- Document Version: 1.0
- Source Files: `packages/mcp-servers/permission/permission-mcp-server.ts`, `somalib/permission/shared-store.ts`
- Last Updated: 2026-12-24

## 1. Overview

권한 시스템은 Claude가 민감한 도구를 실행하기 전에 사용자에게 승인을 요청합니다. Slack 버튼을 통해 승인/거부를 결정하고, 파일 기반 IPC로 MCP 서버와 Slack 핸들러 간 통신합니다.

## 2. Architecture

```
┌─────────────────────────────────────────────────────────────┐
│                      Claude Code SDK                         │
│                   (Permission Required)                      │
└─────────────────────────────────────────────────────────────┘
                              │
                              ▼
┌─────────────────────────────────────────────────────────────┐
│               Permission MCP Server                          │
│           (Subprocess of Claude SDK)                         │
└─────────────────────────────────────────────────────────────┘
                              │
              ┌───────────────┴───────────────┐
              │                               │
              ▼                               ▼
┌──────────────────────┐        ┌──────────────────────┐
│   Slack API          │        │   Shared Store       │
│   (Post Message)     │        │   (File-based IPC)   │
└──────────────────────┘        └──────────────────────┘
              │                               │
              │                               │
              ▼                               ▼
┌──────────────────────┐        ┌──────────────────────┐
│   User Button Click  │───────▶│   Write Response     │
│   (Approve/Deny)     │        │   File               │
└──────────────────────┘        └──────────────────────┘
                                              │
                              ┌───────────────┘
                              ▼
┌─────────────────────────────────────────────────────────────┐
│               Permission MCP Server                          │
│               (Poll for Response)                            │
└─────────────────────────────────────────────────────────────┘
                              │
                              ▼
┌─────────────────────────────────────────────────────────────┐
│                      Claude Code SDK                         │
│                   (Execute or Abort)                         │
└─────────────────────────────────────────────────────────────┘
```

## 3. Permission MCP Server

### 3.1 Server Definition

```typescript
const server = new Server(
  {
    name: "permission-prompt",
    version: "1.0.0",
  },
  {
    capabilities: {
      tools: {},
    },
  }
);
```

### 3.2 Tool Definition

```typescript
{
  name: "permission_prompt",
  description: "Request user permission for tool execution via Slack button",
  inputSchema: {
    type: "object",
    properties: {
      tool_name: {
        type: "string",
        description: "Name of the tool requesting permission",
      },
      input: {
        type: "object",
        description: "Input parameters for the tool",
      },
      channel: { type: "string" },
      thread_ts: { type: "string" },
      user: { type: "string" },
    },
    required: ["tool_name", "input"],
  }
}
```

### 3.3 Slack Context Injection

`McpConfigBuilder.buildPermissionServer`가 턴마다 봇 프로세스 안의 SDK 서버를 만들고 Slack 컨텍스트를 인자로 넘긴다:

```typescript
const handler = createPermissionPromptHandler({
  slackToken: process.env.SLACK_BOT_TOKEN,
  slackContext: { channel, threadTs, user },
});
```

### 3.4 Permission Request Handling

```typescript
private async handlePermissionPrompt(params: PermissionRequest) {
  const { tool_name, input } = params;

  // 이 턴의 Slack 컨텍스트
  const { channel, threadTs: thread_ts, user } = this.slackContext;

  // 고유 승인 ID 생성
  const approvalId = `approval_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;

  // Slack에 승인 요청 메시지 전송
  const result = await this.slack.chat.postMessage({
    channel: channel || user || 'general',
    thread_ts: thread_ts,
    blocks: blocks,  // 버튼 블록
    text: `Permission request for ${tool_name}`
  });

  // SharedStore에 대기 중인 승인 저장
  await sharedStore.storePendingApproval(approvalId, {
    tool_name,
    input,
    channel,
    thread_ts,
    user,
    created_at: Date.now(),
    expires_at: Date.now() + (5 * 60 * 1000)  // 5분
  });

  // 사용자 응답 대기 (폴링)
  const response = await this.waitForApproval(approvalId);

  // 메시지 업데이트
  await this.slack.chat.update({ ... });

  return {
    content: [{ type: "text", text: JSON.stringify(response) }]
  };
}
```

## 4. Slack Button UI

### 4.1 Permission Request Message

```typescript
const blocks = [
  {
    type: "section",
    text: {
      type: "mrkdwn",
      text: `🔐 *Permission Request*

Claude wants to use the tool: \`${tool_name}\`

*Tool Parameters:*
\`\`\`json
${JSON.stringify(input, null, 2)}
\`\`\``
    }
  },
  {
    type: "actions",
    elements: [
      {
        type: "button",
        text: { type: "plain_text", text: "✅ Approve" },
        style: "primary",
        action_id: "approve_tool",
        value: approvalId
      },
      {
        type: "button",
        text: { type: "plain_text", text: "❌ Deny" },
        style: "danger",
        action_id: "deny_tool",
        value: approvalId
      }
    ]
  },
  {
    type: "context",
    elements: [
      {
        type: "mrkdwn",
        text: `Requested by: <@${user}> | Tool: ${tool_name}`
      }
    ]
  }
];
```

### 4.1a Irreversible calls — Approve asks once more

`somalib/permission/irreversible.ts` → `irreversibleAction(toolName, input)` names a call that cannot be undone:
a deploy or publish (`gh pr merge` — in Bash or through the dev-tools `gh` — `git push` to `deploy/*` or a release tag,
`npm|pnpm|yarn|cargo publish`,
`vercel --prod`, `gh release create`, `gh workflow run`, `docker push`, `kubectl apply`, `terraform apply`, a
`deploy*` script) or a destructive command (`rm -r`, force push, `git push --delete`, `git reset --hard`,
`git clean -f`, `git branch -D`, `DROP TABLE` / `TRUNCATE` through a database client, `redis-cli flushall`,
`dd of=`, `mkfs`, `find -delete`). It returns a static label (`PR 머지`, `force push`) or `null`. Matching is
lexical, per shell segment: `\` continuations are joined, a heredoc body is blanked (read as commands only when a
shell or `ssh` reads it), quoted text is blanked except what runs inside double quotes (`$(…)`, backticks) — so a
commit message never reads as a command — a shell's `-c '…'` string is read as its own command, and
`&&` `||` `;` `|` `&` newlines, parentheses, `$(` and backticks split segments; prefixes (`sudo -u x`, `env X=1`,
`timeout 60`, `npx`) are skipped. A `--dry-run` (and `git push -n`) is not irreversible.

- Slack (`buildRequestBlocks`): a context line `⚠️ 되돌릴 수 없는 작업: <label>` under the header, and a
  `confirm` dialog (`style: danger`) on `approve_tool` and `approve_disable_rule_session`. Deny and Explain stay
  one press. A red-advice card gets the line but no dialog: its Approve already asks a second time.
- Dashboard (`permission-prompts.ts` → `irreversible` on the board's prompt → `acPermissionData` →
  `data.irreversible`): `<ui-approval-card>` (@2lab.ai/ui ≥ 0.35) replaces Approve with a slide and ⌘↵ no longer
  approves.

It runs while a prompt is raised (permission MCP server) and in the dashboard's 1 s poller, so it reads at most the
first 64 KiB in one linear pass (heredocs and `sh -c` strings: at most 16 per level, 16 heredoc operators tried,
depth ≤ 3) and never throws: any
failure means no label, i.e. the plain Approve button.

**Presentation only.** The classifier is read only where a prompt is already being shown. It is not part of
`evaluateToolPolicy`, raises no prompt and denies nothing: bypass mode, a grant, or a user who told the agent to
deploy run exactly as before.

### 4.2 Approved/Denied Message

승인/거부 후 메시지 업데이트:

```typescript
const updatedBlocks = [
  {
    type: "section",
    text: {
      type: "mrkdwn",
      text: `🔐 *Permission Request* - ${approved ? '✅ Approved' : '❌ Denied'}

Tool: \`${tool_name}\`

*Tool Parameters:*
\`\`\`json
${JSON.stringify(input, null, 2)}
\`\`\``
    }
  },
  {
    type: "context",
    elements: [
      {
        type: "mrkdwn",
        text: `${approved ? 'Approved' : 'Denied'} by user | Tool: ${tool_name}`
      }
    ]
  }
];
```

## 5. Shared Store (File-based IPC)

### 5.1 Directory Structure

```typescript
const storeDir = path.join(os.tmpdir(), 'soma-work-store');
const pendingDir = path.join(storeDir, 'pending');
const responseDir = path.join(storeDir, 'responses');

// 예시 경로
// /tmp/soma-work-store/pending/approval_1702456789123_xyz123.json
// /tmp/soma-work-store/responses/approval_1702456789123_xyz123.json
```

### 5.2 Data Structures

**PendingApproval**:
```typescript
export interface PendingApproval {
  tool_name: string;
  input: any;
  channel?: string;
  thread_ts?: string;
  user?: string;
  created_at: number;
  expires_at: number;
}
```

**PermissionResponse**:
```typescript
export interface PermissionResponse {
  behavior: 'allow' | 'deny';
  updatedInput?: any;
  message?: string;
}
```

### 5.3 Store Operations

**Store Pending Approval**:
```typescript
async storePendingApproval(approvalId: string, approval: PendingApproval): Promise<void> {
  const filePath = path.join(this.pendingDir, `${approvalId}.json`);
  await fs.promises.writeFile(filePath, JSON.stringify(approval, null, 2));
}
```

**Get Pending Approval**:
```typescript
async getPendingApproval(approvalId: string): Promise<PendingApproval | null> {
  const filePath = path.join(this.pendingDir, `${approvalId}.json`);

  if (!fs.existsSync(filePath)) {
    return null;
  }

  const data = await fs.promises.readFile(filePath, 'utf8');
  const approval = JSON.parse(data);

  // 만료 체크
  if (Date.now() > approval.expires_at) {
    await this.deletePendingApproval(approvalId);
    return null;
  }

  return approval;
}
```

**Store Permission Response**:
```typescript
async storePermissionResponse(approvalId: string, response: PermissionResponse): Promise<void> {
  const filePath = path.join(this.responseDir, `${approvalId}.json`);
  await fs.promises.writeFile(filePath, JSON.stringify(response, null, 2));
}
```

### 5.4 Polling for Response

```typescript
async waitForPermissionResponse(
  approvalId: string,
  timeoutMs: number = 5 * 60 * 1000
): Promise<PermissionResponse> {
  const filePath = path.join(this.responseDir, `${approvalId}.json`);
  const startTime = Date.now();
  const pollInterval = 500;  // 500ms

  return new Promise((resolve, reject) => {
    const poll = async () => {
      // 타임아웃 체크
      if (Date.now() - startTime > timeoutMs) {
        await this.cleanup(approvalId);
        resolve({
          behavior: 'deny',
          message: 'Permission request timed out'
        });
        return;
      }

      // 응답 파일 체크
      if (fs.existsSync(filePath)) {
        const data = await fs.promises.readFile(filePath, 'utf8');
        const response = JSON.parse(data);
        await this.cleanup(approvalId);
        resolve(response);
        return;
      }

      // 계속 폴링
      setTimeout(poll, pollInterval);
    };

    poll();
  });
}
```

## 6. Button Action Handlers

Current implementation: `src/slack/actions/permission-action-handler.ts` (registered in `packages/slack/src/actions/index.ts`). The snippets below show the response each button stores.

**Requester-only.** The prompt is an ordinary thread message, so every channel member can click it. Before storing anything, each handler (`approve_tool`, `deny_tool`, `explain_tool`, `approve_disable_rule_session`) loads the `PendingApproval` and proceeds only when `body.user.id === PendingApproval.user` (the user the request was raised for). Any other clicker gets an ephemeral notice and no response is stored. A missing click user, a request with no recorded user, or a missing/expired record also stores nothing (fail-closed): the MCP server keeps waiting and times out to deny.

**One answer path, two surfaces (2026-10-24).** The Slack handlers and the web dashboard (`POST /api/dashboard/session/:key/permission`, the card and session panel of a session blocked on a prompt) both call `answerPermissionPrompt` in `src/permission-prompt-response.ts`. It:

- accepts only records stamped `kind: 'tool_permission'` by the permission MCP server — the pending directory also holds mcp-tool-permission's admin-approved grant requests, whose `user` is the (non-admin) requester and must never answer them;
- accepts only the requester (`actor === PendingApproval.user`); the dashboard passes the signed-in Slack user, so the viewer bearer token and admin mode (no requester identity) are refused;
- on the dashboard, accepts only a prompt of the session thread named by the route key;
- answers at most once: `sharedStore.claimPermissionResponse` is an exclusive create in `claims/` taken before any side effect (the "disable rule" mutation), and the claim outlives the MCP server's cleanup, so a late second click from either surface gets "already answered" and changes nothing. Pending records and responses are written via temp file + rename, so the 500ms poller never reads half a file.

The dashboard board never carries the tool input (it is one document for every viewer); the requester's page reads it from `GET /api/dashboard/session/:key/permission/:approvalId` (cut at 64KB and labelled).

**AI advice on every prompt, and a second confirmation (2026-11-02).** Every prompt the person sees carries the auto-mode guardian's advice: what the call does, why it is risky, and whether to approve it (`PendingApproval.advice = { recommendation: 'approve' | 'deny', summary, risk }`).

- What reaches the person (2026-12-31). The CLI raises a prompt for two kinds of call: one the policy hook put to the person (`ask`), and one the hook let pass that the CLI stops itself. Its delete checks (`rm -f *`, `rm -f $OUT/*.log`, `rm -rf .`, a script it cannot read in full) hold in `bypassPermissions` too, whatever the hook answered (measured on CLI 2.1.354; `src/__tests__/permission-prompt.real-cli.test.ts` checks it on every run). `settlePermissionPrompt` (`src/agent-runtime/policy/permission-advice.ts`) decides both; the prompt server only carries the answer out. The hook records exactly the Bash call it let pass (session, `tool_use_id` and a digest of the input; a new judgement of the same id replaces it), whether the policy or the guardian cleared it, and the directory and sandbox a guardian asked later is told about:

  | Turn's mode | The hook let the call pass | Outcome |
  |---|---|---|
  | `bypass` | yes | runs, no person, no guardian call |
  | `auto` | yes, the guardian cleared it | runs, no second guardian call |
  | `auto` | yes, no rule flagged it | the guardian judges it now: approve → runs, deny or no answer → the person |
  | `legacy` | — | the person |
  | any | no record (escalated by the hook, another input than the one judged, or a tool other than Bash) | the person |

  A node card's hook leaves no record here. There the node gate (`sdk-mcp-gate.ts`) still refuses a prompt the CLI raises for a call the hook allowed, so such a delete is denied on a node, in every mode.
- Source of the advice. The guardian (`src/agent-runtime/policy/safety-classifier.ts`) gives one answer, its recommendation, with the advice in the same JSON reply: `approve` runs the call, `deny` puts it to the person. (Until 2026-12-31 it gave a verdict and a recommendation, and "ask, but approve" stopped the turn on a green card.) When the policy hook escalates a `classify` call to the person, it leaves that advice on `permissionAdviceBoard` (`src/agent-runtime/policy/permission-advice.ts`), keyed by the session key, the tool and the input. The permission prompt takes it through `McpConfigBuilder.setPermissionSettler` (wired by `ClaudeHandler`), so there is no second model call. A prompt nothing escalated asks the guardian itself, for up to 30 seconds. A guardian that fails, is too slow or is off gives no advice, and the prompt still goes out. A Slack-less task's escalation passes the advice to the dashboard approval (`TaskApprovalRequest.advice`).
- Slack card. A green bar and 🟢 "AI 추천: 승인해도 됩니다" when the AI recommends approving. A red bar and 🔴 "AI 권고: 실행하지 마세요" when it does not; on that card Deny is the green button, Approve is the red "그래도 승인" button, and there is no "disable rule" shortcut. With no advice, a neutral ⚪ "AI 추천 없음" line and no bar. The advised card is posted inside an attachment (`color`), the only coloured edge Slack has. The head lines are fixed mrkdwn; the model's text (what it does, why it is risky) is `plain_text` (`permissionAdviceDetailBlocks`), so it can never bold, strike out, link or mention anything.
- Guardian replies. Only a recommendation of exactly `approve` runs a call; a reply without a usable recommendation is an `ask` with no advice. The 30-second wait and the turn's abort both abort the guardian's one-shot dispatch, not just the wait.
- Second confirmation. `answerPermissionPrompt` refuses `approve` and `approve_disable_rule` on a prompt whose advice is `deny` with `confirm_required`, before the claim, so nothing is stored. Only `approve_confirmed` runs the call (and silences no rule), and only after the server itself answered `confirm_required` to that requester. The daemon keeps that first ask in memory per approval id and requester, for up to 10 minutes, and spends it on the claim. An `approve_confirmed` sent with no first ask counts as the first ask. Slack shows the requester an ephemeral red question with one button, `approve_tool_confirmed`. The dashboard route answers `428 { code: 'confirm_required' }`, and the card's next Approve sends `approve_confirmed`. Deny never needs a second answer.
- Dashboard card. The board carries only `aiRecommendation`, which gives every viewer a red (`risk: 'high'`) or green (`risk: 'low'`) card. The page also colours the card's own tokens through `data-ai`, so Approve is red or green. What the call does and why it is risky can quote the command, so they are in the requester-only detail (`advice`). The page shows them in full in an advice box under the card (`acPaintAdvice`, text nodes only), because the card's description is one line.

**The answer in the work log (2026-11-02).** The Slack card is deleted once answered, so every stored answer is recorded in the session's work log as a `permission` entry (`packages/slack/src/work-log.ts`). The entry holds the decision, the tool and call, the AI's advice and who answered: `permission: { decision, by, ai? }`, `ok` = whether the call runs. A Slack prompt's entry is conversation-level; a task prompt's is filed on the turn that asked. The dashboard's 작업 로그 shows it as a badge row (권한 승인, 권한 거부, 설명 요청, 2차 확인 승인). A refused answer (not the requester, already answered, confirmation needed) records nothing.

### 6.1 Approve Handler

```typescript
this.app.action('approve_tool', async ({ ack, body, respond }) => {
  await ack();

  const approvalId = (body as any).actions[0].value;

  await sharedStore.storePermissionResponse(approvalId, {
    behavior: 'allow',
    message: 'Approved by user'
  });

  // 메시지 업데이트
  await respond({
    text: `✅ Permission approved for tool execution`,
    replace_original: true
  });
});
```

### 6.2 Deny Handler

```typescript
this.app.action('deny_tool', async ({ ack, body, respond }) => {
  await ack();

  const approvalId = (body as any).actions[0].value;

  await sharedStore.storePermissionResponse(approvalId, {
    behavior: 'deny',
    message: 'Denied by user'
  });

  await respond({
    text: `❌ Permission denied for tool execution`,
    replace_original: true
  });
});
```

## 6a. Secret Store and Approval Records — every model, every mode

`evaluateToolPolicy` 1b단계(`devops-secret`)는 어드민을 포함한 모든 사용자, 모든 권한 모드에서 다음을 거부한다
(`.prd/25-env-access-architecture.md` §1·§2, WU1).

| 대상 | 거부 | 이유 |
|---|---|---|
| 비밀 저장소 `SECRETS_DIR` (`<config dir>/secrets`) | Bash 문자열에 경로가 보일 때 · Read · Edit · Write · 그 안을 가리키는 Grep·Glob · 그 위 디렉터리를 훑는 Grep·Glob(와일드카드) | `devops-secret: secret store path` |
| 승인·grant 기록 (`DATA_DIR`의 `env-skill-grants.json` · `mcp-tool-grants.json` · `skill-perm-requests.json` · `admin-requests.json` · `cron-run-requests.json` · `instruction-approvals.json`, `DATA_DIR/<owner>/skill-grants.json`, 각 기록 옆의 `.bak`·임시 파일 — 기록이 깨지면 `.bak`을 읽으므로 위조된 백업은 위조된 기록이다) | Read · Edit · Write | `devops-secret: approval record` |

- 판단은 `src/agent-runtime/policy/devops-secret-guard.ts`. `checkDevopsSecretForTool`이 도구마다 부르는 호출 모양은 그대로라
  Lean ToolPolicy 모델(`devopsSecret` 기본값)은 바뀌지 않는다.
- 경로는 SDK가 여는 방식대로 읽는다: 앞뒤 공백, `~`, NFC, 대소문자, `.`·`..`, 심볼릭 링크(없는 파일은 가장 깊은 기존
  조상까지). Bash는 `/`가 든 낱말마다 같은 방식(`$HOME` 포함)으로 본다. 절대 Glob 패턴은 `path`와 상관없이 패턴만으로도
  보고, `{a,b}`는 펼쳐서 본다(256개를 넘으면 거부). 상대 경로는 `..`로 올라간 뒤 저장소의 마지막 두 이름이 보일 때만
  잡는다 — 그 밖의 상대 경로와 `cd` 뒤의 Bash는 CLI 거부 규칙(`settings.permissions.deny`)과 샌드박스가 막는다.
- 거부 문구는 이유를 따른다: 비밀 저장소, 승인 기록, 그 밖(GitHub·키체인 자격, 브로커 파일) 셋.
- 샌드박스(`build-stream-options.ts`)는 모든 모델 세션에 같은 경로를 OS 수준으로 건다: `denyRead: [SECRETS_DIR, …자격 파일]`,
  `denyWrite: [SECRETS_DIR, …승인 기록]`, `failIfUnavailable: true`(샌드박스가 뜨지 못하면 명령을 실행하지 않는다.
  예외는 `.env`의 `SOMA_SANDBOX_ALLOW_UNAVAILABLE=true` — `src/config.ts` `getSandboxAllowUnavailable`).
- gh TLS(`enableWeakerNetworkIsolation` — macOS trustd 조회, gh 같은 Go 도구의 인증서 확인)는 어드민 프로필만 켜고, 호스트
  `.env`에 `SOMA_SANDBOX_WEAKER_NETWORK_ISOLATION=1`(또는 `true`)이 있으면 그 호스트의 모든 샌드박스 세션에 켜진다 — 그때는 어느
  세션이든 봇으로 `gh`를 써 GitHub에 닿는다(`src/config.ts` `getSandboxWeakerNetworkIsolation`, 네트워크 허용 목록·파일 규칙은 그대로).

### 6a-2. 어드민도 샌드박스 안 (env-access WU2, #1210)

| 무엇 | 어떻게 | 위치 |
|---|---|---|
| 어드민 세션 | 항상 샌드박스. 어드민 프로필 = 모든 도메인(`WebFetch(domain:*)` 허용 규칙) · `localhost`/`127.0.0.1` · 로컬 바인딩 · gh TLS(`enableWeakerNetworkIsolation`). 파일은 다른 샌드박스 세션과 같다 — 읽기 경계(아래)와 자기 CLI 임시 디렉터리(`/tmp/.soma-ct/{uid}`); 봇의 임시 디렉터리는 쓰지 않는다(모든 어드민이 같이 썼고 봇이 자기 파일을 둔다). 홈의 캐시는 쓰지 않는다(봇이 `npx -y`로 띄우는 MCP 코드가 npm 캐시에 있다). 캐시를 env로 옮기지도 않는다 — CLI env는 stdio MCP 자식이 물려받는다. 샌드박스 안 설치는 그 명령에만 캐시를 지정(`npm install --cache /tmp/{uid}/npm`, pnpm `--store-dir`, `PIP_CACHE_DIR`, `UV_CACHE_DIR`, `GOCACHE`) | `src/sandbox/admin-sandbox-profile.ts` `adminSandboxProfile` |
| 어드민 네이티브 쓰기 | 3b(쓰기 경계)가 어드민에게도 걸린다: 샌드박스 Bash와 같은 뿌리(작업 디렉터리 · `/tmp/{uid}`) 밖의 Write·Edit·NotebookEdit는 거부. PATH의 실행 파일(봇 유저 소유 `/opt/homebrew` 등)을 덮어 샌드박스 밖 실행을 얻는 길을 막는다 | `tool-policy.ts` 3b `else if` · Lean `adminNativeWriteGuard` |
| `sandbox off` | 호스트 운영자가 `.env`에 `SOMA_SANDBOX_OFF_ALLOWED=true`를 둔 호스트의 어드민에게만 효과. 그 밖에는 명령이 거부 이유를 답하고 세션은 샌드박스로 돈다(로그 경고) | `getSandboxOffAllowed` · `isSandboxOffInEffect` · `sandbox-handler.ts` · `sandbox-topic.ts` |
| 쓰기 보호(모든 세션, 샌드박스 켜짐·꺼짐 모두) | `Edit` 거부 규칙: 설정 디렉터리 · 실행 코드 루트 · 봇의 cwd · `DATA_DIR` · plugins 전체(각 경로의 링크·실경로 둘 다, 작업 디렉터리가 그 안이어도 예외 없음), 홈의 시작·신뢰 파일(LaunchAgents · 셸 rc · `.ssh` · git·CLI 설정 · 봇의 git 토큰 파일, 홈의 두 표기 모두). CLI가 샌드박스 `denyWrite`에도 합친다 | `protectedWriteDenyRules` |
| 자격 파일 읽기(모든 세션) | `.ssh` · `.config/gh` · `.config/gcloud` · `.aws` · `.azure` · `.kube` · `.docker/config.json` · `.netrc` · `.git-credentials` · `.gnupg` — 샌드박스 `denyRead` + `Read` 거부 규칙. 봇 자신의 GitHub App 토큰(git의 자격 증명 헬퍼가 읽는 `~/.soma-work-git-credential`, gh의 `$DATA_DIR/gh/hosts.yml`)은 git push·gh가 쓰므로 일부러 열어 둔다(한 시간짜리 봇 토큰) — `~/.git-credentials`가 아닌 이유는 거기에 사람의 다른 로그인이 있을 수 있어서다. 토큰은 git 주소와 설정 값에는 없다: `git remote -v`가 찍는다 | `credentialPaths` · `credentialReadDenyRules` |
| 읽기 경계(샌드박스 켜진 모든 세션 — 어드민 포함) | 읽기는 기본으로 닫고 작업 영역만 연다. 파일 도구(Read·Grep·Glob·LSP)는 CLI `permissions.blockReadsOutsideWorkingDirectories`가 작업 디렉터리(세션 폴더 · `/tmp/{uid}`) 밖 읽기를 모든 권한 모드에서 거부한다 — 허용 규칙도 훅의 allow도 풀지 못한다(실측 2.1.321). `blockReadsExemptPaths`로 통과시키는 것: 배포의 `dist` · 로드한 플러그인 · `DATA_DIR/{uid}`(메모리 · 자기 스킬 · 업로드; 프로젝트 작업은 스킬 · 업로드만 — §6a-3) · grant 쓰기 루트 · grant 받은 환경 스킬 디렉터리. CLI 자신의 세션 파일(큰 도구 결과)은 그대로 읽힌다. Bash는 샌드박스 `denyRead`가 데이터 루트(홈 · `/Users` · `/opt` · 공용 임시 디렉터리 · 마운트 볼륨 · 배포 · `DATA_DIR` · CLI 설정 디렉터리)를 닫고 `allowRead`(denyRead보다 우선)가 자기 루트 · 작업 디렉터리 · 실행 코드 루트의 코드(`dist` · `node_modules` · `packages` · `somalib`) · 플러그인 · Homebrew 런타임 디렉터리(`bin` · `Cellar` · `lib` … · `etc`는 TLS 인증서 저장소만, `var`는 닫힘) · 홈의 툴체인(`.gitconfig` · `.soma-work-git-credential` 포함) · `GH_CONFIG_DIR` · 셸 스냅샷을 다시 연다. 일부러 막은 경로(비밀 저장소 · 자격 파일 · grant 없는 환경 플러그인)와 같거나 그 안 · 그 위인 항목은 다시 열지 않는다. 샌드박스는 실경로로 비교한다 — `/tmp` 같은 링크를 막으면 그 아래 모든 표기가 막히므로 목록은 실경로로 쓴다. CLI 임시 디렉터리는 `CLAUDE_CODE_TMPDIR=/tmp/.soma-ct/{uid}`(부모와 함께 봇 소유 0700, `O_NOFOLLOW`로 확인 — 세션은 그 안에만 쓰고 그 디렉터리를 바꿔치기하지 못한다. 링크가 서 있으면 쓰지 않고 셸은 닫힌 채로 실패한다)로 옮긴다. 업로드는 `DATA_DIR/{uid}/uploads`에 저장한다(자기 세션만 읽고 어떤 세션도 쓰지 못함; 만들 수 없으면 다른 곳에 두지 않고 `download_failed`). 세션이 쓸 수 있는 루트가 링크를 거쳐 다른 곳을 가리키면 열지 않고(경고), 작업 디렉터리 자체가 그러면 세션을 시작하지 않는다. slack-mcp `send_file`·`send_media`는 비어드민에게 `/tmp/{uid}`와 그 턴의 작업 디렉터리 안의 파일만 받고(실경로로, `SOMA_UPLOAD_ROOTS`), 확인한 그 파일을 `O_NOFOLLOW` 핸들에서 복사한 사본을 올린다. 작업 디렉터리를 만들지 못하면 세션을 시작하지 않는다. 봇 자신의 GitHub 토큰(`.soma-work-git-credential` · `GH_CONFIG_DIR`)은 git·gh가 쓰도록 계속 읽힌다 | `src/sandbox/tenant-read-boundary.ts` · `applyTenantReadBoundary` · `src/file-handler.ts` `uploadsDirFor` |
| 에이전트 env(모든 세션) | `options.env`는 셸·훅·stdio MCP 서버가 통째로 물려받는다. 그래서 봇 `process.env`는 허용 목록만 넘긴다(`inheritedAgentEnv`): OS 세션(`PATH`·`HOME`·`USER`·`SHELL`·`TMPDIR`·`TZ`·`LANG`·`LC_*`·`TERM`) · TLS·프록시 설정 · soma-work 위치(`SOMA_CONFIG_DIR`·`CLAUDE_CONFIG_DIR`·`DATA_DIR`·훅 포트) · 로그 레벨. 봇 `.env`의 비밀(Slack 토큰·서명 키·GitHub 앱 키·대시보드 JWT 키·Google 시크릿)은 넘기지 않는다 — 감사(2026-11-27)에서 셸이 17개를 읽었다. 봇의 GitHub 토큰(`GITHUB_TOKEN`만 — 다른 사람의 것일 `GH_TOKEN`은 아님)은 `GH_CONFIG_DIR`가 없을 때만(PAT 설정) 넘긴다. 비밀번호가 든 프록시 URL은 넘기지 않는다. 모델 자격은 llmux 주소와 키뿐이다 — 프로바이더 키와 Bedrock·Vertex 선택은 넘기지 않는다. 번들 스킬의 비밀 아닌 설정(HTML 서버 bind·port·root, chore 경로, Playwright·Chromium 경로)과 빌더가 존중하는 CLI 설정은 목록에 있다. 더 필요한 것은 운영자가 `config.json#claude.env`에, soma-work MCP 서버가 쓰는 것은 그 서버의 설정에(mcp-tool-permission의 `ADMIN_USERS`, server-tools의 `SSH_AUTH_SOCK`). 그 서버들은 봇 프로세스 안에서 돌지만 `process.env`를 읽지 않고, 띄우는 자식(ssh·gh·`bash -n`)에도 같은 줄인 env만 준다(`agentChildEnv`, 모델 자격 없음 — `internal-mcp-servers.test.ts`). 메일함 주인의 세션은 메일함 클라이언트 설정 파일(`MAILBOX_CONFIG`)을 셸로 읽는다. 쿼리 옵션 디버그 로그는 `loggableOptions`(env·MCP env·헤더는 이름만, MCP args는 개수, URL은 origin, 봇 안의 서버는 인스턴스 표시만), 로거는 PEM 개인키도 가린다(키 본문이 따르는 머리말만) | `src/auth/query-env-builder.ts` · `src/agent-runtime/claude-code/loggable-options.ts` · `packages/common/src/logger.ts` |
| 네트워크(샌드박스 세션) | 비어드민: dev 허용 목록, `strictAllowlist: true` — 목록 밖 도메인은 묻지 않고 거부(bypass 모드는 CLI가 묻는 것을 모두 허락해 허용 목록이 아무것도 막지 못했다, 실측). `sandbox network off`(허용 목록 끄기): 샌드박스 명령은 모든 도메인(`allowedDomains: ['*']`, 네이티브 WebFetch 승인은 그대로 — 실측). 어드민: 토글과 상관없이 모든 도메인(`WebFetch(domain:*)`) | `build-stream-options.ts` · `sandbox-handler.ts` · `sandbox-topic.ts` |
| 프로젝트 설정 읽는 곳(모든 세션, #1242) | `settingSources: ['project']`인 메인 세션은 `projectConfigRoot`를 `DATA_DIR/session-project-config`로 둔다. 거기 있어도 되는 것은 CLI가 샌드박스를 띄울 때 직접 만드는 `.claude/.cc-writes`(로컬 설정 파일 옆의 원자적 쓰기 스테이징, 0700, 설정으로 읽지 않음)뿐이다 — 루트가 비어 있어야 한다고 했더니 첫 샌드박스 세션 뒤 모든 세션이 거부됐다(dev 2026-11-13). CLI는 프로젝트 설정(훅·권한)·프로젝트 MCP 설정(`.mcp.json`, 위 디렉터리까지)·`.claude` 설정 트리를 거기서 읽고, 작업 디렉터리에서는 읽지 않는다 — 둘 다 그 안의 명령을 CLI가 샌드박스 밖에서 돌리는데 작업 디렉터리는 모델이 쓰기 때문. CLAUDE.md·계획 파일·작업 디렉터리 자체는 그대로(실측 2.1.321). 루트가 실제 디렉터리가 아니거나 그 스테이징 디렉터리 말고 다른 것(`.claude/settings.json`·`.mcp.json`·링크 …)을 담고 있거나, 세션이 쓰는 디렉터리(작업 디렉터리 · `/tmp/{uid}` · 어드민 임시 디렉터리) 안에 있거나, 그 위 디렉터리 어디에 `.mcp.json`이 있으면 세션을 시작하지 않는다 — CLI가 루트 위로도 `.mcp.json`을 찾기 때문(astra R2). `DATA_DIR`은 어떤 모델도 쓰지 못한다(보호 루트). 한 번에 읽는 것이라 가드·경합이 없다. one-shot 호출(`settingSources: []`)은 둘 다 읽지 않는다(실측). CLI를 올릴 때마다 호스트 셸에서 `scripts/verification/probe-cli-project-config-root.mjs`(샌드박스 켠 Bash 한 번 뒤 CLI가 루트에 남긴 것도 검사, exit 3) | `src/sandbox/project-config-root.ts` |
| MCP 서버 시작 위치(모든 세션, #1241) | CLI는 stdio MCP 서버를 샌드박스 밖에서 세션 작업 디렉터리를 cwd로 띄우고, 서버 설정의 `cwd`는 무시한다. 그래서 모든 stdio 서버를 `sh -c 'cd -- "$1" \|\| exit 1; shift; exec "$@"' mcp-launch / <원래 명령> …`으로 감싼다 — npx·uvx 같은 런처가 작업 디렉터리와 그 위에서 모델이 심은 패키지 설정·패키지(`.npmrc`·`package.json`·`node_modules/.bin`·`uv.toml` …)를 읽지 않는다. `/`인 까닭: 봇 소유 폴더는 그 위 조상(배포 루트 등)으로 런처가 올라가 쓰기 가능한 형제 폴더를 읽을 수 있다(astra R2). 봇이 `/`를 쓸 수 있거나 세션 쓰기 루트에 들면 세션이 시작되지 않는다. 대가: 서버의 cwd는 `/`다 — cwd를 기본 작업 범위로 삼는 서버에는 경로를 인자로 준다. 봇이 설정한 외부 서버는 옵션에서 감싼다(soma-work 자신의 서버는 봇 안에서 돌아 띄울 것이 없다; 그 자식의 cwd도 `/`). 플러그인 서버는 플러그인 캐시(`PLUGINS_DIR`, 세션이 쓰지 못함)의 `.mcp.json`·매니페스트 `mcpServers`(인라인·JSON 파일)에서 stdio 항목의 command만 감싸 제자리에 다시 쓴다 — 자리표시자(`${CLAUDE_PLUGIN_ROOT}`·`${user_config.*}`·`${CLAUDE_PLUGIN_DATA}`)·자격 변수 차단·서버 이름·HTTP/SSE/WS는 CLI가 그대로 처리한다. 감쌀 수 없는 플러그인(캐시 밖, `.mcpb` 번들, 플러그인 밖 파일, 읽거나 쓸 수 없는 설정)은 `skipMcpDiscovery`로 MCP 서버를 끄고 경고한다. slack-mcp 파일 경로는 절대 경로만. 남은 같은 부류(플러그인 훅·LSP 서버의 cwd)는 후속 이슈. 실측: `scripts/verification/probe-cli-mcp-launch-dir.mjs`(CLI 2.1.321, `LAUNCH DIR HOLDS`) | `mcp-launch-dir.ts` · `build-stream-options.ts` |
| ssh | 2단계 ssh 금지가 어드민 블록을 떠나 모든 사용자에게(`ssh-ban: ssh command`, 문구는 `ssh_exec` 안내). 호스트 명령은 server-tools `ssh_exec`(샌드박스 밖, 봇의 키) — 비어드민은 4단계가 항상 거부 | `tool-policy.ts` · `server-tools-mcp-server.ts` `handleSshExec` |
| 환경 사용자의 PR 작업(#1211) | server-tools `gh_pr`: 환경 절의 `envUser`(예 `env:<org>-dev2`)로, 그 환경의 `github.token`(`$secret`, 어떤 모델도 읽지 않음)으로 PR을 본다·승인한다·머지한다. 승인은 `approveWhen`, 머지는 `mergeWhen`(작성자·base·체크가 하나 이상 보고됐고 전부 초록)일 때만, 둘 다 호출자가 `view`로 본 head SHA에 고정. 승인 뒤 head·base가 바뀌었으면 그 승인을 철회하고, 머지 직전에 head·base를 다시 읽는다(마지막 순간의 base 변경은 저장소 브랜치 규칙이 막는다 — 24 §6). 토큰은 `$secret` 참조만(config.json 평문 토큰은 버림). 요청자가 없는 세션의 쓰기는 거부(요청자 = Slack 사용자 ID, 또는 환경 유저 자신의 세션이면 설정된 그 `env:<name>` — 그 세션은 호스트만 연다, `mcp-config-builder.ts` `buildServerToolsServer`). 쓰기는 실행 전에 `DATA_DIR/env-audit/env-audit.jsonl`에 의도를 남기고 결과를 다시 남긴다 — 의도를 못 쓰면 실행하지 않고, 결과만 못 쓰면 "실행됐음, 다시 하지 말 것"이라고 답한다. 비어드민은 4단계가 항상 거부(환경 grant는 WU4 #1212) | `server-tools-mcp-server.ts` `handleGhPr` · `packages/process-shared/src/env-github/` `env-github.ts` · `env-audit.ts` · `env-github-config.ts` `loadEnvGithub` · `env-pr-action.ts` `runEnvPrAction` · `build-stream-options.ts` `ADMIN_ONLY_SERVER_TOOLS` |
| 환경 계정 로그인(#1211 WU3b) | server-tools `login`: 환경 절의 `web.logins.<이름>`(`url` https만 · `format` `json`(기본)·`form` · `body`, 비밀번호는 `$secret` · `token` `json:<경로>`(2xx) 또는 `cookie:<이름>`(2xx, 또는 `successRedirect` 경로로 가는 3xx — 같은 호스트만), 마지막 `Set-Cookie`가 이기고 지우는 쿠키는 세션이 아니다. `body`에 `$secret`이 없는 로그인은 빠진다)으로 환경 웹앱에 로그인하고 세션만 돌려준다 — 비밀번호는 server-tools가 샌드박스 밖에서 읽고 어떤 모델도 보지 않는다. 거절된 로그인은 호스트와 상태 코드만 말한다(응답 본문은 보낸 값을 되울릴 수 있다). 리다이렉트는 따라가지 않는다. 원장에 의도 → `done`(`kind`)/`failed`를 세션·비밀번호 없이 남기고, 의도를 못 쓰면 보내지 않고, `done`을 못 쓰면 세션을 내주지 않는다. 요청자 없는 세션은 거부. 비어드민은 환경 서버에서 그 환경 허용으로만(WU4), 그 밖은 어드민 전용 | `server-tools-mcp-server.ts` `handleLogin` · `env-login.ts` · `build-stream-options.ts` `ADMIN_ONLY_SERVER_TOOLS` |
| 환경 저장소 읽기(#1213 WU5) | server-tools `gh_read`: 환경의 `github.token`으로 `repos/<owner>/<name>/…` 한 경로를 GET만 한다 — 저장소가 `github.repos`에 있고, 경로가 배포 확인·QA가 읽는 경로 모양 허용 목록(`pulls/<n>/files` · `commits/<sha>/check-runs` · `compare/…` · `issues/<n>/comments` · `branches/<b>` · `contents/…` · `actions/runs/<id>/jobs` …)에 맞을 때만. 설정(`branches/<b>/protection`)·secrets·variables·hooks·keys·environments·collaborators, 다른 저장소의 내용을 돌려주는 경로(`issues/<n>/parent`·`sub_issues`·timeline)는 읽지 않는다(토큰이 org 어드민 것일 수 있다). 204는 빈 답, 리다이렉트(3xx)는 따라가지 않는다(옮겨진 이슈의 새 저장소가 허용 밖일 수 있다). GitHub은 포크 네트워크의 커밋·객체를 허용된 저장소 경로로도 SHA로 돌려준다(cross-fork object reference) — 그래서 SHA로 원시 객체를 읽는 `git/blobs·trees·commits·tags`는 열지 않고, SHA로 내용을 읽는 경로(`commits/<sha>`, compare의 SHA 쪽, `contents?ref=<sha>`, `commits?sha=<sha>`)는 서버가 먼저 그 커밋이 `github.readRefs`(없으면 기본 브랜치) 중 하나에 있는지 compare로 확인한다(`ahead`·`identical`). 아니면 거부한다(fail-closed, 거부는 기억하지 않고 증명은 프로세스 동안 기억). 커밋의 체크·상태·PR 목록은 그 저장소 자신의 기록이라 확인하지 않는다. 커밋·compare·브랜치의 ref는 `/`를 담을 수 있다(`deploy/dev2`). 점 세그먼트·인코딩된 점·`?`는 거부. `fields`(점 이름, `[]` = 목록의 각 원소, 최대 40개)가 있으면 토큰을 지운 뒤 그 부분만 남기고, 20만 자 넘는 답은 잘라서 `truncated`. 쓰기가 없어 원장에 남기지 않는다. QA 스킬은 프로필에 `github.server`가 있으면 이것으로 읽고(없으면 `gh` — 어드민 세션은 샌드박스 Bash, 다른 세션은 아래 dev-tools `gh`, 둘 다 닿지 않으면 `missing: github`), `qaEnv.logins`가 있으면 `login`으로 세션을 받는다. 비어드민은 환경 서버에서 그 환경 허용으로만 | `server-tools-mcp-server.ts` `handleGhRead` · `packages/process-shared/src/env-github/env-github.ts` `repoRead`·`repoReadPath` · `build-stream-options.ts` `ADMIN_ONLY_SERVER_TOOLS` |
| 환경 Cloudflare 호출(#1214 WU6) | server-tools `cf_api`: 환경 절 `cloudflare`의 범위 한정 토큰(`$secret`, 어떤 모델도 읽지 않음)으로 그 환경의 존(`/zones/<32-hex id>/…`)만 부른다. 토큰·member·user 경로는 범위와 상관없이 못 간다. 존 아래는 기본 부분(`dns_records`·`settings`·`purge_cache`·`ssl` …)과 운영자가 `cloudflare.parts`에 적은 것만(다른 시스템 자격이 담길 수 있는 곳 — healthchecks(요청 헤더)·rulesets·firewall·filters·pagerules(헤더 고정값·식·전달 URL)·custom_hostnames(`ssl.custom_key`)·logpush — 은 명시해야. 리다이렉트는 따라가지 않는다: 읽기는 실패, 쓰기는 `unknown`), 존 자체는 읽기만(삭제·일시정지·플랜 변경 금지). `GET`은 그대로, 쓰기(`POST`·`PUT`·`PATCH`·`DELETE`)는 `write: true` + 요청자 + 원장 의도(존·경로·쿼리·본문 SHA-256) → `done`/`failed`(2xx라도 `success: false`면 `failed`, `success: true`가 아니면·답이 없거나 본문을 못 읽거나 5xx면 `unknown`, 빈 204는 `done`, 다시 하기 전에 확인. 본문 상한은 UTF-8 64 KiB). 오류는 상태·`errors[]`만, 토큰은 지운다. config.json 평문 토큰은 절째 버린다. 옛 브로커의 임대(forge 키로 단기 토큰 발급 + Slack 카드, #1214에서 제거)를 대신한다 — 승인은 환경 허용(또는 어드민). 위는 원래 모양(`reach: "zones"`, 계정 `default`)이다. `cloudflare.accounts`는 계정마다 토큰을 따로 두고 `cf_api {account}`로 고른다. `reach: "account"`(32-hex `id` 필수)는 `/accounts/<id>`(전체 계정 목록은 못 감)·`/accounts/<id>/<부분>/…`(기본 `workers`·`d1`·`storage`·`r2`·`pages`·`queues`·`hyperdrive`·`vectorize`·`ai`·`ai-gateway`·`workflows`·`images`·`rules`·`browser-rendering`, 나머지는 `parts`에 적어야, "전부" 스위치 없음. 자격증명을 발급하는 부분 `calls`·`cfd_tunnel`·`tunnels`·`warp_connector`·`secondary_dns`·`challenges`·`stream`·`access`·`gateway`·`devices`·`zerotrust`·`teamnet`·`mtls_certificates`·`magic`·`iam`·`pubsub`은 적어도 못 감)·`/zones`(읽기, `account.id`·`match=all` 강제, 답은 이 계정 존만)·`/zones/<존>/…`(목록에 있거나, 그 토큰으로 `GET /zones/<존>`을 물어 그 계정 소속이라고 확인된 존, 존 부분 규칙은 `zones`와 같음)을 연다. 범위와 상관없이 `tokens`·`token`·`service_tokens`·`members`·`memberships`·`temp-access-credentials`·`tails`·`upload-token`·`assets-upload-session`·`direct_upload`·`deploy_hooks`·`edge-preview` 세그먼트(통째 일치)와 Images 서명 키, `/user…`·`/graphql`, 계정·존 자체 쓰기는 못 간다. `form`은 multipart 본문(원장엔 `formSha256`), JSON 아닌 읽기 답은 텍스트로(UTF-8이 아니면 base64, `encoding: "base64"`), JSON 답의 자격 필드(`token`·`api_token`·`secret`·`credentials_file`·`private_key`·`uploadURL`·`signed_url` 등)는 가린다. 계정 하나의 시크릿이 깨지면 그 계정만 빠진다. 계정의 `sources`(`owner/name` → 브랜치)에서 서버의 `github.token`으로 Worker 모듈(`form.repo` + `files[].source`)과 정적 에셋(`assets`, 스크립트 PUT만, 업로드 세션·완료 토큰은 도구 안에서만)을 그 브랜치의 한 커밋에서 읽는다 — 원장에 `source.commit` | `server-tools-mcp-server.ts` `handleCfApi` · `env-cloudflare.ts` · `build-stream-options.ts` `ADMIN_ONLY_SERVER_TOOLS` |
| dev-tools `gh`(샌드박스 밖 gh) | 내부 MCP 서버 `dev-tools`의 도구 하나 `gh`(`mcp__dev-tools__gh`, 입력 `{args: string[]}` — `account`가 있으면 봇이 아니라 아래 `account` 행의 경로이고, 서버는 `github` 절이 있는 서버가 있으면 봇 신원 없이도 등록된다): `gh`를 셸 없이 argv로, 샌드박스 밖에서 봇으로 실행한다. 까닭: 비어드민 샌드박스의 `gh`는 TLS 검증에 실패한다(`x509: OSStatus -26276` — `enableWeakerNetworkIsolation`은 어드민 프로필에만; `api.github.com`은 허용 목록에 있으니 도메인 차단이 아니다). server-tools는 환경 제어 서버로 남고 `gh`는 일반 개발 도구라 별도 서버다. 등록: Slack 컨텍스트와 봇 GitHub 신원이 있는 턴, 모든 사용자. 외부 `github` MCP 서버는 기본으로 뜨지 않으니(설정하면 뜬다) 세션이 GitHub를 읽고 쓰는 길은 이것이다. 신원은 봇뿐, 출처는 하나: 호스트가 서버 env로 주는 봇 소유 설정 디렉터리(`SOMA_DEV_TOOLS_GH_CONFIG_DIR` — 절대 경로, 링크 아닌 일반 파일 `hosts.yml`에 `github.com:` 블록 하나와 그 바로 아래 `oauth_token: <안전한 한 단어>` 하나 필수, 호출마다 확인 — 토큰이 없으면 gh가 OS 키링으로 넘어가 거기 로그인한 사람으로 돌 수 있다), 없으면 모든 호출이 `no bot GitHub identity`, gh를 띄우지 않는다. 그 디렉터리는 App 토큰을 갱신마다 쓰는 디렉터리, App이 없으면(PAT 설정) 빌더가 데몬 자신의 `GITHUB_TOKEN`을 `DATA_DIR/dev-tools-gh/hosts.yml`에 쓴 것(링크를 따르지 않는 원자적 쓰기, 파일 0600·디렉터리 0700, 바뀔 때만 다시 씀, 쓰기 실패면 그 턴엔 dev-tools 없음). 토큰은 데몬에서 읽는다 — 서버가 물려받는 에이전트 env에서는 운영자 `claude.env`가 `GITHUB_TOKEN`을 다른 사람 것으로 덮을 수 있다(2층이 1b층을 덮는다). `DATA_DIR`은 어떤 모델 세션도 읽지 못한다. 서버 설정에는 경로만, 토큰은 넣지 않는다(SDK가 서버 설정을 CLI 명령줄에 올린다). 상속된 `GITHUB_TOKEN`·`GH_TOKEN`·`GH_CONFIG_DIR`, `GH_HOST`·엔터프라이즈 토큰, OS 사용자의 `~/.config/gh`(사람의 OAuth 토큰일 수 있다)는 쓰지 않고, gh env에는 토큰 변수를 두지 않는다(gh는 그것을 `hosts.yml`보다 먼저 쓴다). 실행: 절대 경로 `gh`를 셸 없이 띄우고, stdin 닫음, 호출마다 새 0700 임시 디렉터리(=cwd·`HOME`·`GH_CONFIG_DIR`, 끝나면 지움) — 서버가 확인한 토큰을 그 안의 새 `hosts.yml`(0600, 같은 모양)에 고정하므로 gh는 공유 디렉터리를 읽지 않는다(확인 뒤 공유 파일에서 토큰이 사라져도 gh가 OS 키링으로 넘어가지 않는다), env는 허용 목록으로 새로(프롬프트·페이저·브라우저·에디터 끔), 120초 제한, 스트림마다 20만 자 상한(`truncated`), 토큰 모양 문자열은 지운다. 결과 `{exitCode, stdout, stderr, truncated}`, 0이 아닌 종료는 `isError`. 서버는 뜰 때 `gh --version`을 한 번(셸 없이, 신원 없이 빈 설정 디렉터리로, 5초 제한) 돌려, 분류기 플래그 표를 읽어 온 버전(`GH_ARGV_GH_VERSION`)과 다르거나 읽지 못하면 두 버전만 담아 경고를 남긴다 — 막지는 않는다(새 gh가 더한 플래그는 표에 없어 거부되고, 바뀐 플래그는 표를 다시 읽어야 안다). argv: 허용 목록 분류기 하나(`classifyGhArgv`, 순수·예외 없음)를 정책 1b(모델에게 거부 문장, 모든 모드·어드민 포함)와 서버(실행 전 거부 — 훅 결정은 훅 전송이 닫히면 사라질 수 있다)가 같이 쓴다. 목록에 없는 명령·서브명령·플래그는 거부하므로 새 gh 플래그도 거부된다. 읽기: `pr`·`issue`·`repo`·`run`·`workflow`·`release`·`label`·`search`·`cache`·`ruleset`·`variable` 조회, `api` GET(자격 경로 — secrets·keys·hooks·installation·tokens·`user/…` 등 — 제외; 단 `repos/{owner}/{repo}/` 아래 저장소 데이터 경로 `contents`·`branches`·`commits`·`compare`·`tags`·`readme`·`git/ref(s)`·`git/matching-refs`·`git/trees` 뒤의 파일 경로·ref, 그리고 저장소·소유자 이름과 `labels`·`environments`·`variables` 뒤의 이름 한 칸은 자격 구역이 아니다 — `keys`라는 파일이나 `app`이라는 저장소를 읽을 수 있다). 쓰기: `pr create\|merge\|comment\|review\|edit\|close\|reopen\|ready`, `issue create\|comment\|edit\|close\|reopen`, `label create\|edit`, `api` REST 쓰기 허용표(리뷰 코멘트·답글·리뷰·리뷰어 요청·이슈 코멘트·라벨·리액션, 표의 필드만), `api graphql`은 query 또는 허용 mutation(`resolveReviewThread`·`addPullRequestReviewThreadReply`·`addComment`·`minimizeComment`·`addReaction` …)만 — 리뷰 스레드 해결은 GraphQL로만 된다. `query`·`operationName`은 평범한 필드로 한 번씩만(`query[]`·`operationName[x]`처럼 괄호 붙은 이름은 검사하지 않은 두 번째 문서를 보낼 수 있어 거부). 저장소 명령은 `-R owner/name`(체크아웃 없음, 호스트 붙은 `HOST/OWNER/REPO` 거부); 소유자 제한은 없다(쓸 수 있는 범위는 App 설치가 정한다). `pr create`는 `-R`·`--head`(이미 push한 브랜치)·`--title`·`--body`가 있어야 한다 — 그러면 gh가 체크아웃을 읽지도, 포크·push하지도, 묻지도 않는다. 본문은 6단계 PR-이슈 전제가 `ghPrCreateBody`로 읽는다. REST `POST …/pulls`와 GraphQL `createPullRequest`는 거부하고 이 형태를 알려 준다(본문을 읽는 자리가 하나다). `pr merge`는 PR 번호(또는 `-R`과 같은 저장소의 URL)·`-R`·`--match-head-commit <40자 SHA>`와 `--merge`·`--squash`·`--rebase` 중 하나가 있어야 한다 — 세션이 `github` MCP의 머지 도구로 하던 일을 같은 봇 신원으로, 확인한 커밋에 고정해 한다. `--admin`(브랜치 보호 우회)·`--auto`·`--disable-auto`·`--delete-branch`·`--author-email`은 거부. 머지 큐가 있는 base에서는 gh가 `--auto` 없이도 자동 머지를 켜므로 서버가 먼저 `isMergeQueueEnabled`를 읽어 `false`일 때만 머지한다. REST `PUT …/merge`와 GraphQL 머지 mutation은 거부하고 이 형태를 알려 준다. 계속 거부와 까닭: `workflow run`(되돌릴 수 없는 일은 프롬프트가 먼저 묻는 경로에), `run rerun`(지난 배포·릴리즈 실행을 다시 돌리면 다시 배포된다 — REST `…/rerun`·GraphQL `rerequestCheckSuite`도 같은 까닭으로 거부)·`run cancel`(배포 중간에 끊으면 반쯤 배포된 채로 남을 수 있다) — 둘 다 권한 프롬프트가 먼저 묻는 경로(어드민 세션의 Bash gh)에서, 저장소 쓰기(`create`·`delete`·`edit`·`rename`·`archive`·`fork` …)·`release` 쓰기·`variable set\|delete`·`cache delete`·`label delete`·`issue delete\|transfer\|pin\|lock\|develop`·`project` 쓰기, 자격·호스트를 다루는 `auth`·`secret`·`ssh-key`·`gpg-key`·`gist`·`codespace`·`extension`·`alias`·`config`·`org`·`attestation`, 그리고 `--web`·`--hostname`·`authorization`/`x-github-*` 헤더 같은 플래그와 파일 입력(`-F key=@파일`·`--body-file`·`--input`·stdin `-` — 파일·브라우저·호스트에 닿는 통로). 계획 미시작 턴(6c)에서는 분류기가 읽기로 판정한 호출만 돈다(쓰기와 `account`는 거부). 기록: `githubWritesOf`가 argv를 따옴표 친 `gh …` 명령으로 읽어 PR·이슈 생성, PR 머지, PR/이슈 닫기를 Bash `gh`처럼 남기고, `githubEffectsOf`는 결과의 `stdout`·`stderr`를 gh 출력으로 읽는다. server-tools `gh_read`·`gh_pr`은 그대로(환경별 토큰·머지 조건·감사 원장). 수직 추적: [dev-tools-gh-trace.md](./dev-tools-gh-trace.md) | `packages/mcp-servers/dev-tools` · `packages/process-shared/src/dev-tools/gh-argv.ts` `classifyGhArgv` · `tool-policy.ts` 1b `checkDevopsSecretForTool` · `session-link-capture.ts` `githubWritesOf` |
| dev-tools `gh`의 `account`(환경 GitHub 계정, #1578) | 입력에 `account` 키가 있으면(값과 무관 — 서버와 정책이 같은 판별) 봇 경로가 아니라 환경 경로다. `account` = `github` 절을 가진 server-tools 서버 이름(설정은 그대로 그 서버의 `github` 절). 두 형태만: 승인 `["api","-X","POST","repos/<owner>/<repo>/pulls/<n>/reviews","-f","event=APPROVE","-f","commit_id=<head SHA>"]`(선택 `"-f","body=<text>"`), 머지 `["pr","merge","<n>","-R","<owner>/<repo>","--match-head-commit","<head SHA>","--squash"]`(또는 `--merge`·`--rebase`). SHA는 40자 소문자, `<n>`은 1–9자리, 같은 키 두 번·`--flag=값`·붙은 값·표에 없는 토큰(읽기 포함)은 거절. 해석 결과 구조체만 `gh_pr`와 같은 승인·머지 코드(`runEnvPrAction` — 조건·SHA 고정·직전 재확인·원장)로 가고 `gh`는 띄우지 않는다, 원장 `tool: dev-tools.gh`. 정책 1b는 모든 사용자(어드민 포함): 이름 꼴(`isAccountName`, 아니면 `ACCOUNT_NAME_REASON`) 뒤 두 형태(`classifyAccountGhArgv`) — 거절은 봇 경로로 넘어가지 않는다. 4단계는 비어드민만: `envToolScope`가 이 호출을 "`account` 서버의 `github` 절, 어드민 전용"으로 읽어, 같은 서버·같은 grant의 `gh_pr`와 판정·문구·비밀 카드가 도구 이름(`gh`)만 빼고 같다 — 그 환경의 grant, 또는 그 서버 `github` 절 비밀이 모두 grant(항상·이 스레드)면 열리고, 아니면 거절(빠진 비밀이 있으면 비밀 카드). 그 이름이 설정에 있는지는 4단계(비어드민)와 서버("no GitHub account <name>", 어드민도)가 본다. 서버 env(`buildDevToolsServer`): `github` 절이 있는 서버가 하나라도 있으면 `SOMA_CONFIG_FILE`·`SOMA_SECRETS_DIR`·`SOMA_AUDIT_DIR`·`SOMA_REQUESTER`(server-tools와 같은 요청자 계산)를 더하고, 봇 신원이 없어도 뜬다(봇 경로는 그때 `no bot GitHub identity`) — 경로·식별자만, 토큰은 없다. `github` 절의 `$secret`만 푼다. 설정 검증은 `gh_pr`와 같은 `loadEnvGithub` 하나(`approveWhen`·`mergeWhen`이 `null`이면 `must be an object`). 도구 설명은 `account`로 고를 수 있는 이 호스트의 계정을 이름과 승인·머지 base 브랜치만으로 나열한다(`listGithubAccounts` — `tools/list`마다 설정을 다시 읽고, 비밀은 풀지 않으며 토큰·비밀 이름·저장소는 넣지 않는다, 계정이 없으면 설명은 그대로) | `packages/process-shared/src/dev-tools/gh-account-argv.ts` · `packages/mcp-servers/dev-tools` · `tool-policy.ts` 1b · `src/env-tool-scope.ts` `envToolScope` · `build-stream-options.ts` 4단계 콜백 · `env-skill-registry.ts` `checkEnvironmentToolAccess` · `secret-access.ts` `secretsForCall` · `mcp-config-builder.ts` `buildDevToolsServer` |
| Lean | `evaluateToolPolicySsh`(`Model.lean`), `ProofsSsh.lean` — 1b는 결정이 그대로이고 문구만 이유를 따름, ssh 금지는 어드민·사고 세션까지, 어드민 네이티브 쓰기 경계, 셋 다 해당 없으면 `evaluateToolPolicyMcp`와 같음. 9단계 `evaluateToolPolicyGh`, `ProofsDevToolsGh.lean` — 1b의 dev-tools gh 갈래: 분류기가 거부한 argv는 모드·어드민·사고 세션과 상관없이 `devops-secret: <이유>`로 거부, 6단계의 이 도구 갈래: 핸드오프 세션의 이슈 링크 없는 PR 생성은 언제나 거부. 다른 도구와, 두 갈래가 조용한 argv는 `evaluateToolPolicySsh`와 같음(벡터 `dev-tools-gh` 행). #1578: `account` 키가 있으면 원시값 `ghArgv`는 이름 꼴 + 두 형태 해석기의 거절 이유 — 판정 구조는 같아 증명은 그대로, 벡터는 실제 검사를 거치는 `concrete`의 `gh-account-*` | `verification/lean/SomaVerify/ToolPolicy/` |

CLI 순서 가정: 쓰기 보호와 자격 파일 읽기 금지는 CLI 거부 규칙이다. 정책 훅은 auto·bypass 모드의 네이티브 도구에
`allow`를 돌려준다. 그래도 두 규칙이 지켜지는 것은 CLI가 훅의 `allow`와 상관없이 거부된 경로를 막기 때문이다.
CLI 2.1.321에서 실측했고 2.1.354에서 다시 확인했다(2026-12-22, `scripts/verification/probe-cli-deny-before-hooks.mjs` exit 0; `settingSources: ['project']`, `bypassPermissions`, 훅은 항상 `allow`).
- 거부된 파일의 Read: 절대 경로, 상대 경로 모두 실패
- 거부된 디렉터리의 Write와 기존 파일 Edit: 실패
- 같은 디렉터리를 가리키는 심볼릭 링크를 거친 Write: 실패
- NotebookEdit: 실패
- Grep·Glob: 그 파일을 결과에서 뺀다
- 허용된 Read: 성공하고 훅에 닿는다

SDK·CLI 버전을 올릴 때마다 `node scripts/verification/probe-cli-deny-before-hooks.mjs`를 다시 돌린다. 이 스크립트는 단계마다 도구 호출을 따로 맞춰 보고 결과 전체와 디스크를 확인한다. 보호 단계는 CLI의 권한 거부 문구가 나와야 증명으로 친다. 종료 코드: 0 = 유지, 1 = 뚫림, 2 = 판정 불가(빠졌거나 다른 이유로 실패한 단계가 있음).

남는 길: 운영자가 `SOMA_SANDBOX_OFF_ALLOWED=true`로 연 호스트의 어드민 `sandbox off` 세션 — OS 규칙이 없고 CLI 거부 규칙과
정책 1b만 남는다.
- 설정은 비밀을 `{"$secret": "<name>"}`으로 가리킨다. 해석은 `@soma/process-shared/secret-ref`(이름 검증, 저장소 밖 링크 거부,
  없거나 빈 파일 = 오류). server-tools는 봇이 넘기는 `SOMA_SECRETS_DIR`로 해석하고, 풀리지 않는 서버는 뺀다.

### 6a-3. 프로젝트 작업 (ADR 0005)

사용자의 프로젝트는 `DATA_DIR/project-vault/<projectId>/`에 있고 어떤 모델도 파일로 닿지 못한다. 프로젝트 작업은 자기 프로젝트의
메모리만, `PROJECT_MEMORY` 명령으로만 읽고 쓴다. 왜 그런지는 [ADR 0005](../../adr/0005-projects-own-memory.md).

| 무엇 | 어떻게 | 위치 |
|---|---|---|
| 프로젝트 저장소(모든 세션) | 1b가 비밀 저장소처럼 거부한다(파일 도구 · 경로가 보이는 Bash · `cd` 뒤의 상대 이름). 샌드박스는 `denyRead`와 `denyWrite` | `devops-secret-guard.ts` `PROTECTED_DATA_DIRNAMES` · `build-stream-options.ts` |
| 샌드박스 없이는 안 돌림 | 말한 사람이 자기 샌드박스를 꺼 두었어도 프로젝트 작업은 샌드박스 안에서 돈다. 샌드박스를 확실히 켤 수 없으면 턴을 거절한다: 호스트가 샌드박스 없는 실행을 허락할 때(`SOMA_SANDBOX_ALLOW_UNAVAILABLE`), 환경 유저, 원격 노드의 카드. 샌드박스를 끌 수 있는 호스트(`SOMA_SANDBOX_OFF_ALLOWED`)에서는 하던 작업을 프로젝트에 넣을 수 없다(샌드박스 밖에서 시작했을 수 있다) | `src/sandbox/sandbox-state.ts` `sandboxOffFor` · `src/projects/turn.ts` `projectSandboxRefusal` · `projectTurnOf` · `src/projects/task.ts` `putIntoProject` |
| 개인 메모리 | 프로젝트 작업에서는 `DATA_DIR/{uid}`의 `uploads` · `skills`만 열린다. `memory` · `MEMORY.md` · `USER.md`는 샌드박스 `denyRead`와 `Read` 거부 규칙으로 닫는다. 프롬프트에는 프로필만 들어간다 | `tenant-read-boundary.ts` `projectTaskOwnData` |
| 누가 지시하나 | 프로젝트를 만든 사람, 프로젝트 전체를 허락받은 사람(`guests`), 작업 하나를 허락받은 사람(`allowed`). 턴마다 저장소에 다시 묻는다. 일반 작업에서 한 승인과 신뢰 목록은 프로젝트를 열지 않는다 | `projectTurnOf` → `ProjectVault.mayInstruct` |
| 다른 사람의 지시 | 프로젝트를 만든 사람에게 묻고 24시간 기다린다: 이 작업만 허용 · 이 프로젝트에서 계속 허용 · 거절. 새 작업도 같다. 허락은 프로젝트에 적히고 프로젝트 화면에서 거둔다 | `src/instruction-approval.ts` · `slack-handler.ts` `holdForOwnerApproval` |
| 관리자 | 대시보드의 관리자 모드에서 묻지 않고 지시하고, 사람을 더하고 빼고, 요청에 답한다. Slack에서는 다른 사람과 같다 | `dashboard.ts` `adminModeOpts` · `projects-routes.ts` |
| 허락받은 사람의 턴 | 그 사람의 계정 · 권한 · 비용으로, 언제나 샌드박스 안에서 돈다. 메모리를 바꾸는 일은 모두 제안으로 남는다 | `build-stream-options.ts` · `memory.ts` `Writer` |
| 크론잡 | 잡을 더한 사람의 말로 본다. 프로젝트 전체를 허락받지 않은 사람의 잡은 만든 사람이 허락할 때까지 돌지 않고, 내용이 바뀌면 다시 묻는다. 돌 때마다 확인한다. 프로젝트 작업의 턴은 말한 사람이 그 프로젝트에 더한 잡만 만들고 고치고 지우며, 그 잡은 작업의 채널에만 쓴다(다른 곳에 쓰는 잡은 프로젝트 화면에서). 작업 하나만 허락받은 사람의 턴은 잡을 만들지 못한다(일반 작업으로 샌드박스 밖에서 돌 수 있다) | `src/projects/crons.ts` `projectStopOf` · cron MCP `notItsOwnJob` · `postsElsewhere` |
| 판단할 수 없을 때 | 저장소나 프로젝트를 읽지 못하면 턴을 거절한다. 일반 작업으로 돌리지 않는다 | `projectMembershipOf` |

## 6b. Environment Skill Admin Approval

환경 플러그인(배포가 `config.json` `plugin.envPlugins`에 표시한 플러그인)의 스킬은 어드민(`ADMIN_USERS`)만 바로
실행하고, 그 밖의 사용자는 어드민의 허용이 있어야 실행한다. 다른 사용자의 개인 스킬에 소유자 허용을 받는 흐름
(`skill_perm_`)을 그대로 따르고, 승인자만 어드민으로 바뀐다. 운영 설명은 `docs/runbook/add-new-deploy.md` §8.5.

| 부분 | 위치 |
|---|---|
| 환경 스킬 판정 (`plugin:skill` / 맨이름) | `src/env-skill-registry.ts` (`resolveEnvSkillKey`, `checkEnvSkillPermission`) |
| 결정 — 모델의 `Skill` 호출·플러그인 파일 읽기 | `evaluateToolPolicy` 6b단계 (`agent-runtime/policy/tool-policy.ts`, `ENV_GATED_TOOLS`), Lean 모델 phase 4 (`verification/lean/SomaVerify/ToolPolicy/ProofsEnvSkill.lean`) |
| 결정 — 환경 플러그인의 MCP 도구 | `evaluateToolPolicy` 6d단계 (`PLUGIN_MCP_TOOL_PREFIX`, `ctx.checkEnvPluginMcpPermission` → `checkEnvPluginMcpAccess`), Lean `evaluateToolPolicyMcp` (`ProofsEnvMcp.lean`) |
| 결정 — `$plugin:skill` | `SkillForceHandler.resolveSkill` (중첩 참조 포함, 같은 판정 함수) |
| 집행 — 어드민 요청 | `build-stream-options.ts` 훅의 `onEnvSkillDenied` → `slack/env-skill-permission-request.ts` (어드민 DM, 실패 시 스레드) |
| 허용 저장 | `user-skill-grants-store.ts`, 예약 소유자 `env-skills` → `DATA_DIR/env-skill-grants.json` + 스레드 허용(메모리, 12h) |
| 요청 저장 | `skill-permission-request-store.ts` (소유자 `env-skills`, 스레드별 중복 제거, 어드민 DM 위치 기록) |
| 어드민 답 | `slack/actions/env-skill-permission-action-handler.ts` (`env_skill_perm_*`: 수락/거절/이 스킬 항상/이 환경 전체 항상, WU4 전 카드의 "모든 환경 스킬") |
| 환경 (WU4, #1212) | `env-users.ts` — `server-tools` 절의 `envUser` + `skills`. 환경 허용은 `perEnvironment`(`grantEnvironment`) |
| 환경 서버 도구 (WU4) | `build-stream-options.ts` 4단계 콜백 → `checkEnvironmentToolAccess`: `server`가 환경 서버면 그 환경 허용(`isEnvironmentToolUseAllowed`)으로만 열고 닫는다 — 어드민 전용 도구(`ssh_exec`·`gh_pr`·`login`·`gh_read`·`cf_api`)도 허용이 있으면 열린다 |

- 결정은 하나: 어드민이 아니고, 도구가 `ENV_GATED_TOOLS`(`Skill`·`Read`·`Glob`·`Grep`·`Bash`·`Write`·`Edit`·`NotebookEdit`) 중 하나이고,
  `ctx.checkEnvSkillPermission(toolName, input)`(→ `checkEnvSkillAccess`)이 이유를 돌려주면 거부한다. 이유는
  `env-skill: <plugin:skill>`(스킬 하나 — 어드민에게 묻는다), `env-skill: <plugin>`(스킬이 아닌 플러그인 파일 — 묻지
  않는다), `env-skill: (no skill name)`(이름 없는 `Skill` 호출 — fail-closed)이고, 모델에게는 `ENV_SKILL_DENY_MESSAGE`가
  간다. 인시던트 세션은 그 위의 인시던트 단계에서 모든 호출이 결정되므로 6b에 닿지 않는다. 6b는 모드 단계보다 앞이라
  Bash·네이티브 도구의 allow도 덮는다. 쓰기 도구는 허용과 무관하게 플러그인 파일을 고칠 수 없다. 플러그인 매니저가
  없으면 판정 목록은 `config.json`의 `plugin.envPlugins`에서 읽는다.
- 6d: SDK는 모든 세션에 모든 플러그인의 MCP 서버를 띄우고 그 도구를 `mcp__plugin_<plugin>_<server>__<tool>`로
  부른다(플러그인 이름 그대로). 어드민이 아니고, 이름이 `mcp__plugin_`로 시작하고, `checkEnvPluginMcpAccess`가 이유(플러그인
  이름)를 돌려주면 `env-plugin-mcp: <plugin> (<toolName>)`로 거부하고 모델에게 `ENV_PLUGIN_MCP_DENY_MESSAGE`가 간다.
  그 플러그인의 스킬 하나라도 허용(전체 허용, 항상 허용, 이 스레드의 1회 허용 — `isEnvPluginUseAllowed`)이 있거나, 그
  플러그인 스킬을 가진 환경의 전체 허용이 있으면 연다.
  도구 자체로는 어드민에게 묻지 않는다(사유 접두어가 `env-skill: `가 아니다) — 스킬 호출이 묻는다. 이름의 `_`는 플러그인
  이름에도 들어갈 수 있어, 맞을 수 있는 환경 플러그인 모두의 허용을 요구한다(fail-closed). 레지스트리가 없으면 목록은
  `config.json`에서 읽는다.
- 훅 매처: SDK(Claude Code v2.1.195부터)는 `[A-Za-z0-9_|]`만으로 된 매처를 정확한 도구 이름 목록으로 비교하므로
  `TOOL_POLICY_MATCHERS`의 MCP 항목은 정규식 `^mcp__`다(맨 `mcp__`는 어떤 도구에도 맞지 않는다).
- 훅 실패는 거부다: 정책 훅은 모두 `onFailure: 'block'`으로 등록한다(일반·노드·incident 세션). SDK 기본값은 훅이 예외를
  던지면 경고만 남기고 도구를 돌린다. CLI 2.1.354에서 실측(2026-12-25): 예외를 던지는 훅 — 기본값은 Bash 실행,
  `'block'`은 거부. 시간 초과는 두 값 모두 거부.
- 방어 심층: 비어드민의 샌드박스 Bash에는 `envSkillSandboxDenyRead`가 환경 플러그인 디렉터리를 OS 수준 읽기 금지로
  건다(`build-stream-options.ts`). 6b의 Bash 검사는 문자열 수준이라 이것이 실제 경계다.
- 버튼은 `requestId`만 싣는다. 요청은 서버에서 읽고, 읽기와 `markRequestHandled` 사이에 `await`가 없어 두 번째 클릭
  (같은 어드민이든 다른 어드민이든)은 "이미 처리됨"을 받는다.
- 허용 뒤 이행은 요청자 이름으로 원문(또는 "이어서 진행" 메시지)을 다시 보내는 것이다 — 다시 보낸 턴이 같은 게이트를
  지나며 이번에는 허용을 본다.

## 6c. Plan Mode — No Work Before 시작

대시보드 작업을 "작업 계획" 모드로 만들면, 소유자가 계획을 시작하기 전의 턴은 계획만 세운다(SSOT 2026-11-02).
이 금지는 안내문이 아니라 정책 단계로 강제된다 — 모든 모드, 어드민까지(소유자의 계약이지 권한 문제가 아니다).

| 부분 | 위치 |
|---|---|
| 판정 (순수, fail-closed) | `src/agent-runtime/policy/plan-pending-guard.ts` (`checkPlanPendingCall`, `isReadOnlyCommand`, `PLAN_PENDING_DENIED_TOOLS`) |
| 결정 | `evaluateToolPolicy` 6c단계 (`ctx.checkPlanPending`, `PLAN_PENDING_DENY_MESSAGE`) — 6단계(PR-이슈) 다음, 인시던트·모드 단계 앞 |
| 배선 | `build-stream-options.ts` — 실행 문맥이 `origin: 'task'` + `planPending`일 때만 체크를 싣는다 |
| Lean | `evaluateToolPolicyPlan` (`Model.lean`), `ProofsPlan.lean` — 사유가 있으면 항상 거부, 없으면 `evaluateToolPolicyWith`와 같음, 좁히기만 함 |

- 거부: 연구 도구 허용 목록(`PLAN_RESEARCH_TOOLS`) 밖의 모든 도구(쓰기 도구·서브에이전트·`Workflow`·`Monitor`·SDK가 새로 낼 도구 포함 —
  계획 턴의 훅은 catch-all), **셸(Bash) 전부**, 정확한 읽기 목록(`PLAN_READ_MCP_TOOLS`) 밖의 MCP 도구 — 이름이 읽기처럼 보여도(`redis_query`) 거부.
  dev-tools `gh`는 argv로 가른다: `classifyGhArgv`가 읽기로 판정한 것만 통과하고 쓰기(`pr create` 포함)·거부된 argv·`account`는 거부.
  셸을 통째로 막는 이유: 리뷰 4라운드 동안 "읽기 전용" 명령 분류기마다 우회로가 나왔다(따옴표 `-de'lete'`, 옵션 묶음 `sort -ro`, git 옵션 줄임말,
  `rg --hostname-bin`, zsh `printf '%n' 'a[$(…)]'`, `printf -v PATH`, 심볼릭 링크 너머 clone, `gh … --web=true`). 회귀 테스트로 남겼다.
- 통과: `Read`·`Glob`·`Grep`·`WebFetch`·`WebSearch`·`Skill`·할 일 도구, `mcp__plan__plan_submit`(계획 제출), dev-tools `gh`의 읽기, 설정된 `github`·`filesystem` 서버의 읽기 도구와
  `mcp__model-command__list`(정확한 이름). clone·빌드·테스트가 필요하면 계획의 첫 단계로 넣는다.
- 거부 메시지는 모델에게 그 변경을 계획에 넣고 `plan_submit`하라고 알린다. 시작(`approved`) 뒤 턴에는 체크가 실리지 않는다.

## 7. User Bypass System

### 7.1 Bypass Setting

사용자별 권한 우회 설정:

```typescript
// Claude Handler에서
const userBypass = userSettingsStore.getUserBypassPermission(slackContext.user);

if (userBypass) {
  options.permissionMode = 'bypassPermissions';
  // permission-prompt 서버 추가하지 않음
}
```

### 7.2 Bypass Commands

**Check Status**:
```
bypass
/bypass
```

**Enable**:
```
bypass on
```

**Disable**:
```
bypass off
```

### 7.3 Response Messages

**Status Check**:
```
🔐 *Permission Bypass Status*

Your current setting: OFF
✅ Claude will ask for permission before executing sensitive tools.
```

**Enable**:
```
✅ *Permission Bypass Enabled*

Claude will now execute tools without asking for permission.
⚠️ Use with caution - this allows Claude to perform actions automatically.
```

**Disable**:
```
✅ *Permission Bypass Disabled*

Claude will now ask for your permission before executing sensitive tools.
```

## 8. Timeout Handling

### 8.1 Timeout Configuration

```typescript
const TIMEOUT_MS = 5 * 60 * 1000;  // 5분
```

### 8.2 Timeout Response

```typescript
if (Date.now() - startTime > timeoutMs) {
  return {
    behavior: 'deny',
    message: 'Permission request timed out'
  };
}
```

### 8.3 Expired Approval Cleanup

```typescript
async cleanupExpired(): Promise<number> {
  let cleaned = 0;
  const pendingFiles = await fs.promises.readdir(this.pendingDir);

  for (const fileName of pendingFiles) {
    if (!fileName.endsWith('.json')) continue;

    const approvalId = fileName.replace('.json', '');
    const approval = await this.getPendingApproval(approvalId);

    if (!approval) {
      // getPendingApproval이 만료된 항목 삭제함
      cleaned++;
    }
  }

  return cleaned;
}
```

## 9. Error Handling

### 9.1 Slack API Error

```typescript
try {
  await this.slack.chat.postMessage({ ... });
} catch (error) {
  logger.error('Error handling permission prompt:', error);

  return {
    content: [{
      type: "text",
      text: JSON.stringify({
        behavior: 'deny',
        message: 'Error occurred while requesting permission'
      })
    }]
  };
}
```

### 9.2 IPC Error

```typescript
try {
  await fs.promises.writeFile(filePath, data);
} catch (error) {
  logger.error('Failed to store permission response:', error);
  throw error;
}
```

## 10. Flow Diagram

```
┌──────────────────────────────────────────────────────────────┐
│                Claude Tool Use Request                        │
│            (Requires Permission)                              │
└──────────────────────────────────────────────────────────────┘
                              │
                              ▼
┌──────────────────────────────────────────────────────────────┐
│            Check User Bypass Setting                          │
│         userSettingsStore.getUserBypassPermission()          │
└──────────────────────────────────────────────────────────────┘
                              │
              ┌───────────────┴───────────────┐
              │                               │
              ▼                               ▼
┌──────────────────────┐        ┌──────────────────────────────┐
│   Bypass Enabled     │        │   Bypass Disabled            │
│   → Execute Tool     │        │   → Permission MCP Server    │
└──────────────────────┘        └──────────────────────────────┘
                                              │
                                              ▼
                                ┌──────────────────────────────┐
                                │   Post Slack Message         │
                                │   with Approve/Deny Buttons  │
                                └──────────────────────────────┘
                                              │
                                              ▼
                                ┌──────────────────────────────┐
                                │   Store Pending Approval     │
                                │   in SharedStore             │
                                └──────────────────────────────┘
                                              │
                                              ▼
                                ┌──────────────────────────────┐
                                │   Poll for Response          │
                                │   (500ms interval)           │
                                └──────────────────────────────┘
                                              │
              ┌───────────────────────────────┼───────────────────────────────┐
              │                               │                               │
              ▼                               ▼                               ▼
┌──────────────────────┐        ┌──────────────────────┐        ┌──────────────────────┐
│   User Clicks        │        │   User Clicks        │        │   Timeout            │
│   "Approve"          │        │   "Deny"             │        │   (5 minutes)        │
└──────────────────────┘        └──────────────────────┘        └──────────────────────┘
              │                               │                               │
              ▼                               ▼                               ▼
┌──────────────────────┐        ┌──────────────────────┐        ┌──────────────────────┐
│   behavior: 'allow'  │        │   behavior: 'deny'   │        │   behavior: 'deny'   │
│   → Execute Tool     │        │   → Abort Tool       │        │   → Abort Tool       │
└──────────────────────┘        └──────────────────────┘        └──────────────────────┘
```
