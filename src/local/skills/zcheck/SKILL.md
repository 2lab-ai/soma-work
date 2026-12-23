---
name: zcheck
description: "Use when work looks done and before asking the user for approval, or when zworkflow:z phase3 reaches the post-implementation gate after zwork opened a PR. Triggers: 'zcheck'."
---

# zcheck — Post-Implementation Verification Gate

PR이 mergeable 상태가 될 때까지 루프

## Input

- PR URL or `owner/repo#number`
- 작업 크기(tier) — z phase0이 정한 값은 코드를 쓰기 전의 추정이라 Step 0에서 실제 diff로 다시 잰다. 아래에서 "큰 작업"은 다시 잰 크기가 xlarge 이상이거나 에픽의 서브이슈다.

## Step 0: Update branch

1. base branch로 새로 `rebase` 한다. 충돌이 발생하면 충돌을 처리한다.
2. **실제 diff로 크기를 다시 잰다.** `git diff --numstat origin/<base>...HEAD`에서 lockfile과 생성된 파일을 뺀 추가·삭제 줄 수로, `zworkflow:decision-gate` §Sizing 표에서 줄 수가 가장 가까운 tier를 고른다. 이 값은 리뷰 양만 정한다. 이슈와 에픽을 나눈 방식은 바꾸지 않는다.
   - 큰 작업인데 `zworkflow:zwork`의 [xlarge/epic] 단계를 거친 기록이 없으면, 끝난 diff에도 할 수 있는 두 단계인 `stv:verify`와 `zworkflow:review-pr`을 지금 돌린다. 횟수와 끝은 zwork §When a loop is used up을 따르고, 끝내 실패하면 READY를 내지 않는다.
3. **큰 작업이면** `zworkflow:simplify` (fix mode)를 `origin/main...HEAD` diff에 돌린다. 그보다 작으면 Step 2.5의 리뷰 하나가 군더더기까지 본다.

## Step 1: CI Must Pass

**`gh pr checks` 사용 금지** — bot 토큰에서 GraphQL `statusCheckRollup` 권한 부족으로 실패함.

샌드박스 `gh`가 TLS로 실패하는 세션(비-admin)에서는 아래 `gh` 명령마다 `mcp__dev-tools__gh`를 같은 인자의 argv 배열로 호출한다 — 샌드박스 밖에서 bot으로 실행되고, 저장소 명령은 `-R owner/name`(`--repo`)이 필요하며, 거부된 명령은 무엇을 대신 쓸지 알려 준다.

```bash
# Actions API 사용
gh run list --branch <BRANCH> --repo <OWNER/REPO> --limit 1 --json status,conclusion,databaseId -q '.[0]'
```

- **in_progress:** 30초마다 폴링.
- **failed:** `gh run view <RUN_ID> --repo <OWNER/REPO> --log-failed`로 진단 → fix → commit+push
- 병렬 작업: CI가 도는 동안 Step 2를 병렬로 처리한다. CI가 새 코드 리뷰 코멘트를 추가할 수 있으므로, CI가 끝나면 Step 2를 다시 본다.
- **success:** Step 2으로.

## Step 2: Resolve All PR Review Comments

1. `zworkflow:github-pr`로 리뷰 코멘트 가져오기.
2. Unresolved 쓰레드는 심각도와 무관하게 이 PR에서 끝낸다. 후속 이슈로 넘기지 않는다 — 이 코드를 보고 있는 지금 고치는 것이 가장 싸다.
   - **P0/P1, 또는 심각도 태그 없음** → 코드 확인 → 수정 필요시 fix+commit+push+reply+resolve, 이미 해결됐으면 reply+resolve.
   - **P2/P3 태그** (`[P2]`·`[P3]`, `P2 Badge` 등) → 이 PR에서 고치거나, 받지 않으면 이유 한 문장으로 reply+resolve.
