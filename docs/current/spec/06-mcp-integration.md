# MCP Integration Specification

## Version
- Document Version: 1.0
- Source File: `src/mcp-manager.ts`, `src/mcp-call-tracker.ts`
- Last Updated: 2026-12-24

## 1. Overview

MCP (Model Context Protocol) 관리자는 운영자가 `config.json#mcpServers`에 적은 외부 MCP 서버를 Claude Code SDK에 제공합니다. 적지 않은 서버는 띄우지 않습니다 — 기본으로 딸려 오는 외부 서버는 없습니다. 파일은 네이티브 도구(`Read`·`Glob`·`Grep`·`Write`·`Edit`)로, GitHub는 내부 서버 `dev-tools`의 `gh`(`mcp__dev-tools__gh`, [dev-tools-gh-trace.md](./dev-tools-gh-trace.md))로 다룹니다.

## 2. Server Types

### 2.1 Stdio Server

```typescript
export type McpStdioServerConfig = {
  type?: 'stdio';           // Optional (default)
  command: string;          // 실행 명령어
  args?: string[];          // 명령줄 인자
  env?: Record<string, string>;  // 환경 변수
};
```

**예시**:
```json
{
  "github": {
    "command": "npx",
    "args": ["-y", "@modelcontextprotocol/server-github"],
    "env": {
      "GITHUB_PERSONAL_ACCESS_TOKEN": "ghp_xxx"
    }
  }
}
```

soma-work 자신의 서버는 이 형식이 아니다 — 아래 2.4.

### 2.2 SSE Server

```typescript
export type McpSSEServerConfig = {
  type: 'sse';
  url: string;                    // SSE 엔드포인트 URL
  headers?: Record<string, string>;  // HTTP 헤더
};
```

**예시**:
```json
{
  "example-sse": {
    "type": "sse",
    "url": "https://mcp.example.com/sse"
  }
}
```

### 2.3 HTTP Server

```typescript
export type McpHttpServerConfig = {
  type: 'http';
  url: string;
  headers?: Record<string, string>;
};
```

**예시** (Atlassian은 v2 주소만 쓴다 — `/v1/sse`는 2026-06-30에 끝났고 `/v1/mcp`·`/v1/mcp/authv2`는 2027-03-01에 사라진다. 기동할 때 `src/deploy/migrate-atlassian-mcp-v2.ts`가 config.json에 남은 v1 주소를 v2로 바꾼다):
```json
{
  "jira": {
    "type": "http",
    "url": "https://mcp.atlassian.com/v2/mcp"
  }
}
```

### 2.4 내부 서버 (봇 프로세스 안)

soma-work 자신의 서버(`packages/mcp-servers/*`: agent · cron · dev-tools · mcp-tool-permission · model-command · phone ·
server-tools · slack-mcp · user-action · work-queue)는 **봇 프로세스 안에서** 돈다. 세션마다 서버 수만큼 뜨던 Node 프로세스는
없다. `permission-prompt` · `plan` · `epic`도 같은 방식이다.

```
McpConfigBuilder.buildConfig            서버마다 자기 설정(누구의 턴 · 어느 스레드 · 어느 파일)을 모은다
  → createInternalMcpServer(name, settings)      src/internal-mcp-servers.ts — 턴마다 새 인스턴스
      new XxxMcpServer({ ...agentChildEnv(), ...settings })
  → { type: 'sdk', name, instance }              Agent SDK가 instance.connect(transport)를 부른다
  → CLI는 이름만 안다. 호출은 제어 메시지로 봇에 돌아온다
```

규칙:

- **설정은 생성자로만.** 서버는 `process.env`를 읽지 않는다 — 봇의 것이고 모든 턴에 같다. 턴이 여럿 동시에 돌면 인스턴스도 여럿이다.
  턴에 속한 값(`SOMA_REQUESTER` · 관리자 표시 · 채널/스레드 · 업로드 폴더)을 모듈 수준에 두지 않는다.
