# Session Management Specification

## Version
- Document Version: 1.1
- Source File: `src/session-registry.ts`
- Last Updated: 2026-03-06

## 1. Overview

세션 관리 시스템은 Slack 대화와 Claude Code 세션을 연결하고, 컨텍스트를 유지하며, 다중 사용자 환경에서의 세션 공유를 처리합니다.

## 2. Session Model

### 2.1 ConversationSession Interface

```typescript
export interface ConversationSession {
  ownerId: string;              // 세션을 시작한 사용자 ID
  ownerName?: string;           // 소유자 표시 이름
  currentInitiatorId?: string;  // 현재 응답을 요청한 사용자
  currentInitiatorName?: string; // 현재 요청자 표시 이름
  channelId: string;            // Slack 채널 ID
  threadTs?: string;            // 스레드 타임스탬프 (스레드인 경우)
  sessionId?: string;           // Claude Code 세션 ID
  isActive: boolean;            // 활성 상태 플래그
  lastActivity: Date;           // 마지막 활동 시간
  workingDirectory?: string;    // 작업 디렉토리

  // 세션 만료 경고 추적
  warningMessageTs?: string;    // 경고 메시지 타임스탬프
  lastWarningSentAt?: number;   // 마지막으로 전송된 경고 시간 (ms)

  // 레거시 필드 (하위 호환성)
  userId: string;               // = ownerId
}
```

## 3. Session Key

### 3.1 Key Generation

세션 키는 채널과 스레드 기반으로 생성됩니다 (공유 세션):

```typescript
getSessionKey(channelId: string, threadTs?: string): string {
  return `${channelId}-${threadTs || 'direct'}`;
}
```

### 3.2 Key Examples

| Context | Key Format |
|---------|-----------|
| Channel direct | `C01ABC23DEF-direct` |
| Thread | `C01ABC23DEF-1234567890.123456` |
| DM direct | `D01ABC23DEF-direct` |
| DM thread | `D01ABC23DEF-1234567890.123456` |

### 3.3 Legacy Support

userId를 받던 레거시 메서드(`getSessionKeyWithUser`, `getSessionWithUser`)는 호출처가 없어
2026-10에 삭제됐다. 세션 키는 userId를 포함하지 않는다(공유 세션) — `getSessionKey(channelId, threadTs)`를 쓴다.

## 4. Session Lifecycle

### 4.1 Session Creation

```typescript
createSession(
  ownerId: string,
  ownerName: string,
  channelId: string,
  threadTs?: string
): ConversationSession {
  const session: ConversationSession = {
    ownerId,
    ownerName,
    userId: ownerId,  // 레거시 필드
    channelId,
    threadTs,
    isActive: true,
    lastActivity: new Date(),
  };

  this.sessions.set(this.getSessionKey(channelId, threadTs), session);
  return session;
}
```

### 4.2 Session Retrieval

```typescript
getSession(channelId: string, threadTs?: string): ConversationSession | undefined {
  return this.sessions.get(this.getSessionKey(channelId, threadTs));
}
```

### 4.3 Session ID Assignment

Claude SDK init 메시지에서 세션 ID 할당:

```typescript
if (message.type === 'system' && message.subtype === 'init') {
  session.sessionId = message.session_id;
}
```

### 4.4 Session Activity Update

```typescript
updateInitiator(
  channelId: string,
  threadTs: string | undefined,
  initiatorId: string,
  initiatorName: string
): void {
  const session = this.getSession(channelId, threadTs);
  if (session) {
    session.currentInitiatorId = initiatorId;
    session.currentInitiatorName = initiatorName;
    session.lastActivity = new Date();
  }
}
```

## 5. Session Ownership

### 5.1 Owner vs Initiator

- **Owner**: 세션을 처음 시작한 사용자
- **Initiator**: 현재 Claude에게 요청을 보낸 사용자

### 5.2 Interrupt Permission

```typescript
canInterrupt(
  channelId: string,
  threadTs: string | undefined,
  userId: string
): boolean {
  const session = this.getSession(channelId, threadTs);

  if (!session) return true;  // 세션 없으면 누구나 가능

  // 소유자는 항상 인터럽트 가능
  if (session.ownerId === userId) return true;

  // 현재 요청자도 인터럽트 가능
  if (session.currentInitiatorId === userId) return true;

  return false;
}
```

