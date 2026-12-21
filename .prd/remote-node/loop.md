# loop — remote-node (원격 실행 노드)

Status: in-progress · 2026-12-21 · 기준 커밋 main `040cdface` · 에픽 #1524 · #1536 · 스펙 [`41`](../41-remote-node-spec.md) ·
구조 [`42`](../42-remote-node-architecture.md) · 원문 [`ssot.md`](ssot.md) · 닫힌 것 [`loop.done.md`](loop.done.md)

이 파일의 브랜치 · PR 상태 · 수치는 적은 시점의 리드다. 읽는 세션은 `gh pr view` · `git log`로 다시 잰다.

## 작업 단위 — 에픽 1 (#1524)

M1 · M2까지 끝났다(닫힌 행은 [`loop.done.md`](loop.done.md) R1–R5). 남은 것은 오너가 지시할 때의 prod뿐이다.

| ID | 단위 | 이슈 · PR · 브랜치 | 끝 조건 | Status |
|---|---|---|---|---|
| M3 | prod | 오너 지시 | 오너가 지시할 때만 | 🚪 |

## 작업 단위 — 에픽 2 (#1536)

구현은 다 머지 · 배포됐다(RN-6 · RN-7 · RN-8a · RN-9 → loop.done.md R5, RN-8b · RN-10a · RN-10b → R6). 남은 것은 오너 노드 위의 실측 둘이다.
둘 다 오너 노드 에이전트가 0.6.0이어야 한다 — 지금 0.4.0이라 자기 갱신(0.5.0부터)도 아직 못 한다. 오너가 설치 줄을 한 번 다시 돌리는 것이 마지막 수동 갱신이다.

| ID | 단위 | 이슈 | 끝 조건 | Status |
|---|---|---|---|---|
| L0 | 오너 노드 재설치 — 0.4.0 → 서빙본(0.6.0), 마지막 수동 갱신 | #1541 | 허브 로그의 오너 노드 `agentVersion` = 서빙본 | 🚪 |
| L1 | 자기 갱신 실측 — 다음 에이전트 버전업 PR이 배포되면 오너 노드가 손대지 않고 새 버전으로 다시 붙는다 | #1675 | 감사 줄 `node.update` 성공 · 재접속 뒤 `agentVersion` = 새 서빙본 · 턴 중에는 갱신하지 않음 | 🔴 |
| L2 | 끊김 이어가기 실측 — 노드 카드 턴 도중 연결을 잠깐 끊었다 붙여도 턴이 끝까지 간다 | #1676 | 카드에 "노드 재연결 중…" 뒤 같은 턴 완료 · 120 s를 넘기면 명시적 실패 | 🔴 |

## 게이트 대기 · 오너 결정

| ID | 항목 | 어디서 | Status |
|---|---|---|---|
| G1 | 샌드박스 "진짜 끄기" — 에이전트 홈 · 로그인 파일까지 여는 끔 | #1568 | 🚪 |

리뷰의 P2/P3와 실측에서 나온 것은 후속 이슈에 있다: #1545 · #1546 · #1548 · #1550 · #1552 · #1560 · #1568 · #1576 · #1609 · #1628 · #1649 ·
#1664(노드에 git 작성자 정보가 없으면 커밋 실패) · #1682(아카이브 × 되감기 — 메인 카드에도 있는 경로) · #1683(옛 에이전트 · 시계 점프 때 늦은 일시정지).
이 루프의 끝 조건이 아니다.

## 라운드 7 — 오너 노드 위의 실측 (2026-12-21 ~)

- 규칙(SSOT_6) 그대로: PR 하나 머지 = ‹dev 호스트› 배포 하나 = 확인 하나.
- 순서: L0(오너 재설치) → L2(끊김 이어가기) → 다음 에이전트 버전업 PR 때 L1(자기 갱신). L0을 기다리는 동안 후속 이슈를 고른다.
- 오너의 기본 실행 위치는 노드다(2026-12-21 03:59Z 되돌림). 정기 작업은 `run_on: node`를 고르지 않으면 메인에서 새 카드를 연다(#1665 pin-main).
- M3(prod)는 오너 지시 때만.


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
