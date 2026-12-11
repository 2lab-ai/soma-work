# soma-work

Slack에서 Claude Code SDK를 통해 AI 코딩 어시스턴트를 제공하는 TypeScript 봇.

## Slack Reference

- Slack UI/API/AI 앱 구현 기준 문서는 `docs/misc/reference/slack-block-kit.md`.
- Slack Block Kit payload 필드를 추가하거나 변경할 때는 `docs/misc/reference/slack-block-kit.md`의 제약과 공식 링크를 먼저 확인.

## Documentation Reference

- 문서 라우팅의 시작점은 `docs/README.md`.
- 완료/아카이브된 작업은 `docs/archive/completed-work.md`에 증거 링크 중심으로 정리.
- repo-wide architecture decision은 `docs/adr/README.md`와 `docs/adr/000N-*.md`에 기록.
- `CLAUDE.md`에는 반복적으로 필요한 agent 행동 규칙만 둔다. 완료 이력, 긴 조사 내용, changelog는 `docs/`로 보낸다.

## Rules (반복 패턴 — 코드 손대기 전 확인)

반복 적용되는 패턴 규칙은 `rules/`에 산다. 진입점: **`rules/README.md`**. 특히:

- `rules/auth.md` — Claude **API 인증** 단일 경로.
- `rules/permission.md` — **인가(도구 허용/거부)** 단일 결정 파이프라인. (인증≠인가)
- `rules/config.md` — **설정(env·파일) 단일 출처** + **상태 저장 원자성**.
- `rules/packaging.md` — **`@soma/*` 패키지 경계**. 추출은 이동(복사 금지), 이중 출처 해소.
- `verification/LEDGER.md` — **Lean 검증 대장**. `T2:<Module>` 파일은 Lean 모델이 있다: 동작을 바꾸면
  `verification/lean/SomaVerify/<Module>/Model.lean`(+증명)을 함께 고치고 `npm run verify:lean`으로 벡터를 재생성한다.
  전체 import 그래프 정리(레이어링·CLI 로드 순수성·MCP stdio 순수성)는 CI **Lean Verify**가 매번 다시 증명한다.

config·permission·packaging 횡단 부채 맵: `docs/current/spec/architecture-map.md` (전체 와이어링 SSOT는 `docs/misc/reference/architecture.md`).

## Architecture

**Facade Pattern** — 복잡한 서브시스템을 단순한 인터페이스로 제공:

| Facade | 역할 | 위임 대상 |
|--------|------|----------|
| `SlackHandler` | Slack 이벤트 처리 | `EventRouter`, `CommandRouter`, `StreamProcessor` |
| `ClaudeHandler` | Claude SDK 통합 | `SessionRegistry`, `PromptBuilder`, `McpConfigBuilder` |
| `McpManager` | MCP 서버 관리 | `ConfigLoader`, `ServerFactory`, `InfoFormatter` |
| `AgentManager` | 멀티 에이전트 인스턴스 기동 | `AgentInstance` (App + Handler per agent) |

**Pipeline**: `InputProcessor` → `SessionInitializer` (dispatch + onboarding + channel routing) → `StreamExecutor`

### Module Layout

숫자 카운트는 여기 적지 않는다 — 하드코딩된 카운트는 반드시 drift한다. 항상 디렉토리를 직접 확인.
config·permission·packaging 횡단 관심사 맵: `docs/current/spec/architecture-map.md`.

```
src/
├── slack/           # Slack 모듈 (SRP 분리)
│   ├── actions/     # 인터랙티브 액션 핸들러
│   ├── pipeline/    # 스트림 처리 파이프라인
│   ├── commands/    # 명령어 핸들러
│   ├── directives/  # 채널/세션 링크 디렉티브
│   ├── formatters/  # 출력 포맷터
│   └── z/           # /z 명령어 surface + 비-admin DM 입력 게이트
├── agent-runtime/   # Claude Agent SDK 실행 런타임
├── auth/            # CCT lease + query env 주입
├── conversation/    # 대화 기록 및 리플레이
├── model-commands/  # 모델 커맨드 카탈로그 & 검증
├── mcp/             # MCP 서버 관리
├── github/          # GitHub App 인증 + Git 자격증명
├── permission/      # Slack 권한 프롬프트
├── plugin/          # 플러그인 시스템 (마켓플레이스, 캐시)
├── prompt/          # 시스템 프롬프트 + workflows/ (디스패치 워크플로우)
├── persona/         # 봇 페르소나
├── sandbox/         # 실행 샌드박스 게이트
├── metrics/         # 토큰/비용 텔레메트리
├── token-burn/      # 토큰 소진 알림: 매시간 프로바이더별 속도(플랜 가중 계정분) → 소진 예측 → 기준 시간(기본 3h) 안이면 알림 채널 + 스레드에 최근 1시간 토큰 상위 세션 3개
├── process-monitor/ # 세션별 Claude Code 프로세스 트리 CPU·메모리 · 일시중지/재개 · 노드 가용량 (ADR 0003) — 샘플러 코어는 `@soma/common/process-sampler`(노드 에이전트도 같은 것으로 잰다, #1537)
├── remote-node/     # 원격 실행 노드의 메인 쪽: 등록 토큰 · 노드 등록부 · control/data 연결 허브 · 라우트 · install.sh (#1529) · 노드 턴(턴 토큰 · LLM 프록시 · git 자격 원장, #1531) · 노드 카드 MCP(통과 기록 · 중계 종단 · SDK MCP 게이트 · 파일 다리, #1532) · 노드 프로필(상대 폴더 · 플러그인 묶음 제공 · 업로드 · 샌드박스 스위치, #1533) · 경로 사실 RPC(`workspace-host.ts`)와 디스패치(소유자 검사 · 관리자 턴 알림 · 턴 기록, #1534) · 노드 카드 프로세스(`node-processes.ts`, #1537) · 노드 카드 폴더 읽기(control `read` — 변경점 · PR 연결 · 파일 보기 · 아티팩트, `node-reads.ts`, #1538) · 노드 카드 대화 미러(`conversation-mirror.ts` — 봉인으로 증명, #1539) — 스위치가 켜졌을 때만 지연 로드. 카드의 대화를 어디서 읽나(메인 카드는 메인, 노드 카드는 증명된 미러만)는 원격 코드가 아닌 `src/remote-node-transcripts.ts`. 사용자 배치 규칙(내 카드 · 내 노드 · 첫 턴 전 계획 · 고정, #1535)은 원격 코드가 아닌 `src/remote-node-placement.ts`
├── notification-channels/  # Slack·DM·Telegram·Webhook 출력 라우팅
├── cli/             # `somawork` 컨트롤러 (데몬과 별개 프로세스 — 아래 참조)
│   ├── index.ts     # 라우터: 공개 커맨드 + 비공개 Slack 훅 라우트
│   ├── args.ts      # 커맨드별 문법 테이블 (토큰 1개당 정확히 1회 소비)
│   ├── doctor.ts    # 주입된 seam만 쓰는 진단 게이트
│   ├── profile.ts   # ProfileName + 프로파일 경로/서비스 식별자
│   ├── service.ts   # launchd user agent 설치/기동
│   ├── production-seams.ts  # 실제 배선 + 패키징된 asset 경로 상수
│   └── setup/       # 온보딩 state machine (orchestrator, materialize, slack-*, llmux)
├── phone/           # 전화: 한국AI통신 회선(PhoneService) · 통화 음성 세션(VAD→STT→query()→TTS) · 통화 기록 (.prd/30·31)
├── local-harness/   # soma-work 전용 플러그인 `local` — 하네스 MCP(작업 카드)를 부르는 스킬 (auto-es). 마켓플레이스에 없음
└── local/           # Claude Code SDK 로컬 플러그인 `zworkflow` (skills/, agents/, hooks/) — 범용, 하네스 호출 금지

packages/            # 워크스페이스 패키지
├── mcp-servers/     # 내장 MCP 서버 (agent, cron, model-command, user-action, permission, server-tools, ...)
├── remote-node/     # 원격 실행 노드의 전선(프레임·WebSocket 채널·노드 실행기 · control 프레임 · 노드 키 인증 · 플러그인 묶음 #1533 · 노드 읽기 모양 #1538) — 메인과 노드 에이전트가 함께 로드, 메인 의존 없음 (#1526 · #1528). 두 쪽이 같이 도는 git 체크아웃 리더(`checkout-*` · `git-*` · `line-diff` · `path-witness`, #1538)도 여기 — 이 모듈들만 메인 카드 코드가 로드해도 된다(전선은 안 끌어옴, 골든 시험)
├── soma-agent/      # 노드 에이전트 `soma-agent`(사용자 기계에서 상주: register · run · install-service · status · uninstall · 턴 루프백 프록시와 git helper #1531 · `mcp-relay <relayId>` 중계 stdio MCP와 턴 폴더 파일 읽기 #1532 · 노드 프로필(플러그인 캐시 · 프로젝트 설정 루트 · 업로드) #1533 · 턴의 프로세스 트리와 일시중지 `turn-processes.ts` #1537 · 카드 폴더 읽기 응답 `node-reads.ts` #1538 · 턴 대화 미러 `turn-mirror.ts` #1539) — `@soma/remote-node`·`@soma/common/process-sampler`·`ws`만 로드, 메인은 이 패키지를 로드하지 않음 (#1528)
├── common/ · slack/ · process-shared/ · test-utils/

somalib/             # soma 계열 공유 라이브러리 (model-commands, permission, cron)
services/a2t/        # 음성→텍스트 Python worker
infra/               # docker / slack manifest / claude 설정
scripts/deploy/      # stage-bundle.sh — 불변 런타임 번들 생성
scripts/smoke/       # deploy-bundle.js (배포 계약) · setup-package.js (setup/런타임 계약)
scripts/setup/       # DEPRECATED 셸 수집기 — 도달 불가, 번들 제외, 삭제 대기
```

전체 컴포넌트 와이어링은 `docs/misc/reference/architecture.md`가 SSOT.

### Controller vs daemon — 한 레포, 두 프로세스

`src/cli/`(컨트롤러 `somawork`)와 `src/index.ts`(데몬)는 다른 프로세스이고 규칙이 다르다.

- 컨트롤러는 **프로바이더도 Slack도 launchd도 직접 부르지 않는다.** 모든 효과는 주입된 seam으로 들어오고, 실제 배선은 `production-seams.ts` 한 곳에만 있다.
- `--json` 라우트의 stdout은 **정확히 한 개의 문서**다. 그래서 JSON 바디는 ambient stdout/stderr/console을 캡처한 뒤 하나의 큐(`withJsonOutputLock`)로 직렬화한다. 캡처를 새로 추가하는 바디는 반드시 그 큐 안에 있어야 한다 — 비공개 `_print-slack-manifest` 라우트도 포함이다(그 stdout이 곧 JSON 문서다).
- 어떤 에러 메시지도 그대로 출력하지 않는다. 허용 목록(`describeCliError`)에 없으면 고정 문구 + 검증된 클래스 이름뿐이다.
- `src/cli/`가 import하는 모듈은 **module load 시 부수효과가 없어야** 한다. `@soma/common/env-paths`는 로드 시 `git`을 실행하고 배너를 출력하므로, 순수 리졸버는 `@soma/common/soma-paths`에 있다. 여기서 실수하면 `--json` 첫 바이트가 배너가 된다.
- 프로파일 홈 오버라이드는 `SOMAWORK_HOME`이 정본, `SOMA_HOME`은 deprecated 별칭.

### 런타임 번들 계약

`scripts/deploy/stage-bundle.sh`가 만드는 트리 하나를 플릿 배포와 패키지 설치가 함께 쓴다.
런타임 루트 기준 고정 경로: `dist/cli/index.js`(실행 비트 필수) · `dist/run-with-rotating-logs.js` ·
`dist/index.js` · `config.default.json` · `.system.prompt.example` ·
`infra/slack/slack-app-manifest.json` · `dist/agent/soma-agent.mjs`(노드 에이전트 — `npm run build:agent`가 만든다). 자격증명·프로파일 상태·테스트·소스맵·TypeScript 소스는
들어가지 않는다.

번들 경로를 바꾼다면 `src/cli/production-seams.ts` 상수, `stage-bundle.sh` 복사 목록,
그리고 **두 스모크 모두**를 같은 커밋에서 고친다:

