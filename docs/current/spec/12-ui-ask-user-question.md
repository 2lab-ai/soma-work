# UIAskUserQuestion (User Choice UI) Specification

## Version
- Document Version: 1.0
- Source Files:
  - Skill spec: `src/local/skills/UIAskUserQuestion/SKILL.md`
  - Prompt injection: `src/prompt/common.prompt`
  - Extraction/normalization: `packages/slack/src/user-choice-extractor.ts`, `src/slack/user-choice-handler.ts`
  - Slack UI: `packages/slack/src/choice-message-builder.ts` (re-exported by `src/slack/choice-message-builder.ts`), decision lines `packages/slack/src/decision-lines.ts`
  - Stream integration: `src/slack/stream-processor.ts`, `src/slack/pipeline/stream-executor.ts`
  - Action handling/state: `src/slack/actions/index.ts`, `src/slack/actions/choice-action-handler.ts`, `src/slack/actions/form-action-handler.ts`, `src/slack/actions/pending-form-store.ts`
  - Types: `src/types.ts`
- Last Updated: 2026-11-09

## 1. Overview

> 질문이 아니라 **유저가 해야 할 일**(명령 실행, 기기에서 인증 등)은 이 경로가 아니라 `mcp__user-action__instruct_user`로 넘긴다 — 별도 Slack 카드와 대시보드 "사용자 할 일" 섹션. [15-user-action.md](./15-user-action.md).

UIAskUserQuestion은 **모델이 유저에게 “결정이 필요한 질문”을 던져야 할 때** 텍스트로 질문을 길게 늘어놓지 않고, **구조화된 JSON(선택지)** 으로 질문을 출력하도록 강제하는 규약/스킬입니다.

`soma-work`는 모델 응답에서 해당 JSON을 감지해:
1) JSON을 유저에게 그대로 노출하지 않고(모델 응답에서 제외),
2) Slack Block Kit UI(버튼/폼/모달)로 렌더링해 유저에게 보여주며,
3) 유저의 클릭/입력 결과를 서버가 관리한 뒤,
4) **최종 선택 결과만** 다시 모델에게 “유저 메시지”로 전달합니다.

즉, “모델 → JSON(질문/선택지) → Slack UI → 유저 선택 → 모델”의 인터랙티브 루프를 제공하는 기능입니다.

## 2. End-to-End Flow

```
┌────────┐         ┌────────────────────┐          ┌─────────────┐
│ User   │         │ soma-work (Slack)  │          │ Model       │
└───┬────┘         └─────────┬──────────┘          └────┬────────┘
    │ 1) 질문/작업 요청         │                             │
    │────────────────────────>│ 2) streamQuery(prompt)       │
    │                         │────────────────────────────>│
    │                         │ 3) assistant text + JSON     │
    │                         │<────────────────────────────│
    │                         │ 4) JSON 추출/제거            │
    │                         │ 5) Slack UI 렌더링           │
    │<────────────────────────│    (버튼/폼/모달)             │
    │ 6) 버튼 클릭/직접 입력     │                             │
    │────────────────────────>│ 7) 선택 상태 저장/업데이트    │
    │                         │ 8) 최종 결과만 모델로 전달     │
    │                         │────────────────────────────>│
    │                         │ 9) 모델이 선택을 반영해 계속   │
    │<────────────────────────│    응답(또는 다음 질문)        │
```

## 3. Model Output Contract (JSON)

### 3.1 기본 원칙
- **유저가 스크롤로 맥락을 찾지 않아도** 선택할 수 있도록 `question`/`context`에 필요한 배경을 포함합니다.
- 선택지는 **즉시 실행 가능한 액션**이어야 합니다(선택 후 추가 질문 없이 다음 단계 진행 가능).
- Slack UI 제약상 **옵션은 최대 4개**를 권장합니다(5개 이상은 UI에서 잘립니다).
- 모델 응답에 **한 번에 하나의 choice JSON**만 출력하는 것을 권장합니다(추출기는 “첫 매치”만 처리).
- JSON은 가능하면 응답 맨 아래에 ` ```json ... ``` ` 코드블록으로 출력합니다.

