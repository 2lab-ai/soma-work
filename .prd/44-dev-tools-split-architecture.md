# 44 — dev-tools 분리: 구조와 시나리오별 경로

Status: in-progress — §1–§4 shipped (2026-12-03: #1585 · #1588 · #1590), §6은 43 결정 10을 기다림 · Date: 2026-12-03 · 에픽 #1578
한 층 위(무엇을) = [`43-dev-tools-split-spec.md`](43-dev-tools-split-spec.md) · 앞선 구조 = [`25`](25-env-access-architecture.md) ·
[`31`](31-phone-calls-architecture.md) · [`33`](33-secret-access-architecture.md) · [`42`](42-remote-node-architecture.md) R6

줄 번호는 main `cbe0356fe` 기준이다.

## 0. 미니맵

| 파일 | 역할 | 바뀜 | 단위 |
|---|---|---|---|
| `packages/process-shared/src/env-github/env-github.ts` · `env-audit.ts` · `env-github-config.ts` | 환경 승인 · 머지 규칙(REST) · 감사 원장 · 설정 검증 로더 | `env-github.ts` · `env-audit.ts`는 `packages/mcp-servers/server-tools/`에서 내용 무변경으로 옮김, `env-github-config.ts`는 `envGithub`(server-tools `:842–875`)의 검증을 그대로 옮긴 단일 로더 | D1 |
| `packages/process-shared/src/env-github/env-pr-action.ts` | `runEnvPrAction` — `handleGhPr`(`:1142–1224`)의 승인 · 머지 본문 | 옮김, 원장 `tool` 값과 오류 문구의 도구 이름만 인자 | D1 |
| `packages/process-shared/src/dev-tools/gh-account-argv.ts` | `account` 호출의 두 형태 해석기 · 이름 꼴 검사 | 새 파일 | D1 |
| `packages/mcp-servers/dev-tools/dev-tools-mcp-server.ts` | `gh {args, account?}` | `account` 분기 | D1 |
| `packages/mcp-servers/server-tools/server-tools-mcp-server.ts` | `gh_pr` · `gh_read` | 위 공유 모듈을 부름(동작 무변경) | D1 |
| `src/agent-runtime/policy/tool-policy.ts:276–297` | step 1b dev-tools 갈래 | `account`면 이름 꼴 + 두 형태 해석기 | D1 |
| `src/env-tool-scope.ts` | 호출 → (서버 이름, 쓰는 절, 어드민 전용 문구) | 새 파일 | D1 |
| `src/agent-runtime/claude-code/build-stream-options.ts:510–535` · `src/env-skill-registry.ts:234` · `src/secrets/secret-access.ts:53` | step 4 콜백 · 환경 gate · 비밀 표 | server-tools 전용 접두어 대신 `env-tool-scope` | D1 |
| `src/mcp-config-builder.ts:442–447` | dev-tools 서버 env | 설정 · 비밀 · 원장 · 요청자 env 추가 | D1 |
| `verification/lean/SomaVerify/ToolPolicy/Model.lean:830–860` · 벡터 | step 1b dev-tools 모델 | 원시값 `ghArgv`의 뜻에 `account` 포함, 벡터 추가 | D1 |
| `src/local/skills/deploy-qa/SKILL.md:14,48` · `qa-issue/SKILL.md:33,53` · `src/prompt/workflows/deploy.prompt:96,99` | 환경 토큰 읽기 안내 | 봇 `gh` 읽기로 | D2 |
| `packages/mcp-servers/phone/phone-mcp-server.ts` (+ `env-phone.ts`) | `call` · `calls` | 새 패키지, server-tools에서 옮김 | D3 |

## 1. D1 — dev-tools `gh`의 `account`

### 1.1 입력

`gh {args: string[], account?: string}`. 입력 객체에 `account` **키가 있으면**(값과 무관하게) 환경 경로, 없으면 지금의 봇 경로다.
봇 경로는 바뀌지 않는다(43 A3).

`account` 이름 꼴 = `isAccountName(v)`: 문자열이고 `/^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/`. trim · 대소문자 접기 같은 정규화 없음 — 바이트가
다르면 다른 이름이다. 정책과 서버가 이 함수 하나를 쓴다.

### 1.2 두 형태 (`classifyAccountGhArgv(args)`)

`args`를 왼쪽부터 토큰 단위로 읽는다. 결과는 `{ok: true, op}` 또는 `{ok: false, code, reason}`이고, `op`가 실행 입력의 전부다.

**키.** 같은 뜻의 철자는 한 키다: `-R` ≡ `--repo`(키 `repo`), `-X` ≡ `--method`(키 `method`), `-f` ≡ `--raw-field`(키 = `=` 앞의 필드
이름: `event` · `commit_id` · `body`), `--merge` · `--squash` · `--rebase`(키 `mergeMethod`), `--match-head-commit`(키 `sha`). 어떤 키든 두 번
나오면 거절한다(`-R o/a --repo o/b`, `-f event=APPROVE --raw-field event=COMMENT`, `--squash --merge` 모두). 값을 받는 플래그는 다음 토큰을
값으로 받는다 — `--flag=value` 꼴, `-Rvalue`처럼 붙은 꼴, 값이 없는 끝 플래그는 거절한다. 표에 없는 토큰은 무엇이든 거절한다.

| 형태 | 토큰 (순서 자유, 하위 명령만 앞) | `op` |
|---|---|---|
| 승인 | `api` · 경로 `repos/<owner>/<repo>/pulls/<n>/reviews`(정확히 하나) · `method`=`POST` · `event`=`APPROVE` · `commit_id`=SHA · 선택 `body` | `{op: 'approve', repo, pr, sha, body?}` |
| 머지 | `pr` `merge` · `<n>`(정확히 하나) · `repo` · `sha` · `mergeMethod`(정확히 하나) | `{op: 'merge', repo, pr, sha, method}` — `method`는 `'merge' \| 'squash' \| 'rebase'`(플래그에서 `--`를 뗀 것, 설정 `mergeMethods`의 값과 같은 글자) |

- SHA = 정확히 40자 소문자 hex(`/^[0-9a-f]{40}$/`), 두 형태 같다. 대문자는 거절한다 — API의 head와 그대로 비교하기 때문이다.
- `<n>` = `/^[1-9][0-9]{0,8}$/`(1–9자리). `env-github`의 `prNumber`가 1e9를 넘는 수를 거절하므로 해석기가 그런 수를 넘기지 않는다. `<owner>/<repo>` = GitHub 이름 글자(`[A-Za-z0-9._-]`)의 두 조각, `..` 금지.
- 승인 경로의 `<owner>/<repo>`가 곧 `repo`다. 레포를 다른 데서 또 받지 않는다.
- `-F`/`--field`(타입 변환 · `@파일`), `--input`, `-H`, `--hostname`, `--paginate` 등은 표에 없으니 거절이다.
- 거절 문구는 두 형태를 예시로 그대로 보여 준다.

정책(step 1b)과 서버가 이 함수를 같이 쓴다 — #1574의 `classifyGhArgv`와 같은 방식.

### 1.3 설정 로더 (`env-github-config.ts`)

`loadEnvGithub(name, serverEntry)`: 지금 `envGithub`(`:842–875`)의 검사를 그대로 — `token` 문자열 · `repos` 리스트, `approveWhen` ·
`mergeWhen`의 `authors` · `bases`가 리스트(문자열이면 부분 문자열로 맞는 문제), `repos` · `mergeMethods` · `requiredChecks` 리스트,
`readRefs` 꼴. server-tools의 `envGithub`와 dev-tools가 이 함수 하나를 쓴다.

dev-tools는 `SOMA_CONFIG_FILE`의 `server-tools` 절에서 그 이름의 항목만 읽고, 그 항목의 `github` 절의 `$secret`만
`SOMA_SECRETS_DIR`에서 푼다(server-tools `:249`와 같은 `resolveSecretRefs`). 다른 절(DB · 전화 · 로그인)의 비밀은 풀지 않는다.

### 1.4 서버 흐름 (S2 · S3 · S4 · S4a · S6 · S7)

```
createGhTool.call(input)                                   dev-tools-mcp-server.ts:446
 ├ 'account' in input ?
 │   ├ !isAccountName(account) → 거절(S6a)                  fetch 0 · spawn 0
 │   ├ classifyAccountGhArgv(args) 거절 → 거절(S7)          fetch 0 · spawn 0
 │   ├ 그 이름의 항목 · github 절 없음 → "no GitHub account <name>"(S6b)
 │   ├ loadEnvGithub 실패 → 그 문구로 거절                  fetch 0
 │   └ runEnvPrAction({env, op, fetch, auditTool: 'dev-tools.gh', label: 'gh'})
 │        allowedRepo · prState(환경 토큰)                   server-tools :1150–1153과 같은 순서
 │        approvalProblem / mergeProblem → 거절(S4 · S4a)   원장 0행 — 어드민 여부를 보지 않는다
 │        SOMA_REQUESTER 없음 → 거절                        :1165
 │        appendAudit(intent) 실패 → 하지 않음              :1177
 │        approve(sha) / merge(sha, method)                 리뷰 SHA 고정 · 직전 재확인 · 되돌림 — 지금 코드
 │        appendAudit(done | failed | unknown)              :1196–1216
 └ (없음) 지금의 봇 경로                                     :450–490 무변경
```

`handleGhPr`는 `view`만 자기가 하고 승인 · 머지는 `runEnvPrAction({…, auditTool: 'gh_pr', label: 'gh_pr'})`을 부른다. 두 경로의
차이는 원장 `tool` 값과 오류 문구의 도구 이름(`label`)뿐이다 — 기존 `gh_pr` 시험이 무수정 통과하는 것이 그 증명이다(43 A7).

환경 토큰은 이 프로세스 메모리에만 있다. 환경 경로는 `gh`를 띄우지 않고(REST 직접), 봇 경로 자식의 env는 지금처럼 허용 목록
(`buildGhEnv` :222)이라 `SOMA_*`가 넘어가지 않는다 — 시험으로 고정한다.

도구 설명에 두 형태와 함께 "`account` 없이 보낸 리뷰는 봇의 리뷰다(조건표 · 원장 없음)"를 한 줄로 적는다.

### 1.5 dev-tools 서버 env (`mcp-config-builder.ts:442`)

지금: `SOMA_DEV_TOOLS_GH_CONFIG_DIR`만. 더함: `SOMA_CONFIG_FILE` · `SOMA_SECRETS_DIR` · `SOMA_AUDIT_DIR`(`DATA_DIR/env-audit`) ·
`SOMA_REQUESTER`(server-tools `:826–856`과 같은 계산). 서버는 봇 신원 폴더가 없어도 `github` 절이 있는 서버가 하나라도 있으면 뜬다 —
봇 경로는 그때 지금처럼 "no bot GitHub identity"로 거절한다.

## 2. D1 — 권한

### 2.1 step 1b (모든 유저, 어드민 포함)

`checkDevopsSecretForTool`의 dev-tools 갈래(`tool-policy.ts:278`): `account` 키가 있으면 `isAccountName` + `classifyAccountGhArgv`,
없으면 지금의 `classifyGhArgv`. 이름이 설정에 있는지는 보지 않는다(순수 함수) — 비어드민은 step 4, 어드민은 서버가 본다(43 S6b).

### 2.2 step 4 (비어드민) — `envToolScope(toolName, input)`

지금 콜백(`build-stream-options.ts:510–535`)의 순서는 그대로다: ① 환경 gate(`checkEnvironmentToolAccess`) — 허용이면 끝 ② "어드민
전용"이면 ①의 거절 문구(없으면 어드민 전용 문구)로 막고, 아니면 일반 MCP grant 검사 ③ 막혔으면 비밀 grant로 한 번 더(`checkSecretAccess`
— 그 호출이 비밀을 쓸 때만). **"어드민 전용"의 뜻은 지금과 같다: 그 환경의 grant가 없고, 비밀을 쓰는 호출이면 그 비밀의 grant도
없으면, 비어드민에게 닫힌다.** 거절일 때 돌려주는 문구도 지금 콜백 그대로다 — ③에서 빠진 비밀이 있으면 비밀 사용 문구(비밀 카드),
아니면 ①의 환경 문구 또는 어드민 전용 문구(`:517–532`).

