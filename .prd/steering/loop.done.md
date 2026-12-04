# steering — done (append-only)

Loop: ./loop.md · Each round close appends one block at the bottom; nothing above it ever changes (`loop-lint.py` C2 compares against git). Rows here are snapshots. A later pass is a `re-verified` line in a loop.md round section; a regression reopens as a new loop.md row with Source `regression:<ID>`.

## R0–R5 — closed 2026-12-04 (first split of the legacy single-file driver)

- measured: R3/R3b live PASS 5/5 (2026-09-18), R4 read receipt (2026-11-10, PR #1178), R5 arrival-time handling + chat chips (2026-11-12, PR #1227) · result: shipped · closed rows: all rounds below (the legacy file had no ID/Status table) · commit/PR: #218 #221 #224 #230 #235 #1178 #1227

### Round section (as it was in loop.md)

## 라운드 0 — 리서치·스펙 (완료 2026-09-17)
- Explore 추적: 현재 경로 전부 턴 중단 또는 턴 종료 대기, 스트리밍 입력 미사용(06 §1).
- Librarian: 스트리밍 입력 모드가 유일한 정식 통로, `interrupt()`/`still_queued`/`cancel_async_message`/`command_lifecycle` 표면 정리(06 §2). 미문서 `priority` 배제.

## 라운드 1 — 계획 (유저 결정 D1–D3 후 착수)

| WU | 스코프 | 파일 소유 | RED 시나리오 |
|---|---|---|---|
| WU1 adapter | `query({prompt: AsyncIterable})`로 전환, Query 핸들 보관, 입력 채널 push/close, `interrupt()` + AbortController 폴백, `user_message_uuids`/`command_lifecycle` 이벤트 노출 | `src/claude-handler.ts`, `src/agent-runtime/claude-code/build-stream-options.ts`, `src/agent-session/v1-query-adapter.ts` + 테스트 | 채널에 push한 uuid가 turn 프레임에서 관측됨; interrupt 후 still_queued 반환 |
| WU2 queue+dispatcher | 상태 `steered` 추가, `steer()`/`markConsumed()`/`unsteer()`; claimNext는 steered 제외; Send now가 interrupt 경유 | `packages/slack/src/followup-queue*.ts`, `followup-dispatcher.ts` + 테스트 | 상태 전이 CAS, 재시작 시 steered→paused |
| WU3 processor | `user_message_uuids`/`command_lifecycle` 관측 → consumed 통지 | `packages/slack/src/stream-processor.ts`, `pipeline/stream-executor.ts` + 테스트 | uuid 매칭 1회, 중복 무시 |
| WU4 host | ingress: queued 즉시 auto-steer 호출(정책 D1/D2), `message_changed` → Edit, Cancel의 steered 분기(`cancel_async_message`) | `src/slack-handler.ts`, `src/slack/event-router` 연동, `followup-actions.ts` + 테스트 | S1·S2·S5 호스트 레벨 |
| WU5 surface | `steered` 표시 문구, 최하단 패널(별도 브랜치 `feat/queue-panel-tail` 합류) | `thread-surface.ts`, `followup-queue-blocks.ts` | S6 |

## 라운드 1 — 실행 기록 (2026-09-17, 브랜치 `feat/queue-auto-steer`)

| WU | 커밋 | 게이트 | 계약 대비 편차 |
|---|---|---|---|
| WU1 adapter (+ 소비 정산) | 7cf18869, d4122e22 | 18 files / 185 tests, tsc 0 | SDK 0.3.251엔 `user_message_uuids`·`command_lifecycle` 프레임 없음 → `result.queued_turn_count` + `interrupt()` 영수증으로 정산(06 §6-6). `interrupt()` 인자 없음 → 생존 uuid는 `cancelAsyncMessage`로 회수 시도 후 `discarded`. |
| WU2 queue+dispatcher | 39e3f4f4 | 3 files / 219 tests | `sendNow`는 steered 항목을 먼저 unsteer(CAS) 후 reserve. `item-consumed` notice 추가. |
| WU3 processor | b213ca00 | 12 tests | `onSteerLifecycle`은 side-band(플러시 없음), 예외는 processor에서 흡수. `sessionKey`를 `streamAgentEvents` 6번째 인자로 전달. |
| WU4 host | e7f66d90 | 4 files / 242 tests; 전체 10704 passed | **Send now의 interrupt는 AbortController(자식 프로세스 kill) 유지** — push된 사본이 이중 실행될 수 없게 하는 가장 단순한 보장. 06 §6-4의 `query.interrupt()` 전환은 R1 실측 후 재검토. 첨부는 `processFiles`+`formatFilePrompt` 경로 텍스트(base64 아님). 편집 알림은 항목당 1회. |
| WU5 surface | (진행 중) | — | `steered` 라벨 `전달됨 · 모델이 다음 툴 호출에서 읽음`, 메뉴 [Send now, Cancel], 헤더 breakdown `전달 N`. 최하단 컴팩트 패널은 PR #224(3b0ebd99)로 main 합류. |

## 라운드 2 — 외부 리뷰 반영 (2026-09-17, trinity-fallback2/opus ×5, gpt-6-astra 429)

| 단위 | 리뷰 판정 → 수정 커밋 | 닫힌 결함(요지) |
|---|---|---|
| A adapter | REQUEST CHANGES(5) → a0b492d5, 58785234, 25a65fed; 재리뷰 6/7 CLOSED + M6 닫음 | `interrupt({cancelQueued:true})`는 런타임이 지원(타입만 누락) → `interrupt_cancel_queued_v1` 광고 시 사용; `queued_turn_count`를 카운트 권위로(미계상분은 discarded); 0/absent=consumed는 healthy success 결과에서만, 그리고 health 게이트가 count 분기보다 먼저; 채널 `seal()` 후 스냅샷; 정산 2초 바운드; 정산 1회; 파생 세션키 폴백 삭제; 러너 계약에 `sessionKey`. |
| B queue | REQUEST CHANGES(3) → 82225ccf; 재리뷰 패키지 층 CLOSED | Send now 실패 경로(reserve 거부·interrupt 실패)에서 같은 uuid로 re-steer(`restoreSteer`), stop은 steered→`uncertain`(재시작은 paused+메모), 예약 중 steer는 `busy` 거부, `unsteerAll` sweep, 스토어 불변식(steered⇒uuid, 유일, 비어있지 않음). |
| C pipeline | REQUEST CHANGES(2) → D·A 수정에 흡수 | 정산 키 방향(세션키 우선, not-found면 슬롯키), 러너 계약 `sessionKey`, refresh 비동기화. |
| D host | REQUEST CHANGES(4+1) → 58785234, 4afe4e46 | 컨트롤 명령·`%`지시문은 스티어 금지(큐 경유 re-route), 스티어는 Send now interrupt 정책(owner/initiator) 통과 시만, 모든 settled 턴에서 steered 잔여 sweep(양 버킷, idle 가드), cancel tri-state(withdrawn/already-dequeued/unreachable→큐 복귀), 정산 키 폴백, 정직한 영수증, 임시파일 전 경로 정리, 편집 알림 문구·eviction, Send now 복원 시 첨부 보존. |
| E surface | approve → 0d9977a5(후속) | 표시 순서 컴파일타임 exhaustive, 컴팩트 미리보기 강조문자 중화(상태 라벨 스푸핑 차단). |

리뷰가 반려한 항목: "옵션 1개 overflow는 Slack이 거부" — `blocks.validate` 실측 `{"ok":true}`.
잔여(SHOULD, PR 본문 명기): interrupt-failed 경로가 피해 턴의 종료와 겹치면 `not-found`→restore→sweep→재실행 창(좁음); 마이그레이션 중 소스 스레드에서 들어온 항목은 슬롯 버킷에 살아 같은 패스에서 드레인되지 않고 다음 턴을 기다림; Resume 시 `uncertain` 안내는 비동결 세션에서도 출력.

## 검증 (관측 기반)
- 로컬: 위 게이트 + SDK 스트리밍 입력 모의(uuid 프레임) 테스트.
- 실측: 2lab.ai Slack(dev 봇, 단독 인스턴스)에서 실제 스레드로 — 라운드 3 표 참조(2026-09-18). iq 워크스페이스는 Socket Mode 이벤트가 team-host hot-spare에 고정돼 검증 불가(2026-09-17 실측).

## gap matrix
| 갭 | 상태 |
|---|---|
| 툴 호출 사이 스티어링 | 구현(WU1–WU4). 실측 R3: 디스패처 턴 중 즉시 스티어링 성립; 첫 멘션 턴 결함(#233)은 PR #235로 수정, v0.2.1143 재실측 PASS(R3b) |
| Cancel | queued/paused/failed/uncertain = PR #224; steered 분기 = WU4. 실측 R3: 이미 소비된 항목 Cancel → "이미 모델에 전달되어 실행 중" ephemeral (already-dequeued) |
| Edit | 구현(WU4, `message_changed` → `editQueued`), 실측 S5 미완 |
| 최하단 컴팩트 패널 | main 합류(PR #224); 큐 섹션은 인라인 카드 + `queue` 명령으로 이전(#230) |
| 배포·실측 | 프리뷰 배포 완료(양 대상 v0.2.1143, run 35310146716). 실측 R3·R3b 완료 — 잔여 없음 |

## 라운드 3 — 실측 (2026-09-18 13:48–14:01 KST, 2lab.ai Slack `#workspace-soma-work`, Claude in Chrome)
Status: **shipped** — R3에서 4/5 성립 + 결함 1건(#233) → R3b에서 수정 후 5/5 성립.

| # | 절차 | 관측 | 판정 |
|---|---|---|---|
| R3-0 | 채널 루트에 멘션 없이 메시지 | 봇 로그 `MESSAGE event received` 후 무처리 (설계: 루트 메시지는 멘션/스레드만) | n/a |
| R3-1 (S1) | `@봇 … sleep 90` 턴 시작 → 04:52:43Z 스레드에 "체크1 붙여줘" | 인라인 카드 `1. … · queued` + Send now/Cancel. 봇 로그 `Follow-up not steered — reason: not-busy` (슬롯 키 = 루트 ts `…119.550479`, 큐 행 키 = 봇 스레드 `…132.140939`). 턴 종료(04:54:06Z) 직후 드레인 → `done 체크1`, 카드 삭제 | **FAIL(D1)** → #233 |
| R3-2 (S1') | 디스패처 턴(goal driver) 중 "sleep 75 … done2", "체크3 붙여줘" | 즉시 `item-steered`(04:57:10Z), 카드 `전달됨 · 모델이 다음 툴 호출에서 읽음`; 같은 턴 응답 `done2 체크1 체크3`; 정산 시 `item-consumed` ×2, 카드 2장 삭제 | PASS |
| R3-3 (S3) | 소비 직후 카드 Cancel 클릭 | ephemeral `취소하지 못했습니다 — 이미 모델에 전달되어 실행 중입니다` | PASS (already-dequeued) |
| R3-4 | `queue` 명령 | `대기 중인 메시지가 없습니다` | PASS |
| R3-5 | 어떤 시점에도 새 메시지가 freeze 배너/Resume로 막히는지 | 없음 | PASS |

증거: 봇 stdout 04:48–05:00Z 발췌(`Follow-up not steered`, `item-steered`, `item-consumed`, `Routing to handler QueueHandler`), Chrome 스크린샷 6장(세션 scratchpad). 부수 관측: Autogoal이 테스트 지시를 goal로 승격해 eval 루프가 돌았음 — 이 워크스트림 밖.

## 라운드 3b — #233 수정 후 재실측 (2026-09-18 14:38–14:41 KST, v0.2.1143 = PR #235 머지 3229521, 양 대상 배포)
| # | 절차 | 관측 | 판정 |
|---|---|---|---|
| R3b-1 (S1) | `@봇 … sleep 90` 새 세션 첫 턴(슬롯 = 루트 키 `…908.321219`, 마이그레이션 바인딩 로그) 중 스레드에 "체크A 붙여줘" | 봇 로그 `item-steered`(05:39:35Z, 행 키 = 스레드 `…923.402809`), 카드 `1. … · 전달됨 · 모델이 다음 툴 호출에서 읽음`; 같은 턴 응답 `done` + `체크A`; `item-consumed`(05:40:34Z) → 카드 삭제; `run-settled`는 루트 키(05:40:35Z) — 정산이 마이그레이션 양 버킷을 가로질러 성립 | PASS |

리시트: 코더 TDD(디스패처 2건 + 호스트 1건 RED→GREEN), 게이트 재실행 181/181 + lint clean, gpt6 이원 리뷰 merge-with-nits(주석 nit 반영), 배포 Verify `Restart verified` 양 대상 + `bot is running! [v0.2.1143 (3229521)]`.

## 라운드 4 — 읽음 영수증 (2026-11-10, dev 사고)
증상(대시보드 "다음 단계에 전달 대기 2"): ① 실행 중인 지시가 `보내는 중…`으로 25분 표시 ② `T4부터 진행 지금 당장`이 24분째 미전달 ③ 이미 읽힌 지시가 한 번 더 실행됨.

| # | 원인 | 수정 | 스펙 |
|---|---|---|---|
| R4-1 | CLI의 `command_lifecycle` `started`(턴 중 읽음)를 매퍼가 읽지 않았다(최상위 프레임 타입, `state` 필드). 읽힌 행이 턴 끝까지 `steered` → 턴이 끊기면 "큐로 복귀" → 이중 실행 | 매퍼가 프레임을 `read` 단계로 읽고, 호스트는 `read`에 행을 `consumed`로 닫는다. 같은 턴의 정산이 `discarded`면 되돌린다. 첨부 파일은 턴 종료까지 유지 | 06 §6.7 |
| R4-2 | 턴 실행 중 Retry/Resume이 행을 `queued`로만 돌려놓았다(드레인은 턴 종료까지 no-op) | 다시 줄 선 행을 실행 중 턴에 스티어 | 06 §6.8 |
| R4-3 | 대시보드가 실행 중인 턴의 행(`dispatched`)을 대기 목록에 `보내는 중…`으로 그렸다 | 모델에 닿은 `dispatched` 행은 목록에서 제외, 전달 시점에 패널 갱신 | 06 §6.9 |

실측(SDK 0.3.321 / CLI 2.1.321, haiku, `sleep 6` 중 push): push 3.1s → `queued` 3.1s → 툴 결과 7.9s → `started` 7.9s → `result` 10.8s. 수정 전에는 10.8s의 정산까지 아무 신호도 읽지 않았다.

리뷰 반영(PR #1178, 독립 리뷰 1회 + 자동 리뷰 7개 에이전트):
- 읽음 신호를 `started`와 분리(`read`) — 합성 API 오류 응답의 스탬프가 읽음으로 처리되지 않게.
- 정산 `discarded`가 `read`로 닫힌 행을 되돌린다 — 오류로 끝난 턴에서 메시지를 잃지 않게.
- 스윕의 `unsteerAll`을 첫 await 앞으로 — 그 사이 시작한 턴의 메시지가 큐로 되돌아가지 않게.
- Retry/Resume 전달에 디스패치 검사 + 도착 순서 병합.
- 2차 자동 리뷰(P2 4건): 대기 줄 정렬을 전순서로(사라진 행이 끼면 순서가 뒤집히던 비추이적 비교 제거), 읽음 기록(첨부 복사)이 끝난 뒤에만 파일 삭제, 교체된 턴 간 파일 소유·입력이 열리기 전 Retry 테스트 추가.

## 라운드 5 — 도착 시점 처리 + 채팅창 표시 (2026-11-12, dev 사고)
증상: 대시보드에서 `지금 보내기`를 눌렀는데 첫 반응까지 약 90초. 대기열은 `보내는 중…`에서 멈춰 보였고 채팅창에는 아무 표시가 없었다.

타임라인(KST, 봇 stdout + SDK transcript):
| 시각 | 사건 |
|---|---|
| 18:09:50 | CLI가 앞 턴의 `result`를 보냄. 호스트는 그 프레임을 아직 처리하지 못함(스트림 소비가 12~14초 지연) |
| 18:10:02 | 새 메시지를 스티어. CLI는 이미 유휴라 곧바로 새 턴으로 실행 |
| 18:10:11 | 행은 여전히 `steered`(읽음 프레임이 소비 대기열 뒤에 있음). `지금 보내기` → 그 메시지를 처리하던 턴을 중단 |
| 18:10:24 | 중단된 턴 정리 끝(13.4초) |
| 18:10:33 | 새 턴 준비 끝(8.9초). 이후 CLI 재기동 + resume 약 20초 |
| 18:11:41 | 모델의 첫 출력 |

| # | 원인 | 수정 | 스펙 |
|---|---|---|---|
| R5-1 | 읽음(`command_lifecycle` `started`)이 화면 갱신용 Slack 호출 뒤에서 기다렸다 | 프레임 도착 시점에 읽음 처리(`SteerSignals.read`) | 06 §6.10 |
| R5-2 | CLI가 턴을 끝낸 뒤·호스트가 그 `result`를 처리하기 전에 넣은 메시지가 새 턴을 열고, 호스트가 그 턴을 끊었다 | `result` 도착~처리 사이에는 스티어 거절, 턴이 이어지면 다시 전달 | 06 §6.10 |
| R5-3 | 채팅창이 보낸 메시지와 그 상태를 보여 주지 않았다 | 대기열의 메시지를 채팅창 턴으로 + 상태 칩, 기록된 턴에 `반영됨` | 06 §6.11 |

`지금 보내기` 자체의 동작은 그대로다: 실행 중 턴을 중단(CLI 프로세스 종료)하고, 정리가 끝나면 새 프로세스로 같은 세션을 resume해 그 메시지를 제 턴으로 실행한다. 같은 프로세스 안에서 끊는 SDK `interrupt()`는 쓰지 않는다(이유는 `src/slack-handler.ts`의 Send now 주석).

남은 것(별도 이슈): 스트림 소비가 Slack 호출을 기다리는 구조 자체, `지금 보내기`의 프로세스 재기동 비용.

## R6 — closed 2026-12-04

- measured 9✅ 3🚪 · result: shipped — 읽힌 스티어는 실패한 턴 뒤에도 다시 줄에 서지 않고, 항목 없는 오류 정지는 스티어를 막지 않는다 · closed rows: R6-1, R6-2, R6-3, R6-5, R6-6, R6-7, R6-9, R6-11, R6-12 · commit/PR: #1615 (`02f94a336`) · 열린 채 R7로: R6-4(dev 자연 발생 실측) · R6-8 · R6-10(#1617)

### Closed rows

| ID | Source | Universe Item | Observable Acceptance | AS-IS Evidence | Status | Gap | Dispatch | Verification Evidence | Last Measured |
|---|---|---|---|---|---|---|---|---|---|
| R6-1 | SSOT 2026-12-04 · 06 §6.12 | 읽힌 스티어 + 실패한 턴 | `read` 뒤 `discarded` → 행 `resolved(consumed)` 유지, 드레인 0회 | `settleSteeredFollowup` → `reopenConsumed`; 행 `#6` 12:05:47 재전달 | ✅ | 되돌림 제거 | #1615 | PR #1615 머지 `02f94a336` · CI quality-gates 27,577 통과(run 47274448291) · dev 0.3.186 배포(Deploy run 47278009495, Verify ✅) | 2026-12-04 |
| R6-2 | 06 §6.12 예외 | 읽힌 스티어 + 세션 버림 | 같은 런의 오류 처리가 SDK 세션을 버리면 그 행만 `queued`(원래 seq) | 지금은 R6-1의 되돌림이 이 경우도 덮음 | ✅ | 세션 버림 신호 → 되돌림 | #1615 | PR #1615 머지 `02f94a336` · CI quality-gates 27,577 통과(run 47274448291) · dev 0.3.186 배포(Deploy run 47278009495, Verify ✅) | 2026-12-04 |
| R6-3 | SSOT 2026-12-04 · 06 §6.13 | 항목 없는 오류 정지 + 실행 중 런 | 새 메시지 스티어, Retry/Resume 행 전달, hold 해제, 안내 없음 | `continueStoredFollowup` `halted ? 'queued'` + "⏸️ 자동 실행이 중단된 상태" | ✅ | 스티어 게이트를 사람이 풀 정지로 좁힘 | #1615 | PR #1615 머지 `02f94a336` · CI quality-gates 27,577 통과(run 47274448291) · dev 0.3.186 배포(Deploy run 47278009495, Verify ✅) | 2026-12-04 |
| R6-5 | 리뷰 R1 (astra, 2026-12-04) | 읽음 기록의 수명 | 세션 버림이 `discarded` 없이 와도(정산 없음 · `completed` 뒤 실행기 실패), Send now의 새 런 시작 뒤에 와도, 실패한 런 뒤 재시도가 버려도 행이 `queued`로 돌아온다. 확정 전 읽음의 첨부는 남는다. 마이그레이션 슬롯의 정지도 스티어 게이트가 본다 | 1차 구현은 `discarded`에만 기록, `run-started`/`run-settled`에 지움, 첨부는 정산에서 삭제 | ✅ | 기록을 `read`에 시작해 `safe` 종료까지 유지, 세대로 범위 제한, 파일은 기록이 보유 | #1615 | 리뷰 지적 11건 RED → GREEN · PR #1615 머지 `02f94a336` · CI quality-gates 27,577 통과(run 47274448291) · dev 0.3.186 배포(Deploy run 47278009495, Verify ✅) | 2026-12-04 |
| R6-6 | 리뷰 R2 (astra, 2026-12-04) | 확정의 근거 · 파일 · 정리 | 확정은 실행기의 건강한 모델 턴(`onTurnCompleted`)으로만, 질문으로 끝난 턴 포함, 호스트 명령의 `safe`는 제외. `completed` 뒤 파일 유지. 세션 삭제 시 기록 정리. 되돌림 쓰기 실패 시 기록 유지. 읽음 세대 = push한 런 | 2차 구현은 디스패처 `safe`로 확정, `completed`에서 파일 삭제, 삭제 시 누수, 실패한 되돌림이 기록 소모, 빠른 read 신호가 현재 슬롯 세대를 씀 | ✅ | 위 다섯 가지 | #1615 | 리뷰 지적 6건 RED → GREEN · PR #1615 머지 `02f94a336` · CI quality-gates 27,577 통과(run 47274448291) · dev 0.3.186 배포(Deploy run 47278009495, Verify ✅) | 2026-12-04 |
| R6-7 | 리뷰 R2 P1-2 · R3 P1 | 재시작 뒤 세션 버림 | 읽음 기록이 재시작을 넘어 남아, 429 대기 중 재시작 → resume 실패 → 세션 버림에서도 행이 되돌아온다 | 기록이 메모리에만 있었다(재시작 전에 되돌리던 이전 코드 대비 퇴행) | ✅ | `FollowupReadRecordStore`(원자적 JSON) + 부팅 복원 | #1615 | 재시작 시험 RED → GREEN · PR #1615 머지 `02f94a336` · CI quality-gates 27,577 통과(run 47274448291) · dev 0.3.186 배포(Deploy run 47278009495, Verify ✅) | 2026-12-04 |
| R6-9 | 리뷰 R3 (astra, 2026-12-04) | 확정의 근거 · 되돌림 실패 · 취소 경쟁 · 삭제 순서 | 결과 없는 스트림과 성공 모양의 비정상 결과는 확정하지 않는다. 실패한 되돌림은 다음 건강한 턴이 다시 되돌린다. `already-dequeued` Cancel도 기록한다. 삭제는 큐 취소가 성공한 뒤에만 기록을 버린다 | 오류 없음 = 건강으로 봄, 실패한 되돌림을 확정으로 지움, Cancel 경로는 기록 없음, 삭제가 취소보다 먼저 | ✅ | 공용 `isHealthyTurnResult` + `resultHealthy`, `pendingReopen`, Cancel 경로 기록, 삭제 순서 | #1615 | 지적 7건 RED → GREEN · PR #1615 머지 `02f94a336` · CI quality-gates 27,577 통과(run 47274448291) · dev 0.3.186 배포(Deploy run 47278009495, Verify ✅) | 2026-12-04 |
| R6-11 | 리뷰 R4 (astra, 2026-12-04) | 쓰기 순서 · 첨부 수명 | 기록이 큐보다 먼저 디스크에, 세션 버림 알림이 세션 id 삭제보다 먼저, 첨부 경로가 기록에 | 큐 → 기록 순, 삭제 → 알림 순, 첨부는 메모리 참조뿐 | ✅ | 순서 뒤집기 + 기록에 `files` | #1615 | 지적 3건 RED → GREEN · PR #1615 머지 `02f94a336` · CI quality-gates 27,577 통과(run 47274448291) · dev 0.3.186 배포(Deploy run 47278009495, Verify ✅) | 2026-12-04 |
| R6-12 | 리뷰 R5 (astra, origin/main 대비) | held 결과 뒤 읽음 · `/new` · 기록 쓰기 실패 | 자기 런이 버린 읽음은 나중 런만 확정, 다른 transcript의 버림은 되돌리지 않음, 기록이 디스크에 없으면 예전 되돌림 | 같은 세대의 건강한 끝이 확정, 버림이 세션 키로만 되돌림, 기록 쓰기 실패가 로그뿐 | ✅ | `confirmAfter` · `sdkSessionId` · `durable` | #1615 | 지적 3건 + 회귀 1건 RED → GREEN · PR #1615 머지 `02f94a336` · CI quality-gates 27,577 통과(run 47274448291) · dev 0.3.186 배포(Deploy run 47278009495, Verify ✅) | 2026-12-04 |

### Round section (as it was in loop.md)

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

## R7 (part) — R6-4 closed 2026-12-04

- measured 1✅ 2🚪 · result: 사고 조건을 dev와 같은 실 CLI로 재현해 수정 전 2회 · 수정 후 1회 전달을 확인 · closed rows: R6-4 · commit/PR: 이 행을 옮긴 PR(회귀 시험 2개) · 열린 채 R7에 남음: R6-8 · R6-10(#1617)

### Closed rows

| ID | Source | Universe Item | Observable Acceptance | AS-IS Evidence | Status | Gap | Dispatch | Verification Evidence | Last Measured |
|---|---|---|---|---|---|---|---|---|---|
| R6-4 | R6-1~3 | dev 실측 | 사고 조건(스티어 읽힘 → 풀 429 → 호스트 재시도)에서 모델이 그 메시지를 한 번만 받는다: 행 `resolved(consumed)` 유지, 재시도가 resume한 transcript에 1회, 드레인 0회 | — | ✅ | 풀 429는 dev에서 일부러 만들 수 없어 dev와 같은 CLI 2.1.321 · SDK 0.3.321을 429를 내는 로컬 Messages API 앞에 두고 재현 | 이 PR | 실 CLI 위 운영 `ClaudeHandler`: 호스트가 받는 신호 `read(M1)` → `settled discarded=[M1]` → `is_error` `api_error` 429, resume 요청에 M1 1회(`claude-handler.steer-read-429.real-cli.test.ts`). 그 신호로 같은 타임라인(다음 메시지도 429, 재시도 건강): 81500625a(수정 전) = 모델이 M1을 2회(스티어 1 + 새 턴 1, 행 `queued` "읽은 턴이 정상 종료되지 않아 큐로 되돌림"), 02f94a336 = 1회 · 행 `resolved(consumed)` (`slack-handler.followup.test.ts` RED → GREEN). dev 0.3.186: 배포 뒤 자연 발생 0건 — 다음 발생은 `re-verified` 줄로 | 2026-12-04 |

### Round section (as it was in loop.md)

## 라운드 7 — 배포 뒤 실측 · 넘긴 잔여 (2026-12-04~)

R6은 #1615(`02f94a336`)로 닫혔고 dev 0.3.186에 배포됐다(`loop.done.md` R6). R6-4는 실 CLI 재현으로 닫았다(아래 행). 남은 것: #1617로 넘긴 R6-8 · R6-10. 사고 조건은 배포 전 로그(2026-12-03 05:32~)에서 `item-consumed` 1회뿐이라 기다리지 않고 다음 자연 발생에 대조한다.

대조 명령(dev 호스트): `grep -n "item-consumed\|Read follow-up stays read\|Read follow-up returned to the queue\|Read follow-up record" logs/stdout.log` → 같은 세션 키에서 `item-consumed` 뒤 429면 `Read follow-up stays read`가 찍히고 그 행의 두 번째 드레인이 없어야 한다. 기록 파일 `data/followup-read-unconfirmed.json`.

| ID | Source | Universe Item | Observable Acceptance | AS-IS Evidence | Status | Gap | Dispatch | Verification Evidence | Last Measured |
|---|---|---|---|---|---|---|---|---|---|
| R6-10 | 리뷰 R4 P1·P2 | 한 번의 쓰기 · 부팅 판정 행 | 읽음 표시를 큐 행 위에 두어 소비와 표시가 한 커밋이 되고, 부팅이 "재시작 전에 읽힘"으로 닫은 행도 세션 버림 때 되돌아온다 | 기록이 별도 파일, 부팅 판정 행은 `consumed`가 아니라 되돌릴 수 없다(이전 코드와 같음) | 🚪 | 큐 행에 표시 필드 + `FollowupSnapshot` Lean 모델 갱신 | #1617 | — | 2026-12-04 |
| R6-8 | 리뷰 R2 P2-6 | 게이트와 push 사이 | 첨부 다운로드 중 생긴 사람이 풀 정지도 push 직전에 본다 | 게이트 확인 → 다운로드(await) → push. 이 변경 전부터 있던 경쟁 | 🚪 | `dispatcher.steer` 안에서 동기 재확인 | #1617 | — | 2026-12-04 |
| R6-4 | R6-1~3 | dev 실측 | 사고 조건(스티어 읽힘 → 풀 429 → 호스트 재시도)에서 모델이 그 메시지를 한 번만 받는다: 행 `resolved(consumed)` 유지, 재시도가 resume한 transcript에 1회, 드레인 0회 | — | ✅ | 풀 429는 dev에서 일부러 만들 수 없어 dev와 같은 CLI 2.1.321 · SDK 0.3.321을 429를 내는 로컬 Messages API 앞에 두고 재현 | 이 PR | 실 CLI 위 운영 `ClaudeHandler`: 호스트가 받는 신호 `read(M1)` → `settled discarded=[M1]` → `is_error` `api_error` 429, resume 요청에 M1 1회(`claude-handler.steer-read-429.real-cli.test.ts`). 그 신호로 같은 타임라인(다음 메시지도 429, 재시도 건강): 81500625a(수정 전) = 모델이 M1을 2회(스티어 1 + 새 턴 1, 행 `queued` "읽은 턴이 정상 종료되지 않아 큐로 되돌림"), 02f94a336 = 1회 · 행 `resolved(consumed)` (`slack-handler.followup.test.ts` RED → GREEN). dev 0.3.186: 배포 뒤 자연 발생 0건 — 다음 발생은 `re-verified` 줄로 | 2026-12-04 |

열린 결정(기록만): 항목 없는 정지 중 사람이 새 메시지를 유휴 스레드에 보내면 A26으로 바로 실행되고, 읽히지 않은 채 되돌아간 행은 그 뒤에 선다(#911 · A42). 읽힌 행은 R6-1로 더는 줄에 서지 않으므로 이번 사고의 순서 역전은 사라진다. 읽히지 않은 행의 순서는 바꾸지 않았다.
