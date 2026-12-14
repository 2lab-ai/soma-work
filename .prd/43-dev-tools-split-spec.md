# 43 — dev-tools 분리: GitHub·전화 도구를 server-tools에서 뺀다

Status: in-progress — D0–D3 shipped (2026-12-03, dev 호스트 셋), OPS1 · D5 남음 · Date: 2026-12-03 · 에픽 #1578
SSOT = [`dev-tools-split/ssot.md`](dev-tools-split/ssot.md) · 한 층 아래(어떻게) = [`44-dev-tools-split-architecture.md`](44-dev-tools-split-architecture.md) ·
이 문서가 바꾸는 앞선 결정 = [`24`](24-env-access-to-be.md) §2 T4 · T6(환경의 GitHub 승인 · 머지를 server-tools 환경 도구로),
[`30`](30-phone-calls-spec.md) §3.1(전화 도구를 server-tools에)

## 한 줄

server-tools는 환경 서버를 다루는 도구만 남는다. GitHub은 `mcp__dev-tools__gh` 하나 — 봇으로 읽고 쓰고, 환경의 승인 · 머지만
`account`로 환경 계정을 빌린다. 전화는 새 내부 MCP `phone`이 맡는다. 환경의 승인 · 머지 흐름은 끊기지 않는다. 설정 위치는 그대로다.

## 1. 왜 — 지금 (main `cbe0356fe`, 실측)

- server-tools 도구 15개 중 넷은 환경 서버를 다루지 않는다: `gh_read` · `gh_pr`(GitHub), `phone_call` · `phone_calls`(전화).
  `packages/mcp-servers/server-tools/server-tools-mcp-server.ts:1757–2093`.
- GitHub 일반 작업은 #1574부터 `mcp__dev-tools__gh`(봇 신원, 샌드박스 밖)가 한다. 리뷰 스레드 resolve · 댓글 · 리뷰는 되고
  머지 · PR 생성 · 워크플로 실행은 설계상 거절한다(`packages/process-shared/src/dev-tools/gh-argv.ts:1423`).
- 환경 승인 · 머지의 규칙은 이미 검증된 코드에 있다 — 설정 검증 `envGithub`(server-tools `:842–875`, 리스트 자리의 문자열 거절 ·
  `readRefs` 꼴), 조건 · 실행 `env-github.ts`(`approveWhen` · `mergeWhen` · 허용 메서드 · 필수 체크, 리뷰는 head SHA에 고정하고 그
  사이 head · base가 바뀌면 되돌림, 머지 직전 head · base 재확인), 감사 원장 앞뒤 기록(`handleGhPr` `:1142–1224`).
- 아래 수치는 **개발 봇 호스트 한 대(`team-host`)**의 것이다. 2026-11-24 이후 transcript: `gh_read` 12,912회 · 12명, `gh_pr`
  1,161회(view 706 · approve 413 · merge 42) · 9명, `phone_call` 0회. #1574 배포(2026-12-01) 뒤 약 16시간: `gh_read` 259회 ·
  `gh_pr` 56회. 그 호스트의 봇 신원으로 환경 설정의 레포 넷을 모두 읽을 수 있다(2026-12-02, GET 200). 다른 배포 대상 호스트의
  `github` · `phone` 절 유무는 D1 배포 전에 잰다(loop).
- `gh` 2.104: `pr merge --match-head-commit <sha>`는 있고, `pr review`에는 커밋 고정이 없다.

## 2. 끝상태 (acceptance)

