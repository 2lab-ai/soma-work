---
name: zcheck
description: "Use when work looks done and before asking the user for approval, or when local:z phase3 reaches the post-implementation gate after zwork opened a PR. Triggers: 'zcheck'."
---

# zcheck — Post-Implementation Verification Gate

PR이 mergeable 상태가 될 때까지 루프

## Input

- PR URL or `owner/repo#number`

## Step 0: Update branch

1. base branch로 새로 `rebase` 한다. 충돌이 발생하면 충돌을 처리한다.
2. Invoke `local:simplify` (fix mode) on the `origin/main...HEAD` diff.

## Step 1: CI Must Pass

**`gh pr checks` 사용 금지** — bot 토큰에서 GraphQL `statusCheckRollup` 권한 부족으로 실패함.

샌드박스 `gh`가 TLS로 실패하는 세션(비-admin)에서는 아래 `gh` 명령마다 `mcp__dev-tools__gh`를 같은 인자의 argv 배열로 호출한다 — 샌드박스 밖에서 bot으로 실행되고, 저장소 명령은 `-R owner/name`(`--repo`)이 필요하며, 거부된 명령은 무엇을 대신 쓸지 알려 준다.

```bash
# Actions API 사용
gh run list --branch <BRANCH> --repo <OWNER/REPO> --limit 1 --json status,conclusion,databaseId -q '.[0]'
```

- **in_progress:** 30초마다 폴링.
- **failed:** `gh run view <RUN_ID> --repo <OWNER/REPO> --log-failed`로 진단 → fix → commit+push
- 병렬 작업: step 2를 병렬로 처리한다. 하지만 이 CI가 완료 되면 반드시 다시 Step 2작업을 해야한다. CI가 새 코드 리뷰 커멘트를 추가할 수 있다.
- **success:** Step 2으로.

## Step 2: Resolve All PR Review Comments

1. `local:github-pr`로 리뷰 코멘트 가져오기.
2. Unresolved 쓰레드마다 심각도로 나눈다:
   - **P0/P1, 또는 심각도 태그 없음** → 코드 확인 → 수정 필요시 fix+commit+push+reply+resolve, 이미 해결됐으면 reply+resolve.
   - **P2/P3 태그** (`[P2]`·`[P3]`, `P2 Badge` 등) → 이 PR에서 코드를 고치지 않는다. PR당 **후속 이슈 하나**에 쓰레드 링크를 모으고(이미 있으면 그 이슈에 추가), 쓰레드마다 그 이슈 링크로 reply+resolve.
3. 0 unresolved까지 루프. P2/P3 이관은 코드 변경이 아니므로 Step 1 재시작을 일으키지 않는다.
4. **결과로 처리한다.** 고치고 확인한 지적의 reply는 결과 한 줄, 곧 고친 커밋 SHA만 남기고 resolve한다. 설명이나 감사 인사는 붙이지 않는다. 받지 않는 지적은 이유 한 문장으로 reply하고 resolve한다. 사람이 읽을 것은 결과뿐이다.
5. **자동 리뷰어(봇)와의 왕복은 PR당 3라운드까지.** 라운드 하나는 `[bot]` 작성자(coderabbit, codex 등)의 지적에 응답해 push한 한 번이다. 라운드는 PR 타임라인(봇 리뷰 뒤의 push)으로 세므로 세션이 바뀌어도 이어진다. 3라운드 뒤 새로 온 봇 지적 중 P2/P3·스타일 지적은 코드를 고치지 않고, 후속 이슈 하나에 모아 그 링크로 reply+resolve한다. P0/P1(정확성·보안·데이터 손실) 또는 태그 없는 지적은 상한과 무관하게 위 2번대로 확인한다. 실제 결함이면 고치고, 아니면 이유 한 문장으로 resolve한다. 결함을 후속 이슈로 미루고 READY를 내지 않는다. Step 4 READY 보고에는 상한 때문에 미룬 봇 지적 수와 그 후속 이슈 링크를 적는다. 사람의 지적은 이 상한이 없다.


## Step 3: 유저 설득 (`local:using-ssot` Hook 4)

