# loop — dev-tools split

Status: in-progress · 2026-12-03 · 에픽 #1578 · 스펙 [`43`](../43-dev-tools-split-spec.md) · 구조 [`44`](../44-dev-tools-split-architecture.md) · 닫힌 것 = [`loop.done.md`](loop.done.md)

## 작업 단위

| ID | 단위 | 브랜치 · PR | 끝 조건 | Status |
|---|---|---|---|---|
| OPS1 | 운영: 고객 dev 호스트의 환경 스킬 승인 · 머지를 `account`로 (레포 밖) | — | 첫 정상 환경 배포의 원장 행 `tool: dev-tools.gh` | 🚪 |
| D5 | 옛 GitHub 도구 제거 (44 §6) | — | 43 결정 10 (원장 쓰기 7일 0 + 새 경로 done ≥1 + 참조 0 + 봇 읽기, 모든 대상 호스트) | 🚪 |
| D3-call | 전화 실제 발신 1회 (S9 끝) | — | 소유자가 정한 번호로 `call` → 대화록 · 원장 `phone.call` | 🚪 |

- OPS1은 문이다: 2026-12-03 환경 스킬 파일 수정이 운영 세션의 자동 모드 분류기에서 거절됐다(공용 봇 데이터). 소유자 결정 대기.
  옛 `gh_pr`는 안내를 붙여 그대로 동작하므로 끊기는 흐름은 없다. 고객 dev 호스트에서 `gh_pr`를 부르는 스킬 파일 11개(운영 측정).
- D5는 OPS1과 7일 관측을 기다리는 문이다 — 열리기 전에는 끝났다고 하지 않는다.
- D3-call은 문이다: 실제 전화는 돈이 들고 사람에게 닿는다 — 번호는 소유자가 정한다.

## Build facts

- 게이트: `npm run build:packages` → `npx tsc --noEmit` → vitest(단위별 경로) → `bash scripts/verification/lean-verify.sh --check` → biome. 새 파일은 커밋해야 import graph 추출이 본다.
- 로컬 vitest의 `src/phone` 타임아웃 · 원격 노드 실CLI 시험 · soma-agent 실행 게이트 시험은 호스트 부하에서 흔들린다(기준선에서도 실패, 단독 실행 · CI 통과). CI의 `session-registry-sleep-warning-ts` 뒷정리 ENOTEMPTY도 같은 부류(재실행 통과).
- dev 배포: `repository_dispatch` `deploy-dev`, `client_payload.targets` = dev 호스트 셋의 러너 라벨.
