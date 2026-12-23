---
name: using-z
description: "Use when a user request must be routed to the right entry skill (z, zcheck, ztrace, using-epic-tasks), or a session hands over at a phase boundary. Triggers: 'using-z', 'z 라우팅'."
---

# using-z

z 컨트롤러 계열 스킬의 **진입점 선택 가이드 + 세션 핸드오프 프로토콜**. 내부 로직은 각 스킬 파일이 소유. 여기서는 "무엇을 먼저 부를지" + "phase 경계에서 세션을 어떻게 넘길지"만 결정.

## Roles

| 스킬 | 역할 | 호출 |
|---|---|---|
| `z` | 작업 컨트롤러 (phase 0~5). phase0에서 `decision-gate` 호출 → tier 확정 → using-epic-tasks 위임. approve/CI 게이트 오너 | 유저 직접 `$z <URL>` |
| `zcheck` | post-impl CI + 리뷰 게이트 (approve 게이트 아님) | `z` phase3 자동 |
| `ztrace` | 시나리오별 콜스택 설명 | `z` phase4 자동 |
| `es` | 완료 공지 | `z` phase5 자동 |
| `using-epic-tasks` | tier 받아 Case A/B/C 라우팅 (이슈·에픽·서브이슈 구조 규율) | `z` phase0/phase1 자동 |
| `using-zwriting` | 각 산출물 본문의 층 규율 (한 산출물 = 한 층) | using-epic-tasks에서 자동 참조 |
| `decision-gate` | 크기(tier) 판정. 혼자 정할지 유저에게 물을지 gate | `z` phase0 자동, 이후 결정이 생길 때 |

## Decision Table

| 상황 | 진입 | 이유 |
|---|---|---|
| 새 구현 요청 (평문, URL 없음) | `z` → phase0 decision-gate → tier → using-epic-tasks Case A/B/C | 모든 구현 요청의 단일 진입점. tier가 분기 결정 |
| 기존 이슈/PR URL | `z` | 컨트롤러 직행. 이미 이슈·PR 있으면 Case A/B 구조는 고정 |
| 에픽 서브이슈 URL | `z` | 서브이슈 = 단일 작업 단위 |
| `<z-handoff type="plan-to-work">` sentinel 포함 prompt | `z` — phase0 step 0.5에서 감지 → phase2(zwork) 직행 | Handoff #1 결과. clarify/plan 재실행 금지 |
| `<z-handoff type="work-complete">` sentinel 포함 prompt | `z` — phase0 step 0.6에서 감지 → phase5.E(에픽 업데이트) 직행 | Handoff #2 결과. plan 단계 생략 |
| "PR 체크해줘" (독립 CI+리뷰 게이트) | `zcheck` | post-impl 게이트만. approve ≠ 여기서 처리 |
| approve 직전 | `z` (phase4) | approve는 `z` 컨트롤러 소유. `zcheck` 직진 금지 |
| "이 PR 어떻게 작동?" | `ztrace` | 콜스택 단독 |
| 버그 리포트 | `z` (phase0.1 `stv:debug`) | debug 분기 |

## Session Handoff Protocol

> **아래 규칙은 prompt-side 계약이며, 일부는 host가 추가로 강제한다.** 어느 항목이 host로 강제되는지는 §Host가 강제하는 것 표 참고 — 본문은 계약만 정의한다.

z 컨트롤러의 phase 전환 중 **세션 경계**를 넘는 것은 두 지점. `mcp__model-command__run`의 `CONTINUE_SESSION` 명령을 z 자신이 호출해서 새 세션으로 이전한다 — 유저가 "다음 이슈 새로 열어라"를 수동으로 하지 않아도 됨.

### Why session handoff

한 세션이 쌓는 컨텍스트 = {clarify 잡음 + 탐색 중 실패 경로 + 리뷰 피드백 + 구현 잡음}. 단계가 섞이면:

- zwork가 phase0 clarify 단계의 실패 경로를 끌고 다니며 캐시 drift
- 에픽 상위 view에 서브이슈 N개의 구현 잡음이 누적
- "다음 이슈 뭐였지?" 재구성 비용이 매 phase마다 발생

세션을 자르면 **계획은 계획대로, 구현은 구현대로, 에픽은 서브이슈 요약만** 보유 — 역할별 컨텍스트 격리.