- **자식 프로세스의 env는 명시한다.** 서버가 띄우는 ssh · gh · `bash -n`이 받는 env는 에이전트의 줄인 env(`agentChildEnv` = `inheritedAgentEnv` + `claude.env`)와 그 서버의 설정뿐이다. 봇의 Slack 토큰 · GitHub 키 · 대시보드 비밀은 없다. 끝까지 도는 명령은 `runChild`(`@soma/process-shared/mcp/run-child`)로 띄운다 — `env`가 필수 인자다.
- **이벤트 루프를 막지 않는다.** `spawnSync`·`execFileSync` 금지. 긴 계산(로그 가림, 에셋 해시)은 조각으로 나눈다.
- **수명 = 호출의 `AbortSignal`.** 호출이 취소되거나 턴의 query가 끝나면(SDK가 transport를 닫는다) 신호가 오고, 그 호출이 띄운 자식 · 기다림이
  멈춘다. 인스턴스가 따로 쥔 것(작업 큐의 SQLite)은 `onClosed()`에서 놓는다. 감사 기록이 시작된 쓰기(`login`·`cf_api`·`gh_pr`)는 끝까지 가서 결과를 남긴다.
- **도구 안의 예외는 도구 오류다.** `BaseMcpServer`가 답으로 바꾼다. 봇의 unhandled rejection이 되지 않는다.
- **로그에 인자 값을 쓰지 않는다.** 실패는 도구 이름과 오류 종류만 WARN으로, 나머지는 `DEBUG`일 때만(`McpServerLogger`).
- 만들 수 없는 서버(예: 봇 토큰이 없는 slack-mcp)는 경고를 남기고 그 턴에서 빠진다.
- **다른 채널에 게시하는 크론잡은 slack-mcp로 한다**(#1584). 봇 토큰은 이 서버 밖으로 나가지 않는다 — 에이전트 env에 다시 넣거나
  `config.json#claude.env`로 넘기지 않는다. 그 잡의 일을 하는 턴에만, 오너가 `cron output`으로
  정한 채널에만 `post_channel_message` · `get_channel_messages`가 열린다. 오너는 사람도 정할 수 있다 — 봇이 그 사람에게 보내는 DM이고, 잡은 거기서 자기가 올린 글만 읽는다. 무엇이 그 턴인지는 턴을 시작한 것이 정한다(`src/session/cron-output.ts`
  `cronJobOfTurn`): 잡의 발동, 그 카드에서 로그인한 오너가 직접 한 말(`saidBy`), 이것을 잇는 턴(오너의 말로 만든 그 카드의
  goal(`signedBy`) · 잡의 턴이 맡긴 것이 끝났다고 호스트가 알린 `cardWake` · 그 일을 하다 끊긴 턴의 재개). 메일 · pr-watch · 뷰어 토큰 · 다른 사람의 말은 아니다. 턴을 만드는 새 길은 이 셋 중
  하나임을 스스로 표시하지 않으면 채널을 얻지 못한다. 권한은 호출마다 잡 파일과 Slack에 다시 묻는다(`SlackMcpHost.jobOutput`). 정한 채널이 없으면
  도구가 오너가 칠 명령을 답한다.

새 서버: `packages/mcp-servers/<name>/`에 `BaseMcpServer`를 상속한 클래스를 내보내고(`exports["."]`, `bin` 없음),
`src/internal-mcp-servers.ts`의 표와 `mcp-config-builder.ts`에 더한다. Lean `mcp_servers_never_load_env_paths`의 목록에도 더한다.
노드 카드에서의 호출 판정은 [architecture.md](../../misc/reference/architecture.md)의 Node MCP 행.

## 3. Configuration File

### 3.1 Location

```typescript
const configPath = path.resolve('./config.json');
```

### 3.2 Structure

```json
{
  "mcpServers": {
    "server-name": {
      // ServerConfig
    }
  }
}
```

### 3.3 Example Configuration

```json
{
  "mcpServers": {
    "jira": {
      "type": "http",
      "url": "https://mcp.atlassian.com/v2/mcp"
    },
    "codex": {
      "type": "stdio",
      "command": "codex",
      "args": ["mcp-server"],
      "env": {}
    },
    "filesystem": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "/usercontent"]
    },
    "github": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-github"],
      "env": {
        "GITHUB_PERSONAL_ACCESS_TOKEN": "${GITHUB_TOKEN}"
      }
    }
  }
}
```

## 4. Configuration Loading

### 4.1 Load Configuration

```typescript
loadConfiguration(): McpConfiguration | null {
  if (this.config) {
    return this.config;  // 캐시된 설정 반환
  }

  // 파일이 없으면 null
  if (!fs.existsSync(this.configPath)) {
    this.logger.info('No MCP configuration file found');
    return null;
  }

  // JSON 파싱
  const configContent = fs.readFileSync(this.configPath, 'utf-8');
  const parsedConfig = JSON.parse(configContent);

  // mcpServers 검증
  if (!parsedConfig.mcpServers || typeof parsedConfig.mcpServers !== 'object') {
    this.logger.warn('Invalid MCP configuration');
    return null;
  }

  // 각 서버 설정 검증
  for (const [serverName, serverConfig] of Object.entries(parsedConfig.mcpServers)) {
    if (!this.validateServerConfig(serverName, serverConfig)) {
      delete parsedConfig.mcpServers[serverName];
    }
  }

  this.config = parsedConfig;
  return this.config;
}
```

### 4.2 Validation

```typescript
private validateServerConfig(serverName: string, config: McpServerConfig): boolean {
  if (!config || typeof config !== 'object') {
    return false;
  }

  if (!config.type || config.type === 'stdio') {
    // Stdio: command 필수
    if (!config.command || typeof config.command !== 'string') {
      return false;
    }
  } else if (config.type === 'sse' || config.type === 'http') {
    // SSE/HTTP: url 필수
    if (!config.url || typeof config.url !== 'string') {
      return false;
    }
  } else {
    // 알 수 없는 타입
    return false;
  }

  return true;
}
```

### 4.3 Reload Configuration

```typescript
reloadConfiguration(): McpConfiguration | null {
  this.config = null;  // 캐시 초기화
  return this.loadConfiguration();
}
```

## 5. Server Configuration Provider

### 5.1 Get Server Configuration

```typescript
async getServerConfiguration(): Promise<Record<string, McpServerConfig> | undefined> {
  const rawServers = this.configLoader.getRawServers();
  const authedServers = await this.serverFactory.injectGitHubAuth(rawServers);
  return Object.keys(authedServers).length > 0 ? authedServers : undefined;
}
```

- 설정한 서버만 돌려준다. 하나도 없으면 `undefined`.
- 이름이 `github`인 stdio 서버에는 GitHub App이 설정돼 있을 때 그 턴의 설치 토큰을 `GITHUB_PERSONAL_ACCESS_TOKEN`으로 넣는다
  (`src/mcp/server-factory.ts` `injectGitHubAuth`). 운영자의 설정 객체는 바꾸지 않는다. 토큰을 못 받으면 설정한 그대로 둔다.
- 이름이 `filesystem`인 서버는 사용자가 있는 턴에서 `/tmp`로 시작하는 루트가 모두 그 사용자의 디렉터리로 바뀐다
  (`src/mcp-config-builder.ts` `buildConfig`).

기본 서버를 없앤 까닭: 예전에는 설정이 없어도 `@modelcontextprotocol/server-filesystem`과 `server-github`를 `npx -y`로 띄웠다.
세션마다 Node 프로세스 넷(npm 래퍼 둘, 서버 둘)이 뜨고 CLI가 시작할 때마다 npx가 패키지를 다시 찾았는데, 하는 일은 네이티브 파일
도구와 dev-tools `gh`가 이미 한다. 그 서버들이 필요한 운영자는 [§9.2](#92-github)·[§9.3](#93-filesystem)대로 설정에 적는다.

## 6. Default Allowed Tools

### 6.1 Tool Pattern

MCP 도구 이름 패턴: `mcp__<serverName>__<toolName>`

**예시**:
- `mcp__github__get_pull_request`
- `mcp__jira__getJiraIssue`
- `mcp__filesystem__read_file`

### 6.2 Get Default Allowed Tools

```typescript
getDefaultAllowedTools(): string[] {
  return this.serverFactory.getDefaultAllowedTools(this.configLoader.getConfiguredServerNames());
}
```

설정한 서버마다 `mcp__<serverName>` 하나 — `getServerConfiguration()`이 돌려주는 서버와 같다. 설정이 없으면 빈 배열이다.

## 7. MCP Info Display

### 7.1 Format MCP Info

```typescript
async formatMcpInfo(): Promise<string> {
  const allServers = await this.getServerConfiguration();

  if (!allServers || Object.keys(allServers).length === 0) {
    return 'No MCP servers configured.';
  }

  let info = '🔧 **MCP Servers Configured:**\n\n';

  for (const [serverName, serverConfig] of Object.entries(allServers)) {
    const type = serverConfig.type || 'stdio';

    // GitHub 인증 표시
    let authInfo = '';
    if (serverName === 'github' || serverName === 'git') {
      if (isGitHubAppConfigured()) {
        authInfo = ' (GitHub App)';
      } else if (process.env.GITHUB_TOKEN) {
        authInfo = ' (Token)';
      }
    }

    info += `• **${serverName}** (${type}${authInfo})\n`;

    if (type === 'stdio') {
      info += `  Command: \`${serverConfig.command}\`\n`;
      if (serverConfig.args?.length > 0) {
        info += `  Args: \`${serverConfig.args.join(' ')}\`\n`;
      }
    } else {
      info += `  URL: \`${serverConfig.url}\`\n`;
    }
    info += '\n';
  }

  info += 'Available tools follow the pattern: `mcp__serverName__toolName`\n';
  info += 'All MCP tools are allowed by default.';

  return info;
}
```

### 7.2 Output Example

```
🔧 **MCP Servers Configured:**

