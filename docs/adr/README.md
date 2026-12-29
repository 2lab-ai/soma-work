# Architecture Decision Records

ADR은 repo 전반에 영향을 주고 되돌리기 어려운 결정을 기록한다. 작은 구현 중 선택, switching-cost 판단, 테스트 순서 같은 내용은 각 feature의 `Auto-Decisions` 표에 둔다.

## ADR 규칙

- 파일명: `000N-short-title.md`
- 필수 필드: Status, Date, Context, Decision, Consequences, Evidence
- Status 값: `Proposed`, `Accepted`, `Superseded`, `Rejected`
- Superseded이면 새 ADR 링크를 남긴다.
- code path, spec, trace, PR/issue, 외부 자료 링크를 함께 남긴다.

## ADR Index

| ID | Status | Date | Decision |
|----|--------|------|----------|
| [0001](./0001-documentation-system-of-record.md) | Accepted | 2026-05-18 | `docs/README.md`, dated research, completion ledger, ADR index를 문서 system-of-record로 둔다. |
| [0002](./0002-agent-runtime-port-pass1.md) | Accepted | 2026-05-26 | `src/agent-runtime/`에 Claude Code SDK 호출 포트를 두고, one-shot 헬퍼는 포트만 의존. ACP 마이그레이션 다중-패스 1단계. |
| [0003](./0003-session-process-monitor.md) | Accepted | 2026-11-23 | 세션의 Claude Code 프로세스 트리를 SDK spawn 훅에서 세션에 묶고, 노드 단위 스냅샷(`ProcessHost`)으로 보고한다 — 워커 노드 분배의 입력. |
| [0004](./0004-remote-execution-node.md) | Proposed | 2026-11-30 | 작업 카드의 Claude Code CLI 프로세스를 소유자의 맥(노드)에서 돌리고 판단·권한·기록은 메인에 둔다. 노드는 비신뢰 — 메인에 닿는 통로는 메인 끝에서 강제, 노드는 메인의 장기 자격증명을 받지 않는다. RN-1 실측 뒤 Accepted. |
| [0005](./0005-projects-own-memory.md) | Accepted | 2026-12-25 | 사용자의 프로젝트는 봇만 여는 저장소(`DATA_DIR/project-vault`)에 자기 메모리를 갖는다. 어느 작업이 어느 프로젝트의 것인지는 기록 파일의 이름이 정하고 바뀌지 않으며, 읽지 못하면 작업을 돌리지 않는다. 프로젝트 작업에는 개인 메모리를 닫고, 메인 호스트의 샌드박스 안에서만 돈다. 로그인한 모두가 진행을 보고, 지시는 소유자와 소유자가 허락한 사람의 말로만 돈다(2026-12-27 고침). |
| [0006](./0006-project-chat.md) | Accepted | 2026-12-28 | 프로젝트마다 채팅 하나. 채팅은 Slack 세션이 아니라 프로젝트 저장소의 대화이고, 거기서 답하는 모델은 작업을 찾고 · 읽고 · 시키는 호스트 도구만 갖는다. 글 · 작업의 사건 · 지시가 한 파일 · 한 번의 쓰기라서 봇이 언제 죽어도 보고가 정확히 한 번 남는다. |

## Embedded Decision Sources

기존 문서에는 ADR 이전의 decision log가 많이 들어 있다. 새 ADR 작성 전에는 아래 문서를 먼저 확인한다.

| 영역 | 문서 |
|------|------|
| Facade/SRP/pipeline architecture | [../architecture.md](../misc/reference/architecture.md), [../workflow.md](../misc/reference/workflow.md) |
| Slack Block Kit/API guardrails | [../slack-block-kit.md](../misc/reference/slack-block-kit.md) |
| Handoff entrypoints/budget/safe-stop | [../archive/features/handoff-entrypoints/spec.md](../archive/features/handoff-entrypoints/spec.md), [../archive/features/handoff-budget/spec.md](../archive/features/handoff-budget/spec.md), [../archive/features/dispatch-safe-stop/spec.md](../archive/features/dispatch-safe-stop/spec.md) |
| PR issue precondition guard | [../archive/features/pr-issue-precondition/spec.md](../archive/features/pr-issue-precondition/spec.md) |
| Turn end surface guarantee | [../turn-end-surface-guarantee/trace.md](../current/plans/turn-end-surface-guarantee/trace.md) |
| Docs cleanup/gardening | [../archive/features/docs-cleanup/spec.md](../archive/features/docs-cleanup/spec.md), [../archive/features/project-gardening/spec.md](../archive/features/project-gardening/spec.md) |

## When To Promote To ADR

Promote a decision when at least one condition is true:

- It changes the repo-wide documentation, testing, deployment, or agent workflow contract.
- It creates a new top-level directory or changes where future work should live.
- It sets a policy future agents must follow across unrelated tasks.
- It supersedes a previous architecture or operational decision.

Do not promote one-off bugfix details, temporary investigation notes, or local test decisions.