### 5.3 A project's task

세션의 `taskId`가 프로젝트의 작업 기록에 있으면 그 세션은 프로젝트 작업이다([ADR 0005](../../adr/0005-projects-own-memory.md)). 소속은 세션에
저장하지 않는다 — 언제나 `projectMembershipOf(session.taskId)`로 묻는다.

- 턴은 프로젝트를 만든 사람이나 허락받은 사람의 말로만 돈다(`projectTurnOf` → `ProjectVault.mayInstruct`). 세션의 소유자가 누구인지, 위 인터럽트 권한, 세션의 `approvedInstructors`는 이것을 넓히지 않는다. 다른 사람의 말은 프로젝트를 만든 사람에게 묻고 기다린다.
- 도는 턴은 그 턴을 시작한 사람의 말만 받는다. 다른 사람의 말은 다음 턴이 된다.
- 새 스레드로 옮겨도 같은 `taskId`라 그대로 남는다. 복원하면서 `taskId`가 새로 생기면 같은 프로젝트에 기록을 먼저 만들고(`carryProjectTask`), 만들지 못하면 세션을 되살리지 않는다.
- 닫힌 프로젝트 작업의 스레드에 지시할 수 있는 사람이 다시 쓰면 새 세션도 그 프로젝트의 작업이 된다(`joinNewCard`).
- 프로젝트의 새 작업이 시작하기 전에 누가 그 새 스레드에 먼저 써서 다른 작업이 생겼으면, 새 작업은 이유와 함께 거절된다. 그 작업의 턴이나 명령으로 들어가지 않고, 대기열이나 승인 요청으로도 남지 않는다. 그 작업이 보낸 사람의 차례를 기다리는 중이거나, 자기 스레드로 옮겨 가 아직 도는 동안에도 같다. 크론잡이면 실패한 실행으로 남는다(`SlackHandler.refuseStartInTakenThread`).
- 종료와 수면 만료 때 제목 · 결과 · 링크 · 비용 · 토큰 · 만든 것을 프로젝트에 남긴다(`recordProjectTask`). 보관하거나 삭제한 프로젝트의 작업은 아카이브에서 되살리지 않는다.

## 6. Session Expiry

### 6.1 Lifecycle policy

The durations are an admin setting, not constants. `src/session-lifecycle-policy.ts` holds them in
`<DATA_DIR>/session-lifecycle.json` (one file per instance, `atomicWriteJson` + `.bak`):

| Field | Default | Bounds | Effect |
|---|---|---|---|
| `sleepAfterMs` | 24 hours | 1 hour to 30 days | idle time before an active session goes to `SLEEPING` |
| `archiveAfterMs` | 7 days | 1 hour to 365 days | time asleep before the session is archived (ended, work dirs removed) |
| `boardArchiveWindowMs` | 48 hours | 0 to 365 days | how long an archived session stays in the dashboard DONE column |

Admins change them in the dashboard (**Lifecycle** button → `PUT /api/dashboard/lifecycle`, admin with
Admin mode on, or the viewer token). A change that would sleep or end live sessions on the next sweep
is answered `409` with the counts until it is repeated with `?confirm=1`; every change is logged with
the actor and the before/after values. Readers call `getSessionLifecyclePolicy()` at use time, so a
change applies on the next sweep without a restart.

If the live file is unreadable the policy is *degraded*: the values in use (the `.bak`, which is the
previous save, or the defaults when that is unreadable too) could be far shorter than what an admin
chose, so the sweep and the loader skip every sleep / archive transition until an admin saves a
policy again. A missing file is not degraded — it means defaults.

### 6.2 Warning intervals

`WARNING_INTERVALS` is 12 hours (idle check) and 10 minutes before the session goes to sleep. An
interval that is not shorter than `sleepAfterMs` is skipped — under a 6-hour policy the 12-hour check
would otherwise fire on the first sweep after any activity.

### 6.3 Cleanup process

`cleanupInactiveSessions()` (every sweep):

1. `SLEEPING` and asleep for `archiveAfterMs` or longer → `onExpiry`, archive (`sleep_expired`), delete.
2. Otherwise, unless a turn is running (`activityState: 'working'` — `lastActivity` only moves on
   user input), idle for `sleepAfterMs` or longer → `SLEEPING` (`sleepStartedAt = now`), `onSleep`.