### 3.2 권장 포맷: `user_choice_group` (복수 질문 지원)
모델이 여러 질문을 한 번에 묶어서 받을 때 사용하는 “권장 포맷”입니다.

```json
{
  "type": "user_choice_group",
  "question": "상위 컨텍스트 질문 (폼 제목)",
  "context": "왜 이 결정을 해야 하는지 / 무엇이 달라지는지",
  "choices": [
    {
      "type": "user_choice",
      "question": "개별 질문",
      "context": "이 질문의 배경/의사결정 포인트",
      "options": [
        { "id": "1", "label": "옵션 A", "description": "A의 트레이드오프" },
        { "id": "2", "label": "옵션 B", "description": "B의 트레이드오프" }
      ]
    }
  ]
}
```

`soma-work`는 이를 내부적으로 다음 중 하나로 정규화합니다:
- 질문이 1개면 → `user_choice` (단일 질문 UI)
- 질문이 2개 이상이면 → `user_choices` (멀티 질문 폼 UI)

### 3.3 단일 포맷: `user_choice`
단일 질문만 필요할 때의 축약 포맷입니다.

```json
{
  "type": "user_choice",
  "question": "질문",
  "context": "결정이 필요한 이유",
  "recommendedChoiceId": "1",
  "options": [
    { "id": "1", "label": "A", "description": "..." },
    { "id": "2", "label": "B", "description": "..." }
  ]
}
```

추가 필드:
- 결정 줄 `blockedWork` · `stakes` · `reversible` · `reversibleWhy` (선택) — §7.10. 복수 질문(`user_choice_group`)의 각 질문에도 같다.
- `recommendedChoiceId` (선택) — 추천 옵션의 `id`. Slack single-choice UI는 추천 옵션을 밴너 + primary 단독 버튼 + divider로 강조합니다. Multi-form은 순서를 맨 앞으로 올리고 `style='primary'` + `⭐` 접두를 붙입니다(50-block 예산 유지 위해 분할하지 않음).
- 값이 옵션 `id`와 일치하지 않으면 조용히 드롭됩니다(에러 아님).
- Legacy `(Recommended · N/M)` 라벨 접미사는 `recommendedChoiceId`가 없을 때 fallback으로 검출되며, 렌더링 시 자동으로 제거됩니다. **가능하면 `recommendedChoiceId`를 우선 사용하세요.**

### 3.4 내부 포맷(호환/테스트용): `user_choices`
멀티 질문 “폼”을 직접 표현하는 내부 포맷입니다.

```json
{
  "type": "user_choices",
  "title": "폼 제목",
  "description": "폼 설명",
  "questions": [
    {
      "id": "q1",
      "question": "질문 1",
      "context": "선택 배경",
      "choices": [
        { "id": "1", "label": "A", "description": "..." }
      ]
    }
  ]
}
```

⚠️ `user_choices`를 모델이 직접 출력하는 것은 권장하지 않습니다.
- `questions[].choices`만 인식합니다. `questions[].options`는 자동 변환되지 않습니다.
- 권장 포맷(`user_choice_group`)을 쓰면 `options/choices` 양쪽을 안전하게 수용합니다.

### 3.5 호환성 규칙(파서가 수용하는 변형)
`packages/slack/src/user-choice-extractor.ts` 기준:
- `user_choice.options` 또는 `user_choice.choices` 둘 다 허용(내부로는 `choices`로 정규화)
- `user_choice_group`의 각 choice도 `options` 또는 `choices` 허용
- `user_choice_group.type`은 `user_choice_group` 또는 생략(권장은 명시)

## 4. Model Prompting (스킬/프롬프트)

### 4.1 시스템 프롬프트(모델에게 주입)
기본 시스템 프롬프트는 `src/prompt/default.prompt` → `{{include:./common.prompt}}` 를 통해 `src/prompt/common.prompt` 내용을 포함합니다.

`src/prompt/common.prompt`에는 UIAskUserQuestion 관련 핵심 지시가 포함됩니다:
- **"ALWAYS use 'zworkflow:UIAskUserQuestion', NEVER use 'AskUserQuestion' tool."**
- 불명확/결정이 필요하면 UIAskUserQuestion 스킬을 통해 유저에게 질문(선택지)로 확인

