# loop — 유저 메시지 스티어링 구현 드라이브

Status: in-progress (R7) · 스펙 = [`../06-user-steering-spec.md`](../06-user-steering-spec.md) · ssot = [`ssot.md`](ssot.md) · 닫힌 라운드 R0–R6 = [`loop.done.md`](loop.done.md)

## 게이트 (build facts, 2026-12-04 실측)
새 클론: `npm ci` → `npm run build:somalib` → `npm run build:packages`(시험이 `packages/*/dist`를 읽는다 — `packages/slack/src`를 고치면 `npm run build -w @soma/slack`). 커밋 전 `npx tsc --noEmit` · `npx biome check src/ somalib/ scripts/ packages/ --diagnostic-level=error` · `npx vitest run <바뀐 시험>` 후 전체 `npx vitest run`. 머지 후 dev 배포(공유 호스트 dev 채널) → 실측.

## 라운드 7 — 배포 뒤 실측 · 넘긴 잔여 (2026-12-04~)

R6은 #1615(`02f94a336`)로 닫혔고 dev 0.3.186에 배포됐다(`loop.done.md` R6). 남은 것: 같은 사고 조건(스티어가 읽힌 턴이 풀 429로 끝남)이 dev에서 다시 일어날 때 로그로 대조하는 R6-4, #1617로 넘긴 R6-8 · R6-10. 사고 조건은 배포 전 로그(2026-12-03 05:32~)에서 `item-consumed` 1회뿐이라 기다리지 않고 다음 자연 발생에 대조한다.

대조 명령(dev 호스트): `grep -n "item-consumed\|Read follow-up stays read\|Read follow-up returned to the queue\|Read follow-up record" logs/stdout.log` → 같은 세션 키에서 `item-consumed` 뒤 429면 `Read follow-up stays read`가 찍히고 그 행의 두 번째 드레인이 없어야 한다. 기록 파일 `data/followup-read-unconfirmed.json`.

| ID | Source | Universe Item | Observable Acceptance | AS-IS Evidence | Status | Gap | Dispatch | Verification Evidence | Last Measured |
|---|---|---|---|---|---|---|---|---|---|
| R6-10 | 리뷰 R4 P1·P2 | 한 번의 쓰기 · 부팅 판정 행 | 읽음 표시를 큐 행 위에 두어 소비와 표시가 한 커밋이 되고, 부팅이 "재시작 전에 읽힘"으로 닫은 행도 세션 버림 때 되돌아온다 | 기록이 별도 파일, 부팅 판정 행은 `consumed`가 아니라 되돌릴 수 없다(이전 코드와 같음) | 🚪 | 큐 행에 표시 필드 + `FollowupSnapshot` Lean 모델 갱신 | #1617 | — | 2026-12-04 |
| R6-8 | 리뷰 R2 P2-6 | 게이트와 push 사이 | 첨부 다운로드 중 생긴 사람이 풀 정지도 push 직전에 본다 | 게이트 확인 → 다운로드(await) → push. 이 변경 전부터 있던 경쟁 | 🚪 | `dispatcher.steer` 안에서 동기 재확인 | #1617 | — | 2026-12-04 |
| R6-4 | R6-1~3 | dev 실측 | dev 배포 뒤 S9·S11을 실제 스레드에서 관측(로그 `item-consumed` 뒤 429 → 행 `resolved`, 재전달 없음) | — | 🚪 | 풀 429를 일부러 만들 수 없다 — 다음 자연 발생을 로그로 대조 | 다음 자연 발생 | 배포 확인(2026-12-04 06:02 UTC): dev 0.3.186 `dist/slack-handler.js`에 새 경로, 재시작 뒤 세션 4개 정상 기동 · 대상 이벤트(읽힘 + 429)는 아직 0건 | 2026-12-04 |

열린 결정(기록만): 항목 없는 정지 중 사람이 새 메시지를 유휴 스레드에 보내면 A26으로 바로 실행되고, 읽히지 않은 채 되돌아간 행은 그 뒤에 선다(#911 · A42). 읽힌 행은 R6-1로 더는 줄에 서지 않으므로 이번 사고의 순서 역전은 사라진다. 읽히지 않은 행의 순서는 바꾸지 않았다.