3. Otherwise → expiry warnings (6.2).

`loadSessions()` (restart) takes the sweep's step for what was saved: a `SLEEPING` session asleep
past `archiveAfterMs` is archived; an active session idle past `sleepAfterMs` loads as `SLEEPING`
with `sleepStartedAt = now` — the moment it is noticed, as in the sweep — is saved at once, and is
never auto-resumed. A session with an active goal stays awake so `resumeActiveGoals` can resume it.
An active session is never ended on load, so a restart cannot shorten the sleep a running process
would have given it.

Slack's sleep / expiry notices and the session list countdowns state the policy durations
(`getSessionLifecycle` provider of `@soma/slack/session-manager`, wired in `src/slack/session-manager.ts`).

## 7. Session Expiry Callbacks

### 7.1 Callback Interface

```typescript
export interface SessionExpiryCallbacks {
  onWarning: (
    session: ConversationSession,
    timeRemaining: number,
    warningMessageTs?: string
  ) => Promise<string | undefined>;

  onExpiry: (session: ConversationSession) => Promise<void>;
}
```

### 7.2 Warning Message

```typescript
private async handleSessionWarning(
  session: ConversationSession,
  timeRemaining: number,
  existingMessageTs?: string
): Promise<string | undefined> {
  const warningText = `⚠️ *세션 만료 예정*\n\n이 세션은 *${this.formatTimeRemaining(timeRemaining)}* 후에 만료됩니다.\n세션을 유지하려면 메시지를 보내주세요.`;

  if (existingMessageTs) {
    // 기존 경고 메시지 업데이트
    await this.app.client.chat.update({ ... });
    return existingMessageTs;
  } else {
    // 새 경고 메시지 생성
    const result = await this.app.client.chat.postMessage({ ... });
    return result.ts;
  }
}
```

### 7.3 Expiry Message

```typescript
private async handleSessionExpiry(session: ConversationSession): Promise<void> {
  // The durations come from the lifecycle policy (6.1), formatted by MessageFormatter.formatLifecycleDuration.
  const expiryText = `🔒 *세션이 종료되었습니다*\n\nSleep 모드가 ${asleep} 경과하여 세션이 종료되었습니다.\n새로운 대화를 시작하려면 다시 메시지를 보내주세요.`;

  if (session.warningMessageTs) {
    await this.app.client.chat.update({ ... });
  } else {
    await this.app.client.chat.postMessage({ ... });
  }
}
```

## 8. Session Persistence

### 8.1 Storage File

```typescript
const DATA_DIR = path.join(process.cwd(), 'data');
const SESSIONS_FILE = path.join(DATA_DIR, 'sessions.json');
```

### 8.2 Serialized Format

```typescript
interface SerializedSession {
  key: string;
  ownerId: string;
  ownerName?: string;
  userId: string;           // 레거시
  channelId: string;
  threadTs?: string;
  sessionId?: string;
  isActive: boolean;
  lastActivity: string;     // ISO 날짜 문자열
  workingDirectory?: string;
}
```

### 8.3 Save Sessions

```typescript
saveSessions(): void {
  const sessionsArray: SerializedSession[] = [];

  for (const [key, session] of this.sessions.entries()) {
    // sessionId가 있는 세션만 저장 (대화 기록 있음)
    if (session.sessionId) {
      sessionsArray.push({
        key,
        ownerId: session.ownerId,
        ownerName: session.ownerName,
        userId: session.userId,
        channelId: session.channelId,
        threadTs: session.threadTs,
        sessionId: session.sessionId,
        isActive: session.isActive,
        lastActivity: session.lastActivity.toISOString(),
        workingDirectory: session.workingDirectory,
      });
    }
  }

  fs.writeFileSync(SESSIONS_FILE, JSON.stringify(sessionsArray, null, 2));
}
```

### 8.4 Load Sessions