### 4.2 스킬 정의(출력 계약)
UIAskUserQuestion 스킬은 로컬 플러그인으로 로드됩니다:
- 로드 코드: `src/claude-handler.ts` (`plugins: [{ type: 'local', path: .../local }]`)
- 스킬 문서: `src/local/skills/UIAskUserQuestion/SKILL.md`

이 스킬 문서는 “결정이 필요한 경우 JSON으로 출력하라”는 포맷/룰을 제공합니다.

## 5. Detection & Filtering (모델 응답에서 JSON 제외)

### 5.1 어디서 처리되는가
Slack 스트림 처리 파이프라인에서 모델 응답 텍스트를 처리할 때 choice JSON을 감지합니다:
- `src/slack/stream-processor.ts`
  - `handleTextMessage()`
  - `handleFinalResult()`

### 5.2 추출기(Extractor) 동작
`packages/slack/src/user-choice-extractor.ts`의 `extractUserChoice(text)`가 수행합니다:
1. 우선 ` ```json ... ``` ` 코드블록을 탐색하며 JSON 파싱 시도
2. 실패 시 raw JSON(`{ "type": ... }` 또는 `{ "question": ... }`)을 탐색
   - 문자열/escape를 고려해 **brace balance**로 JSON object 범위를 추출
3. 파싱된 JSON이 `user_choice` / `user_choices` / `user_choice_group`이면 “choice”로 인정하고 반환

### 5.3 JSON 제거 방식
- 코드블록(` ```json ... ``` `)으로 발견된 경우: 해당 블록만 제거하고 나머지 텍스트는 유지합니다.
- raw JSON으로 발견된 경우: JSON 시작점 이전 텍스트만 `textWithoutChoice`로 남기며, JSON 이후 텍스트는 버립니다(권장 사용 패턴은 “JSON을 응답 하단에 둔다”).

## 6. Slack UI Rendering

### 6.1 단일 질문 UI
`src/slack/choice-message-builder.ts`의 `buildUserChoiceBlocks()`가 Slack attachments/blocks를 생성합니다.

특징:
- 질문/컨텍스트 표시
- 최대 4개 옵션을 1~4 버튼으로 표시(각 버튼은 action_id: `user_choice_<id>`)
- “✏️ 직접 입력” 버튼 제공(action_id: `custom_input_single`)

UI 제약:
- Slack actions 블록은 요소 5개 제한 → (옵션 4개 + 직접입력 1개) 고정
- 따라서 모델은 옵션을 2~4개로 설계하는 것을 권장

### 6.2 멀티 질문(폼) UI
`buildMultiChoiceFormBlocks()`가 “진행률/질문별 선택/변경/제출” UI를 생성합니다.

특징:
- 진행률 표시(●○) + 완료 카운트
- 질문별 선택: action_id `multi_choice_<formId>_<questionId>_<optId>`
- 선택 완료 후 “🔄 변경” 버튼으로 재선택 가능(action_id `edit_choice_...`)
- 모든 질문 완료 시 “🚀 제출하기 / 🗑️ 모두 초기화” 표시
- 질문마다 “✏️ 직접 입력” 모달 제공(action_id `custom_input_multi_<formId>_<questionId>`)

### 6.3 Slack 블록 제한 대응(폼 분할)
Slack은 메시지당 blocks 50개 제한이 있어, `src/slack/stream-processor.ts`는 멀티 질문을 분할합니다:
- `MAX_QUESTIONS_PER_FORM = 6`
- 7개 이상 질문이면 6개씩 쪼개 여러 폼 메시지로 전송
- 블록 수(결정 줄 포함, #1073): 머리 3(추천 일괄 · 제목 · 진행률) + 열린 질문당 최대 7(구분선 · 질문 · 💡 맥락 · 결정 줄 ·
  선택지 2줄 · 버튼) → 6개 모두 열림 45. 답한 질문은 4(구분선 · 질문 · 답 · 결정 줄), 제출 영역 3은 모두 답했을 때만 →
  다 답한 폼 30.

