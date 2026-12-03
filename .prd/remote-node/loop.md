# loop — remote-node (원격 실행 노드)

Status: in-progress · 2026-12-03 · 기준 커밋 main `f883d6b0` · 에픽 #1524 · #1536 · 스펙 [`41`](../41-remote-node-spec.md) ·
구조 [`42`](../42-remote-node-architecture.md) · 원문 [`ssot.md`](ssot.md) · 닫힌 것 [`loop.done.md`](loop.done.md)

이 파일의 브랜치 · PR 상태 · 수치는 적은 시점의 리드다. 읽는 세션은 `gh pr view` · `git log`로 다시 잰다.

## 작업 단위 — 에픽 1 (#1524)

PR은 리뷰가 모두 끝났다(3엔진 만장일치, 또는 SSOT_4 위임에 따른 마감 확인). 남은 것은 main 병합 · CI 녹색 · 머지 · dev 배포 · 확인이다.
아래 순서대로 하나씩 간다 — 각 PR은 바로 위 PR 위에 쌓여 있었다.

| ID | 단위 | 이슈 · PR · 브랜치 | 끝 조건 | Status |
|---|---|---|---|---|
| RN-4b | MCP 중계가 메인 정책을 거친다 | #1532 · PR #1551 · `feat/1532-node-mcp-relay` | 머지 → ‹dev 호스트› 배포 → 설치본 커밋 = 머지 커밋, 서비스 기동 | 🟡 |
| RN-4c | 노드 카드의 설정 · 폴더 · 업로드 | #1533 · PR #1553 · `feat/1533-node-profile` | base를 main으로 · main 병합 푸시 · CI 녹색 → 머지 → 배포 → 확인 | 🟡 |
| RN-5 | 노드 카드의 쓰기도 메인 정책이 판정 (D7) · 실행 스위치 | #1534 · PR #1564 · `feat/1534-node-write-boundary-dispatch` | 같음 | 🟡 |
| RN-3 | 대기 카드를 내 맥에서 · 기본 실행 위치 (D4 · D5) | #1535 · PR #1571 · `feat/1535-node-user-placement` | 같음 | 🟡 |
| M1 | 오너의 맥에서 실측 — 에픽 1의 완료 조건 | 에픽 #1524 | ‹dev 호스트› 설정에 노드 스위치 두 개를 켜고(디스패처) 오너가 맥에 에이전트를 설치한 뒤 [41 §6 M1](../41-remote-node-spec.md) A42–A45 실측 | 🔴 |
| M2 | ‹일괄 배포 호스트› dev | 매일 19:00 KST 정기 배포 | M1 뒤 그 호스트에서 스위치 꺼짐 = 동작 변화 0 확인 | 🔴 |
| M3 | prod | 오너 지시 | 오너가 지시할 때만 | 🚪 |

## 작업 단위 — 에픽 2 (#1536, M1 뒤, 서로 독립)

| ID | 단위 | 이슈 · 브랜치 | 끝 조건 | Status |
|---|---|---|---|---|
| RN-6 | 노드 카드의 프로세스 · CPU 보기와 일시정지 | #1537 · `feat/1537-node-processes` (진행 중, PR 없음) | [41 §6](../41-remote-node-spec.md) A48 · 시험 V6.1 → 머지 → 배포 → 확인 | 🟡 |
| RN-7 | 코드 변경 · PR 연결 · 파일 · 아티팩트 | #1538 · `feat/1538-node-changes` (진행 중, PR 없음) | A49 · V7.1 | 🟡 |
| RN-8 | 되감기 · 복원 · 요약 | #1539 | A50 · V8.1 | 🔴 |
| RN-9 | 기존 체크아웃 폴더 고르기 (D6 뒷부분) | #1540 | A51 · V9.1 | 🔴 |
| RN-10 | 연결이 끊겨도 이어지기 · 에이전트 자동 갱신 | #1541 | A52 · V10.1 (크면 하위 이슈 둘로) | 🔴 |

## 게이트 대기 · 오너 결정

| ID | 항목 | 어디서 | Status |
|---|---|---|---|
| G1 | 샌드박스 "진짜 끄기" — 에이전트 홈 · 로그인 파일까지 여는 끔 | #1568 | 🚪 |
| G2 | 오너 맥에 에이전트 설치 (M1) — 오너만 할 수 있다 | 에픽 #1524 | 🚪 |

리뷰의 P2/P3는 후속 이슈에 있다: #1545 · #1546 · #1548 · #1550 · #1552 · #1560 · #1568 · #1576. 이 루프의 끝 조건이 아니다.

## 라운드 2 — 머지 열차와 배포 (2026-12-03 ~)

- 규칙(SSOT_6): PR 하나 머지 = ‹dev 호스트› 배포 하나 = 확인 하나. 머지된 PR이 dev에 없는 채로 다음 PR로 가지 않는다.
- 2026-12-03 02:47Z: R1에서 머지된 RN-1 · RN-2a · RN-2b · RN-4a를 main `f883d6b0`로 ‹dev 호스트›에 따라잡아 배포했다(v0.3.166-dev,
  설치본 커밋 = `f883d6b0` 확인). 그 전까지 이 네 머지는 ‹dev 호스트›에 없었다 — SSOT_3 배포 규칙을 어긴 구간.
- 다음: RN-4b → RN-4c → RN-5 → RN-3, 그다음 M1, 그다음 에픽 2.

## Build facts

- 게이트(단위마다): `npx tsc --noEmit` · `npx vitest run src/remote-node src/agent-runtime packages/soma-agent packages/remote-node <바꾼 영역> --pool=forks --maxWorkers=2`
  (`packages/remote-node` · `packages/soma-agent`는 먼저 `npm run build -w @soma/remote-node -w @soma/soma-agent`) · `npx biome check <바꾼 파일>` ·
  정책을 건드리면 `npm run verify:lean` · 번들 경로를 건드리면 `npm run build && npm run stage:bundle && npm run smoke:deploy-bundle && npm run smoke:setup-package`.
- CI(필수): quality-gates(실 CLI 시험 포함) · lean-verify · scan(sanitize) · review-of-legends. 부하로 실패한 시험은 단독 재실행 · `--testTimeout=60000`으로 가른다.
- main의 no-untagged-abort 규칙: 모든 `.abort()`는 이유를 단다. main을 병합하면 이 시험이 새로 걸릴 수 있다.
- 머지: 머지 커밋으로(`gh pr merge <n> --merge`). rebase · force 금지. 다음 PR은 base를 main으로 바꾸고 origin/main을 병합해 따라간다.
- dev 배포: `gh api repos/2lab-ai/soma-work/dispatches -f event_type=deploy-dev -f 'client_payload[targets]=<‹dev 호스트› 러너 라벨>'`.
  배포는 그 호스트의 봇을 재시작한다 — 이 드라이브를 돌리는 봇 세션 자신도 끊기므로, 작업자가 돌고 있지 않을 때만 디스패치하고 재시작 뒤 이어서 확인한다.
- 배포 확인: 설치본 `dist/version.json`의 `commitHash` = 배포한 main 커밋 · 서비스 기동 · 노드 스위치 꺼짐에서 기존 동작 그대로.
- 노드 스위치 기본값은 꺼짐(`remoteNodes.registration` · `remoteNodes.dispatch`) — 켜기 전에는 원격 코드를 읽지 않는다(골든 시험).
