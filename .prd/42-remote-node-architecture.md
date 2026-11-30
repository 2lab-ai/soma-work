# 42 — 원격 실행 노드 아키텍처: 절단면 하나, 연결 하나, 메인 끝의 강제

Status: 설계 — Proposed (RN-1 실측 뒤 확정) · 작성 2026-11-30 · 기준 커밋 main `685d7224` · 이슈 #1525(RN-0) ·
스펙 = [41-remote-node-spec.md](41-remote-node-spec.md) · ssot = [remote-node/ssot.md](remote-node/ssot.md) ·
결정 기록 = [ADR 0004](../docs/adr/0004-remote-execution-node.md)

> 요약: 바뀌는 곳은 SDK의 spawn 훅 하나다. 배치가 노드면 `RemoteClaudeProcess`(SDK가 아는 `SpawnedProcess` 모양)가 노드
> 에이전트에게 CLI를 띄우게 하고, 그 입출력을 노드가 바깥으로 건 WebSocket 하나(채널 다섯: control · stdio · api · mcp · rpc)로
> 나른다. 권한 훅 · 권한 프롬프트 · 메인 안 MCP는 지금처럼 메인 안에서 돌고, 메인에 닿는 통로는 메인 끝에서 정책을 다시 건다 —
> 훅이 이 턴에 본 호출을 (도구, 입력 다이제스트)로 기록하고, 종단은 그 기록을 한 번만 소비한다. 노드가 받는 자격은 턴 토큰과
> 세션 저장소로 좁힌 git 토큰뿐이고, git 토큰 발급 원장은 메인 재시작을 넘겨 남는다. 스위치 둘(등록 · 실행)이 단계별로 열리고,
> 사용자 배치는 맨 끝(RN-3)이다.

## 0. 미니맵

```
42 원격 실행 노드 아키텍처
├─ 1. 모듈 배치
├─ 2. 한 턴의 흐름 — 오늘 vs 원격
├─ 3. 전선 — 연결 하나, 채널 다섯
├─ 4. 신뢰 경계와 종단 강제 — 상관 검사 · 1회 소비 · pass 규칙
├─ 5. env 허용 목록
├─ 6. 토큰과 키의 수명 — 턴 토큰 · git 토큰 · 발급 원장
├─ 7. 스위치 두 개와 단계별로 켜지는 것
├─ 8. 실패했을 때 카드
├─ 9. 시험 목록 — 결정 ↔ 시험 대응
└─ 10. 자기 재시작 배포와 사람용 되돌리기
```

결정 번호(D1–D7, R1–R21)와 인수 시나리오(A1–A52)는 [41](41-remote-node-spec.md)의 것이다. 파일 이름 중 이슈 본문에 없는 것은
"(가칭)"으로 표시했다 — 구현 PR에서 정한다.

## 1. 모듈 배치

```
메인 (soma-work 데몬)
src/agent-runtime/remote/
  remote-claude-process.ts   SpawnedProcess over WebSocket: stdin · stdout · killed · exitCode · kill · exit/error   RN-1   D1 R12
  wire-env.ts                전선 env 허용 목록 · 금지 목록 검사 (spawn 프레임 전체)                              RN-1   R10
  loopback-agent.ts          시험 전용 — 같은 기계 루프백 에이전트(실제 CLI를 띄운다)                            RN-1   R11
src/agent-runtime/claude-child-process-registry.ts   원격 자식(pid 없음, 세션 키 · turnId) 추적 · RPC 종료       RN-1   R12
src/agent-runtime/claude-code/build-stream-options.ts  배치 입력 → 노드 cwd · plugins · mcpServers(중계) · sandbox ·
                                                       env · 스포너 분기 (배치 없음 = 지금 그대로, 골든)          RN-4a · 4c   R13 R14
src/auth/query-env-builder.ts      원격 모드: 메인 자격 제거, 로컬 프록시 URL                                    RN-4a  R7 R10
src/claude-handler.ts              다음 턴 전 정리(killSession · waitForSessionExit)가 원격 자식에도              RN-4a  R12
src/remote-node/
  registry.ts                노드 등록부 DATA_DIR/nodes.json (atomicWriteJson)                                   RN-2b  R18
  hub.ts (가칭)              /agent/connect — 서명 챌린지 · 하트비트 · 채널 다중화 · 노드 삭제 시 즉시 끊기      RN-2b  R18
  llm-proxy.ts               api 채널 종단 — 턴 토큰 · Messages만 · 모델 목록 · 메인 자격 부착                    RN-4a  R7
  git-credentials.ts         세션 저장소 토큰 발급 · 발급 원장 · 폐기                                            RN-4a  D2 R8
  call-clearance.ts (가칭)   훅 판정 기록 (도구, 입력 다이제스트) · 1회 소비 · 턴 종료 시 버림                    RN-4b  R4 R5
  mcp-relay.ts               mcp 채널 종단 — evaluateToolPolicy + call-clearance                                  RN-4b  R6
  file-bridge.ts (가칭)      slack-mcp 파일 다리                                                                 RN-4b  R9
  workspace-host.ts          경로 사실 RPC (WorkspaceHost의 원격 구현)                                           RN-5   D7
src/mcp-config-builder.ts · src/internal-mcp-server-resolver.ts   노드 카드면 중계 명령                           RN-4b  R6
src/working-directory-manager.ts · src/file-handler.ts           노드 폴더 · 업로드 전달                          RN-4c  D6
src/agent-runtime/policy/native-write-boundary.ts · devops-secret-guard.ts   노드 사실로 판정                     RN-5   D7
src/session-registry.ts            placement {nodeId, workDir} 영속 (RN-4a는 시험 하네스만)                       RN-4a · RN-3  R17
packages/slack/src/pipeline/session-initializer.ts   첫 턴 전 배치 결정                                           RN-3   R17
src/user-task-queue/* · src/process-monitor/cpu-limits.ts        개인 노드 카드 한도 면제                         RN-3   D5
src/conversation/*-routes.ts       /agent/install.sh · POST /api/agent/register · /agent/connect · 노드 목록 · 삭제  RN-2b
src/slack/commands/*               agent install (RN-2b) · node (RN-3)
src/config.ts                      remoteNodes.registration (RN-2b) · remoteNodes.dispatch (RN-5)                 R2

노드 (packages/soma-agent — CLI `soma-agent`, 자체 node 동봉 번들)                                               RN-2a
  register · run(상주, LaunchAgent) · uninstall
  연결 · 재접속 백오프 · 하트비트 · 채널 다중화 · 메인 연결이 끊기면 자기 CLI 트리 종료
  CLI 버전 캐시(메인 SDK가 요구하는 정확한 버전, 체크섬) · spawn · kill · stdio 중계 · stderr 비움
  로컬 API 프록시 127.0.0.1:<포트> → api 채널                                                                     RN-4a
  mcp-relay <relayId> (CLI가 stdio MCP로 띄움) → mcp 채널                                                        RN-4b
  git-credential (git credential helper) → rpc 채널                                                              RN-4a
  노드 프로필 구체화(플러그인 번들 · projectConfigRoot · 샌드박스) · 작업 루트 ~/soma-work/<세션>                 RN-4c
  경로 사실 답(realpath · lstat · git 루트)                                                                       RN-5
  프로세스 샘플러 → NodeProcessSnapshot (src/process-monitor 코어를 패키지로 이동 — rules/packaging.md)            RN-6
```