### 6.4 UI 전송 실패 시 fallback
Slack API 에러(블록 제한 등) 발생 시:
- 버튼 UI 대신 텍스트로 옵션 목록을 보여주고 “번호로 응답”하도록 안내합니다.
- 구현: `src/slack/stream-processor.ts` → `sendChoiceFallback()`

## 7. User Interaction Handling (Slack → soma-work)

### 7.1 액션 라우팅
Slack action은 `src/slack/actions/index.ts`에서 등록됩니다:
- 단일 선택: `/^user_choice_/` → `ChoiceActionHandler.handleUserChoice`
- 멀티 선택: `/^multi_choice_/` → `ChoiceActionHandler.handleMultiChoice`
- 변경/제출/초기화: `edit_choice_`, `submit_form_`, `reset_form_`
- 직접입력: `custom_input_single`, `/^custom_input_multi_/` + modal view `custom_input_submit`

### 7.2 단일 선택 처리
`src/slack/actions/choice-action-handler.ts`:
- 버튼 value(JSON)에서 `{ sessionKey, choiceId, label, question }` 파싱
- 선택 완료 상태로 메시지 업데이트
- 세션이 있으면 모델에게 유저 응답 전달:
  - 전달 text: `choiceId` (예: `"1"`)
  - activityState를 `working`으로 전환

### 7.3 멀티 선택 처리(상태 저장 + 제출)
멀티 폼은 유저가 질문별로 하나씩 선택하며 서버가 상태를 관리합니다:
- 상태 저장소: `src/slack/actions/pending-form-store.ts`
  - 파일 영속화: `data/pending-forms.json`
  - TTL: 24h (`FORM_TIMEOUT`)
- `handleMultiChoice()`:
  - `pendingForm.selections[questionId] = { choiceId, label }`
  - Slack 메시지 UI를 현재 선택 상태로 갱신
- `handleFormSubmit()`:
  - 모든 질문에 답변했는지 검증 후 제출
  - 제출 시 모델로 전달되는 text는 질문/답을 합친 문자열:
    - 예: `"DB 선택?: 1. Postgres\nAuth 방식?: 2. OAuth"`

### 7.4 직접 입력(모달)
`src/slack/actions/form-action-handler.ts`:
- “직접 입력” 클릭 시 Slack modal(`views.open`)로 입력 UI 제공
- Submit 시:
  - 단일 질문: 입력 텍스트 그대로 모델에 전달
  - 멀티 질문: 해당 질문의 선택으로 저장(`choiceId: '직접입력'`)
    - 현재 구현은 **마지막 미응답 질문이 직접입력으로 채워져 전체가 완료되면 자동 제출**합니다.

### 7.5 Hero "Submit-All-Recommended" (Issue #581)
`user_choice_group`(복수 질문) 폼 상단에 **추천대로 모두 선택** 히어로 버튼을 추가합니다.
단일 `user_choice`에는 적용하지 않습니다(질문 1개는 기존 ⭐ 추천 버튼으로 충분).

**상태 전이 (Slack & Dashboard 공통)**
- `N`: `recommendedChoiceId`가 실제 옵션과 매치되는 질문 수 (`'직접입력'` sentinel 제외)
- `M`: `questions.length`
- `N == M` → 활성 primary 버튼 `⭐ 추천대로 모두 선택` (`action_id: submit_all_recommended_<formId>`)
- `0 < N < M` → blocked sentinel `🔒 추천 부족 (N/M)` (`action_id: submit_all_recommended_blocked_<formId>`)
  - Slack: 클릭 시 ephemeral 안내, 제출 없음
  - Dashboard: `disabled` + `aria-disabled="true"` + `aria-label`
- `N == 0` → 히어로 블록 자체를 omit

**Partial-fill (Slack only)**
사용자가 일부 질문에 이미 답한 상태에서 활성 버튼 클릭 시:
- 기존 선택은 보존
- 미응답 + 추천 가능한 질문만 추천값으로 채움
- 모두 차면 `completeMultiChoiceForm` 즉시 호출
- 부족하면 UI를 새 선택으로 갱신 후 ephemeral 안내(`✏️ X개는 직접 선택해주세요.`)

