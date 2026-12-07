# 06 — 유저 메시지 스티어링 + 스레드 출력 모델 (spec)

Status: **in-progress** (2026-09-17, D1–D3 유저 확정) · 기준 커밋 main `5be9ad98` · 유저 원문 = [`steering/ssot.md`](steering/ssot.md)
근거 라벨: [CODE]=이 커밋의 file:line · [SDK]=`@anthropic-ai/claude-agent-sdk` 0.3.251 `sdk.d.ts` · [DOC]=공식 문서 · [LIVE]=2026-09-17 실측

## 0. 한 줄 정의

> 턴이 도는 동안 유저가 친 메시지는 큐에 들어가고, **모델을 끊지 않은 채 다음 툴 호출 경계에서 함께 전달**된다(자동 스티어링). `Send now`만이 현재 동작을 중지하고 즉시 보낸다. 큐는 스레드 맨 아래 패널에서 항상 보이고, 항목은 Edit/Cancel로 고칠 수 있다.

## 1. 문제 — 지금 무엇이 어떻게 되어 있나

### 1.1 스레드 출력 모델: 예전 vs 지금 (유저 질문 "정확히 어떻게 변경했음?")

| 표면 | PR #218 이전 (v0.2.1132) | 지금 (v0.2.1133, main 5be9ad98) | 근거 |
|---|---|---|---|
| 스레드 루트 패널 | 헤더(제목·모델·ctx)·상태·타이머·중지/세션종료 버튼. 단일 라이터 메시지 | 같은 패널에 **Queue 섹션**(항목 + `Send now` 버튼)이 추가됨. 위치는 여전히 **루트**(스레드 맨 위) | [CODE] `packages/slack/src/thread-surface.ts:1510` `buildFollowupQueueBlocks` 호출 · [LIVE] 루트 메시지 블록 덤프: section "Queue" / "1. 1234"+button / "2. 5678"+button |
| 턴 본문(B1 스트림) | `chat.startStream` 텍스트 스트림 1개/턴, 툴 이벤트는 별도 메시지 | 동일. 단, 스트림을 `task_display_mode:'plan'`으로 열고 TodoWrite를 **네이티브 task/plan 청크**로 append. 결과는 완료 메시지 안의 `plan` 블록(접힌 토글) | [CODE] `turn-surface.ts:537` startArgs, `:1596` sendTaskChunks · [LIVE] 완료 메시지에 `plan` 블록 "Tasks (5)", iq 웹 클라이언트에서 접힘→클릭 시 행 펼침 |
| 완료 카드(B5) | 스트림과 **별도 메시지**로 결과 카드 + 피드백 행 + 삭제 버튼 | **같은 스트림 메시지에 append**(`stopStream` `blocks`) — 답변 보존, 삭제 버튼 없음, 피드백 ack는 본인 전용 | [CODE] `turn-surface.ts` `closeStreamWithCompletion` · 유저 결정 2026-09-15 "답변 보존 방식" |
| 후속 메시지 | 실행 중 도착 → 즉시 abort(`supersede`) 후 새 턴 (조용히) 또는 `!prompt`로 abort-후-계속 | 실행 중 도착 → **큐에 저장**(📥) + 안내 1줄, 턴 종료 후 FIFO 드레인. `!prompt` = `Send now` 트랜잭션 | [CODE] 표 §1.2 |
| 중단 표시 | 없음(턴이 그냥 끊김) | `user-interrupted`면 부분 텍스트 flush + 헤더 "사용자 요청으로 중단" | [CODE] `stream-processor.ts:1752`, `stream-executor.ts:2553` |

### 1.2 스티어링 경로 — 무엇이 턴을 끊는가 (Explore 추적 2026-09-17, [CODE])

| 경로 | 턴 중단? | 부분 출력 보존? | 같은 SDK 세션? | 메시지 durable? |
|---|---|---|---|---|
| 예전 `!{prompt}` (`src/slack-handler.ts:961-994`) | **예** — `abortSession` 기본 `user-stop` | 아니오 | 예(`resume`로 새 프로세스) | 아니오(메모리) |
| 예전 일반 메시지(`session-initializer.ts:1360-1401` `handleConcurrency`) | **예** — `supersede` | 아니오 | 예 | 아니오 |
| 지금 큐 park(`enqueueFollowup`, `:2420-2508`) | 아니오 | — | — | **예**(디스크 선행) |
| 지금 `!prompt`/`Send now` → `sendNow`(`followup-dispatcher.ts:449-603`) | **예** — `user-interrupted`, 예약 후 abort, teardown 대기 | **예** | 예 | 예 |
| 지금 턴 종료 드레인(`v1-query-adapter.ts:174-241`) | 아니오(경계에서만) | — | 예 | 예 |

**결론: 오늘은 "턴을 끊지 않고 끼워 넣는" 경로가 존재하지 않는다.** 모든 경로가 (a) 끊거나 (b) 턴이 끝날 때까지 기다린다.

### 1.3 왜 없나 — SDK 사용 방식 [CODE][SDK]

- `query({ prompt })`의 `prompt`가 두 호출 지점 모두 **문자열**(`src/claude-handler.ts:969`, `src/agent-runtime/claude-code-runner.ts:67`). SDK 시그니처는 `string | AsyncIterable<SDKUserMessage>`(`sdk.d.ts:1928` 계열).
- `Query` 핸들을 변수에 담지 않아 `interrupt()`·`streamInput()` 등 제어 요청이 도달 불가. 모든 "중단"은 `AbortController.abort()` = 자식 프로세스 kill.
- 턴마다 새 프로세스를 `options.resume = sessionId`로 띄운다(`build-stream-options.ts:508-510`). 살아 있는 연결이 없으니 끼워 넣을 곳이 없다.
- 툴 호출 사이 훅은 `PreToolUse`만 등록(`build-stream-options.ts:255`). 훅 출력(`additionalContext`)은 모델용 문맥이지 **유저 턴이 아니다** — 스티어링 대체재가 아니다.