바뀌는 것은 ①–③이 "이 호출의 서버 이름과 쓰는 절"을 어디서 얻느냐뿐이다:

| 호출 | 범위(서버 이름) | 어드민 전용 | 쓰는 절(비밀) |
|---|---|---|---|
| `mcp__server-tools__<t>` + 문자열 `server` | `server` | `ADMIN_ONLY_SERVER_TOOLS`(이름 기준, 지금 그대로) | 지금 표(`secret-access.ts:53–89`) |
| `mcp__dev-tools__gh` + `account` 키 | `account`(문자열일 때) | 예 — 키가 있으면 언제나 | 그 서버의 `github` |
| `mcp__dev-tools__gh`, `account` 키 없음 | 없음 | 아니오 | 없음 — 지금처럼 열림 |
| `mcp__phone__call` | `line`(문자열일 때) | 예 — 이름 기준, 입력과 무관 | 그 서버의 `phone` |
| `mcp__phone__calls` | `line`(문자열일 때) | 예 — 이름 기준, 입력과 무관 | 없음(비밀 grant로 열리지 않음) |
| 그 밖의 `mcp__` 호출 | 없음 | 아니오 | 없음 — 지금 분기 그대로(일반 grant 검사) |

범위가 없거나 환경의 서버가 아니면 ①은 판단하지 않고(`undefined`) ②로 간다 — 어드민 전용이면 거절. 그래서 `line`이 없거나
문자열이 아닌 `phone` 호출은 비어드민에게 거절이다. 결과가 43 S5 판정표다. 비밀 카드(`:572–590`)의 `tool` · `server`도 범위에서
읽는다(`gh` · `call`과 그 서버 이름).