### Handoff #1 — plan → work

> **SSOT carriage.** 보내는 쪽은 payload `<z-handoff>` 블록에 두 섹션 — `## SSOT-LIST` (시간 순 raw 인용)과 `## SSOT-TASK-TREE` (ssot-task 레벨만; ssot-subtask는 휘발성이라 carriage 대상 아님) — 을 **항상 넣는다**. 정의는 `zworkflow:using-ssot`. 받는 쪽은 phase0 step 0.5 / 0.6에서 두 섹션을 복원해 세션 전역 SSOT로 보관한다. 없으면 멈추지 않고 `## Original Request Excerpt` + `## Confirmed Plan` + `## Task List`에서 다시 만든다 — host는 두 섹션을 검사하지 않으므로 빠진 블록도 그대로 도착한다. drift 발생 시 그 위에서 Hook 2를 돌린다.
>
> **Trivial 허용.** tier ∈ {`tiny`, `small`}로 트리가 단 1개 ssot-task인 경우, `## SSOT-TASK-TREE`의 본문은 한 줄 — `- [ ] T1 — trivial (1 ssot-task = ## Confirmed Plan)` — 만으로 충분하다.

**트리거**: z phase1에서 (xlarge이거나 에픽이면) 계획이 리뷰를 통과하고, 유저에게 계획을 보여 주고, 이슈 생성(또는 Case A escape의 tiny/small에서는 PR 스캐폴드 범위)까지 끝났을 때. 계획 승인을 기다리지 않는다. 계획에 `zworkflow:decision-gate` §Core Rule이 묻으라고 한 결정이 있으면 그 답을 받은 뒤다.

**선행 검증 (필수)**:

- Case A/B (medium 이상 포함 대부분): **Issue URL 존재**. 없으면 handoff 호출 금지, 유저에게 이유 출력 후 phase1로 돌아감.
- **Case A escape는 매우 제한적**으로만 유효 — **세 조건 모두 충족** 시에만:
  (a) `using-epic-tasks` tier=`tiny`|`small`,
  (b) 원 유저 요청에 "이슈부터 열어라" / "이슈 먼저 만들어줘" / "issue도 남기고" 같은 **명시적·암시적** 선행 이슈 요구가 없음,
  (c) 레포지토리 정책(`CONTRIBUTING.md`·팀 규율·브랜치 보호 룰·PR 템플릿 등)이 "모든 PR은 연결 이슈 필수"를 **요구하지 않음**.
  한 조건이라도 빠지면 escape 불가 → Issue URL 경로로만 진행. 특히 (c)는 레포가 이슈 정책을 강제하면 유저가 말을 안 해도 escape 차단 — 유저 요청만 보고 판단하지 말 것.

이것이 "이슈 없이 PR" 우회 경로의 **구조적 차단선**이고, handoff로 시작한 세션에서는 host도 PR 생성 시점에 같은 조건을 검사한다.

**Payload**:

```json
{
  "commandId": "CONTINUE_SESSION",
  "params": {
    "prompt": "$z phase2 <ISSUE_URL or task-slug>\n\n<z-handoff type=\"plan-to-work\">\n## Issue\n<ISSUE_URL or \"none (Case A escape, tier=tiny|small)\">\n## Parent Epic\n<EPIC_URL or \"none\">\n## Tier\n<tiny|small|medium|large|xlarge>\n## Pipeline Mode\n<interactive|autoz>\n## Escape Eligible\n<true|false>\n## Issue Required By User\n<true|false>\n## Original Request Excerpt\n<원 유저 SSOT instruction 발췌 — 수신 세션이 escape 조건 및 scope를 재검증 가능하게>\n## Repository Policy\n<issue-required: true|false — CONTRIBUTING/policy가 이슈 선행을 요구하는지 여부>\n## SSOT-LIST\n1. <원 유저 raw 메시지 1 — 그대로 인용>\n2. <원 유저 raw 메시지 2 — drift가 있었으면 시간 순>\n## SSOT-TASK-TREE\n- [ ] T1 — <ssot-task, 어느 SSOT 발췌에서 도출되었는지 1줄>\n- [ ] T2 — <ssot-task>\n## Confirmed Plan\n<plan markdown — Goal / Scope / Done>\n## Analysis Artifact\n<problem-analysis HTML URL, or \"none\">\n## Analysis Summary\n<structured trace summary — tier-surface chain + data-store locators; callstack-level tokens allowed HERE only>\n## RED Mapping\n- <RED test id/path> → T<n>[, T<m>]\n## Task List\n- [ ] task 1\n- [ ] task 2\n## Codex Review\n<score: <N>/100 — <verdict> | score: none — no plan review (tier=<tier>)>\n</z-handoff>",
    "resetSession": true,
    "dispatchText": "<ISSUE_URL or task-slug>",
    "forceWorkflow": "z-plan-to-work"
  }
}
```

