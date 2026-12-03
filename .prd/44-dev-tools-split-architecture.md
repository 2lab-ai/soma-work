# 44 — dev-tools 분리: 구조와 시나리오별 경로

Status: planned · Date: 2026-12-03 · 에픽 #1578
한 층 위(무엇을) = [`43-dev-tools-split-spec.md`](43-dev-tools-split-spec.md) · 앞선 구조 = [`25`](25-env-access-architecture.md) ·
[`31`](31-phone-calls-architecture.md) · [`33`](33-secret-access-architecture.md) · [`42`](42-remote-node-architecture.md) R6

줄 번호는 main `cbe0356fe` 기준이다.

## 0. 미니맵

| 파일 | 역할 | 바뀜 | 단위 |
|---|---|---|---|
| `packages/process-shared/src/env-github/env-github.ts` · `env-audit.ts` | 환경 승인 · 머지 규칙(REST) · 감사 원장 | `packages/mcp-servers/server-tools/`에서 옮김, 내용 무변경 | D1 |
| `packages/process-shared/src/dev-tools/gh-account-argv.ts` | `account` 호출의 두 형태 해석기 | 새 파일 | D1 |
| `packages/mcp-servers/dev-tools/dev-tools-mcp-server.ts` | `gh {args, account?}` | `account` 분기 | D1 |
| `src/agent-runtime/policy/tool-policy.ts:276–297` | step 1b dev-tools 갈래 | `account`면 두 형태 해석기 | D1 |
| `src/env-tool-scope.ts` | "이 호출은 어느 환경 설정의 것인가" 한 함수 | 새 파일 | D1 |
| `src/agent-runtime/claude-code/build-stream-options.ts:505–535` · `src/env-skill-registry.ts:234` · `src/secrets/secret-access.ts:53` | step 4 콜백 · 환경 gate · 비밀 표 | server-tools 전용 접두어 대신 `env-tool-scope` | D1 |
| `src/mcp-config-builder.ts:442–447` | dev-tools 서버 env | 설정 · 비밀 · 원장 · 요청자 env 추가 | D1 |
| `verification/lean/SomaVerify/ToolPolicy/Model.lean:830–860` · 벡터 | step 1b dev-tools 모델 | 원시값 `ghArgv`의 뜻에 `account` 포함, 벡터 추가 | D1 |
| `src/local/skills/deploy-qa/SKILL.md:14,48` · `qa-issue/SKILL.md:33,53` · `src/prompt/workflows/deploy.prompt:96,99` | 환경 토큰 읽기 안내 | 봇 `gh` 읽기로 | D2 |
| `packages/mcp-servers/server-tools/server-tools-mcp-server.ts:879–1225` | `gh_read` · `gh_pr` | 결과에 안내 한 줄 + 사용 로그 줄 | D2 |
| `packages/mcp-servers/phone/phone-mcp-server.ts` (+ `env-phone.ts`) | `call` · `calls` | 새 패키지, server-tools에서 옮김 | D3 |
| `src/env-users.ts:48` · 설정 로더 · `scripts/migrate-dev-tools-split.ts` | 환경 정의 · 설정 위치 | `dev-tools.accounts` · `phone.lines` | D4 |

## 1. D1 — dev-tools `gh`의 `account`

### 1.1 입력

`gh {args: string[], account?: string}`. `account`가 **있으면**(키가 있으면, 값과 무관하게) 환경 경로, 없으면 지금의 봇 경로다.
봇 경로는 바뀌지 않는다(43 A3).

### 1.2 두 형태 (`classifyAccountGhArgv(args)`)

토큰 단위로만 해석한다. `--flag=value` 붙은 꼴, 알 수 없는 토큰, 같은 키 두 번은 모두 거절한다.

| 형태 | 토큰 | 결과 |
|---|---|---|
| 승인 | `api` · `-X POST`(또는 `--method POST`) · `repos/<owner>/<repo>/pulls/<n>/reviews` · `-f event=APPROVE` · `-f commit_id=<40자 소문자 hex>` · 선택 `-f body=<글>`(`-f`는 `--raw-field`와 같음) | `{op: 'approve', repo, pr, sha, body?}` |
| 머지 | `pr` · `merge` · `<n>` · `-R <owner>/<repo>`(또는 `--repo`) · `--match-head-commit <40자 hex>` · `--merge`/`--squash`/`--rebase` 중 정확히 하나 | `{op: 'merge', repo, pr, sha, method}` |