집행점은 이 콜백 하나다 — `checkMcpToolPermission`을 만드는 곳은 `build-stream-options.ts:510`뿐이고, 사고(incident) 세션의 `() => null`
(`src/incident/sdk-options.ts:388`)은 그 모드가 허용 목록의 증거 도구 밖을 모두 거절하므로(`evaluateIncidentReadOnly`) `gh` + `account`를 열지 않는다.

`checkEnvironmentToolAccess` · `secretsForCall`의 시그니처는 그대로 두고, 안에서 `envToolScope`로 서버 이름 · 쓰는 절을 얻는다 —
server-tools 호출의 결과가 같으므로 기존 시험이 무수정 통과한다(43 A7).

### 2.3 Lean

`Primitives.ghArgv`(Model.lean:182)의 뜻을 "step 1b가 부르는 해석기(`account` 키가 있으면 이름 꼴 + 두 형태 해석기)의 거절 이유"로
넓힌다. 판정 구조는 같으므로 증명(`ProofsDevToolsGh.lean`)은 그대로 서고, 벡터에 `account` 입력 — 두 형태 허용, 형태 밖 거절, 이름 꼴
아님 거절 — 을 더한다. 기존 벡터는 무변경. step 4는 지금처럼 원시값 `checkMcpToolPermission`이므로 S5 판정표는 TS 시험이 고정한다.

