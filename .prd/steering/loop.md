# loop — 유저 메시지 스티어링 구현 드라이브

Status: in-progress (R6) · 스펙 = [`../06-user-steering-spec.md`](../06-user-steering-spec.md) · ssot = [`ssot.md`](ssot.md) · 닫힌 라운드 R0–R5 = [`loop.done.md`](loop.done.md)

## 게이트 (build facts, 2026-12-04 실측)
새 클론: `npm ci` → `npm run build:somalib` → `npm run build:packages`(시험이 `packages/*/dist`를 읽는다 — `packages/slack/src`를 고치면 `npm run build -w @soma/slack`). 커밋 전 `npx tsc --noEmit` · `npx biome check src/ somalib/ scripts/ packages/ --diagnostic-level=error` · `npx vitest run <바뀐 시험>` 후 전체 `npx vitest run`. 머지 후 dev 배포(공유 호스트 dev 채널) → 실측.

## 라운드 6 — 읽힌 메시지의 재전달 · 항목 없는 정지의 스티어 차단 (2026-12-04, dev 사고)

증상(SSOT 2026-12-04 "메세지큐 개 좇같이 행동"): 모델이 읽은 메시지가 그 턴의 429 뒤 대기열에 다시 서서 1시간 동안 `대기 중`으로 보였고, 그 뒤에 보낸 메시지가 먼저 실행됐으며, 정지가 풀리자 같은 메시지가 모델에게 두 번째로 갔다. 타임라인 = 06 §6.12.