**Producer-authoritative typed fields** (host persists these verbatim as `session.handoffContext`):

- `## Tier` — `using-epic-tasks` 판정 tier.
- `## Escape Eligible` — Case A 3-condition validation 통과 여부 (단순 마커 존재가 아닌 검증 통과).
- `## Issue Required By User` — 유저 원 요청에 선행 이슈 요구 존재 여부.

**Prompt-only fields** (host parser가 읽지 않는다 — 수신 세션이 raw `<z-handoff>` 블록에서 직접 복원):

- `## SSOT-LIST` / `## SSOT-TASK-TREE` — `zworkflow:using-ssot` 정의. 보내는 쪽은 항상 넣고, 받는 쪽은 없으면 다시 만든다 (위 SSOT carriage).
- `## Pipeline Mode` — `interactive` (기본) 또는 `autoz`. `autoz`면 수신 세션은 z 플로우의 interactive gate를 전부 억제한다 (`zworkflow:autoz` Rule 4가 단일 진실원 — approve 질문과 decision-gate user-ask 전부 trinity consult 또는 자율 수행으로 대체). 게이트가 없어지는 것은 아니다: 머지 전 리뷰는 autoz Rule 8이(xlarge 미만에서는 유일한 리뷰), 승인과 머지는 Rule 5가 맡는다.
- `## Analysis Artifact` / `## Analysis Summary` / `## RED Mapping` — autoz Analysis Step carriage (optional; `zworkflow:autoz` §Analysis Step 정의). `Analysis Summary`와 `RED Mapping`은 **Protocol Rule 6의 구현-토큰 금지에서 예외** — 콜스택/파일 수준 토큰이 이 두 섹션 안에서만 허용된다 (SSOT-LIST의 raw-quote 예외와 동일한 논리). 수신 zwork 세션은 이 필드의 RED 테스트를 재사용·확장하고 artifact URL을 PR body에 링크한다.
- `## Codex Review` — 계획 리뷰의 결과. 리뷰가 돌았으면(xlarge 또는 에픽) `score: <N>/100 — <verdict>`, 돌지 않았으면 `score: none — no plan review (tier=<tier>)`. 돌지 않은 리뷰에 점수를 적지 않는다. host는 이 값을 읽지도 검사하지도 않고, 받는 쪽은 `none`이나 빈 값 때문에 멈추거나 계획을 다시 리뷰하지 않는다.

세 typed-metadata field(`Tier` / `Escape Eligible` / `Issue Required By User`)와 `Pipeline Mode` · `Analysis *` · `RED Mapping` · `Codex Review`는 optional — 누락 시 conservative defaults (tier=null, escapeEligible=false, issueRequiredByUser=true, pipelineMode=interactive, analysis=none, 계획 리뷰=none). tier가 없으면 `zwork`는 xlarge로 본다. 명시할수록 downstream guards가 신뢰할 수 있는 상태를 본다.

**새 세션 z phase0 동작**:

1. prompt에서 `<z-handoff type="plan-to-work">` 탐지
2. clarify / new-task / 계획 리뷰 단계 **스킵** — 앞 세션이 끝냈거나, 크기 때문에 돌리지 않은 것이다
3. 할 일 도구가 있으면 Task List를 등록
4. Issue URL + Parent Epic을 세션 전역 SSOT로 보관 (phase5에서 재사용)
5. **SSOT-LIST + SSOT-TASK-TREE를 세션 전역 SSOT로 복원** (`zworkflow:using-ssot` Hook 3). 이후 drift는 이 트리 위에서 Hook 2로 처리.
6. phase2 (`zworkflow:zwork`) 직행

### Handoff #2 — work → epic (서브이슈인 경우만)

**트리거**:

