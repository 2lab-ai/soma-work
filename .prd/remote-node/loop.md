# loop — remote-node (원격 실행 노드)

Status: in-progress · 2026-12-15 · 기준 커밋 main `40154a8c` · 에픽 #1524 · #1536 · 스펙 [`41`](../41-remote-node-spec.md) ·
구조 [`42`](../42-remote-node-architecture.md) · 원문 [`ssot.md`](ssot.md) · 닫힌 것 [`loop.done.md`](loop.done.md)

이 파일의 브랜치 · PR 상태 · 수치는 적은 시점의 리드다. 읽는 세션은 `gh pr view` · `git log`로 다시 잰다.

## 작업 단위 — 에픽 1 (#1524)

M1 · M2까지 끝났다(닫힌 행은 [`loop.done.md`](loop.done.md) R1–R5). 남은 것은 오너가 지시할 때의 prod뿐이다.

| ID | 단위 | 이슈 · PR · 브랜치 | 끝 조건 | Status |
|---|---|---|---|---|
| M3 | prod | 오너 지시 | 오너가 지시할 때만 | 🚪 |

## 작업 단위 — 에픽 2 (#1536, 서로 독립)

RN-6 · RN-7 · RN-8a · RN-9는 머지 · 배포 · 확인됐다(loop.done.md R5).

| ID | 단위 | 이슈 · 브랜치 | 끝 조건 | Status |
|---|---|---|---|---|
| RN-8b | 되감기 · 복원 · 요약 — 증명된 미러 위에서 (RN-8 #1539의 뒷부분) | #1626 | A50 · V8.1 | 🔴 |
| RN-10 | 연결이 끊겨도 이어지기 · 에이전트 자동 갱신 | #1541 | A52 · V10.1 (크면 하위 이슈 둘로) | 🔴 |

## 게이트 대기 · 오너 결정

| ID | 항목 | 어디서 | Status |
|---|---|---|---|
| G1 | 샌드박스 "진짜 끄기" — 에이전트 홈 · 로그인 파일까지 여는 끔 | #1568 | 🚪 |
| G4 | 노드 카드 토큰이 저장소 하나 — 여러 저장소 · 메인 호스트 파일이 필요한 정기 카드가 노드에서 실패해 오너가 기본 실행 위치를 main으로 되돌렸다(2026-12-14). 저장소 하나 유지 + 작업별 "메인에서" 고정 vs 카드당 여러 저장소 | #1665 | 🚪 |

리뷰의 P2/P3와 실측에서 나온 것은 후속 이슈에 있다: #1545 · #1546 · #1548 · #1550 · #1552 · #1560 · #1568 · #1576 · #1609 · #1628 · #1649 ·
#1664(노드에 git 작성자 정보가 없으면 커밋 실패). 이 루프의 끝 조건이 아니다.

## 라운드 6 — 에픽 2 나머지 (2026-12-15 ~)

- 규칙(SSOT_6) 그대로: PR 하나 머지 = ‹dev 호스트› 배포 하나 = 확인 하나.
- 다음: RN-8b(#1626) → RN-10(#1541). RN-10 전까지 노드 에이전트 갱신은 오너가 설치 줄을 다시 돌린다(등록된 기계는 토큰 불필요).
  에이전트 버전을 올리는 PR은 머지 · 배포 뒤 오너 노드가 새 버전으로 다시 붙어야 그 기능이 켜진다 — 확인 전에 갱신 카드를 낸다.
- 오너의 기본 실행 위치는 main이다(G4). 노드 실측 카드는 기본 위치를 잠깐 노드로 두고 배치 직후 되돌린다(2026-12-15 M1 방식, 그 사이 다른 배치가 없는지 로그로 확인).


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
