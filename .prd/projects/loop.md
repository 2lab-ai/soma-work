# loop — projects 구현 드라이브

Status: in-progress · 라운드 1은 닫았다. 실제 Slack 확인만 남았다 · 스펙 = [`../50-project-chat-spec.md`](../50-project-chat-spec.md) · 구조 = [`../51-project-chat-architecture.md`](../51-project-chat-architecture.md) · ssot = [`ssot.md`](ssot.md)

## 브랜치

`main` ← #1709 `claude/project-thread-tc77co` ← #1712 `claude/projects-stage1` ← `feat/projects-coordinator`(이 드라이브).
#1712에 고칠 것(W1)은 그 브랜치에 넣고 여기로 합친다. 병합과 배포는 소유자가 정한다.

## 남은 것

| ID | Status | 무엇 | 요구사항 | 끝의 증거 |
|---|---|---|---|---|
| W8 | 🚪 | 실제 Slack 워크스페이스에서 S1–S12 · S14 · S15를 한 번 지난다. 배포가 있어야 하고 배포는 소유자가 정한다. 같은 토큰으로 봇 둘을 띄울 수 없다 | 50 §5 §7 | 스레드 링크와 화면 |

끝난 것은 [`loop.done.md`](loop.done.md)에 있다.

## 확인하는 법

- 시험: `npx vitest run src/projects src/conversation/__tests__/project` (Node 20)
- 실제 모델: `SOMA_CONFIG_DIR=$(mktemp -d) ANTHROPIC_API_KEY=local npx tsx scripts/verification/probe-project-chat.ts [모델] [횟수]`
- 강제 종료: `SOMA_CONFIG_DIR=$(mktemp -d) npx tsx scripts/verification/probe-project-chat-kill.ts [죽이는 횟수] [말 수]`
- 화면: `scripts/projects-page-server.ts` 머리말의 명령

## 다음 착수점

소유자가 dev에 배포하면 W8. 통과하면 50과 51을 shipped로 바꾼다.
