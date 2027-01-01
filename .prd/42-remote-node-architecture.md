# 42 — 원격 실행 노드 아키텍처: 절단면 하나, control 하나 + 턴마다 data 하나, 메인 끝의 강제

Status: 설계 — Proposed (RN-1 실측 뒤 확정) · 작성 2026-11-30 · 기준 커밋 main `685d7224` · 이슈 #1525(RN-0) ·
스펙 = [41-remote-node-spec.md](41-remote-node-spec.md) · ssot = [remote-node/ssot.md](remote-node/ssot.md) ·
결정 기록 = [ADR 0004](../docs/adr/0004-remote-execution-node.md)

> 요약: 바뀌는 곳은 SDK의 spawn 훅 하나다. 배치가 노드면 `RemoteClaudeProcess`(SDK가 아는 `SpawnedProcess` 모양)가 노드
> 에이전트에게 CLI를 띄우게 하고, 그 입출력을 노드가 바깥으로 건 WebSocket으로 나른다 — 노드마다 상시 control 연결 하나, 턴마다
> data 연결 하나(턴에 묶인 stdio · api · mcp · rpc는 그 턴의 data 연결 위에 `ch`로, 2026-11-30 결정 자문으로 개정). 권한 훅 · 권한 프롬프트 · 메인 안 MCP는 지금처럼 메인 안에서 돌고, 메인에 닿는 통로는 메인 끝에서 정책을 다시 건다 —
> 정책이 allow했거나 사람이 승인한 호출만 (도구, 입력 다이제스트)로 기록하고, 기록 없는 `pass`는 허용이 아니다. 판정은
> `evaluateToolPolicy`의 노드 카드 케이스가 내리고 종단은 기록을 한 번만 소비하는 집행만 한다. 노드가 받는 자격은 턴 토큰과
> 세션 저장소로 좁힌 git 토큰뿐이고, git 토큰 발급 원장은 메인 재시작을 넘겨 남는다. 스위치 둘(등록 · 실행)이 단계별로 열리고,
> 사용자 배치는 맨 끝(RN-3)이다.

## 0. 미니맵

```
42 원격 실행 노드 아키텍처
├─ 1. 모듈 배치
├─ 2. 한 턴의 흐름 — 오늘 vs 원격
├─ 3. 전선 — 상시 control 하나, 턴마다 data 하나 (2026-11-30 개정)
├─ 4. 신뢰 경계와 종단 강제 — 통과 기록 · 1회 소비 · pass는 허용이 아님
├─ 5. env 허용 목록
├─ 6. 토큰과 키의 수명 — 턴 토큰 · git 토큰 · 발급 원장
├─ 7. 스위치 두 개와 단계별로 켜지는 것
├─ 8. 실패했을 때 카드
├─ 9. 시험 목록 — 결정 ↔ 시험 대응
└─ 10. 자기 재시작 배포와 사람용 되돌리기
```

결정 번호(D1–D7, R1–R21)와 인수 시나리오(A1–A53)는 [41](41-remote-node-spec.md)의 것이다. 파일 이름 중 이슈 본문에 없는 것은
"(가칭)"으로 표시했다 — 구현 PR에서 정한다.

## 1. 모듈 배치

```
메인 (soma-work 데몬)
src/agent-runtime/remote/
  remote-claude-process.ts   SpawnedProcess over WebSocket: stdin · stdout · killed · exitCode · kill · exit/error   RN-1   D1 R12
  wire-env.ts                전선 env 허용 목록 · 금지 목록 검사 (spawn 프레임 전체)                              RN-1   R10
  loopback-agent.ts          시험 전용 — 같은 기계 루프백 에이전트(실제 CLI를 띄운다)                            RN-1   R11
src/agent-runtime/claude-child-process-registry.ts   원격 자식(pid 없음, 세션 키 · turnId) 추적 · RPC 종료       RN-1   R12
src/agent-runtime/claude-code/build-stream-options.ts  배치 입력 → 노드 cwd(작업 루트 기준 상대) · plugins(포트에 경로,
                                                       노드는 해시로) · mcpServers(중계) · sandbox(노드 프로필) ·
                                                       env · 스포너 분기 (배치 없음 = 지금 그대로, 골든)          RN-4a · 4c   R13 R14
src/auth/query-env-builder.ts      원격 모드: 메인 자격 제거, 로컬 프록시 URL                                    RN-4a  R7 R10
src/claude-handler.ts              다음 턴 전 정리(killSession · waitForSessionExit)가 원격 자식에도              RN-4a  R12
src/remote-node/
  registry.ts                노드 등록부 DATA_DIR/nodes.json (atomicWriteJson)                                   RN-2b  R18
  hub.ts (가칭)              /agent/connect · /agent/channel/<id> — 서명 챌린지 · 하트비트 · 채널 토큰 · 노드 삭제 시 즉시 끊기  RN-2b  R18
  llm-proxy.ts               api 채널 종단 — 턴 토큰 · Messages만 · 모델 목록 · 메인 자격 부착                    RN-4a  R7
  git-credentials.ts         세션 저장소 토큰 발급 · 발급 원장 · 폐기                                            RN-4a  D2 R8
  turn-tokens.ts             턴 토큰 (노드, 세션, 턴) · 해시만 · 턴 종료 · 단절 · 노드 삭제 즉시 폐기             RN-4a  R7
  node-turns.ts              노드 턴 포트 — spawn마다 턴 토큰 · open-channel · api/rpc 라우팅 · 연결이 닫히면 폐기  RN-4a
  turn-channel.ts            열리는 중인 data 연결의 프레임 대기 · stdio / ch 프레임 가르기                       RN-4a  C11
  call-clearance.ts          통과 기록(정책 allow · 사람 승인) · 승인 대기 기록 · 원자적 1회 소비 · 턴 종료 시 버림 · judgeAtEndpoint  RN-4b  R4 R5
  mcp-relay.ts               mcp 채널 종단 — evaluateToolPolicy + call-clearance                                  RN-4b  R6
  sdk-mcp-gate.ts            메인 안 SDK MCP(mcp_message) 게이트 — 같은 종단 판정 · permission-prompt는 승인 대기 기록만  RN-4b  R5
  file-bridge.ts             slack-mcp 파일 다리(rpc file-read → 턴 스테이징 폴더)                                 RN-4b  R9
  workspace-host.ts          경로 사실 RPC (WorkspaceHost의 원격 구현)                                           RN-5   D7
  conversation-mirror.ts     노드 카드 대화 미러(노드별 · 바이트 그대로 · 봉인으로 증명 · 실행 중 = 미증명) — 구현 #1539  RN-8   R20 R21
src/remote-node-transcripts.ts     카드의 대화를 어디서 읽나: 메인 카드는 메인, 노드 카드는 증명된 미러만(최신 지점 포함)  RN-8   R20
src/agent-runtime/policy/tool-policy.ts   evaluateToolPolicy의 노드 카드 케이스 — 훅: pass → ask, 종단: 기록 없으면 deny     RN-4b  R4 R5
src/mcp-config-builder.ts · src/internal-mcp-server-resolver.ts   노드 카드면 중계 명령                           RN-4b  R6
src/working-directory-manager.ts · src/file-handler.ts           노드 폴더 · 업로드 전달                          RN-4c  D6
src/agent-runtime/policy/native-write-boundary.ts · devops-secret-guard.ts   노드 사실로 판정                     RN-5   D7
src/session-registry.ts            placement {nodeId, workDir} 영속 (RN-4a는 시험 하네스만, 소유자 검사는 RN-5)   RN-4a · RN-5 · RN-3  R17
packages/slack/src/pipeline/session-initializer.ts   첫 턴 전 배치 결정                                           RN-3   R17
src/user-task-queue/* · src/process-monitor/cpu-limits.ts        개인 노드 카드 한도 면제                         RN-3   D5
src/remote-node-placement.ts       사용자 배치 규칙 · 인그레스 계획(첫 턴 전 · 한도 밖 · 오프라인) · 고정 — 구현 #1535   RN-3   R16 R17 D5
src/conversation/*-routes.ts       /agent/install.sh · POST /api/agent/register · /agent/connect · 노드 목록 · 삭제  RN-2b
src/slack/commands/*               agent install (RN-2b) · agent place (RN-5) · node (RN-3 — node-handler.ts)
src/config.ts                      remoteNodes.registration (RN-2b) · remoteNodes.dispatch (RN-5)                 R2

노드 (packages/soma-agent — CLI `soma-agent`, 자체 node 동봉 번들)                                               RN-2a
  register · run(상주, LaunchAgent) · uninstall
  control 연결 · 재접속 백오프 · 하트비트 · 턴마다 data 연결 · control이 끊기면 유예 G 뒤 자기 CLI 트리 종료 · turn-ended
  CLI 버전 캐시(메인 SDK가 요구하는 정확한 버전, 체크섬) · spawn · kill · stdio 중계 · stderr 비움
  로컬 API 프록시 127.0.0.1:<포트> → api 채널 (`turn-proxy.ts`)                                                  RN-4a
  mcp-relay <relayId> (CLI가 stdio MCP로 띄움) → mcp 채널                                                        RN-4b
  git-credential (git credential helper) → rpc 채널                                                              RN-4a
  노드 프로필 구체화(플러그인 번들 · projectConfigRoot · 샌드박스) · 작업 루트 ~/soma-work/<세션>                 RN-4c
  경로 사실 답(realpath · lstat · git 루트)                                                                       RN-5
  턴 대화 미러(CLI가 stdout에 밝힌 세션의 파일을 data 연결로 · exit 전에 봉인, `turn-mirror.ts`)                 RN-8
  프로세스 샘플러 → NodeProcessSnapshot (src/process-monitor 코어를 패키지로 이동 — rules/packaging.md)            RN-6
```

- 원격 모듈(`src/agent-runtime/remote/*`, `src/remote-node/*`)은 스위치가 켜졌을 때만 지연 import한다(R2). 정적 import 그래프에
  들어가지 않으므로 CI Lean Verify의 import 그래프 증명(레이어링 · CLI 로드 순수성)과 부딪히지 않는다. 새 워크스페이스
  `packages/soma-agent`가 ImportGraph의 계층 목록에 등록돼야 하는지는 RN-2a에서 확인한다.