`<n>`은 1 이상의 십진수, `<owner>/<repo>`는 GitHub 이름 글자만. `-F`(타입 변환 · `@파일`)는 거절한다. 거절 문구는 두 형태를 그대로
보여 준다. 이 함수는 정책(step 1b)과 서버가 같이 쓴다 — #1574의 `classifyGhArgv`와 같은 방식.

### 1.3 서버 흐름 (S2 · S3 · S4 · S6 · S7)

```
createGhTool.call(input)                                   dev-tools-mcp-server.ts:446
 ├ 'account' in input ?
 │   ├ account가 이름 꼴이 아님 → 거절(S6)                  네트워크 0
 │   ├ classifyAccountGhArgv(args) 거절 → 거절(S7)          spawn 0
 │   ├ loadEnvGithubAccount(account)                        SOMA_CONFIG_FILE의 그 이름 `github` 절 하나만, 그 절의
 │   │     없음 → "no GitHub account <name>"(S6)            `$secret`만 SOMA_SECRETS_DIR에서 푼다(server-tools:249와 같은 함수)
 │   ├ allowedRepo · prState(환경 토큰)                     env-github (옮김) — server-tools:1150–1153과 같은 순서
 │   ├ approvalProblem / mergeProblem → "not approved/merged: …"(S4)   원장 0행
 │   ├ SOMA_REQUESTER 없음 → 거절                           server-tools:1165와 같음
 │   ├ appendAudit(intent, tool 'dev-tools.gh')             실패하면 하지 않음
 │   ├ approve(…sha…) / merge(…sha, method)                 리뷰 SHA 고정 · 직전 재확인 · 되돌림 — 지금 코드 그대로
 │   └ appendAudit(done | failed | unknown)                  server-tools:1196–1216과 같은 문구 규칙
 └ (없음) 지금의 봇 경로                                     :450–490 무변경
```

`handleGhPr`(server-tools:1142)의 본문은 `runEnvPrAction({env, op, fetch, auditTool})` 하나로 뽑아 두 서버가 같이 부른다 — 옛 도구가
남아 있는 동안(D2–D5) 두 경로가 같은 코드다. 차이는 원장 `tool` 값뿐이다(`gh_pr` / `dev-tools.gh`).

환경 토큰은 이 프로세스 메모리에만 있다. `gh` 자식은 띄우지 않고(REST 직접), 봇 경로 자식의 env는 지금처럼 허용 목록
(`buildGhEnv` :222)이라 `SOMA_*`가 넘어가지 않는다 — 시험으로 고정한다.

### 1.4 dev-tools 서버 env (`mcp-config-builder.ts:442`)

지금: `SOMA_DEV_TOOLS_GH_CONFIG_DIR`만. 더함: `SOMA_CONFIG_FILE` · `SOMA_SECRETS_DIR` · `SOMA_AUDIT_DIR`(`DATA_DIR/env-audit`) ·
`SOMA_REQUESTER`(server-tools :826–856과 같은 계산). 서버는 봇 신원 폴더가 없어도 환경 계정이 하나라도 설정돼 있으면 뜬다 —
봇 경로는 그때 지금처럼 "no bot GitHub identity"로 거절한다.

## 2. D1 — 권한

### 2.1 step 1b (모든 유저, 어드민 포함)

`checkDevopsSecretForTool`의 dev-tools 갈래(`tool-policy.ts:278`): `account` 키가 있으면 이름 꼴 검사 + `classifyAccountGhArgv`,
없으면 `classifyGhArgv`. 이름이 설정에 있는지는 여기서 보지 않는다(순수 함수) — step 4와 서버가 본다.

### 2.2 step 4 (비어드민) — `envToolScope(toolName, input)`

| 호출 | 범위 이름 | 어드민 전용 | 비밀 절 |
|---|---|---|---|
| `mcp__server-tools__<t>` + `server` | `server` | `ADMIN_ONLY_SERVER_TOOLS` | 지금 표(`secret-access.ts:53–89`) |
| `mcp__dev-tools__gh` + `account` | `account` | 예 ("an environment's own GitHub token … admins only") | 그 이름의 `github` |
| `mcp__dev-tools__gh` (account 없음) | 없음 — 지금처럼 열림 | — | — |
| `mcp__phone__call` + `line` (D3) | `line` | 예 | 그 이름의 `phone` |
| `mcp__phone__calls` + `line` (D3) | `line` | 환경 회선이 아니면 예 | 없음 |