## 2. 리서치 — SDK가 툴 호출 사이 유저 입력을 받는 지점 [DOC][SDK]

| 메커니즘 | 전달 경계 | 끊나 | 근거 |
|---|---|---|---|
| **스트리밍 입력**: `prompt: AsyncIterable<SDKUserMessage>`로 열고 턴 중에 메시지를 yield | "툴 호출이 진행 중이면 **그 툴 호출들이 끝나는 즉시, 같은 턴 안에서** 모델에 전달. 턴이 끝났는데 남아 있으면 가장 오래된 것 하나가 다음 턴" | 아니오 | [DOC] code.claude.com/docs/en/interactive-mode#queue-messages-while-claude-works (CLI 문서; SDK 스트리밍 입력은 같은 엔진·같은 큐). SDK CHANGELOG 0.3.259/0.3.265: `user_message_uuids` "picked up mid-turn" |
| `query.interrupt()` | 즉시 중단(툴 호출 안 기다림). 결과에 `terminal_reason: aborted_*`, 잘린 메시지 `aborted:true`. **큐에 남은 메시지는 살아서 다음에 실행**(`still_queued`); `cancel_queued:true`면 함께 취소 | **예** | [SDK] `sdk.d.ts:2529-2536`, `:3926-3946` |
| `SDKUserMessage.shouldQuery:false` | 턴을 유발하지 않고 transcript에 append, 다음 질의에 병합 | 아니오 | [SDK] `sdk.d.ts:5175-5177` |
| `SDKUserMessage.priority: 'now'\|'next'\|'later'` | **미문서** — 어디에도 설명 없음 | 불명 | [SDK] `sdk.d.ts:5170` |
| `cancel_async_message` 제어 요청 | 큐의 메시지를 uuid로 실행 전 취소(dequeue 후엔 no-op) | 아니오 | [SDK] `sdk.d.ts:3439`; public `Query` 인터페이스엔 없음(`sdk.mjs`에만) |
| `command_lifecycle` 프레임 / `queued_turn_count` | 큐 관측(queued/started/completed/cancelled) | — | [SDK] `sdk.d.ts:4793`; CHANGELOG 0.3.206/0.3.243 |
| `PostToolBatch`/`PostToolUse` 훅 `additionalContext` | 툴 결과에 붙는 모델용 문맥 | 아니오 | [SDK] `sdk.d.ts:2372-2382, 2421-2430` — 유저 턴 아님, 큐/uuid 없음 |

**결론: "툴 호출 사이 자연스러운 스티어링"의 정식 통로는 스트리밍 입력 모드 하나다.** 훅은 대체재가 아니고, `priority`는 미문서라 계약에 쓰지 않는다.

버전 주의: `package.json`은 `^0.2.111`, lock은 **0.3.251**(CI 핀 테스트가 0.3.251 요구). 0.2.111에는 `still_queued`·`command_lifecycle`·`aborted:true`·`PostToolBatch`가 없다. 이 스펙은 **0.3.251 이상**을 전제한다.

미확인(스펙에서 "추정" 경계): ① 헤드리스 세션에서 도착 메시지가 진행 중 MCP 툴 호출을 끊는지(claude-code 2.1.246 노트가 시사, 문서는 "끊지 않음") ② 병렬 툴 배치의 경계가 배치 단위인지 개별 호출인지 ③ mid-turn 유저 메시지가 모델에 어떤 래퍼로 보이는지. → 구현 R1에서 실측 리시트로 확정한다.

## 3. 목표 계약 (유저 원문 4항 승계)

### 3.1 메시지 큐
- 첫 명령 이후, 턴 종료 전에 같은 스레드에서 도착한 **모든 일반 메시지**는 큐에 들어간다(디스크 선행 저장, 지금과 동일). 항목 = {seq, 원문, 작성자, 첨부, 상태}.
- 상태: `queued` → (`steered` → `consumed`) | `dispatched`(Send now 경로) | `paused` | `failed` | `uncertain` | `cancelled`. 기존 상태기계(05-architecture §5)에 **`steered`**(SDK 입력 채널로 전달됨, 모델이 아직 읽기 전) 하나를 추가한다.