- 이름 메모: `placement`는 에픽 자식 폴더의 `placedDir` · `placedDirOf`(`packages/slack/src/pipeline/session-initializer.ts:500–511`)와 겹친다.
  구현 PR에서 이름을 갈라 둔다(예: `nodePlacement`).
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
          ├ mcpServers = soma 내부 stdio · 메인이 비밀을 채우는 서버 → `soma-agent mcp-relay <relayId>` (R6); 노드가 띄우는 stdio(외부 · 중계)는 모두 `sh -c 'cd / && exec …'`, 못 감싸면 노드에 안 줌 (#1564 리뷰 4라운드)
          ├ sandbox    = 노드 프로필 (쓰기 = 작업 루트, D3 — 주인 스위치는 쓰기 루트 · 네트워크 목록만 끔, 샌드박스는 켠 채; 관리자 턴은 기본 프로필, R16)
          ├ env        = 전선 허용 목록만 (R10); ANTHROPIC_BASE_URL = 노드 루프백은 에이전트가 붙임
          └ spawnClaudeCodeProcess = RemoteClaudeProcess
       └ query() — SDK는 원격인 줄 모른다
          └ control: open-channel → data: spawn {turnId, cliVersion, args, cwd, env} (턴 토큰은 RN-4a)
             └ 노드: CLI 버전 확인(없으면 받고 체크섬) → 폴더 준비 → CLI 실행, stdio를 채널에
                ├ stdout(stream-json) → 메인 SDK → 지금의 스트림 처리 · Slack · 대시보드 (변경 없음)
                ├ 도구 호출 → hook_callback → 메인 policyHook → evaluateToolPolicy(노드 카드: pass → ask) · allow면 통과 기록 (R4)
                ├ ask → permission-prompt(mcp_message) → 승인 대기 기록 있을 때만 Slack UI → 승인 = 통과 기록 (R5)
                ├ LLM 호출 → 루프백 프록시 → api 채널 → 메인이 턴 토큰 확인 후 자격 붙여 전달 (R7)
                ├ 중계 shim → mcp 채널 → 메인 종단(evaluateToolPolicy 판정을 집행 · 기록 1회 소비) → 실제 MCP 서버(메인) (R4 · R6)
                ├ git push → credential helper → rpc → 메인이 세션 저장소 토큰 발급 · 원장 (R8)
                └ Write · Edit → (RN-4a부터 RN-5 전) 훅 거절 / (RN-5, #1534) 경로 사실 rpc → 메인 쓰기 경계 · 비밀 경로 (R15 · D7)
 중단 → SDK abort → RemoteClaudeProcess.kill → data: kill → 노드가 CLI 트리 종료 → exit 한 번
 턴 종료 → 턴 토큰 폐기 · 기록 버림 · git 토큰 폐기
```

메인 쪽 대화 스트림 처리 · Slack 게시 · 권한 UI는 바뀌지 않는다. 바뀌는 것은 "같은 디스크"를 가정한 주변부이고 41 §2.2의 이음새
여섯으로 모인다.

## 3. 전선 — 상시 control 하나, 턴마다 data 하나

> **개정 2026-11-30** (결정 자문, trinity 만장일치 채택 — 조건 C1–C11): 처음의 "연결 하나에 채널 다섯"을 "노드마다 상시 control
> 연결 하나 + 턴마다 data 연결 하나"로 바꿨다. 턴에 묶인 채널(stdio · api · mcp · rpc)은 그 턴의 data 연결 위에서 프레임의 `ch`로
> 가르고, 노드 단위 프레임은 control에 싣는다. 채널마다 연결을 만들지 않는다(C11). 이 개정은 RN-2a(#1544)에 실려 RN-2b보다 먼저
> main에 들어간다(C1).

노드는 바깥으로만 건다(들어오는 포트 없음).

- **control** `wss://<대시보드 주소>/agent/connect` — 노드마다 하나, 상시. 첫 프레임은 메인의 `challenge`, 노드는 등록한 Ed25519
  키로 `nodeId|nonce|ts`에 서명한 `auth`(R18, 시계 오차 ±60 s — `AUTH_MAX_CLOCK_SKEW_MS`)와 `hello`로 답한다. 생존은 `ping`/`pong`.
  메인은 수락하지 않은 노드에 `challenge` · `bye` 말고 보내지 않으므로, hello 뒤 첫 프레임이 수락 신호다. 끊기면 노드는 1 s → 60 s
  지터 백오프로 다시 건다. 받아들여졌던 연결이 끊긴 뒤 첫 10분은 0.25–0.5 s마다 건다(메인이 대답하고 거절하면 물러난다) — 대개 메인의 재기동이고, 그 재기동이
  끊은 턴의 재개가 웹 서버가 뜨고 1–2초 뒤에 시작한다(에이전트 0.7.1).
- **data** `wss://<대시보드 주소>/agent/channel/<channelId>` — 턴마다 하나. 메인이 control로 `open-channel`을 보내면 노드가 연다. 그
  위에서 RN-1 프레임(`spawn` · `stdin` · `stdin-end` · `stdout` · `stderr` · `kill` · `flow` · `exit` · `error`)이 CLI 하나를 나른다.
  `exit`의 `cleared`는 노드가 CLI 세션 전체가 사라졌음을 확인했다는 뜻이고, 메인은 그 확인 전까지 세션을 붙들어 둔다(RN-1).
  `ch`(api · mcp · rpc)는 그 채널을 처음 여는 PR(RN-4a · 4b · 5 …)이 같은 소켓에 더한다 — RN-4a가 `api`(`request` · `response` ·
  `body` · `end` · `abort`, 교환마다 노드가 정한 `id`)와 `rpc`(`call` · `result` · `fail`, 메서드 `git-credential`)를 더했다
  (`packages/remote-node/src/frames.ts`, 엄격 디코딩: 경로는 `/`로 시작하는 경로만 · 헤더 100개 · 줄바꿈 없음). RN-4b(#1532)가 `mcp`
  (`request {id, relayId, token, message}` · `response {id, message?}`, JSON-RPC 메시지 하나 4 MiB까지)와 메인 → 노드 `rpc` `file-read`
  (`{path, offset, length}` → `{size, data(base64, 조각 64 KiB), eof}`)를 더했다. RN-4c(#1533)가 `spawn`의 `cwd`를 **노드 작업
  루트 기준 상대 경로**로 바꾸고(노드가 루트에 붙이고 실제 경로가 루트 아래인 폴더만 받는다 — 메인과 노드의 HOME 문자열이 같아도
  메인 경로 검사가 거절하지 않게, #1545 a · b) `spawn.profile {plugins: [번들 해시], uploads: [{id, path, size}]}`과 노드 → 메인
  `rpc` `profile-read`(`{kind: plugin | plugin-index | upload, id, offset, length}` → `{size, data, eof}`, 그 턴이 받은 것만)를 더했다.
  `plugin-index`(에이전트 0.7.0부터)는 묶음의 파일 목록과 파일마다의 SHA-256이다 — 노드는 자기가 가진 가장 새 묶음 20개에 이미 있는 파일을 거기서 가져오고 없는 것만 받는다. 목록을 모르는 옛 메인에서는 묶음을 통째로 받고 그 이유를 로그에 남긴다.
  RN-5(#1534)가 메인 → 노드 `rpc` `path-facts`를 더했다: `{p0…p28: 절대 경로, git?: 폴더, home?: 1, agent?: 1}` →
  같은 키에 경로마다 `{lstat, stat, link?, real, realLoose}`(각각 값 또는 `{error: 코드}`) · `git` `{repository: yes | no |
  unknown, …}` · `home`(그 턴의 CLI가 `~`로 쓰는 HOME) · `agent` `{home: [설정 철자, 실제 경로], reachable: [턴이 읽는 폴더]}`(리뷰
  1라운드 — 에이전트 홈과 그 안에서 턴이 읽어야 하는 폴더: 플러그인 사본 · CLI 폴더 · git helper. 노드가 자기 배치를 말한다). 노드는
  사실만 답하고(`packages/remote-node/src/path-facts.ts`가 두 쪽의 모양, 노드 `packages/soma-agent/src/path-facts.ts`), 판단은 메인의
  쓰기 경계 · 비밀 경로 검사가 한다(§4). 물은 것 하나라도 빠지거나 모양이 다르거나 묻지 않은 것이 오면 불완전 = 거절.
  RN-8(#1539)이 노드 카드의 대화 미러를 더했다: 메인 → 노드 `spawn.mirror {held: [{file, size, sha256}]}`(메인이 가진 그 세션
  파일 — 에이전트 0.3.0부터에게만, 그 전 에이전트는 이 필드가 있는 spawn을 거절하므로 보내지 않고 그 세션은 미증명으로 둔다)와
  노드 → 메인 `ch: 'mirror'`(`piece {file, offset, data}` · `reset {file}` · `seal {files: [{file, size, sha256}]}` · `lost
  {reason}`). 파일은 CLI가 자기 것으로 밝힌 세션 — stdout 줄을 JSON으로 읽어 CLI 자신의 `system` · `result` 기록 최상위
  `session_id`만(모델 · 도구가 쓴 중첩 키는 아님, #1627 리뷰 1라운드 N1) — 과 메인이 가진 세션(`held`, CLI가 fork해도 봉인한다)의
  `<id>.jsonl`과 `<id>/subagents/*.jsonl · *.meta.json`뿐이고, 카드 자신의 프로젝트 폴더(`projects/<이름>`, 이름은 CLI가 카드
  폴더에 붙이는 것 — 글자 · 숫자 아닌 것은 `-`, 200자 넘으면 잘라 해시)에서만 읽는다. 링크 아님, 가는 길의 폴더는 처음 본
  (dev, ino) 그대로여야 하고(열기 전후 확인, N4), "없음"(ENOENT · ENOTDIR) 말고 읽기 오류는 모두 `lost`(부분 봉인 없음, N2). 노드는 쓰인 바이트를 순서대로 보내고(조각은 프레임 하나 —
  64 KiB, 연결 송신 적체 1 MiB 미만일 때만, 파일 · 턴 상한), 메인이 가진 앞부분이 자기 파일과 바이트 그대로 같으면 그 뒤부터, 아니면
  `reset` 뒤 0부터. CLI가 끝나면 남은 것을 보내고 `exit` 전에 `seal`(지금 파일 전부의 크기 · SHA-256) 또는 `lost`. 메인은
  `DATA_DIR/remote-nodes/mirror/<nodeId>/`에 CLI 설정 폴더 모양으로 두고, 그 턴이 봉인했고 가진 바이트가 봉인한 것과 같을 때만
  그 세션을 완전(증명됨)으로 적는다 — 턴이 도는 중(spawn이 나가기 전에 디스크에 `running`), 봉인 없는 끝(단절 · 재시작), 순서가
  어긋난 조각, 불일치, 미러하지 않는 에이전트는 미증명. 판정은 턴 · 노드마다(그 세션에서 나중에 시작한 턴이 있으면 앞 턴은 손대지
  않음)이고 control `turn-ended`로 하지 않는다(봉인보다 먼저 올 수 있다). 세션은 한 번에 한 턴이 쥔다 — 다른 살아 있는 턴이나 더
  새 턴이 쥔 세션은 받지 않고(N1 — 순서는 쥔 턴이 끝난 뒤에도 남는다, R2), 재개하는 턴은 앞 턴의 판정을 기다려 사본을 기록대로 자른 뒤
  `running`을 쓰고 나서야 spawn에 `held`를 싣는다(N3) — 이 모두를 20 s 안에 못 하면 그 spawn은 이유와 함께 실패한다(넘겨받지
  않음, R2). 세션의 봉인은 그 세션의 `<id>.jsonl`을 이름에 넣어야 한다 — 아니면 증명도 삭제도 없다(노드는 그런 세션을 `lost`로, R2). 세션의 쓰기 · 자르기 · 정리 · 판정은 한 줄에서 주인을 확인하며 돌고, 사본은 실제 폴더 아래에
  `O_NOFOLLOW`로만 쓰고, 자르기 · 지우기 · 확인도 같은 실제 폴더 규칙으로만 한다(N4, R2). 증명은 이 프로세스에서 확인한 것만 읽는다 — 기록이 말하는 파일마다 크기 · SHA-256(스트림, 기록당
  한 번), 다른 파일 없음 — 그래서 재시작 뒤에는 바이트가 그대로일 때만 증명이 남는다(N5, 기동 때 최근 하루치를 미리 확인 — 예산이
  다하면 파일 한가운데서도 멈추고 남은 것은 확인 안 된 채로 둔다, R2).
  비용 · 사용량 읽기는 읽는 세션마다 따로 증명하고, 증명된 크기 너머를 읽지 않으며, 사본이 처음부터 다시 쓰이면(`start`가
  바뀜) 읽은 것을 버린다(N6 — 읽는 동안 바뀌어도 그 읽기를 버리고, 서브에이전트 메타 캐시도 `start`로 가른다, R2). 두 스위치가 켜졌는데 미러가 뜨지 못하면 노드 카드는 읽지 않는다(N9). RN-8b(#1626)가 대화를 읽는 기능을 한 곳(`cardTranscriptAccess`)에 모았다: 되감기 · 복원 · 요약 fork는 증명된 사본만(비동기 증명 — 재시작 뒤에도), 증명 안 됨은 미러의 이유로 거절. 되감기는 다음 노드 턴의 `--resume-session-at`, 요약 fork는 증명된 바이트를 질의마다 따로 만든 CLI 설정 폴더에 복사해 메인에서, 빈 텍스트 블록 수리는 메인 LLM 프록시가 요청에서 — 전선 · 노드 변경 없음. SDK `sessionStore`(alpha)는 쓰지 않는다: 0.3.321의
  부모 쪽 배처는 `transcript_mirror` 프레임의 파일 경로를 부모의 `CLAUDE_CONFIG_DIR` 기준으로 풀어 커스텀 스포너의 CLI 설정 폴더가
  다르면 버리고(노드의 것은 전선에 없다), `resume`이면 저장소를 읽어 메인의 임시 폴더를 CLI의 `CLAUDE_CONFIG_DIR`로 준다.
  RN-9(#1540)가 턴 없이 묻는 control `path-facts {id, query}` → `path-facts-answer {id, answer}` | `path-facts-failed {id, reason}`
  (RN-5의 질의 · 답 모양을 JSON 글로, 8경로까지 — 허용 루트를 더할 때와 카드의 체크아웃을 고를 때)와 spawn의 `checkout {root, cardFolder}`
  (그때 `cwd`는 고른 체크아웃의 절대 노드 경로 — 작업 루트 밖이라 상대로 보낼 수 없다; 카드 폴더는 작업 루트 기준 상대, 업로드 자리)를 더했다.
  둘 다 에이전트 0.4.0부터만 보낸다(`agentAtLeast(…, NODE_CHECKOUT_AGENT_VERSION)`). RN-7의 `read` 질의도 체크아웃 카드면
  `checkout {root, path}`를 지닌다 — 읽는 폴더가 그 체크아웃이고(`dir` · `path`는 그 기준), 노드는 읽기마다 스폰과 같은 확인
  (`checkNodeCheckout`)을 통과한 체크아웃만 읽는다; 이 필드도 0.4.0부터에게만.
  RN-10a(#1675)는 에이전트 자동 갱신 control `update {version, sha256, size}` → `update-deferred {version}` | `updating {version}`
  | `update-failed {version, reason}`(고정 코드 `UPDATE_FAILURE_REASONS`)를 더했다 — 에이전트 0.5.0(`NODE_UPDATE_AGENT_VERSION`)부터만
  보내고, 노드는 턴이 살아 있으면 미루며, 받은 바이트의 크기 · sha256을 프레임과 맞춘 뒤에만 제자리에 둔다(V10.1 검증 실패 업데이트는
  기존 버전 유지). 새 번들이 `hello`에 닿지 못하면 노드가 이전 번들로 되돌리고 `boot-failed`를 한 번 알린다.
  RN-10b(#1676)가 재접속 이어 붙이기를 더했다: 에이전트 0.6.0(`NODE_RESUME_AGENT_VERSION`)부터 `open-channel`에 `resume`(턴 비밀)이
  실리면 그 턴의 data 연결은 재개 가능한 턴 링크(`packages/remote-node/src/turn-link.ts`)를 나른다 — 연결 위 메시지는 `{"seq":N, …프레임}`
  (방향별 일련번호, 턴 전체에 걸쳐) · `{"type":"resume","lastSeenSeq":N}`(새 연결마다 양쪽이 먼저) · `{"type":"ack","seq":N}`(64프레임 ·
  256 KiB · 200 ms마다) · `{"type":"end","seq":N,"reason":…}`(채널의 끝, 순서 안에서) · `{"type":"skip","seq":N}`(보낸 쪽이 물린 프레임 —
  포기한 LLM 교환 · 시한이 지난 호출, 순서 자리만 지키고 아무것도 돌리지 않음, 리뷰 1라운드 #1679). 받는 쪽은 마지막 + 1만 받고 그 이하는 버린다(다시
  보낸 프레임이 두 번 돌지 않음); 보내는 쪽은 ack 전까지 보관(65 536프레임 · 32 MiB — 넘으면 턴 실패). `end` 없이 닫힌 연결은 끊김:
  채널은 열린 채 창 120 s(`RESUME_WINDOW_MS`)를 기다린다. 다시 붙이기는 control `resume-turn` → `resume-channel`(새 1회용 토큰) | `resume-refused`.

control 프레임 — `packages/remote-node/src/control-frames.ts`가 만드는 표이고, 시험(`control-frames.doc.test.ts`)이 이 표를 글자
단위로 맞춘다(C1):

<!-- control-frames:begin -->
| 프레임 | 보내는 쪽 | 필드 (`type` 말고) |
|---|---|---|
| `challenge` | 메인 → 노드 | `nonce` |
| `auth` | 노드 → 메인 | `nodeId` · `nonce` · `ts` · `sig` |
| `hello` | 노드 → 메인 | `agentVersion` · `os` · `arch` · `cores` · `memBytes` · `workRoot` · `cliVersions` · `liveTurns` |
| `ping` | 양쪽 | — |
| `pong` | 양쪽 | — |
| `open-channel` | 메인 → 노드 | `channelId` · `token` · `sdkVersion` · `cliVersion` · `sessionKey` · `turnId` · `resume`(선택) · `waitMs`(선택) |
| `revoked` | 메인 → 노드 | — |
| `bye` | 양쪽 | `reason` |
| `turn-ended` | 노드 → 메인 | `sessionKey` · `turnId` · `cleared` |
| `turn-ended-ack` | 메인 → 노드 | `sessionKey` · `turnId` · `cleared` |
| `read` | 메인 → 노드 | `id` · `query` |
| `read-next` | 메인 → 노드 | `id` · `offset` |
| `read-piece` | 노드 → 메인 | `id` · `size` · `offset` · `data` |
| `read-failed` | 노드 → 메인 | `id` · `reason` |
| `path-facts` | 메인 → 노드 | `id` · `query` |
| `path-facts-answer` | 노드 → 메인 | `id` · `answer` |
| `path-facts-failed` | 노드 → 메인 | `id` · `reason` |
| `update` | 메인 → 노드 | `version` · `sha256` · `size` |
| `update-deferred` | 노드 → 메인 | `version` |
| `updating` | 노드 → 메인 | `version` |
| `update-failed` | 노드 → 메인 | `version` · `reason` |
| `resume-turn` | 노드 → 메인 | `sessionKey` · `turnId` · `resume` |
| `resume-channel` | 메인 → 노드 | `sessionKey` · `turnId` · `channelId` · `token` |
| `resume-refused` | 메인 → 노드 | `sessionKey` · `turnId` · `reason` |
| `channel-unwanted` | 메인 → 노드 | `channelId` |
| `time-probe` | 메인 → 노드 | `id` |
| `time` | 노드 → 메인 | `id` · `ts` |
<!-- control-frames:end -->

- `hello.liveTurns`: 노드가 아직 CLI 세션이 다 끝났다고 확인하지 못한 턴(`{sessionKey, turnId}`, 최대 256) — 돌고 있는 턴과,
  끝났지만 확인 못 한 턴. 재접속 뒤 메인이 붙들고 있는 턴과 대조한다.
- `open-channel`: 그 턴의 `sessionKey` · `turnId`, 노드가 쓸 SDK · CLI 버전, 1회용 채널 토큰. `waitMs`(에이전트 0.7.1부터만 보낸다, #1768):
  노드가 그 토큰을 쥔 채 같은 세션의 앞 턴을 기다려도 되는 시간 — 토큰의 수명보다 조금 짧다.
- `turn-ended {sessionKey, turnId, cleared}`: 노드는 **모든 턴의 최종 결과**를 control로 보낸다(멱등) — data 연결이 어떻게 닫혔는지는
  증거가 아니다(메인이 먼저 깨끗한 close를 시작하면 그 채널은 뒤에 온 `exit`를 받지 않는다). CLI 세션이 나중에야 비었다고 확인되면
  그것도 보낸다. `cleared`는 노드가 그 턴에 한 번 정한 답이고, data의 `exit` · 노드의 기록 · `turn-ended`가 같은 값을 싣는다. 노드는
  결과를 CLI 기록을 지우기 **전에** 디스크(`run/ended-*.json`)에 남기고, 메인의 `turn-ended-ack`(같은 `sessionKey` · `turnId` ·
  `cleared`)를 받을 때만 지운다 — 수락된 auth마다(에이전트가 다시 떠도) 다시 보낸다.
- 메인은 한 턴의 끝을 여러 번 받을 수 있다(data의 `exit`과 control의 `turn-ended`, 재접속 뒤 재전송) — 중복은 무시하고(멱등), 보류
  해제는 `cleared: true`를 처음 본 때 한 번이다. 순서도 무관하다: `turn-ended{cleared:true}`가 그 턴의 data 연결이 끝나기 전에 와도
  반영한다(그 턴은 보류하지 않음). 받은 `turn-ended`마다 `turn-ended-ack`로 답한다.
- `revoked`: 노드가 메인에서 지워졌다(또는 모르는 노드). `bye`: 의도한 종료(인증 거절 · 종료).
- `read {id, query}` · `read-next {id, offset}` → `read-piece {id, size, offset, data}` · `read-failed {id, reason}` (RN-7, #1538 —
  구현): 노드 카드 폴더 읽기. 턴이 없어도(턴이 끝난 뒤 변경점 탭을 열 때) control로 간다. 질의(`packages/remote-node/src/node-reads.ts`)는
  카드 폴더를 작업 루트 기준 상대 경로로, 그 안의 것은 폴더 기준 상대 경로로만 싣는다(메인 경로 없음): `checkout-dirs` · `checkout-read`
  (공유 체크아웃 리더를 노드가 자기 디스크에서) · `checkouts`(PR 연결이 묻는 작업 브랜치, 스캔이 다 읽었는지 `complete`) · `contains` · `file`. 묻기 전에 메인이
  판단한다(D7): 등록된 노드, 카드 주인 = 노드 주인, 폴더가 루트 바로 아래가 아닌 안쪽, 묻는 체크아웃 · 파일이 폴더 안. 노드는 사실만 —
  폴더의 모든 단계가 링크 아닌 폴더, git은 그 폴더 안이라 판정된 체크아웃에서만, 파일은 연 작업 루트에서 한 단계씩(링크 안 따름 · 이름
  하나뿐인 일반 파일 · 요청한 크기까지). 답은 64 KiB 조각으로, 한 조각이 넘으면 메인이 읽는 동안만 쥔다(최대 8개, 마지막 조각 뒤 60 s).
  첫 조각 60 s · 다음 조각 15 s 안에 안 오거나, 순서 · 크기가 어긋나거나, 상한을 넘거나, control이 끊기면 그 읽기는 실패(부분 답을
  전부로 받지 않음). 노드가 오프라인이면 보내기 전에 "노드 오프라인". `hello.agentVersion`이 `NODE_READS_AGENT_VERSION`(0.2.0,
  `control-frames.ts`, `agentAtLeast` — 프리릴리스는 그 버전 미만) 미만인 에이전트에는 보내지 않는다 — 그 전 에이전트는 `read`를 프로토콜 오류로 보고 control을 끊어 그 노드의 턴이
  모두 끝난다(리뷰 R1 #1611). hello 모양은 그대로라 옛 메인 ↔ 새 에이전트, 새 메인 ↔ 옛 에이전트 모두 디코드된다. 등록부 행이 마지막
  hello의 `agentVersion`을 지녀, 오프라인 노드도 읽기 없이 지원 여부를 말한다(리뷰 R2 G4). 노드 카드의 GitHub 조회는 배치가 `repo`를 지닐
  때만 그 저장소로 좁힌다(G2 · R3 H1). 한 노드에 동시에 나가는 `read`는 허브가 노드별로 4개까지(R3 H3, 노드는 답 8개를 쥔다).

채널 토큰 (C2 · C3 · C4):

| 항목 | 규칙 | 누가 |
|---|---|---|
| 발급 | 서명 인증된 control에서만, `open-channel`로 | RN-2b |
| 묶임 | (nodeId, control 연결 세대, sessionKey, turnId, channelId). 1회용 · 원자적 소비(동시 사용은 하나만 성공). 만료 · 재사용 · 묶임 불일치 · 이전 세대 거절 | RN-2b |
| 수명(TTL) | 30 s. 그 노드에서 돈 카드의 새 턴에 준 것은, 앞 턴을 기다리는 에이전트(0.7.1)면 10분 10초(#1768) — 멈춤과 control 종료는 바로 무효 | RN-2b |
| 전달 | data 연결 업그레이드의 `Authorization: Bearer <token>` 헤더로만 — URL · 로그 · 파일에 값 없음. 메인은 해시만 보관 | 노드(RN-2a, 시험 C2) · RN-2b |
| 수락 | 그 순간 발급한 노드의 같은 세대 control이 살아 있을 때만(C3) | RN-2b |
| CLI 다운로드와 TTL | 노드가 data 연결을 먼저 열어 토큰을 바로 쓰고 CLI는 그 뒤 확보한다(최대 10 분). 같은 세션의 앞 턴이 그 노드에서 아직 끝나지 않았으면 그것을 기다린 뒤에 연다(`open-channel.waitMs`와 10분 중 짧은 쪽까지 — `waitMs`가 없는 메인에는 바로 열고 CLI를 확보한 뒤 그 연결 뒤에서 기다린다; 넘으면 열지 않는다; 다른 이유로 열지 않으면 바로 `turn-ended`; 어느 쪽이든 그 노드에서 돈 카드면 메인의 그 턴이 새 turnId로 스스로 다시 묻고 — 세 번까지, 노드가 꺼져 있으면 모두 합쳐 한 시간까지 기다린다 — 끝내 못 하면 아무것도 돌지 않았다고 알린다; 돈 적 없는 카드의 요청은 줄이 메인으로 넘긴다(V3.4); 그사이 멈춘 턴은 메인에서 바로 끝나 아무것도 나가지 않는다, 에이전트 0.7.1, #1768). 그동안 메인이 보낸 프레임은 순서대로 기다린다 — 받은 메시지 바이트 합 16 MiB · 1024개까지, 두 번째 `spawn`은 쌓기 전에 거절. 그 사이 data가 닫히거나 control이 끊기면 기다린 프레임은 버리고 CLI를 시작하지 않는다. 노드는 data 연결을 열기 **전에** 그 턴(sessionKey · turnId · `preparing`)을 디스크에 남긴다 — 남기지 못하면 data 연결을 열지 않는다(토큰 미사용). CLI 확보 중 에이전트가 죽으면 다음 에이전트가 기동 때 그 턴을 `turn-ended {cleared: true}`로 보낸다(CLI는 실행된 적 없음, ack까지 재전송) — C4, 노드 시험 C4 · `agent.waiting.test.ts` · `cli.test.ts` 'killed while it fetched' | 노드(RN-2a) |
| 다른 검사 | 턴 토큰(R7) · git 토큰(R8) 검사를 대신하지 않는다 | — |

끊김과 폐기 (C5 · C6 · C7):

| 상황 | 노드 | 메인 |
|---|---|---|
| control 단절 | RN-10b: 재개 가능한 턴(0.6.0, `open-channel.resume`)은 CLI를 창 120 s 동안 계속 돌리고 그 링크를 떼며, 다음으로 수락된 control에서 `resume-turn`으로 다시 붙인다(창이 지나거나 `resume-refused`면 그 턴 종료 → `turn-ended`). 그 밖의 턴: CLI가 돌던 턴은 유예 G = 10 s(`CONTROL_LOSS_GRACE_MS`) 뒤 전부 종료, CLI를 아직 시작하지 않은 턴은 그 data 연결을 바로 닫고 spawn을 받지 않는다. 재접속은 턴을 살리지 않는다(RN-10은 새 토큰으로 연결 단위 재설계). 재접속 `hello.liveTurns`로 남은 턴을 알린다 | G 안에 그 노드의 턴을 실패 처리. 이전 세대의 미사용 토큰 · 진행 중 권한 즉시 무효. 기존 data 연결은 새 작업을 받지 않는다 |
| data만 단절 | RN-10b: 재개 가능한 턴은 살아 있는 control로 곧바로 `resume-turn` — 다시 붙으면 잃은 것 없이 이어진다. 그 밖의 턴: 그 턴만 끝난다: CLI 트리 종료 뒤 control로 `turn-ended {cleared}`, `turn-ended-ack`까지 재전송 | `cleared: true` 확인 전 같은 세션의 새 턴 금지. 확인 유실은 재접속 hello의 `liveTurns` + 미전송 `turn-ended` 재전송으로 대조 |
| 폐기(`revoked`) | 유예 없음 — 모든 CLI 세션 즉시 종료, 자격 삭제, 종료 코드 3 | control과 그 노드의 모든 data 연결을 즉시 닫고 미사용 토큰 무효 |

상한 (C8, 숫자 — 넘으면 새 연결 · `open-channel`을 명시적으로 거절하고 도는 턴은 그대로): 노드당 활성 data 연결 32 · 대기 handshake
8 · 미소비 토큰 32(활성 data 연결과 같다 — 노드는 같은 세션의 앞 턴이 끝난 뒤에야 data 연결을 걸어 그동안 토큰이 남는다, #1768; RN-10b 재부착 토큰은 세지 않음 — 재개 가능한 턴마다 하나) · 끝이 확인 안 된 턴 256(`hello.liveTurns` 최대와 같음, 밀어내지 않음) · 세션당 끝이 확인 안 된 턴 4(넘으면 그 세션의 새 `open-channel` 거절 — 세션은 한 번에 한 턴이니 턴 경계의 여유분; 메인 자식 레지스트리가 종료보다 먼저 온 확인을 개수로 버리지 않고 간직하는 상한이 이것) (메인, RN-2b) · handshake 15 s (양쪽) · 받는 프레임 data 16 MiB · control 512 KiB (`maxPayload`) · 연결당 송신 적체
8 MiB, 60 s 넘게 이어지면 그 턴 실패(노드 실행기 `DEFAULT_BACKLOG_HIGH_BYTES` · `DEFAULT_BACKLOG_TIMEOUT_MS`) · CLI를 받는 동안 기다리는
프레임 16 MiB(받은 메시지 바이트) · 1024개. D5(개인 노드 무제한)는 정책 한도가 없다는 뜻이지 자원 상한이 없다는 뜻이 아니다.

역압 (C9): 연결별 역압이다 — 처음의 "채널별 크레딧 창"은 폐기. 한 턴의 stdout이 막히면 그 턴의 연결만 멈춘다. 노드 시험(`agent.turns
.test.ts` C9): 메인이 턴 A의 24 MiB stdout을 읽지 않는 동안 control ping < 1 s, 다른 턴 B < 5 s (owner-mac 측정 ping 0.2 ms · 턴 B
1.0–1.8 s), 다시 읽으면 A는 바이트를 모두 받고 정상 종료. 턴 안의 채널 간 막힘은 남는다 — api · mcp · rpc를 더하는 PR이 같은 턴의
stdout 적체 중 그 채널 응답 시간 한도를 시험한다.

| 채널(`ch`) | 연결 | 방향 | 실어 나르는 것 | 메인 끝의 검사 | 생기는 PR |
|---|---|---|---|---|---|
| (control) | control | 양쪽 | 위 표 — 인증 · hello · 생존 · 턴 열기 · 턴 끝 알림 · 폐기. 턴 시작 전에 필요한 노드 단위 RPC도 여기에(C11) | 서명 · 그 노드에 배정된 세션의 턴만 | RN-2a · 2b |
| `stdio` | 그 턴의 data | 턴마다 | spawn · CLI stdin(메인 → 노드) · stdout · stderr(노드 → 메인, 항상 비움) · kill · exit | spawn 프레임 전체의 금지 키 · 값 · 경로(R10) · 순서 보장 · 연결별 역압 | RN-1 |
| `api` | 그 턴의 data | 노드 → 메인 | 루프백 프록시가 받은 LLM 요청 · 응답 스트림(SSE) | 턴 토큰(노드 · 세션 · 턴) · `/v1/messages`(· `count_tokens`)만 · 모델 목록 · 테넌트 고정 · 메인 자격 부착 (R7) | RN-4a — 구현(#1531) |
| `mcp` | 그 턴의 data | 노드 → 메인 | 중계 shim의 JSON-RPC(`tools/list` · `tools/call` …) | 턴 토큰 · 그 턴의 relay id만 · 턴이 살아 있을 때만 · `tools/list` 필터(정책이 deny하지 않는 도구) · `tools/call`마다 §4.1 (R4 · R6) | RN-4b — 구현(#1532), C9: 실제 WebSocket data 연결에서 10 MiB stdout 미판독 중 `tools/call` 응답 < 5 s(측정 52–78 ms) |
| `mirror` | 그 턴의 data | 노드 → 메인 | CLI가 쓰는 그 카드의 세션 파일 바이트 · `exit` 전 봉인(RN-8, 구현 #1539) | 메인이 가진 것과 이어지는 순서만 · 파일 이름은 세션 파일뿐 · 노드별 폴더 · 봉인과 바이트가 같을 때만 증명 — 아니면 읽지 않음 · 메인은 0.3.0 이상 에이전트에만 묻는다(`agentAtLeast(…, NODE_MIRROR_AGENT_VERSION)`) | RN-8 |
| `rpc` | 그 턴의 data | 양쪽 요청 · 답 | 경로 사실(RN-5 — 구현 #1534, `path-facts`) · git 자격 요청(RN-4a) · 파일 다리(RN-4b) · 프로세스 제어(RN-6) — 대화 다시 쓰기 · fork는 없다(RN-8b: 메인에서 증명된 미러로, 41 A50 결정) — git 읽기 · 파일 보기(RN-7)는 턴이 없어도 되어야 해서 control `read`로 갔다(§3, #1538) | 시간 초과 · 불완전 응답 = 거절 · 세션 폴더 안만 · 소유자 · 어드민만(보기) | RN-4a 이후 (`git-credential` 구현 #1531, `file-read` 구현 #1532, `path-facts` 구현 #1534, `processes` · `process-control` 구현 #1537) |

대가 (C10): 연결 수 = 턴 수 + 1 · 턴마다 연결 수립 지연(TLS 한 번) · control은 모든 턴의 단일 실패 지점(끊기면 G 뒤 모든 턴 종료) ·
턴 안의 채널 간 막힘. 범위 (C11): RN-2b는 stdio까지. api · mcp · rpc는 그 채널이 생기는 PR에서 같은 data 소켓에 `ch`로.

연결 규칙: 노드는 자기 노드에 배정된 세션의 턴만 열 수 있고, 메인의 다른 API 표면은 없다. 결정 기록:
[ADR 0004](../docs/adr/0004-remote-execution-node.md) §2.

## 4. 신뢰 경계와 종단 강제

노드는 믿지 않는 기계다(R3). 노드 CLI의 훅과 권한 프롬프트는 협조하는 CLI에서만 통한다 — 메인을 지키는 것은 메인 끝뿐이다.

| 통로 | 노드가 할 수 있는 위조 | 메인 끝의 강제 | 결정 |
|---|---|---|---|
| 네이티브 도구(Bash · Write · Edit · Read) | 무엇이든 — 소유자 기계 안에서 | 메인에 효과가 없으므로 강제 대상이 아니다. 협조하는 CLI에는 훅이 걸린다(RN-5 전 쓰기 거절, RN-5(#1534)부터 노드의 경로 사실로 메인 쓰기 경계 · 비밀 경로가 판단 — 루트 = 노드의 카드 폴더, 어드민 · 샌드박스 꺼짐에도, 상대 경로는 카드 폴더에서 — 판정 뒤 바꿔친 링크는 노드 CLI가 쓰는 순간 막음(`blockWritesOutsideWorkingDirectories`, #1564 봇 리뷰 @ 83fb8c7d). 노드 에이전트 홈(키 · 설정)은 모든 노드 턴에 닫힘 — 1b, 어드민 포함, 샌드박스와 무관; 턴이 읽는 폴더(플러그인 사본 · CLI · git helper)만 읽기 허용. OS 층: 노드가 턴의 프로젝트 설정에 그 홈의 `denyRead` + 예외 `allowRead`, 메인이 노드 홈의 로그인 파일(`~/` 자격 경로 — 메인 호스트와 같게, D4)을 `denyRead` · deny 규칙으로 — 주인의 sandbox-off 턴에도(리뷰 2라운드 #1564: 샌드박스는 켠 채 쓰기 루트 · 네트워크 목록만 끔 — 아래 D3 대가). Bash의 경로 단어는 노드 카드에서 모두 링크까지 묻는다(메인 호스트의 64단어 한도 없음, 232 넘으면 통째 거절), 펼칠 수 없는 중괄호 패턴도 통째 거절; `/` 없는 단일 이름도 카드 폴더의 항목으로 묻는다 — 옵션은 명령 이름 바로 뒤의 `-` 단어뿐이고 리다이렉션 대상 · `--` 뒤 · 피연산자나 다른 옵션 뒤 · `=` 값은 `-`로 시작해도 묻는다, 리뷰 4라운드) | R3 · R15 · D7 · D4 |
| 훅 콜백(`hook_callback`) | 훅을 건너뛰거나 다른 입력으로 부르기 | 통과 기록은 정책 allow와 사람의 승인만 만든다. 훅을 건너뛴 호출은 기록이 없어 종단 판정이 deny | R4 |
| MCP 중계(`mcp`) | 아무 `tools/call`, 같은 호출 재생 | `evaluateToolPolicy`의 노드 카드 판정을 집행 · 기록 1회 소비(§4.1) · 세션 · 사용자 귀속 · 세션별 `tools/list` · 턴이 살아 있을 때만 | R4 · R6 |
| 메인 안 SDK MCP(`mcp_message`) | 위조한 제어 메시지, 아무 도구에 대한 권한 프롬프트 | 같은 §4.1. `permission-prompt`는 승인 대기 기록이 있을 때만 사람에게 묻는다 | R5 |
| LLM 프록시(`api`) | 다른 경로 · 모델, 끝난 턴의 토큰 | 턴 토큰 · Messages만 · 모델 목록 · 테넌트 고정 | R7 |
| git 자격(`rpc`) | 다른 저장소, 턴 밖 요청 | 메인이 아는 세션 저장소만 · 턴이 살아 있을 때만 · 원장 · 폐기 | R8 |
| 파일 다리(`rpc`) | 루트 밖 · 큰 파일 · 턴 중 폴더 바꿔치기 · FIFO | 세션 폴더 안(경로 사실로 판단 — 노드는 턴 시작 때 폴더를 열어 두고(fd) 그 fd에서 한 단계씩 `O_NOFOLLOW`로 내려가 `lstat`로 일반 파일만 `O_NONBLOCK`으로 열어 읽는다 — 폴더의 경로가 바뀌어도 그 턴의 폴더만) · 1 GB 상한 · 턴이 살아 있을 때만 · 노드가 부르는 `rpc`는 `git-credential`뿐 | R9 |
| 기록 스트림(`stdout`) | 꾸민 메시지 · 도구 결과 | 강제할 수 없다 — 한계(R20). 권한 결정 · 종단 판정 · 토큰 발급은 메인이 직접 만든 기록이라 믿을 수 있다 | R20 |

**D3 대가 (리뷰 2 · 3라운드 #1564, 봇 리뷰)**: 소유자 스위치(`sandboxOff`)가 끄는 것은 카드 폴더만 쓰는 제한과 네트워크 허용 목록이다 — OS 층이 아니다. 오너 원문 D3 "쓰기는 작업 루트만, 소유자가 끌 수 있음"대로, sandbox-off 턴은 카드 폴더 밖 **노드의 등록된 작업 루트 전체**(다른 카드 폴더 포함)와 임시 폴더(`/tmp`)에 쓰고 모든 도메인에 닿는다. 노드 키 · 로그인 파일은 계속 못 읽고(OS `denyRead` — 실행 중 조합한 철자도), 작업 루트 밖 홈은 계속 읽기 전용, `dangerouslyDisableSandbox` 무시 · 제외 명령 없음 · 유닉스 소켓 닫힘. 홈 전체를 열지 않는 이유: 노드는 CLI의 git · 플러그인 훅 · MCP 서버 · 에이전트로 샌드박스 밖에서 코드를 돌리고 그 출처(PATH 프로그램, 그 링크 대상, 그들이 읽는 설정)를 다 열거할 수 없다 — "홈 쓰기 + 금지 목록"에서 봇이 구멍을 거듭 찾았다. 작업 루트는 그런 출처에서 빠진다: 노드 CLI의 PATH에서 작업 루트 · `/tmp` 안이나 위의 폴더와 그곳으로 가는 링크 프로그램을 품은 폴더, 그리고 프로그램을 다 보지 못한 폴더(목록 · lstat · readlink 실패 — 리뷰 4라운드)를 빼고(`runnablePath`, 남는 것이 없으면 시스템 PATH), 노드가 프로그램을 돌리는 폴더(PATH · Node.js · CLI 설정 폴더)나 에이전트 홈이 작업 루트 안이면 스폰을 거절하며, git 탐침은 `/usr/bin/git`만. 잃는 것: 작업 루트 밖 홈 · 툴체인 쓰기(`brew` · `npm -g`), 유닉스 소켓. 오너 결정 사항: 홈 전체를 여는 "진짜 off"(키 노출 감수). 남은 틈(이 PR 범위 밖, #1568): 카드 폴더의 `.git/config` · hooks는 샌드박스 Bash로는 못 쓰지만 네이티브 Write로는 쓴다(D7은 카드 폴더 안을 허용) — 실측에서 다음 턴의 CLI가 그 `core.fsmonitor`를 돌리지는 않았다. 메인 호스트도 같다. 메인의 HOME 철자가 노드의 작업 루트를 품으면 그 sandbox-off 스폰은 와이어 가드가 거절한다(fail closed, #1568).

### 4.1 통과 기록 — pass는 허용이 아니다, 판정은 한 함수, 종단은 집행만

훅의 `pass`는 "정책은 의견 없음 — SDK · 사람에게 맡김"이다(`build-stream-options.ts:663–667`). legacy 모드에서는 SDK가 사람에게 묻고,
auto · bypass 모드에서만 곧 실행한다(`tool-policy.ts:415–448`). 그래서 노드 카드에서 `pass`를 통과로 기록하지 않는다. 통과 기록은 (a)
결정 파이프라인이 `allow`로 끝났을 때와 (b) 사람이 승인했을 때만 생긴다. 허용 · 거부 판정은 모두 `evaluateToolPolicy`(노드 카드 케이스
포함)가 내리고, 훅 · 권한 프롬프트 · 종단은 집행만 한다(`rules/permission.md`).

```
훅 (노드 카드, 턴 t, 호출 (tool, input))
  d = sha256(canonicalJson(input))                     ← 키 정렬 · 공백 없음
  r = evaluateToolPolicy(tool, input, ctx{ node: { stage: 'hook' } })
  deny                         → 기록 없음, 훅 deny
  allow                        → 통과(tool, d), 훅 allow                      ← (a) 정적 allow
  classify → 분류기 allow      → 통과(tool, d), 훅 allow                      ← (a) 파이프라인 ③의 allow
  classify → 분류기 ask        → 승인 대기(tool, d), 훅 ask
  pass                         → 노드 카드 케이스가 ask로 → 승인 대기(tool, d), 훅 ask    ← 남의 턴은 모든 모드, 주인 턴은 legacy
  pass (주인 턴, auto · bypass) → 노드 카드 케이스가 allow로 → 통과(tool, d), 훅 allow  ← 메인 동등(아래)

권한 프롬프트 (permission-prompt · canUseTool) 요청 (tool, input)
  승인 대기(tool, d) 없음      → 사람에게 묻지 않고 deny
  사람 승인                    → 그 기록 = 통과(tool, d)                       ← (b)
  사람 거절                    → 그 기록 삭제

종단 (중계 tools/call · 메인 안 SDK MCP tools/call)           ← 집행만
  r = evaluateToolPolicy(tool, input, ctx{ node: { stage: 'endpoint', turnAlive, cleared: 통과 기록 조회 } })
     턴이 끝남                         → deny (node-card: turn ended)
     정적 deny                         → deny
     통과(tool, d) 있음                → allow, 그 기록을 가리킴 (node-card: cleared)   ← 정책이 allow여도 기록부터 본다
     통과 기록 없음 + 정책 allow       → allow (기록 없이)
     그 밖 (pass · ask · classify)     → deny (node-card: no clearance)
  집행: allow가 기록을 가리키면 원자적으로 소비 — 이미 소비됐으면(동시 재생) 거절. 그 밖에는 r을 그대로 따른다.

턴 종료 → 기록 전부 버림
```

- `evaluateToolPolicy`는 순수 함수 그대로다 — 기록 조회는 `ctx`로 들어오고, 소비(상태 변경)는 집행자가 판정이 가리킨 기록에 대해서만
  한다. 종단 모듈은 정책 밖에서 `allow`를 만들지 않는다(`rules/permission.md` 검증 1이 잡는다, V4b.5).
- 기록은 여러 벌이 쌓일 수 있다(같은 호출을 두 번 하면 훅도 두 번 지나므로 기록도 둘). 소비는 하나씩 — 재생은 남은 기록이 없어 거절된다.
  기록은 종단에 닿을 수 있는 호출(`mcp__*`)에만 남긴다.
- 종단은 정책이 `allow`여도 맞는 통과 기록부터 찾아 그 첫 집행에서 소비한다. 계약 "현재 정책이 명시적 allow면 기록 없이도 받는다"는
  그대로다. 순서를 거꾸로 하면 allow로 집행한 뒤에도 기록이 남아, 같은 턴에서 정책이 `pass`로 바뀌었을 때 그 기록으로 한 번 더 받는다.
- 횟수로 고정한다(V4b.1 · V4b.2): 중계 서버와 SDK MCP 핸들러 모두 승인 전 0회 · 거절 후 0회 · 승인 후 정확히 1회, 재생은 거절. 정책
  `allow`로 1회 집행한 뒤 같은 턴에서 정책이 `pass`로 바뀌어 다시 평가되면 추가 집행 0회.
- CLI가 훅에 준 입력과 실제 호출 입력의 모양이 다르면 다이제스트가 어긋나 거절된다(fail-closed). 실제 CLI 시험이 둘이 같다는 것을
  고정한다(V4b.1).
- 대가: 노드 카드에서는 정책이 명시적으로 allow하지 않은 MCP 도구가 auto · bypass 모드에서도 사람에게 묻는다. 지금 `mcp__*`에 명시적
  allow를 내는 곳은 사고 세션뿐이다(`tool-policy.ts:277`). **어떤 MCP 도구를 `evaluateToolPolicy`의 명시적 allow로 둘지는 RN-4b가 수용
  조건으로 정한다** — 종단에 더하지 않는다. **RN-4b의 결정(#1532): 더하지 않는다.** 명시적 allow는 노드가 훅·사람 없이 부를 수 있는
  호출이 되고, 그 권한은 발화자의 것이다 — 발화자가 노드 주인이 아닌 턴(관리자 턴 D4, 남이 말한 스레드)에서는 노드 주인이 남의
  권한으로 MCP를 부르게 된다. 소유자 검사와 관리자 턴 규칙이 생기는 RN-5에서 다시 정한다. 그때까지 노드 카드의 MCP 호출은 모드와
  상관없이 사람의 승인을 거친다(시험 하네스 전용이라 사용자 영향 없음).
- **RN-5의 결정(#1534 — 명시 allow 목록 `NODE_CARD_MCP_ALLOW`, `tool-policy.ts` · Lean `nodeCardMcpAllow`):** 훅에서 정책이 `pass`한
  호출 중 아래 목록의 도구는 **노드 주인 자신의 턴에서만** `allow`(그 통과 기록을 종단이 1회 소비)이고, 발화자 ≠ 노드 주인인 턴(관리자 턴
  D4 · 남이 말한 스레드)에서는 목록을 적용하지 않는다(`ask`). 노드 주인 = 세션 주인은 스폰마다 확인한다(V5.5). 종단에서는 목록이 아무것도
  허용하지 않는다 — 목록 도구도 훅이 남긴 기록이 있어야 돈다(노드가 훅을 건너뛰어 목록 도구를 부르면 기록이 없어 거절). 정책의 거절(권한
  grant · 계획 대기 등)은 목록보다 먼저다.

  | 도구 | 이유 |
  |---|---|
  | `mcp__slack-mcp__get_thread_messages` | 카드 자신의 스레드를 읽는다 — 읽기만, 발화자의 스레드 |
  | `mcp__model-command__list` | 쓸 수 있는 모델 명령 목록 — 읽기만, 실행(`run`)은 목록 밖 |
  | `mcp__cron__cron_history` | 그 사람의 크론 잡 실행 내역 — 읽기만(발화자 것만, 어드민도), 만들기 · 고치기 · 지우기는 목록 밖 |
  | `mcp__mcp-tool-permission__check_permission` | 그 사람의 도구 권한 조회 — 읽기만, 요청 · 회수는 목록 밖 |

  빼는 기준: 무엇을 보내거나(`send_*`) 바꾸거나(`*_create` · `*_update` · `queue_*`) 명령을 돌리거나(`model-command__run`) 호스트에
  닿거나(server-tools 전부) 메인 쪽 비밀을 쓰는(`gh_read` · `gh_pr`) 도구, 파일을 내려받는 `download_thread_file`, 그리고 발화자 자신의
  데이터만 돌려주지 않는 도구 — `cron_list`(어드민이면 모든 사용자의 잡) · `queue_list`(호스트 전체 큐)는 리뷰 1라운드(#1564)에서 뺐다. 목록을 늘리는
  PR은 이 표와 Lean · 벡터 · `tool-policy.node-write.test.ts`를 함께 고친다. 시험: `node-dispatch.real-cli.test.ts`(주인 턴의 목록 도구
  승인 없이 정확히 1회 · 같은 호출이 관리자 턴이면 ask · 목록 밖 ask) · `tool-policy.node-write.test.ts` · `ProofsNodeCard.lean`
  (`hook_list_allows` · `hook_other_turn_ignores_list` · `hook_allow_source`).
- **메인 동등(소유자 2026-12-14: "메인에 설정한 세팅 그대로 적용"):** 노드 주인 자신의 턴이 auto · bypass 모드면 훅에서 `pass`는
  `allow`다(그 통과 기록을 종단이 1회 소비) — 메인 호스트에서 같은 `pass`를 SDK가 `bypassPermissions`로 묻지 않고 돌리는 것과 같다.
  목록(위 표)은 legacy 주인 턴에도 그대로 허용한다. 남의 턴(관리자 턴 D4 · 남이 말한 스레드)은 모든 모드에서 `ask` — 노드 주인이 남의
  권한(모드)을 빌리지 못한다(R16). 노드가 위조한 훅 호출로 얻는 것은 주인 자신의 권한뿐이고, 그것은 메인 카드에서 같은 모드로 이미
  묻지 않고 도는 것이다. 종단은 바뀌지 않는다(기록 없는 `pass`는 거절). 정책의 거절(grant · 비밀 · 계획 대기 · 쓰기 경계)은 여전히
  먼저다. Lean `nodeCard`의 `mode` 인자 · `hook_owner_mode_allows` · `hook_owner_legacy_asks` · `hook_allow_source`. 시험:
  `tool-policy.node-card.test.ts`(main parity) · `build-stream-options.node-mcp.test.ts` · `node-dispatch.real-cli.test.ts`(주인
  bypass 턴: 목록 밖 도구도 승인 없이 1회) · `node-mcp.real-cli.test.ts`(승인 · 거절 횟수는 legacy 주인 턴으로).
- 종단은 기다린 뒤마다 턴을 다시 본다(파일 다리가 파일을 가져오는 동안 · 실제 서버가 뜨는 동안 턴이 끝나면 호출 0회, 그 사이 뜬
  서버는 닫는다). 한 `mcp` 프레임에 못 싣는 답(4 MiB 초과)은 보내지 않고 오류로 답한다(`tools/call`은 도구 오류).
  spawn 프레임의 비밀 값 목록에는 중계 서버의 headers 값 전부(인증 방식 뒤 자격만도)와 env 값 전부가 들어간다(기본 비밀 — 이름이 자격 같지 않은 `DATABASE_URL`도) — 빌더가 식별자 · 경로 · 컨텍스트로 채우는 이름(`BUILDER_NON_SECRET_ENV_NAMES`, `SOMA_REQUESTER` 등)만 뺀다(넣으면 모든 Slack 노드 턴이 거절된다).
- 승인 대기 기록은 도구와 상관없이 남긴다(permission-prompt는 그 기록이 있을 때만 묻는다 — 노드 쪽 Bash의 ask도 사람에게 간다).
  통과 기록은 `mcp__*`만. 한 턴의 기록은 512개까지(`MAX_CLEARANCE_RECORDS`, 넘으면 기록하지 않음 = 거절).
- 구현(#1532): `tool-policy.ts` `evaluateNodeCard`(Lean `evaluateToolPolicyCard` · `ProofsNodeCard.lean` — 종단 allow는 조회가
  돌려준 그 기록이거나 tiers의 allow 그대로, `endpoint_allow_source`) · `call-clearance.ts` · `mcp-relay.ts` · `sdk-mcp-gate.ts` ·
  `file-bridge.ts`. 시험: `src/remote-node/__tests__/{node-mcp.real-cli,mcp-relay,sdk-mcp-gate,file-bridge,node-turns.mcp,node-turns.mcp-c9,call-clearance}.test.ts` · `tool-policy.node-card.test.ts`.
- 배치 없는 카드에는 이 케이스가 없다 — 지금 경로 그대로(R14, 골든).

## 5. env 허용 목록

원격 스포너는 메인 호스트의 env를 넘기지 않는다(R10). 노드 에이전트는 자기 기본 env(노드의 `HOME` · `PATH` · 로캘) 위에 전선의
허용 키를 합치고, 노드 쪽 값을 붙인다.

| 키 | 전선 | 누가 정하나 | 비고 |
|---|---|---|---|
| `DISABLE_AUTO_COMPACT` · `CLAUDE_CODE_BLOCKING_LIMIT_OVERRIDE` · `CLAUDE_CODE_STREAM_CLOSE_TIMEOUT` | 허용 | 메인(`build-stream-options.ts:753, 757, 388`) | 비밀 아닌 세션 키. 그 밖의 허용 키는 `wire-env.ts`가 이름으로 늘리고 이 표를 고친다 |
| `CLAUDE_CODE_ENABLE_TASKS` · `CLAUDE_CODE_MCP_STARTUP_WAIT_MS` · `CLAUDE_CODE_STREAM_EVENT_HOLD_MS` | 허용 (RN-4a) | 메인(`build-stream-options.ts`, 모든 턴) | 비밀 아닌 SDK 0.3 동작 키(Slack 어댑터는 task delta가 아니라 TodoWrite 스냅샷을 읽음) |
| `ANTHROPIC_BASE_URL` | 금지(메인 값) | 노드 에이전트 = `http://127.0.0.1:<포트>` | 메인 값(llmux 주소)은 보내지 않는다 |
| 프록시 열쇠(턴 토큰) | `spawn.turnToken`(env 아님) | 메인이 만들고 에이전트가 CLI에 건넴 — `ANTHROPIC_API_KEY` · `SOMA_AGENT_TURN_TOKEN`(RN-4a) | 단기 · (노드, 세션, 턴) 귀속 — R7 |
| git credential helper · gh 래퍼 | 노드가 정함 | 노드 에이전트(RN-4a) — `GIT_CONFIG_COUNT`로 helper를 `proxy-bin/git-credential-soma` 하나로, `credential.useHttpPath`, `GIT_TERMINAL_PROMPT=0`, PATH 앞에 `turn-bin`(gh 래퍼) | 토큰은 helper 출력과 gh 프로세스 env에만 — R8 |
| `CLAUDE_CODE_TMPDIR` · `CLAUDE_CONFIG_DIR` | 금지(메인 값) | 노드 에이전트(노드 경로) | 두 번째 턴의 `resume`은 노드의 jsonl과 노드의 설정 디렉터리를 쓴다 |
| `CLAUDE_CODE_OAUTH_TOKEN` · `ANTHROPIC_API_KEY` · `ANTHROPIC_AUTH_TOKEN` · `ANTHROPIC_CUSTOM_HEADERS` | **금지** | — | 진짜 자격과 테넌트 헤더는 메인 프록시가 붙인다 |
| `GITHUB_TOKEN` · `GH_TOKEN` · `GH_CONFIG_DIR` | **금지** | — | git은 credential helper(R8). gh가 필요하면 RN-4a의 세션 임시 설정이 같은 helper 토큰을 쓴다 |
| 메인의 `HOME` · `DATA_DIR` · `SOMA_CONFIG_DIR` · `CLAUDE_CONFIG_DIR` | **금지** | — | 경로도 메인 기계를 드러낸다 |
| `config.json#claude.env`(운영자 추가 env) | 보내지 않음 | — | 허용 목록에 없으므로. 노드에 필요하면 노드 설정에서 |
| `HOOKS_PROXY_ENABLED` | 보내지 않음 | — | 노드 CLI의 플러그인 훅은 자체 추적 모드(`src/local/hooks/hook-proxy.sh` 기본) |

검사는 **RN-1부터** env만이 아니라 `spawn` 프레임 전체 — env · args · cwd, 인자의 `--mcp-config`에 든 서버 env · headers까지 — 에서 금지
키 이름 · 메인 비밀 값(lease 토큰 · llmux 키 · 설치 토큰) · 메인 경로(메인의 `HOME` · `DATA_DIR` · 설정 디렉터리)가 0인지 본다(V1.10,
중계 서버 설정은 V4b.3). 이 통로를 처음 여는 PR의 필수 시험이다. M1에서는 노드 `ps eww`로 실측한다(VM.4).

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
// DATA_DIR/remote-node-git-tokens.json — atomicWriteJson(0600) 두 번(.bak도 같은 세대 — 낡은 .bak이 토큰을 숨기지 않게),
// 로드 실패는 WARN + .bak (rules/config.md) — RN-4a 구현 그대로
interface GitTokenLedger { version: 1; entries: GitTokenEntry[] }
interface GitTokenEntry {
  id: string;            // 지문(토큰 SHA-256 앞부분) — 로그에는 이것만
  nodeId: string; sessionKey: string; turnId: number;
  repo: string;          // owner/name — 메인이 아는 세션 저장소
  issuedAt: number; expiresAt: number;
  state: 'live' | 'revoked' | 'expired' | 'revoke_pending';
  revokedAt?: number;
  secret?: string;       // 폐기 요청에 필요한 값 — live · revoke_pending 동안만 두고 폐기 · 만료 때 지운다
}
```

- 토큰은 원장 두 사본에 적힌 뒤에야 노드로 나간다. 원장이 그 기록을 못 남기면 그 토큰은 나가지 않고 곧바로 폐기한다.
- 원장은 내보낸 토큰을 폐기할 길을 잃지 않는다: `.bak`(마지막 좋은 사본)은 지우지 않고, 값(`secret`)이 없거나 그 SHA-256 앞부분이
  `id`(발급 때 기록)와 다른 `live` · `revoke_pending` 항목은 그 사본의 손상으로 본다(다른 사본을 읽음). 두 사본 다 못 읽으면 기동 정리는 `unrecoverable`을
  돌려주고 오류로 남긴다 — 어떤 항목도 `expired`로 바꾸지 않는다.
- 메인이 재기동하면 모든 턴이 끝난 것이므로 기동 전에 발급된 항목 중 쓸 수 있는 것을 전부 폐기한다 — 등록 스위치와 무관하게
  데몬 기동이 원장만 읽어 돈다(`src/remote-node-git-sweep.ts`, 원장이 디스크에 없으면 원격 코드를 읽지 않는다).
- 폐기는 토큰 자신으로 인증한다(`DELETE /installation/token` — App ID · 개인 키 불필요): App 설정을 지운 뒤에도 기동 정리와
  재시도가 돈다. 토큰은 원장 두 사본이 모두 써진 뒤에만 나가고, 두 번째 쓰기가 실패하면 폐기하고 발급을 실패시킨다.
- 턴의 권한(턴 토큰 · 진행 중 LLM 요청 · git 토큰)은 메인이 받는 첫 종료 신호 — control `turn-ended`(cleared 무관) 또는
  data `exit`·닫힘 — 에 한 번 끝난다(뒤 신호는 무시). 에이전트는 `turn-ended`를 data `exit`보다 먼저 보낸다.
- 폐기에 GitHub가 실패하면 `revoke_pending`으로 두고 타이머로 다시 시도한다 — 30초부터 두 배씩, 10분 상한, 폐기되거나 만료될
  때까지. 노드 삭제는 연결 차단(즉시)과 토큰 폐기(GitHub 응답)를 나눠 말한다: 삭제 응답은 GitHub의 답을 기다리고, 남은
  `revoke_pending` 수와 안내를 본문에 싣는다(다시 지우면 곧바로 다시 시도).
- 원장 파일은 `DATA_DIR` 루트라 샌드박스 세션이 읽지 못하고, 모델 파일 도구의 거부 목록(`devops-secret-guard.ts`)에도 넣는다.
  `DATA_DIR`(`data/`)은 `deploy/protected-paths.txt`에 있어 배포를 넘어 남는다.

## 7. 스위치 두 개와 단계별로 켜지는 것

`config.json` `remoteNodes: { registration: false, dispatch: false }`. 둘 다 꺼져 있으면 원격 모듈을 읽지 않는다 — 하나의 예외는
기동 때 git 토큰 원장 정리(§6): 원장이 디스크에 있을 때만 그 원장 코드를 읽는다. `dispatch`는
`registration`이 켜져 있을 때만 의미가 있다(아니면 기동 로그에 경고 한 줄, 꺼진 것으로 본다). 골든 시험(V1.11)은 RN-1부터 모든
PR에서 돈다. 보호 장치는 그 경로를 처음 여는 PR의 필수 시험이다: 전선 금지 검사는 RN-1, 노드 턴 쓰기 거절은 RN-1(터널이 세 도구의
거절을 집행할 수 있음 — 하네스 훅, V1.1)과 RN-4a(프로덕션 정책이 그 거절을 결정함 — 배치가 처음 코드에 들어오는 PR,
V4a.6), 소유자 검사 · 관리자 턴 샌드박스 · 소유자 알림은 실노드 실행이 처음 열리는 RN-5.

| PR | 생기는 스위치 | 새로 생기는 것 | 켤 수 있는 사람 · 곳 | 일반 카드의 원격 스폰 | 증명 |
|---|---|---|---|---|---|
| RN-0 | — | 이 문서들 | — | 0 | V0.1 |
| RN-1 | — | 원격 프로세스 대역 · 루프백 에이전트(시험 전용) · 원격 자식 추적 · 전선 env · 하네스 훅의 Write · Edit · NotebookEdit 거절(터널이 집행할 수 있음) | 시험에서만 로드 | 0 | V1.x (V1.1 · V1.10 필수) |
| RN-2a | — | `packages/soma-agent`(노드에 깔리는 것 — 메인은 로드하지 않음) · §3 전선 개정 | — | 0 | V2.1 · V2.3 · V2.5 · V2.7 – V2.9 |
| RN-2b | `registration` | 등록 토큰 · `install.sh` · 등록 · 연결 · 노드 탭 · `agent install` | 어드민이 호스트 `config.json`에서 | 0 — 등록 ≠ 실행 | V2.x |
| RN-4a | — | 배치 기록(시험 하네스 전용) · 스포너 분기 · 원격 정리 · LLM 프록시 · git helper · 발급 원장 · **노드 턴 Write · Edit · NotebookEdit 거절**(필수, R15) — 구현 #1531(PR 리뷰 중) | 시험 노드 · 시험 카드(CI 실CLI: 실제 허브 · 라우트 · RN-2a 에이전트 · 고정 CLI) | 0 | V4a.x (V4a.6 필수) — `src/remote-node/__tests__/node-turn.real-cli.test.ts` 외 |
| RN-4b | — | 중계 · `evaluateToolPolicy` 노드 카드 케이스 · 통과 기록 · SDK MCP 게이트 · 파일 다리 — 구현 #1532(PR 리뷰 중) | 시험 노드 · 시험 카드(CI 실CLI) | 0 | V4b.x — `src/remote-node/__tests__/node-mcp.real-cli.test.ts` 외 |
| RN-4c | — | 노드 프로필(플러그인 묶음 내용 해시 동기화 — 플러그인 MCP 서버는 메인이 `/`에서 뜨게 감싼 묶음, 못 감싸면 MCP 끔(`noMcp` → `--plugin-dir-no-mcp`) · **턴마다 새** 프로젝트 설정 루트(메인과 같은 검사, 턴 끝에 지움) · 샌드박스 D3, 주인 스위치는 등록부 `sandboxOff` — 화면 · 명령은 RN-3, 주인 자신이 말한 턴에만 — 행위자를 모르는 턴(호스트 턴 · 노드 카드에 행위자 없는 대시보드 주입, `actorUnknown` — 배치 없는 카드는 #1533 전과 같음)은 기본 켬, 네트워크 스위치도 주인 턴에만) · 폴더(작업 루트 기준 상대 cwd, 실제 경로가 루트 안 — #1545 a · b) · 업로드(노드는 연 폴더 fd 기준으로 쓰기, 메인은 턴당 한 번 연 파일에서 오프셋 읽기 · 노드에 경로 없는 오류 코드만, 실행 중 카드의 첨부는 다음 턴으로, 뒤의 글은 도착 순서대로 그 뒤에, 도는 턴의 발화자와 다른 사람의 글도 다음 턴으로) · 미지원 표시(`NODE_CARD_UNSUPPORTED` — 프로세스 RN-6 · 변경점 RN-7 · 되감기 RN-8, 라우트 409 + 턴 끝 변경점 수집 건너뜀 + 대시보드 탭 문구 영/한) — 구현 #1533(PR 리뷰 중) | 시험 노드 · 시험 카드(CI 실CLI) | 0 | V4c.x — `src/remote-node/__tests__/node-profile.real-cli.test.ts` 외 |
| RN-5 | `dispatch` | 경로 사실 RPC · 노드 쓰기 판정 · **실노드로 턴을 보내는 경로(처음)** · 함께 필수: 스폰 시점 소유자 검사 · 관리자 턴 기본 샌드박스(sandbox-off 미상속) · 돌기 전 소유자 알림 · 지시자 · 노드 기록 — 구현 #1534(PR 리뷰 중): 배치는 어드민의 `agent place <node>`(자기 카드를 자기 노드에만, `placedBy`) · 디스패치 게이트 `src/remote-node-dispatch.ts` · 경로 사실 `src/remote-node/workspace-host.ts` · 노드 카드 MCP 명시 allow(§4.1) | 어드민(두 스위치를 켠 호스트) | 0 — 어드민 배치만 | V5.x (V5.5 · V5.6 필수) — `src/remote-node/__tests__/node-dispatch.real-cli.test.ts` · `workspace-host.test.ts` · `node-turns.dispatch.test.ts` · `src/__tests__/{remote-node-dispatch,claude-handler.node-dispatch}.test.ts` · `agent-place-handler.test.ts` 외 |
| RN-3 | — | Slack `node` · `내 맥에서 실행` · 기본 실행 위치 · D5 면제 · D4(추가 차단 없음) — 구현 #1535(PR 리뷰 중): 규칙 한 곳 `src/remote-node-placement.ts`(내 카드를 내 노드에만 — 어드민도 남의 카드 · 남의 개인 노드 불가) · 인그레스 게이트 직전의 계획(`planTurn` — 노드 카드는 `offLimit`로 작업 큐 한도 밖 · 슬롯 없음, 새 카드의 첫 턴은 host-only `routeContext.nodeRun` → `SessionInitializer`가 첫 턴 전 배치(봇 스레드 이관에도 옮김), 첫 노드 턴 전 오프라인 = 메인 카드 + 알림 + 메인 한도 — 게이트 뒤 채널 전 단절(디스패치 · 허브 오프라인 거절, 보낸 것 없음)도 원장이 쥔 같은 요청을 메인 요청으로 맨 앞에 돌려놓아 메인 한도로 한 번(재기동 앞뒤 · 후속 메시지보다 먼저; 원장이 받지 못하면 배치 유지 + 다시 보내라는 오류) — 원장의 한 영속 상태 `nodeRequest`(`taken` → `started`(핀 저장보다 먼저) | `handedToMain` | 놓아줌)로, 재기동은 상태마다 한 가지(`started` 재입장 0 · 핀 저장이 끊겼으면 부팅 때 그 기록으로 카드 고정 · `taken` 한 번 · `handedToMain` 메인 한도로 한 번, 남은 배치보다 우선) · `agent place` 카드의 첫 요청도 쥠 · 디스패치하지 않는 인그레스 출구는 모두 쥠을 놓음(종료 준비 중엔 줄로 되돌림) · 인계 요청은 메인 턴이 열릴 때까지 쥠 · `started`는 핀이 디스크에 닿은 뒤에만 지움, 노드 카드는 메인 폴더 없음 · 메인 카드가 될 때 만듦) · 고정 `pinnedAt`(노드 CLI의 첫 `system/init`) — 고정 카드의 오프라인 턴은 디스패치 게이트가 거절 · 디스패치 게이트가 카드 주인의 배치도 노드로 · 내 맥에서 실행 = `UserTaskQueue.runOnNode`(동기 claim, 큐의 해제 · 두 번째 클릭과 경합해도 한 번, 재기동 뒤에도 그 노드에서 한 번 다시 시도) ← Slack `node run` · 보드 대기큐 버튼 · CPU 한도 `taskCpuCap` = 노드 카드 없음 · 설정 노드 탭의 기본 실행 위치(`UserSettings.defaultRunNode`)와 주인의 sandbox-off 스위치 · 이월 #1546: 붙들린 세션을 어드민이 푸는 `agent release`(감사 `session.release` 뒤, 늦은 확인은 무시) | 사용자(두 스위치를 켠 호스트) | 사용자가 고를 때만 | V3.x — `src/__tests__/{remote-node-placement,remote-node-dispatch.user-placement,claude-handler.node-user-placement,slack-handler.node-run}.test.ts` · `src/user-task-queue/__tests__/user-task-queue.node.test.ts` · `src/slack/commands/__tests__/node-handler.test.ts` · `src/remote-node/__tests__/node-user-placement.real-cli.test.ts`(CI 실CLI: 기본 위치 = 루프백 노드인 카드의 첫 턴이 노드 폴더에서) 외 |
| M1 | dev 호스트에서 둘 다 켬 | 오너의 맥 등록 · 실측 | 오너 | — | VM.x |
| 에픽 2 | — | RN-6 – RN-10 (서로 독립) — RN-6 구현 #1537: 노드 카드의 프로세스 탭 · 배지 · 일시정지 · 재개를 그 카드의 살아 있는 턴의 `rpc`(`processes` · `process-control`)로 노드에서 읽고 보냄, 노드가 그 턴의 트리에서 (pid, 시작 시각)과 RN-1 신원을 확인한 뒤에만 신호, 턴 끝에 그 턴이 멈춘 것을 이어 줌. 샘플러 코어는 `@soma/common/process-sampler`. 스위치 꺼짐 = 노드 소스 없음, 프로세스 라우트는 예전처럼 409 `node_card_unsupported`(동작 변화 0). RN-7(변경점 · PR 연결 · 파일 보기 · 아티팩트를 노드에서, control `read`) 구현 #1538: 두 스위치가 켜진 호스트에서만, 하나라도 꺼지면 이전과 같음(409 `node_card_unsupported`, 노드 읽기 로드 안 함) | — | — | V6.1 – V10.1 (V6.1 — `src/remote-node/__tests__/node-processes.real-cli.test.ts` 외 · V7.1 — `src/remote-node/__tests__/node-changes.real-cli.test.ts` · `node-reads.e2e.test.ts`) |

## 8. 실패했을 때 카드

| 상황 | 메인 | 노드 | 카드 · 스레드에 보이는 것 | 결정 |
|---|---|---|---|---|
| 첫 턴 전에 노드 오프라인 | 배치를 메인으로 바꿔 시작, 메인 한도 적용 | — | "노드 오프라인 — 메인에서 실행" 알림 | R17 |
| 고정된 카드의 다음 턴인데 노드 오프라인 | 턴을 시작하지 않음(메인에서 다시 띄우지 않음) | — | "노드 오프라인" 안내. 그 메시지는 노드가 돌아온 뒤 다시 보낸다(자동 재전달은 RN-10 범위) | R17 |
| 턴 중 연결 단절 | RN-10b(0.6.0): 그 턴의 링크만 떼고 창 120 s 동안 붙들어 둠(권한 유지, 보낼 것은 보관) — 같은 노드가 그 턴의 비밀과 새 세대의 1회용 토큰으로 다시 붙이면 이어짐, 창이 지나면 고정 사유로 턴 실패, 노드 삭제는 즉시. 0.6.0 미만: control은 G(10 s) 안에 그 노드의 턴 실패 · data만은 그 턴 실패, `turn-ended{cleared}` 전까지 같은 세션 새 턴 금지 (§3) | RN-10b: CLI 계속, 재접속 · `resume-turn` · 재전송 — 창이 지나거나 거절되면 CLI 트리 종료 → `turn-ended`. 0.6.0 미만: control은 G 뒤 CLI 트리 종료 · data만은 그 턴의 CLI 트리 종료 → `turn-ended` | 카드 "노드 재연결 중…", 스레드 알림 한 번씩; 이어지면 그대로, 아니면 이유와 함께 턴 오류 | R12 |
| 이전 원격 CLI의 종료가 확인되지 않음 | RPC 종료를 시도하고, 그래도 미확인이면 새 턴을 시작하지 않음 | — | 시작 실패 안내 | R12 |
| 턴 중 노드 삭제 | `revoke` · 연결 종료 · 진행 중 권한 · 턴 토큰 · git 토큰 폐기 → 턴 실패 | 연결이 끊겨 CLI 트리 종료 | 턴 오류. 그 카드의 다음 턴은 노드가 없어 시작 거절 | R18 · R8 |
| 턴 중 메인 재시작 | 기동 때 원장의 `live` git 토큰 폐기. 노드 카드의 재시작 재전달 판정은 증명된 대화 미러만 읽는다(RN-8) — 그 턴의 미러는 `running`(미증명)이라 읽지 않고, 그 행은 다시 보낸다(두 번 보내는 쪽이 잃는 쪽보다 낫다). 미러는 카드의 다음 노드 턴이 이어 보내고 봉인해야 다시 증명된다 | 연결 단절 → CLI 트리 종료(고아 0) | 중단 안내 | R12 · R21 |
| 턴 토큰 폐기 · 만료 뒤 LLM 호출 | 401 | CLI 오류 → 종료 | 턴 오류 | R7 |
| CLI 버전을 받지 못함 · 체크섬 불일치 | spawn error → 턴 실패 | 기존 캐시 유지 | "노드 CLI 준비 실패" | R18 |
| CLI를 받는 중 노드 에이전트가 죽음 | data 연결이 `exit` 없이 끊겨 그 세션을 붙든다 | 다음 에이전트가 기동 때 디스크의 `preparing` 턴을 `turn-ended {cleared: true}`로 보냄(CLI 실행 0회) → 세션 풀림 | 턴 오류 | R12 |
| `options.cwd`를 노드가 만들지 못함 | spawn error → 턴 실패 | — | 턴 오류 | R13 |
| 경로 사실 RPC 시간 초과 · 불완전 | 그 호출만 거절(라운드당 10 s, 최대 6라운드 — `PATH_FACTS_TIMEOUT_MS` · `MAX_PATH_FACTS_ROUNDS`; 한 판정이 필요한 경로를 모두 한 라운드에 묻는다 — 링크를 따라가는 단계마다 한 라운드 더), 턴은 계속 | — | 도구 거절 메시지(`NODE_PATH_FACTS_DENY_MESSAGE` 또는 쓰기 경계의 사유) | D7 |
| 한 호출이 한 라운드 상한보다 많은 경로를 지칭 | 그 호출만 거절(`MAX_PATH_FACTS_PER_ROUND` 232, 일부만 보고 판단하지 않음), 턴은 계속 | — | `NODE_PATH_FACTS_LIMIT_DENY_MESSAGE`(나눠서 다시) | D7 |
| 관리자 턴인데 노드 주인에게 알리지 못함 · 턴 기록을 남기지 못함 | 스폰을 보내지 않음(기록 실패는 시작 전 거절) | — | 시작 실패 | R16 |
| 중계 · SDK MCP 호출에 통과 기록 없음(정책 allow도 사람 승인도 없음) | `evaluateToolPolicy`가 deny, 종단이 집행 — 그 호출만 거절, 턴은 계속 | — | 도구 오류 | R4 · R5 |
| RN-5 전 Write · Edit · NotebookEdit | 훅 deny, 턴은 계속 | — | 도구 거절 | R15 |
| 스폰 때 노드 소유자 ≠ 세션 소유자 | 스폰 거절 | — | 시작 거절 안내 | R17 |
| 노드 카드에서 아직 안 되는 기능 | 하지 않음 | — | "노드 카드에서 아직 지원 안 함" | R21 |
| 노드 카드 변경점 · 파일 · PR 연결을 읽는데 노드 오프라인 (RN-7) | 수집 안 함 — 마지막 읽기 유지, 부분 읽기는 쓰지 않음 | — | 변경점 탭 "노드 오프라인"(마지막 읽기 위에, 없으면 "아직 변경 기록이 없습니다" 대신) · 파일 보기 503 | R21 |

## 9. 시험 목록 — 결정 ↔ 시험 대응

층: **CI 실CLI** = 실제 SDK `query()` + 고정 버전 실제 CLI + 로컬 mock Messages API(SSE) + 루프백 에이전트 · **로컬 리시트** = 같은
항목을 개발 기계의 실제 CLI로 돌린 기록(PR에 첨부) · **실측** = 실제 맥 · dev 호스트 · **단위** = vitest · **문서** = 이 PR의 게이트.
시험 파일은 `rules/pattern.test.md`를 따른다 — 원격 프로세스는 `src/agent-runtime/remote/__tests__/`, 메인 종단은 `src/remote-node/__tests__/`,
노드 카드 정책 케이스는 `src/agent-runtime/policy/__tests__/`, 노드는 `packages/soma-agent` 안. (#1526 본문의 `src/agent-runtime/__tests__/remote-*`는
이 규칙에 맞춰 옮긴다.) 각 이슈의 RED는 이 표의 해당 행이 수정 전 코드에서 실패하는 것이다.

| 시험 | 판정 | 층 | 시나리오 | 결정 | PR |
|---|---|---|---|---|---|
| V0.1 | RN-0 문서 게이트: 바꾼 문서의 로컬 링크가 모두 풀리고, `git diff --check` 깨끗, 이 대응표에 빈 칸 0, 이슈 의존 순서가 R1과 같고, ADR 0004가 R20 한계를 적었다 | 문서 | — | R1, R20 | RN-0 |
| V1.1 | 노드 배치 턴의 PreToolUse 훅이 메인에서 allow/deny를 정한다. RN-1 하네스의 호스트 훅이 Write · Edit · NotebookEdit 세 도구를 모두 거절하고, 각각 대상 파일에 효과가 없다(만들 파일 없음 · 고칠 파일과 노트북 그대로) — 터널이 R15의 거절을 집행할 수 있다는 증명(정책의 결정은 V4a.6) | CI 실CLI + 로컬 리시트 | A1 | D1, R3, R11, R15 | RN-1 |
| V1.2 | canUseTool 왕복 — 허락이면 도구가 돌고 거절이면 안 돈다 | CI 실CLI + 로컬 리시트 | A2 | D1, R11 | RN-1 |
| V1.3 | type `'sdk'` MCP 도구 호출이 메인 핸들러까지 왕복한다 | CI 실CLI + 로컬 리시트 | A3 | D1, R5, R11 | RN-1 |
| V1.4 | 중단: stdin EOF → 약 2초 유예 → abort 순서, 정상 · 강제 종료 모두 exit code/signal 한 번, 노드 고아 0 — 고아 0 = CLI 세션 전원 + 관측된 자손(pid · 시작 시각) + 턴 표식(`SOMA_NODE_TURN`)을 가진 모든 프로세스가 사라졌음을 확인한 뒤에만 exit `cleared`. 표식을 지우고 세션을 바꾼 프로세스는 한계(macOS에는 cgroup이 없음). macOS가 환경을 숨기는 프로세스는 Apple 프로그램(`/bin` · `/sbin` · `/usr/bin` · `/usr/sbin` · `/usr/libexec` · `/System` — 단 쓰기 가능한 `/System/Volumes/Data`는 아님, 경로 정규화 뒤), 턴 전에 시작한 것, launchd 아닌 살아 있는 부모가 있는 것, 서명이 검증된 앱 번들의 프로그램(사용자가 Dock · Finder에서 띄운 앱)만 건너뛴다 — 부모가 launchd이고 실행 파일이 `<번들>.app/Contents/MacOS/<이름>`(경로 정규화 뒤, 가장 안쪽 `.app`)이며, 그 번들이 `/Applications` · `/System/Applications` · `~/Applications` 아래에 있고 `codesign --verify --strict -R='anchor apple generic'`(번들 봉인 + Apple CA 체인: Apple · App Store · Developer ID)을 통과할 때. 검증은 예외를 적용할 때마다 다시 돌리고 판정을 기억하지 않는다(검증 뒤 번들이 바뀌어도 그때 상태로 판단). 검증 실패 · 그 스캔의 기한 안에 끝나지 않음은 건너뛰지 않는다(`cleared:false`). 서명된 바이너리를 복사해 넣은 가짜 `X.app`은 봉인에서, 통째로 임시 서명한 번들은 앵커에서 떨어진다. 그 밖에 턴 중에 고아가 된 같은 사용자 프로세스의 환경을 끝내 못 읽으면 `cleared:false`(좀비는 이미 없는 것으로 봄). 받아들인 잔여: 서명이 검증된 앱 번들의 프로그램이 턴의 프로세스로 launchd에 빠져나가 환경을 숨기는 경우(찾지 못함). 스캔 기록은 통째로 읽는다: 형식이 어긋난 기록은 스캔 실패, 제어 문자(줄바꿈 등)가 든 경로는 어떤 예외도 받지 못한다. 스캔이 불완전해도 그때까지 표식을 찾은 프로세스는 정리 대상에 그대로 넣는다(exit는 `cleared:false`). 표식은 실행 파일 경로 뒤의 NUL 구분 문자열 어디서든(인자든 환경이든) 정확히 `SOMA_NODE_TURN=<값>`이면 턴의 것으로 본다(빈 argv[0]은 패딩과 구별되지 않아 argc로 걷지 않음). `cleared:true`는 신호 전이든 뒤든 세 조회(세션 · 관측 자손 · 표식)가 모두 비어 있는 완전한 스캔이 `MIN_CONFIRMATION_SCANS`(3)번 연달아 나올 때만 — 스캔 한 번은 원자적이지 않다. 채널 단절이 예약한 지연 SIGKILL은 정리가 확인되면 취소한다(그 세션 ID가 다른 프로그램에 다시 쓰였을 수 있음). 조회 하나가 실패해도 나머지 조회가 찾은 것(관측 자손은 pid · 시작 시각 확인 뒤)과 CLI 프로세스 그룹은 SIGTERM → 유예 → SIGKILL을 그대로 받고, exit는 `cleared:false` — 에픽 3 Linux 노드는 cgroup으로 닫는다. macOS 노드는 Apple `/usr/bin/perl`(syscall 지원) 필수 — 세션 ID(getsid) · 환경(sysctl `KERN_PROCARGS2`)을 이 절대 경로로 읽고, PATH 앞의 다른 perl(Homebrew 등, syscall 없이 빌드될 수 있음)은 쓰지 않는다. 노드는 일을 받기 전 두 읽기를 자기 자신에게 실제로 돌려 보고, 통과하기 전까지는 어느 읽기가 왜 실패했는지 실어 스폰을 거절한다. 턴의 백그라운드 프로세스(개발 서버 등)는 노드에서 턴을 넘겨 살아남지 않는다 | CI 실CLI + 로컬 리시트 | A4 | R11, R12 | RN-1 |
| V1.5 | 두 번째 턴 `resume`이 같은 노드 · 폴더 · 대화를 잇는다 | CI 실CLI + 로컬 리시트 | A5 | D1, R11 | RN-1 |
| V1.6 | stderr를 항상 비움, 수 MB 도구 결과의 순서 · 역압, 훅 왕복 지연 측정값 기록 | CI 실CLI | A6 | R11 | RN-1 |
| V1.7 | `options.cwd`가 노드에 없으면 노드가 만들고, 못 만들면 spawn 실패. 메인 디스크에는 그 폴더가 생기지 않는다 | 단위 + CI 실CLI | A7 | R13 | RN-1 |
| V1.8 | 원격 자식이 세션 키 · `turnId`로 레지스트리에 잡힌다. 이전 원격 CLI 종료가 확인되지 않으면 다음 턴이 시작되지 않는다 | 단위 | A8 | R12 | RN-1 |
| V1.9 | WS를 끊으면 정해진 시간 안에 턴이 실패하고 노드 CLI 트리가 죽는다 | CI 실CLI | A9 | R12 | RN-1 |
| V1.10 | 전선 금지 검사 — spawn 프레임 전체(env · args · cwd). `file:` URI는 대소문자 · 호스트 · 인코딩과 무관하게 어디에 있든 거절(메인이 노드에 file URI를 보낼 일은 없다) — file URI = 스킴 경계(문자열 시작, 또는 스킴에 쓸 수 없는 문자 뒤) + `file:` + `/`(`file:/x` · `file:///x` · `file://host/x`, 퍼센트 디코딩 뒤에도). `profile:` · `Dockerfile:` · "this file: README.md"는 file URI가 아님. 경로 비교는 값 전체(또는 플래그 `=` 뒤)가 `/`로 시작하면 공백째 정규화한 것도 본다(`/Library/./Application Support/x`). 다른 문자열은 원형과 퍼센트 디코딩 형태 둘 다(메인 비밀 값도 — URL 쿼리에 인코딩된 토큰), URL 권한부(`scheme://host`)를 경로 경계로 보고 검사: 금지 목록의 키를 전부 호스트 env에 심고 메인 경로를 섞은 입력으로도 금지 키 이름 · 메인 비밀 값 · 메인 경로(`HOME` · `DATA_DIR` · 설정 디렉터리)가 0. 이 통로를 처음 여는 PR의 필수 시험 | 단위 (RN-1 필수) | A10 | R3, R10 | RN-1 |
| V1.11 | 골든: 배치가 없으면 옵션 · 스포너가 변경 전 스냅샷과 같다(로컬 spawn, 같은 인자, stderr drain). 스위치가 꺼져 있으면 원격 모듈이 로드되지 않는다 | 단위 (매 PR 필수) | A11 | R2, R14 | RN-1 이후 매 PR |
| V1.12 | PR에 실제 CLI 리시트가 붙어 있다. fake CLI 시험은 회귀 방지 전용 | 리뷰 게이트 | A12 | R11 | RN-1 |
| V2.1 | 깨끗한 맥에서 sudo 없이 설치 → 온라인 → 재부팅 뒤 같은 노드로 재연결 | 실측 | A13 | R18 | RN-2a · 2b |
| V2.2 | 등록 토큰: 재사용 · 만료 거절, 동시 등록은 하나만 성공, 속도 제한 | 단위 | A14 | R18 | RN-2b |
| V2.3 | 키쌍 생성 · 서명 · 검증, 서명 챌린지 인증, 번들 · CLI 체크섬 불일치 거절, 재접속 백오프, LaunchAgent plist(sudo 없음) | 단위 | A15 | R18 | RN-2a · 2b |
| V2.4 | 노드 삭제 → 다음 로그인 거절, 살아 있는 연결 · 진행 중 권한 즉시 종료, 그 노드의 git 토큰 폐기 | 단위 + 통합 | A16 | R8, R18 | RN-2b (토큰 폐기는 RN-4a) |
| V2.5 | 메인 재시작 → 연결 단절 → 노드가 CLI 트리를 죽여 고아 CLI 0 | 통합 | A17 | R12, R18 | RN-2a |
| V2.7 | 전선(§3): control 프레임 엄격 디코딩과 표의 글자 단위 일치, 채널 토큰은 `Authorization` 헤더로만(URL · 로그 · 파일에 값 0), data 연결을 먼저 열고 CLI는 그 뒤(기다린 프레임 순서대로) | 단위 + 통합(가짜 메인) | A15 | R18 | RN-2a |
| V2.8 | control 단절 → G 뒤 턴 종료 · 재접속 `hello.liveTurns` · `turn-ended{cleared}` 뒤에야 같은 세션 새 턴; data만 단절 → 그 턴만; 폐기 → 유예 없음 | 통합(가짜 메인) · RN-2b 메인 쪽 | A16, A17 | R12, R18 | RN-2a · 2b |
| V2.9 | 연결별 역압: 한 턴의 막힌 stdout 동안 control ping < 1 s · 다른 턴 < 5 s | 통합(가짜 메인) | A17 | R12 | RN-2a |
| V2.6 | 등록만으로 원격 스폰 0. `registration` 꺼짐 = 등록 · 연결 · 설치 스크립트 라우트 404, Slack 명령은 꺼짐 안내 | 단위 | A18 | R2, R18 | RN-2b |
| V4a.1 | 시험 노드의 CLI 프로세스 env와 노드 디스크에 메인의 장기 자격증명 0 | CI 실CLI | A19 | R3, R10 | RN-4a |
| V4a.2 | 턴 토큰: 턴 종료 뒤 거절, 단절 · 노드 삭제 즉시 폐기, Messages 밖 경로 거절, 다른 (노드 · 세션 · 턴) 거절, 목록 밖 모델 거절. 프록시는 127.0.0.1에만 바인딩, 업스트림은 메인이 고정(요청이 바꿀 수 없음), 사용량은 카드 주인의 테넌트로 계량 | 단위 + CI 실CLI | A20 | R7 | RN-4a |
| V4a.3 | git 토큰: 발급 권한이 contents · pull_requests뿐, 세션 저장소 밖 거절, 노드 디스크 · 로그에 토큰 값 0(helper 출력 밖), 턴 종료 · 노드 삭제 뒤 그 토큰으로 접근 401, 메인 재시작 뒤 원장 유지 · 재시작 전 `live` 폐기 | 단위 + 실측(401) | A21 | D2, R8 | RN-4a |
| V4a.4 | 시험 카드의 두 번째 턴이 같은 노드 · 폴더 · 대화를 잇는다 | CI 실CLI | A22 | D1, R17 | RN-4a |
| V4a.5 | 일반 카드는 어떤 입력(Slack · 대시보드 · 크론 · 대기열 재생)에도 원격 스폰 0 | 단위 | A23 | R1, R2 | RN-4a |
| V4a.6 | 노드 턴의 Write · Edit · NotebookEdit 거절, 대상 파일 없음 — 배치가 처음 코드에 들어오는 PR의 필수 시험 | CI 실CLI (RN-4a 필수) | A31 | R15 | RN-4a |
| V4b.1 | 중계 종단: 서버 호출 횟수가 승인 전 0 · 거절 후 0 · 승인 후 정확히 1, 재생 거절. 정책 `allow`로 1회 집행한 뒤 같은 턴에서 정책이 `pass`로 바뀌어 다시 평가되면 추가 집행 0(맞는 기록은 첫 집행에서 소비). 기록 없는 pass · ask · classify 거절, 정책 `allow`는 기록 없이도 통과. `tools/list`는 그 세션이 쓸 수 있는 도구만, 호출은 그 세션 · 사용자에 귀속. 실제 CLI에서 훅 입력과 중계 입력의 다이제스트가 같다 | 단위 + CI 실CLI | A24 | R4, R6 | RN-4b |
| V4b.2 | 메인 안 SDK MCP: 핸들러 호출 횟수가 승인 전 0 · 거절 후 0 · 승인 후 정확히 1, 재생 거절. 정책 `allow`로 1회 집행한 뒤 같은 턴에서 정책이 `pass`로 바뀌어 다시 평가되면 추가 집행 0. 위조한 제어 메시지 거절, 승인 대기 기록 없는 `permission-prompt` 요청은 사람에게 가지 않는다 | 단위 + CI 실CLI | A25 | R4, R5 | RN-4b |
| V4b.3 | 메인이 env · headers를 채우는 서버는 중계된다. spawn 프레임 전체(env + `--mcp-config`)에 금지 키 · 메인 비밀 값 0 | 단위 | A26 | R6, R10 | RN-4b |
| V4b.4 | 파일 다리: 세션 폴더 밖 · 상한 초과 · 턴 종료 뒤 거절 | 단위 | A27 | R9 | RN-4b |
| V4b.5 | `evaluateToolPolicy` 노드 카드 케이스: 훅 시점 `pass` → `ask`(legacy · auto · bypass 모두), 종단 시점 맞는 통과 기록이 있으면 정책이 `allow`여도 그 기록을 가리킨 `allow`, 없으면 정책 `allow`만 `allow`이고 나머지는 `deny`. 정책 밖에서 `allow`가 나지 않는다(`rules/permission.md` 검증 1) | 단위 | A24 | R4 | RN-4b |
| V4c.1 | 노드 프로필의 경로가 노드 경로, 샌드박스 쓰기 = 작업 루트(기본 `~/soma-work/<세션>`), 소유자 끄기 스위치 동작(주인 자신의 턴만 — 관리자 턴은 기본 프로필) | 단위 + CI 실CLI | A28 | D3, D6 | RN-4c |
| V4c.2 | Slack 업로드가 노드 세션 폴더로 가고 프롬프트에 노드 경로 | 단위 | A29 | D6 | RN-4c |
| V4c.3 | 미지원 기능이 노드 카드에서 "아직 지원 안 함"으로 보인다 — 대시보드 프로세스(목록 · 상세 · 일시정지) · 되감기 · 변경점(목록 · 파일) 라우트 409, 처리기 · 서비스 호출 0, 턴 끝 변경점 수집 안 함, 탭이 그 문장을 보여 줌(영/한), Slack `rollback`. 메인 기록만 읽는 요약 다시 만들기는 동작 | 단위 | A30 | R21 | RN-4c |
| V5.1 | 작업 루트 안 쓰기 성공, 루트 밖 · 심볼릭 링크 경유 거절 — 실제 파일 결과로 | CI 실CLI | A32 | D7 | RN-5 |
| V5.2 | 경로 사실 RPC 시간 초과 · 불완전 응답 = 거절 | 단위 | A33 | D7 | RN-5 |
| V5.3 | 노드 샌드박스를 꺼도 메인 쓰기 경계 · 비밀 경로 거절이 그대로 — 에이전트 홈은 OS도 막음(실행 중 조합한 철자 · `dangerouslyDisableSandbox`), 작업 루트 밖 쓰기는 되고 샌드박스 밖 코드가 돌리는 곳(숨은 홈 항목 · `~/Library` · 프로그램 폴더 · CLI 설정)은 안 됨 | CI 실CLI | A34 | D3, D7 | RN-5 |
| V5.4 | `dispatch` 꺼짐 = 실노드 스폰 0, 켜짐 = 어드민 배치만 | 단위 | A35 | R2 | RN-5 |
| V5.5 | 스폰 시점 배치 노드 소유자 ≠ 세션 소유자 → 스폰 거절 — 실노드 실행을 처음 여는 PR의 필수 시험 | 단위 (RN-5 필수) | A39 | R17 | RN-5 |
| V5.6 | 관리자 모드로 시킨 노드 카드의 턴: 소유자의 sandbox-off를 물려받지 않고 기본 샌드박스, 돌기 전 소유자 알림, 지시자 · 노드 기록 — RN-5 필수 | 단위 + CI 실CLI (RN-5 필수) | A53 | D3, R16 | RN-5 |
| V3.1 | `내 맥에서 실행` → 큐에서 빠지고 노드에서 한 번만 시작(큐 소비와 클릭 경합 포함) | 단위 | A36 | R17 | RN-3 |
| V3.2 | 기본 실행 위치 = 내 맥 → 새 카드가 첫 턴부터 노드 | 단위 | A37 | R17 | RN-3 |
| V3.3 | 개인 노드 카드는 작업 큐 한도 · CPU 한도 밖, 메인 카드의 한도는 그대로 | 단위 | A38 | D5 | RN-3 |
| V3.4 | 첫 턴 전 오프라인 → 메인 + 알림 + 메인 한도. 고정 카드는 단절돼도 메인에서 다시 띄우지 않음 | 단위 | A40 | R17 | RN-3 |
| V3.5 | 관리자 모드 지시가 노드 카드에서 추가로 막히지 않음, 사용자 배치 화면에서도 어드민이 남의 카드를 남의 개인 노드에 새로 배치 불가 | 단위 | A41 | D4, R16 | RN-3 |
| VM.1 | 메인과 다른 실제 맥(오너의 맥)에서 카드 한 장이 커밋 · PR까지 | 실측 | A42 | D1, D2, R1 | M1 |
| VM.2 | 양쪽 프로세스 트리: CLI · 빌드 자식은 맥에, 메인에는 없음(내부 MCP 서버는 메인) | 실측 | A43 | D1 | M1 |
| VM.3 | 맥을 끈 뒤 메시지 · 도구 결과 · 권한 결정 · 종료 상태를 메인 대시보드에서 조회 | 실측 | A44 | R20 | M1 |
| VM.4 | 노드 `ps eww`에 금지 키 0 | 실측 | A45 | R3, R10 | M1 |
| VD.1 | 배포 판정 (a) 배포 전 카드들의 대조 · 중복 0 (b) 배포 뒤 새로 생긴 서로 다른 두 카드 각각을 `sessionKey`로 로컬 배치 · 턴 시작 · 그 `sessionKey`의 결과 줄(`reached the renderer` 또는 `waited for the renderer`)과 카드 종료 상태까지 대조 (c) Verify 성공 | 실측 (매 배포) | A46 | R19 | 매 PR |
| VD.2 | §10.2 절차: SHA 하나 · 대상 하나를 확정하는 단계가 있고, 길마다 실행 생성과 Verify 성공까지 확인한다. 대상 해석 규칙(`deploy.yml:12–23, 66–75`)과 명령을 `deploy.yml` · `sync-bundle.sh` · `version-bump.sh` · `service.sh`와 대조 | 문서 (RN-0 리뷰) | A47 | R19 | RN-0 |
| V6.1 | 두 카드 중 고른 카드의 트리만 멈춤 · 재개, (pid, 시작 시각) 확인을 노드에서 | CI + 실측 | A48 | R21 | RN-6 |
| V7.1 | 알려진 diff · PR · 파일 내용 일치, 남의 것 · 루트 밖 거절 | 단위 + 실측 | A49 | R9, R21 | RN-7 |
| V8.1 | 재시작 뒤 복원 · 되감기 · 요약 fork, 미러가 불완전하면 성공으로 표시하지 않음 | 단위 + 실측 | A50 | R20, R21 | RN-8 |
| V9.1 | 허용 루트 안의 실제 체크아웃만 선택, 링크로 루트 밖에 못 나감 — 구현 #1540: 허용 루트는 노드 주인만(등록부 `allowedRoots`, 16), 노드 사실로 판단(링크 없는 실제 경로 · `/` · 홈과 그 위 · 에이전트 홈 · 작업 루트와 겹침 거절), 체크아웃은 첫 노드 턴 전에만(배치 · 미고정 카드, 또는 카드 없는 스레드의 새 카드 — 24시간) · git 맨 위이고 git 폴더가 그 안(연결된 worktree · 하위 모듈 거절로 좁힘) · 노드의 한 체크아웃에 살아 있는 카드 하나, 스폰마다 노드가 다시 확인 | 단위 + CI 실CLI | A51 | D6 | RN-9 — `src/remote-node/__tests__/node-checkout.real-cli.test.ts` · `node-checkouts.test.ts` · `packages/soma-agent/src/__tests__/checkout.test.ts` · `node-handler.checkout.test.ts` 외 |
| V10.1 | 단절 전후 누락 · 중복 0 또는 명시적 실패(RN-10b: `turn-link.test.ts` · `hub.resume.test.ts` · `node-turns.resume.test.ts` · `turn-resume.e2e.test.ts`), 버전 불일치 노드 배치 금지, 검증 실패 업데이트는 기존 버전 유지 | CI + 실측 | A52 | R11, R12 | RN-10 |

결정마다 시험(빈 칸 0 — RN-0 게이트):

| 결정 | 내용 | 시험 |
|---|---|---|
| D1 | 자르는 위치 = CLI 프로세스 | V1.1 · V1.2 · V1.3 · V1.5 · V4a.4 · VM.1 · VM.2 |
| D2 | git = 봇 토큰 helper | V4a.3 · VM.1 |
| D3 | 노드 샌드박스 기본 켬(주인 스위치 = 쓰기 루트 · 네트워크 목록 끔, OS 층은 남음 — #1564 리뷰 2라운드) | V4c.1 · V5.3 · V5.6 |
| D4 | 관리자 모드 지시 = 메인과 같음 | V3.5 |
| D5 | 개인 노드 한도 없음 | V3.3 |
| D6 | 작업 폴더 | V4c.1 · V4c.2 · V9.1 |
| D7 | 쓰기 경계 = 노드 사실 + 메인 판단 | V5.1 · V5.2 · V5.3 |
| R1 | 순서 · 사용자 스위치 맨 끝 | V0.1 · V4a.5 · VM.1 |
| R2 | 스위치 둘 | V1.11 · V2.6 · V4a.5 · V5.4 |
| R3 | 노드는 비신뢰 | V1.1 · V1.10 · V4a.1 · VM.4 |
| R4 | 통과 기록 · 1회 소비 · pass는 허용 아님 | V4b.1 · V4b.2 · V4b.5 |
| R5 | 메인 안 SDK MCP | V1.3 · V4b.2 |
| R6 | MCP 중계 종단 | V4b.1 · V4b.3 |
| R7 | LLM 프록시 · 턴 토큰 | V4a.2 |
| R8 | git 자격 · 발급 원장 | V2.4 · V4a.3 |
| R9 | 파일 다리 | V4b.4 · V7.1 |
| R10 | 전선 env 허용 목록 | V1.10 · V4a.1 · V4b.3 · VM.4 |
| R11 | RN-1 판정 = 실제 CLI | V1.1 · V1.2 · V1.3 · V1.4 · V1.5 · V1.6 · V1.12 · V10.1 |
| R12 | 원격 자식 · 중복 금지 · 단절 | V1.4 · V1.8 · V1.9 · V2.5 · V2.8 · V2.9 · V10.1 |
| R13 | cwd는 노드에 실재 | V1.7 |
| R14 | 골든 시험 | V1.11 |
| R15 | RN-5 전 쓰기 거절 | V1.1 · V4a.6 |
| R16 | 관리자 턴 | V5.6 · V3.5 |
| R17 | 배치 규칙 | V4a.4 · V5.5 · V3.1 · V3.2 · V3.4 |
| R18 | 등록 · 노드 수명 | V2.1 · V2.2 · V2.3 · V2.4 · V2.5 · V2.6 · V2.7 · V2.8 |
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
5. 재기동 뒤 판정(A46 · VD.1). 로그 줄 개수를 세지 않는다 — 카드 하나를 같은 식별자로 끝까지 따라간다:
   - (a) 2에서 적어 둔 카드들이 완료 · 재개 · 중단 표시 중 하나이고, 같은 카드의 턴이 두 번 돌지 않았다.
   - (b) 배포 뒤 새로 생긴 서로 다른 두 카드(배치 없음)를 고르고, 각각 `sessionKey` 하나로 다음을 대조한다: 로컬 배치(배치 기록 없음 ·
     카드의 노드 배지 = 메인 노드) → 턴 시작(카드가 작업 중이 됨) → 턴 종료(같은 `sessionKey`의 정상 종료 줄과 카드의 종료 상태). 정상 종료 줄은 두 형태 모두
     인정한다: `A turn result reached the renderer`(info)와, 렌더러를 오래 기다렸을 때의 `A turn result waited for the renderer`(warn) —
     `claude-handler.ts:1613–1616`, 둘 다 필드 `sessionKey`. `STARTING QUERY` 줄(`build-stream-options.ts:1019–1027`)은
     대조 키로 쓰지 않는다: 그 줄의 `sessionId`는 새 세션에서 비어 있을 수 있다(SDK 세션 id는 첫 init 메시지에서야 붙는다 —
     `claude-handler.ts:2416–2418`).
   - (c) 그 배포 실행의 Verify가 성공했다.
6. 디스패처가 돌아오지 않으면 그 자체가 실패 신호다 → 10.2.

### 10.2 사람용 되돌리기 (봇 없이)

언제: 배포 뒤 봇이 응답하지 않는다 · Verify가 실패했다 · 새 세션이 시작되지 않는다 · 원격 기능이 메인 경로를 깨뜨렸다. 필요한 것:
저장소 쓰기 권한, dev 호스트의 셸(0 · B-1), repo Actions 변수를 읽을 권한(1 · B-2), (A의 `gh workflow run`은) actions 쓰기 권한.

대상 해석 규칙(`.github/workflows/deploy.yml`, 사실대로):

| 길 | 배포되는 커밋 | 대상 | 빈 대상이면 | 근거 |
|---|---|---|---|---|
| `repository_dispatch` `deploy-dev` | 그 순간의 기본 브랜치(main) HEAD, preview 채널만 | `client_payload.targets`(쉼표로 구분한 러너 라벨) | 실행 실패 — dev 호스트 전부로 번지지 않는다 | `deploy.yml:17–23`, 검사 `:48–56` |
| `workflow_dispatch` (`gh workflow run deploy --ref main`) | `--ref`의 HEAD, preview 채널(`deploy/prod`가 아니면) | 입력 `targets` | 채널의 대상 **전부** | `deploy.yml:12–16` |
| `deploy/dev` push | push한 커밋, preview 채널 | repo 변수 `PREVIEW_PUSH_TARGETS` | 변수가 없거나 비면 preview 대상 **전부**(일괄 배포 호스트 포함) | `deploy.yml:71–75` |

어느 길이든 목록(`PREVIEW_DEPLOY_TARGETS`)에 없는 라벨이 하나라도 있으면 실행이 실패한다. 실행은 ref마다 하나만 돈다
(`concurrency: deploy-<ref>`, `cancel-in-progress: true` — 같은 ref로 두 번 보내면 먼저 것이 취소된다).

**0. 원격 코드만 의심되면 스위치를 끈다 (가장 빠름, RN-2b 이후).** dev 호스트 배포 디렉터리(`/opt/soma-work/dev`)의 `config.json`에서
`remoteNodes.registration` · `remoteNodes.dispatch`를 `false`로 바꾸고 재시작한다:

```bash
./scripts/service.sh dev restart
./scripts/service.sh dev status
./scripts/service.sh dev logs stderr 100
```

꺼진 스위치는 원격 모듈을 로드하지 않으므로(R2) 원격 코드의 문제는 여기서 멈춘다. 배치 없는 경로(스포너 · 옵션) 자체가 깨졌으면
효과가 없다 → 1.

**1. 확정한다 — 되돌릴 SHA 하나, 대상 호스트 하나.** 나머지 단계는 이 두 값만 쓴다.

```bash
gh variable get PREVIEW_DEPLOY_TARGETS --repo 2lab-ai/soma-work   # 줄마다 {러너 라벨}:{배포 디렉터리}
TARGET_LABEL=<dev 호스트 줄의 러너 라벨 하나>                       # 쉼표 없이 하나
```

- A안(권장 — main에서 되돌림): `BAD_SHA` = 문제 PR이 main에 남긴 커밋(`git log --oneline origin/main`, 제목 끝 `(#<PR>)`). 배포할
  `DEPLOY_SHA`는 revert가 main에 들어간 뒤의 `origin/main` HEAD다(A-3에서 확정).
- B안(main은 그대로 두고 직전 버전으로): `DEPLOY_SHA` = dev 호스트의 `dist/previous-version.json`의 `commitHash`(B-1).

**A안 — revert PR 머지 → `origin/main`에서 DEPLOY_SHA 확인 → deploy-dev 디스패치(대상 하나) → 실행의 headSha · Verify 확인.**
`repository_dispatch`는 로컬 브랜치를 쓰지 않는다 — 그 순간의 원격 main HEAD를 배포한다. 그래서 로컬 main을 고치지 않고, 끝은 실행의
`headSha`와 `DEPLOY_SHA`의 대조다.

```bash
# A-1. revert 브랜치
git fetch origin
git switch -c revert/<PR> origin/main
git revert <BAD_SHA>                          # 스쿼시 머지는 보통 커밋. 진짜 머지 커밋이면: git revert -m 1 <BAD_SHA>
git push -u origin revert/<PR>
# A-2. revert PR을 열어 main에 머지한다 (PR 화면의 Revert 버튼으로 만든 PR도 같다)
# A-3. DEPLOY_SHA 확정 — 로컬 브랜치는 건드리지 않는다
git fetch origin
git log -1 --format='%H %s' origin/main       # 제목이 Revert "…(#<PR>)"인지 본다
DEPLOY_SHA=$(git rev-parse origin/main)
# A-4. 디스패치 — 대상 하나
gh api repos/2lab-ai/soma-work/dispatches -f event_type=deploy-dev -f "client_payload[targets]=$TARGET_LABEL"
#      actions 쓰기 권한이 있으면 같은 효과(이때 targets를 비우면 dev 호스트 전부다):
#      gh workflow run deploy --repo 2lab-ai/soma-work --ref main -f confirm=deploy -f targets="$TARGET_LABEL"
# A-5. 실행이 생겼는지 — 그 실행의 headSha가 DEPLOY_SHA인지
gh run list --repo 2lab-ai/soma-work --workflow deploy.yml --limit 5 \
  --json databaseId,event,headSha,status,createdAt
# A-6. 끝까지 보고 Verify를 확인
gh run watch <run-id> --repo 2lab-ai/soma-work --exit-status
gh run view <run-id> --repo 2lab-ai/soma-work --json jobs \
  --jq '.jobs[] | {name, verify: [.steps[] | select(.name == "Verify") | .conclusion]}'
```

- A-5에서 event가 `repository_dispatch`(또는 `workflow_dispatch`)이고 `headSha`가 `DEPLOY_SHA`인 실행이 없으면 — 디스패치가 거절됐거나 그
  사이에 다른 커밋이 main에 들어갔다 — 1부터 다시 확정한다.
- A-6에서 `Deploy t<n>` 잡의 Verify가 `success`여야 한다. 그다음 10.1의 5 (b)로 새 카드 두 장을 대조한다.
- 세 번째 길 `git push origin "$DEPLOY_SHA:refs/heads/deploy/dev"`(로컬 main이 아니라 확정한 SHA를 민다)는 B-2(변수가 대상 하나인지)와
  B-3(ref가 바뀌는지)을 먼저 한다. deploy/dev가 main보다 앞서 있거나
  갈라져 있으면(예: B를 쓴 뒤) fast-forward가 아니어서 거절되고 `--force`가 필요하다 — B-4의 경고가 그대로 적용된다.

**B안 — 직전 버전 커밋을 deploy/dev push로 (main은 그대로).** 먼저 사실: 이전 번들 파일은 남아 있지 않다. `sync-bundle.sh`는
`deploy/protected-paths.txt`(`.env` · `config.json` · `data/` · `logs/` · `plugins/` · `secrets/` …) 밖의 최상위 항목을 지운 뒤 새 번들을
복사하고, 번들을 실은 draft release(`deploy-bundle-<run>-<attempt>`)는 실행 끝의 cleanup-bundle이 지운다. 남는 것은
`dist/previous-version.json` — 바뀌기 전 버전의 `version.json` 사본(`version` · `tag` · `commitHash`, 원래는 릴리스 노트용)이다. 같은 번들을
다시 돌린 실행이면 첫 실행이 쓴 것을 이어 둔다. 그래서 "복원" = 그 커밋을 다시 빌드해 배포하는 것이다.

```bash
# B-1. dev 호스트, 배포 디렉터리에서 DEPLOY_SHA 확정
node -p "const v = require('./dist/previous-version.json'); v.commitHash + ' ' + v.tag"
DEPLOY_SHA=<위 commitHash>
# B-2. push 경로의 대상이 하나인지 — 비어 있지 않고, 라벨 하나이고, TARGET_LABEL과 같아야 한다
gh variable get PREVIEW_PUSH_TARGETS --repo 2lab-ai/soma-work
# B-3. ref가 실제로 바뀌는지 — 이미 DEPLOY_SHA면 push는 아무것도 바꾸지 않아 실행이 시작되지 않는다
git ls-remote origin refs/heads/deploy/dev
# B-4. push
git fetch origin
git push --force origin "$DEPLOY_SHA:refs/heads/deploy/dev"
# B-5. 실행 생성(event push, headSha = DEPLOY_SHA)과 Verify — A-5 · A-6과 같은 명령
```

- B-2가 비어 있거나(= preview 대상 전부, 일괄 배포 호스트 포함) 라벨이 둘 이상이거나 `TARGET_LABEL`과 다르면 B를 쓰지 않는다 — A로 간다
  (변수를 고칠 권한이 있으면 고친 뒤 B-2부터).
- B-3에서 deploy/dev가 이미 `DEPLOY_SHA`면 B로는 배포가 일어나지 않는다 — A로 간다.
- **`--force` 경고**: deploy/dev를 과거 커밋으로 되돌려 쓴다. 그 뒤 누구의 `git push origin main:deploy/dev`도 fast-forward가 아니라 거절되고,
  다시 `--force`로 밀면 main(문제 커밋 포함)이 그대로 배포된다. deploy/dev에 force push가 막혀 있으면 B는 불가 — A로 간다.
- `version-bump.sh`는 HEAD가 직전 태그의 조상이면 `isRollback: true`와 "⏪ <직전 태그>에서 <대상 태그>(으)로 롤백" 릴리스 노트를 쓴다.
- main에는 문제 커밋이 그대로 있어 다음 배포가 다시 가져온다 — B 뒤에는 A를 한다.

노드 쪽: 되돌린 메인에 원격 코드가 없으면 노드 에이전트는 연결에 실패하고 백오프로 다시 시도할 뿐이다 — 노드에서 할 일은 없다. 노드의
CLI는 연결이 끊긴 순간 이미 죽었다(R12).
