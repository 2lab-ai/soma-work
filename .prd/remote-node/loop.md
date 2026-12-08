# loop — remote-node (원격 실행 노드)

Status: in-progress · 2026-12-07 · 기준 커밋 main `11cf20d8` · 에픽 #1524 · #1536 · 스펙 [`41`](../41-remote-node-spec.md) ·
구조 [`42`](../42-remote-node-architecture.md) · 원문 [`ssot.md`](ssot.md) · 닫힌 것 [`loop.done.md`](loop.done.md)

이 파일의 브랜치 · PR 상태 · 수치는 적은 시점의 리드다. 읽는 세션은 `gh pr view` · `git log`로 다시 잰다.

## 작업 단위 — 에픽 1 (#1524)

에픽 1의 구현 PR은 모두 머지 · 배포됐다(닫힌 행은 [`loop.done.md`](loop.done.md) R1–R4, RN-2c는 이 라운드에 닫혔다). 남은 것은 M1이다.

| ID | 단위 | 이슈 · PR · 브랜치 | 끝 조건 | Status |
|---|---|---|---|---|
| M1 | 오너의 맥에서 실측 — 에픽 1의 완료 조건 | 에픽 #1524 | G2 끝남(2026-12-07). 오너가 `node default <노드 id>`로 새 카드를 그 맥에 두면 실측 카드(노드 카드가 커밋 · PR까지)로 [41 §6 M1](../41-remote-node-spec.md) A42 · A43 · A45를 재고, A44는 맥을 끈 뒤 대시보드로. 결과를 #1524에 | 🟡 |
| M2 | ‹일괄 배포 호스트› dev | 매일 19:00 KST 정기 배포 | M1 뒤 그 호스트에서 스위치 꺼짐 = 동작 변화 0 확인 | 🔴 |
| M3 | prod | 오너 지시 | 오너가 지시할 때만 | 🚪 |

## 작업 단위 — 에픽 2 (#1536, M1 뒤, 서로 독립)

| ID | 단위 | 이슈 · 브랜치 | 끝 조건 | Status |
|---|---|---|---|---|
| RN-6 | 노드 카드의 프로세스 · CPU 보기와 일시정지 | #1537 · PR #1607 (3엔진 R4 만장일치 · CI 녹색, 머지는 M1 뒤) | [41 §6](../41-remote-node-spec.md) A48 · 시험 V6.1 → 머지 → 배포 → 확인 | 🟡 |
| RN-7 | 코드 변경 · PR 연결 · 파일 · 아티팩트 | #1538 · PR #1611 (3엔진 R5 만장일치 `c28fc209`, main 병합 `5649fc9c`, 머지는 M1 · RN-6 뒤) | A49 · V7.1 | 🟡 |
| RN-8 | 되감기 · 복원 · 요약 | #1539 | A50 · V8.1 | 🔴 |
| RN-9 | 기존 체크아웃 폴더 고르기 (D6 뒷부분) | #1540 | A51 · V9.1 | 🔴 |
| RN-10 | 연결이 끊겨도 이어지기 · 에이전트 자동 갱신 | #1541 | A52 · V10.1 (크면 하위 이슈 둘로) | 🔴 |

## 게이트 대기 · 오너 결정

| ID | 항목 | 어디서 | Status |
|---|---|---|---|
| G1 | 샌드박스 "진짜 끄기" — 에이전트 홈 · 로그인 파일까지 여는 끔 | #1568 | 🚪 |
| G3 | ‹dev 호스트› `config.json`에 `remoteNodes` 스위치 두 개 — SSOT_7 위임으로 봇이 켰다(2026-12-04, v0.3.185-dev 기동 로그 registration · dispatch on, install.sh 200) | 에픽 #1524 | 🟡 |

리뷰의 P2/P3는 후속 이슈에 있다: #1545 · #1546 · #1548 · #1550 · #1552 · #1560 · #1568 · #1576. 이 루프의 끝 조건이 아니다.

## 라운드 5 — M1, 그동안 에픽 2 준비 (2026-12-03 ~)