| | 끝상태 | 확인하는 법 |
|---|---|---|
| **A1** | server-tools의 `tools/list`가 11개다: `list` · `list_service` · `list_stack` · `logs` · `ssh_exec` · `login` · `cf_api` · `db_query` · `redis_query` · `mongodb_query` · `clickhouse_query` | D5 뒤 `tools/list` 응답 |
| **A2** | 환경의 승인 · 머지는 `mcp__dev-tools__gh {account, args}`의 두 형태로만 한다(§3 S2 · S3). 설정 검증 · 조건 · 고정 · 재확인은 `gh_pr`와 같은 코드이고, 감사 원장 행의 `tool`은 `dev-tools.gh`다 | 단위 시험 + `team-host`의 첫 정상 환경 배포 뒤 원장 행 |
| **A3** | `account` 없는 `gh`는 지금과 한 글자도 다르지 않다(봇 신원, 머지 거절 그대로) | 기존 dev-tools · `gh-argv` 시험 무수정 통과 |
| **A4** | 전화는 `mcp__phone__call` · `mcp__phone__calls {line, …}`로 한다. 회선은 지금처럼 데몬이 쥔다 | 시험 회선으로 걸기 · 기록 읽기, 실제 발신은 소유자가 정한 번호로만 |
| **A5** | 권한은 지금 `gh_pr` · `phone_call`과 같은 세 길이다: 어드민, 그 환경의 grant, (그 호출이 비밀을 쓸 때) 그 비밀의 grant. 거절의 문구 · 카드도 같다 | §3 S5 — 같은 서버 · 같은 grant에서 옛 도구와 판정을 나란히 비교하는 정책 시험 |
| **A6** | 레포의 호출처(스킬 · 배포 프롬프트)가 `gh_read` 대신 봇 `gh`로 읽는다. 환경 스킬은 운영 단계에서 `account`로 바뀐다 | 스킬 시험 + 운영 기록 |
| **A7** | 지금 동작은 바뀌지 않는다: 옛 `gh_pr`(D5 전까지) · server-tools 호출 · 범위 없는 `mcp__` 호출의 판정과 결과. 예외는 D2가 옛 도구 응답 끝에 더하는 안내 블록 하나(첫 블록은 그대로) | 기존 `gh_pr` · step 4 콜백 · `checkEnvironmentToolAccess` · `secretsForCall` 시험과 server-tools 정책 벡터 무수정 통과 |
| **A8** | 옛 GitHub 도구는 쓰기 경로가 새 경로로 넘어간 것과 봇 읽기가 되는 것이 호스트마다 관측된 뒤에만 지운다(§4 결정 10). 관측이 없거나 원장을 못 읽으면 "모름"이고 지우지 않는다 | 결정 10의 ①–④ |

## 3. 시나리오 (실행 → 기대 관측)