• **jira** (http)
  URL: `https://mcp.atlassian.com/v2/mcp`

• **codex** (stdio)
  Command: `codex`
  Args: `mcp-server`

• **github** (stdio) (GitHub App)
  Command: `npx`
  Args: `-y @modelcontextprotocol/server-github`

Available tools follow the pattern: `mcp__serverName__toolName`
All MCP tools are allowed by default.
```

## 8. MCP Call Tracker

### 8.1 Purpose

- MCP 도구 호출 시간 추적
- 예상 소요 시간 예측
- 진행률 표시

### 8.2 Interface

```typescript
interface McpCallStats {
  serverName: string;
  toolName: string;
  callCount: number;
  avgDuration: number;
  minDuration: number;
  maxDuration: number;
  lastCalls: number[];  // 최근 N개 호출 시간
}
```

### 8.3 Start/End Call

```typescript
// 호출 시작
const callId = mcpCallTracker.startCall(serverName, toolName);

// 호출 종료
const duration = mcpCallTracker.endCall(callId);
```

### 8.4 Status Message

```typescript
getStatusMessage(callId: string): string | null {
  const call = this.activeCalls.get(callId);
  if (!call) return null;

  const elapsed = Date.now() - call.startTime;
  const predicted = this.getPredictedDuration(call.serverName, call.toolName);

  let message = `⏳ *MCP: ${call.serverName} → ${call.toolName}*\n`;
  message += `경과 시간: ${formatDuration(elapsed)}`;

  if (predicted) {
    const remaining = Math.max(0, predicted - elapsed);
    const progress = Math.min(100, (elapsed / predicted) * 100);
    message += `\n예상 시간: ${formatDuration(predicted)}`;
    message += `\n남은 시간: ~${formatDuration(remaining)}`;
    message += `\n진행률: ${progress.toFixed(0)}%`;
  }

  return message;
}
```

### 8.5 Statistics Persistence

```typescript
// 저장 경로
const DATA_FILE = path.join(process.cwd(), 'data', 'mcp-call-stats.json');