| ID | Source | Universe Item | Observable Acceptance | AS-IS Evidence | Status | Gap | Dispatch | Verification Evidence | Last Measured |
|---|---|---|---|---|---|---|---|---|---|
| R6-1 | SSOT 2026-12-04 · 06 §6.12 | 읽힌 스티어 + 실패한 턴 | `read` 뒤 `discarded` → 행 `resolved(consumed)` 유지, 드레인 0회 | `settleSteeredFollowup` → `reopenConsumed`; 행 `#6` 12:05:47 재전달 | 🔴 | 되돌림 제거 | 이 PR | — | 2026-12-04 |
| R6-2 | 06 §6.12 예외 | 읽힌 스티어 + 세션 버림 | 같은 런의 오류 처리가 SDK 세션을 버리면 그 행만 `queued`(원래 seq) | 지금은 R6-1의 되돌림이 이 경우도 덮음 | 🔴 | 세션 버림 신호 → 되돌림 | 이 PR | — | 2026-12-04 |
| R6-3 | SSOT 2026-12-04 · 06 §6.13 | 항목 없는 오류 정지 + 실행 중 런 | 새 메시지 스티어, Retry/Resume 행 전달, hold 해제, 안내 없음 | `continueStoredFollowup` `halted ? 'queued'` + "⏸️ 자동 실행이 중단된 상태" | 🔴 | 스티어 게이트를 사람이 풀 정지로 좁힘 | 이 PR | — | 2026-12-04 |
| R6-5 | 리뷰 R1 (astra, 2026-12-04) | 읽음 기록의 수명 | 세션 버림이 `discarded` 없이 와도(정산 없음 · `completed` 뒤 실행기 실패), Send now의 새 런 시작 뒤에 와도, 실패한 런 뒤 재시도가 버려도 행이 `queued`로 돌아온다. 확정 전 읽음의 첨부는 남는다. 마이그레이션 슬롯의 정지도 스티어 게이트가 본다 | 1차 구현은 `discarded`에만 기록, `run-started`/`run-settled`에 지움, 첨부는 정산에서 삭제 | 🟡 | 기록을 `read`에 시작해 `safe` 종료까지 유지, 세대로 범위 제한, 파일은 기록이 보유 | 이 PR | 리뷰 지적 11건 RED → GREEN | 2026-12-04 |
| R6-6 | 리뷰 R2 (astra, 2026-12-04) | 확정의 근거 · 파일 · 정리 | 확정은 실행기의 건강한 모델 턴(`onTurnCompleted`)으로만, 질문으로 끝난 턴 포함, 호스트 명령의 `safe`는 제외. `completed` 뒤 파일 유지. 세션 삭제 시 기록 정리. 되돌림 쓰기 실패 시 기록 유지. 읽음 세대 = push한 런 | 2차 구현은 디스패처 `safe`로 확정, `completed`에서 파일 삭제, 삭제 시 누수, 실패한 되돌림이 기록 소모, 빠른 read 신호가 현재 슬롯 세대를 씀 | 🟡 | 위 다섯 가지 | 이 PR | 리뷰 지적 6건 RED → GREEN | 2026-12-04 |
| R6-7 | 리뷰 R2 P1-2 · R3 P1 | 재시작 뒤 세션 버림 | 읽음 기록이 재시작을 넘어 남아, 429 대기 중 재시작 → resume 실패 → 세션 버림에서도 행이 되돌아온다 | 기록이 메모리에만 있었다(재시작 전에 되돌리던 이전 코드 대비 퇴행) | 🟡 | `FollowupReadRecordStore`(원자적 JSON) + 부팅 복원 | 이 PR | 재시작 시험 RED → GREEN | 2026-12-04 |
| R6-9 | 리뷰 R3 (astra, 2026-12-04) | 확정의 근거 · 되돌림 실패 · 취소 경쟁 · 삭제 순서 | 결과 없는 스트림과 성공 모양의 비정상 결과는 확정하지 않는다. 실패한 되돌림은 다음 건강한 턴이 다시 되돌린다. `already-dequeued` Cancel도 기록한다. 삭제는 큐 취소가 성공한 뒤에만 기록을 버린다 | 오류 없음 = 건강으로 봄, 실패한 되돌림을 확정으로 지움, Cancel 경로는 기록 없음, 삭제가 취소보다 먼저 | 🟡 | 공용 `isHealthyTurnResult` + `resultHealthy`, `pendingReopen`, Cancel 경로 기록, 삭제 순서 | 이 PR | 지적 7건 RED → GREEN | 2026-12-04 |
| R6-11 | 리뷰 R4 (astra, 2026-12-04) | 쓰기 순서 · 첨부 수명 | 기록이 큐보다 먼저 디스크에, 세션 버림 알림이 세션 id 삭제보다 먼저, 첨부 경로가 기록에 | 큐 → 기록 순, 삭제 → 알림 순, 첨부는 메모리 참조뿐 | 🟡 | 순서 뒤집기 + 기록에 `files` | 이 PR | 지적 3건 RED → GREEN | 2026-12-04 |
| R6-12 | 리뷰 R5 (astra, origin/main 대비) | held 결과 뒤 읽음 · `/new` · 기록 쓰기 실패 | 자기 런이 버린 읽음은 나중 런만 확정, 다른 transcript의 버림은 되돌리지 않음, 기록이 디스크에 없으면 예전 되돌림 | 같은 세대의 건강한 끝이 확정, 버림이 세션 키로만 되돌림, 기록 쓰기 실패가 로그뿐 | 🟡 | `confirmAfter` · `sdkSessionId` · `durable` | 이 PR | 지적 3건 + 회귀 1건 RED → GREEN | 2026-12-04 |
| R6-10 | 리뷰 R4 P1·P2 | 한 번의 쓰기 · 부팅 판정 행 | 읽음 표시를 큐 행 위에 두어 소비와 표시가 한 커밋이 되고, 부팅이 "재시작 전에 읽힘"으로 닫은 행도 세션 버림 때 되돌아온다 | 기록이 별도 파일, 부팅 판정 행은 `consumed`가 아니라 되돌릴 수 없다(이전 코드와 같음) | 🚪 | 큐 행에 표시 필드 + `FollowupSnapshot` Lean 모델 갱신 | #1617 | — | 2026-12-04 |
| R6-8 | 리뷰 R2 P2-6 | 게이트와 push 사이 | 첨부 다운로드 중 생긴 사람이 풀 정지도 push 직전에 본다 | 게이트 확인 → 다운로드(await) → push. 이 변경 전부터 있던 경쟁 | 🚪 | `dispatcher.steer` 안에서 동기 재확인 | #1617 | — | 2026-12-04 |
| R6-4 | R6-1~3 | dev 실측 | dev 배포 뒤 S9·S11을 실제 스레드에서 관측(로그 `item-consumed` 뒤 429 → 행 `resolved`, 재전달 없음) | — | 🚪 | 풀 429를 일부러 만들 수 없다 — 다음 자연 발생을 로그로 대조 | 머지 후 | — | 2026-12-04 |

열린 결정(기록만): 항목 없는 정지 중 사람이 새 메시지를 유휴 스레드에 보내면 A26으로 바로 실행되고, 읽히지 않은 채 되돌아간 행은 그 뒤에 선다(#911 · A42). 읽힌 행은 R6-1로 더는 줄에 서지 않으므로 이번 사고의 순서 역전은 사라진다. 읽히지 않은 행의 순서는 바꾸지 않았다.