| | 실행 | 기대 |
|---|---|---|
| **S1 봇 읽기** | 비어드민이 `gh {args: ["pr","view","12","-R","o/r","--json","headRefOid,statusCheckRollup"]}` | 봇 신원의 답. 환경 grant 불필요 |
| **S2 환경 승인** | 환경 grant가 있는 유저가 `gh {account: "<org>-dev2", args: ["api","-X","POST","repos/o/r/pulls/12/reviews","-f","event=APPROVE","-f","commit_id=<40자 소문자 SHA>"]}` | `approveWhen`이 맞으면 그 SHA에 고정한 승인. 원장에 intent · done 두 행 |
| **S3 환경 머지** | 같은 유저가 `gh {account, args: ["pr","merge","12","-R","o/r","--match-head-commit","<SHA>","--squash"]}` | `mergeWhen` · 허용 메서드가 맞으면 직전 재확인 뒤 그 SHA로 머지. 원장 두 행 |
| **S4 조건 불충족** | S2 · S3에서 SHA가 head가 아님 · 체크가 녹색 아님 · 작성자나 base가 목록 밖 · 메서드가 목록 밖 · 레포가 그 계정 목록 밖 | "not approved/merged: <이유>"로 거절. GitHub 쓰기 0회, 원장 행 0 |
| **S4a 어드민도 조건** | 어드민이 S4의 호출 | S4와 같다. 어드민이 건너뛰는 것은 정책 step 4(grant)뿐이고 계정의 조건 · 고정 · 재확인은 서버가 언제나 본다 |
| **S5 권한 판정** | 비어드민의 S2 · S3 · S9(`call` · `calls`), 아래 판정표 | 표대로. 거절이면 MCP 서버 호출 0회 |
| **S6a account 꼴 아님** | `account`가 빈 문자열 · 문자열 아님 · `null` · 이름 글자 밖 | 정책 step 1b(어드민 포함)와 서버 둘 다 거절. 봇 경로로 넘어가지 않고 fetch 0 · spawn 0 |
| **S6b 없는 account** | 꼴은 맞지만 ⓐ 어떤 server-tools 서버 이름도 아님, 또는 ⓑ 서버는 있으나 `github` 절이 없음 | ⓐ 비어드민: step 4 거절(같은 입력의 `gh_pr`와 같은 판정). ⓑ 그 서버 환경의 grant가 있으면 정책은 허용하고 서버가 거절, 없으면 step 4 거절. 어드민은 ⓐ · ⓑ 모두 서버가 "no GitHub account <name>"로 거절. 어느 경우든 fetch 0 · spawn 0 |
| **S7 형태 밖** | `account`와 함께 `pr review 12 --approve`, `pr merge … --admin`, `--repo=o/r` 꼴, `-F`, 같은 키 두 번(`-R o/a --repo o/b` 포함), 어떤 읽기든 | 두 형태를 알려 주며 거절. 실행은 해석 결과 구조체로만 — 환경 토큰은 `gh` 바이너리 · `hosts.yml` · 자식 env에 닿지 않는다 |
| **S8 옛 도구** | D2 뒤 `gh_read` · `gh_pr view` · `gh_pr approve/merge` | 지금처럼 동작하고 응답에 안내 content 블록 하나가 더 붙는다(본문 JSON은 그대로) |
| **S9 전화** | 환경 grant가 있는 유저가 `mcp__phone__call {line: "<org>-dev2", to, purpose}` 뒤 `mcp__phone__calls {line, call_id, wait_seconds}` | 요청 파일 → 데몬 → `callId`, 이어서 기록 · 대화록. 원장 `tool: phone.call` |
| **S10 노드 카드** | 원격 노드 카드에서 S2 · S9 (#1551 머지 뒤) | dev-tools · phone은 메인에서 돌고 중계된다([`41`](41-remote-node-spec.md) R6). 판정은 메인 정책 하나 |

**S5 판정표** (비어드민 · step 4. 어드민은 step 4를 건너뛴다 — S4a). 시험 오라클은 오른쪽 열의 비교다 — 표의 말이 아니라 옛 도구의 실제 판정과 같아야 한다.

| 호출 | 환경 grant만 | 비밀 grant만 | 둘 다 없음 | 오라클 |
|---|---|---|---|---|
| `gh` + `account` (환경 서버든 아니든) | 환경 서버면 허용 | 그 서버 `github` 절의 비밀이 모두 grant면 허용 | 거절 | 같은 서버 · 같은 grant의 `gh_pr`와 판정 · 문구 · 카드가 도구 이름을 뺀 나머지까지 같음 |
| `phone.call` + `line` | 환경 회선이면 허용 | 그 서버 `phone` 절의 비밀이 모두 grant면 허용 | 거절 | 같은 서버 · 같은 grant의 `phone_call`과 도구 이름을 뺀 나머지가 같음(D3이 옛 도구를 지우기 전에 기대값을 고정) |
| `phone.calls` + 환경 회선 | 허용 | 거절 — 비밀을 쓰지 않으니 비밀 grant로 열리지 않는다 | 거절(환경 gate 문구) | 명시 규칙. 옛 `phone_calls`는 일반 grant를 따랐다 — 새 도구가 더 좁다(호출 0, §1) |
| `phone.calls` + 환경에 속하지 않은 서버 | — | 거절 | 거절(어드민 전용 문구) | 명시 규칙 |
| `phone.*`, `line` 없음 · 문자열 아님 | — | 거절 | 거절(어드민 전용 문구) | 명시 규칙 |

## 4. 결정 (되돌릴 수 있음 — 근거와 함께)

1. **`gh_read`는 옮기지 않고 지운다.** 봇이 같은 레포를 읽는다(§1 실측). `readRefs`는 봇 경로로 가져오지 않는다 — 봇 `gh`는 #1574부터
   SHA로 읽고, 스킬은 열린 PR을 번호로 읽는다(`pulls/<n>/files`). 이 스펙이 새로 여는 읽기가 아니다.
2. **`gh_pr view`도 옮기지 않는다.** `gh pr view`(봇)가 같은 답을 준다.
3. **환경 계정으로는 승인 · 머지 두 가지만.** 봇이 쓴 PR은 다른 신원이 승인해야 하고, 머지 권한과 조건은 환경 것이다. 환경
   토큰은 org 어드민일 수 있으니 그 밖의 쓰기 · 읽기는 열지 않는다.
4. **argv는 인터페이스일 뿐이다.** 해석기 출력 `{op, repo, pr, sha, method?, body?}`가 권한 경계다. 서버는 그 구조체만 옮겨 온 REST
   코드에 넘긴다 — raw argv를 실행에 쓰지 않고 `gh`를 띄우지 않는다. 형태는 GitHub의 실제 뜻과 같다(리뷰 REST · `gh pr merge`).
5. **승인은 REST 리뷰 형태다.** `gh pr review`에는 커밋 고정이 없어서(§1), 리뷰를 그 SHA에 묶는 `commit_id`를 쓴다.
6. **`account` 이름 = `github` 절을 가진 server-tools 서버 이름.** 이름이 같아서 환경 grant · 비밀 grant · 카드가 그대로 이어진다.
7. **권한 판정은 한 곳.** 호출을 "어느 서버 설정의 무엇"으로 바꾸는 한 함수(server-tools `server`, dev-tools `account`, phone `line`)를
   step 4가 쓴다. 판정 규칙 자체는 바꾸지 않는다(A7) — 예외는 `phone.calls` 하나로, 옛 `phone_calls`보다 좁다(S5 판정표 3행).
8. **GitHub은 호환 우선, 전화는 바로 옮긴다.** `gh_read` · `gh_pr`는 운영 단계에서 환경 스킬을 바꾸고 원장으로 실측할 때까지 동작한다
   (안내 블록 하나). 전화 도구는 호출이 0회였으므로(§1) D3에서 server-tools에서 빼고 `phone`으로 옮긴다.
9. **원장의 `tool` 값이 경로를 가른다.** `dev-tools.gh` · `phone.call`은 새 경로, `gh_pr` · `phone_call`은 옛 경로다.
10. **제거는 쓰기 경로와 대체 읽기를 잰다.** 읽기는 봇 `gh`가 받을 수 있을 때만 끊길 것이 없고, 끊기면 사고인 것은 승인 · 머지다.
    D5 조건 = `github` 절이 있는 모든 배포 대상 호스트에서 ① 원장의 `gh_pr` approve/merge 행이 7일 연속 0, ② 같은 창에
    `dev-tools.gh` done 행이 1개 이상(양성 대조), ③ 레포와 그 호스트의 스킬 · 프롬프트에서 `gh_read` · `gh_pr` 호출 참조 0, ④ 그
    호스트에 봇 신원이 있고 그 `github.repos` 레포마다 봇 GET 200(loop OPS0). 원장을 못 읽거나 ② · ④가 없으면 0이 아니라
    "모름"이다 — 지우지 않는다. 승인이 없어 ②가 영영 안 서는 호스트는 소유자가 그 절을 지우거나 대상에서 뺀다. 같은 ④가 D2 · 운영
    단계에서 그 호스트의 읽기 호출처를 봇 `gh`로 바꾸는 조건이기도 하다.
11. **설정은 옮기지 않는다.** 환경 GitHub 계정과 전화 회선은 지금처럼 server-tools 서버의 `github` · `phone` 절에 있다. 환경 정의
    (`envUser`)가 그 서버들에 있고 이름이 같아서 사용자에게 보이는 차이가 없는데, 옮기면 호환 리더 · 이름 충돌 규칙 · 운영 호스트
    이전이 생긴다. (R1 리뷰로 계획의 설정 이동 단위를 이 에픽에서 뺐다.)
12. **고를 수 있는 계정은 도구가 알려 준다(소유자 2026-12-03).** `gh`의 도구 설명이 이 호스트에서 `account`로 고를 수 있는 이름과
    승인 · 머지 base를 나열한다(D1c). 봇 PR을 승인할 계정을 더할 때는 환경 계정과 같은 자리(`github` 절, 환경 사용자 없이도 됨)에
    둔다 — 그러면 목록에 나오고 같은 조건 · 원장 · 권한으로 쓴다. 그 자리는 설정 "서버 도구" 탭의 **GitHub 계정** 카드가 한 번에 쓴다
    (소유자 2026-12-14 "쉽게 할 수 있어야 함"): 토큰은 비밀 `github-<이름>`, 규칙은 `server-tools.<이름>.github` — 손으로 config.json을
    고치지 않는다.

## 5. 지켜야 할 것

- `account`가 있는 호출이 봇 경로로 떨어지는 길은 없다. `account` 없는 호출이 환경 토큰에 닿는 길도 없다.
- 환경 토큰과 전화 키는 봇 프로세스와 그 MCP 서버만 읽는다. 모델의 출력 · 로그 · Slack에 0회.
- 승인 · 머지 · 발신은 실행 전에 원장 intent 행이 써져야 일어난다. 원장을 못 쓰면 하지 않는다.
- 노드 카드에서 dev-tools · phone은 노드에서 띄우지 않는다.

## 6. 비스코프

- 봇 신원 `gh`의 허용표 · 신원 변경(`account` 없이 `pulls/<n>/reviews`에 APPROVE를 보내면 #1574대로 봇의 리뷰다 — 도구 설명에 한
  줄로 밝힌다). 원격 노드 중계 자체. 고객 레포의 브랜치 규칙. 설정 위치 이동(결정 11).

## 7. 위험

- **환경 배포 흐름이 끊김**(주 413 승인 · 42 머지): D1이 운영 중인 `handleGhPr`의 본문을 공유 함수로 뽑으므로 옛 도구 유지만으로는
  막지 못한다 → D1 끝 조건에 A7(기존 `gh_pr` 시험 무수정 통과, 차이는 원장 `tool` 값과 오류 문구의 도구 이름뿐)을 넣는다. 운영
  단계는 한 호스트에서 먼저 바꾸고 원장으로 잰다.
- **같은 파일을 건드리는 진행 중 PR**(#1551 RN-4b · #1564 RN-5 — 정책 · `mcp-config-builder.ts` · Lean 벡터): 먼저 머지된 쪽 위로
  다시 맞춘다. RN-4b의 비밀 아닌 env 이름 목록에 dev-tools · phone이 새로 받는 경로 · 식별자 env를 server-tools와 같게 둔다.
- **실측 S2 · S3**: 고객 레포에 시험용 PR을 만들지 않는다. CI는 가짜 GitHub으로 S2–S7을 고정하고, 실측은 운영 단계 뒤 첫 정상
  환경 배포의 원장 행으로 한다. 쓰기 없는 실측(S4 · S6 · S7)은 dev 배포 직후 바로 하되, 이것은 설정 · 토큰 · PR 상태 읽기까지만
  증명한다 — 요청자 · 원장 배선은 단위 시험과 첫 정상 배포가 증명한다.

## 8. 작업 단위 (PR 하나씩 — 게이트 · 외부 리뷰 · dev 배포 · 실측)

| # | 단위 | 끝 조건 |
|---|---|---|
| D0 | 이 문서 · [`44`](44-dev-tools-split-architecture.md) · 워크스트림 + 3엔진 리뷰 | 만장일치 |
| D1 | dev-tools `gh`의 `account`: 해석기, `envGithub` 검증 · `env-github` · 원장 공유, 정책 step 1b · 4, Lean | S2–S7 · S5 판정표 RED→GREEN, A3 · A7 무수정 통과 |
| D2 | 호출처: 스킬 · 배포 프롬프트의 `github.server` 읽기를 봇 `gh`로, 옛 도구 응답에 안내 블록 | S8, 스킬 시험. 결정 10 ④가 `github` 절이 있는 모든 배포 대상 호스트에서 선 뒤에만 배포한다 — 하나라도 아니면 공유 호출처를 바꾸지 않는다 |
| D3 | 전화: `phone` MCP(`call` · `calls`), S5 판정표의 전화 행, server-tools에서 전화 도구 제거 | S9 · 전화 판정 시험, 코드 · 스킬 · 프롬프트에서 `phone_call` · `phone_calls` 호출 참조 0(문서 · 이력 제외) |
| D5 | 제거: server-tools `gh_read` · `gh_pr`, 카탈로그 · 문서 | 결정 10 |

운영 단계(레포 밖): D1 · D2 dev 배포 뒤 `team-host` 환경 스킬의 승인 · 머지를 `account`로 바꾸고 원장으로 실측.
