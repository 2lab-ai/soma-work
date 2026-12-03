# loop — dev-tools split

Status: in-progress · 2026-12-03 · 에픽 #1578 · 스펙 [`43`](../43-dev-tools-split-spec.md) · 구조 [`44`](../44-dev-tools-split-architecture.md) · 닫힌 것 = [`loop.done.md`](loop.done.md)

## 작업 단위

| ID | 단위 | 브랜치 · PR | 끝 조건 | Status |
|---|---|---|---|---|
| OPS1 | 운영: 고객 dev 호스트의 환경 스킬 승인 · 머지를 `account`로 (레포 밖) | — | 첫 정상 환경 배포의 원장 행 `tool: dev-tools.gh` (done) | 🟡 |
| D5 | 옛 GitHub 도구 제거 (44 §6) | — | 43 결정 10 (원장 쓰기 7일 0 + 새 경로 done ≥1 + 참조 0 + 봇 읽기, 모든 대상 호스트) | 🚪 |

- OPS1 (2026-12-03, 소유자 SSOT_6 "허용할 테니 바꿔라"): 고객 dev 호스트의 환경 · 개인 스킬 파일 11개가 승인을 `account`로 하도록 바뀌었다
  (전환 기간에는 조건이 아닌 이유로 실패할 때만 `gh_pr` 1회). 남은 것 = 관측: 다음 정상 환경 배포에서 원장에 `tool: dev-tools.gh` done 행이
  생기는지. 이 행이 S2 · S3의 실측이다 — 지금까지의 배포 후 실측은 MCP 서버를 손으로 띄워 한 것이라, 실세션에서 빌더가 dev-tools에
  설정 · 비밀 · 원장 · 요청자 env를 넘기는지는 단위 시험만 덮는다. done 행 없이 `gh_pr` 행만 생기면 그 배선을 먼저 본다(대체 경로가 가린다).
- D5는 OPS1 관측과 7일을 기다리는 문이다 — 열리기 전에는 끝났다고 하지 않는다. D5 때 호스트의 대체 문장 7줄도 지운다.
- D3 실제 발신 시험은 하지 않는다(소유자 SSOT_6 "걸지 마라") — S9는 `calls` 읽기 · 도구 목록 · 권한 시험으로 닫았다.

## Build facts

- 게이트: `npm run build:packages` → `npx tsc --noEmit` → vitest(단위별 경로) → `bash scripts/verification/lean-verify.sh --check` → biome. 새 파일은 커밋해야 import graph 추출이 본다.
- 로컬 vitest의 `src/phone` 타임아웃 · 원격 노드 실CLI 시험 · soma-agent 실행 게이트 시험은 호스트 부하에서 흔들린다(기준선에서도 실패, 단독 실행 · CI 통과). CI의 `session-registry-sleep-warning-ts` 뒷정리 ENOTEMPTY도 같은 부류(재실행 통과).
- dev 배포: `repository_dispatch` `deploy-dev`, `client_payload.targets` = dev 호스트 셋의 러너 라벨.
