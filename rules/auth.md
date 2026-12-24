# 인증 규칙 — 모든 모델 호출은 llmux로

프로바이더 계정(Claude · Codex · Grok …)은 [llmux](https://github.com/2lab-ai/llmux)가 갖는다. 봇은 llmux 주소와
llmux 클라이언트 키만 안다. **봇은 프로바이더 자격증명을 갖지 않는다** — OAuth 토큰, 프로바이더 API 키, 토큰 갱신·교대,
다른 백엔드(Bedrock · Vertex) 선택, llmux가 안 될 때의 우회 경로를 만들지 마라.

## 호출하는 법

모든 호출은 Agent SDK(`@anthropic-ai/claude-agent-sdk`)의 `query()`를 지난다. `@anthropic-ai/sdk`로 직접 부르거나
`new Anthropic(...)`을 만들지 않는다.

```
assertLlmuxAnswers()                     llmux가 안 떠 있으면 LlmuxUnavailableError (주소와 할 일이 든 한 문장)
  └─> userTenantKey(userId)              그 사람의 llmux 키 {secret, baseUrl} — 없으면 공유 키
       └─> buildQueryEnv({ llmuxTenant }) CLI의 env 전체. 다른 프로바이더 자격증명은 지운다
            └─> query({ prompt, options: { env } })
```

- **새 one-shot**(제목 · 요약 · 판정): 위 순서 그대로, 호출은 `runOneShotText`로. 본보기 = `src/conversation/title-generator.ts`.
- **키는 부른 사람 것**: 사람을 위해 하는 호출은 그 사람 키로 간다. `{secret, baseUrl}`은 한 쌍이다 — 섞지 않는다.
- **실패**: `LlmuxUnavailableError`는 다시 시도하지 않고 그 문장을 그대로 보인다. llmux가 답한 거절(계정 풀 대기,
  사용량 한도, 키 오류)은 `stream-executor`와 `claude-handler`가 이미 다룬다.

## 어디에 있나

| 것 | 곳 |
|---|---|
| llmux 클라이언트: 주소·키 설정, 관리 API, 사람별 키, 플랜 티어 | `packages/llmux` (`@soma/llmux`) — 봇을 모른다. 경로·기본값·로거를 받는다 |
| 이 봇의 배선: `data/auth-runtime.json`(기본값 `ANTHROPIC_BASE_URL` · `ANTHROPIC_API_KEY`), `data/llmux-tenant-keys.json` | `src/auth/{auth-runtime,llmux-client,llmux-tenant-keys}.ts` — 주소·키는 어드민이 `auth` 카드에서 바꾼다 |
| CLI env | `src/auth/query-env-builder.ts` |
| 기동 때 llmux 일 | `src/llmux-boot.ts` — llmux가 안 떠 있어도 봇은 뜬다 |
