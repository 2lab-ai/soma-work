# cron-conditions — done (append-only)

Loop: ./loop.md · Each round close appends one block at the bottom; nothing above it ever changes (`loop-lint.py` C2 compares against git). Rows here are snapshots (Last Measured frozen at move time). A later pass is a `re-verified` line in a loop.md round section; a regression reopens as a new loop.md row with Source `regression:<ID>`.

## R1 — closed 2026-12-04

- measured 8✅ · result: 스케줄 피커 머지(PR https://github.com/2lab-ai/soma-work/pull/1624, merge `69826d0a`), 조건 · 프롬프트 값 PR https://github.com/2lab-ai/soma-work/pull/1623 리뷰 2라운드 · CI 전부 통과(head `ce11c504`) · closed rows: W1–W8 · commit/PR: #1623 #1624

### Closed rows

| ID | 작업 단위 | Status | 증거 |
|---|---|---|---|
| W1 | 언어 `somalib/cron/cron-condition.ts` (렉서 · 파서 · 타입 · 평가 · 프롬프트 값) | ✅ | `cron-condition.test.ts` 47 GREEN |
| W2 | 값 `src/cron-condition-vars.ts` (시계 + llmux 용량 뷰, `unknown`은 값 없음) | ✅ | `cron-scheduler-condition.test.ts` 변수 절 4 GREEN; 고객 dev 호스트 `/api/dashboard/capacity` 실측 claude now 0 · total 6 · accounts 8 (2026-12-04 10:26 UTC) |
| W3 | 스케줄러: 조건 게이트 · 프롬프트 값 · 동기 드레인 · 다시 보기 루프 | ✅ | 스케줄러 시험 24 GREEN (RED 7 → GREEN, 라운드 2 P1은 변이로 RED 확인); 기존 스케줄러 · 사전 검사 시험 무수정 GREEN |
| W4 | 저장: `condition` · patch · 기록 경로 `condition` · `detail` · 접기 규칙 | ✅ | 접기 경계 시험 GREEN |
| W5 | 편집 표면: cron MCP · 대시보드(칸 · 상세 · 기록 줄) · Slack 카드 · Slack 모달 · cron 스킬 문서 · 기능 안내서 | ✅ | MCP 68 · 대시보드 클라이언트 9파일 168 · Slack 카드 · 모달 GREEN |
| W6 | 스케줄 피커 (#1624) | ✅ | 피커 시험 30 GREEN, 브라우저 실측(데스크톱 · 390 px 폰) 통과, RoL P1(저장 막기) · P2(시계 고정) 반영 |
| W7 | 리뷰 1라운드: 독립 리뷰 9건 + RoL P1 4건 (드레인 경합 · 지움 · 분 가져감 · 수정된 조건 · unknown 0 · `Math.max` · 여러 줄 값 · 큰 수 · 귀속) | ✅ | 커밋 `86dde3ad`, 회귀 시험 각 1개 이상 |
| W8 | 리뷰 2라운드: RoL P1(두 번째 조건 읽기 뒤 분 재확인) + P2 3건 | ✅ | 커밋 `8c6382d1`; 변이(첫 보기에서만 분 확인)가 새 시험에서 RED. 머지 반영 `ce11c504` CI: quality-gates · lean-verify · scan · review-of-legends 통과 |

### Round section (as it was in loop.md)

라운드 1 — 구현 · 리뷰 (2026-12-04 09:05–11:20 UTC)

- 계획: T1(피커)은 별도 에이전트 · 별도 PR, T2–T3 · T5는 한 PR. 저장 계약(UTC cron) · 사전 검사 동작은 바꾸지 않는다.
- 고객 dev 호스트의 기존 프롬프트 24개를 스캔: `${TODAY}` · `${TIMEMIN}`만 있고 값으로 읽히지 않음(하위 호환 확인).
- 그 잡에 조건을 미리 넣음(효과는 배포 뒤) — loop.md 라운드 2 D2–D4.
- 2026-12-04 10:00 UTC 일일 배포는 머지 전에 지나갔다 → 배포는 다음 날 일일 배포로.

## R2 — closed 2026-12-04

- measured 3✅ · result: #1623 머지(`8c07304f`) · ‹소유자 dev 호스트› 배포 v0.3.191-dev(run https://github.com/2lab-ai/soma-work/actions/runs/47336826501) · 실조건 · 실값 실측 통과 · closed rows: D1, D6, D7 · commit/PR: https://github.com/2lab-ai/soma-work/pull/1623

### Closed rows

| ID | 작업 단위 | Status | 증거 |
|---|---|---|---|
| D1 | #1623 머지 (조건 · 프롬프트 값 · 이 `.prd`) | ✅ | head `e6ac642e` CI(quality-gates · lean-verify · scan · review-of-legends required) 통과 → 머지 `8c07304f` 2026-12-04 12:41 UTC, 이슈 #1622 자동 닫힘 |
| D6 | ‹소유자 dev 호스트› dev 배포 | ✅ | repository_dispatch run 47336826501 success, 배포 잡 1개 · 러너 = 그 호스트 · Verify 성공 · 버전 파일 commitHash = `8c07304f` (v0.3.191-dev) · 재시작 뒤 새 세션 2개 시작(12:44:48 · 12:44:50 UTC), 세션 거절 없음 |
| D7 | ‹소유자 dev 호스트› 실측: 거짓 조건 · 프롬프트 값 (A3 · A4 · A6) | ✅ | 2026-12-04 12:49 UTC. 거짓 조건 잡(`claude.subscriptions > 1000`, 출력 DM) → 기록 `skipped · condition · 조건 미충족: claude.subscriptions > 1000 (claude.subscriptions = 0.61)`, DM 없음. 값 잡(출력 스레드 답글) → 올라간 글 `최대 이슈 갯수: 5 · claude.subscriptions = 0.61 · codex.percent = 54% · 21시 49분 KST · 셸 ${HOME} 은 그대로` (그때 용량 API: claude now 0.61/5, codex 1.73/3.2). 두 잡은 지웠다 |

### Round section (as it was in loop.md)

라운드 2 — 머지 · 배포 · 실측

- 계획이던 D1(머지)은 닫혔다. 레포 런북의 dev 배포(‹소유자 dev 호스트›만, 즉시)와 그 호스트 실측을 D6 · D7로 더해 닫았다.
- ‹고객 dev 호스트›의 2026-12-04 10:00 UTC 일일 배포는 머지 전에 지나갔다 → D2–D5는 라운드 3으로 넘긴다.
- 크론 MCP가 새 코드로 `condition`을 받아 저장하고 되돌려 보였다(`Condition: claude.subscriptions > 1000`) — 편집 표면 실측.
- 후속 크론의 프롬프트가 넣을 템플릿 줄을 글자 그대로 담고 있어, 새 코드에서는 실행 때 숫자로 계산될 뻔했다 → 달러기호를 떼어 다시 썼다.
  그 호스트의 크론 10개 전부를 배포된 검사 함수로 훑어 계산되는 값 · 거절되는 값 0을 확인했다(build facts에 한 줄).

## R3 — closed 2026-12-05

- measured 2✅ · result: ‹고객 dev 호스트› 일일 배포 v0.3.193-dev(`af247446`, #1623 · #1630 포함) · ‹고객 일일 크론› 프롬프트에 예제 줄(템플릿) · closed rows: D2, D4 · commit/PR: https://github.com/2lab-ai/soma-work/pull/1623

### Closed rows

| ID | 작업 단위 | Status | 증거 |
|---|---|---|---|
| D2 | ‹고객 dev 호스트› 배포 | ✅ | 2026-12-05 10:01:56 UTC 일일 배포 v0.3.193-dev — 버전 파일 commitHash `af247446`; GitHub compare `8c07304f...af247446` = ahead 5 · behind 0, `d6ef6809`(#1630)도 조상 |
| D4 | ‹고객 일일 크론› 프롬프트에 예제 줄(`최대 이슈 갯수: ` + 달러기호 + `{ MAX(5, claude.subscriptions) }`) | ✅ | 2026-12-05 10:46 UTC 첫 줄 다음에 템플릿 그대로 넣음(백업 `cron-jobs.json.bak-promptvalue-20261205`, tmp+rename, 프롬프트 1284 → 1328자). 그 호스트의 배포된 검사 함수: 값 1개(`claude.subscriptions`) ok · 조건 `claude.subscriptions > 5.0` 컴파일 ok. 대시보드 상세 API: `condition` 그대로 · 둘째 줄 = 템플릿 · 다음 실행 2026-12-05T20:00Z |

### Round section (as it was in loop.md)

## 라운드 3 — ‹고객 dev 호스트› 배포 · 그 잡 마무리 (열림)

계획: 2026-12-05 10:00 UTC 일일 배포(그 호스트는 하루 한 번만 배포한다 — 오너 규칙 2026-11-13)가 main을 싣는다 → 배포 버전 확인 →
프롬프트 줄 → 첫 예약 실행 실측 → 45 · 46 shipped. 후속 크론(소유자 dev 호스트, 2026-12-05 10:45 UTC, 이 작업의 Slack 스레드에서 돈다)이
D2 · D4를 하고 D3 확인 크론을 건다.

| ID | 작업 단위 | Status | 다음 |
|---|---|---|---|
| D2 | ‹고객 dev 호스트› 배포 | 🚪 | 2026-12-05 10:00 UTC 일일 배포 — 그 호스트의 버전 파일이 #1623 머지 커밋(`8c07304f`)을 담는지 확인 |
| D3 | 배포 뒤 실측: ‹고객 일일 크론›의 다음 예약 실행(2026-12-05 20:00 UTC)이 조건대로 돌거나 건너뛰고 기록에 값이 남는다; 실행됐다면 첫 메시지의 `최대 이슈 갯수:`가 계산된 숫자 | 🔴 | D2 · D4 뒤, 그 호스트 cron 기록 |
| D4 | ‹고객 일일 크론› 프롬프트에 예제 줄(`최대 이슈 갯수: ` + 달러기호 + `{ MAX(5, claude.subscriptions) }`) | 🚪 | D2 확인 뒤에만(옛 코드는 템플릿을 그대로 모델에 보낸다). 백업 후 jobs 파일 수정 |
| D5 | 조건 값 `> 5.0` 유지 여부 | 🚪 | 오너 결정(ssot 해석 메모). 2026-12-04 그 호스트 Claude 지금 0 / 6 계정분 |

이미 한 것(되돌리기 쉬움): 그 잡에 `condition: "claude.subscriptions > 5.0"`를 2026-12-04 09:26 UTC에 넣었다(jobs 파일 백업
`cron-jobs.json.bak-condition-20261204`). 그 호스트의 지금 코드는 모르는 칸을 그대로 두고 읽지 않으므로 D2 전에는 아무 효과가 없다.

결과(2026-12-05 10:46 UTC): D2 · D4 닫힘, D3 · D5는 라운드 4로 넘김.

## R4 — closed 2026-12-05

- measured 1✅ · result: ‹고객 일일 크론›의 첫 조건부 예약 실행이 조건대로 건너뛰었고 기록에 값이 남았다(실행 안 함 · 스레드 없음) · closed rows: D3 · commit/PR: https://github.com/2lab-ai/soma-work/pull/1631

### Closed rows

| ID | 작업 단위 | Status | 증거 |
|---|---|---|---|
| D3 | 배포 뒤 실측: ‹고객 일일 크론›의 2026-12-05 20:00 UTC 예약 실행이 조건대로 돌거나 건너뛰고 기록에 값이 남는다 | ✅ | 그 호스트 cron 기록 행: `{"status":"skipped","executionPath":"condition","detail":"조건 미충족: claude.subscriptions > 5.0 (claude.subscriptions = 0)","executedAt":"2026-12-05T20:00:51.335Z"}` (반복 없음). 로그: 20:00:51.324 `Cron job due` → 20:00:51.332 `Cron condition not met — fire skipped`(같은 detail). 그 잡의 success 행 · 새 스레드 없음(직전 행은 배포 전 2026-12-04T20:00:22Z success). 같은 틱의 다른 두 잡은 사전 검사 경로 그대로. 배포 버전 v0.3.193-dev(`af247446`). 용량 API 20:22 UTC: Claude 지금 0 / 6 계정분 · state empty — 예측과 일치. 실행 경로(`최대 이슈 갯수:` 계산)는 ‹소유자 dev 호스트› 실측 R2 D7이 덮는다 |

### Round section (as it was in loop.md)

## 라운드 4 — ‹고객 일일 크론› 첫 조건부 실행 · 오너 결정 (열림)

계획: 2026-12-05 20:00 UTC(12-06 05:00 KST) 예약 실행의 기록을 읽는다 → 판정 → 오너가 D5를 정하면 라운드를 닫고 45 · 46을 shipped로.
확인은 ‹소유자 dev 호스트›의 1회성 크론(2026-12-05 20:20 UTC, 이 작업의 Slack 스레드)이 한다.

| ID | 작업 단위 | Status | 다음 |
|---|---|---|---|
| D3 | 배포 뒤 실측: ‹고객 일일 크론›의 2026-12-05 20:00 UTC 예약 실행이 조건대로 돌거나 건너뛰고 기록에 값이 남는다; 실행됐다면 첫 메시지의 `최대 이슈 갯수:`가 계산된 숫자 | 🔴 | 2026-12-05 20:20 UTC 확인 크론. 10:46 UTC 용량 Claude 지금 0 / 6 → 예측: `skipped · condition · 조건 미충족: claude.subscriptions > 5.0 (claude.subscriptions = 0)` |
| D5 | 조건 값 `> 5.0` 유지 여부 | 🚪 | 오너 결정(ssot 해석 메모). 2026-12-05 그 호스트 Claude 지금 0 / 6 계정분 |

결과(2026-12-05 20:22 UTC): D3 닫힘(건너뜀 · 값 기록), D5는 라운드 5로 넘김.