3. 0 unresolved까지 루프. 고칠 것은 한 묶음으로 모아 한 번에 push한다 — push마다 CI와 봇 리뷰가 다시 돈다. 코드 변경이 없는 처리(reply+resolve)는 Step 1을 다시 부르지 않는다.
4. **결과로 처리한다.** 고치고 확인한 지적의 reply는 결과 한 줄, 곧 고친 커밋 SHA만 남기고 resolve한다. 설명이나 감사 인사는 붙이지 않는다. 받지 않는 지적은 이유 한 문장으로 reply하고 resolve한다. 사람이 읽을 것은 결과뿐이다.
5. **자동 리뷰어(봇)와의 왕복은 PR당 3라운드까지.** 라운드 하나는 `[bot]` 작성자(coderabbit, codex 등)의 지적에 응답해 push한 한 번이다. 라운드는 PR 타임라인(봇 리뷰 뒤의 push)으로 세므로 세션이 바뀌어도 이어진다. 3라운드 뒤에 남은 P2/P3·스타일 지적은 마지막 한 묶음으로 끝낸다: 고칠 것은 한 번에 고쳐 push하고, 나머지는 이유 한 문장으로 resolve한다. 그 push에 새로 달린 P2/P3·스타일 봇 지적은 코드를 고치지 않고 이유 한 문장으로 resolve한다. P0/P1(정확성·보안·데이터 손실) 또는 태그 없는 지적은 상한과 무관하게 위 2번대로 확인한다. 실제 결함이면 고치고, 아니면 이유 한 문장으로 resolve한다. 결함을 남겨 두고 READY를 내지 않는다. Step 4 READY 보고에는 받지 않은 봇 지적 수와 이유를 적는다. 사람의 지적은 이 상한이 없다.

## Step 2.5: 머지 전 리뷰 한 번

CI가 green이고 unresolved가 0이면 머지될 diff를 `zworkflow:trinity`로 리뷰한다. **`zworkflow:autoz`에서는 건너뛴다** — autoz Rule 8 게이트가 이 리뷰다. 같은 diff를 이미 통과시킨 `zworkflow:trinity` 체인 리뷰(패널, 또는 `trinity-fallback`으로 기록된 패널리스트 하나)가 있으면 그것을 쓴다. 리뷰 봇이 지적 없이 지나간 것은 이 리뷰가 아니다 — 봇은 SSOT-TASK-TREE를 받지 않아 스펙 일치를 보지 못한다. 유저가 승인 질문에서 보류를 골랐으면 같은 diff라도 새로 받는다.

브리프에는 PR diff 전체, SSOT-TASK-TREE, RED→GREEN 출력을 넣고 세 가지를 한 번에 묻는다:

- **스펙 일치** — `ssot-task`마다 요건이 채워졌는가. 시키지 않은 가정·기능이 들어갔거나, 방향이 달라졌거나, 빠진 것이 있는가.
- **버그** — 기준은 `zworkflow:oracle-reviewer` Part 2.
- **군더더기** — 태그는 `zworkflow:simplify` §Review format (`delete` / `stdlib` / `native` / `yagni` / `shrink`).

지적은 Step 2와 같이 처리한다. P0/P1이거나 태그가 없으면 고치고 Step 1로 돌아가, 바뀐 diff로 다시 리뷰받는다. P2/P3은 한 묶음으로 고치거나 이유 한 문장으로 받지 않는다. 그 묶음이 코드를 바꾸면 한 번 더 리뷰받는다 — 머지되는 diff가 리뷰받은 diff여야 한다. 그때 나온 P2/P3은 고치지 않고 이유 한 문장으로 받지 않는다. 리뷰어를 하나도 못 구하면(`trinity` §Fallback chain 3) READY를 내지 않는다.

통과하면 그 diff의 head 커밋 SHA(40자)를 적어 둔다. 머지는 이 커밋에만 한다.

큰 작업은 이 리뷰에 더해 `zworkflow:zwork`의 [xlarge/epic] 단계를 거쳤거나 Step 0에서 보충했다.

## Step 3: 유저 설득 (`zworkflow:using-ssot` Hook 4)

`zworkflow:using-ssot` Hook 4의 ztrace 단일-pass 규율을 적용한다.

**Trivial 단축.** SSOT-TASK-TREE의 `ssot-task` 수 == 1 이고 PR body에 `Closes #<issue>` (또는 자격 있는 Case A escape) 가 있으면 다음만으로 Step 3 끝:
- RED→GREEN 테스트 출력 1줄 인용 + 매핑된 ssot-task ID = `T1`.
- ztrace 표 생략 (1행 = PR title 재진술이라 무의미).