// 자동 저장
private saveStats(): void {
  const data: Record<string, McpCallStats> = {};
  for (const [key, value] of this.stats) {
    data[key] = value;
  }
  fs.writeFileSync(DATA_FILE, JSON.stringify(data, null, 2));
}
```

## 9. Pre-configured Servers

### 9.1 Jira/Confluence

```json
{
  "jira": {
    "type": "http",
    "url": "https://mcp.atlassian.com/v2/mcp"
  }
}
```

**주요 도구**:
- `mcp__jira__getJiraIssue`
- `mcp__jira__searchJiraIssuesUsingJql`
- `mcp__jira__createJiraIssue`
- `mcp__jira__getConfluencePage`
- `mcp__jira__search`

### 9.2 GitHub

기본으로는 없다. 세션은 GitHub를 `mcp__dev-tools__gh`로 읽고 쓴다(PR 생성 포함). 이 서버를 따로 설정하면 예전처럼 동작한다 — GitHub App 토큰 주입, PR-이슈 전제, 계획 모드의 읽기 도구 목록이 그대로 적용된다.

```json
{
  "github": {
    "command": "npx",
    "args": ["-y", "@modelcontextprotocol/server-github"],
    "env": {
      "GITHUB_PERSONAL_ACCESS_TOKEN": "..."
    }
  }
}
```

**주요 도구**:
- `mcp__github__get_pull_request`
- `mcp__github__get_pull_request_files`
- `mcp__github__create_pull_request_review`
- `mcp__github__get_file_contents`

### 9.3 Filesystem

기본으로는 없다. 파일은 네이티브 도구로 다룬다. 설정하면 `/tmp` 아래 루트는 사용자의 디렉터리로 바뀐다.

```json
{
  "filesystem": {
    "command": "npx",
    "args": ["-y", "@modelcontextprotocol/server-filesystem", "/path"]
  }
}
```

**주요 도구**:
- `mcp__filesystem__read_file`
- `mcp__filesystem__write_file`
- `mcp__filesystem__list_directory`

### 9.4 Codex

```json
{
  "codex": {
    "command": "codex",
    "args": ["mcp-server"]
  }
}
```

**모델 설정**:
```typescript
options: {
  model: "gpt-5.1-codex-max",
  config: { "model_reasoning_effort": "xhigh" }
}
```

## 10. Commands

### 10.1 View MCP Servers

```
mcp
/mcp
```

### 10.2 Reload Configuration

```
mcp reload
/mcp reload
```

**응답**:
```
✅ MCP configuration reloaded successfully.

