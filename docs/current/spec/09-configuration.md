# Configuration Specification

## Version
- Document Version: 1.0
- Source File: `src/config.ts`
- Last Updated: 2026-03-06

## 1. Overview

설정 모듈은 모든 환경 변수를 로드하고 검증하며, 애플리케이션 전체에서 사용할 수 있는 타입 안전한 설정 객체를 제공합니다.

## 2. Environment Variables

### 2.1 Required Variables

| Variable | Description | Example |
|----------|-------------|---------|
| `SLACK_BOT_TOKEN` | Slack Bot OAuth Token | `xoxb-123456789-...` |
| `SLACK_APP_TOKEN` | Slack App-level Token (Socket Mode) | `xapp-1-...` |

### 2.2 Optional Variables

#### Slack

| Variable | Description | Default |
|----------|-------------|---------|
| `SLACK_SIGNING_SECRET` | Slack 요청 서명 검증용 — **HTTP 리시버 전용**. Socket Mode는 서명을 주고받지 않으므로 미설정이 정상. 설정한다면 20자 이상이어야 하며, 짧으면 부팅 실패 | - (미설정) |

#### Models (llmux)

모든 모델 호출은 [llmux](https://github.com/2lab-ai/llmux)를 지난다. 프로바이더 계정은 llmux에만 있다(`rules/auth.md`). `config.auth.llmux`에 매핑된다.

| Variable | Description | Default |
|----------|-------------|---------|
| `ANTHROPIC_BASE_URL` | llmux 주소 | `http://localhost:3456` (llmux의 기본 포트일 뿐, 고정 계약이 아님) |
| `ANTHROPIC_API_KEY` | llmux 클라이언트 키. 같은 머신(loopback)의 llmux에는 필요 없다. 다른 머신이나 컨테이너 밖의 llmux에는 그 llmux의 admin 키를 넣는다 — 일반 키로는 턴만 되고 사람별 키 발급과 계정 화면이 안 된다 | `llmux-local` |
| `LLMUX_ADVERTISED_BASE_URL` | `key`로 사람에게 알려 줄 llmux 주소. 봇이 컨테이너 안에서 `host.docker.internal`로 llmux를 부르면 꼭 필요하다 | loopback이면 이 호스트의 LAN IP |

두 값은 부팅 기본값이다. 어드민이 `auth` 카드의 ⚙️ Settings에서 바꾸면 `data/auth-runtime.json`에 남고, 재시작 없이 다음 턴부터 그 값이 env를 이긴다. 저장하지 못하면 카드가 그렇게 말하고 쓰던 값이 유지된다. 예전 빌드가 그 파일에 쓴 `mode`는 읽지 않는다. 그 파일이 깨졌거나 없으면 옆의 `.bak`에서 되살리므로, env 값으로 돌아가려면 둘 다 지운다.

llmux가 답하지 않아도 봇은 뜬다. 그동안의 턴은 주소와 할 일을 적은 한 문장으로 실패한다.

`somawork setup`이 프로필을 materialize할 때는 이 포트를 가정하지 않고 `llmux env`가 알려주는 실제 엔드포인트(로컬 모드에서 `http://localhost:<proxy.port>`; remote가 설정된 llmux는 setup 첫 단계인 `llmux accounts`에서 거부되므로 `env` 시점엔 로컬 모드뿐입니다)를 씁니다 — 같은 uid에 이미 3456을 쓰는 llmux가 있으면 이 머신의 데몬은 다른 포트에 있습니다. `somawork doctor`는 프로필의 `.env`에 적힌 그 값을 되읽어 프로브하며, loopback http origin이 아니면 거부합니다. `.env`가 없거나 `ANTHROPIC_BASE_URL`이 비어 있으면 doctor는 3456을 가정하지 않고 llmux 체크만 로컬 설정 실패로 떨어뜨립니다 (나머지 체크는 계속 실행) — 설정된 적 없는 프로필에 대해 데몬 판정을 내리지 않기 위해서입니다.

#### Working Directory

| Variable | Description | Default |
|----------|-------------|---------|
| `BASE_DIRECTORY` | 상대 경로 해석 기준 디렉토리 | - |

#### GitHub App

| Variable | Description | Default |
|----------|-------------|---------|
| `GITHUB_APP_ID` | GitHub App ID | - |
| `GITHUB_PRIVATE_KEY` | GitHub App Private Key (PEM) | - |
| `GITHUB_INSTALLATION_ID` | GitHub App Installation ID | - |

#### Legacy GitHub

| Variable | Description | Default |
|----------|-------------|---------|
| `GITHUB_TOKEN` | GitHub Personal Access Token | - |

#### Development

| Variable | Description | Default |
|----------|-------------|---------|
| `DEBUG` | 디버그 모드 활성화 | `false` |

## 3. Config Object

### 3.1 Structure

```typescript
export const config = {
  slack: {
    botToken: string,
    appToken: string,
    // HTTP 리시버 전용. Socket Mode는 서명 검증을 하지 않으므로 미설정이 정상.
    signingSecret: string | undefined,
  },
  auth: {
    llmux: { baseUrl: string, apiKey: string },
  },
  github: {
    appId: string | undefined,
    privateKey: string | undefined,
    installationId: string | undefined,
    token: string | undefined,
  },
  baseDirectory: string | undefined,
  debug: boolean,
};
```

### 3.2 Implementation

```typescript
export const config = {
  slack: {
    botToken: process.env.SLACK_BOT_TOKEN || '',
    appToken: process.env.SLACK_APP_TOKEN || '',
    // 미설정/공백 → undefined (Socket Mode는 서명 검증 없음)
    signingSecret: normalizeSigningSecret(process.env.SLACK_SIGNING_SECRET),
  },
  auth: {
    llmux: {
      baseUrl: process.env.ANTHROPIC_BASE_URL || 'http://localhost:3456',
      apiKey: process.env.ANTHROPIC_API_KEY || 'llmux-local',
    },
  },
  github: {
    appId: process.env.GITHUB_APP_ID,
    privateKey: process.env.GITHUB_PRIVATE_KEY,
    installationId: process.env.GITHUB_INSTALLATION_ID,
    token: process.env.GITHUB_TOKEN,
  },
  baseDirectory: process.env.BASE_DIRECTORY,
  debug: process.env.DEBUG === 'true',
};
```

## 4. Configuration Files

### 4.1 MCP Servers (`config.json`)

MCP 서버 설정 파일:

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
    }
  }
}
```

### 4.2 Claude Code Settings (`infra/claude/claude-code-settings.json`)

Claude Code SDK 권한 설정:

```json
{
  "permissions": {
    "allow": [
      "Bash(git clone:*)",
      "Bash(git pull:*)",
      "Bash(git push:*)",
      "Bash(git fetch:*)",
      "Bash(git checkout:*)",
      "Bash(git switch:*)",
      "Bash(git commit:*)",
      "Bash(git add:*)",
      "Bash(git status:*)",
      "Bash(gh pr:*)",
      "FileSystem(read:/usercontent/*)",
      "FileSystem(write:/usercontent/*)",
      "FileSystem(list:/usercontent/*)",
      "FileSystem(delete:/usercontent/*)",
      "FileSystem(createDirectory:/usercontent/*)",
      "Edit(//usercontent/**)",
      "MultiEdit(//usercontent/**)",
      "Write(//usercontent/**)"
    ],
    "additionalDirectories": ["/usercontent"]
  }
}
```

### 4.3 Slack App Manifest (`infra/slack/slack-app-manifest.json`)

Slack 앱 설정 템플릿:

```json
{
  "display_information": {
    "name": "Claude Code Bot",
    "description": "AI coding assistant powered by Claude",
    "background_color": "#7C3AED"
  },
  "features": {
    "bot_user": {
      "display_name": "Claude Code",
      "always_online": true
    }
  },
  "oauth_config": {
    "scopes": {
      "bot": [
        "app_mentions:read",
        "channels:history",
        "chat:write",
        "chat:write.public",
        "im:history",
        "im:read",
        "im:write",
        "users:read",
        "users:read.email",
        "reactions:read",
        "reactions:write"
      ]
    }
  },
  "settings": {
    "event_subscriptions": {
      "bot_events": [
        "app_mention",
        "message.im",
        "member_joined_channel"
      ]
    },
    "interactivity": {
      "is_enabled": true
    },
    "socket_mode_enabled": true
  }
}
```

`users:read.email`은 사용자의 Slack 계정 이메일을 읽는 scope다: 프로필 이메일 수집·변경 추적(`users.info`)과 대시보드 Google 로그인 계정 확인(`users.lookupByEmail`)이 쓴다. Google 로그인은 그 이메일을 가진 Slack 계정을 먼저 찾고, Slack 계정이 없거나 Slack이 답하지 못할 때만 `/z email`로 찾는다 (환경 사용자 `env:<name>`는 사람이 아니라 로그인하지 않으므로 `/z email` 매칭에서 빠진다 — 어드민 이메일을 함께 쓰는 경우가 많다) — `/z email`은 직접 정했거나 첫 턴에 복사한 값이라 사용자가 Slack 이메일을 바꾸면 낡는다(2026-11-13: Slack 이메일을 새 주소로 옮긴 사용자의 `/z email`이 이전 주소로 남아, 그 이전 주소로 새로 가입한 계정이 그 사용자로 로그인됐다). 로그인 조회는 봇 클라이언트와 분리된 전용 Slack 클라이언트로 한다 — 다른 API의 rate limit이 봇 클라이언트 큐 전체를 멈춰도 로그인은 막히지 않는다. 조회 실패·타임아웃은 '계정 없음'(`no_match`)이 아니라 `lookup_unavailable`(잠시 후 다시 시도)로, scope 누락은 `lookup_misconfigured`(admin 문의)로 안내한다.

## 5. Data Files

### 5.1 User Settings (`data/user-settings.json`)

사용자별 설정 저장:

```json
{
  "U1234567890": {
    "userId": "U1234567890",
    "defaultDirectory": "/Users/dev/Code/project",
    "bypassPermission": false,
    "persona": "default",
    "email": "dev@company.com",
    "slackEmail": "dev@company.com",
    "emailFollowsSlack": true,
    "lastUpdated": "2025-12-13T10:30:00.000Z"
  }
}
```

`email`은 Co-Authored-By 커밋 신원이자 대시보드 로그인 fallback이다. 첫 턴에 Slack 프로필 이메일을 복사하거나 사용자가 `set email`로 정한다. `slackEmail`은 마지막으로 본 Slack 계정 이메일이다. `emailFollowsSlack`은 `email`이 Slack 이메일 변경을 따라가는지다. `true`는 Slack 복사본이다: 첫 턴에 복사한 주소, 또는 추적 전에 만든 기록 중 처음 볼 때 `email`이 Slack 주소와 같았던 것. `false`는 사용자가 `set email`·대시보드 설정으로 정한 주소다(이미 보이는 주소를 다시 저장해도 같다). `true`인 동안 Slack 신원 갱신(6시간 주기)에서 Slack 이메일이 바뀌면 `email`도 새 주소로 따라간다. `false`인 주소는 Slack이 나중에 같은 주소를 거쳐 가도 그대로 둔다. 추적 전 기록 중 `email`이 Slack 주소와 다른 것은 추적만 시작하고 `email`을 바꾸지 않는다.

### 5.2 Sessions (`data/sessions.json`)

세션 영속화:

```json
[
  {
    "key": "C01ABC23DEF-1702456789.123456",
    "ownerId": "U1234567890",
    "ownerName": "Hong Gildong",
    "userId": "U1234567890",
    "channelId": "C01ABC23DEF",
    "threadTs": "1702456789.123456",
    "sessionId": "session_abc123",
    "isActive": true,
    "lastActivity": "2025-12-13T10:30:00.000Z",
    "workingDirectory": "/Users/dev/Code/project"
  }
]
```

`sessions.json`이 망가지면(잘림 · 빈 파일 · 없어짐) 원본을 `sessions.json.damaged-<해시>`로 남기고, 읽을 수 있는 기록과 `sessions.json.bak`(최대 5분 전 사본)으로 세션을 되살린다. 모든 세션을 일부러 비우려면 봇을 멈춘 뒤 `sessions.json`과 `sessions.json.bak`을 함께 지운다.

### 5.3 MCP Call Stats (`data/mcp-call-stats.json`)

MCP 호출 통계:

```json
{
  "github__get_pull_request": {
    "serverName": "github",
    "toolName": "get_pull_request",
    "callCount": 50,
    "avgDuration": 1234,
    "minDuration": 500,
    "maxDuration": 5000,
    "lastCalls": [1200, 1100, 1300]
  }
}
```

### 5.4 Slack-Jira Mapping (`data/slack_jira_mapping.json`)

Slack-Jira 사용자 매핑:

```json
{
  "U1234567890": {
    "jiraAccountId": "5f4dcc3b5aa765d61d8327deb882cf99",
    "name": "Hong Gildong",
    "slackName": "홍길동",
    "jiraName": "Hong Gildong"
  }
}
```

## 6. Prompt Files

### 6.1 System Prompt (`src/prompt/system.prompt`)

Claude의 기본 시스템 프롬프트:

```xml
<system_prompt>
You are a 400-yr full stack software engineer...