```bash
npm run build && npm run stage:bundle
npm run smoke:deploy-bundle && npm run smoke:setup-package
```

`smoke:setup-package`는 소스 트리가 아니라 **staged 트리**를 검사하고, 하드링크 사본에서
asset을 하나씩 지워 실패하는지까지 확인한다. 소스에 파일이 있다는 사실은 번들에 있다는 증거가
아니다.

## Design Decisions

1. **Facade Pattern**: 복잡한 서브시스템을 단순한 인터페이스로 제공
2. **Single Responsibility**: 각 모듈이 하나의 책임만 담당
3. **Pipeline Architecture**: 입력 전처리 → 세션 초기화 → 스트림 실행
4. **Append-Only Messages**: Slack 메시지 편집 대신 새 메시지 추가
5. **Session-Based Context**: 대화별 세션 유지
6. **Hierarchical CWD**: Thread > Channel > User 우선순위
7. **Workflow Dispatch**: 입력 분류 → 전문 워크플로우 프롬프트 적용
8. **Dependency Injection**: 테스트 용이성을 위한 의존성 주입

## Testing (TDD Required)

**모든 코드 변경은 Red-Green-Refactor TDD 프로세스 필수.**

### 워크플로우

1. **RED**: 실패하는 테스트 작성 → `npx vitest run` → 테스트 실패 확인
2. **GREEN**: 최소한의 구현 → `npx vitest run` → 테스트 통과 확인
3. **REFACTOR**: 코드 정리 → 테스트 여전히 통과 확인

### Push 규칙

- TDD 증명(RED→GREEN 로그) 없으면 `git push` 금지
- 커밋 전 반드시: `npx tsc --noEmit && npx vitest run`
- 새 기능/버그 수정 시 테스트가 먼저 존재해야 함

### 테스트 환경 격리

vitest `setupFiles`(`src/test-utils/vitest-setup.ts`)가 모든 테스트 파일 실행 전에 env를 허용 목록으로 줄이고
`SOMA_CONFIG_DIR`/`DATA_DIR`를 파일별 scratch 디렉터리로 고정한다. 그래서 배포 노드나 봇이 띄운 에이전트 셸
(`SOMA_CONFIG_DIR=/opt/soma-work/<env>`)에서 돌려도 그 배포의 `.env`·자격증명·data 디렉터리에 닿지 않는다.
테스트가 env 변수가 필요하면 테스트 안에서 직접 설정한다 — 셸에서 물려받는 값에 기대지 않는다.

### Mock 전략

- **Slack Mock**: `@soma/test-utils` (`packages/test-utils/src/mock-slack-api.ts`) — SlackApiHelper mock factory
- **Model Mock**: `@soma/test-utils` (`packages/test-utils/src/mock-claude-handler.ts`) — ClaudeHandler mock factory
- **Session Mock**: `@soma/test-utils` (`packages/test-utils/src/mock-session.ts`) — Session mock factory
- 모든 기능은 Mock 기반 e2e 테스트 커버리지 확보 목표

## Deployment

배포 모델이 둘이다. 섞지 마라.

- **플릿 배포 (레거시, 현행)** — 아래 브랜치 push. `/opt/soma-work/<env>` + `scripts/service.sh` +
  노드의 `.env`. 런북은 `docs/runbook/add-new-deploy.md`.
- **프로파일 패키지 (신규)** — `somawork setup` / `somawork service install`. 프로파일별 경로와
  `ai.2lab.somawork.<profile>` 레이블. **아직 포뮬러가 배포되지 않았고 clean-machine·실 Slack
  리시트도 없다** — 구현이 끝났다는 것과 출하됐다는 것을 문서에서 섞지 마라.

main 머지 시 자동 배포 없음. 명시적 브랜치 push로만 배포된다.

| 명령 | 대상 환경 | 배포 호스트 |
|------|----------|------------|
| `git push origin main:deploy/dev` | dev | repo 변수 `PREVIEW_DEPLOY_TARGETS`의 dev 호스트 |
| `git push origin main:deploy/prod` | prod (main) | repo 변수 `PRODUCTION_DEPLOY_TARGETS`의 호스트 |

수동 트리거도 가능:
```bash
gh workflow run deploy --ref main -f confirm=deploy
```

dev 배포를 일부 호스트로 좁히기(`.github/workflows/deploy.yml` "Resolve deploy targets"):

- **봇**은 `repository_dispatch`로 한다. GitHub App에 actions 쓰기 권한이 없어서 `gh workflow run`은 403이고, contents 쓰기로 되는 길은 이것뿐이다: `gh api repos/2lab-ai/soma-work/dispatches -f event_type=deploy-dev -f 'client_payload[targets]=<러너 라벨>[,<러너 라벨>]'`. 기본 브랜치(main) HEAD를 preview 채널로만 배포하고, 대상을 비우면 실행이 실패한다(dev 호스트 전부로 번지지 않음).
- **deploy/dev push**는 repo 변수 `PREVIEW_PUSH_TARGETS`(쉼표로 구분한 라벨, 비어 있으면 전부)로 좁혀진다.
- 대상 목록 변수(`PREVIEW_DEPLOY_TARGETS`)는 **줄이지 말고 고르기만 한다.** env 플러그인·배포 샌드박스 secret 줄은 그 목록 전체를 기준으로 검사되므로, 목록에서 호스트를 빼면 그 호스트를 가리키는 줄 때문에 다른 호스트의 배포까지 실패한다.
- 어떤 좁히기든 목록에 없는 라벨이 하나라도 있으면 실행이 실패한다.

## Key Gotchas

