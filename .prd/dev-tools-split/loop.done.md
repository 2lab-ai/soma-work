# loop.done — dev-tools split (append-only)

Loop: ./loop.md · 라운드를 닫을 때마다 맨 아래에 블록 하나를 붙인다. 위쪽은 고치지 않는다.

## R1 — closed 2026-12-03

- 측정: D0 ✅ · D1 ✅ · OPS0 ✅ · 결과: 스펙 머지, dev-tools `gh`의 `account`(환경 승인 · 머지)와 계정 목록이 dev 호스트 셋에 배포됨 · 닫은 행: D0, D1, OPS0 · PR #1580, #1585

### Closed rows

| ID | 단위 | 끝 조건 | Status | 리시트 |
|---|---|---|---|---|
| D0 | 스펙 43 · 44 · 워크스트림 + 3엔진 리뷰 | 만장일치 · 머지 | ✅ | trinity R3 만장일치(MUST-FIX none) · PR #1580 머지 `f883d6b0d` |
| D1 | dev-tools `gh`의 `account` (44 §1–2) + 계정 목록(D1c) | S2–S7 RED→GREEN, A3 · A7 무수정, dev 배포 뒤 S4 · S6 · S7 실측 | ✅ | PR #1585 머지 `9674c7e8a` · 게이트 vitest 2556 · tsc 0 · lean `--check` ok · CI 녹색 · trinity 머지 게이트 R2 만장일치 · dev 배포 run 47032879566 성공(호스트 셋) · 실측(고객 dev 호스트, GitHub 쓰기 0): `tools/list` 계정 목록 · S6a · S6b · S7 · S4 거절 · 봇 경로 무변경 |
| OPS0 | 배포 대상 호스트 셋의 `github` · `phone` 절 · 봇 신원 · 봇 GET | 호스트별 표 | ✅ | 아래 표 |

### Round section (as it was in loop.md)

## 라운드 1 — D0

- 43 · 44 · ssot · loop 작성 (2026-12-03).
- 3엔진 리뷰(grok-4.7 · gpt-6-astra · fable) — 만장일치까지. R1: 셋 다 REVISE → 43 · 44 개정(전화 판정 · 없는 account · argv 키 · A7 무변경 · `envGithub` 검증 이사 · D5 조건 · D4 제외).
  R2: grok APPROVE · gpt-6 REVISE(호스트별 봇 읽기 조건 · S6b 둘로) · fable REVISE(S5 오라클 = 옛 도구와 나란히 비교 · 시그니처 유지) → 개정.
  R3: 만장일치 APPROVE(grok-4.7 · gpt-6-astra · fable, MUST-FIX none). 합의 뒤 결정을 바꾸지 않는 정정(fable R3 권고 넷 · grok D2 끝 조건 ·
  전화 서버 env에서 비밀 저장소 제외 · step 4 집행점 한 곳 사실)을 넣었다.
- 머지 뒤 D1 시작.

- D1 (2026-12-03): D1a 패키지(공유 env-github · 해석기 · account 경로) · D1b 정책(step 1b · `envToolScope` step 4 · builder env · Lean 벡터 13) · D1c 계정 목록. #1551(원격 노드 중계)이 먼저 머지돼 `policyContext`로 옮겨진 step 4에 D1b 변경을 다시 넣었다(별도 리뷰 APPROVE).
  리뷰 R1: gpt-6 줄바꿈 주장 — dist 실행으로 반박(시험 고정), grok `.` 조각 — `allowedRepo`가 이미 거절, 해석기도 수정. R2 만장일치.

## OPS0 측정 (2026-12-03, 읽기 전용, 값 · 토큰 출력 없음)

