# 43 — dev-tools 분리: GitHub·전화 도구를 server-tools에서 뺀다

Status: planned · Date: 2026-12-03 · 에픽 #1578
SSOT = [`dev-tools-split/ssot.md`](dev-tools-split/ssot.md) · 한 층 아래(어떻게) = [`44-dev-tools-split-architecture.md`](44-dev-tools-split-architecture.md) ·
이 문서가 바꾸는 앞선 결정 = [`24`](24-env-access-to-be.md) §2 T4 · T6(환경의 GitHub 승인 · 머지를 server-tools 환경 도구로),
[`30`](30-phone-calls-spec.md) §3.1(전화 도구를 server-tools에)

## 한 줄

server-tools는 환경 서버를 다루는 도구만 남는다. GitHub은 `mcp__dev-tools__gh` 하나 — 봇으로 읽고 쓰고, 환경의 승인 · 머지만
`account`로 환경 계정을 빌린다. 전화는 새 내부 MCP `phone`이 맡는다. 환경의 승인 · 머지 흐름은 끊기지 않는다.

## 1. 왜 — 지금 (main `cbe0356fe`, 실측)

- server-tools 도구 15개 중 넷은 환경 서버를 다루지 않는다: `gh_read` · `gh_pr`(GitHub), `phone_call` · `phone_calls`(전화).
  `packages/mcp-servers/server-tools/server-tools-mcp-server.ts:1757–2093`.
- GitHub 일반 작업은 #1574부터 `mcp__dev-tools__gh`(봇 신원, 샌드박스 밖)가 한다. 리뷰 스레드 resolve · 댓글 · 리뷰는 되고
  머지 · PR 생성 · 워크플로 실행은 설계상 거절한다(`packages/process-shared/src/dev-tools/gh-argv.ts:1423`).
- 환경 승인 · 머지의 규칙은 이미 검증된 코드에 있다 — `env-github.ts`(`approveWhen` · `mergeWhen` · 허용 메서드 · 필수 체크,
  리뷰는 head SHA에 고정하고 그 사이 head · base가 바뀌면 되돌림, 머지 직전 head · base 재확인, 감사 원장 앞뒤 기록).
- 개발 봇 호스트(`team-host`) transcript, 2026-11-24 이후: `gh_read` 12,912회 · 12명, `gh_pr` 1,161회(view 706 · approve 413 ·
  merge 42) · 9명, `phone_call` 0회. #1574 배포(2026-12-01) 뒤 약 16시간: `gh_read` 259회 · `gh_pr` 56회 — 모델이 이미
  dev-tools로 옮겨 가는 중이다.
- 봇 신원으로 환경 설정의 레포 넷을 모두 읽을 수 있다(2026-12-02, `team-host` 봇 토큰 GET 200). 읽기에 환경 토큰이 필요 없다.
- `gh` 2.104: `pr merge --match-head-commit <sha>`는 있고, `pr review`에는 커밋 고정이 없다.

## 2. 끝상태 (acceptance)

| | 끝상태 | 확인하는 법 |
|---|---|---|
| **A1** | server-tools의 `tools/list`가 11개다: `list` · `list_service` · `list_stack` · `logs` · `ssh_exec` · `login` · `cf_api` · `db_query` · `redis_query` · `mongodb_query` · `clickhouse_query` | D5 뒤 `tools/list` 응답 |
| **A2** | 환경의 승인 · 머지는 `mcp__dev-tools__gh {account, args}`의 두 형태로만 한다(§3 S2 · S3). 조건 · 고정 · 재확인은 `gh_pr`와 같고, 감사 원장 행의 `tool`은 `dev-tools.gh`다 | 단위 시험 + `team-host`의 첫 정상 환경 배포 뒤 원장 행 |
| **A3** | `account` 없는 `gh`는 지금과 한 글자도 다르지 않다(봇 신원, 머지 거절 그대로) | 기존 dev-tools 시험 전부 무변경 통과 |
| **A4** | 전화는 `mcp__phone__call` · `mcp__phone__calls {line, …}`로 한다. 회선은 지금처럼 데몬이 쥔다 | 시험 회선으로 걸기 · 기록 읽기, 실제 발신은 소유자가 정한 번호로만 |
| **A5** | 권한은 지금과 같은 세 길이다: 어드민, 그 환경의 grant, 그 비밀의 grant. 아무것도 없으면 거절하고 지금과 같은 카드가 간다 | 정책 시험 + Lean 벡터 |
| **A6** | 레포의 호출처(스킬 · 배포 프롬프트)가 `gh_read` 대신 봇 `gh`로 읽는다. 환경 스킬은 운영 단계에서 `account`로 바뀐다 | 스킬 시험 + 운영 기록 |
| **A7** | 설정은 `dev-tools.accounts.<name>`(환경 GitHub 계정)과 `phone.lines.<name>`(전화 회선)에 있다. 옛 위치는 한 릴리즈 동안 읽는다 | 마이그레이션 스크립트 왕복 시험 |
| **A8** | 옛 GitHub 도구 호출이 7일 동안 0이면 지운다. 0을 세는 출처는 감사 원장의 `tool: gh_pr` 행과 server-tools의 옛 도구 사용 로그 줄이다 | 그 두 출처의 7일 집계 |