- **듀얼 인스턴스 금지**: 같은 Slack 토큰으로 여러 인스턴스 실행 시 메시지 중복/충돌. 개발은 `npm start`만 사용.
- **고정 작업 디렉토리**: 각 유저별 `{BASE_DIRECTORY}/{userId}/` 고정. 유저가 직접 설정 불가 (보안 격리).
- **Git push = 봇 identity만**: 봇 세션은 봇 자신의 GitHub App 토큰으로 push한다. `git`은 갱신마다 다시 쓰이는 gitconfig를, `gh`는 `GH_CONFIG_DIR`(`$DATA_DIR/gh/hosts.yml`, 갱신마다 다시 씀)를 읽는다 — 그 hosts.yml이 쓰여 있는 동안 에이전트 env에 `GITHUB_TOKEN`은 없다(쓰기에 실패하면 env로 돌아간다. 턴 시작 때 복사된 토큰은 한 시간 뒤 만료되어 `gh`가 401을 냈다, #834). 사람 gh 계정의 토큰을 꺼내 쓰지 마라 — `devops-secret-guard`가 `gh auth token` · `gh auth status --show-token` · `gh auth git-credential` · 키체인 덤프를 모든 봇·모든 권한 모드·admin까지 거부한다.
  환경(고객 저장소) 레포의 GitHub 작업은 `mcp__dev-tools__gh`로 한다 — 읽기는 봇(봇이 같은 레포를 읽는다), 환경 계정의 승인·머지는 `account: "<서버>"`와 두 형태(리뷰 REST `commit_id` 고정 · `pr merge --match-head-commit`)로, `gh_pr`와 같은 조건표·감사 원장(행의 `tool` = `dev-tools.gh`). 옛 server-tools `gh_read`·`gh_pr`는 없어진다(#1578, 지금은 응답에 안내 블록). 토큰은 `config.json` 환경 절의 `{"$secret"}`이고 어떤 모델도 보지 않는다. 별도 브로커(devops-tools·devops-broker)는 #1214에서 제거됐다.
  App identity로 push가 안 되면(그 repo에 앱 미설치, workflow 파일 변경 등) 우회하지 말고 멈춰서 유저에게 알린다.
- **공개 레포 — 호스트 이름·타사 이름 금지 (Sanitize Gate)**: `.github/workflows/sanitize-gate.yml`이 공개된 모든 커밋(파일·커밋 메시지·author 줄·브랜치/태그 이름)을 비밀 패턴으로 검사한다. 패턴은 두 secret에만 있다 — `SANITIZE_PATTERNS_SHARED`(2lab-ai/llmux와 같은 값: 사설 호스트 이름, 다른 회사 이름·도메인)와 이 레포 전용 `SANITIZE_PATTERNS`. 스크립트 `scripts/sanitize-scan.sh`는 llmux에 같은 사본이 있다 — 고치면 둘 다 고친다. 문서·주석·커밋 메시지에는 머신 이름 대신 "owner-mac", "공유 호스트"처럼 쓴다. 워크플로가 특정 러너를 골라야 하면 라벨을 repo 변수(`vars.CONTROL_RUNNER_LABEL`, `PREVIEW_DEPLOY_TARGETS`)에 둔다. 걸리면 커밋을 고쳐 쓴다(`git commit --amend`, force-push). 이미 공개된 커밋도 예외 목록에 올리지 않고 히스토리를 고쳐 쓴다(2026-11-12 전체 재작성). `scripts/sanitize-known-leaks.txt`는 비어 있다. 레포를 공개하거나 비공개 흔적을 히스토리째 지울 때는 `local:chore-open-source` 스킬 절차(조사 → 규칙 → 게이트 → 재작성 → 승인 후 교체 → clone 이전)를 따른다.
- **유저 작업 큐 (한 사람 한 번에 한 작업)**: 비-어드민은 동시에 한도(기본 1, 어드민 무제한, 대시보드 설정 "작업 큐" 탭 노브로 사람별 1~10·∞)만큼의 스레드만 턴을 돌린다. 게이트는 `SlackHandler.handleMessage`의 유휴 디스패치(`runInitial`) 직전 한 곳 — Slack·대시보드·크론이 모두 지난다. "진행 중" = 팔로업 슬롯이 잡힌 스레드 또는 골 루프가 다음 턴을 곧 돌리는 스레드(`runningTasksOf` — 첫 메시지는 세션이 생기기 전이라 인그레스의 `userTaskSlots` 맵으로 센다). 호스트 연속 턴(`hostTurn`·`autoResume`·`compactRedispatch`·에픽 자식)은 막지 않는다, 단 대기열에 있는 스레드로 오는 것은 같이 기다린다(골 연속 턴은 버림). 대기열 항목은 원문 이벤트를 `routeContext.userTaskEntryId`(호스트만 붙임, 인그레스가 한 번 소비 — 지어낸 id는 통과 못 함)와 함께 재생한다. 먼저 진행은 가장 늦게 시작한 작업을 `user-interrupted`로 멈추고 `resume` 항목을 그 뒤에 둔다 — 새 작업은 대기열 맨 앞에서 그 턴의 슬롯이 빌 때까지 기다린다(멈춤 요청 ≠ 턴 종료; 시작 중이라 멈출 손잡이가 없으면 호스트가 재시도). 호스트가 `stopResolved`로 결과를 알리고, 스스로 끝났거나 시간이 다 되면 `resume`을 지운다. 골 루프 사이(돌고 있는 턴 없음)만 바로 시작. 해제는 부팅 유예 20초 동안 어느 길로도 일어나지 않는다. 먼저 진행은 배포·QA 레인을 잡은 작업이나 env hand-off를 기다리는 작업(`RunningTask.guard`, `hostWaitFor`)을 멈추지 않는다 — 그것뿐이면 `protected`로 거절. pr-watch의 CI·리뷰 메시지는 대기열에 '요청'으로 서지 않는다: pr-watch 자체 전달(`createSettledDelivery`, 머지된 PR·종료된 세션은 거기서 버림)이 주인에게 빈 자리(`hasFreeSlot` — 한도 미만이고 대기 중인 것 없음)가 생길 때까지 잡아 두고 `routeContext.userTaskReady`로 넘긴다. 세션을 종료하면(`terminated`) 그 스레드의 대기 항목도 빠진다(`dropSession`, 수면 만료는 유지). Slack 재전송(봇 ack가 3초를 넘기면 `retry_attempt`·`timeout`으로 같은 이벤트가 다시 옴)은 같은 스레드·같은 `ts`면 `duplicate` — 줄에 있거나 30분 안에 빠진 메시지는 새 항목을 만들지 않고, 저장된 사본은 로드 때 첫 항목으로 합친다. 해제는 자기 스레드가 아직 도는 항목을 건너뛰고 다음 항목에 빈 자리를 준다(한도를 올리면 즉시 시작). 같은 작업 거절(.prd/36 v2 D11): 사람의 요청(크론·호스트 턴·같은 스레드 아님)이 낸 키(`keysInText` — GitHub 이슈·PR 링크·`owner/repo#N`·Jira 링크·대문자 Jira 키)가 모두 그 사람의 다른 스레드에서 진행(`RunningTask.keys` = 요청 키 ∪ 카드의 이슈·PR) 또는 대기 중이면 `same-work` — 시작하지 않고 스레드에 누가 하는지 알리며 `그래도 시작`(`routeContext.userTaskSameWorkOk`, 호스트만 붙임, 30분 메모리)으로 한 번 보낸다. 대기큐 카드는 응답 필요가 아니라 작업 큐 칸의 개인별 큐 탭에 그린다. 본문 `src/user-task-queue/`, 저장 `DATA_DIR/user-task-queue.json`(`records` = 내역)·`user-task-limits.json`. 같은 탭에서 사람별 **CPU 한도**(작업 하나, 기본 100% = 코어 1개, 어드민 무제한, `DATA_DIR/user-cpu-limits.json`)도 정한다 — 프로세스 모니터가 넘은 작업의 Claude Code 아래 프로세스를 듀티 사이클(SIGSTOP/SIGCONT, `src/process-monitor/cpu-throttler.ts`)로 맞춘다. 사람이 누른 일시중지는 절대 이어 실행하지 않고, 중지·종료 때 잡은 것을 모두 푼다(ADR 0003 §9).
- **원격 노드 등록 (#1529)**: `config.json` `remoteNodes: { registration, publicUrl }`(`src/remote-nodes-config.ts`, 부팅 때 한 번 읽음). 꺼져 있으면(기본) `agent install` · `/agent/*` · `/api/agent/register` · `/api/remote-nodes` · 설정 노드 탭이 **없다**(404, 명령 아님) — `src/remote-node/`는 `web-server.ts`와 `agent-install-handler.ts`의 지연 import로만 로드되고(예외: 기동 때 git 토큰 원장 정리 — 원장이 디스크에 있을 때만, #1531) 정적 import는 골든 시험이 막는다. `publicUrl` 없이 켜면 꺼진 것으로 본다. `revoked` 프레임은 등록부에서 삭제된 행(또는 주인이 지우는 중인 노드 — 삭제는 등록부 쓰기가 실패해도 연결을 끊고, 다시 지우면 다시 끊는다)에만 보낸다 — 모르는 노드 · 틀린 서명 · 오래된 ts는 `bye`와 닫기뿐(등록부가 망가져도 노드가 키를 지우지 않게). 채널 토큰은 (노드, control 세대, 세션, 턴, 채널)에 묶인 1회용 해시이고 헤더로만 받는다. control이 끝나면(끊김 · 교체 · 삭제 · 프로토콜 거절) 세대가 넘어가 그 세대의 미사용 토큰과 data 연결이 즉시 끝난다. 원격 CLI의 종료가 확인되지 않아 붙잡힌 세션은 그 노드가 `cleared: true`(data `exit` 또는 `turn-ended`)를 보낼 때만 풀린다(`confirmRemoteExit`, 그 노드에 준 턴만 — 시간·재접속·`liveTurns`에서 빠짐은 풀지 않는다). 확인이 종료보다 먼저 와도 순서와 상관없다: 레지스트리가 그 세션에 원격 자식이 있는 동안 그 확인을 간직해(개수로 버리지 않음 — ack한 확인을 버리면 영구 잠김) 뒤이어 온 미확인 종료가 붙잡지 않게 하고, 허브는 확인된 턴을 data 연결이 닫힐 때까지 지니며, 상한은 입장에서 건다 — 세션당 끝이 확인 안 된 턴 4(`MAX_UNCONFIRMED_TURNS_PER_SESSION`)면 그 세션의 새 `open-channel` 거절. 받은 `turn-ended`는 중복까지 모두 `turn-ended-ack`로 답하고, 확인 안 된 턴은 상한(256)에서 밀어내지 않고 새 `open-channel`을 거절한다. 삭제 · 토큰 소비 뒤 `.bak`은 새로 쓰거나 못 쓰면 지운다(변경 전 `.bak`이 남으면 라이브 파일이 망가졌을 때 키 · 토큰이 되살아난다) — 지우지도 못하면 그 작업은 실패. install.sh(#1610)는 macOS · 리눅스 한 줄 설치이고 다시 돌려도 된다: 선행 도구는 확인 → 없을 때만 설치 → 다시 확인(macOS Homebrew 공식 비대화형 설치 · git · gh · Node 20+; 리눅스 apt-get · dnf · pacman으로 git · curl · ca-certificates · bubblewrap · socat · gh(없으면 GitHub CLI 저장소) · ps · perl, 사용자 systemd가 없으면 cron; Node는 패키지 관리자 판이 20 이상일 때만, 아니면 nodejs.org 타르볼). 관리자 권한은 root 자신, 비밀번호 없는 `sudo -n`, 또는 터미널이 있을 때(`/dev/tty` — stdin은 curl 파이프라 절대 읽지 않는다) 이유를 말하고 한 번 묻는 `sudo -v`(그 뒤 root 단계마다 `sudo -n -v`로 갱신, 실행 동안 백그라운드로 유지)로만 — 셋 다 안 되면 정확한 명령을 알리고 **등록 전에** 멈춘다(토큰을 쓰지 않음). 시험은 터미널을 `SOMA_INSTALL_TTY`(기본 `''` = 없음)로 가리킨다. `credentials.json`을 에이전트 `status --json`이 등록으로 읽으면 등록을 건너뛴다(토큰 불필요). 등록 토큰은 명령행에 두지 않는다 — 나눠 주는 줄은 `curl … | SOMA_AGENT_TOKEN='<토큰>' bash`이고 설치기는 그 값을 곧바로 환경에서 빼 `register`의 환경에만 준다(인자는 그 기계의 다른 사용자도 `ps`로 보고, 설치기가 brew · apt · sudo를 기다리는 사이 먼저 등록할 수 있다). `--token`은 옛 줄을 위해 경고와 함께 받는다. 다 갖춘 기계(등록 · 이 번들이 `bin/soma-agent.mjs`에 · 서비스 정의가 그 파일을 돌림 — 에이전트가 plist · 유닛 · crontab 줄을 관리자처럼 읽어 `status --json`의 `runsAgent`로 답한다 · 로드된 사본이 정확히 하나(`copies`) · systemd는 enabled · 실행 중인 에이전트가 같은 번들(`state.json`의 `bundleSha256`))는 `already installed, service running`만 말한다. 실패 정리는 **단계별** 장부(단계가 만든 경로와 **성공한** 에이전트 호출로 새로 생긴 에이전트 파일 — 실패한 호출은 아무것도 보태지 않는다): 끝난 단계는 남고(특히 등록 — 자격 · 표식 · 홈 · 작업 루트: 토큰은 한 번만 쓴다) 실패한 단계가 만든 것만 지운다 — `soma-agent uninstall`을 부르지 않고, 폴더는 비었을 때만, 다른 프로세스가 그사이 넣은 파일은 그대로, 선행 도구는 지우지 않는다. 서비스 단계가 실패하면 그 정의(plist · 유닛 · crontab)를 되돌리고 전에 돌던 서비스를 다시 띄운다(옛 도메인 · 유닛). 에이전트 서비스(`packages/soma-agent` `launchd.ts` · `systemd.ts` · `service.ts`): macOS `gui/<uid>`, 그 도메인이 없으면(원격 로그인, bootstrap 125) `user/<uid>`; 리눅스 `systemd --user` 유닛(사용자 관리자의 `XDG_CONFIG_HOME` 아래 — 없으면 `~/.config`; `Restart=always`, 자격 파일 없으면 시작 안 함, 폐기 종료 코드는 재시작 안 함, linger는 되면 켬; 시작은 유닛의 MainPID가 에이전트 락을 쥘 때까지 확인), 사용자 systemd가 없으면 `@reboot` crontab + nohup — `status` · `uninstall`은 세 방식을 다 본다. 설치 스크립트 시험은 PATH를 손으로 만든다(시스템 도구를 하나씩 링크하고 sudo · brew · 패키지 관리자 · launchctl · systemctl · crontab은 대역만) — 기계의 진짜 Homebrew 위치는 `SOMA_INSTALL_BREW_PATHS=''`로 막는다. 노드 소켓 close 사유는 `closeSocket`의 고정 ASCII 코드만 — `ws`는 123바이트 넘는 사유에 동기 예외를 던지고, 소켓 리스너 안의 예외는 데몬의 `uncaughtException`으로 프로세스를 끝낸다. 허브 정리는 Fastify `preClose`에서(`onClose`는 HTTP 서버가 업그레이드된 소켓까지 다 닫힌 뒤라 온라인 노드 하나가 종료를 막는다). 노드 연결은 대시보드의 `@fastify/websocket` 서버가 아니라 라우트별 `ws` 서버(작은 maxPayload, 압축 없음)가 받는다. 등록부 · 토큰 · 감사 원장(`DATA_DIR/remote-nodes.json` · `remote-node-tokens.json` · `remote-node-audit.jsonl`)은 `approvalRecordPaths`로 모델 쓰기 거부. 원격 스폰은 `remoteNodes.dispatch`(아래 노드 디스패치)가 켜졌을 때 어드민 배치와 카드 주인의 배치(아래 사용자 배치, RN-3)만.
- **노드 카드 턴 (#1531, RN-4a)**: 세션 `nodePlacement`가 있으면 그 카드는 노드에서만 돈다 — `buildStreamOptions`에 노드 턴 포트(`deps.nodeTurns`)가 없으면 턴을 시작하지 않고(`NodeTurnUnavailableError`) 메인에서 대신 돌리지도 않는다. 프로덕션에서 배치를 만드는 것은 `agent place`와 사용자 배치 규칙(`src/remote-node-placement.ts`, 아래 사용자 배치 — 봇 스레드 이관은 있는 배치를 옮길 뿐)이고 포트를 넘기는 것은 디스패치 게이트뿐이다(아래 노드 디스패치) — `node-placement.no-dispatch.test.ts`가 구문 트리로 막는다. 노드 분기는 일반 조립에서 노드에서도 뜻이 같은 옵션만 넘긴다(`NODE_TURN_OPTION_KEYS` — 새 옵션은 목록에 넣기 전까지 노드 턴에 안 감). 턴의 LLM·git은 그 턴의 data 연결 하나에 `ch: 'api' | 'rpc'`로 — 채널마다 연결을 만들지 않는다(C11). 메인 종단이 강제한다: 턴 토큰(노드·세션·턴, 턴 종료·단절·노드 삭제 즉시 폐기) · `/v1/messages`(·`count_tokens`)만 · 모델 목록 · 업스트림과 자격은 카드 주인 테넌트로 메인이 고정, git은 세션 저장소 하나 · contents/pull_requests(응답의 `permissions` · `repository_selection: selected`로 확인 — 아니면 폐기) · 턴이 살아 있을 때만 · 원장(두 사본에 적힌 뒤에만 내보냄 — 원장은 내보낸 토큰을 폐기할 길을 잃지 않는다: `.bak`(마지막 좋은 사본)은 지우지 않고, 값이 없거나 그 SHA-256 앞부분이 항목 `id`(발급 때 기록)와 다른 live·revoke_pending 항목은 그 사본을 손상으로 보고 다른 사본을 읽으며, 둘 다 못 읽으면 기동 정리가 `unrecoverable`로 알린다 — `expired`로 넘기지 않음) · `DELETE /installation/token` 폐기(실패는 `revoke_pending` — 상한 있는 백오프로 재시도, 노드 삭제 응답이 GitHub의 답을 기다려 남은 것을 알림). 기동 때 원장 정리는 등록 스위치와 무관하게 데몬이 돈다(`src/remote-node-git-sweep.ts` — 스위치가 꺼져도 원격 코드를 읽는 유일한 경로이고, 원장이 디스크에 있을 때만 읽는다). 노드 카드의 계량 테넌트는 카드 주인 키뿐 — 없으면 턴 거절(공용 키 폴백 없음), 키를 받는 사이 인증 모드가 바뀌어 env가 주인의 (URL, 키) 쌍이 아니면 스폰 전에 거절(`assertNodeTurnTenantEnv`). 턴의 권한(턴 토큰 · 진행 중 LLM 요청 · git 토큰)은 메인이 받는 첫 종료 신호 — control `turn-ended`(허브 `onTurnEnded` → `NodeTurns.endTurn`) 또는 data `exit`·닫힘 — 에 한 번 끝난다(뒤 신호는 무시). 토큰 폐기는 토큰 자신으로(`revokeInstallationToken`, App 설정 없어도 됨). 배치는 아카이브 → 되살림에도 남고, 배치 + incident처럼 노드 분기가 지원하지 않는 조합은 로컬 실행 대신 거절. 허브가 data 연결 전에 거절한 스폰, 연결 전에 SIGKILL 기한이 끝난 스폰은 확정 종료다 — `RemoteClaudeProcess`가 `exit`를 내기 전에 채널의 `neverOpened`를 읽는다(세션을 붙들지 않음). 노드 턴의 Write · Edit · NotebookEdit는 노드 쓰기 경계(`ctx.checkNativeWrite`)가 없으면 `evaluateToolPolicy` 0단계가 거절(R15) — 있으면(RN-5) 그 경계가 3b에서 판단한다. Lean 모델 `evaluateToolPolicyNode`(`ProofsNode.lean`). `src/remote-node/*`를 고친 뒤 메인 쪽 시험은 `packages/*/dist`를 쓰므로 패키지를 다시 빌드한다(`npm run build -w @soma/remote-node -w @soma/soma-agent`).
- **노드 카드 MCP (#1532, RN-4b — 시험 하네스 전용)**: 노드 카드의 MCP 호출이 메인에 닿는 길은 둘 — 중계(`soma-agent mcp-relay <relayId>` → 턴 data 연결의 `ch: 'mcp'` → `src/remote-node/mcp-relay.ts`)와 in-process SDK 서버(`mcp_message` → `sdk-mcp-gate.ts`가 감싼 transport) — 둘 다 노드가 위조할 수 있으므로 판정은 `evaluateToolPolicy`의 노드 카드 케이스 하나(`ctx.nodeTurn.stage`, Lean `evaluateToolPolicyCard`·`ProofsNodeCard.lean`)이고 종단은 집행만(`judgeAtEndpoint` — 판정이 가리킨 통과 기록을 원자적으로 1회 소비). 훅에서 `pass`는 `ask`다(auto·bypass여도) — 그래서 **노드 카드에서는 정책이 명시적으로 allow하지 않는 MCP 호출마다 사람에게 묻는다**— 예외(#1534): 노드 주인 자신의 턴에서 `NODE_CARD_MCP_ALLOW`(`tool-policy.ts`, 읽기 위주 soma 내부 도구 — 스레드 읽기 · 모델 명령 목록 · 크론 실행 내역 · 도구 권한 조회, 모두 발화자 자신의 데이터만 돌려주는 것 — 어드민에게 전 사용자 잡을 주는 `cron_list` · 호스트 전체 큐를 주는 `queue_list`는 뺐다, #1564 리뷰 1라운드)는 훅이 allow(그 통과 기록을 종단이 1회 소비). 발화자 ≠ 노드 주인(관리자 턴)이면 목록을 적용하지 않고, 종단에서 목록만으로는 아무것도 허용하지 않는다. 목록을 늘리면 Lean `nodeCardMcpAllow`와 `.prd/42` §4.1을 함께 고친다. 통과 기록은 (도구, 정규화 JSON의 SHA-256) — CLI가 훅·permission-prompt·중계에 주는 입력의 다이제스트가 같아야 실행된다(실CLI 시험이 고정). permission-prompt는 훅이 남긴 승인 대기 기록이 있을 때만 사람에게 묻는다(위조된 프롬프트는 사람에게 안 감). 중계로 바꾸는 서버 = soma 내부 서버 + env·headers가 있는 서버(`splitNodeMcpServers`) — 그 headers 값 전부(인증 방식 뒤 자격만도)와 env 값이 wire guard의 비밀 값 목록에 들어가 spawn 프레임에 실리면 보내지 않는다(`relayedValues`) — env는 **기본 비밀**(`DATABASE_URL`처럼 이름이 자격 같지 않아도)이고, 빌더가 식별자·경로·컨텍스트로 채우는 이름만 뺀다(`BUILDER_NON_SECRET_ENV_NAMES`, `mcp-config-builder.ts` — server-tools `SOMA_REQUESTER` = 발화자 Slack id는 filesystem 인자 `/tmp/<id>`에도 있어 비밀로 찾으면 모든 Slack 노드 턴이 거절된다). 빌더가 비밀 아닌 env 이름을 새로 넣으면 그 목록에 더한다(`node-turns.mcp-builder.test.ts`가 빌더 출력을 그 목록에 붙든다). 중계 종단은 기다린 뒤(파일 다리 · 서버 기동)마다 턴을 다시 보고, 끝났으면 호출 0회 · 그 사이 뜬 서버는 닫는다. 노드의 파일 읽기(`turn-files.ts`)는 **턴 시작 때 연 폴더 fd에서** 한 단계씩 내려간다(`pinTurnFolder`가 폴더를 턴 동안 열어 두고 턴 끝에 닫음 — 폴더의 경로가 아니라 폴더 자체: 경로가 링크·다른 폴더로 바뀌어도 읽는 것은 그 턴의 폴더뿐). Node에 `openat`·`fchdir`가 없어 `/usr/bin/perl` 도우미가 한다(`readAnchored`: 폴더 fd를 fd 3으로 받아 `fchdir`, 각 단계 `O_DIRECTORY|O_NOFOLLOW`, 마지막은 `lstat` 일반 파일 → `O_NOFOLLOW|O_NONBLOCK` 열기 → `fstat` 일반 파일). 링크는 어디서도 따르지 않고 FIFO는 열지 않는다(열면 기다린다). 경로를 다시 해석하는 방식(`realpath` · 단계별 `lstat` · `F_GETPATH`)은 표본 사이 바꿔치기에 속는다. 도우미가 없거나 실패하면 거절. 노드 턴 프록시(`turn-proxy.ts`)의 요청 처리기 · 이벤트 리스너 · 약속 콜백은 모두 `guarded` — 던진 예외는 그 요청의 500(또는 연결 끊기)이지 에이전트 종료가 아니다(에이전트에 `uncaughtException` 처리기가 없어 노드의 모든 턴이 같이 죽었다). 잘못된 퍼센트 인코딩 URL은 400(중계 경로는 턴 토큰 확인이 먼저). 관련 정책 결정은 종단 모듈 밖에서 만들지 않는다(`no-allow-outside-policy.test.ts`). 노드 쪽 `soma-agent`는 턴 프록시가 `proxy-bin`에 쓰는 래퍼 — 에이전트를 `selfCommand` 없이 띄우면 중계 서버가 노드에서 시작하지 못한다(MCP 실패, 그 밖은 그대로).
- **노드 카드 프로필 (#1533, RN-4c — 시험 하네스 전용)**: 노드 카드의 SDK 옵션에 메인 경로가 없다 — cwd는 카드 폴더를 노드 작업 루트 기준 **상대 경로**로(포트가 등록부 행 `workRoot`로 계산, 루트 밖·루트 자체면 턴 거절. 메인과 노드의 HOME 문자열이 같아도 wire guard가 거절하지 않는다), 노드 실행기는 루트에 붙여 **실제 경로가 루트 아래인 폴더만**(있는 폴더도 — 링크로 나감 거절), 프로필을 만드는 동안(비동기) 그 폴더가 바뀌면(링크·다른 폴더 — (dev, ino)와 실제 경로로 다시 봄) spawn 거절. 플러그인은 경로가 아니라 내용 해시(`packages/remote-node/src/plugin-bundle.ts` — 두 쪽이 같은 모듈)로 `spawn.profile`에 싣고, 노드가 자기 캐시(`~/.soma-agent/plugins/<hash>/`, 아직 그 해시로 묶이고 묶음에 없는 것 — 링크 · `.git` · 특수 파일 — 이 하나도 없을 때만 재사용: 해시는 링크를 보지 않으므로 sandbox-off 턴이 심은 링크 `.mcp.json`이 다음 턴에 실린다)나 `rpc` `profile-read`로 받아 해시를 확인한 사본을 `--plugin-dir`로 붙인다 — 묶지 못함·불일치·받기 실패는 턴 거절(플러그인 없이 돌지 않음). 환경 플러그인은 노드로 가지 않는다. 플러그인 MCP 실행 경계는 노드에서도 같다: 메인이 묶기 전에 stdio 서버를 `/`에서 뜨게 감싸고, 못 감싸면 `profile.noMcp` → 노드 `--plugin-dir-no-mcp`; 노드 설정으로 가는 stdio 서버(비밀 없는 외부 서버 · 중계)도 모두 `/`에서 뜨게 감싸고 못 감싸면 노드에 주지 않는다(`splitNodeMcpServers` → `launchedFrom`, #1564 리뷰 4라운드); 노드는 자기 `/`를 쓸 수 있으면 MCP 켠 플러그인이 있는 spawn을 거절. 프로젝트 설정은 노드가 붙이는 `--project-config-root` — **턴마다 새** 폴더(`project-config/turn-*`, 턴 연결이 끝나면 지움)이고 메인과 같은 검사(스테이징 트리 말고 없음 · 작업 루트 밖 · 위 폴더에 `.mcp.json` 없음, 아니면 spawn 거절) — 공유 루트면 sandbox-off 턴이 심은 훅을 다음 샌드박스 턴·관리자 턴이 샌드박스 밖에서 돌린다. 샌드박스(D3)는 노드 카드 기본 켬(쓰기 = 카드 폴더, `failIfUnavailable`, 네트워크는 발화자 규칙 + `127.0.0.1` 턴 프록시 — git helper가 프록시에 직접 붙으므로 `allowLocalBinding`, 없으면 샌드박스가 `git credential fill`을 막는다) — 끄는 스위치는 등록부 행 `sandboxOff`(`RemoteNodeRegistry.setSandbox`, 주인만; 화면·명령은 RN-3)이고 **주인 자신이 말한 턴에만** 적용(관리자 모드 지시 등 다른 발화자는 기본 프로필, R16 — 네트워크 스위치도 주인 턴에만). 발화자를 바꿔치지 마라: 노드 카드의 자동 압축 뒤 재실행은 원래 보낸 사람(`failedTurnUser`)으로 돌고(배치 없는 카드는 이 PR 전과 똑같이 주인으로 — 골든), 이미 게이트를 지난 턴이라 `routeContext.admittedReplay`로 주인 승인을 다시 묻지 않는다 — 그 값은 그 메시지 자체의 허락(`@soma/slack/replay-admission`: 채널·스레드 · 보낸 사람 · ts · 글의 sha256)이라 고친 글(큐 항목 편집 — 편집은 표시도 지운다) · 다른 메시지 · 맨 주장은 게이트로 간다(호스트만 붙임, Slack 문에서는 지움). 행위자를 모르는 턴(호스트 턴 · 합성 턴 · 로그인 행위자 없는 대시보드 주입 = `routeContext.actorUnknown`, `src/dashboard-inject-route.ts` — 대시보드 주입의 표시는 노드 카드에만 붙는다: 배치 없는 카드의 라우트 문맥 · 압축 재실행 병합은 #1533 전과 같다, 골든)은 `slackContext.actorUnknown` → 노드 포트에 발화자 없음 = 샌드박스 켬. 이 표시는 압축 재실행 큐(`pendingEventContext` · `compactPendingDispatches` · `fallbackCompactPendingEventContext`)까지 따라가야 한다 — 새 재실행 경로를 만들면 같이 싣는다. 노드 카드의 업로드는 프롬프트에 노드 경로(카드 폴더 `uploads/`)로 나오고 노드가 턴 시작 전에 받는다(`session.nodeUploads`, 런타임 전용) — 노드는 프로필을 만들기 시작할 때(아무것도 기다리기 전에) 연 폴더 fd 기준으로 쓰고(perl 도우미, 링크 안 따름), 캐시 사본은 CLI 시작 직전에 다시 확인한다, 메인은 턴당 한 번 연 파일에서 오프셋으로 읽고 노드에는 경로 없는 오류 코드만 보낸다. 실행 중인 노드 카드에는 카드 주인이 알려진 발화자로 보낸 첨부 없는 글만, 그리고 지금 도는 CLI 턴이 그 주인으로 돌 때만 steer한다(`ClaudeHandler.liveTurnSpeaker` — 메인 MCP 정책의 user·admin은 턴 옵션을 만들 때 정해지므로, 관리자나 행위자 모름의 턴에는 주인 글도 다음 턴으로; 아직 턴이 안 열렸으면 push가 거절돼 열릴 때 다시 본다) — 첨부 · 행위자 모름 · 주인 아닌 사람의 입력은 다음 턴으로 큐에 둔다(쉬는 카드와 같은 입력에 같은 권한). 다음 턴을 기다리는 앞선 항목(그런 입력 · 명령)이 있으면 뒤의 글도 steer하지 않고 그 뒤에 선다(도착 순서 — 경계에서 그 순서로 한 번씩), 백그라운드 작업만 남아 붙잡힌 턴은 그런 항목에도 hold를 푼다(`holdReleaseWanted`). 노드 읽기가 없는 호스트(아래 RN-7 — 스위치 하나라도 꺼짐)에서는 닫히거나 아카이브된 노드 카드도 변경점 라우트는 409(`conversationCardFinder` — 종료된 세션, 그 대화의 아카이브 `latestOfConversation`: 한 스레드에 아카이브가 여럿이라 최신 것은 다른 대화의 것일 수 있다). 아직 안 되는 기능은 `NODE_CARD_UNSUPPORTED`(`src/agent-runtime/node-placement.ts` — 프로세스 RN-6(두 스위치가 켜진 호스트에서는 노드에서 읽고, 노드 소스가 없을 때만 이 문장) · 변경점 RN-7 · 되감기 RN-8, 기능마다 통째 문장 하나 — `en-text.json`에 영문)로 답한다: 대시보드 라우트 409 `node_card_unsupported`(변경점은 대화 id로 도는 라우트라 `setCodeChangesSessionOf`로 세션을 찾는다), 변경점 수집 서비스는 노드 카드를 건너뛰고, 대시보드 탭은 서버 문장을 그대로 보인다. 메인의 프로세스·전사·디스크를 읽는 기능을 노드 카드에 새로 열면 그 목록과 라우트 가드·탭 문구를 함께 고친다.
- **노드 디스패치 · 쓰기 판정 (#1534, RN-5)**: `config.json` `remoteNodes.dispatch`(기본 꺼짐, `registration`도 켜져야 함 — `isNodeDispatchOn`). 꺼지면 배치된 카드는 시작하지 않고 `agent place`는 명령이 아니다. 켜지면 **어드민 배치와 카드 주인의 배치(RN-3, 아래 사용자 배치)만** 실노드로 간다: `agent place <node> [owner/repo]`(어드민 자신의 카드를 자신의 노드에만, 아직 배치 안 된 · 턴이 돌지 않는 카드만 — `placedBy` 기록, CLI 대화는 노드에서 새로)와 디스패치 게이트(`src/remote-node-dispatch.ts`, `placedBy`가 어드민도 카드 주인도 아니면 거절 · 노드 오프라인이면 거절). 노드의 확인이 오지 않아 붙들린 세션은 어드민이 그 스레드에서 `agent release`로 푼다(감사 `session.release`를 남긴 뒤에만 — 노드의 늦은 확인은 무시, #1546). 포트는 준비 때와 스폰 때 **노드 주인 == 세션 주인**을 확인하고(V5.5), 모든 노드 턴을 감사 원장 `turn.start`에 남기며(못 남기면 시작 안 함), 발화자 ≠ 노드 주인이면 기본 샌드박스 + 노드 주인 Slack DM(`setNodeOwnerNotifier`, 데몬 기동 때 dispatch가 켜졌을 때만 — 알림이 가기 전에는 spawn이 나가지 않음, V5.6). 노드 카드의 쓰기 경계 · 비밀 경로 검사는 **노드가 답한 경로 사실로 메인이 판단**한다(D7): `rpc` `path-facts`(lstat · stat · 링크 대상 · realpath · git 루트 · HOME — `packages/remote-node/src/path-facts.ts`가 모양, 노드는 사실만)를 `src/remote-node/workspace-host.ts`가 훅마다 받아 `native-write-boundary.ts` · `devops-secret-guard.ts`를 `PathFactsHost`로 돌린다(로컬 카드는 `localPathFacts` — 동작 그대로). 판정은 먼저 "무엇이 필요한지" 한 번 돌려(없는 사실은 그 실행에서만 없는 항목으로 보고 판정은 버림) 경로 + 조상 · HOME · 에이전트 홈을 **한 라운드에 모아** 묻는다 — 링크를 따라가는 단계마다 한 라운드 더, 최대 6라운드, 라운드당 10 s, 한 라운드 232 경로(넘으면 `NODE_PATH_FACTS_LIMIT_REASON`으로 통째 거절 — 일부만 보고 판단하지 않음). 셸 문자열의 네트워크 URL은 경로가 아니다. 노드 카드의 쓰기 루트 = 노드의 카드 폴더, 어드민 · 샌드박스 꺼짐에도 적용(D3 해제 ≠ D7 해제), 상대 경로는 카드 폴더에서 해석(`ctx.pathCwd`). 판정과 실제 쓰기 사이에 턴의 명령이 폴더를 링크로 바꿔치는 틈은 노드 CLI 자신이 막는다 — 노드 턴 옵션 `blockWritesOutsideWorkingDirectories`(파일 도구는 작업 폴더 = 카드 폴더에만, 쓰는 순간 CLI가 확인). 노드의 `path-facts` git 탐침은 `/usr/bin/git`만 시스템 PATH로 돌린다(에이전트 PATH의 `.` · 빈 · 상대 항목이나 카드 폴더면 그 폴더에 심은 `git`이 샌드박스 밖에서 돈다). **노드 에이전트 홈**(`SOMA_AGENT_HOME`, 키 `credentials.json` · 설정)은 모든 노드 턴에 닫힌다 — 1b(`NODE_AGENT_HOME_REASON`, 어드민 포함, 샌드박스와 무관; 노드가 `path-facts` `agent`로 홈 철자와 턴이 읽는 폴더 — 플러그인 사본 · CLI · git helper — 를 알려 준다), OS 층은 노드가 턴의 프로젝트 설정 루트에 `.claude/settings.json`(그 홈의 `denyRead` + 예외 `allowRead`, 설정 · 기록 파일 Read/Edit deny)을 쓴다 — 메인 `--settings`에는 그 홈을 넣지 않는다(넣으면 프로젝트의 `allowRead` 예외를 CLI가 무시). 노드 홈의 로그인 파일은 메인 호스트와 같게(D4) `~/` 경로로 샌드박스 `denyRead` + 노드 옵션 `settings.permissions.deny`. 사실이 늦거나 불완전하면 거절(`NODE_PATH_FACTS_REASON`). 노드 카드의 셸 문자열은 경로 단어를 **모두** 링크까지 노드 사실로 해석한다(메인 호스트의 64단어 한도는 노드에 없다 — 232를 넘으면 통째 거절), 펼칠 수 없는 중괄호 패턴도 통째 거절 — 일부를 확인하지 않고 허용하는 길이 없다(#1564 리뷰 2라운드). 주인의 샌드박스 스위치(D3)가 끄는 것은 **카드 폴더만 쓰는 제한과 네트워크 허용 목록**뿐이다(#1564 리뷰 2라운드 · 봇 리뷰): sandbox-off 턴도 샌드박스 안에서 돈다 — 모든 도메인, 읽기 금지는 기본 프로필 그대로(에이전트 홈을 실행 중에 조합한 셸 문자열도 OS가 막는다), 쓰기는 카드 폴더 · 노드의 등록된 작업 루트 전체(다른 카드 폴더 포함 — 리뷰 3라운드, D3 "쓰기는 작업 루트만") · 임시 폴더(`/tmp`). 작업 루트 밖 홈 · 툴체인은 쓰지 못한다 — 노드가 샌드박스 밖에서 코드를 돌리는 곳(CLI의 git · 훅 · MCP 서버가 PATH로 찾는 프로그램, 그 링크 대상, 그들이 읽는 설정, 에이전트)을 다 열거할 수 없어서(봇이 홈 쓰기 + 금지 목록에서 세 번 구멍을 찾았다). `dangerouslyDisableSandbox` 무시 · 제외 명령 없음 · 유닉스 소켓 닫힘. 노드 CLI의 PATH에는 턴이 쓰는 폴더가 없다(`runnablePath` — 에이전트 시작 때 각 폴더를 실제 경로로 바꿔 넘기고(경로 위 링크가 남지 않음), 상대 · 빈 · 해석 안 되는 항목, 작업 루트 · `/tmp` 안이나 위의 폴더, 그곳으로 가거나 해석 안 되는 링크 프로그램을 품은 폴더, 목록 · lstat · readlink가 실패해 다 보지 못한 폴더를 뺀다, 남는 것이 없으면 시스템 PATH), 노드가 프로그램을 돌리는 폴더(PATH · Node.js · CLI 설정 폴더)는 턴 설정의 `Edit` deny이고 그런 폴더가 작업 루트나 턴 폴더를 담거나 작업 루트 안이면 스폰 거절. 노드 카드의 셸 문자열은 `/` 없는 단일 이름 인자도(따옴표 · 리다이렉션 뒤 포함, heredoc 본문 · 옵션 · 255자 넘는 글 제외) 카드 폴더의 항목으로 경로 사실을 묻는다(리뷰 3라운드, D7) — 옵션은 명령 이름 바로 뒤의 `-` 단어뿐이고, 리다이렉션 대상 · `--` 뒤 · 피연산자나 다른 옵션 뒤 · `=` 값은 `-`로 시작해도 묻는다(리뷰 4라운드; 인자는 셸이 읽는 대로 — 조각 이어 붙임 · 백슬래시 · `$'…'`). 노드의 `path-facts` git 탐침은 `/usr/bin/git`(시스템 PATH)만. 새 판정 코드가 파일 시스템을 읽으면 `PathFactsHost`를 거쳐야 노드 카드에서도 맞다 — `fs`를 직접 부르면 메인 디스크로 노드 경로를 판단한다.
- **사용자 배치 (#1535, RN-3)**: 두 스위치(`registration` + `dispatch`)가 켜진 호스트에서만 — 데몬이 기동 때 노드 디렉터리(`setUserNodeDirectory`, 서비스의 `userNodes`)와 인그레스 플래너(`slackHandler.setNodeRunPlanner`)를 설치하고, 꺼지면 둘 다 없어 Slack `node` · 보드의 **내 맥에서 실행** · 설정 노드 탭의 기본 실행 위치 · 샌드박스 스위치 · 계획이 모두 없다(동작 변화 0). 규칙은 `src/remote-node-placement.ts` 한 곳: 내 카드를 내 노드에만(어드민도 남의 카드 · 남의 개인 노드 불가, R16). **실행 위치는 인그레스 게이트 직전에 턴마다 한 번 정한다**(`planNodeRun` → `planTurn`, 동기): 노드 카드면 작업 큐 한도 밖(`GateInput.offLimit` — 슬롯을 잡지 않고 `RunningTask.offLimit`이라 먼저 진행이 멈추지 않음, 같은 작업 · 재전송 검사는 그대로, D5), 새 카드(세션 없음)는 주인이 고른 노드(대기 항목의 `node` 또는 `UserSettings.defaultRunNode`)가 켜져 있으면 host-only `routeContext.nodeRun`(Slack 문에서 지움)을 싣고 `SessionInitializer`가 첫 턴 전에 배치한다(`placeNewCardOnNode` — 봇 스레드 이관이 배치를 옮긴다, 에픽 자식 · incident는 계획 안 함), 첫 노드 턴 전에 노드가 오프라인이면 배치를 지우고 메인 카드 + 스레드 알림 + 메인 한도(V3.4) — 게이트 뒤 스폰 전에 꺼져도(디스패치 게이트 `notStarted` 또는 허브가 채널을 오프라인으로 거절 — 고정 전 · 아무것도 보내지 않음, `takeNodeOfflineBeforeSpawn`; 상한 · 권한 · 불명은 폴백 없음) `ClaudeHandler`가 `fallBackToMain` — 작업 큐 원장이 노드 첫 턴이 될 수 있는 턴(기본 위치 새 카드 · 내 맥에서 실행 · `agent place`로 놓였고 아직 고정 안 된 카드 — 플랜의 `firstNodeTurn`)의 요청을 **한 영속 상태**(`nodeRequest`)로 쥔다: `taken`(슬롯 없음, 만료 없음) → `started`(노드 CLI의 첫 `system/init` — 원장에 먼저 쓰고 그다음 핀 저장) | `handedToMain`(폴백 때 배치를 지우기 **전에** 같은 항목을 메인 요청으로 맨 앞에 — `handOffToMain`, 라우팅 뒤의 프롬프트, host-only `mainFallback` · 명령은 다시 해석 안 함) | 놓아줌(항목 삭제). 재기동은 상태마다 한 가지: `started`는 다시 입장 0(그 항목은 카드가 노드에서 돌았다는 기록으로 남아, 줄을 설치할 때 — 부팅, 세션 로드 뒤 — 고정 안 된 카드를 그것으로 고정 · 저장한 뒤 지운다: 핀 저장이 끊긴 재기동, `pinFromStartedNodeRequests`; 런이 끝날 때도 핀이 디스크에 닿은 뒤에만 지운다 — 핀 저장은 `saveSessionsOrThrow`, 실패하면 부팅까지 남김), `taken`은 보낸 그대로 한 번, `handedToMain`은 메인 한도로 한 번(인계된 요청은 재생의 입장 뒤에도 메인 턴이 열릴 때까지 원장이 쥔다 — `taken`, 노드 없음, 메인 턴의 `system/init`이 `started`; 그 사이 재기동이면 다시 인계 요청으로) — 플랜이 원장의 인계를 남은 배치보다 우선한다(배치는 그때 지움). 고정된 카드에 닿은 노드 요청 재생은 실행 0(`alreadyStarted`). `fallBackToMain`은 원장이 요청을 받았을 때만 배치를 지운다 — 못 받으면 배치 유지 + "실행하지 않았다, 다시 보내라" 오류(`nodeOfflineFallbackText`). 인그레스가 메시지 하나의 수명 동안 그 쥠을 가진다(`NodeRequestHold`): 다른 곳(주인 승인 · 바쁜 스레드의 후속 큐 · 디스패치 개설 실패)으로 넘기기 전에 놓고 — 종료 준비 중이면 놓지 않고 줄로 되돌린다(`putBackNodeRequest`, 세션 없는 카드의 후속 항목은 부팅 정리가 취소하므로; 줄의 해제는 노드 요청을 메인 슬롯으로 시작하지 않는다) — 자기 런이 끝나면 놓는다 — 만료 없는 `taken`이 남지 않는다. 그 스레드의 후속 메시지는 인계된 요청 뒤에(드레인 보류 — 플래너가 있을 때만, 스위치 꺼짐 골든). 고정 카드는 재실행 없음. 노드 카드는 메인에 세션 폴더가 없다(ADR 0004 §8) — 메인 카드가 될 때 `SessionInitializer.giveMainFolder`. `routeContext.nodeRun`이 이미 있는 카드에 닿으면 `claimLost`(메인 한도로 재게이트). 큐에 줄 선 요청의 재생(admitted)은 줄 설 때 정한 메인을 지킨다. 노드 CLI의 첫 `system/init`이 배치를 고정(`pinnedAt`, `ClaudeHandler`)하고, 고정 카드는 노드가 오프라인이면 디스패치 게이트가 거절한다(메인 재실행 없음). 내 맥에서 실행 = `UserTaskQueue.runOnNode`(동기 check-and-set — 해제 · 두 번째 클릭과 경합해도 한 번, 주인만, 노드로 보낸 admitted 항목은 슬롯 없음, 재기동해도 노드 선택을 지켜 그 노드에서 한 번 다시 시도 — 인그레스가 주인 · 온라인을 다시 보고 아니면 알림 + 메인 요청). 대기 카드의 `nodes`(주인의 노드 목록)는 주인에게만 — HTTP · 소켓 모두 `cardForViewer`가 다른 사람(어드민 · 뷰어 토큰 포함)에게서 뺀다. 메인 슬롯을 먼저 잡는 호스트 턴(pr-watch)은 `hostTurnPlace`로: 온라인 노드 카드는 슬롯 없이, 노드에서 돈 카드의 노드가 오프라인이면 기다림. 기본 실행 위치는 설정 기록이 있는 사람에게만 저장(기록을 새로 만들면 승인이 된다). CPU 한도는 `taskCpuCap` — 노드 카드는 없음(배치된 카드는 어느 스위치에서도 메인에 프로세스가 없어 `nodePlacement`로 본다). 작업 큐 한도를 풀지 묻는 새 길은 `NodeRunPlanner.isNodeCard`(스위치 확인 포함)를 쓴다 — `nodePlacement`만 보면 스위치 꺼진 호스트에서도 한도가 풀린다.
- **노드 카드 프로세스 (#1537, RN-6)**: 두 스위치가 켜진 호스트에서만 — 데몬이 기동 때 노드 소스(`setDashboardNodeProcessSource`, 서비스의 `nodeProcesses` = `NodeProcessHost`, 5초 라운드 — 서비스는 `dispatch`가 켜졌을 때만 만든다: 웹 서버는 `registration`만으로 서비스를 짓는다)를 설치하고, 꺼지면 소스가 없어 노드 카드의 프로세스 라우트는 RN-6 전과 똑같이 409 `node_card_unsupported`(동작 변화 0). 노드 카드(`nodePlacement`)의 프로세스 탭 · 카드 배지 · 일시중지 · 재개는 **이 호스트의 모니터를 읽지 않고** 그 카드의 살아 있는 노드 턴의 `rpc`(`processes` · `process-control`, `NodeTurns.liveCallers` — 그 턴의 data 연결과 토큰)로 묻는다 — 단 `hello.agentVersion`이 0.1.1 이상인 노드에만(`hub.answersProcesses`, `NODE_PROCESSES_AGENT_VERSION`: 그 전 에이전트는 모르는 호출에 턴 연결을 끊어 턴이 3초 만에 실패했다 — 그런 노드의 카드는 묻지 않고 탭은 비며 일시중지는 `unsupported`) — 카드마다 자기 턴으로만 물으니 한 카드의 트리에 다른 카드의 프로세스가 없고 다른 카드의 것을 멈추지 않는다(V6.1). 노드는 턴마다 자기 CLI의 트리만 메인과 같은 샘플러(`@soma/common/process-sampler`)로 재고(`packages/soma-agent/src/turn-processes.ts`), 멈춤 · 재개는 지금 잰 그 턴의 트리에 그 pid가 탭이 본 시작 시각으로 있고 신호 직전의 RN-1 신원 확인도 같을 때만 보낸다(ADR 0003의 (pid, 시작 시각) 확인을 노드에서 — 다른 카드의 pid · 다른 시작 시각 · 그 사이 재사용: 신호 0). 턴이 끝나면(`kill` · 연결 끝 · CLI 종료) 그 턴이 멈춘 것을 이어 주고 그 뒤 멈춤은 받지 않는다. 노드는 믿지 않는다(`rpc.ts`의 엄격한 모양 — 늦거나 불완전하거나 다른 세션의 답은 실패: 트리 없음, 멈춤은 완료로 보이지 않음 500). 노드 이름은 등록부의 것, 이름 · 명령은 이 호스트의 `redactSecrets`를 거친다. 누가 보고 누가 멈추는지는 메인 카드와 같은 대시보드 규칙(명령 · 폴더는 주인 · 어드민, 멈춤은 주인 또는 관리자 모드 어드민 + CSRF). 턴 사이의 노드 카드는 노드만 있고 트리 없음, 프로세스 상세는 노드에서 읽지 않는다(501 `unsupported`).
- **노드 카드 변경점 · 파일 (#1538, RN-7)**: 두 스위치가 켜진 호스트에서만 — 노드 카드의 변경점 탭 · PR 연결 · 파일 보기 · 아티팩트를 그 노드가 읽는다. 턴이 없어도 되어야 해서 data `rpc`가 아니라 control `read {id, query}` → `read-piece`(64 KiB 조각, `read-next`로 다음) · `read-failed`(`hub.read`, 모양은 `packages/remote-node/src/node-reads.ts`, 크기 상수는 `node-read-limits.ts` — 등록 스위치만 켠 호스트는 읽기 모양을 로드하지 않는다; 버전 문턱 `NODE_READS_AGENT_VERSION`은 RN-6의 것과 함께 `control-frames.ts`, 비교는 `agentAtLeast`). `read`는 `hello.agentVersion`이 `NODE_READS_AGENT_VERSION`(0.2.0) 이상인 에이전트에만 보낸다 — 그 전 에이전트는 `read`를 프로토콜 오류로 보고 control을(그 노드의 모든 턴과 함께) 끊으므로, 허브가 보내기 전에 `unsupported`로 거절하고 라우트는 RN-7 전처럼 409 `node_card_unsupported`(리뷰 R1 #1611) — 새로 고칠 수 없는 보는 사람에게도: 등록부 행이 마지막 hello의 `agentVersion`을 지녀 오프라인이어도 읽기를 보내지 않고 판단한다(`setCodeChangesNodeSupport`, 리뷰 R2 G4). 노드 쪽 기능을 바꿔 메인이 새 프레임을 보내게 되면 `AGENT_VERSION`(= package.json)과 그 문턱을 같이 올린다. 묻기 전에 메인이 판단한다(D7, `src/remote-node/node-reads.ts`): 등록된 노드 · 카드 주인 = 노드 주인(남의 카드는 노드를 거쳐 읽지 않음) · 폴더가 작업 루트 안쪽 · 묻는 체크아웃 · 파일이 폴더 안 — 질의에는 작업 루트 · 폴더 기준 상대 경로만. 노드(`packages/soma-agent/src/node-reads.ts`)는 사실만: 폴더 단계마다 링크 아닌 폴더, 공유 체크아웃 리더(`checkoutChanges`)를 자기 디스크에서, git은 그 폴더 안이라 판정된(`checkoutSafety`) 체크아웃에서만(스캔 · `contains`도 — 답마다 판정한 git 폴더가 그대로인지(witness) 다시 보고 아니면 버림), 그 git은 에이전트 PATH가 아니라 시스템 폴더의 절대 경로(`system-git.ts` — Homebrew 먼저, 그다음 `/usr/local` · `/usr/bin`, 실제 경로가 제 루트 안일 때만)와 시스템 PATH로, 파일은 연 작업 루트에서 한 단계씩(`readAnchored` — 링크 안 따름 · 이름 하나뿐(`singleName`, 하드 링크 거절) · 요청 크기까지); 모든 `read`에 바로 답한다(조각 또는 `read-failed` — 버리지 않음, pong 전이라도). 메인은 한 노드에 동시에 `MAX_READS_PER_NODE`(4)개까지만 보낸다 — 부르는 쪽이 누구든 허브가 노드별 자리를 쥐고, 자리는 읽기가 끝날 때(답 · 거절 · 시간 초과 · 연결 끊김)만 비운다(기다리던 쪽이 그만둬도 아님, 리뷰 R3 H3). 오프라인은 `NodeOfflineError`("노드 오프라인") — "변경 없음"이 아니다: 수집은 아무것도 안 쓰고(마지막 읽기 유지, 중간 실패도 안 씀) 새로 고침은 `node-offline`, 탭은 마지막 읽기 위에(없으면 "아직 변경 기록이 없습니다" 대신) 그 말을 보인다. 변경점 목록 · 파일 층은 누구든 카드를 볼 수 있으면 같은 문서로 답하고(`node: {files, offline?}`), 노드에 새로 읽게 하는 새로 고침과 `changes/node-file`(노드의 파일 내용)은 카드 주인과 어드민만. PR 연결은 노드에 작업 브랜치 · head 커밋을 묻고 이 호스트의 폴더는 읽지 않는다 — 배치가 `repo`를 지니면(어드민의 `agent place <node> owner/repo`) GitHub 조회(PR 목록 · PR 파일)는 그 저장소만(`nodePlacementRepo` · `nodeCardPrUrls`, 대소문자 무관; RN-4a의 턴 git 토큰과 같은 경계), 지니지 않으면(사용자 자신의 배치, RN-3) 다른 카드처럼(리뷰 R2 G2 · R3 H1 — 호스트 토큰은 어느 메인 카드 턴에도 있어 메타데이터 읽기는 경계가 아니다). "다른 곳에서 체크아웃" 검사(`checkedOutElsewhereWith`)는 다른 노드 카드를 그 노드에 묻는다 — 물을 수 없는 카드(노드 삭제 · 남의 카드)는 건너뛰고, 노드마다 한 장씩 차례로(10 s씩, 노드당 20장), 노드가 오프라인 · 실패 · 늦음이거나 스캔이 다 못 읽었다고(`complete: false` — git이 답하지 못한 체크아웃이 하나라도 있으면, 리뷰 R3 H2) 답하면 그 카드의 마지막으로 아는 사실(저장된 변경점 문서의 체크아웃 repo · branch, 기록이 없으면 배치 저장소)로 판단 — 아는 것이 없으면 공유 아님(리뷰 R2 G1: 잠든 맥 하나가 모든 카드의 PR을 막지 않게). 아티팩트 바이트는 노드에서(실시간 · 백필 모두) — 이 호스트의 같은 경로 파일이 아니다. 그 소스(`nodeCardSnapshotSource`)는 웹 서버보다 먼저 설치되고 노드 읽기가 아직 안 떴거나 시작에 실패했으면 `later`(바이트 없음 · 기록 안 함, 백필은 완료 표시 없이 멈췄다가 다음에 다시 — 리뷰 R2 G3). 그 사이 실시간으로 바이트 없이 기록된 업로드는 뒤에 같은 Slack 파일 id의 검증된 바이트(해시, 없으면 크기)가 오면 채운다 — 이미 있는 바이트는 바꾸지 않고, 그 키의 보관 버전(최신 10개) 밖이면 채우지 않는다(리뷰 R3 H4 · R4 L2); 그런 기록은 이미 끝난 백필을 다시 연다(`reopenBackfill`, R4 L1). 지연 로드는 서비스의 `nodeCardReads()` 한 곳(dispatch가 켜졌을 때만, 골든 `services.node-reads.test.ts`), 데몬은 `setCodeChangesNodeFiles` · `setArtifactSnapshotSource`를 그때만 설치한다 — 스위치가 하나라도 꺼지면 이전과 같다(변경점 라우트 409 `node_card_unsupported`, 노드 카드 수집 안 함 — `NODE_CARD_UNSUPPORTED['code-changes']`는 그래서 남는다). 실CLI 시험의 저장소는 노드 디스크에 미리 만든다 — 노드 샌드박스가 턴의 `.git/config` · `.git/hooks` 쓰기를 막아 턴은 `git init`을 못 한다.
- **Permission MCP Server**: `mcp-config-builder.ts`에서 `__filename` 기반 동적 확장자 사용 (.ts dev / .js prod). 하드코딩 금지.
- **비밀 저장소 `secrets/` (env-access WU1)**: 배포 설정의 비밀은 `<config dir>/secrets/<name>` 파일에 두고 설정은 `{"$secret": "<name>"}`로 가리킨다(`@soma/process-shared/secret-ref`). 어떤 모델도(어드민 포함) 파일 도구로 그 폴더를 읽거나 승인·grant 기록(`.bak` 포함)을 다루지 못한다 — 정책 1b(`devops-secret-guard.ts`) + CLI deny 규칙 + 샌드박스 `denyRead`/`denyWrite`. 샌드박스는 fail-closed(`failIfUnavailable: true`, 예외 `SOMA_SANDBOX_ALLOW_UNAVAILABLE`). 새 env-paths mock에는 `SECRETS_DIR`를 넣는다. 어드민은 대시보드 설정 "비밀" 탭(`src/conversation/secrets-routes.ts`, Slack 로그인 어드민 + 어드민 모드 + CSRF)에서 이름만 보고 추가 · 덮어쓰기 · 삭제한다 — 값은 어떤 응답 · 로그 · 감사 원장(`DATA_DIR/secret-audit.jsonl`, 모델 쓰기 거부)에도 남기지 않는다. server-tools는 `ConfigCache` `watchDir`로 저장소 디렉터리가 바뀌면 다음 호출에서 다시 푼다. 비어드민의 server-tools 호출이 허락 안 된 비밀을 쓰면 정책 4단계가 막고 어드민에게 수락(이 스레드) · 거부 · 앞으로 계속 자동 수락 카드를 보낸다(secret-access WU2 — `src/secrets/secret-access.ts`, `src/slack/secret-use-*.ts`). 이 길은 더하기만 한다: 환경 grant · 도구 grant로 열린 호출은 묻지 않고, 비밀을 안 쓰는 도구(`ssh_exec` · `logs`)는 비밀 grant로 열리지 않는다. 새 server-tools 도구는 `src/server-tools-admin/catalog.ts`(계약 테스트가 `defineTools`와 맞춘다)와 `secretsForCall`의 표에 넣는다 — 표에 없는 도구는 서버 절 전체 비밀을 쓰는 것으로 본다. 어드민은 설정 "서버 도구" 탭(`server-tools-routes.ts`)에서 도구 수준(`config.json` `server-tools.permission`만 다시 씀) · server-tools grant · 환경 허락을 보고 바꾼다. 플릿 배포(`scripts/deploy/sync-bundle.sh`)는 `deploy/protected-paths.txt`에 없는 배포 디렉터리 최상위 항목을 지운다 — 그 목록에 `secrets/`가 없던 배포가 비밀 저장소를 지워 비밀을 참조하던 server-tools 서버가 통째로 빠졌다. 배포 디렉터리에 런타임 상태를 새로 두면 그 목록과 `scripts/smoke/deploy-bundle.js`에 같은 커밋에서 넣는다.
- **어드민도 샌드박스 안 (env-access WU2, #1210)**: 어드민 세션은 어드민 프로필(모든 도메인·gh TLS·로컬 서버)로 돈다(gh TLS는 호스트 `.env`의 `SOMA_SANDBOX_WEAKER_NETWORK_ISOLATION=true`면 모든 샌드박스 세션에 — `getSandboxWeakerNetworkIsolation`) — 파일은 다른 샌드박스 세션과 같다(아래 읽기 경계, 자기 임시 디렉터리). 어드민의 네이티브 Write·Edit도 샌드박스 Bash와 같은 뿌리로 묶인다. 홈 캐시는 어느 세션도 쓰지 못한다(봇이 샌드박스 밖에서 `npx -y` MCP 코드를 꺼내 쓰는 곳) — 캐시를 env로 옮기지도 마라: `options.env`는 stdio MCP 자식이 그대로 물려받는다. 샌드박스 안 설치는 그 명령에만 캐시를 준다(`npm install --cache /tmp/{uid}/npm`, pnpm `--store-dir`, `PIP_CACHE_DIR=…`, `UV_CACHE_DIR=…`, `GOCACHE=…`). `sandbox off`는 호스트 `.env`의 `SOMA_SANDBOX_OFF_ALLOWED=true`가 있을 때만 효과가 있다. 예외는 환경 유저(server-tools `envUser`, `env:<name>`)다: 어드민이고 어느 호스트에서나 샌드박스 없이 돈다. 다른 사람은 그 개인 스킬(`$<name>:skill`)과 크론으로만 닿고, 둘 다 어드민 승인을 거쳐 환경 유저 세션(새 스레드)에서 돈다 — 요청자 세션에 스킬 본문이 들어가지 않는다(`skill-force-handler.ts` `runAsEnvironmentUser`). 모델은 model-command `RUN_ENV_SKILL`(#1304)로 같은 길을 탄다 — 호스트가 `"$<env>:<skill> <text>"`를 턴의 유저(크론이면 잡 오너)로 `SkillForceHandler`에 그대로 넘기므로(`src/slack/env-skill-handoff-host.ts`) 쳤을 때보다 넓어지지 않는다. **어드민의 턴만** 넘긴다: 비-어드민 세션은 샌드박스 안이고 환경 유저는 밖이라, 그 사이는 사람이 직접 친 요청만 건넌다(grant가 있어도 모델·프롬프트 인젝션은 못 건넌다). 결과(거절·어드민 대기·환경 유저 턴 종료와 스레드 링크)는 요청한 그 세션에만 호스트 턴으로 돌아간다. 레인(배포·QA)은 작업 큐 하나로 줄을 선다(.prd/36·37 v2): 레인 = 이름(`qa-dev2` · `deploy-stage0`, 소문자 — 옛 `qa:dev2`도 같은 레인)이고 처음 줄을 설 때 생긴다(설정 불필요 — `config.json` `workQueues`는 비어 있어도 보일 레인만 고정), 원장 `DATA_DIR/work-queues.sqlite3`(본문 `somalib/work-queue`: 줄 규칙 `line.ts`(키 겹침·순번·내역·보기 — 개인별 큐도 같은 규칙) + 레인 전이 `ledger.ts`, `node:sqlite` 트랜잭션 — 직접 만든 잠금 파일 없음. v1 원장은 읽을 때 v2로. Node < 22.5면 큐가 꺼지고 도구가 `QUEUE_UNAVAILABLE`로 답한다). 모델은 `work-queue` MCP(`queue_try` 비었으면 받고 차 있으면 아무것도 안 함 · `queue_enter` 기다림, 키 필수: Jira `ABC-1` 또는 `owner/repo#N` · `queue_done` · `queue_cancel` · `queue_list` · `queue_progress`)로만 쓴다 — 같은 레인에서 진행·대기 중인 키와 겹치면 통째로 거절되고 겹친 항목과 남은 키(`free`)를 돌려받는다. 레인 스레드: 배포 배치(QA)는 `queue_enter`에 구조화된 `deploy`(repo·target·after·before?·version?)를 넣고 `queue_progress`(N건·M케이스·이슈별 상태(+선택 `notify`: 그 이슈를 처리할 사람의 Slack 유저·그룹 ID — 결과 답글에서만 한 번 멘션)·리포트 링크)로 진행을 알린다 — `config.json#workQueueThreads`(`{"qa-staging": {"channel": "C…", "mention": "<!subteam^S…>", "browse": "https://…/browse"}}`)에 있는 레인이면 호스트(`src/work-queue/lane-threads.ts`)가 항목마다 그 채널에 루트 하나를 줄 설 때 바로 열고(QA 대기 → 차례를 받으면 준비 중), 차례를 잡은(running) 항목이 `started: true` 또는 이슈 `running`을 알린 때에만 진행 중 + 시작 답글에서 그룹 멘션(줄에서 기다리는 동안의 보고, 재개가 옮겨 적은 이전 결과는 시작이 아니다 — 이미 끝난 실행에 연 루트는 멘션을 처음부터 생략으로 저장), 진행마다 갱신, 모든 끝에서 보고한 결과로 닫는다(보고한 `total`만큼 전부 통과만 초록 완료, 실패·막힘·보류·미완(대기·진행 중 이슈나 미보고 건이 남았거나, 통과·실패·막힘이 하나도 없는데 `queue_done`의 `reason`이 있을 때 — 이슈가 결과를 얻었으면 라벨은 이슈가 정하고 `reason`은 결과 답글에 적는다)·미실행·취소·중단). 끝마다 결과 답글 하나: QA가 끝내지 못한 이슈(대기·진행 중·막힘 — 어떻게 끝났든 — 와 미보고 건수)를 적고, 남은 이슈가 있고 시작 멘션이 나간 실행이면 그 답글에서 그룹을 한 번 더 부른다(시작 전에 끝난 실행·끝난 뒤에 연 루트는 목록만). 레인 게시는 재시도 없는 자기 Web 클라이언트(`laneThreadPostClient`)로만 보낸다 — 응답 유실 뒤 다시 보낼지는 의도 + `findOwn`만 정한다. 설정에서 빠졌다 돌아온 레인은 돌아온 시각부터 보인다. 실행은 id가 아니라 `laneRunKey`(줄 선 시각 ms + 실행 스레드)로 가른다 — 새 원장이 같은 `wq-N`을 다시 쓰면 옛 스레드는 옆으로 옮겨 `기록 없음`으로 닫고 새 배치는 자기 스레드를 열며, `queue_progress`의 `thread`도 같은 실행일 때만 준다. 설정 파일을 첫 정상 읽기 전에 못 읽으면 그 회차를 건너뛴다(빈 설정으로 보지 않음). note는 파싱하지 않는다(`deploy` 없는 항목은 스레드 없음). 공지를 여는 것은 어드민·환경 유저(`isAdminUser`)와 레인 `allow`뿐. 루트 ts·의도는 `DATA_DIR/work-queue-threads.json`(원자적)에 남고 보내기 전에 의도를 저장해, 재시작·응답 유실 때 `[wq-N <nonce>]` 표식으로 Slack에서 찾고 다시 보내지 않는다. 상태 파일을 못 읽으면 게시를 멈추고(빈 맵으로 덮지 않음), 원장을 한 번도 못 읽었으면 넘기지 않는다. 작업 큐 보기에는 진행(리포트 링크)이 실리지 않는다. 대기면 턴을 끝내고, 차례가 오면 호스트(`src/work-queue/host.ts`)가 그 스레드를 깨운다. 일 안 하는 차례(유휴 5분, 사람 답 대기 10분)는 호스트가 돌려놓는다. 관리자는 대시보드 작업 큐 칸에서 먼저 진행·대기에서 빼기·차례 끝내기(`WorkQueueHost.manage`, `POST /api/dashboard/work-queues/:entry/:action`). 공통 프롬프트 `## Waiting your turn`: 스킬이 자기 잠금을 잡고 바쁘면 멈추라고 해도 바쁜 레인은 기다림 — `queue_enter` 하고 턴 종료. 환경 유저 hand-off는 환경 유저 스레드가 큐 항목을 다 털어낼 때까지 끝난 것이 아니다(`src/slack/env-handoff-runs.ts`). 큐에서 기다리거나 hand-off를 맡긴 세션은 사람이 아니라 호스트를 기다리는 것이라 goal 평가·후속 질문이 보류되고(`src/work-queue/host-wait.ts`) — 단, auto-compact 정지로 끊긴 턴은 기다리기로 끝난 턴이 아니므로 goal 루프가 한 번 이어 간다(텍스트 없이 스스로 끝난 턴은 계속 기다린다), 레인에서 기다리는 카드는 보드 칸이 아니라 크론 칸 밑 작업 큐 칸(`작업 큐 | 개인별 큐`, `src/conversation/work-queue-client.ts`, 보기 `GET /api/dashboard/work-queues`)에 있고, 맡긴 hand-off가 도는 카드는 RUNNING에 `환경 작업 중`으로 보인다. 모델은 레인·잠금 폴링이나 재시도 크론을 만들지 않는다. 모든 세션은 배포(설정 디렉터리·실행 코드 루트·봇 cwd)·`DATA_DIR`·plugins·홈의 시작 파일을 쓰지 못하고(`Edit` 거부 규칙), 사람·호스트의 자격 파일(`~/.ssh`·`~/.config/gh`·`~/.aws` …)을 읽지 못한다 — 봇 자신의 GitHub App 토큰(`~/.gitconfig`의 `insteadOf`, `$DATA_DIR/gh/hosts.yml`)은 git·gh가 쓰도록 의도적으로 읽힌다. 샌드박스 세션(어드민 포함)의 읽기는 기본으로 닫혀 있다 — 어드민이 호스트를 봐야 하면 샌드박스를 끈다(`SOMA_SANDBOX_OFF_ALLOWED` 호스트): 파일 도구는 작업 디렉터리(세션 폴더 · `/tmp/{uid}`) 밖을 못 읽고(CLI `blockReadsOutsideWorkingDirectories`), Bash는 홈 · `/opt` · 공용 임시 디렉터리 · 배포 · `DATA_DIR`을 못 읽는다(샌드박스 `denyRead` + `allowRead`) — 열린 것은 자기 영역 · 배포 코드 · 플러그인 · 툴체인 · `DATA_DIR/{uid}`(업로드 포함)뿐. 세션이 새로 읽어야 할 위치가 생기면 `src/sandbox/tenant-read-boundary.ts`에 넣는다(데이터면 넣지 말고 작업 영역으로 옮긴다). 에이전트 env(`options.env` — 셸·훅·stdio MCP가 통째로 물려받는다)는 봇 `process.env`의 허용 목록(`inheritedAgentEnv`, `src/auth/query-env-builder.ts`: OS 세션·로캘·TLS/프록시·설정 위치)만 받는다 — 봇 `.env`의 비밀(Slack 토큰·서명 키·GitHub 앱 키·CCT 토큰·JWT 키)은 넘어가지 않는다. llmux 키도 env에 없다(#1581): 로컬 턴은 CLI가 `apiKeyHelper`로 `DATA_DIR/llmux-key-helper/`의 파일에서 읽는다(`src/auth/llmux-key-helper.ts`) — 에이전트가 `printenv`로 자기 키를 꺼내 `key` 스위치를 우회하지 못하게. 그 폴더는 모든 테넌트의 키를 일주일까지 담으므로 정책 1b(`devops-secret-guard.ts`)가 비밀 저장소처럼 막는다 — 샌드박스를 끈 어드민 셸의 Bash · Read · Grep · Glob도 거부. 번들 스킬의 비밀 아닌 설정(HTML 서버 bind·port·root, chore 경로, Playwright·Chromium 경로)과 빌더가 존중하는 CLI 설정(`DISABLE_AUTO_COMPACT` 등)은 목록에 있고, 비밀번호가 든 프록시 URL은 빠지며, Bedrock·Vertex를 고른 호스트는 그 공급자 env만 넘긴다. 에이전트 도구에 env가 더 필요하면 `config.json#claude.env`에, soma-work MCP 서버가 필요하면 그 서버의 `env`(`mcp-config-builder.ts` — mcp-tool-permission의 `ADMIN_USERS`, server-tools의 `SSH_AUTH_SOCK`)에 넣는다. 쿼리 옵션을 로그에 남길 때는 `loggableOptions`(env·헤더는 이름만, MCP args는 개수, URL은 origin). 샌드박스 네트워크 허용 목록은 strict(목록 밖 도메인은 묻지 않고 거부 — bypass 모드는 묻는 것을 모두 허락했다), 허용 목록을 끄면(`sandbox network off`) 샌드박스 명령은 모든 도메인(`allowedDomains: ['*']` — 네이티브 WebFetch 승인은 그대로). Bash ssh는 어드민까지 금지 — 호스트 명령은 server-tools `ssh_exec`(어드민 전용)로 한다. 규칙 모음은 `src/sandbox/admin-sandbox-profile.ts`. 프로젝트 설정·프로젝트 MCP 설정·`.claude` 설정 트리는 작업 디렉터리가 아니라 `projectConfigRoot`(`DATA_DIR/session-project-config`. 샌드박스가 뜰 때 CLI가 직접 만드는 `.claude/.cc-writes`(원자적 쓰기 스테이징) 말고는 아무것도 없어야 하고, 다른 게 있으면 세션이 시작되지 않는다 — CLI를 올려 루트에 새로 남기는 것이 생기면 가드부터 고친다)에서 읽힌다 — 모델이 쓰는 작업 디렉터리의 `.claude/settings.json` 훅이나 `.mcp.json` 서버를 CLI가 샌드박스 밖에서 돌리지 않게(#1242, `src/sandbox/project-config-root.ts`). CLAUDE.md와 계획 파일은 그대로 작업 디렉터리에서. stdio MCP 서버(플러그인 것 포함)는 작업 디렉터리가 아니라 `/`(위로 올라갈 디렉터리가 없고 세션도 봇도 못 쓴다)에서 `sh -c 'cd / && exec …'`로 시작한다 — npx·uvx 같은 런처가 모델이 심은 패키지 설정(`.npmrc`·`package.json`·`uv.toml` …)을 샌드박스 밖에서 읽지 않게(#1241, `src/sandbox/mcp-launch-dir.ts`). CLI는 서버 설정의 `cwd`를 무시한다. 봇이 `/`를 쓸 수 있으면(루트로 실행) 세션이 시작되지 않는다. 서버의 cwd는 `/`다 — cwd를 작업 범위로 쓰는 서버에는 경로를 인자로 준다. 플러그인 서버는 플러그인 캐시(`PLUGINS_DIR`)의 `.mcp.json`·매니페스트에서 command만 감싸 두고 나머지(자리표시자·`user_config`·이름)는 CLI가 그대로 처리한다. 감쌀 수 없는 플러그인(캐시 밖, `.mcpb`)은 MCP 서버를 끈다(`skipMcpDiscovery`). CLI를 올릴 때마다 `scripts/verification/probe-cli-project-config-root.mjs`와 `probe-cli-mcp-launch-dir.mjs`를 다시 돌린다.

## Command Surface

- 명령어 체계는 4개 prefix family: `/z <topic>` (영속) · `%<sub>` (세션 전용) · `$<skill>` (강제 스킬 발동) · naked(bare `[cmd] [args]`). 상세는 `docs/misc/guides/commands.md`. naked form의 source of truth는 `CommandRouter` 핸들러 체인(`CommandParser.is*Command` 매처 포함 — `auth`, `cct` 등 운영 카드). 비-admin DM에서 받는 입력은 `isDmAllowedForNonAdmin`(`packages/slack/src/z/whitelist.ts`)이 정한다.
- 어느 핸들러도 잡지 않은 네이키드 텍스트는 채팅 / 워크플로우 디스패치로 처리.
- **터미널 `somawork` 컨트롤러는 별개 surface다** (`setup` · `doctor` · `status` · `service` · `profile` · `sessions` · `help` · `version`). Slack prefix family와 아무 관계 없고, 문법의 SSOT는 `src/cli/args.ts`의 `COMMAND_GRAMMAR` + `publicCommandSummaries()` — help 텍스트가 그 테이블에서 생성되므로 drift할 수 없고, 비공개 훅 라우트는 절대 나타나지 않는다.
- **Bare 명령 (#531)**: `persona linus`, `model sonnet` 같은 bare `[cmd] [args]` 형태는 `CommandRouter` 핸들러가 그대로 실행한다 (#506 Phase 1의 tombstone 힌트는 #531에서 제거됐다). `SOMA_ENABLE_LEGACY_SLASH=true`는 legacy 슬래시 커맨드 `/soma` · `/session` · `/new`만 되살린다.

## Documentation Sync (Required)

**작업은 코드 + 테스트 + 문서가 모두 맞아야 완료다.** 코드만 바꾸고 끝내지 않는다.

모든 작업(기능 추가, 버그 수정, 리팩토링, 구조 변경)을 마무리할 때, 커밋/PR 전에 반드시:

1. `.claude/skills/update-docs/SKILL.md` 스킬을 따라 문서 drift를 점검한다.
2. 변경이 아래 표면에 영향을 주면 **같은 PR에서** 함께 업데이트한다:
   - `README.md` / `README.ko.md` — 첫 화면(맨 위에 데모 영상 포스터 `assets/readme/{en,ko}/demo-poster.png` → v0.3 릴리스의 언어별 영상, 바로 밑에 포스터 두 장 `usage-poster.png`(실제 사용 데모)·`llmux-poster.png`(soma-work × llmux) → 같은 v0.3 릴리스 영상, 실행하기 2단계에 llmux 소개 영상 링크(llmux v0.2.26 릴리스), 그 아래 독자가 묻는 순서: 슬랙에서 시키기 → 대시보드에서 확인 → 카드에서 이어서 → 지켜보기 → 대시보드에서 바로 시키기 → 끼어들기 → 돌아오는 것 → 실행하기)과 그 스크린샷·GIF가 바뀌었을 때. 화면은 언어별로 따로 찍는다: `README.md`는 영문 UI(`assets/readme/en/`), `README.ko.md`는 한글 UI(`assets/readme/ko/`). 두 파일은 항상 같이 움직인다.
   - `docs/misc/guides/{features,commands,setup,contributing}.md`와 각 `.ko.md` 짝 — 기능, 명령어, 아키텍처, 프로젝트 구조, 설정 방법이 바뀌었을 때. 영문과 한글 파일은 같이 움직인다.
   - `CLAUDE.md` / `AGENTS.md` — agent 행동 규칙, 모듈 구조, gotcha가 바뀌었을 때.
   - `docs/README.md` — docs 디렉토리 구조나 라우팅이 바뀌었을 때.
   - `docs/misc/reference/architecture.md` — 컴포넌트 와이어링이 바뀌었을 때.
3. 문서에 영향이 없으면 PR 본문에 "docs: no impact"를 한 줄로 명시한다 — 점검을 건너뛴 것과 점검 후 영향 없음은 다르다.

문서 라우팅 규칙은 `docs/README.md`와 `rules/pattern.doc.md`를 따른다. 하드코딩된 숫자 카운트(핸들러 N개 등)는 문서에 넣지 않는다.