1. PR이 머지됨 (`z` phase4 step 4)
2. z phase5 종료 직전
3. Handoff #1 payload의 `Parent Epic`이 `none`이 아님 (= 에픽의 서브이슈였음)

**Parent Epic이 `none`이면 Handoff #2 생략** — 단일 이슈 Case A는 phase5에서 `es` 호출 후 세션 종료.

**Payload**:

```json
{
  "commandId": "CONTINUE_SESSION",
  "params": {
    "prompt": "$z epic-update <EPIC_URL>\n\n<z-handoff type=\"work-complete\">\n## Completed Subissue\n<SUBISSUE_URL>\n## PR\n<PR_URL>\n## Summary\n<1-3줄 behavior 요약 — 무엇이 달성되었는지, 파일명/함수명 금지>\n## SSOT-LIST\n1. <원 유저 raw 메시지 1>\n2. <drift 있었으면 시간 순>\n## SSOT-TASK-TREE (final)\n- [x] T1 — <완료된 ssot-task>\n- [x] T2 — <완료된 ssot-task>\n## Remaining Epic Checklist\n- [x] 완료된 서브이슈 타이틀\n- [ ] 남은 서브이슈 타이틀 + URL\n</z-handoff>",
    "resetSession": true,
    "dispatchText": "<EPIC_URL>",
    "forceWorkflow": "z-epic-update"
  }
}
```

**새 세션 z phase0 동작 (phase5.E branch)**:

1. prompt에서 `<z-handoff type="work-complete">` 탐지
2. clarify / plan 단계 **스킵**
3. 에픽 이슈에 Summary를 코멘트로 포스팅
4. 에픽 body Checklist 갱신 (`[ ]` → `[x]` 전환)
5. 하위 이슈 전부 closed + 체크리스트 전부 `[x]` → `using-epic-tasks/reference/github.md`(또는 `jira.md`)의 Epic Done 게이트 검증 후 에픽 close
6. 미완료 서브이슈 있으면 목록만 유저에게 출력. **자동으로 다음 서브이슈의 Handoff #1을 연쇄하지 않음** — 유저가 직접 `$z <next_subissue_url>` 입력하도록 유지.

### Sentinel Grammar

`<z-handoff>` 블록 감지와 파싱 규칙. 느슨한 매칭은 오라우팅/우회 벡터.

1. **Exact form.** 여는 태그는 정확히 `<z-handoff type="plan-to-work">` 또는 `<z-handoff type="work-complete">` — 대소문자 구분, 속성은 쌍따옴표 고정. 변형(대소문자·홑따옴표·공백 변형) 불매칭.
2. **Top-level only.** sentinel은 **dispatched prompt의 최상위 래퍼**로만 인정. 유저가 이슈 코멘트·버그 리포트에 이전 handoff 블록을 **인용**한 경우는 sentinel 아님 — 반드시 handoff 본문이 `$z ...` 커맨드 라인 바로 아래의 최상위 블록이어야 함. 애매하면 sentinel 아님으로 판정 (fall-through to normal phase0).
3. **Closing tag 필수.** 여는 태그는 있으나 `</z-handoff>`가 없으면 **malformed** → safe-stop + 유저 에러 출력. 조용한 fall-through 금지.
4. **Required fields 검증.** `type="plan-to-work"`은 `## Issue`, `## Parent Epic`, `## Task List` 세 섹션 필수. `type="work-complete"`은 `## Completed Subissue`, `## PR`, `## Summary`, `## Remaining Epic Checklist` 네 섹션 필수. 누락 시 malformed → safe-stop. `plan-to-work`의 **optional typed-metadata fields** (producer-authoritative, host가 `session.handoffContext`로 persist): `## Tier`, `## Escape Eligible`, `## Issue Required By User`. **Prompt-only fields** (host parser가 읽지 않는다 — 수신 세션이 raw 블록에서 복원): `## SSOT-LIST`, `## SSOT-TASK-TREE`, `## Pipeline Mode`, `## Analysis Artifact`, `## Analysis Summary`, `## RED Mapping`, `## Codex Review`. host는 이 섹션이 없어도 malformed로 보지 않는다.
5. **Duplicate sentinels.** 한 prompt에 `plan-to-work`와 `work-complete`가 동시 등장하면 **hard error** — 어느 쪽도 선택하지 않고 safe-stop. 같은 type이 두 번 나와도 마찬가지.
6. **원요청 재검증 가능성.** `plan-to-work` 블록은 `## Original Request Excerpt` 필드로 원본 유저 SSOT instruction을 발췌 carrying — 수신 세션이 Case A escape 조건(또는 기타 계약)을 재검증 가능하게.