## 3. 시나리오 (실행 → 기대 관측)

| | 실행 | 기대 |
|---|---|---|
| **S1 봇 읽기** | 비어드민이 `gh {args: ["pr","view","12","-R","o/r","--json","headRefOid,statusCheckRollup"]}` | 봇 신원의 답. 환경 grant 불필요 |
| **S2 환경 승인** | 환경 grant가 있는 유저가 `gh {account: "<org>-dev2", args: ["api","-X","POST","repos/o/r/pulls/12/reviews","-f","event=APPROVE","-f","commit_id=<40자 SHA>"]}` | `approveWhen`이 맞으면 그 SHA에 고정한 승인. 원장에 intent · done 두 행 |
| **S3 환경 머지** | 같은 유저가 `gh {account, args: ["pr","merge","12","-R","o/r","--match-head-commit","<SHA>","--squash"]}` | `mergeWhen` · 허용 메서드가 맞으면 직전 재확인 뒤 그 SHA로 머지. 원장 두 행 |
| **S4 조건 불충족** | S2 · S3에서 SHA가 head가 아님 · 체크가 녹색 아님 · 작성자나 base가 목록 밖 · 메서드가 목록 밖 | "not approved/merged: <이유>"로 거절. GitHub 쓰기 0회, 원장 행 0 |
| **S5 권한 없음** | 어드민도 아니고 그 환경 · 비밀 grant도 없는 유저의 S2 | 정책 step 4가 거절, 그 환경 이름을 말하고 어드민 카드가 간다. MCP 서버 호출 0회 |
| **S6 account 이상** | `account`가 없는 이름 · 빈 문자열 · 문자열 아님 · `null` | 정책과 서버 둘 다 거절. 봇 경로로 넘어가지 않고 네트워크 호출 0회 |
| **S7 형태 밖** | `account`와 함께 `pr review 12 --approve`, `pr merge … --admin`, 다른 플래그가 붙은 S2 · S3, 어떤 읽기든 | 두 형태를 알려 주며 거절. 환경 토큰은 `gh` 바이너리 · `hosts.yml`에 닿지 않는다 |
| **S8 옛 도구** | D2 뒤 `gh_read` · `gh_pr view` · `gh_pr approve/merge` | 지금처럼 동작하고 결과 끝에 "`mcp__dev-tools__gh`를 쓰라"는 한 줄. 로그에 옛 도구 사용 줄 1개 |
| **S9 전화** | 환경 grant가 있는 유저가 `mcp__phone__call {line: "<org>-dev2", to, purpose}` 뒤 `mcp__phone__calls {line, call_id, wait_seconds}` | 요청 파일 → 데몬 → `callId`, 이어서 기록 · 대화록. 원장 `tool: phone.call` |
| **S10 노드 카드** | 원격 노드 카드에서 S2 · S9 | dev-tools · phone은 메인에서 돌고 중계된다([`41`](41-remote-node-spec.md) R6). 판정은 메인 정책 하나 |

## 4. 결정 (되돌릴 수 있음 — 근거와 함께)

1. **`gh_read`는 옮기지 않고 지운다.** 봇이 같은 레포를 읽는다(§1 실측). `readRefs`(SHA로 내용을 줄 때 그 커밋이 정해진 브랜치에
   있어야 함)는 봇 경로로 가져오지 않는다 — 봇 `gh`는 지금도 SHA로 읽고, 스킬은 열린 PR을 번호로 읽는다(`pulls/<n>/files`).
2. **`gh_pr view`도 옮기지 않는다.** `gh pr view`(봇)가 같은 답을 준다.
3. **환경 계정으로는 승인 · 머지 두 가지만.** 봇이 쓴 PR은 다른 신원이 승인해야 하고, 머지 권한과 조건은 환경 것이다. 환경
   토큰은 org 어드민일 수 있으니 그 밖의 쓰기 · 읽기는 열지 않는다.
4. **argv는 인터페이스일 뿐이다.** 두 형태는 서버가 해석해 옮겨 온 `env-github` REST 코드로 실행한다. 환경 토큰은 `gh` 바이너리 ·
   `hosts.yml` · 자식 프로세스 env에 들어가지 않는다. 형태는 GitHub의 실제 뜻과 같다(리뷰 REST · `gh pr merge`).