- 원격 모듈(`src/agent-runtime/remote/*`, `src/remote-node/*`)은 스위치가 켜졌을 때만 지연 import한다(R2). 정적 import 그래프에
  들어가지 않으므로 CI Lean Verify의 import 그래프 증명(레이어링 · CLI 로드 순수성)과 부딪히지 않는다. 새 워크스페이스
  `packages/soma-agent`가 ImportGraph의 계층 목록에 등록돼야 하는지는 RN-2a에서 확인한다.
- 노드 에이전트는 메인 코드를 import하지 않는다. 둘이 함께 쓰는 것(전선 프레임 모양, env 허용 목록, 경로 사실의 모양)은 처음부터
  한 패키지에 둔다(rules/packaging.md — 복사 금지).

## 2. 한 턴의 흐름 — 오늘 vs 원격

오늘 (41 §2.1, 코드 근거는 거기):

```
SlackHandler.handleMessage → 작업 큐 게이트(유저당 1) → dispatcher.runInitial
 └ SessionInitializer.initialize — 세션 폴더를 메인 디스크에
    └ ClaudeHandler.streamSdkQuery (processOwner = { sessionKey })
       └ buildStreamOptions — cwd · resume · plugins · mcpServers(stdio는 `sh -c 'cd / && exec …'`) · sandbox · env(lease · llmux 키)
          · hooks.PreToolUse = policyHook(evaluateToolPolicy) · permissionPromptToolName = permission-prompt(sdk MCP)
          · spawnClaudeCodeProcess = createTrackedClaudeProcessSpawner → 로컬 spawn(메인에서 CLI)
       └ query() — stdin/stdout stream-json, 제어 요청은 메인 안에서
          ├ CLI 도구 호출 → hook_callback → policyHook → allow · deny · ask · pass
          ├ ask → permission-prompt(mcp_message) → Slack 권한 UI
          ├ CLI LLM 호출 → 메인에서 바로 업스트림(lease · llmux 키가 CLI env에)
          └ CLI가 띄운 stdio MCP → 메인 디스크 · DATA_DIR
 중단 → SDK: stdin EOF → 약 2초 → abort → child.kill · 다음 턴 전 killSession · waitForSessionExit
```

원격 (배치 = 노드):

```
SlackHandler.handleMessage → 게이트(노드 카드: 개인 노드면 한도 밖, D5 — RN-3)
 └ SessionInitializer — 배치 결정(첫 턴 전), 폴더는 메인에 만들지 않음 (R13 · R17)
    └ ClaudeHandler.streamSdkQuery (processOwner = { sessionKey })
       └ buildStreamOptions({ processOwner, placement })
          ├ cwd        = 노드 세션 폴더 (~/soma-work/<세션> — D6)
          ├ plugins    = 노드 번들 캐시 경로 (내용 해시로 동기화 — RN-4c)
          ├ mcpServers = soma 내부 stdio · 메인이 비밀을 채우는 서버 → `soma-agent mcp-relay <relayId>` (R6)
          ├ sandbox    = 노드 프로필 (쓰기 = 작업 루트, D3; 관리자 턴은 기본 프로필, R16)
          ├ env        = 전선 허용 목록만 (R10); ANTHROPIC_BASE_URL = 노드 루프백은 에이전트가 붙임
          └ spawnClaudeCodeProcess = RemoteClaudeProcess
       └ query() — SDK는 원격인 줄 모른다
          └ control: spawn {turnId, sessionKey, cliVersion, args, cwd, env, turnToken}
             └ 노드: CLI 버전 확인(없으면 받고 체크섬) → 폴더 준비 → CLI 실행, stdio를 채널에
                ├ stdout(stream-json) → 메인 SDK → 지금의 스트림 처리 · Slack · 대시보드 (변경 없음)
                ├ 도구 호출 → hook_callback → 메인 policyHook → 판정 + 기록(call-clearance) (R4)
                ├ ask · pass → permission-prompt(mcp_message) → 기록 있을 때만 Slack UI (R5)
                ├ LLM 호출 → 루프백 프록시 → api 채널 → 메인이 턴 토큰 확인 후 자격 붙여 전달 (R7)
                ├ 중계 shim → mcp 채널 → 메인 종단(evaluateToolPolicy + 기록 소비) → 실제 MCP 서버(메인) (R4 · R6)
                ├ git push → credential helper → rpc → 메인이 세션 저장소 토큰 발급 · 원장 (R8)
                └ Write · Edit → (RN-5 전) 훅 거절 / (RN-5 뒤) 경로 사실 rpc → 메인 쓰기 경계 (R15 · D7)
 중단 → SDK abort → RemoteClaudeProcess.kill → control: kill → 노드가 CLI 트리 종료 → exit 한 번
 턴 종료 → 턴 토큰 폐기 · 기록 버림 · git 토큰 폐기
```

메인 쪽 대화 스트림 처리 · Slack 게시 · 권한 UI는 바뀌지 않는다. 바뀌는 것은 "같은 디스크"를 가정한 주변부이고 41 §2.2의 이음새
여섯으로 모인다.

## 3. 전선 — 연결 하나, 채널 다섯

노드가 바깥으로 거는 연결 하나(`wss://<대시보드 주소>/agent/connect`), 들어오는 포트 없음. 연결은 등록한 키로 서명한 챌린지로
인증하고(R18), 그 위에 프레임을 다중화한다. 프레임 공통 필드: `{ch, id, seq, turnId?, type, payload}` — `seq`는 채널마다 늘고
RN-10의 재접속 이어 붙이기가 쓴다(그 전까지는 단절 = 턴 실패).