## 3. D2 — 호출처

- 스킬 두 개와 배포 프롬프트의 "환경의 리더 먼저(`github.server` → `gh_read`)" 절을 지운다. 프로필 키 `github.server`는 읽지
  않는다(있어도 무시) — 읽기는 아래 절의 봇 `gh`다.
- server-tools `gh_read` · `gh_pr`: 응답 content에 안내 블록 하나를 더한다 — 본문(`gh_pr view`의 JSON 등)은 그대로 첫 블록이다.
  `gh_pr approve/merge`의 안내는 `account` 형태를 그대로 보여 준다.
- 환경 스킬 승인 카드 문구(`env-skill-permission-blocks.ts:95`)의 `gh_pr`를 "GitHub 승인 · 머지"로.

## 4. D3 — 전화

- 새 패키지 `@soma/mcp-server-phone`(`packages/mcp-servers/phone/`): `env-phone.ts`를 옮기고 `call` · `calls` 두 도구. 입력은 지금
  `phone_call` · `phone_calls`(server-tools `:1932–1980`)에서 `server`를 `line`으로 바꾼 것, 설정은 지금처럼 server-tools 서버의 `phone`
  절. 서버 env = `SOMA_CONFIG_FILE` · `SOMA_AUDIT_DIR` · `SOMA_PHONE_DIR` · `SOMA_PHONE_CONTEXT` · `SOMA_REQUESTER`. 비밀 저장소는 주지 않는다 —
  전화 키는 데몬이 쥐고 MCP 서버는 풀지 않는다(server-tools `:236–245`).
- 서버는 `phone` 절이 있는 서버가 하나라도 있을 때만 뜬다. 회선 · 요청 파일 · 기록 · 대시보드 통화 카드는 그대로(데몬 쪽 무변경).
- 원장 `tool: 'phone.call'`. server-tools에서 두 도구와 카탈로그 항목을 지운다. 대시보드 server-tools 탭은 서버의 절을 설정에서 읽으므로
  (`server-tools-routes.ts:102`) `phone` 절은 그대로 보이고, 그 서버의 도구 목록(`:103`)에서만 전화 도구가 빠진다. D5의 GitHub 도구도 같다. 등록: `internal-mcp-server-resolver.ts` ·
  `scripts/smoke/mcp-bins.js` · `mcp-config-builder.ts`(allowedTools `mcp__phone`). `.prd/30` · `31`의 도구 이름을 갱신한다.

## 5. 설정 — 옮기지 않는다

43 결정 11. 환경 GitHub 계정 · 전화 회선은 server-tools 서버의 `github` · `phone` 절에 남고, 환경 정의(`env-users.ts:48`)도 그대로다.
`account` · `line`은 그 서버 이름이다.