- 규칙(SSOT_6): PR 하나 머지 = ‹dev 호스트› 배포 하나 = 확인 하나. 머지된 PR이 dev에 없는 채로 다음 PR로 가지 않는다.
- 순서: G3 → G2 → M1 실측 → 에픽 2 머지. 오너 단계를 기다리는 동안 에픽 2 브랜치는 구현 · 리뷰까지 하고 머지는 M1 뒤에 한다.
- 2026-12-04: 오너가 옛 설치기로 원격 로그인에서 G2를 시도 — 등록은 됐으나 `launchctl bootstrap` 125(원격 로그인에는 `gui/<uid>`가 없다)로
  설치기가 자격 증명까지 되돌렸고, 같은 줄의 재실행은 이미 쓴 토큰이라 401. 이를 SSOT_8(원스크립트)로 받아 RN-2c를 열었다.
- RN-2c 리뷰는 다섯 라운드였다. 중심 결함: 원격 설치 뒤 데스크톱 로그인 시 gui · user 두 도메인 동시 로드, 등록 토큰의 argv 노출(→ `SOMA_AGENT_TOKEN`),
  롤백이 사용자 crontab 전체를 되돌림, 링크된 `bin/` · `node/`, 서비스 전환 실패 뒤 옛 에이전트 복구. 남은 비차단 지적은 #1610 후속으로 둔다.
- 2026-12-04 07:4xZ: CI의 루트 `tsc`가 Node 20 기본 힙(~2 GB)에서 OOM(모든 브랜치가 ~2.3 GB 사용) → PR #1619로 tsc 4 GB 힙,
  머지 `59358972` → 08:21Z ‹dev 호스트› 배포(v0.3.187-dev) 확인.
- 2026-12-04 08:40Z: RN-2c PR #1616 머지(`ed578c58`) → 08:42Z ‹dev 호스트› 배포(v0.3.188-dev) 확인. 이어 G2를 오너 작업 카드로 냈다.
- 2026-12-04: 원격 로그인 설치가 서비스 단계에서 또 막힐 원인을 실측으로 찾았다 — `user/<uid>` 도메인은 plist에 `LimitLoadToSessionType`
  Background가 없으면 `bootstrap`이 5로 거부한다. PR #1629(3엔진 만장일치, `af247446`) → ‹dev 호스트› 배포(v0.3.192-dev), 서빙 install.sh의 번들에 반영 확인.
- 2026-12-07 07:11Z: G2 끝 — 오너가 새 토큰으로 설치 한 줄을 원격 로그인에서 돌려 `user/<uid>`에 적재 · 등록(`node_533fcf6315cd32e7`) · 온라인.
  08:41Z ‹dev 호스트› 재시작 뒤 에이전트가 스스로 다시 붙었다. 12-04 첫 시도의 행(`node_aed5ba39a8c55862`, 접속한 적 없음)은 남아 있다(오너가 지울 수 있다).
- 2026-12-07: 설정 노드 탭이 목록을 페이지 로드 때 한 번만 읽어 새 노드가 안 보였다 → PR #1633(4라운드 만장일치, `05e0bcd5`) → 배포(v0.3.195-dev) 확인.
- 2026-12-07: 같은 이름 노드 둘(위 두 행)에서 이름으로 찾으면 첫 행(오프라인)을 골랐다 → PR #1634(2라운드 만장일치, `11cf20d8`). 배포는 같은 호스트에서
  오너의 다른 카드가 도는 동안 미뤘다(재시작이 그 카드를 끊는다).
- RN-7(#1611)은 다섯 라운드 끝에 만장일치. 라운드 중 디스패처의 지시 오류 두 건(F5 "답 못 하는 노드 = 공유", G2 "배치 저장소만 조회")이
  회귀를 낳아 되돌렸다 — 호스트 토큰의 데이터 범위는 Slack 사용자 사이의 경계가 아니다(메인 카드 턴이 이미 같은 토큰을 쓴다).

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