step 4 콜백(`build-stream-options.ts:510`)은 이 표의 답으로 지금과 같은 순서를 돈다: 환경 gate(`checkEnvironmentToolAccess`가 범위
이름으로 `environmentOfServer`) → 어드민 전용 → server-tools grant(server-tools 호출만) → 비밀 grant(`checkSecretAccess`가 범위로
`secretsForCall`). 거절 카드(`:572–590`)의 `tool` · `server`도 범위에서 읽는다. 결과: S5의 거절 · 카드가 `gh_pr`와 같다.

### 2.3 Lean

`Primitives.ghArgv`(Model.lean:182)의 뜻을 "step 1b가 부르는 해석기(`account`면 두 형태 해석기)의 거절 이유"로 넓힌다. 판정 구조는
같으므로 증명(`ProofsDevToolsGh.lean`)은 그대로 서고, 벡터(`verification/vectors/tool-policy.json`)에 `account` 입력 — 두 형태
허용, 형태 밖 거절, 이름 꼴 아님 거절 — 을 더한다. step 4는 지금처럼 원시값 `checkMcpToolPermission`이다.

## 3. D2 — 호출처

- 스킬 두 개와 배포 프롬프트의 "환경의 리더 먼저(`github.server` → `gh_read`)" 절을 지운다. 프로필 키 `github.server`는 읽지
  않는다(있어도 무시) — 읽기는 아래 절의 봇 `gh`다. SHA 내용 읽기 제한(`readRefs`)은 봇 경로에 없다(43 결정 1).
- server-tools `gh_read` · `gh_pr`: 결과 끝에 한 줄 "This tool is going away: use `mcp__dev-tools__gh` (…)." `gh_pr approve/merge`의
  안내는 `account` 형태를 그대로 보여 준다. 호출마다 stderr 로그 한 줄 `deprecated server-tools tool {tool, action, server}`(요청자 없음,
  비밀 없음) — 43 A8의 출처.
- 환경 스킬 승인 카드 문구(`env-skill-permission-blocks.ts:95`)의 `gh_pr`를 "GitHub 승인 · 머지"로.

## 4. D3 — 전화

- 새 패키지 `@soma/mcp-server-phone`(`packages/mcp-servers/phone/`): `env-phone.ts`를 옮기고 `call` · `calls` 두 도구. 입력은 지금
  `phone_call` · `phone_calls`(server-tools:1932–1980)에서 `server`를 `line`으로 바꾼 것. 서버 env = `SOMA_CONFIG_FILE` ·
  `SOMA_SECRETS_DIR` · `SOMA_AUDIT_DIR` · `SOMA_PHONE_DIR` · `SOMA_PHONE_CONTEXT` · `SOMA_REQUESTER`(지금 server-tools가 받는 것).
- 서버는 설정에 전화 회선이 하나라도 있을 때만 뜬다. 회선 · 요청 파일 · 기록 · 대시보드 통화 카드는 그대로(데몬 쪽 무변경).
- 원장 `tool: 'phone.call'`. server-tools에서 두 도구와 카탈로그 항목을 지운다. 등록: `internal-mcp-server-resolver.ts` ·
  `scripts/smoke/mcp-bins.js` · `mcp-config-builder.ts`(allowedTools `mcp__phone`). `.prd/30` · `31`의 도구 이름을 갱신한다.

## 5. D4 — 설정 이동

```json
"dev-tools": { "accounts": { "<org>-dev2": { "envUser": "env:<org>-dev2", "token": {"$secret": "…"}, "repos": ["o/r"],
                                             "approveWhen": {…}, "mergeWhen": {…}, "mergeMethods": ["squash"], "requiredChecks": ["…"] } } },
"phone":     { "lines":    { "<org>-dev2": { "envUser": "env:<org>-dev2", …지금 phone 절 그대로 } } }
```

