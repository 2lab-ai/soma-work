# loop — cron-conditions 구현 드라이브

Status: in-progress · 라운드 1–4 닫힘 · ssot = [`ssot.md`](ssot.md) SSOT_1–2 · 스펙 = [`../45-cron-conditions-spec.md`](../45-cron-conditions-spec.md) ·
아키텍처 = [`../46-cron-conditions-architecture.md`](../46-cron-conditions-architecture.md) · 완료 원장 = [`loop.done.md`](loop.done.md)

## 라운드 5 — 오너 결정 (열림)

계획: 오너가 D5를 정한다 → 값이 바뀌면 ‹고객 일일 크론›의 `condition`만 고친다(백업 후 jobs 파일 또는 대시보드 편집) → 라운드를 닫고 45 · 46을 shipped로.
기능 · 배포 · 실측(건너뜀 R4 D3, 실행 · 프롬프트 값 R2 D7)은 모두 닫혔다. 남은 것은 값 하나다.

| ID | 작업 단위 | Status | 다음 |
|---|---|---|---|
| D5 | 조건 값 `> 5.0` 유지 여부 (원문 필터 `> 5.0`, 괄호 설명 "3.0이상") | 🚪 | 오너 결정(ssot 해석 메모). 2026-12-05 20:22 UTC 그 호스트 Claude 지금 0 / 6 계정분 — 어느 값이든 지금은 건너뛴다 |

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
