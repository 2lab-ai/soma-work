# 46 — 크론 조건 · 프롬프트 값 · 스케줄 피커: 모듈과 경계

Status: in-progress (45와 같은 시점에 shipped — ‹소유자 dev 호스트›에는 2026-12-04 배포됨) · Date: 2026-12-04 · 한 층 위(무엇을) = [`45-cron-conditions-spec.md`](45-cron-conditions-spec.md)

## 한 줄

언어는 I/O 없는 공유 모듈 하나(`somalib/cron/cron-condition.ts`)이고, 값 읽기는 호스트 모듈 하나(`src/cron-condition-vars.ts`),
판정과 채우기는 스케줄러(`src/cron-scheduler.ts`)가 한다. 편집 표면 넷(대시보드 · cron MCP · Slack 카드 · Slack 모달)은 같은 검사 함수를 부른다.

## 1. 모듈

| 모듈 | 하는 일 | 부르는 곳 |
|---|---|---|
| `somalib/cron/cron-condition.ts` | 렉서 · 파서 · 타입 검사 · 평가 · 프롬프트 값 찾기/채우기 · 값 표기. I/O 없음 | 스케줄러, cron MCP(`@soma/process-shared/cron/cron-condition` 재export), 대시보드 서버, Slack 모달 |
| `src/cron-condition-vars.ts` | 이름 목록 → 값. 시계(KST · UTC)는 늘, llmux는 `claude.` · `codex.` 이름이 있을 때만 한 번 읽는다(5 s) → `buildCapacityView`(대시보드와 같은 뷰) → `capacityVars` | 스케줄러(`CronSchedulerDeps.readVariables`, 시험에서 바꿔 끼움) |
| `src/cron-scheduler.ts` | `fireScheduled`: 조건 → 사전 검사 → 잡 다시 보기 루프 → `executeJob`. `executeJob`: 프롬프트 값 채우기(값 없는 프롬프트는 await 없음) → 다시 보기 → 전달. `drainQueue`: 동기 | 틱 · 지금 실행 |
| `somalib/cron/cron-storage.ts` | `CronJob.condition` · `CronJobPatch.condition`(null = 해제) · 기록 경로 `condition` · `detail` · 접기 규칙 | 모두 |
| `src/conversation/cron-edit.ts` · `cron-view.ts` | PATCH 검사(`condition` · 프롬프트 값), 상세의 `condition`, 레인의 `condition` · 실행 `detail` | 대시보드 서버 |
| `src/conversation/dashboard.ts`(클라이언트) | 피커(`cronSched*`), 실행 조건 칸, 상세 행, 건너뜀 표시 | 브라우저 |

## 2. 경계 결정

- D1 언어는 공유 모듈 하나다 — 저장 때 거절하는 검사와 실행 때 판정하는 검사가 같은 코드라 "저장은 됐는데 실행은 실패"가 없다
  (규칙 `rules/packaging.md` 새 코드: 두 소비자 → 처음부터 공유 위치).
- D2 값 읽기는 이름이 정한다. 조건도 프롬프트 값도 없는 잡(지금의 모든 잡)은 llmux를 읽지 않고, 전달 전 await도 없다 — 기존
  스케줄러 시험의 동기 순서가 그대로다.
- D3 조건은 자기 이름만 읽는다. 프롬프트는 조건이 읽은 값을 이어받고 모자란 이름만 더 읽는다 — 프롬프트 때문에 읽기가 실패해 거짓 조건이
  실패로 바뀌는 일이 없다.
- D4 기다린 뒤에는 잡을 다시 본다. 사전 검사 뒤의 한 번 보기를 조건 · 값 읽기에도 쓴다: 지움 → 중단, 수동 실행이 분을 가져감 → 버림,
  조건 바뀜 → 다시 판정(최대 세 번 보기, 그래도 바뀌면 fail closed).
- D5 줄 선 실행은 줄 설 때의 값을 싣고 간다(`QueuedFire.vars`) — 세션이 쉬는 순간과 주입 사이에 await가 없어서, 그 사이 세션이
  바빠지거나 두 번째 드레인이 끼어드는 경합이 없다. 실패한 항목 뒤의 항목은 바로 이어서 드레인한다(쉬는 세션에는 다음 idle 신호가 오지 않는다).
- D6 사전 검사는 호스트 전용 그대로다(코드를 돌림). 조건은 코드를 돌리지 않으므로 주인이 설정한다.
- D7 피커는 저장 계약을 바꾸지 않는다 — 날 칸이 값이고, 피커는 그 칸을 쓰는 입력 장치다. 식 하나로 못 쓰는 선택은 저장을 막는다.

## 3. 시험 위치

- 언어: `src/__tests__/cron-condition.test.ts`
- 스케줄러 · 값 · 경합 · 기록 접기: `src/__tests__/cron-scheduler-condition.test.ts`
- MCP: `packages/mcp-servers/cron/cron-mcp-server.test.ts` §condition and prompt values
- 대시보드 서버 · 클라이언트: `src/conversation/__tests__/cron-edit.test.ts` · `dashboard-cron-edit-client.test.ts` ·
  `dashboard-cron-sched-client.test.ts`
- Slack: `src/slack/__tests__/cron-blocks.test.ts` · `src/slack/actions/__tests__/cron-edit-view-submission-handler.test.ts`