- 환경 정의(`environmentsFromConfig`, env-users.ts:48)는 server-tools 항목에 더해 두 곳의 `envUser`도 모은다. `Environment`에
  `accounts` · `lines`를 더하고, `environmentOfServer`는 범위 이름으로 세 목록을 본다. 같은 이름이 서로 다른 `envUser`를 말하면 그
  이름은 빠지고 로그가 남는다.
- 읽기 순서: 새 위치 → 없으면 옛 위치(그 server-tools 항목의 `github` · `phone`) + 경고 로그, 한 릴리즈 동안. 비밀 표 · `cf_api` 소스
  (같은 이름의 계정)도 같은 함수를 쓴다.
- `scripts/migrate-dev-tools-split.ts`: 옛 절을 새 위치로 옮기고(`envUser`를 따라 적음) 백업을 남긴다. 다시 돌려도 같은 결과,
  `--reverse`로 되돌린다. 시험 = 왕복 후 바이트 동일.
- 대시보드 server-tools 탭은 카탈로그의 절만 보여 주므로 `github` · `phone`이 빠진다. 계정 · 회선 편집 화면은 이번 범위가 아니다(설정
  파일 + 스크립트).

## 6. D5 — 제거

조건: 43 A8의 두 출처가 7일 0. 지우는 것: `gh_read` · `gh_pr` 도구 · `GH_PR_ACTIONS` · 카탈로그 두 항목 · 비밀 표 두 갈래 · 스킬 ·
문서의 옛 이름, 옛 설정 위치 읽기. `readRefs`도 함께 없어진다.

## 7. 원격 노드 (43 S10)

dev-tools · phone은 soma 내부 stdio 서버라 노드 카드에서는 중계되고 메인에서 돈다([`42`](42-remote-node-architecture.md) R6,
#1551). 메인 종단은 `evaluateToolPolicy` 판정을 집행하므로 §2가 그대로 적용된다. #1551의 비밀 아닌 env 이름 목록
(`BUILDER_NON_SECRET_ENV_NAMES`)에 이 문서가 dev-tools · phone에 새로 주는 식별자 · 경로 env(`SOMA_CONFIG_FILE` · `SOMA_AUDIT_DIR` ·
`SOMA_PHONE_DIR` · `SOMA_PHONE_CONTEXT` · `SOMA_REQUESTER`, 비밀 저장소 경로 `SOMA_SECRETS_DIR`)를 server-tools와 같게 둔다 — 늦게
머지되는 쪽이 맞춘다.

## 8. 시험 (시나리오 → 시험)

| 시나리오 | 시험 | 단위 |
|---|---|---|
| S2 · S3 | 가짜 GitHub(fetch 주입)으로 승인 · 머지, 리뷰 SHA 고정 · 직전 재확인 · 원장 intent/done 행(`tool: 'dev-tools.gh'`) | D1 |
| S4 | SHA 다름 · 체크 빨강/대기 · 작성자/base 목록 밖 · 메서드 밖 → 쓰기 0 · 원장 0 | D1 |
| S5 | 정책: 비어드민 grant 없음 → step 4 거절 + 카드 인자(`tool`, `server`) · 환경 grant/비밀 grant → 허용 | D1 |
| S6 | `account` 없는 이름 · `""` · `1` · `null` → 정책 · 서버 거절, fetch 0회, 봇 `gh` spawn 0회 | D1 |
| S7 | `pr review --approve` · `pr merge --admin` · `--repo=o/r` · `-F` · 읽기 · 같은 키 두 번 → 거절 | D1 |
| A3 | 기존 dev-tools · gh-argv 시험 무변경 통과, `gh` 자식 env에 `SOMA_*` 0 | D1 |
| S8 | 옛 도구 결과 끝 안내 줄, 로그 줄 1개 | D2 |
| S9 | 요청 파일 · 결과 파일(가짜 데몬) · `calls` 대기 · 원장 `phone.call` · server-tools `tools/list`에 전화 없음 | D3 |
| A7 | 마이그레이션 왕복, 옛 위치 읽기 경고, `envUser` 충돌 이름 빠짐 | D4 |

실측(배포 뒤): D1 = 쓰기 없는 S4 · S6 · S7을 dev 호스트에서 바로, S2 · S3은 운영 단계 뒤 첫 정상 환경 배포의 원장 행. D3 = 시험
회선. D4 = dev 호스트 설정 이전 뒤 S2 · S9 재실측.