| 채널 | 방향 | 실어 나르는 것 | 메인 끝의 검사 | 생기는 PR |
|---|---|---|---|---|
| `control` | 양방향 | `hello`(노드 id · 에이전트 · CLI 버전, 서명) · `heartbeat`(주기는 메인이 정함) · 용량 스냅샷 · `spawn {turnId, sessionKey, cliVersion, args, cwd, env, turnToken}` · `kill {turnId, signal}` · `exit {turnId, code, signal}`(턴마다 한 번) · `error` · `revoke` | 서명 · 그 노드에 배정된 세션의 `turnId`만 · `spawn`의 env는 허용 목록 통과분만 | RN-1(루프백) · RN-2a/2b |
| `stdio` | 턴마다 | CLI stdin(메인 → 노드) · stdout(노드 → 메인) · stderr(노드 → 메인, 항상 비움) | 순서 보장 · 역압(창) · 끝난 턴의 프레임은 버림 | RN-1 |
| `api` | 노드 → 메인 | 루프백 프록시가 받은 LLM 요청 · 응답 스트림(SSE) | 턴 토큰(노드 · 세션 · 턴) · `/v1/messages`만 · 모델 목록 · 테넌트 고정 · 메인 자격 부착 (R7) | RN-4a |
| `mcp` | 노드 → 메인 | 중계 shim의 JSON-RPC(`tools/list` · `tools/call` …) | 턴이 살아 있을 때만 · `tools/list` 필터 · `tools/call`마다 §4.1 (R4 · R6) | RN-4b |
| `rpc` | 양방향 요청 · 답 | 경로 사실(RN-5) · git 자격 요청(노드 → 메인, RN-4a) · 파일 다리(RN-4b) · 프로세스 제어(RN-6) · git 읽기 · 파일 보기(RN-7) · 대화 다시 쓰기 · fork(RN-8) | 시간 초과 · 불완전 응답 = 거절 · 세션 폴더 안만 · 소유자 · 어드민만(보기) | RN-4a 이후 |

연결 규칙: 노드는 자기 노드에 배정된 세션의 채널만 열 수 있고, 메인의 다른 API 표면은 없다. 연결이 끊기면 메인은 정해진 시간
(RN-1이 값을 정하고 이 문서를 고친다) 안에 그 노드의 턴을 exit/error로 끝내고, 노드는 자기 CLI 트리를 모두 죽인다(R12). 노드 삭제는
`revoke` 뒤 즉시 끊는다.

## 4. 신뢰 경계와 종단 강제

노드는 믿지 않는 기계다(R3). 노드 CLI의 훅과 권한 프롬프트는 협조하는 CLI에서만 통한다 — 메인을 지키는 것은 메인 끝뿐이다.

| 통로 | 노드가 할 수 있는 위조 | 메인 끝의 강제 | 결정 |
|---|---|---|---|
| 네이티브 도구(Bash · Write · Edit · Read) | 무엇이든 — 소유자 기계 안에서 | 메인에 효과가 없으므로 강제 대상이 아니다. 협조하는 CLI에는 훅이 걸린다(RN-5 전 쓰기 거절, RN-5 뒤 경로 사실로 판단) | R3 · R15 · D7 |
| 훅 콜백(`hook_callback`) | 훅을 건너뛰거나 다른 입력으로 부르기 | 훅 결과는 기록을 만들 뿐이다. 훅을 건너뛴 호출은 기록이 없어 종단에서 거절된다 | R4 |
| MCP 중계(`mcp`) | 아무 `tools/call`, 같은 호출 재생 | `evaluateToolPolicy` 재실행 + 기록 소비(§4.1) · 세션 · 사용자 귀속 · 턴이 살아 있을 때만 | R4 · R6 |
| 메인 안 SDK MCP(`mcp_message`) | 위조한 제어 메시지, 아무 도구에 대한 권한 프롬프트 | 같은 §4.1. `permission-prompt`는 기록이 있을 때만 사람에게 묻는다 | R5 |
| LLM 프록시(`api`) | 다른 경로 · 모델, 끝난 턴의 토큰 | 턴 토큰 · Messages만 · 모델 목록 · 테넌트 고정 | R7 |
| git 자격(`rpc`) | 다른 저장소, 턴 밖 요청 | 메인이 아는 세션 저장소만 · 턴이 살아 있을 때만 · 원장 · 폐기 | R8 |
| 파일 다리(`rpc`) | 루트 밖 · 큰 파일 | 세션 폴더 안(경로 사실로 판단) · 1 GB 상한 · 턴이 살아 있을 때만 | R9 |
| 기록 스트림(`stdout`) | 꾸민 메시지 · 도구 결과 | 강제할 수 없다 — 한계(R20). 권한 결정 · 종단 판정 · 토큰 발급은 메인이 직접 만든 기록이라 믿을 수 있다 | R20 |

### 4.1 상관 검사 — 1회 소비와 pass 규칙

```
훅 (노드 카드, 턴 t, 도구 호출 (tool, input))
  r = evaluateToolPolicy(tool, input, ctx)            ← 지금과 같은 함수 · 같은 판정 (rules/permission.md)
  d = sha256(canonicalJson(input))                     ← 키 정렬 · 공백 없음
  allow, pass                 → clearance[t] += (tool, d, 통과)
  classify → 분류기 allow     → clearance[t] += (tool, d, 통과)
  classify → 분류기 ask       → clearance[t] += (tool, d, 승인 대기)
  deny                        → 기록 없음

권한 프롬프트 (permission-prompt 또는 canUseTool) 요청 (tool, input)
  (tool, d)의 통과 · 승인 대기 기록이 없으면 → 사람에게 묻지 않고 deny로 답
  사람 허락 → 그 기록 = 통과        사람 거절 → 그 기록 삭제

종단 (mcp 중계 tools/call, 메인 안 SDK MCP tools/call)
  턴 t가 살아 있지 않음        → 거절
  r = evaluateToolPolicy(tool, input, ctx)
  deny                         → 거절
  allow                        → 받음 (맞는 통과 기록이 있으면 하나 소비)
  pass, classify               → 맞는 통과 기록을 하나 소비하고 받음 · 없으면 거절

턴 종료 → clearance[t] 전부 버림
```

- 기록은 여러 벌이 쌓일 수 있다(같은 호출을 두 번 하면 훅도 두 번 지나므로 기록도 둘). 소비는 하나씩 — 재생은 남은 기록이 없어
  거절된다.
- CLI가 훅에 준 입력과 실제 호출 입력의 모양이 다르면 다이제스트가 어긋나 거절된다(fail-closed). RN-4b의 실제 CLI 시험(V4b.1)이
  둘이 같다는 것을 고정한다.
- 배치 없는 카드에는 이 장치가 없다 — 지금 경로 그대로(R14, 골든).

## 5. env 허용 목록

원격 스포너는 메인 호스트의 env를 넘기지 않는다(R10). 노드 에이전트는 자기 기본 env(노드의 `HOME` · `PATH` · 로캘) 위에 전선의
허용 키를 합치고, 노드 쪽 값을 붙인다.