`local:using-ssot` Hook 4의 ztrace 단일-pass 규율을 적용한다.

**Trivial 단축.** SSOT-TASK-TREE의 `ssot-task` 수 == 1 이고 PR body에 `Closes #<issue>` (또는 자격 있는 Case A escape) 가 있으면 다음만으로 Step 3 끝:
- RED→GREEN 테스트 출력 1줄 인용 + 매핑된 ssot-task ID = `T1`.
- ztrace 표 생략 (1행 = PR title 재진술이라 무의미).

**일반 경로** (`ssot-task` ≥ 2 또는 tier ≥ medium):

1. **Coverage check.** 세션의 final SSOT-TASK-TREE를 가져온다 (handoff payload 또는 phase0에서 생성).
2. **`local:ztrace`를 PR에 한 번만 호출** — SSOT-TASK-TREE 전체를 scenario 입력으로. ztrace가 내뱉는 scenario ID를 ssot-task ID에 1:N으로 매핑한다. ssot-task 마다 별도 ztrace 호출 금지.
3. 각 `ssot-task`마다 다음 3줄로 표를 채운다:
   - **Requirement** — SSOT 원문 인용.
   - **Covered by** — PR의 검증 가능한 artifact (commit SHA / file:line / 테스트 이름). 자유 서술 금지 — reviewer가 클릭할 수 있는 항목만.
   - **ztrace scenario(s)** — 위 단일 pass에서 매핑된 scenario ID + 콜스택 요약.
4. **Blocking gap.** `Covered by` 빈칸·prose-only 또는 매핑된 ztrace scenario가 0개인 ssot-task가 한 개 이상이면 approve 요청 금지 — gap을 유저에게 보고하고 Step 0(rebase + simplify)으로 복귀하거나 `local:z` phase1로 escalate.
5. Coverage가 완전하면 Step 4 — 설득 메시지 본문은 위 3줄 × ssot-task 개수의 표 + ztrace 요약.

tier ≤ `small`로 ztrace가 과한 경우: RED→GREEN 테스트 출력을 ztrace 대체로 허용. 1:N 매핑 규율은 유지.

## Step 4: Readiness Verdict & Approve Handoff

**zcheck 자체는 approve/merge를 실행하지 않는다** (`local:using-z` 라우팅표: approve는 `local:z` phase4 소유). zcheck의 산출물은 **readiness 판정**이다:

1. Coverage 완전 + CI green + unresolved 0 → **READY** 판정. 유저에게 **PR 링크** + 리뷰 코멘트 해결 수, CI 상태, 변경 범위를 첨부해 `local:UIAskUserQuestion`으로 approve 여부를 묻는다 — 이 질문은 `local:z` phase4 approve 게이트를 대행하는 것이며, 머지·`local:es` 진행은 유저 approve 후 `local:z` phase4/5 절차가 이어받는다. **autoz 하에서는 이 질문을 생략한다** (autoz Rule 4) — READY 판정만 반환하고, approve는 autoz Rule 8 trinity 리뷰 게이트 통과 후 autoz Rule 5가 직접 수행한다.

옵션 텍스트는 `../UIAskUserQuestion/templates/zcheck-pr-approve.json` 템플릿을 그대로 사용한다 (question / context / choices A~D 전부 그 파일이 단일 진실원 — 여기서 재정의하지 않는다). 각 옵션의 의미만 요약:
- Option A: approve — 이후 머지 → `local:es` → 다음 phase는 `local:z` phase4/5가 절차대로 수행 (RATE +1).
- Option B: `local:ztrace` 재실행 요청, 더 엄격한 브리핑 (RATE -2).
- Option C: `local:zcheck` 재실행 요청, CI 체크부터 다시 (RATE -3).
- Option D: `local:z` 처음부터 재실행 요청, 빠진 절차 복구 (RATE -5).


## Invariants

- Unresolved 코멘트 있으면 approve 요청 금지.
- CI 실패 중이면 approve 요청 금지.
- **미커버 `ssot-task`가 있으면 approve 요청 금지** (Step 3 Coverage check).
- 코드 변경 → Step 1 재시작.