**Cross-surface lock (Slack ↔ Dashboard)**
- `PendingChoiceFormData.submitting?: boolean` 필드가 락 역할
- Slack 핸들러: `completeMultiChoiceForm` 진입 직전 `submitting=true` 동기 set, 실패 시 false 복구
- Dashboard 핸들러: 진입 시 `formStore.getFormsBySession(sessionKey)`에서 `submitting=true` 폼 발견 시 `'Submission in progress'` throw → 409
- 답변 가능 여부도 별도로 가드한다 (`isAnswerableFromDashboard` — §8.3)

**Endpoint**: `POST /api/dashboard/session/:key/submit-recommended` (CSRF + auth + ownership)

요청에는 body가 없고, 그래서 `Content-Type` 헤더도 보내지 않는다. Fastify는 `Content-Type: application/json` + 빈 body를
라우트에 닿기 전에 400(`FST_ERR_CTP_EMPTY_JSON_BODY`, 응답 `error: "Bad Request"`)으로 거절한다 — 대시보드 버튼이
`❌ Bad Request`를 띄우던 원인. `dashboard-answer-client.test.ts`가 배포되는 클라이언트 함수를 실제 서버에 연결해 이 모양을 고정한다.

| 상태 코드 | 조건 |
|-----------|------|
| 200 | 정상 처리 |
| 401 | 인증 실패 |
| 403 | 세션 소유자 아님 (admin 제외) |
| 404 | `Session not found` |
| 409 | `Session is not waiting for a choice` / `Session has no pending multi-choice question` / `Submission in progress` / `Recommendations incomplete` |
| 422 | `No recommendation available` (N=0인데 호출됨) |
| 500 | 그 외 |

Dashboard는 N==M 한 가지만 활성화하므로(`Recommendations incomplete` 분기는 server-side defense),
Slack의 partial-fill 동작과 의도적으로 다릅니다. 1000+ sub-question form은 server-side selections
경로를 그대로 사용해 Slack 50-block 메시지 한도를 우회합니다.

**Telemetry**: `logger.info('hero_recommended_clicked', { surface, n, m, sessionKey, formId? })`
및 blocked 분기는 `'hero_recommended_blocked'`.

## 7.9 질문의 모양 — 입력 대기에는 반드시 질문 (#917, 2026-11-04)

요청: "유저 입력대기는 반드시 최소한 질문 하나에 해당 질문에 1번은 추천 행동 2번 3번은 대안행동 그리고 맨 마지막에는
직접입력하는 유저에게 질문이 있어야함."

- **모양**: 질문마다 선택지 3–4개 — 1번 = 추천 행동, 나머지 = 대안 행동. 마지막 선택지 `✏️ 직접 입력`은 호스트가 붙인다
  (Slack 버튼, 대시보드 단일 질문 카드의 자유 입력(`allowOther`)과 카드 얼굴의 `✏️ 직접 입력` 버튼, 복수 질문 폼의 자유 입력).
- **검증** (`somalib/model-commands/validator.ts` `shapeQuestion`): `ASK_USER_QUESTION`은 선택지 3개 미만·4개 초과,
  첫 번째가 아닌 `recommendedChoiceId`를 거절한다. `recommendedChoiceId`가 없으면 1번이 추천이 된다. 모델이 쓴
  "직접 입력" / "Other" 선택지는 버린다(호스트가 마지막에 붙이므로). 코드 블록 fallback 경로는 검증하지 않는다 — 렌더러가
  추천을 앞에, 직접 입력을 끝에 둔다.
- **대시보드 직접 입력**: 단일 질문의 자유 입력은 `answer-choice`에 `choiceId: '직접입력'`과 그 글로 간다. 그 글이 유저 턴이 된다.
- **입력 대기 = 열린 질문**: Executive Summary의 ⚠️ 후속 작업(`session.followUp`)만으로는 카드를 NEEDS YOU에 두지 않는다
  (`sessionToKanban`). 아무것도 묻거나 움직이지 않을 때(열린 질문·도는 턴·goal 평가·재시도 없음) 호스트가 후속 작업 질문을
  올린다(`src/slack/follow-up-question.ts`, goal stall 질문과 같은 `askUserQuestionFromHost` 경로): 다음 행동 3개, 1번 추천,
  마지막 직접 입력. 판정마다 한 번(`followUp.askedAt`). 트리거는 체인 종료(goal 없는 세션), 요약 판정(`setFollowUpListener`),
  goal 루프 실행 종료(`onRunSettled`, 이어서 일하지 않은 실행만). 후속 작업이 풀리거나 이유가 바뀌면 그 질문을 거둔다.