| 호스트 | `github` 절 서버 | `phone` 절 서버 | 봇 신원 | 봇 GET (`github.repos`) |
|---|---|---|---|---|
| 소유자 dev 호스트 | 0 | 1 (환경 사용자 있음, 이름 꼴 OK) | 있음 (`data/gh`) | — |
| 고객 dev 호스트 (`team-host`) | 2 (각 환경 사용자, 레포 4개, 이름 꼴 OK) | 0 | 있음 (`data/gh`) | 4/4 200 |
| 두 번째 dev 호스트 | 0 | 0 | 있음 (`data/gh`) | — |

결정 10 ④는 `github` 절이 있는 유일한 호스트에서 선다. D3 실측(시험 회선)은 소유자 dev 호스트에서 한다.

## R2 — closed 2026-12-03

- 측정: D2 ✅ · D3 ✅ · 결과: 스킬 · 배포 프롬프트가 봇 `gh`로 읽고, 옛 GitHub 도구에 안내가 붙고, 전화가 `phone` MCP로 옮겨져 dev 호스트 셋에 배포됨 · 닫은 행: D2, D3 · PR #1588, #1590

### Closed rows

| ID | 단위 | 끝 조건 | Status | 리시트 |
|---|---|---|---|---|
| D2 | 호출처 전환 · 옛 도구 안내 (44 §3) | S8, 스킬 시험, dev 배포 뒤 옛 도구 응답에 안내 블록 | ✅ | #1588 `8de8dd422` · 게이트 1376 · 외부 리뷰 APPROVE · CI 녹색 · 배포 run 47036781498 · 실측 위 라운드 절 |
| D3 | 전화 → `phone` MCP (44 §4) | S9, dev 배포 뒤 `tools/list` · `calls` 실측 | ✅ | #1590 `098916216` · 게이트 2117 · lean `--check` ok · 외부 리뷰 APPROVE · CI 녹색(재실행 1) · 배포 run 47045370645 · 실측 위 라운드 절 |

### Round section (as it was in loop.md)

## 라운드 2 — D2 · D3

- D2: 게이트 1376 통과 · 외부 리뷰 APPROVE · CI 대기 → 머지 · dev 배포 · 실측.
- D3: 게이트 1830 + phone 서비스 161 통과 · 외부 리뷰 APPROVE(권고: 비밀 두 개짜리 절 시험 → 추가) · CI 대기 → 머지 · dev 배포 · 실측.
- 결과: D2 #1588 머지 `8de8dd422` · 배포 run 47036781498 · 실측(고객 dev 호스트): 옛 도구 설명 앞 "Going away", `gh_pr view` 2블록(첫 블록 JSON 그대로), 배포된 스킬 · 프롬프트에 `gh_read` 0. D3 #1590 머지 `098916216` · 배포 run 47045370645 · 실측: 두 호스트 server-tools `tools/list`에 전화 도구 없음(13개), phone `call` · `calls`(line) 노출, 회선 있는 호스트에서 `calls` 읽기 OK, 회선 없는 호스트 거절. 실제 발신 없음.
- 리뷰: D2 · D3 외부 리뷰 APPROVE(D3 권고 — 비밀 두 개 절 시험 추가). D3 CI quality-gates 1회 실패 = 무관한 `session-registry-sleep-warning-ts` 뒷정리 경쟁(ENOTEMPTY), 재실행 통과.

## R3 — closed 2026-12-03

- 측정: D3-call ⚫ · 결과: 실제 발신 시험을 소유자 결정으로 하지 않음 · 닫은 행: D3-call

### Closed rows

| ID | 단위 | 끝 조건 | Status | 리시트 |
|---|---|---|---|---|
| D3-call | 전화 실제 발신 1회 (S9 끝) | 소유자가 정한 번호로 `call` → 대화록 · 원장 `phone.call` | ⚫ | 소유자 SSOT_6 "걸지 마라" — S9는 `calls` 읽기 · 도구 목록 · 권한 시험으로 닫음 |

### Round section (as it was in loop.md)

- D3-call은 문이었다: 실제 전화는 돈이 들고 사람에게 닿는다 — 번호는 소유자가 정한다. 2026-12-03 소유자가 걸지 않기로 했다.