| 키 | 전선 | 누가 정하나 | 비고 |
|---|---|---|---|
| `DISABLE_AUTO_COMPACT` · `CLAUDE_CODE_BLOCKING_LIMIT_OVERRIDE` · `CLAUDE_CODE_STREAM_CLOSE_TIMEOUT` | 허용 | 메인(`build-stream-options.ts:753, 757, 388`) | 비밀 아닌 세션 키. 그 밖의 허용 키는 `wire-env.ts`가 이름으로 늘리고 이 표를 고친다 |
| `ANTHROPIC_BASE_URL` | 금지(메인 값) | 노드 에이전트 = `http://127.0.0.1:<포트>` | 메인 값(llmux 주소)은 보내지 않는다 |
| 프록시 열쇠(턴 토큰) | `spawn.turnToken`(env 아님) | 메인이 만들고 에이전트가 CLI에 건넴 | 단기 · (노드, 세션, 턴) 귀속 — R7 |
| `CLAUDE_CODE_TMPDIR` · `CLAUDE_CONFIG_DIR` | 금지(메인 값) | 노드 에이전트(노드 경로) | 두 번째 턴의 `resume`은 노드의 jsonl과 노드의 설정 디렉터리를 쓴다 |
| `CLAUDE_CODE_OAUTH_TOKEN` · `ANTHROPIC_API_KEY` · `ANTHROPIC_AUTH_TOKEN` · `ANTHROPIC_CUSTOM_HEADERS` | **금지** | — | 진짜 자격과 테넌트 헤더는 메인 프록시가 붙인다 |
| `GITHUB_TOKEN` · `GH_TOKEN` · `GH_CONFIG_DIR` | **금지** | — | git은 credential helper(R8). gh가 필요하면 RN-4a의 세션 임시 설정이 같은 helper 토큰을 쓴다 |
| 메인의 `HOME` · `DATA_DIR` · `SOMA_CONFIG_DIR` · `CLAUDE_CONFIG_DIR` | **금지** | — | 경로도 메인 기계를 드러낸다 |
| `config.json#claude.env`(운영자 추가 env) | 보내지 않음 | — | 허용 목록에 없으므로. 노드에 필요하면 노드 설정에서 |
| `HOOKS_PROXY_ENABLED` | 보내지 않음 | — | 노드 CLI의 플러그인 훅은 자체 추적 모드(`src/local/hooks/hook-proxy.sh` 기본) |

검사(V1.10 · V4b.3)는 env만이 아니라 `spawn` 프레임 전체 — 인자의 `--mcp-config`에 든 서버 env · headers까지 — 에서 금지 키 이름과
메인 비밀 값(lease 토큰 · llmux 키 · 설치 토큰)이 0인지 본다. M1에서는 노드 `ps eww`로 실측한다(VM.4).

## 6. 토큰과 키의 수명

| 무엇 | 만드는 곳 | 묶임 | 수명 | 어디에 있나 | 끝 |
|---|---|---|---|---|---|
| 등록 토큰 `swreg_…` | 메인(Slack `agent install`) | Slack 사용자 | 1시간 · 1회 | 메인 `DATA_DIR`(해시만) | 소비(원자적) · 만료 |
| 노드 키(Ed25519) | 노드(`soma-agent register`) | 노드 | 노드 삭제까지 | 비밀키 노드 `~/.soma-agent/credentials`(0600) · 공개키 메인 등록부 | 삭제 = 공개키 폐기 + 연결 즉시 종료 |
| 연결 | 서명한 챌린지 | 노드 | 연결 동안 | 메모리 | 단절 · 삭제 |
| 턴 토큰 | 메인(spawn 때) | (노드, 세션, 턴) | 턴 동안 | 메인 메모리 · 에이전트 메모리 · CLI가 루프백에 내는 열쇠 | 턴 종료 · 단절 · 노드 삭제 즉시 |
| git 토큰 | 메인(helper 요청 때, GitHub App 설치 토큰) | (노드, 세션, 턴, 세션 저장소) · contents · pull_requests | 턴 종료와 GitHub 만료(최대 1시간) 중 빠른 쪽 | 노드: 메모리 · helper 출력만(디스크 · 로그 금지) · 메인: 발급 원장 | 턴 종료 · 노드 삭제 · 메인 재기동 때 폐기 API → 401 |
| 상관 기록 | 메인(훅) | 턴 | 턴 동안 · 1회 소비 | 메인 메모리 | 소비 · 턴 종료 |

발급 원장(RN-4a, 파일 이름은 가칭):

```ts
// DATA_DIR/remote-node-git-tokens.json — atomicWriteJson, 로드 실패는 WARN + .bak (rules/config.md)
interface GitTokenLedger { version: 1; entries: GitTokenEntry[] }
interface GitTokenEntry {
  id: string;            // 지문(토큰 SHA-256 앞부분) — 로그에는 이것만
  nodeId: string; sessionKey: string; turnId: number;
  repo: string;          // owner/name — 메인이 아는 세션 저장소
  issuedAt: number; expiresAt: number;
  state: 'live' | 'revoked' | 'expired' | 'revoke_failed';
  revokedAt?: number;
  secret?: string;       // 폐기 요청에 필요한 값 — live 동안만 두고 폐기 · 만료 때 지운다
}
```

- 메인이 재기동하면 모든 턴이 끝난 것이므로 `live` 항목을 전부 폐기한다. 폐기에 실패하면 `revoke_failed`로 두고 만료까지 다시
  시도한다.
- 원장 파일은 `DATA_DIR` 루트라 샌드박스 세션이 읽지 못하고, 모델 파일 도구의 거부 목록(`devops-secret-guard.ts`)에도 넣는다.
  `DATA_DIR`(`data/`)은 `deploy/protected-paths.txt`에 있어 배포를 넘어 남는다.

## 7. 스위치 두 개와 단계별로 켜지는 것

`config.json` `remoteNodes: { registration: false, dispatch: false }`. 둘 다 꺼져 있으면 원격 모듈을 읽지 않는다. `dispatch`는
`registration`이 켜져 있을 때만 의미가 있다(아니면 기동 로그에 경고 한 줄, 꺼진 것으로 본다). 골든 시험(V1.11)은 RN-1부터 모든
PR에서 돈다.

