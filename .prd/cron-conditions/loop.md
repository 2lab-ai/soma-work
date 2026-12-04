# loop — cron-conditions 구현 드라이브

Status: in-progress · 라운드 1 닫힘 · ssot = [`ssot.md`](ssot.md) SSOT_1–2 · 스펙 = [`../45-cron-conditions-spec.md`](../45-cron-conditions-spec.md) ·
아키텍처 = [`../46-cron-conditions-architecture.md`](../46-cron-conditions-architecture.md) · 완료 원장 = [`loop.done.md`](loop.done.md)

## 라운드 2 — 머지 · 배포 · 실측 (열림)

계획: #1623 머지 → 다음 고객 dev 호스트 일일 배포(매일 10:00 UTC, 그 호스트는 하루 한 번만 배포한다 — 오너 규칙 2026-11-13) →
배포 버전 확인 → 실측 → 프롬프트 줄 → 45 · 46 shipped.

| ID | 작업 단위 | Status | 다음 |
|---|---|---|---|
| D1 | #1623 머지 (조건 · 프롬프트 값 · 이 `.prd`) | 🟡 | CI 다시 통과하면 head 고정 머지 |
| D2 | 고객 dev 호스트 배포 | 🚪 | 2026-12-05 10:00 UTC 일일 배포가 main을 싣는다 — 버전 파일이 #1623 머지 커밋을 담는지 확인 |
| D3 | 배포 뒤 실측: 그 잡의 다음 예약 실행이 조건대로 돌거나 건너뛰고 기록에 값이 남는다; 대시보드 편집 폼에 피커 · 실행 조건 칸 | 🔴 | D2 뒤 첫 예약 실행(2026-12-05 20:00 UTC) 기록 · 대시보드 화면 |
| D4 | ‹고객 일일 크론› 프롬프트에 `최대 이슈 갯수: ${ MAX(5, claude.subscriptions) }` 줄 | 🚪 | D2 확인 뒤에만(옛 코드는 `${…}`를 그대로 모델에 보낸다). 백업 후 jobs 파일 수정 |
| D5 | 조건 값 `> 5.0` 유지 여부 | 🚪 | 오너 결정(ssot 해석 메모). 2026-12-04 그 호스트 Claude 지금 0 / 6 계정분 |

이미 한 것(되돌리기 쉬움): 그 잡에 `condition: "claude.subscriptions > 5.0"`를 2026-12-04 09:26 UTC에 넣었다(jobs 파일 백업
`cron-jobs.json.bak-condition-20261204`). 지금 코드는 모르는 칸을 그대로 두고 읽지 않으므로 D2 전에는 아무 효과가 없다.

## build facts

- 패키지 먼저 빌드: `npm run build:packages && npm run build:somalib`. somalib을 고친 뒤에는 `build:somalib`을 다시 — vitest가 옛 `.js`를 읽는다.
  cron MCP 시험은 `npm run build -w @soma/process-shared` 뒤에.
- 게이트: `NODE_OPTIONS=--max-old-space-size=8192 npx tsc --noEmit -p .` · `npx biome check src/ somalib/ scripts/ packages/ --diagnostic-level=error` ·
  `npx vitest run <files>`.
- 부하 높은 호스트(load ~18)에서 서버 시험 몇 개가 10 s 제한에 걸린다 — `--testTimeout 120000 --hookTimeout 240000 --maxWorkers 4`로
  파일별 재실행해 판정한다.
- 대시보드 클라이언트 하니스는 함수를 이름으로 잘라 `cook`한다: 클라이언트 소스에 `${`가 있으면 "not a plain template slice"로 깨진다 —
  `${`로 쓴다. 새 페이지 상수는 그 함수를 싣는 하니스의 var 목록에 넣는다. 새 한국어 문자열(HTML 조각 그대로)은 `en-page.json`에.
- 브라우저 실측: `scripts/screenshot-cron-schedule-picker.ts`(목 API, `env -i PATH HOME TMPDIR SOMA_CONFIG_DIR SOMA_INSTANCE_DIR CONVERSATION_VIEWER_TOKEN=t npx tsx …`).
- CI `quality-gates`는 약 40분.