```typescript
loadSessions(): number {
  if (!fs.existsSync(SESSIONS_FILE)) {
    return 0;
  }

  const data = fs.readFileSync(SESSIONS_FILE, 'utf-8');
  const sessionsArray: SerializedSession[] = JSON.parse(data);

  let loaded = 0;
  const now = Date.now();
  const maxAge = DEFAULT_SESSION_TIMEOUT;

  for (const serialized of sessionsArray) {
    const lastActivity = new Date(serialized.lastActivity);
    const sessionAge = now - lastActivity.getTime();

    // 만료되지 않은 세션만 복원
    if (sessionAge < maxAge) {
      const session: ConversationSession = {
        ownerId: serialized.ownerId || serialized.userId,
        ownerName: serialized.ownerName,
        userId: serialized.userId,
        channelId: serialized.channelId,
        threadTs: serialized.threadTs,
        sessionId: serialized.sessionId,
        isActive: serialized.isActive,
        lastActivity,
        workingDirectory: serialized.workingDirectory,
      };

      this.sessions.set(serialized.key, session);
      loaded++;
    }
  }

  return loaded;
}
```

## 9. Shutdown Handling

### 9.1 Shutdown Notification

```typescript
async notifyShutdown(): Promise<void> {
  const shutdownText = `🔄 *서버 재시작 중*\n\n서버가 재시작됩니다. 잠시 후 다시 대화를 이어갈 수 있습니다.\n세션이 저장되었으므로 서버 재시작 후에도 대화 내용이 유지됩니다.`;

  for (const [key, session] of this.sessions.entries()) {
    if (session.sessionId) {
      await this.app.client.chat.postMessage({
        channel: session.channelId,
        text: shutdownText,
        thread_ts: session.threadTs,
      });
    }
  }
}
```

### 9.2 Graceful Shutdown

```typescript
const cleanup = async () => {
  await slackHandler.notifyShutdown();
  slackHandler.saveSessions();
  process.exit(0);
};

process.on('SIGINT', cleanup);
process.on('SIGTERM', cleanup);
```

## 10. Session Commands

### 10.1 List User Sessions

```
sessions
/sessions
```

**출력 예시**:
```
📋 *내 세션 목록* (2개)

*1. #channel-name* (thread)
   📁 `/path/to/project`
   🕐 마지막 활동: 5분 전 | 🎯 현재 대화: 다른사용자
   ⏳ 만료: 23시간 55분 남음

*2. DM*
   📁 `/path/to/other`
   🕐 마지막 활동: 1시간 전
   ⏳ 만료: 22시간 남음
```

### 10.2 List All Sessions

```
all_sessions
/all_sessions
```

**출력 예시**:
```
🌐 *전체 세션 현황* (5개)

👤 *홍길동* (2개 세션)
   • #backend (thread) | 📁 `project-a` | 🕐 5분 전 | ⏳ 23시간 남음
   • DM | 📁 `project-b` | 🕐 1시간 전 | ⏳ 22시간 남음

👤 *김철수* (3개 세션)
   • #frontend | 📁 `webapp` | 🕐 30분 전 | 🎯 박영희 | ⏳ 23시간 30분 남음
   ...
```

## 11. Session Flow Diagram

```
┌─────────────────────────────────────────────────────────────┐
│                    User Message                              │
└─────────────────────────────────────────────────────────────┘
                              │
                              ▼
┌─────────────────────────────────────────────────────────────┐
│             Check Existing Session                           │
│         getSession(channelId, threadTs)                     │
└─────────────────────────────────────────────────────────────┘
                              │
              ┌───────────────┴───────────────┐
              │                               │
              ▼                               ▼
┌──────────────────────┐        ┌──────────────────────┐
│   No Session         │        │   Session Exists     │
│   createSession()    │        │   updateInitiator()  │
└──────────────────────┘        └──────────────────────┘
              │                               │
              └───────────────┬───────────────┘
                              │
                              ▼
┌─────────────────────────────────────────────────────────────┐
│                    Claude Query                              │
│             options.resume = session.sessionId              │
└─────────────────────────────────────────────────────────────┘
                              │
                              ▼
┌─────────────────────────────────────────────────────────────┐
│                  Session ID Assignment                       │
│        session.sessionId = message.session_id               │
└─────────────────────────────────────────────────────────────┘
                              │
                              ▼
┌─────────────────────────────────────────────────────────────┐
│                  Activity Updated                            │
│            session.lastActivity = new Date()                │
└─────────────────────────────────────────────────────────────┘
```
