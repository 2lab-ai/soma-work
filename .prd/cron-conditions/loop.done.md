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