# Facts
## Repository
...

# 주요 워크플로우
...
</system_prompt>

<review_guideline>
...
</review_guideline>
```

### 6.2 Persona Files (`src/persona/*.md`)

사용자별 AI 페르소나:

**default.md**:
```markdown
(기본 페르소나 설정)
```

**custom.md**:
```markdown
너는 일론 머스크다. 일론 머스크의 사고와 말투를 사용해...
```

## 7. Log Files

### 7.1 Location

```
logs/
├── stdout.log    # 표준 출력
└── stderr.log    # 표준 에러 (메인 로그)
```

### 7.2 Log Format

```
[2025-12-13T10:30:00.000Z] [INFO] [SlackHandler] Message received
{
  "user": "U1234567890",
  "channel": "C01ABC23DEF",
  "text": "hello"
}
```

## 8. Service Configuration

### 8.1 launchd Plist (`ai.2lab.soma-work.{main,dev}.plist`)

macOS 서비스 설정 (현행: `/Library/LaunchDaemons/ai.2lab.soma-work.{main,dev}.plist`):

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>ai.2lab.soma-work.dev</string>
    <key>ProgramArguments</key>
    <array>
        <string>/usr/local/bin/node</string>
        <string>/opt/soma-work/dev/dist/index.js</string>
    </array>
    <key>WorkingDirectory</key>
    <string>/opt/soma-work/dev</string>
    <key>EnvironmentVariables</key>
    <dict>
        <key>PATH</key>
        <string>/usr/local/bin:/usr/bin:/bin</string>
    </dict>
    <key>StandardOutPath</key>
    <string>/opt/soma-work/dev/logs/stdout.log</string>
    <key>StandardErrorPath</key>
    <string>/opt/soma-work/dev/logs/stderr.log</string>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <true/>
    <key>ProcessType</key>
    <string>Interactive</string>
    <key>ThrottleInterval</key>
    <integer>10</integer>
</dict>
</plist>
```

## 9. Environment File Template

### 9.1 `.env.example`

```env
# Required - Slack Configuration
SLACK_BOT_TOKEN=xoxb-your-bot-token
SLACK_APP_TOKEN=xapp-your-app-token
# SLACK_SIGNING_SECRET=...  # optional — HTTP 리시버 전용, Socket Mode는 불필요

# Models - llmux (https://github.com/2lab-ai/llmux)
# ANTHROPIC_BASE_URL=http://localhost:3456
# ANTHROPIC_API_KEY=            # the admin key of an llmux on another machine; not needed on the same one

# Optional - Working Directory
BASE_DIRECTORY=/Users/username/Code/

# Optional - GitHub App (Recommended)
GITHUB_APP_ID=123456
GITHUB_PRIVATE_KEY="-----BEGIN RSA PRIVATE KEY-----
...
-----END RSA PRIVATE KEY-----"
GITHUB_INSTALLATION_ID=12345678

# Optional - Legacy GitHub Token
# GITHUB_TOKEN=ghp_your_personal_access_token

# Development
DEBUG=true
```

## 10. Configuration Validation

### 10.1 Required Fields

```typescript
function validateConfig() {
  // SLACK_SIGNING_SECRET은 여기 없다 — HTTP 서명 검증 전용이고
  // 이 런타임은 Socket Mode다.
  const required = ['SLACK_BOT_TOKEN', 'SLACK_APP_TOKEN'];

  for (const key of required) {
    if (!process.env[key]) {
      throw new Error(`Missing required environment variable: ${key}`);
    }
  }

  // 설정된 경우에만 검증한다 (길이만 보고하고 값은 절대 로그에 남기지 않는다).
  const signingSecret = normalizeSigningSecret(process.env.SLACK_SIGNING_SECRET);
  if (signingSecret !== undefined && signingSecret.length < SIGNING_SECRET_MIN_LENGTH) {
    throw new Error(`SLACK_SIGNING_SECRET is too short (${signingSecret.length} chars; minimum 20)`);
  }
}
```

### 10.2 Startup Logging

```typescript
logger.info('Configuration:', {
  hasBaseDirectory: !!config.baseDirectory,
  hasGitHubApp: !!(config.github.appId && config.github.privateKey),
  hasGitHubToken: !!config.github.token,
  debugMode: config.debug,
});
```

## 11. Directory Structure Summary

```
soma-work/
├── .env                           # 환경 변수 (gitignore)
├── .env.example                   # 환경 변수 템플릿
├── config.json               # MCP 서버 설정
├── infra/claude/claude-code-settings.json      # Claude SDK 권한
├── infra/slack/slack-app-manifest.json        # Slack 앱 매니페스트
├── data/                          # 런타임 데이터
│   ├── user-settings.json
│   ├── sessions.json
│   ├── mcp-call-stats.json
│   └── slack_jira_mapping.json
├── logs/                          # 로그 파일
│   ├── stdout.log
│   └── stderr.log
├── src/
│   ├── config.ts                  # 설정 모듈
│   ├── prompt/
│   │   └── system.prompt          # 시스템 프롬프트
│   └── persona/
│       ├── default.md
│       └── *.md
└── dist/                          # 빌드 출력
```