### 3.2 자동 스티어링 (기본 동작)
- 큐에 들어간 `queued` 항목은 **자동으로** 현재 턴의 SDK 입력 채널에 밀어 넣는다(`SDKUserMessage`, uuid 스탬프). SDK가 다음 툴 호출 경계에서 모델에 전달한다. 모델은 끊기지 않는다.
- 전달 확인: 턴 프레임의 `user_message_uuids` 또는 `command_lifecycle started/completed`에 그 uuid가 보이면 `steered → consumed` → **큐에서 제거**(이력만 남김). 확인 전까지는 `steered`로 표시.
- 턴이 끝났는데 `steered`인 항목이 남으면(모델이 읽기 전 종료) → `queued`로 되돌리고 기존 FIFO 드레인 규칙 적용. 중복 전달 금지: uuid 기준 1회.
- 자동 스티어링 대상이 아닌 것: 컨트롤(`/`·`%` 명령, 승인 버튼 응답), 봇 합성 메시지. 첨부가 있는 메시지는 D2에 따라 대상이다.
- 전용 `/compact` 턴(`compactTurnActive`)에는 밀어 넣지 않는다(#891). 그 query는 압축의 `result`에서 끝나므로, 밀어 넣은 메시지는 CLI가 압축 뒤 시작했다가 query와 함께 잘리고 행은 `consumed`로 끝났다. `queued`로 두고 그 run 뒤 드레인에서 자기 턴으로 실행한다 — 세션 초기화가 압축 중 도착한 메시지를 stash하는 규칙과 같다.

### 3.3 Send now (명시적 중단)
- `Send now` / `!{prompt}` = 현재 동작을 **중지**하고 그 항목을 즉시 새 턴으로 실행. 부분 출력 보존·헤더 "사용자 요청으로 중단"은 지금 규칙 유지.
- 스트리밍 입력 모드에서는 `query.interrupt()`로 끊고, `still_queued`에 남은 uuid는 큐 상태(`steered`→`queued`)로 되돌린다. 프로세스 kill(AbortController)은 interrupt 실패·타임아웃(R1 실측값)에서만 폴백.
- 바로 `!`(빈 프롬프트) = 중지만.

### 3.4 Edit / Cancel
- **Cancel**: `queued`·`paused`·`failed`·`uncertain`은 즉시 `cancelled`. `steered`는 `cancel_async_message(uuid)` 시도 → 성공이면 `cancelled`, 이미 dequeue됐으면 "이미 전달됨"으로 거부(consumed로 전이). 실행 중(`dispatched`)은 거부 — 스레드 `!` 또는 대시보드 Stop으로 중지(패널 중지 버튼은 2026-10-27 삭제).
- **Edit**: 유저가 Slack에서 자기 큐 메시지를 **편집**(`message_changed` 이벤트)하면, 항목이 `queued`면 원문을 갱신(epoch bump). `steered`/`consumed`면 갱신 불가 → 안내 1줄. 별도 편집 UI는 만들지 않는다(Slack 편집이 곧 Edit).

### 3.5 표시 — 스레드 최하단 패널 (별도 워크스트림 `feat/queue-panel-tail`과 합류)
- 큐가 비어 있지 않거나 턴이 도는 동안, 결합 패널은 **스레드의 마지막 메시지**여야 한다(봇이 뒤에 무언가 올리면 삭제·재게시). 컴팩트: 항목당 1줄 `n. 원문 · 상태` + 우측 메뉴(Send now / Cancel / Retry / Resume).
- `steered` 항목은 상태에 "전달됨 · 모델이 다음 툴 호출에서 읽음"으로 표시하고 `consumed`가 되면 사라진다.

## 4. 인수 기준 (명령형: 실행 → 기대 관측치)

| # | 시나리오 | 기대 관측치 |
|---|---|---|
| S1 | 긴 작업(툴 호출 ≥3) 시작 → 도중에 일반 메시지 M 전송 | M이 📥로 큐에 들어가고 패널에 `queued`로 보인다 → 다음 툴 호출 경계 후 패널에서 사라지고, 같은 턴의 후속 출력에 M의 내용이 반영된다. 스트림 메시지는 **하나**(새 턴 없음), 헤더에 중단 표시 없음 |
| S2 | S1에서 M 전송 직후(모델이 읽기 전) Cancel | 항목 `cancelled`, 모델 출력에 M 미반영, 턴은 계속 |
| S3 | S1에서 M이 `steered`인데 턴이 먼저 종료 | M이 `queued`로 돌아와 기존 드레인으로 새 턴에서 실행(1회만) |
| S4 | 실행 중 `Send now` | 현재 스트림에 부분 텍스트 + "사용자 요청으로 중단", 그 항목이 새 턴으로 즉시 실행, 다른 `queued` 항목은 남아 있음 |
| S5 | `queued` 항목의 Slack 메시지를 편집 | 패널 원문이 갱신됨; `steered` 항목 편집은 안내 1줄 + 미반영 |
| S6 | 턴 진행 중 봇이 스레드에 새 메시지 게시 | 패널이 삭제·재게시되어 스레드 마지막에 위치(3초 내), 패널 메시지 수는 항상 1 |
| S7 | 프로세스 재시작(큐에 `steered` 1건) | 복원 후 `paused`(자동 실행 금지), Resume 가능 — 05 §5 A16 규칙 |
| S9 | S1에서 M을 모델이 읽은 직후(`read`) 턴이 API 오류(429)로 끝남 | M은 `resolved(consumed)`로 남고 대기열에 다시 서지 않는다. 다음 턴(재시도 · 다음 메시지)이 transcript로 M을 이어받고, 드레인이 M을 다시 보내지 않는다(§6.12) |
| S10 | S9에서 호스트가 그 오류로 SDK 세션을 버림(문맥 초과 · 이미지 오류) | M이 원래 seq의 `queued`로 돌아와 드레인이 새 대화에서 한 번 실행한다(§6.12 예외) |
| S11 | 항목 없는 런이 429로 끝난 뒤 호스트 재시도 런이 도는 중에 메시지 M 전송 | M이 그 런에 스티어된다. "자동 실행이 중단된 상태" 안내 없음(§6.13) |
| S8 | 게이트 | `npm run build && npx tsc --noEmit && npm test` exit 0; A35 실측(스트리밍 입력 모드에서 S1을 실제 Slack 스레드로 1회) |

## 5. 비목표
- `agent_view`/assistant 표면 전환(비가역, 미인가). 편집용 모달 UI. 병렬 다중 턴. `priority` 필드 사용(미문서).

## 6. 아키텍처 델타 (02/05 위에 얹는 결정)

1. **세션 어댑터를 스트리밍 입력 모드로 전환**: 턴마다 프로세스를 새로 띄우되, `prompt`를 AsyncIterable(초기 메시지 + 턴 동안 열린 채널)로 준다. `Query` 핸들을 세션 상태에 보관해 `interrupt()`·(캐스트) `cancelAsyncMessage(uuid)`를 쓴다. 턴 종료 시 채널을 닫는다. → 기존 "턴 = 프로세스 1개, resume로 연속" 모델은 유지(변경 최소).
2. **FollowupDispatcher에 `steer(sessionKey, itemId)`** 추가: `queued → steered`(uuid 발급·persist) 후 채널에 push. 드레인 루프와 상호배타(steered 항목은 claimNext 대상 아님).
3. **StreamProcessor**가 `user_message_uuids`/`command_lifecycle`를 관측해 `consumed` 전이를 호스트에 통지.
4. **Send now**는 `interrupt()` → `still_queued` 처리 → 기존 `sendNow` 트랜잭션(예약·세대·대기)을 그대로 탄다. AbortController는 폴백.
5. 큐 항목 편집은 `message_changed`를 EventRouter에서 큐로 라우팅.
6. **소비(consumed) 확정 규칙 — SDK 0.3.251 실측 기반(WU1, 2026-09-17)**: 설치본에는 `user_message_uuids`(복수)·`command_lifecycle` 프레임이 **없다**(`sdk.mjs` 0건; d.ts에는 산문으로만 등장). `user_message_uuid`(단수)는 턴의 첫 응답 프레임에만 찍힌다. 따라서 mid-turn 소비를 프레임으로 관측할 수 없고, 다음 규칙으로 확정한다:
   편향 원칙(모든 항목의 tie-break): 거짓 `consumed`는 유저 메시지를 영구 소실시키고(큐 → resolved), 거짓 `discarded`는 재실행일 뿐이다. 증거가 모자라면 항상 `discarded`.
   - 턴 `result` 프레임에서 `queued_turn_count`(0.3.243+, 설치본에 있음)를 읽는다. 0/부재는 **정상 종료 result에서만** "전부 consumed"를 뜻한다 — `subtype === 'success'` + `is_error !== true` + `terminal_reason`이 없거나 `completed`. 0은 "세션 종료로 백로그 폐기", 부재는 "치명적 startup result"도 의미하기 때문(sdk.d.ts:4793/4847). 그 외 result는 push된 uuid 전부 미소비.
   - 0보다 크면 interrupt 영수증으로 판정한다. `interrupt`가 인자를 받지 않는다는 것은 **타입만의 사실**이다: 런타임 `sdk.mjs`는 `async interrupt(e){…e?.cancelQueued===!0&&{cancel_queued:!0}…}`로 실제 전달하며, `system/init`의 `capabilities`에 `interrupt_cancel_queued_v1`이 있으면(sdk.d.ts:3932/3946/5000) 그 요청이 uuid 찍힌 생존자를 abort와 **동기적으로** 쓸어 `cancelled`에 싣고 `still_queued`는 빈다. 따라서:
     - 케이퍼빌리티 있음 → `interrupt({cancelQueued:true})` 1회, 미소비 = push ∩ (`cancelled`∪`still_queued`), per-uuid `cancelAsyncMessage` 루프 없음(영수증과 철회 사이의 dequeue 창도 함께 사라진다).
     - 없음 → 기존 `interrupt()` + 각 생존 uuid에 `cancelAsyncMessage(uuid)`(결과 무관하게 `queued`로 되돌림; 취소 실패분의 이중 실행 창은 result 직후 프로세스 종료로 한정 — R1 실측 항목).
     - 영수증이 없으면(throw 또는 `interrupt_receipt_v1` 미지원) 소비 증거가 0이므로 push된 uuid 전부를 미소비로 되돌린다.
   - **`queued_turn_count`가 개수의 권위**: result 이후의 평범한 interrupt는 드레인 레이스에서 진다 — 임박한 턴으로 이미 승격된 send는 `still_queued`에 없다(sdk.d.ts:3942). 영수증이 설명한 생존자 수가 `queued_turn_count`보다 적으면 나머지는 "소비 증명 불가"이므로 push된 uuid 전부를 미소비로 되돌린다.
   - **정산 중 push 금지**: 스냅샷 직전에 채널을 `seal()`한다(push는 `false`, 이터레이터는 살아 있음 — stdin은 정산 후 `close()`가 닫는다). seal이 없으면 정산 await 동안 들어온 push가 스냅샷에 없어 영원히 정산되지 않는다.
   - **정산은 유계**: interrupt+철회 전체를 `STEER_SETTLEMENT_BOUND_MS`(2s)와 경주시킨다. 정산은 턴 teardown 경로이므로 응답 없는 컨트롤 요청이 제너레이터·채널·Slack 턴을 잡아둔다. 타임아웃 = 전부 미소비 + warn 로그 후 계속.
   - 한 턴은 한 번만 정산한다(`result` 프레임이 2개 와도 재정산·재interrupt 금지).
   - 위 규칙은 R1 실측 항목(S1/S3)으로 검증한다: result 이후 interrupt가 무해한지, 취소가 실제로 실행을 막는지. 실측이 다르면 이 절을 갱신한다.
   - 어댑터 세션 키: 스티어링 컨트롤은 호스트 세션 키(`executeParams.sessionKey` = `work:<channel>:<thread>`, `src/session-identity.ts`)로만 찾는다. 파생 폴백은 **없다** — `channel:threadTs` 폴백은 호스트가 지목할 수 없는 형식이라 스티어링이 불가능한 등록만 남겼다. 키가 없으면 그 턴은 등록되지 않는다(= 스티어링 불가, 큐는 다음 디스패치로).
7. **읽음 확정 = `command_lifecycle` `started` — SDK 0.3.321 / CLI 2.1.321 실측(2026-11-10)**: 지금 설치본은 send마다 최상위 `type: 'command_lifecycle'` 프레임을 보낸다(`system` 서브타입이 아니다. 식별자는 `command_uuid`, 단계는 `state`). 순서는 `queued`(CLI가 받음) → `started`(모델에 넘김: 도는 턴의 툴 경계에서 접어 넣었거나, 제 턴을 열었다) → `completed`(그 턴 종료). 6번의 "mid-turn 소비를 프레임으로 관측할 수 없다"는 전제는 이 버전부터 성립하지 않는다.
   - 매퍼는 이 프레임의 `started`를 `steer_lifecycle`의 **`read`** 단계로 올린다. 기존 `started` 단계와 섞지 않는다: `started`는 응답 프레임의 `user_message_uuid` 스탬프에서도 나오고, CLI는 그 스탬프를 합성 API 오류 응답에도 찍는다(읽음의 증거가 아니다).
   - `read`를 받으면 그 행을 즉시 `steered → resolved(consumed)`로 닫고 유저 턴으로 기록한다. 그 시점부터 cancel은 `already-dequeued`이고 메시지는 세션 transcript에 있다(재시작 정산 `transcriptShowsRead`와 같은 기준).
   - **`read`가 최종이다 — 2026-12-04부터(12번)**: 같은 턴의 정산이 그 uuid를 `discarded`로 내도(API 오류, 비정상 result, 제 result 전에 끝난 held 턴) `read`가 닫은 행은 `resolved(consumed)`로 남는다. 메시지는 이미 세션 transcript에 있고 다음 턴이 그것을 이어받는다. 되돌리는 경우는 하나뿐이다: 정상 종료한 런이 그 transcript를 이어받기 전에 실행기의 오류 처리가 SDK 세션을 버릴 때(`reopenConsumed`, 원래 seq, capacity 검사 없음 — 12번). 정산이 아예 없는 종료(Send now·stop이 턴을 끊음)도 `read`가 최종이다 — 이것이 아래 사고의 경로다. (2026-11-10~12-03에는 `discarded`가 `read`를 뒤집어 행을 되돌렸다. 12번의 사고가 그 대가다.)
   - 첨부 임시 파일은 그 턴이 끝날 때까지 둔다(모델이 프롬프트의 경로로 나중에 연다). 턴 종료 정산 또는 턴 종료 스윕이 지우고, 지금 슬롯을 잡은 턴이 읽은 메시지의 파일은 스윕이 건드리지 않는다. 파일은 그 메시지를 유저 턴으로 기록하는 작업(첨부 복사)이 끝난 뒤에만 지운다. 스윕은 `unsteerAll`을 먼저, 아무것도 await하지 않고 실행한다(idle 확인과 큐 쓰기 사이에 새 턴이 끼어들면 그 턴에 넣은 메시지가 큐로 되돌아가 두 번 전달된다).
   - 프레임의 `completed`·`cancelled`·`queued`는 전이로 읽지 않는다(`observed`). `completed`는 턴을 연 메시지에도 오고, 소비자는 `completed`를 "이 턴이 스티어 메시지를 접어 넣었다"로 읽는다(#846). 턴 종료 판정은 6번의 호스트 정산 프레임이 그대로 맡는다 — `read`를 못 받은 행(구버전 CLI, 누락)의 안전망이다.
   - 사고(2026-11-10, dev): 14:05에 보낸 지시를 모델이 14:10:31에 읽고 답했는데 행은 `steered`로 남았다. 14:12의 `Send now`가 그 턴을 끊자 스윕이 행을 "큐로 되돌렸고" 같은 지시가 제 턴으로 한 번 더 실행됐다.
8. **턴이 도는 동안 사람이 다시 줄 세운 행도 그 턴에 넣는다**: Retry(`uncertain`/`failed` → `queued`)·Resume(`paused` → `queued`)이 턴 실행 중에 눌리면, 그 세션의 `queued` 행을 실행 중 턴에 스티어한다(D1과 같은 규칙, `followupSteerOnOpen` 줄을 거친다). 저장된 행은 재실행이므로 드레인이 실행 전에 보는 검사(`authorizeFollowupDispatch`: 작성자 승인 상태, 저장 당시 작업 디렉토리)를 먼저 통과해야 한다. 줄에는 도착 순서로 끼워 넣는다(enqueue 시각 → 버킷 → 버킷의 `seq`, 하나의 전순서) — 이미 기다리던 더 늦은 행보다 앞에 서고, 큐에 더는 없는 행은 줄에서 뺀다. 통과하지 못했거나 스티어할 수 없는 행은 `queued`로 남아 턴 종료 드레인이 처리한다. 같은 사고에서 `T4부터 진행 지금 당장`이 Retry 뒤 25분 동안 실행 중 턴 뒤에서 기다렸다.
9. **대시보드 대기 목록은 기다리는 것만 보여 준다**: 제 턴이 모델에 닿은 행(`dispatched` + `deliveredAt`)은 목록에서 뺀다 — 그 행은 패널이 보여 주는 실행 중 턴이다. 디스패치 준비 중(`deliveredAt` 없음)인 행은 "보내는 중"으로 남는다. `markDelivered`는 epoch을 올리지 않으므로 큐 변경 알림의 서명에 전달 여부를 넣어 그 순간 패널이 갱신되게 한다.
10. **읽음과 턴 종료는 프레임이 도착한 순간에 처리한다(2026-11-12)**: 턴 스트림의 소비자는 프레임마다 Slack 호출을 기다린다(모든 세션이 공유하는 초당 약 3건 제한 뒤). 부하가 걸리면 CLI보다 10초 넘게 늦는다(실측 12~14초). 그 사이에는 두 가지가 틀린다.
   - 모델이 이미 읽고 답하는 메시지의 행이 `steered`로 남는다. 이때 `Send now`를 누르면 그 메시지를 처리하던 턴을 죽인다(사고 2026-11-12: 누른 뒤 첫 반응까지 90초).
   - CLI가 턴을 이미 끝냈는데(`result` 발신) 호스트가 그 `result`를 아직 처리하지 않은 동안 넣은 메시지는, CLI가 새 턴으로 실행한다. 호스트는 뒤늦게 그 `result`를 정산하면서(`queued_turn_count`는 push 전 값) 메시지를 소비된 것으로 읽고 입력을 닫아, 답하던 CLI를 끊는다.
   - 그래서 `ClaudeHandler`는 SDK 프레임을 소비자보다 먼저 읽는다(`pumpFrames`). 소비자는 모든 프레임을 같은 순서로 받는다. 도착 시점에 하는 일은 두 가지뿐이다: (a) 스티어한 send의 `command_lifecycle` `started` → `SteerSignals.read` → 호스트가 그 행을 바로 `resolved(consumed)`로 닫는다(7번과 같은 처리. 스트림으로 나중에 오는 같은 `read`는 아무것도 바꾸지 않는다). (b) `result` → 프레임 루프가 그 `result`를 처리할 때까지 그 턴의 입력이 스티어를 거절한다(`TurnInputChannel.holdPushes`). 거절된 행은 `queued`로 남는다. 그 `result`가 턴을 끝내면 드레인이 다음 턴으로 실행하고, 끝내지 않으면(held 턴, 다른 것의 result) `SteerSignals.inputReopened`로 같은 턴에 다시 넣는다(`followupSteerOnOpen` 줄).
   - 호스트가 넣는 메시지(`pushUntracked`, keepalive 캡 노트)는 막지 않는다 — 프레임 루프 안에서 보내므로 자기보다 늦을 수 없다.
   - 턴 종료는 query의 `return()`으로 한다. SDK의 정리(CLI 종료 + exit 대기)가 먼저 돌아서, 읽기가 걸려 있어도 응답한다. 정리가 실패하면 소비자에게 그대로 전한다(`for await`와 같다). 스스로 끝났거나 실패한 스트림에는 다시 알리지 않는다.
   - 거절 기록은 입력이 실제로 다시 열릴 때까지 남는다: `result` 하나를 처리한 직후 다음 `result`가 이미 도착해 있으면 알림을 미루고, 그 `result`를 처리한 뒤에 알린다(`TurnInputChannel.takeReopened`).
11. **대시보드 채팅창은 대기열의 메시지를 턴으로 보여 준다(2026-11-12)**: 턴이 도는 중에 보낸 메시지는 입력창 대기열에만 보였다. 채팅창은 모델이 답할 때까지 아무 말이 없었다. 이제 대기열의 모든 메시지가 채팅창의 유저 턴이고, 말풍선 위에 상태를 단다.
   - `보내는 중…`(이 브라우저가 보냈고 서버가 아직 대기열에 올리지 않음) → `대기 중`(`queued`) · `보류됨`(`paused` — 턴이 끝나도 실행되지 않는다. 지금 보내기 · 취소, 2026-12-03, 04 A42) → `처리 중`(`steered`: 실행 중 턴에 전달 / `reserved`·`claimed`·`dispatched`: 이 메시지로 새 턴 시작 중) → `반영됨`(실행 중 턴이 읽음).
   - `반영됨`은 기록된 턴에 남는다(`origin.steered`). 새로 고쳐도, 다른 사람이 봐도 같다.
   - 이 브라우저가 보낸 메시지는 Enter 즉시 채팅창에 뜬다(낙관적 턴, 실측 12 ms). 대기열 행과는 send의 ref(`clientRef`)로 잇고, 기록된 턴이 그 자리를 넘겨받는다(#785와 같은 규칙).
   - Slack·다른 탭에서 보낸 메시지도 대기열에 있는 동안 채팅창에 보인다. 이미 턴으로 기록된 메시지는 두 번 그리지 않는다.
   - 세션 payload의 `followups.settled`: 최근 2분 안에 대기열을 떠난 행 중 읽힌 것(`consumed`)과 취소된 것. 떠난 시각 순으로 최근 10개. 읽힌 메시지는 기록된 턴이 올 때까지 `반영됨`으로 남고, 취소된 메시지는 채팅창에서 빠진다. 제 턴으로 실행된 메시지는 여기 없다(그 턴이 채팅창에 있다).
   - 대기열에서 메시지를 고치면 채팅창의 말풍선도 고친 내용으로 바뀐다.
   - 오래된 실패 행(`failed`/`uncertain`)은 채팅창에 그리지 않는다. 다시 보내기·취소는 대기열에 있다.
12. **모델이 읽은 메시지는 턴이 실패해도 읽힌 것이다(2026-12-04)**: `read`(`command_lifecycle` `started`)가 닫은 행은 그 턴이 오류로 끝나도 `resolved(consumed)`로 남는다. 이유는 하나다. CLI는 `started` 순간 그 메시지를 세션 transcript에 쓴다(`queued_command` 첨부). 다음 턴(호스트 오류 재시도, 사람의 다음 메시지, 드레인)은 같은 SDK 세션을 resume하므로 모델은 그 메시지를 본다. 6번의 편향 원칙("거짓 `discarded`는 재실행일 뿐")은 `read`가 없는 행에만 맞다. `read`가 있는 행을 되돌리면 재실행은 공짜가 아니다: 대기열이 이미 전달된 메시지를 `대기 중`으로 보이고, 그 사이 보낸 새 메시지가 앞질러 실행된 것처럼 보이며, 정지가 풀리는 순간 같은 지시가 두 번 간다.
   - 예외(손실 금지): 건강하게 끝난 모델 턴이 그 transcript를 아직 한 번도 이어받지 못했는데 실행기의 오류 처리가 SDK 세션을 버리면(`clearSdkSession` — 이미지 오류 · 문맥 초과 · 빈 블록 400 · resume 불가), 다음 턴은 새 대화로 시작하고 transcript는 사라진다. 그때 아직 확정되지 않은 읽음의 행만 원래 seq의 `queued`로 되돌린다(`reopenConsumed`, 사유 `읽은 턴이 실패하고 대화 기록이 초기화돼 큐로 되돌림`). 그래서 호스트는 읽음마다 기록을 남긴다(`followupReadUnconfirmed`, 스티어 uuid → 세션 키 · 큐 버킷 · 읽은 런의 세대).
     - 기록은 `read` 순간에 시작한다. `read` 없이 온 `completed` 영수증도 기록한다. 정산이 `discarded`든 `completed`든 아예 없든 같다. 결과는 성공인데 실행기가 그 뒤에 실패할 수도 있고(내용으로 온 429 · 사용 한도 · 문맥 초과), 턴이 결과 전에 죽을 수도 있다.
     - 기록은 그 세션의 모델 턴이 건강하게 끝날 때 확정된다. 실행기는 턴이 실제로 끝 `result`를 받았고 그 결과가 건강할 때만 `onTurnCompleted({ sessionKey, turnEpoch })`를 부른다. 건강의 판정은 스티어 정산과 같은 한 함수다(`isHealthyTurnResult`, `src/agent-runtime/turn-result-health.ts`: `subtype: success`, `is_error` 아님, `terminal_reason`이 없거나 `completed`). 매퍼가 성공 모양이지만 건강하지 않은 결과에 `unhealthy: true`를 달고, 스트림 처리기가 `resultHealthy`로 넘긴다. 결과 없이 끝난 스트림, 내용으로 온 오류가 재시도로 바뀐 턴은 확정하지 않는다. 그 턴의 세대까지의 읽음이 대상이다. 질문으로 끝난 턴(`blocked`)도 확정한다 — 모델은 그 transcript로 답했다. 디스패처의 `safe` 정산은 근거가 아니다: 모델 턴 없이 끝나는 호스트 명령도 `safe`다. 실패한 런으로는 지우지 않는다(그 읽음을 이어받던 재시도가 세션을 버릴 수 있다). 새 런의 시작(`run-started`, Send now 교체 포함)도 지우지 않는다.
     - 읽음의 세대는 그 메시지를 넣은 런이다(push 때 기록, `followupSteerEpochs`). 프레임 루프의 빠른 `read` 신호는 세대를 싣지 않고, 그때 슬롯은 이미 Send now의 새 런일 수 있다.
     - 세션을 버린 런은 자기 세대까지의 읽음만 되돌린다(`onSdkSessionDropped({ sessionKey, turnEpoch })`). 이미 슬롯을 잡은 더 새 런(Send now)이 읽은 것은 그 런이 쥔 transcript에 있다. 되돌리는 큐 쓰기가 예외로 실패하면 기록은 남아 다음 버림이 다시 시도한다.
     - 되돌림 쓰기가 실패한 기록은 `pendingReopen`으로 남는다. 다음 건강한 턴은 그것을 확정하지 않고 다시 되돌린다 — 그 턴은 이미 새 대화에서 돌았다.
     - Cancel이 `already-dequeued`를 받아 행을 소비로 닫은 경우도 기록한다. 그 뒤 오는 영수증은 행을 더 움직이지 못한다.
     - 세션이 삭제되면 그 세션의 기록과 보유한 파일을 버린다 — 다시 턴이 돌지 않는다. 큐의 취소가 성공한 뒤에만 버린다(취소가 실패하면 세션은 남는다).
     - 기록은 재시작을 넘어 남는다: `<DATA_DIR>/followup-read-unconfirmed.json`(`FollowupReadRecordStore`, `@soma/common/atomic-json`의 임시 파일 → rename, `.bak` 폴백, 읽을 수 없으면 덮어쓰지 않고 메모리로만 돈다). 행마다 uuid · 세션 키 · 큐 버킷 · 세대 · `pendingReopen`. 임시 파일은 담지 않는다. 사고의 순서(읽음 → 429 → 1시간 대기) 중 재시작이 오고 재시도가 resume에 실패해도 행이 되돌아온다 — 이전 코드는 재시작 전에 되돌렸으므로 이 경로는 퇴행이 될 뻔했다(리뷰 R3).
     - 쓰기 순서(리뷰 R4): 이 호스트가 넣은 uuid의 읽음은 기록이 먼저 디스크에 가고, 그다음 큐가 행을 닫는다 — 두 쓰기 사이의 중단은 아직 `steered`인 행의 기록을 남길 뿐(나중의 되돌림은 옮길 것이 없다) 닫힌 행을 되돌릴 길 없이 남기지 않는다. 실행기는 세션 id를 지우기 전에 `onSdkSessionDropped`를 부른다 — 그 사이의 중단은 옛 transcript 위에 줄로 돌아간 행을 남긴다(재시작이 보류하고, 최악은 두 번째 전달). 기록은 보유한 첨부의 경로도 담는다(업로드는 `DATA_DIR`에 있어 프로세스보다 오래 산다) — 재시작한 호스트도 확정·되돌림 때 지운다.
     - 리뷰 R5(origin/main 대비 퇴행만): ① 읽음 뒤 그 읽은 런의 정산이 `discarded`/`cancelled`라고 한 메시지(API 오류, 또는 held 턴에서 건강한 결과 뒤에 읽힌 메시지)는 그 런의 건강한 끝이 확정하지 못한다 — 더 나중 런의 건강한 턴만 확정한다(`confirmAfter`). ② 기록은 그 읽음이 들어간 SDK 세션(transcript) id를 담는다. 버려지는 transcript가 다르면(앞서 `/new`가 옛 대화를 떠났다) 그 버림은 이 읽음을 되돌리지 않는다. ③ 기록이 디스크에 닿지 못한 읽음은 그 턴이 실패하면 예전처럼 곧바로 줄로 돌아간다(사유 `읽은 턴이 정상 종료되지 않아 큐로 되돌림`) — 재시작을 넘을 수 없는 기록에 맡기지 않는다. 최악은 두 번째 전달, 손실은 없다.
     - 남은 틈(기록만, 2026-12-04): ⓪ 확정 쓰기가 실패한 채 재시작하면, 이미 처리된 읽음의 기록이 되살아나 그 뒤 세션 버림이 그 행을 다시 줄 세울 수 있다(두 번째 전달, 손실 아님 — 큐 행 위의 한 커밋이 고친다, loop R6-10). ① 스티어 게이트의 정지 확인과 실제 push 사이에 첨부 다운로드가 끼면, 그 사이 생긴 정지를 보지 못한다(loop R6-8, 이전부터 있던 경쟁). ② 부팅이 transcript로 "재시작 전에 읽힘"을 판정해 닫은 행(`FOLLOWUP_READ_BEFORE_RESTART_REASON`)은 `consumed`가 아니어서 이 기록에 오르지 않는다. 그 뒤 resume이 실패하면 되돌아오지 않는다 — 이전 코드와 같다(loop R6-10). ③ 기록과 큐가 두 파일이라, 기록 쓰기가 디스크 오류로 실패하면 그 읽음은 메모리에만 남는다. 기록을 큐 행 위로 옮기면 한 번의 쓰기가 된다(loop R6-10).
   - 첨부 임시 파일: 확정되지 않은 읽음의 파일은 그 기록이 갖고 있는다. 정산(`discarded` · `completed`)도 턴 종료 스윕도 지우지 않는다. 다음 턴은 transcript에 적힌 경로로 그 파일을 연다. 기록이 확정되면 지우고, 행이 줄로 돌아가면 지운다(드레인이 행의 파일을 다시 받는다). 건강하게 끝난 턴에서 읽힌 메시지는 그 턴의 확정과 함께 지운다.
   - 사고(2026-12-04, dev, `work:C0AKY7W2UGZ:1795761693.117789`, KST): 10:58:31 실행 중 턴(재시작 재개, 09:51 시작)에 메시지 M1 스티어 → 10:58:45 CLI가 읽음(`item-consumed`) → 10:58:46 그 턴이 풀 429로 끝남 → 정산 `discarded` → M1이 `queued`("읽은 턴이 정상 종료되지 않아 큐로 되돌림"), 항목 없는 오류 정지, 1시간 뒤 재시도 예약 → 10:59:20 M2가 A26으로 바로 실행(M1을 앞지름), 다시 429 → 11:59:29 호스트 재시도가 transcript로 M1·M2를 보고 M1 작업 시작(이슈 #1610) → 12:04:22 그 런이 정상 종료, 정지 해제(`recovered`), 드레인이 M1을 다시 보냄 → 12:05:47 모델이 M1을 두 번째로 받음. 증거: 봇 stdout, `followup-queue.json` 행 `#6`, SDK transcript의 `queued_command`(10:58:45)와 `<speaker>Z</speaker> 아니 필요한 preps…`(12:05:47).
13. **항목 없는 오류 정지는 드레인만 막는다(2026-12-04)**: 큐 항목 없이 실행된 런(사람이 바로 보낸 메시지, 호스트 재시도, goal 이어하기)이 `error`로 끝나 건 정지(`DrainHalt.withoutItem`)는 다음 정상 종료가 풀 때까지 다음 드레인을 막는다(04 A8). 그 정지가 서 있는 동안 도는 런은 그 레인의 다음 시도다. 그래서 정지가 그 런으로 가는 스티어까지 막을 이유가 없다. 새 메시지는 실행 중 턴에 스티어하고, Retry/Resume으로 다시 줄 선 행도 그 턴에 넘기며, 백그라운드 작업만 남아 붙잡힌 턴은 줄 머리의 명령에 hold를 푼다. "⏸️ 자동 실행이 중단된 상태입니다" 안내는 사람이 풀어야 하는 정지(`blocked` · `authorization` · 항목이 실패한 `error`)에만 띄운다. 판정은 디스패처 한 곳이다(`FollowupDispatcher.steerBlockingHalt`). 호스트는 행의 키와, 봇 스레드 이관이 묶은 슬롯 키를 함께 본다(`followupSteerHalt`) — 작업 스레드의 답글은 원래 스레드의 슬롯으로 스티어되고, 그 런의 정지는 슬롯 키에 있다. 드레인 · 재시작 재전달 · goal 양보는 지금처럼 모든 정지를 본다.
   - 이전에는: 2026-12-04 11:59 재시도 런이 도는 5분 동안 그 스레드에 보낸 메시지는 스티어되지 않고 `queued` + "원인을 해소하고 다시 시작해야 실행됩니다" 안내를 받았다. 원인(풀 429)은 사람이 해소할 수 없고, 그 런이 정상으로 끝나면 저절로 풀리는 정지였다.

## 7. 유저 결정 (2026-09-17 확정, 원문: "D1. 자동 스티어링 ㅇㅋ / D2. 첨부도 스티어링 ㅇㅋ / D3. ㅇㅋ")
- D1. 자동 스티어링 기본 **ON**. 제외는 §3.2의 컨트롤·합성 메시지뿐.
- D2. **첨부가 있는 메시지도 자동 스티어링** — 이미지는 SDK 메시지 content 블록으로, 그 외 파일은 현재 파이프라인의 파일 처리(다운로드·경로 주입)를 거친 텍스트로 전달. 첨부 처리 실패 시 그 항목만 `queued` 유지 + 안내.
- D3. Edit = Slack 메시지 편집(`message_changed`)으로 갈음, 별도 UI 없음.