| PR | 생기는 스위치 | 새로 생기는 것 | 켤 수 있는 사람 · 곳 | 일반 카드의 원격 스폰 | 증명 |
|---|---|---|---|---|---|
| RN-0 | — | 이 문서들 | — | 0 | V0.1 |
| RN-1 | — | 원격 프로세스 대역 · 루프백 에이전트(시험 전용) · 원격 자식 추적 · 전선 env | 시험에서만 로드 | 0 | V1.x |
| RN-2a | — | `packages/soma-agent`(노드에 깔리는 것 — 메인은 로드하지 않음) | — | 0 | V2.1 · V2.3 · V2.5 |
| RN-2b | `registration` | 등록 토큰 · `install.sh` · 등록 · 연결 · 노드 탭 · `agent install` | 어드민이 호스트 `config.json`에서 | 0 — 등록 ≠ 실행 | V2.x |
| RN-4a | — | 배치 기록(시험 하네스 전용) · 스포너 분기 · 원격 정리 · LLM 프록시 · git helper · 발급 원장 | 시험 노드 · 시험 카드(CI 루프백 + 로컬 하네스) | 0 | V4a.x |
| RN-4b | — | 중계 · 상관 검사 · 파일 다리 | 시험 | 0 | V4b.x |
| RN-4c | — | 노드 프로필 · 폴더 · 업로드 · 미지원 표시 · 노드 턴 쓰기 거절 | 시험 | 0 | V4c.x |
| RN-5 | `dispatch` | 경로 사실 RPC · 노드 쓰기 판정 · **실노드로 턴을 보내는 경로(처음)** | 어드민(두 스위치를 켠 호스트) | 0 — 어드민 배치만 | V5.x |
| RN-3 | — | Slack `node` · `내 맥에서 실행` · 기본 실행 위치 · D5 면제 · D4 대가(R16) | 사용자(두 스위치를 켠 호스트) | 사용자가 고를 때만 | V3.x |
| M1 | dev 호스트에서 둘 다 켬 | 오너의 맥 등록 · 실측 | 오너 | — | VM.x |
| 에픽 2 | — | RN-6 – RN-10 (서로 독립) | — | — | V6.1 – V10.1 |

## 8. 실패했을 때 카드

| 상황 | 메인 | 노드 | 카드 · 스레드에 보이는 것 | 결정 |
|---|---|---|---|---|
| 첫 턴 전에 노드 오프라인 | 배치를 메인으로 바꿔 시작, 메인 한도 적용 | — | "노드 오프라인 — 메인에서 실행" 알림 | R17 |
| 고정된 카드의 다음 턴인데 노드 오프라인 | 턴을 시작하지 않음(메인에서 다시 띄우지 않음) | — | "노드 오프라인" 안내. 그 메시지는 노드가 돌아온 뒤 다시 보낸다(자동 재전달은 RN-10 범위) | R17 |
| 턴 중 연결 단절 | 정해진 시간 안에 exit/error → 지금의 CLI 비정상 종료와 같은 길로 턴 실패 | CLI 트리 종료 | 턴 오류로 끝남. 이어 붙이기 없음(RN-10) | R12 |
| 이전 원격 CLI의 종료가 확인되지 않음 | RPC 종료를 시도하고, 그래도 미확인이면 새 턴을 시작하지 않음 | — | 시작 실패 안내 | R12 |
| 턴 중 노드 삭제 | `revoke` · 연결 종료 · 진행 중 권한 · 턴 토큰 · git 토큰 폐기 → 턴 실패 | 연결이 끊겨 CLI 트리 종료 | 턴 오류. 그 카드의 다음 턴은 노드가 없어 시작 거절 | R18 · R8 |
| 턴 중 메인 재시작 | 기동 때 원장의 `live` git 토큰 폐기. 노드 카드의 재시작 재전달 판정(대화 파일을 읽음)은 꺼져 있어 자동으로 다시 보내지 않음 | 연결 단절 → CLI 트리 종료(고아 0) | 중단 안내 | R12 · R21 |
| 턴 토큰 폐기 · 만료 뒤 LLM 호출 | 401 | CLI 오류 → 종료 | 턴 오류 | R7 |
| CLI 버전을 받지 못함 · 체크섬 불일치 | spawn error → 턴 실패 | 기존 캐시 유지 | "노드 CLI 준비 실패" | R18 |
| `options.cwd`를 노드가 만들지 못함 | spawn error → 턴 실패 | — | 턴 오류 | R13 |
| 경로 사실 RPC 시간 초과 · 불완전 | 그 쓰기만 거절, 턴은 계속 | — | 도구 거절 메시지 | D7 |
| 중계 · SDK MCP 호출에 기록 없음 | 그 호출만 거절, 턴은 계속 | — | 도구 오류 | R4 · R5 |
| RN-5 전 Write · Edit · NotebookEdit | 훅 deny, 턴은 계속 | — | 도구 거절 | R15 |
| 스폰 때 노드 소유자 ≠ 세션 소유자 | 스폰 거절 | — | 시작 거절 안내 | R17 |
| 노드 카드에서 아직 안 되는 기능 | 하지 않음 | — | "노드 카드에서 아직 지원 안 함" | R21 |

## 9. 시험 목록 — 결정 ↔ 시험 대응

층: **CI 실CLI** = 실제 SDK `query()` + 고정 버전 실제 CLI + 로컬 mock Messages API(SSE) + 루프백 에이전트 · **로컬 리시트** = 같은
항목을 개발 기계의 실제 CLI로 돌린 기록(PR에 첨부) · **실측** = 실제 맥 · dev 호스트 · **단위** = vitest · **문서** = 이 PR의 게이트.
시험 파일은 `rules/pattern.test.md`를 따른다 — 메인은 `src/agent-runtime/__tests__/remote-*.test.ts` · `src/remote-node/__tests__/`, 노드는
`packages/soma-agent` 안. 각 이슈의 RED는 이 표의 해당 행이 수정 전 코드에서 실패하는 것이다.

