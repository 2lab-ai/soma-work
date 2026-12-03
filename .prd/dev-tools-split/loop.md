# loop — dev-tools split

Status: in-progress · 2026-12-03 · 에픽 #1578 · 스펙 [`43`](../43-dev-tools-split-spec.md) · 구조 [`44`](../44-dev-tools-split-architecture.md)

## 작업 단위

| ID | 단위 | 브랜치 · 워크트리 | 끝 조건 | Status |
|---|---|---|---|---|
| D0 | 스펙 43 · 44 · 워크스트림 + 3엔진 리뷰 | `docs/1578-dev-tools-split-prd` · `.worktrees/docs-1578-dev-tools-split-prd` | 만장일치 · 머지 | 🟡 |
| D1 | dev-tools `gh`의 `account` (44 §1–2) | 미정 | S2–S7 RED→GREEN, A3 무변경, dev 배포 뒤 S4 · S6 · S7 실측 | 🔴 |
| D2 | 호출처 전환 · 옛 도구 안내 (44 §3) | 미정 | S8, 스킬 시험, dev 배포 | 🔴 |
| D3 | 전화 → `phone` MCP (44 §4) | 미정 | S9, 시험 회선 실측 | 🔴 |
| D5 | 옛 GitHub 도구 제거 (44 §6) | 미정 | 43 결정 10 (원장 쓰기 7일 0 + 새 경로 done ≥1 + 참조 0, 모든 대상 호스트) | 🚪 |
| OPS1 | 운영: 개발 봇 호스트의 환경 스킬 승인 · 머지를 `account`로 (레포 밖) | — | 첫 정상 환경 배포의 원장 행 `tool: dev-tools.gh` | 🔴 |
| OPS0 | D1 배포 전: 배포 대상 호스트 셋마다 `github` · `phone` 절이 있는 서버 이름(`isAccountName` 꼴인지), 봇 신원 유무, 그 `github.repos` 레포마다 봇 GET 상태를 잰다(값 · 토큰은 출력하지 않음) | — | 호스트별 표 — 43 결정 10 ④ · D2 전환 조건 (측정됨, 아래 표 — R1을 닫는 커밋에서 이동) | 🟡 |

D5는 시간 조건(7일)을 기다리는 문이다 — 열리기 전에는 끝났다고 하지 않는다. 설정 이동(계획의 D4)은 R1 리뷰로 이 에픽에서 뺐다(43 결정 11).

## 라운드 1 — D0

- 43 · 44 · ssot · loop 작성 (2026-12-03).
- 3엔진 리뷰(grok-4.7 · gpt-6-astra · fable) — 만장일치까지. R1: 셋 다 REVISE → 43 · 44 개정(전화 판정 · 없는 account · argv 키 · A7 무변경 · `envGithub` 검증 이사 · D5 조건 · D4 제외).
  R2: grok APPROVE · gpt-6 REVISE(호스트별 봇 읽기 조건 · S6b 둘로) · fable REVISE(S5 오라클 = 옛 도구와 나란히 비교 · 시그니처 유지) → 개정.
  R3: 만장일치 APPROVE(grok-4.7 · gpt-6-astra · fable, MUST-FIX none). 합의 뒤 결정을 바꾸지 않는 정정(fable R3 권고 넷 · grok D2 끝 조건 ·
  전화 서버 env에서 비밀 저장소 제외 · step 4 집행점 한 곳 사실)을 넣었다.
- 머지 뒤 D1 시작.

## Build facts

- 게이트(문서 PR): `npm run lint:sanitize` 계열 · 문서 링크 검사는 CI가 한다. 코드 단위 게이트는 D1에서 실측해 적는다.
- dev 배포: `deploy-dev` 디스패치, 대상 셋은 `PREVIEW_DEPLOY_TARGETS`.

## OPS0 측정 (2026-12-03, 읽기 전용, 값 · 토큰 출력 없음)

| 호스트 | `github` 절 서버 | `phone` 절 서버 | 봇 신원 | 봇 GET (`github.repos`) |
|---|---|---|---|---|
| 소유자 dev 호스트 (`fable-m5max`) | 0 | 1 (환경 사용자 있음, 이름 꼴 OK) | 있음 (`data/gh`) | — |
| 고객 dev 호스트 (`team-host`) | 2 (각 환경 사용자, 레포 4개, 이름 꼴 OK) | 0 | 있음 (`data/gh`) | 4/4 200 |
| 두 번째 dev 호스트 (`work-m16`) | 0 | 0 | 있음 (`data/gh`) | — |

결정 10 ④는 `github` 절이 있는 유일한 호스트에서 선다. D3 실측(시험 회선)은 소유자 dev 호스트에서 한다.