## 7.10 결정 줄 — 막힌 작업 · 걸린 것 · 되돌릴 수 있나 (#1073, 2026-11-09)

요청(에픽 #1076 P2): 질문 카드 하나만 보고 답할 수 있게, "이 답이 무엇을 막고 있나", "잘못 고르면 되돌릴 수 있나"를
말하는 자리를 둔다. 필드가 없는 질문은 지금과 똑같이 보인다.

- **필드** (모두 선택, 단일 질문과 복수 질문의 각 질문): `blockedWork`(이 답이 막고 있는 작업), `stakes`(걸린 것),
  `reversible`(boolean — `false`는 되돌릴 수 없음), `reversibleWhy`(그 이유). 대부분의 질문에는 필요 없다 — 막히거나
  되돌릴 수 없을 때만 쓴다(`src/local/skills/UIAskUserQuestion/SKILL.md` "Decision lines").
- **정규화** (`normalizeDecisionFields`, `somalib/model-commands/validator.ts`): 한 줄로(공백·줄바꿈 → 공백 하나),
  최대 160자(넘으면 159자 + `…`, 코드 포인트 단위). `reversible`은 boolean 또는 문자열 true/false/yes/no. 그 밖의 값이면
  버리고 이유도 함께 버린다. 같은 함수가 대시보드 투영(`sessionToKanban`)에도 쓰인다. `@soma/slack`은 somalib을
  import하지 않으므로 `packages/slack/src/decision-lines.ts`에 같은 규칙의 사본이 있고(코드 블록 fallback 추출기와
  렌더러 방어), `src/__tests__/decision-fields-parity.test.ts`가 둘을 한 표로 묶는다.
- **품질 경고**: `reversible: false`인데 `reversibleWhy`가 없으면 `checkAskUserQuestionQuality` 경고(거절하지 않음).
- **줄과 순서** — Slack과 대시보드가 같은 말, 같은 순서:
  1. `🚧 막힌 작업 — <blockedWork>`
  2. `⚖️ 걸린 것 — <stakes>`
  3. `⚠️ 되돌릴 수 없음 — <reversibleWhy>` (Slack `*굵게*`, 대시보드 복수 질문 `**굵게**`) 또는 `↩️ 되돌릴 수 있음 — <reversibleWhy>`
- **Slack** (`buildDecisionLinesBlock`): context 블록 하나, mrkdwn 요소 하나, 줄마다 한 필드. 값은 `escapeSlackMrkdwn`.
  값 안의 백틱 세 개 이상은 폭 없는 공백으로 끊는다 — 줄들이 한 요소를 쓰므로 한 값의 ```가 코드 블록을 열어 다음 줄과 경고를 삼키지 못하게. 세 테마 모두 💡 맥락 바로 아래(맥락이 없으면 질문 아래). 복수 질문 폼은 열린 질문의 맥락 아래, 답한 질문은 답(`➜`)
  아래 — 제출 전에 다시 볼 수 있게. 필드가 없으면 블록을 넣지 않는다(바이트 동일 — `choice-decision-lines.test.ts` 스냅샷).
  최악의 텍스트는 3 × (라벨 + 160자 × `&amp;`) ≈ 2.5k자로 3000자 한도 안.
- **표시 언어**: 라벨과 값 사이 ` — `는 표시 번역기의 구분자라, 영어 사용자는 값이 한국어여도 라벨을 영어로 본다
  (`en-text.json`에 라벨만 등록).
- **대시보드**: 투영이 단일 질문의 `context`(전에는 버렸다)와 결정 필드를 싣는다. 클라이언트 `decisionLines(q, md)`가
  단일 질문 카드(`<ui-approval-card>` `description` = 맥락 + 줄, 일반 텍스트)와 복수 질문 폼(`<ui-choice-form>` 질문
  `context` = 줄 + 빈 줄 + 맥락, 마크다운)에 같은 줄을 그린다. 폼에서 줄이 맥락 앞인 이유: 폼은 마크다운을 그리므로 모델이
  닫지 않은 코드 펜스나 목록이 뒤따르는 줄(과 되돌릴 수 없음 경고)을 자기 블록으로 삼킬 수 있다 — 줄을 먼저 두면 모델의
  글이 줄 앞에 오지 않는다(각 줄은 이모지로 시작해 늘 평범한 문단이다). 결정 줄이 있는 질문은 카드 얼굴의 원클릭 답(`quickChoicesOf`)을 끄고
  카드를 열어 답하게 한다. 결정 줄은 질문의 뜻이라 카드 식별자(`acQuestionId`, `mcFormId`)에 들어간다 — 줄이 바뀐
  질문은 다른 카드이고, 줄이 없으면 식별자는 예전과 같다. 식별자는 표시 언어가 바꾸는 라벨이 아니라 필드 값으로 만든다.
- **표면 차이(알려진)**: 값의 인라인 마크다운(`*x*`, `` `x` ``, http 링크)은 Slack mrkdwn과 복수 질문 폼에서는 해석되고,
  단일 질문 카드(일반 텍스트)에서는 글자 그대로다. 줄마다 따로 해석되므로 값이 다른 줄이나 호스트의 경고 라벨을 바꾸지는
  못한다. HTML은 어디서나 escape된다.
- **답 형식은 그대로**: 결정 줄은 사람에게만 보인다. 모델이 받는 답(선택지 id, 복수 질문은 줄마다 `질문: id. 라벨`)은
  같다(`choice-action-handler.test.ts` "#1073 — decision lines never reach the answer").
- **알려진 범위 밖**: 도구 없는 코드 블록 경로의 질문은 지금도 대시보드에 질문 카드가 없다(`pendingQuestion`을
  기록하지 않는다) — Slack 카드에만 결정 줄이 보인다. 관리자 승인 화면의 질문(#1070)도 같은 줄을 보인다: `session-question-admin-approval.ts`가 `normalizeDecisionFields`로 `decision`을 싣고, 클라이언트 `adminApprovalData`가 `decisionLines`로 그린다(맥락 → 결정 줄 → 요청 위치).

## 8. Session/Status Integration

### 8.1 모델 응답이 “선택 대기”로 끝난 경우
`packages/slack/src/pipeline/stream-executor.ts`:
- 이 턴이 질문을 했고(`hasUserChoice` 또는 ASK_USER_QUESTION) 그 질문이 **아직 열려 있으면**:
  - Slack 상태를 `waiting`으로 표시
  - 세션 `activityState`를 `waiting`으로 전환
- "아직 열려 있음"은 `session.actionPanel.waitingForChoice`로 판단한다. 질문을 띄우는 경로가 `true`로 세우고,
  모든 답변 경로(대시보드·Slack 버튼·폼)가 `false`로 내린다. 모델이 아직 스트리밍 중일 때 답변이 먼저 도착하면
  턴 종료 시 이 값이 `false`이므로 `idle`로 끝난다. 예전에는 "이 턴이 질문을 했다"만 보고 `waiting`으로 되돌려,
  질문이 없는 세션이 대시보드 NEEDS YOU 칸에 답변 창 없이 남았다(`stream-executor.choice-answered-mid-turn.test.ts`).

### 8.2 유저가 선택/제출한 경우
Choice/Form 액션 핸들러는:
- 세션 `activityState`를 `working`으로 전환하고
- `messageHandler`로 유저 메시지를 “일반 메시지처럼” Claude로 전달하여 다음 턴을 진행합니다.

유저가 버튼 대신 직접 메시지를 보내면, 그 메시지가 질문의 답이다. 열린 선택(`waitingForChoice`)을 내리고
기록된 질문(`pendingQuestion`)도 지운다 — 대시보드 태스크의 새 지시가 질문을 대체하는 것과 같다
(`task-turn-controller` startChain). 유저의 답이 아닌 턴은 질문을 그대로 둔다: 호스트 턴(goal 계속 진행 등 synthetic, compaction 뒤 재실행되는 호스트 턴 `routeContext.hostTurn`)과 `/compact` 같은 유지보수 턴(SDK 로컬 슬래시 명령).

### 8.3 대시보드에서 답변을 받는 조건 (2026-11-02)
요청: "goal이 10/10이 되서 goal을 계속 진행할지를 묻고 그리고 동시에 유저에게 질문이 올경우 이거 질문에 답하면
에러나서 답변을 못하고 goal을 진행하는 입력을 하면 질문이 사라짐 — 이거 질문에 답해서 자연스럽게 진행되도록 픽스".

카드는 세션이 NEEDS YOU로 보일 때 기록된 질문을 보여 준다. goal의 상한 결정(`pendingGoalDecision`)도 카드를
NEEDS YOU로 만드는데, 그때 세션 자체는 `idle`이다. 질문 뒤에 다른 턴이 돌아 열린 선택이 내려간 경우(재시작,
백그라운드 재개 턴)다. 예전에는 대시보드 단일·복수·추천 일괄 답변이 `activityState === 'waiting'`만 받아서 409
`Session is not waiting for a choice`로 거절했다. 그래서 남은 길은 "계속"뿐이었고, 그러면 goal이 질문을 넘어 돌았다.

`isAnswerableFromDashboard(session, kind)`(`src/slack/actions/choice-action-handler.ts`)가 세 경로의 단일 조건이다:
- `waiting`이면 받는다.
- `idle`이고 같은 종류의 질문(`user_choice` / `user_choices`)이 기록돼 있으면 받는다 — 도는 턴이 없으니 답이 다음 턴을 연다.
- 턴이 도는 중(`working`)이면 거절한다 — 답이 그 턴 위에 얹힌다.

답은 유저 메시지로 들어가므로 `resetGoalContinuationOnUserMessage`가 상한 결정을 끝내고(DM 버튼도 내려감)
카운터를 0으로 되돌린다. 그 턴이 끝나면 goal이 이어진다.

- 선점: 답은 첫 `await` 전에 세션을 `working`으로 바꾼다. 같은 질문에 두 번째 제출(더블 클릭, 카드 답과 추천 일괄 동시)은 409로 거절되고 한 번만 실행된다.
- Slack과 대시보드 사이도 같다: 한 질문에는 답이 한 번만 들어간다. `ChoiceActionHandler`(두 표면이 함께 쓰는 한 인스턴스)가 지금 답을 받는 질문을 세션마다 하나 잡아 둔다(질문 객체 동일성 — 새 질문은 새 객체라 막히지 않는다). Slack 버튼 클릭과 대시보드 답이 첫 `await` 전에 잡고, 이미 잡혀 있으면 Slack은 ephemeral `⏳ 이 질문은 이미 답변을 처리하고 있습니다.`, 대시보드는 409다. Slack 폼 제출은 폼의 `submitting` 잠금을 메모리에서 잡고(끝나면 푼다) 대시보드가 잡은 질문이면 거절하며, 대시보드 복수 선택은 Slack 폼이 제출 중이면 거절한다. 대시보드 답은 기록된 질문이 있어야 한다.
- 되돌리기: 전송이 실패하면 질문과 `waiting`을 되돌리고 저장한다(재시작해도 남는다). 단, 답이 이미 쓰였으면 되돌리지 않는다 — 세션이 선점한 `working`에서 벗어났거나(턴이 돌고 끝남) 더 새 질문이 기록됐으면 새 상태를 그대로 둔다.

## 9. Tests
- 결정 줄(#1073): `somalib/model-commands/ask-decision-lines.test.ts`(스키마·정규화·품질 경고),
  `src/slack/__tests__/choice-decision-lines.test.ts`(Slack 3테마·폼·바이트 동일 스냅샷·50블록·번역),
  `src/conversation/__tests__/dashboard-decision-lines.test.ts`(투영·클라이언트·Slack과 같은 줄),
  `src/__tests__/decision-fields-parity.test.ts`(두 정규화 사본)
- JSON 추출/정규화/Slack 블록 생성 테스트: `src/slack/user-choice-handler.test.ts`
- 스트림에서 choice 감지/폼 생성 테스트: `src/slack/stream-processor.test.ts`

실행:
```bash
npm test
```