| 시험 | 판정 | 층 | 시나리오 | 결정 | PR |
|---|---|---|---|---|---|
| V0.1 | RN-0 문서 게이트: 바꾼 문서의 로컬 링크가 모두 풀리고, `git diff --check` 깨끗, 이 대응표에 빈 칸 0, 이슈 의존 순서가 R1과 같고, ADR 0004가 R20 한계를 적었다 | 문서 | — | R1, R20 | RN-0 |
| V1.1 | 노드 배치 턴의 PreToolUse 훅이 메인에서 allow/deny를 정한다. deny된 Write의 대상 파일이 없다 | CI 실CLI + 로컬 리시트 | A1 | D1, R3, R11 | RN-1 |
| V1.2 | canUseTool 왕복 — 허락이면 도구가 돌고 거절이면 안 돈다 | CI 실CLI + 로컬 리시트 | A2 | D1, R11 | RN-1 |
| V1.3 | type `'sdk'` MCP 도구 호출이 메인 핸들러까지 왕복한다 | CI 실CLI + 로컬 리시트 | A3 | D1, R5, R11 | RN-1 |
| V1.4 | 중단: stdin EOF → 약 2초 유예 → abort 순서, 정상 · 강제 종료 모두 exit code/signal 한 번, 노드 고아 0 | CI 실CLI + 로컬 리시트 | A4 | R11, R12 | RN-1 |
| V1.5 | 두 번째 턴 `resume`이 같은 노드 · 폴더 · 대화를 잇는다 | CI 실CLI + 로컬 리시트 | A5 | D1, R11 | RN-1 |
| V1.6 | stderr를 항상 비움, 수 MB 도구 결과의 순서 · 역압, 훅 왕복 지연 측정값 기록 | CI 실CLI | A6 | R11 | RN-1 |
| V1.7 | `options.cwd`가 노드에 없으면 노드가 만들고, 못 만들면 spawn 실패. 메인 디스크에는 그 폴더가 생기지 않는다 | 단위 + CI 실CLI | A7 | R13 | RN-1 |
| V1.8 | 원격 자식이 세션 키 · `turnId`로 레지스트리에 잡힌다. 이전 원격 CLI 종료가 확인되지 않으면 다음 턴이 시작되지 않는다 | 단위 | A8 | R12 | RN-1 |
| V1.9 | WS를 끊으면 정해진 시간 안에 턴이 실패하고 노드 CLI 트리가 죽는다 | CI 실CLI | A9 | R12 | RN-1 |
| V1.10 | 금지 목록의 키를 전부 호스트 env에 심어도 전선 env에 0개 | 단위 | A10 | R10 | RN-1 |
| V1.11 | 골든: 배치가 없으면 옵션 · 스포너가 변경 전 스냅샷과 같다(로컬 spawn, 같은 인자, stderr drain). 스위치가 꺼져 있으면 원격 모듈이 로드되지 않는다 | 단위 (매 PR 필수) | A11 | R2, R14 | RN-1 이후 매 PR |
| V1.12 | PR에 실제 CLI 리시트가 붙어 있다. fake CLI 시험은 회귀 방지 전용 | 리뷰 게이트 | A12 | R11 | RN-1 |
| V2.1 | 깨끗한 맥에서 sudo 없이 설치 → 온라인 → 재부팅 뒤 같은 노드로 재연결 | 실측 | A13 | R18 | RN-2a · 2b |
| V2.2 | 등록 토큰: 재사용 · 만료 거절, 동시 등록은 하나만 성공, 속도 제한 | 단위 | A14 | R18 | RN-2b |
| V2.3 | 키쌍 생성 · 서명 · 검증, 서명 챌린지 인증, 번들 · CLI 체크섬 불일치 거절, 재접속 백오프, LaunchAgent plist(sudo 없음) | 단위 | A15 | R18 | RN-2a · 2b |
| V2.4 | 노드 삭제 → 다음 로그인 거절, 살아 있는 연결 · 진행 중 권한 즉시 종료, 그 노드의 git 토큰 폐기 | 단위 + 통합 | A16 | R8, R18 | RN-2b (토큰 폐기는 RN-4a) |
| V2.5 | 메인 재시작 → 연결 단절 → 노드가 CLI 트리를 죽여 고아 CLI 0 | 통합 | A17 | R12, R18 | RN-2a |
| V2.6 | 등록만으로 원격 스폰 0. `registration` 꺼짐 = 등록 · 연결 · 설치 스크립트 라우트 404, Slack 명령은 꺼짐 안내 | 단위 | A18 | R2, R18 | RN-2b |
| V4a.1 | 시험 노드의 CLI 프로세스 env와 노드 디스크에 메인의 장기 자격증명 0 | CI 실CLI | A19 | R3, R10 | RN-4a |
| V4a.2 | 턴 토큰: 턴 종료 뒤 거절, Messages 밖 경로 거절, 다른 (노드 · 세션 · 턴) 거절, 목록 밖 모델 거절 | 단위 | A20 | R7 | RN-4a |
| V4a.3 | git 토큰: 세션 저장소 밖 거절, 턴 종료 · 노드 삭제 뒤 그 토큰으로 접근 401, 메인 재시작 뒤 원장 유지 · 재시작 전 `live` 폐기 | 단위 + 실측(401) | A21 | D2, R8 | RN-4a |
| V4a.4 | 시험 카드의 두 번째 턴이 같은 노드 · 폴더 · 대화를 잇는다 | CI 실CLI | A22 | D1, R17 | RN-4a |
| V4a.5 | 일반 카드는 어떤 입력(Slack · 대시보드 · 크론 · 대기열 재생)에도 원격 스폰 0 | 단위 | A23 | R1, R2 | RN-4a |
| V4b.1 | 중계 종단: 훅 미허용 거절, 재생 거절, 기록 없는 ask · pass 거절, `allow`는 기록 없이 통과. 실제 CLI에서 훅 입력과 중계 입력의 다이제스트가 같다 | 단위 + CI 실CLI | A24 | R4, R6 | RN-4b |
| V4b.2 | 위조한 SDK MCP 제어 메시지 거절, 기록 없는 `permission-prompt` 요청은 사람에게 가지 않는다 | 단위 | A25 | R4, R5 | RN-4b |
| V4b.3 | 메인이 env · headers를 채우는 서버는 중계된다. spawn 프레임 전체(env + `--mcp-config`)에 금지 키 · 메인 비밀 값 0 | 단위 | A26 | R6, R10 | RN-4b |
| V4b.4 | 파일 다리: 세션 폴더 밖 · 상한 초과 · 턴 종료 뒤 거절 | 단위 | A27 | R9 | RN-4b |
| V4c.1 | 노드 프로필의 경로가 노드 경로, 샌드박스 쓰기 = 작업 루트(기본 `~/soma-work/<세션>`), 소유자 끄기 스위치 동작 | 단위 + CI 실CLI | A28 | D3, D6 | RN-4c |
| V4c.2 | Slack 업로드가 노드 세션 폴더로 가고 프롬프트에 노드 경로 | 단위 | A29 | D6 | RN-4c |
| V4c.3 | 미지원 기능이 노드 카드에서 "아직 지원 안 함"으로 보인다 | 단위 | A30 | R21 | RN-4c |
| V4c.4 | RN-5 전 노드 턴의 Write · Edit · NotebookEdit 거절, 대상 파일 없음 | CI 실CLI | A31 | R15 | RN-4c |
| V5.1 | 작업 루트 안 쓰기 성공, 루트 밖 · 심볼릭 링크 경유 거절 — 실제 파일 결과로 | CI 실CLI | A32 | D7 | RN-5 |
| V5.2 | 경로 사실 RPC 시간 초과 · 불완전 응답 = 거절 | 단위 | A33 | D7 | RN-5 |
| V5.3 | 노드 샌드박스를 꺼도 메인 쓰기 경계 · 비밀 경로 거절이 그대로 | CI 실CLI | A34 | D3, D7 | RN-5 |
| V5.4 | `dispatch` 꺼짐 = 실노드 스폰 0, 켜짐 = 어드민 배치만 | 단위 | A35 | R2 | RN-5 |
| V3.1 | `내 맥에서 실행` → 큐에서 빠지고 노드에서 한 번만 시작(큐 소비와 클릭 경합 포함) | 단위 | A36 | R17 | RN-3 |
| V3.2 | 기본 실행 위치 = 내 맥 → 새 카드가 첫 턴부터 노드 | 단위 | A37 | R17 | RN-3 |
| V3.3 | 개인 노드 카드는 작업 큐 한도 · CPU 한도 밖, 메인 카드의 한도는 그대로 | 단위 | A38 | D5 | RN-3 |
| V3.4 | 배치 노드 소유자 ≠ 세션 소유자 → 스폰 거절 | 단위 | A39 | R17 | RN-3 |
| V3.5 | 첫 턴 전 오프라인 → 메인 + 알림 + 메인 한도. 고정 카드는 단절돼도 메인에서 다시 띄우지 않음 | 단위 | A40 | R17 | RN-3 |
| V3.6 | 관리자 모드 지시 추가 차단 없음, 관리자 턴은 기본 샌드박스, 소유자 사전 알림, 지시자 · 노드 기록, 남의 카드를 개인 노드에 새로 배치 불가 | 단위 | A41 | D3, D4, R16 | RN-3 |
| VM.1 | 메인과 다른 실제 맥(오너의 맥)에서 카드 한 장이 커밋 · PR까지 | 실측 | A42 | D1, D2, R1 | M1 |
| VM.2 | 양쪽 프로세스 트리: CLI · 빌드 자식은 맥에, 메인에는 없음(내부 MCP 서버는 메인) | 실측 | A43 | D1 | M1 |
| VM.3 | 맥을 끈 뒤 메시지 · 도구 결과 · 권한 결정 · 종료 상태를 메인 대시보드에서 조회 | 실측 | A44 | R20 | M1 |
| VM.4 | 노드 `ps eww`에 금지 키 0 | 실측 | A45 | R3, R10 | M1 |
| VD.1 | 배포 판정 (a) 카드 대조 · 중복 0 (b) 배치 없는 새 세션 2개 이상의 시작 · 결과 줄 (c) Verify 성공 | 실측 (매 배포) | A46 | R19 | 매 PR |
| VD.2 | §10 절차의 명령을 `deploy.yml` · `sync-bundle.sh` · `version-bump.sh` · `service.sh`와 대조 | 문서 (RN-0 리뷰) | A47 | R19 | RN-0 |
| V6.1 | 두 카드 중 고른 카드의 트리만 멈춤 · 재개, (pid, 시작 시각) 확인을 노드에서 | CI + 실측 | A48 | R21 | RN-6 |
| V7.1 | 알려진 diff · PR · 파일 내용 일치, 남의 것 · 루트 밖 거절 | 단위 + 실측 | A49 | R9, R21 | RN-7 |
| V8.1 | 재시작 뒤 복원 · 되감기 · 요약 fork, 미러가 불완전하면 성공으로 표시하지 않음 | 단위 + 실측 | A50 | R20, R21 | RN-8 |
| V9.1 | 허용 루트 안의 실제 체크아웃만 선택, 링크로 루트 밖에 못 나감 | 단위 + 실측 | A51 | D6 | RN-9 |
| V10.1 | 단절 전후 누락 · 중복 0 또는 명시적 실패, 버전 불일치 노드 배치 금지, 검증 실패 업데이트는 기존 버전 유지 | CI + 실측 | A52 | R11, R12 | RN-10 |