### Protocol Rules

1. **Handoff #1 선행조건 충족 전 호출 금지** — 조건은 §Handoff #1 "선행 검증"이 단일 진실원 (Issue URL, 또는 3-조건 Case A escape). 미충족 시 handoff 중단 + phase1 복귀.
2. `resetSession: true` 필수. 세션 컨텍스트 누적 금지.
3. **Handoff 예산 — 세션당 자동 1회**. 한 세션은 자동 handoff를 **최대 1회** 발행할 수 있다. 단, handoff로 시작된 **새 세션은 자신의 수명주기에서 다시 1회**를 발행할 수 있다 (phase2 구현 세션이 phase5에서 Handoff #2를 발행하는 것은 이 예산 안). 금지되는 것은: 한 세션 안에서 두 번 이상 발행, 또는 `work-complete` 수신 세션이 다음 서브이슈를 자동 체인으로 발행하는 것.
4. `<z-handoff>` sentinel 없는 prompt는 직접 유저 요청이므로 phase0부터 정상 진행.
5. `forceWorkflow: "z-plan-to-work"` (Handoff #1) 또는 `"z-epic-update"` (Handoff #2) 사용. host가 이 workflow 타입에서 sentinel 존재/유효성/type 매핑을 검증하고, 누락/malformed/mismatch면 safe-stop한다. `"default"`는 결정적 새 세션 진입을 보장하지 않으므로 handoff에 쓰지 않는다.
6. payload의 `<z-handoff>` 블록 안에는 **구현 토큰(파일 경로, 함수명, ENV) 금지** — `using-zwriting` 층 규율. Summary / Plan / SSOT-TASK-TREE 노드 라벨은 behavior 레벨. 예외 두 곳: `## SSOT-LIST`(유저 raw text 인용 — 원문 그대로), `## Analysis Summary` + `## RED Mapping`(콜스택 기반 carriage — 이 두 섹션 안에서만 구현 토큰 허용).

### Host가 강제하는 것

| 항목 | host | prompt 계약 |
|---|---|---|
| handoff로 시작한 세션에서 Issue URL도 유효한 Case A escape도 없는 PR 생성 | `src/hooks/pr-issue-guard.ts`가 막는다 (Bash + MCP) | §Handoff #1 선행 검증 |
| sentinel의 존재 · 형식 · 필수 섹션 · workflow 짝 | 검증하고, 어긋나면 safe-stop | §Sentinel Grammar |
| 세션당 자동 handoff 1회 | 예산이 없으면 멈추고 유저 입력을 기다린다 | Protocol Rule 3 |
| handoff로 연 세션의 dispatch 실패 | 멈추고 handoff 내용과 함께 알린다 | — |
| `## SSOT-LIST` · `## SSOT-TASK-TREE` · `## Pipeline Mode` · `## Analysis Artifact` · `## Analysis Summary` · `## RED Mapping` · `## Codex Review` | 읽지 않는다 | 보내는 쪽이 넣고, 받는 쪽이 raw 블록에서 복원한다. 없으면 SSOT 두 섹션은 다시 만들고 나머지는 기본값을 쓴다 |

## Invariants (general)

1. 진입 스킬 선택은 **Decision Table**을 따른다.
2. 작업을 나누는 크기 판정(`decision-gate` §Sizing)은 **`z` phase0에서 1회만**. using-epic-tasks는 phase0이 전달한 tier를 신뢰 — 재호출 금지 (중복 방지). `zcheck`는 끝난 diff로 리뷰 양만 다시 잰다.
3. approve/CI 게이트 규칙과 "1 서브이슈 = 1 PR" 같은 작업 단위 규율은 각 스킬이 소유 (여기서 복제 금지).
4. `using-epic-tasks`가 Case C 판정 시 `z`는 작업 시작 전 중단 후 유저 분해 승인 대기 (phase0 step 5).
5. Session handoff는 위 **Session Handoff Protocol**을 따른다. z / zwork는 해당 계약을 구현.
