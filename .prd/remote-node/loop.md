# loop — remote-node (원격 실행 노드)

Status: in-progress · 2026-12-03 · 기준 커밋 main `81500625` · 에픽 #1524 · #1536 · 스펙 [`41`](../41-remote-node-spec.md) ·
구조 [`42`](../42-remote-node-architecture.md) · 원문 [`ssot.md`](ssot.md) · 닫힌 것 [`loop.done.md`](loop.done.md)

이 파일의 브랜치 · PR 상태 · 수치는 적은 시점의 리드다. 읽는 세션은 `gh pr view` · `git log`로 다시 잰다.

## 작업 단위 — 에픽 1 (#1524)

에픽 1의 구현 PR은 모두 머지 · 배포됐다(닫힌 행은 [`loop.done.md`](loop.done.md) R1–R4). 남은 것은 M1이다.

| ID | 단위 | 이슈 · PR · 브랜치 | 끝 조건 | Status |
|---|---|---|---|---|
| RN-2c | 설치 원스크립트 — macOS · Linux, 선행 도구 멱등 설치, 재실행 멱등, 원격 로그인에서도 서비스 (SSOT_8) | #1610 · `feat/1610-one-script-installer` | 3엔진 리뷰 · CI 녹색 → 머지 → ‹dev 호스트› 배포 → 확인 | 🟡 |
| M1 | 오너의 맥에서 실측 — 에픽 1의 완료 조건 | 에픽 #1524 | RN-2c 설치기로 G2(오너 맥에 에이전트 설치) → [41 §6 M1](../41-remote-node-spec.md) A42–A45 실측, 결과를 #1524에 | 🔴 |
| M2 | ‹일괄 배포 호스트› dev | 매일 19:00 KST 정기 배포 | M1 뒤 그 호스트에서 스위치 꺼짐 = 동작 변화 0 확인 | 🔴 |
| M3 | prod | 오너 지시 | 오너가 지시할 때만 | 🚪 |

## 작업 단위 — 에픽 2 (#1536, M1 뒤, 서로 독립)

| ID | 단위 | 이슈 · 브랜치 | 끝 조건 | Status |
|---|---|---|---|---|
| RN-6 | 노드 카드의 프로세스 · CPU 보기와 일시정지 | #1537 · PR #1607 (3엔진 R4 만장일치 · CI 녹색, 머지는 M1 뒤) | [41 §6](../41-remote-node-spec.md) A48 · 시험 V6.1 → 머지 → 배포 → 확인 | 🟡 |
| RN-7 | 코드 변경 · PR 연결 · 파일 · 아티팩트 | #1538 · PR #1611 (구현 · V7.1 로컬 통과, 리뷰 중, 머지는 M1 · RN-6 뒤) | A49 · V7.1 | 🟡 |
| RN-8 | 되감기 · 복원 · 요약 | #1539 | A50 · V8.1 | 🔴 |
| RN-9 | 기존 체크아웃 폴더 고르기 (D6 뒷부분) | #1540 | A51 · V9.1 | 🔴 |
| RN-10 | 연결이 끊겨도 이어지기 · 에이전트 자동 갱신 | #1541 | A52 · V10.1 (크면 하위 이슈 둘로) | 🔴 |

## 게이트 대기 · 오너 결정

| ID | 항목 | 어디서 | Status |
|---|---|---|---|
| G1 | 샌드박스 "진짜 끄기" — 에이전트 홈 · 로그인 파일까지 여는 끔 | #1568 | 🚪 |
| G2 | 오너 맥에 에이전트 설치 (M1) — 오너만 할 수 있다 | 에픽 #1524 | 🚪 |
| G3 | ‹dev 호스트› `config.json`에 `remoteNodes` 스위치 두 개 — SSOT_7 위임으로 봇이 켰다(2026-12-04, v0.3.185-dev 기동 로그 registration · dispatch on, install.sh 200) | 에픽 #1524 | 🟡 |

리뷰의 P2/P3는 후속 이슈에 있다: #1545 · #1546 · #1548 · #1550 · #1552 · #1560 · #1568 · #1576. 이 루프의 끝 조건이 아니다.

## 라운드 5 — M1, 그동안 에픽 2 준비 (2026-12-03 ~)

- 규칙(SSOT_6): PR 하나 머지 = ‹dev 호스트› 배포 하나 = 확인 하나. 머지된 PR이 dev에 없는 채로 다음 PR로 가지 않는다.
- 순서: G3 → G2 → M1 실측 → 에픽 2 머지. 오너 단계를 기다리는 동안 에픽 2 브랜치는 구현 · 리뷰까지 하고 머지는 M1 뒤에 한다.

## Build facts

- 게이트(단위마다): `npx tsc --noEmit` · `npx vitest run src/remote-node src/agent-runtime packages/soma-agent packages/remote-node <바꾼 영역> --pool=forks --maxWorkers=2`
  (`packages/remote-node` · `packages/soma-agent`는 먼저 `npm run build -w @soma/remote-node -w @soma/soma-agent`) · `npx biome check <바꾼 파일>` ·
  정책을 건드리면 `npm run verify:lean` · 번들 경로를 건드리면 `npm run build && npm run stage:bundle && npm run smoke:deploy-bundle && npm run smoke:setup-package`.
- CI(필수): quality-gates(실 CLI 시험 포함) · lean-verify · scan(sanitize) · review-of-legends. 부하로 실패한 시험은 단독 재실행 · `--testTimeout=60000`으로 가른다.
  quality-gates 한도는 45분이다(#1602): 호스티드 맥 VM은 빠르면 빌드 ~60 s · 시험 ~18–21분, 느리면 빌드 ~140–180 s · 시험 ~26–30분.
  로컬 `*.real-cli` 시험은 작업 폴더가 `/tmp` 아래면 노드가 CLI를 띄우지 않아 실패한다 — CI가 판정한다.
- main의 no-untagged-abort 규칙: 모든 `.abort()`는 이유를 단다. main을 병합하면 이 시험이 새로 걸릴 수 있다.
- 머지: 머지 커밋으로(`gh pr merge <n> --merge`). rebase · force 금지. 다음 PR은 base를 main으로 바꾸고 origin/main을 병합해 따라간다.
- dev 배포: `gh api repos/2lab-ai/soma-work/dispatches -f event_type=deploy-dev -f 'client_payload[targets]=<‹dev 호스트› 러너 라벨>'`.
  배포는 그 호스트의 봇을 재시작한다 — 이 드라이브를 돌리는 봇 세션 자신도 끊기므로, 작업자가 돌고 있지 않을 때만 디스패치하고 재시작 뒤 이어서 확인한다.
- 배포 확인: 설치본 `dist/version.json`의 `commitHash` = 배포한 main 커밋 · 서비스 기동 · 노드 스위치 꺼짐에서 기존 동작 그대로.
- 노드 스위치 기본값은 꺼짐(`remoteNodes.registration` · `remoteNodes.dispatch`) — 켜기 전에는 원격 코드를 읽지 않는다(골든 시험).