🔧 **MCP Servers Configured:**
...
```

## 11. Flow Diagram

```
┌─────────────────────────────────────────────────────────────┐
│                    Claude Query Start                        │
└─────────────────────────────────────────────────────────────┘
                              │
                              ▼
┌─────────────────────────────────────────────────────────────┐
│           mcpManager.getServerConfiguration()               │
└─────────────────────────────────────────────────────────────┘
                              │
          ┌───────────────────┼───────────────────┐
          │                   │                   │
          ▼                   ▼                   ▼
┌─────────────────┐ ┌─────────────────┐ ┌─────────────────┐
│ Load Config     │ │ Process GitHub  │ │ Add Default     │
│ from File       │ │ App Tokens      │ │ Servers         │
└─────────────────┘ └─────────────────┘ └─────────────────┘
          │                   │                   │
          └───────────────────┼───────────────────┘
                              │
                              ▼
┌─────────────────────────────────────────────────────────────┐
│            options.mcpServers = processedServers            │
│            options.allowedTools = defaultAllowedTools       │
└─────────────────────────────────────────────────────────────┘
                              │
                              ▼
┌─────────────────────────────────────────────────────────────┐
│                    Claude SDK Query                          │
└─────────────────────────────────────────────────────────────┘
                              │
                              ▼
┌─────────────────────────────────────────────────────────────┐
│              MCP Tool Use (if needed)                        │
│          mcp__serverName__toolName                          │
└─────────────────────────────────────────────────────────────┘
```
