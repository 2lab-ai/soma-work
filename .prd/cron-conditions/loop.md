# loop — cron-conditions 구현 드라이브

Status: in-progress · 라운드 1–3 닫힘 · ssot = [`ssot.md`](ssot.md) SSOT_1–2 · 스펙 = [`../45-cron-conditions-spec.md`](../45-cron-conditions-spec.md) ·
아키텍처 = [`../46-cron-conditions-architecture.md`](../46-cron-conditions-architecture.md) · 완료 원장 = [`loop.done.md`](loop.done.md)

## 라운드 4 — ‹고객 일일 크론› 첫 조건부 실행 · 오너 결정 (열림)

계획: 2026-12-05 20:00 UTC(12-06 05:00 KST) 예약 실행의 기록을 읽는다 → 판정 → 오너가 D5를 정하면 라운드를 닫고 45 · 46을 shipped로.
확인은 ‹소유자 dev 호스트›의 1회성 크론(2026-12-05 20:20 UTC, 이 작업의 Slack 스레드)이 한다.

| ID | 작업 단위 | Status | 다음 |
|---|---|---|---|
| D3 | 배포 뒤 실측: ‹고객 일일 크론›의 2026-12-05 20:00 UTC 예약 실행이 조건대로 돌거나 건너뛰고 기록에 값이 남는다; 실행됐다면 첫 메시지의 `최대 이슈 갯수:`가 계산된 숫자 | 🔴 | 2026-12-05 20:20 UTC 확인 크론. 10:46 UTC 용량 Claude 지금 0 / 6 → 예측: `skipped · condition · 조건 미충족: claude.subscriptions > 5.0 (claude.subscriptions = 0)` |
| D5 | 조건 값 `> 5.0` 유지 여부 | 🚪 | 오너 결정(ssot 해석 메모). 2026-12-05 그 호스트 Claude 지금 0 / 6 계정분 |

## build facts

- 패키지 먼저 빌드: `npm run build:packages && npm run build:somalib`. somalib을 고친 뒤에는 `build:somalib`을 다시 — vitest가 옛 `.js`를 읽는다.
  cron MCP 시험은 `npm run build -w @soma/process-shared` 뒤에.
- 게이트: `NODE_OPTIONS=--max-old-space-size=8192 npx tsc --noEmit -p .` · `npx biome check src/ somalib/ scripts/ packages/ --diagnostic-level=error` ·
  `npx vitest run <files>`.
- 부하 높은 호스트(load ~18)에서 서버 시험 몇 개가 10 s 제한에 걸린다 — `--testTimeout 120000 --hookTimeout 240000 --maxWorkers 4`로
  파일별 재실행해 판정한다.
- 대시보드 클라이언트 하니스는 함수를 이름으로 잘라 `cook`한다: 클라이언트 소스에 `${`가 있으면 "not a plain template slice"로 깨진다 —
  `\u0024{`로 쓴다(템플릿 리터럴이 그것을 `$`로 바꾼다). 새 페이지 상수는 그 함수를 싣는 하니스의 var 목록에 넣는다. 새 한국어 문자열(HTML 조각 그대로)은 `en-page.json`에.
- 브라우저 실측: `scripts/screenshot-cron-schedule-picker.ts`(목 API, `env -i PATH HOME TMPDIR SOMA_CONFIG_DIR SOMA_INSTANCE_DIR CONVERSATION_VIEWER_TOKEN=t npx tsx …`).
- CI `quality-gates`는 약 40분.
- 크론 프롬프트에 템플릿을 "그대로 넣을 글"로 적지 않는다 — #1623 뒤에는 크론 프롬프트 안의 `${ … }`도 실행 때 계산된다. 넣을 줄을 지시하는
  프롬프트는 달러기호와 여는 중괄호를 떼어 쓴다(2026-12-04, 후속 크론 프롬프트가 숫자로 계산될 뻔해 고쳐 씀).
