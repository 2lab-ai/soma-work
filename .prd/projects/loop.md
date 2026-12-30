# loop — projects 구현 드라이브

Status: in-progress · 라운드 1은 닫았다. 실제 Slack은 S9 · S11 · S12만 남았다 · 스펙 = [`../50-project-chat-spec.md`](../50-project-chat-spec.md) · 구조 = [`../51-project-chat-architecture.md`](../51-project-chat-architecture.md) · ssot = [`ssot.md`](ssot.md)

## 브랜치

`main`에 들어갔다: #1709 · #1712 · #1731(이 드라이브) · #1745(프로젝트 작업은 늘 샌드박스 안에서). 뒤이은 고침은 #1751이다.
병합과 배포는 소유자가 정한다.

## 남은 것

| ID | Status | 무엇 | 요구사항 | 끝의 증거 |
|---|---|---|---|---|
| W8 | 🚪 | 실제 Slack 워크스페이스에서 남은 셋을 지난다: S9(도는 봇을 강제로 죽인다) · S11과 S12(두 번째 사람이 있어야 한다). 나머지는 2026-12-30에 지났다. S10은 한도가 1인 사람으로, S15는 대화가 압축된 뒤로도 한 번 더 본다 | 50 §5 §7 | 스레드 링크와 화면 |

끝난 것은 [`loop.done.md`](loop.done.md)에 있다.

## 확인하는 법

- 시험: `npx vitest run src/projects src/conversation/__tests__/project` (Node 20)
- 실제 모델: `SOMA_CONFIG_DIR=$(mktemp -d) ANTHROPIC_API_KEY=local npx tsx scripts/verification/probe-project-chat.ts [모델] [횟수]`
- 강제 종료: `SOMA_CONFIG_DIR=$(mktemp -d) npx tsx scripts/verification/probe-project-chat-kill.ts [죽이는 횟수] [말 수]`
- 화면: `scripts/projects-page-server.ts` 머리말의 명령

## 다음 착수점

W8의 남은 셋을 언제 누구와 할지 소유자가 정한다. 통과하면 50과 51을 shipped로 바꾼다.