결정마다 시험(빈 칸 0 — RN-0 게이트):

| 결정 | 내용 | 시험 |
|---|---|---|
| D1 | 자르는 위치 = CLI 프로세스 | V1.1 · V1.2 · V1.3 · V1.5 · V4a.4 · VM.1 · VM.2 |
| D2 | git = 봇 토큰 helper | V4a.3 · VM.1 |
| D3 | 노드 샌드박스 기본 켬 | V4c.1 · V5.3 · V3.6 |
| D4 | 관리자 모드 지시 = 메인과 같음 | V3.6 |
| D5 | 개인 노드 한도 없음 | V3.3 |
| D6 | 작업 폴더 | V4c.1 · V4c.2 · V9.1 |
| D7 | 쓰기 경계 = 노드 사실 + 메인 판단 | V5.1 · V5.2 · V5.3 |
| R1 | 순서 · 사용자 스위치 맨 끝 | V0.1 · V4a.5 · VM.1 |
| R2 | 스위치 둘 | V1.11 · V2.6 · V4a.5 · V5.4 |
| R3 | 노드는 비신뢰 | V1.1 · V4a.1 · VM.4 |
| R4 | 상관 검사 · 1회 소비 · pass 규칙 | V4b.1 · V4b.2 |
| R5 | 메인 안 SDK MCP | V1.3 · V4b.2 |
| R6 | MCP 중계 종단 | V4b.1 · V4b.3 |
| R7 | LLM 프록시 · 턴 토큰 | V4a.2 |
| R8 | git 자격 · 발급 원장 | V2.4 · V4a.3 |
| R9 | 파일 다리 | V4b.4 · V7.1 |
| R10 | 전선 env 허용 목록 | V1.10 · V4a.1 · V4b.3 · VM.4 |
| R11 | RN-1 판정 = 실제 CLI | V1.1 · V1.2 · V1.3 · V1.4 · V1.5 · V1.6 · V1.12 · V10.1 |
| R12 | 원격 자식 · 중복 금지 · 단절 | V1.4 · V1.8 · V1.9 · V2.5 · V10.1 |
| R13 | cwd는 노드에 실재 | V1.7 |
| R14 | 골든 시험 | V1.11 |
| R15 | RN-5 전 쓰기 거절 | V4c.4 |
| R16 | 관리자 턴 | V3.6 |
| R17 | 배치 규칙 | V4a.4 · V3.1 · V3.2 · V3.4 · V3.5 |
| R18 | 등록 · 노드 수명 | V2.1 · V2.2 · V2.3 · V2.4 · V2.5 · V2.6 |
| R19 | 배포 판정 · 되돌리기 | VD.1 · VD.2 |
| R20 | 기록 무결성 한계 | V0.1 · VM.3 · V8.1 |
| R21 | 미지원 기능 명시적 끔 | V4c.3 · V6.1 · V7.1 · V8.1 |

## 10. 자기 재시작 배포와 사람용 되돌리기

이 봇은 dev 호스트에서 돈다. dev 배포는 이 봇 자신을 재시작한다(R19). 에이전트는 데몬 호스트에 설치하지 않는다 — M1 노드는 메인과
다른 맥(오너의 맥)이다.