## 6. D5 — 제거

조건 = 43 결정 10. S5 GitHub 행의 비교 시험은 지우지 않고 그때의 기대값으로 고정해 남긴다(비교 대상이 사라져도 새 경로의 권한 시험은 남는다). 지우는 것: `gh_read` · `gh_pr` 도구 · `GH_PR_ACTIONS` · 카탈로그 두 항목 · 비밀 표의 두 갈래 · 스킬 · 문서의 옛 이름 ·
안내 블록, `readRefs`(그때 `loadEnvGithub`에서도 뺀다).

## 7. 원격 노드 (43 S10)

dev-tools · phone은 soma 내부 stdio 서버라 노드 카드에서는 중계되고 메인에서 돈다([`42`](42-remote-node-architecture.md) R6,
#1551). 메인 종단은 `evaluateToolPolicy` 판정을 집행하므로 §2가 그대로 적용된다. #1551의 비밀 아닌 env 이름 목록에 dev-tools · phone이
새로 받는 경로 · 식별자 env(`SOMA_CONFIG_FILE` · `SOMA_SECRETS_DIR` 경로 · `SOMA_AUDIT_DIR` · `SOMA_PHONE_DIR` · `SOMA_PHONE_CONTEXT` ·
`SOMA_REQUESTER`; 비밀 저장소 경로는 dev-tools에만)를 server-tools와 같게 둔다 — 값(토큰 · 키)은 env에 없다. 늦게 머지되는 쪽이 맞춘다. 목록이 빠진 채면 노드 경로가
실패로 닫힌다(유출 아님).

## 8. 시험 (시나리오 → 시험)

| 시나리오 | 시험 | 단위 |
|---|---|---|
| S2 · S3 | 가짜 GitHub(fetch 주입)으로 승인 · 머지, 리뷰 SHA 고정 · 직전 재확인 · 원장 intent/done 행(`tool: 'dev-tools.gh'`) | D1 |
| S4 · S4a | SHA 다름 · 체크 빨강/대기 · 작성자/base/레포 목록 밖 · 메서드 밖 → 쓰기 0 · 원장 0, 어드민 요청자도 같음 | D1 |
| S5 | 판정표의 모든 칸. GitHub · `phone.call` 행은 같은 서버 · 같은 grant의 `gh_pr` · `phone_call` 호출과 판정 · 문구 · 비밀 카드 인자를 도구 이름만 빼고 나란히 비교(전화는 D3 전에 옛 도구로 기대값 고정), `phone.calls` 행은 명시 규칙 | D1(GitHub 행) · D3(전화 행) |
| S6a · S6b | `""` · `1` · `null` · 이름 글자 밖 → step 1b · 서버 거절 / ⓐ 서버 이름 아님 → 비어드민 step 4 거절 · 어드민 서버 거절 / ⓑ `github` 절 없는 환경 서버 + 환경 grant → 정책 허용 · 서버 거절. 모두 fetch 0 · spawn 0 | D1 |
| S7 | `pr review --approve` · `pr merge --admin` · `--repo=o/r` · `-Rofoo` · `-F` · `-R o/a --repo o/b` · 대문자 SHA · 같은 필드 두 번 · 읽기 → 거절 | D1 |
| 설정 검증 | `account` 경로에서 `approveWhen.authors`가 문자열 → 거절(지금 `gh_pr` 시험과 같은 입력) | D1 |
| A3 | 기존 dev-tools · `gh-argv` 시험 무수정, `gh` 자식 env에 `SOMA_*` 0 | D1 |
| A7 | 기존 `server-tools-gh-pr` · `server-tools-gh-read` · `env-github` · `env-audit` · step 4 콜백 · `checkEnvironmentToolAccess` · `secret-access` 시험과 정책 벡터 무수정(import 경로만) | D1 |
| S8 | 옛 도구 응답의 첫 블록이 지금과 같고 안내 블록이 하나 더 | D2 |
| S9 | 요청 파일 · 결과 파일(가짜 데몬) · `calls` 대기 · 원장 `phone.call` · server-tools `tools/list`에 전화 없음 | D3 |
| S10 | #1551 머지 뒤: 중계 설정에 dev-tools · phone이 메인 서버로 들어감 | #1551 이후 단위 |

실측(배포 뒤): D1 = 쓰기 없는 S4 · S6 · S7을 dev 호스트에서 바로, S2 · S3은 운영 단계 뒤 첫 정상 환경 배포의 원장 행. D3 = 시험 회선.
