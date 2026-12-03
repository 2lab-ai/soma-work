# loop — dev-tools split

Status: in-progress · 2026-12-03 · 에픽 #1578 · 스펙 [`43`](../43-dev-tools-split-spec.md) · 구조 [`44`](../44-dev-tools-split-architecture.md) · 닫힌 것 = [`loop.done.md`](loop.done.md)

## 작업 단위

| ID | 단위 | 브랜치 · PR | 끝 조건 | Status |
|---|---|---|---|---|
| D2 | 호출처 전환 · 옛 도구 안내 (44 §3) | `feat/1578-callers` · #1588 | S8, 스킬 시험, dev 배포 뒤 옛 도구 응답에 안내 블록 | 🟡 |
| D3 | 전화 → `phone` MCP (44 §4) | `feat/1578-phone-mcp` · #1590 | S9, dev 배포 뒤 phone · server-tools `tools/list`, `calls` 실측; 실제 발신은 소유자가 정한 번호로만 | 🟡 |
| OPS1 | 운영: 고객 dev 호스트의 환경 스킬 승인 · 머지를 `account`로 (레포 밖) | — | 첫 정상 환경 배포의 원장 행 `tool: dev-tools.gh` | 🚪 |
| D5 | 옛 GitHub 도구 제거 (44 §6) | — | 43 결정 10 (원장 쓰기 7일 0 + 새 경로 done ≥1 + 참조 0 + 봇 읽기, 모든 대상 호스트) | 🚪 |

- OPS1은 문이다: 2026-12-03 환경 스킬 파일 수정이 운영 세션의 자동 모드 분류기에서 거절됐다(공용 봇 데이터). 소유자 결정 대기.
  옛 `gh_pr`는 그대로 동작하고 D2가 안내를 붙이므로 끊기는 흐름은 없다.
- D5는 OPS1과 7일 관측을 기다리는 문이다 — 열리기 전에는 끝났다고 하지 않는다. 설정 이동(계획의 D4)은 이 에픽에서 뺐다(43 결정 11).
- 계정 추가(2026-12-03 소유자): 봇 PR 승인용 계정을 환경 계정과 같은 자리(`github` 절)에 둬서 `account`로 고른다. 계정 목록은 도구 설명에 나온다(D1c).

## 라운드 2 — D2 · D3

- D2: 게이트 1376 통과 · 외부 리뷰 APPROVE · CI 대기 → 머지 · dev 배포 · 실측.
- D3: 게이트 1830 + phone 서비스 161 통과 · 외부 리뷰 APPROVE(권고: 비밀 두 개짜리 절 시험 → 추가) · CI 대기 → 머지 · dev 배포 · 실측.

## Build facts

- 게이트: `npm run build:packages` → `npx tsc --noEmit` → vitest(단위별 경로) → `bash scripts/verification/lean-verify.sh --check` → biome. 새 파일은 커밋해야 import graph 추출이 본다.
- 로컬 vitest의 `src/phone` 타임아웃 · 원격 노드 실CLI 시험 · soma-agent 실행 게이트 시험은 호스트 부하에서 흔들린다(기준선에서도 실패, 단독 실행 · CI 통과).
- dev 배포: `repository_dispatch` `deploy-dev`, `client_payload.targets` = dev 호스트 셋의 러너 라벨.