### 10.1 매 PR의 dev 배포 (디스패처가 하는 것)

1. 머지를 확인하고, 이 턴의 다른 일을 다 끝낸다. 작업자(서브에이전트)가 돌고 있으면 배포하지 않는다.
2. 진행 원장과 이슈에 상태를 적고, dev 호스트에서 지금 진행 중인 카드 목록과 상태를 원장에 남긴다.
3. 턴의 마지막 행동으로 배포한다. 봇은 이 길만 쓴다(GitHub App에 actions 쓰기 권한이 없다 — CLAUDE.md Deployment):
   `gh api repos/2lab-ai/soma-work/dispatches -f event_type=deploy-dev -f 'client_payload[targets]=<dev 호스트 러너 라벨>'`
   (대상을 비우면 실행이 실패한다 — dev 호스트 전부로 번지지 않는다).
4. 워크플로(`.github/workflows/deploy.yml`): prepare(빌드 · `version-bump.sh` · 번들 · draft release에 올림) → deploy(서비스 stop →
   `scripts/deploy/sync-bundle.sh` → `install-target.sh`가 재기동) → **Verify**: `scripts/service.sh dev status`(프로세스가 있다) +
   `scripts/service.sh dev verify-restart --since <배포 시작 시각> --version <이 번들 버전> --timeout 180`(살아 있는 프로세스가 이 배포
   뒤에 시작했고 이 버전의 기동 줄 `bot is running! [v<버전> (<sha>)]`을 남겼다) → cleanup-bundle(draft release 삭제). Verify는 세션
   밖의 러너에서 도는 1차 외부 확인이다.
5. 재기동 뒤 판정(A46 · VD.1): (a) 원장의 카드들이 완료 · 재개 · 중단 표시 중 하나이고 중복 실행 0 (b) 배치 없는 새 세션 2개 이상 —
   로그에서 서로 다른 세션의 `STARTING QUERY`(`build-stream-options.ts:1021`) 줄과 그 턴의 `A turn result reached the renderer`
   (`claude-handler.ts:1616`) 줄 (c) Verify 성공.
6. 디스패처가 돌아오지 않으면 그 자체가 실패 신호다 → 10.2.

### 10.2 사람용 되돌리기 (봇 없이)

언제: 배포 뒤 봇이 응답하지 않는다 · Verify가 실패했다 · 새 세션이 시작되지 않는다 · 원격 기능이 메인 경로를 깨뜨렸다. 필요한 것:
저장소 쓰기 권한, (A의 `gh workflow run`은) actions 쓰기 권한, (0 · B는) dev 호스트의 셸.

**0. 원격 코드만 의심되면 스위치를 끈다 (가장 빠름, RN-2b 이후).** dev 호스트 배포 디렉터리(`/opt/soma-work/dev`)의 `config.json`에서
`remoteNodes.registration` · `remoteNodes.dispatch`를 `false`로 바꾸고 재시작한다:

```bash
./scripts/service.sh dev restart
./scripts/service.sh dev status
./scripts/service.sh dev logs stderr 100
```

꺼진 스위치는 원격 모듈을 로드하지 않으므로(R2) 원격 코드의 문제는 여기서 멈춘다. 배치 없는 경로(스포너 · 옵션) 자체가 깨졌으면
효과가 없다 → A.

**A. 머지 커밋을 되돌리고 main → dev 배포 (권장).**

```bash
git fetch origin main
git log --oneline -20 origin/main            # 제목 끝의 (#<PR>)로 문제 커밋을 찾는다
git switch -c revert/<PR> origin/main
git revert <sha>                             # 스쿼시 머지는 보통 커밋. 진짜 머지 커밋이면: git revert -m 1 <sha>
git push -u origin revert/<PR>               # revert PR을 열어 main에 머지한다 (PR 화면의 Revert 버튼도 같은 결과)
```

main에 들어간 뒤 dev 배포 — 셋 중 하나:

```bash
gh workflow run deploy --ref main -f confirm=deploy -f targets=<dev 호스트 러너 라벨>   # actions 쓰기 권한이 있는 사람
gh api repos/2lab-ai/soma-work/dispatches -f event_type=deploy-dev -f 'client_payload[targets]=<dev 호스트 러너 라벨>'
git push origin main:deploy/dev               # 대상 = repo 변수 PREVIEW_PUSH_TARGETS(비어 있으면 dev 호스트 전부 — 일괄 배포 호스트 포함)
```

확인: 그 실행의 Verify 단계가 초록이고, 10.1의 5 (b)처럼 새 세션 2개가 시작 · 종료된다.

**B. 이전 번들로 복원 (main은 그대로, 직전 버전으로).** 먼저 사실: 이전 번들 파일은 남아 있지 않다. `sync-bundle.sh`는
`deploy/protected-paths.txt`(`.env` · `config.json` · `data/` · `logs/` · `plugins/` · `secrets/` …) 밖의 최상위 항목을 지운 뒤 새 번들을
복사하고, 번들을 실은 draft release(`deploy-bundle-<run>-<attempt>`)는 실행 끝의 cleanup-bundle이 지운다. 남는 것은
`dist/previous-version.json` — 바뀌기 전 버전의 `version.json` 사본(`version` · `tag` · `commitHash`, 원래는 릴리스 노트용)이다. 같은 번들을
다시 돌린 실행이면 첫 실행이 쓴 것을 이어 둔다. 그래서 "복원" = 그 커밋을 다시 빌드해 배포하는 것이다:

```bash
# dev 호스트, 배포 디렉터리에서
node -p "const v = require('./dist/previous-version.json'); v.commitHash + ' ' + v.tag"
# 저장소에서 (deploy/dev에 force push 권한이 있는 사람)
git fetch origin
git push --force origin <commitHash>:deploy/dev    # deploy/dev push → 그 커밋을 빌드 · 배포 · Verify
```

`version-bump.sh`는 HEAD가 직전 태그의 조상이면 `isRollback: true`와 "⏪ <직전 태그>에서 <대상 태그>(으)로 롤백" 릴리스 노트를 쓴다.
대상 호스트는 `PREVIEW_PUSH_TARGETS`로 정해진다. main에는 문제 커밋이 그대로 있어 다음 배포가 다시 가져오므로 B 뒤에는 A를 한다.
그 뒤의 `git push origin main:deploy/dev`는 deploy/dev가 main보다 뒤로 갔으므로 `--force`가 필요할 수 있다.

노드 쪽: 되돌린 메인에 원격 코드가 없으면 노드 에이전트는 연결에 실패하고 백오프로 다시 시도할 뿐이다 — 노드에서 할 일은 없다. 노드의
CLI는 연결이 끊긴 순간 이미 죽었다(R12).