5. **승인은 REST 리뷰 형태다.** `gh pr review`에는 커밋 고정이 없어서(§1), 리뷰를 그 SHA에 묶는 `commit_id`를 쓴다.
6. **`account` 이름 = 그 환경 GitHub 설정의 이름.** D1–D3에서는 `github` 절을 가진 server-tools 서버 이름, D4 뒤에는
   `dev-tools.accounts`의 키다. 이름이 같아서 grant · 비밀 grant · 카드가 그대로 이어진다.
7. **권한 판정은 한 곳.** "이 호출은 어느 환경 설정의 것인가"를 한 함수가 정하고(server-tools의 `server`, dev-tools의 `account`,
   phone의 `line`), 환경 gate · 어드민 전용 · 비밀 사용 검사가 모두 그 답을 쓴다. 판정은 지금처럼 정책 step 4다.
8. **GitHub은 호환 우선, 전화는 바로 옮긴다.** `gh_read` · `gh_pr`는 운영 단계에서 환경 스킬을 바꾸고 원장으로 실측할 때까지 동작한다
   (결과에 안내 한 줄). 7일 0회 뒤 지운다. 전화 도구는 호출이 0회였으므로(§1) D3에서 server-tools에서 빼고 `phone`으로 옮긴다.
9. **원장의 `tool` 값이 경로를 가른다.** `dev-tools.gh` · `phone.call`은 새 경로, `gh_pr` · `phone_call`은 옛 경로다.

## 5. 지켜야 할 것

- `account`가 있는 호출이 봇 경로로 떨어지는 길은 없다. `account` 없는 호출이 환경 토큰에 닿는 길도 없다.
- 환경 토큰과 전화 키는 봇 프로세스와 그 MCP 서버만 읽는다. 모델의 출력 · 로그 · Slack에 0회.
- 승인 · 머지 · 발신은 실행 전에 원장 intent 행이 써져야 일어난다. 원장을 못 쓰면 하지 않는다.
- 노드 카드에서 dev-tools · phone은 노드에서 띄우지 않는다.

## 6. 비스코프

- 봇 신원 `gh`의 허용표 · 신원 변경. 원격 노드 중계 자체. 고객 레포의 브랜치 규칙. 운영 호스트의 설정 전환 실행(레포는 스크립트를 준다).

## 7. 위험

- **환경 배포 흐름이 끊김**(주 413 승인 · 42 머지): 옛 도구 유지(결정 8) + 운영 단계에서 환경 스킬을 먼저 한 호스트에서 바꾸고 원장으로 실측.
- **같은 파일을 건드리는 진행 중 PR**(#1551 RN-4b · #1564 RN-5 — 정책 · `mcp-config-builder.ts` · Lean 벡터): 먼저 머지된 쪽 위로
  다시 맞춘다. RN-4b의 비밀 아닌 env 이름 목록(`BUILDER_NON_SECRET_ENV_NAMES`)에 dev-tools · phone이 새로 받는 식별자 env를 더한다.
- **실측 S2 · S3**: 고객 레포에 시험용 PR을 만들지 않는다. CI는 가짜 GitHub으로 S2–S7을 고정하고, 실측은 운영 단계 뒤 첫 정상
  환경 배포의 원장 행으로 한다. 쓰기 없는 실측(S4 · S6 · S7)은 dev 배포 직후 바로 한다.

## 8. 작업 단위 (PR 하나씩 — 게이트 · 외부 리뷰 · dev 배포 · 실측)

| # | 단위 | 끝 조건 |
|---|---|---|
| D0 | 이 문서 · [`44`](44-dev-tools-split-architecture.md) · 워크스트림 + 3엔진 리뷰 | 만장일치 |
| D1 | dev-tools `gh`의 `account`: 두 형태 해석기, `env-github` · 원장 공유, 정책 step 1b · 4, Lean | S2–S7 RED→GREEN, A3 무변경 |
| D2 | 호출처: 스킬 · 배포 프롬프트의 `github.server` 읽기를 봇 `gh`로, 옛 도구 결과에 안내 + 사용 로그 | S8, 스킬 시험 |
| D3 | 전화: `phone` MCP(`call` · `calls`), 권한 같은 규칙, server-tools에서 전화 도구 제거 | S9, server-tools `tools/list`에 전화 도구 없음 |
| D4 | 설정 이동: `dev-tools.accounts` · `phone.lines`, 환경 정의 · 비밀 표 · 대시보드 탭 · `cf_api` 소스 참조, 옛 위치 읽기 | A7 |
| D5 | 제거: server-tools `gh_read` · `gh_pr`, 카탈로그 · 문서 | A1 · A8 |

운영 단계(레포 밖): D1 · D2 dev 배포 뒤 `team-host` 환경 스킬의 승인 · 머지를 `account`로 바꾸고 원장으로 실측, D4 뒤 설정 이전.