**일반 경로** (`ssot-task` ≥ 2 또는 tier ≥ medium):

1. **Coverage check.** 세션의 final SSOT-TASK-TREE를 가져온다 (handoff payload 또는 phase0에서 생성).
2. **`zworkflow:ztrace`를 PR에 한 번만 호출** — SSOT-TASK-TREE 전체를 scenario 입력으로. ztrace가 내뱉는 scenario ID를 ssot-task ID에 1:N으로 매핑한다. ssot-task 마다 별도 ztrace 호출 금지.
3. 각 `ssot-task`마다 다음 3줄로 표를 채운다:
   - **Requirement** — SSOT 원문 인용.
   - **Covered by** — PR의 검증 가능한 artifact (commit SHA / file:line / 테스트 이름). 자유 서술 금지 — reviewer가 클릭할 수 있는 항목만.
   - **ztrace scenario(s)** — 위 단일 pass에서 매핑된 scenario ID + 콜스택 요약.
4. **Blocking gap.** `Covered by` 빈칸·prose-only 또는 매핑된 ztrace scenario가 0개인 ssot-task가 한 개 이상이면 approve 요청 금지 — gap을 유저에게 보고하고 Step 0으로 복귀하거나 `zworkflow:z` phase1로 escalate.
5. Coverage가 완전하면 Step 4 — 설득 메시지 본문은 위 3줄 × ssot-task 개수의 표 + ztrace 요약.

tier ≤ `small`로 ztrace가 과한 경우: RED→GREEN 테스트 출력을 ztrace 대체로 허용. 1:N 매핑 규율은 유지.

## Step 4: Readiness Verdict & Approve Handoff

**zcheck 자체는 approve/merge를 실행하지 않는다** (`zworkflow:using-z` 라우팅표: approve는 `zworkflow:z` phase4 소유). zcheck의 산출물은 **readiness 판정**이다:

1. Coverage 완전 + CI green + unresolved 0 + 머지 전 리뷰 통과(Step 2.5; autoz에서는 이 다음에 도는 Rule 8) → **READY** 판정. 유저에게 **PR 링크** + **리뷰받은 커밋 SHA** + 리뷰 코멘트 해결 수, CI 상태, 변경 범위를 첨부해 `zworkflow:UIAskUserQuestion`으로 approve 여부를 묻는다 — 이 질문은 `zworkflow:z` phase4 approve 게이트를 대행하는 것이며, 유저 approve 뒤의 머지와 `zworkflow:es`는 `zworkflow:z` phase4 step 4와 phase5가 이어받는다. **autoz 하에서는 이 질문을 생략한다** (autoz Rule 4) — READY 판정만 반환하고, approve는 autoz Rule 8 trinity 리뷰 게이트 통과 후 autoz Rule 5가 직접 수행한다.

옵션 텍스트는 `../UIAskUserQuestion/templates/zcheck-pr-approve.json` 템플릿을 그대로 사용한다 (question / context / choices A~D 전부 그 파일이 단일 진실원 — 여기서 재정의하지 않는다). 각 옵션의 의미만 요약:
- Option A: approve — 이후 머지 → `zworkflow:es` → 다음 phase는 `zworkflow:z` phase4/5가 절차대로 수행 (RATE +1).
- Option B: `zworkflow:ztrace` 재실행 요청, 더 엄격한 브리핑 (RATE -2).
- Option C: `zworkflow:zcheck` 재실행 요청, CI 체크부터 다시 (RATE -3).
- Option D: `zworkflow:z` 처음부터 재실행 요청, 빠진 절차 복구 (RATE -5).


## Invariants

- Unresolved 코멘트 있으면 approve 요청 금지.
- CI 실패 중이면 approve 요청 금지.
- 머지 전 리뷰(Step 2.5)를 받지 않았거나 P0/P1이 남았으면 approve 요청 금지. autoz에서는 Rule 8 게이트가 이 조건을 맡는다.
- **미커버 `ssot-task`가 있으면 approve 요청 금지** (Step 3 Coverage check).
- 코드 변경 → Step 1 재시작.
