# Git/GitHub 인증 방식 가이드

이 프로젝트에서 Git/GitHub 작업 시 3가지 인증 방식이 사용됨. 각각의 용도와 제한사항을 명확히 구분해야 함.

## 1. dev-tools `gh` (봇 신원, 샌드박스 밖)

### 인증 방식
- 봇의 GitHub App Installation Token (`ghs_*`). App이 없으면 데몬의 `GITHUB_TOKEN`
- 모든 Slack 세션에 있는 도구 `mcp__dev-tools__gh`. 비어드민 세션의 샌드박스 `gh`는 TLS 검증에 실패하므로 이것을 쓴다

### 용도
- PR 생성, 리뷰, 코멘트, 머지, 닫기
- Issue 관리
- 파일·PR·CI 읽기 (`gh api -X GET …`, `gh pr view`, `gh run view`)

### 제한사항
- 체크아웃이 없다: 저장소 명령에는 `-R owner/name`, PR 생성에는 이미 push한 `--head`와 `--title`·`--body`가 필요하다
- 머지는 확인한 커밋에 고정한다: `--match-head-commit <40자 SHA>`와 `--merge`·`--squash`·`--rebase` 중 하나가 필요하다. `--admin`·`--auto`·`--delete-branch`는 거부하고, 머지 큐가 있는 base는 머지하지 않는다
- 파일 쓰기·브랜치 생성은 git(3)으로 한다
- **`.github/workflows/*` 파일 수정 불가** - 봇의 App에 `workflows` 권한이 없음
- API rate limit: 5000 requests/hour per installation

### 사용 예시
```json
{"args": ["pr", "create", "-R", "owner/repo", "--head", "feature/x", "--base", "main", "--title", "title", "--body", "Closes #1"]}
{"args": ["api", "-X", "GET", "repos/owner/repo/contents/README.md"]}
```

GitHub MCP 서버(`@modelcontextprotocol/server-github`)는 기본으로 뜨지 않는다. `config.json#mcpServers.github`에 적으면 App 토큰을
받아 예전처럼 동작한다.

---

## 2. gh CLI (GitHub CLI)

### 인증 방식
- **봇 세션(에이전트 셸)**: GitHub App 설치 토큰. 데몬이 토큰을 갱신할 때마다 봇 전용 `$DATA_DIR/gh/hosts.yml`을 다시 쓰고, 에이전트 셸은 그 디렉터리를 `GH_CONFIG_DIR`로 받는다(`GITHUB_TOKEN`은 받지 않는다 — env 토큰이 있으면 gh가 그것을 먼저 쓰는데, 턴 시작 때 복사된 값이라 한 시간 뒤 만료된다, #834). App 토큰은 `.github/workflows/*`를 바꿀 수 없다.
- **사람이 직접 쓰는 터미널**: `gh auth login`으로 설정된 OAuth 토큰 또는 PAT (`~/.config/gh/hosts.yml`)

### 용도
- PR 생성/관리 (`gh pr create`, `gh pr merge`)
- Issue 관리 (`gh issue create`)
- API 직접 호출 (`gh api`)
- **workflow 파일이 포함된 PR 생성 가능** (사람의 PAT에 `workflow` scope가 있는 경우만 — 봇 세션의 App 토큰은 불가)

### 확인 방법
```bash
gh auth status
```

### 사용 예시
```bash
# PR 생성 (workflow 파일은 사람의 터미널에서만 — 봇의 토큰으로는 올라가지 않는다)
gh pr create --title "title" --body "body"

# API 호출
gh api repos/{owner}/{repo}/pulls
```

---

## 3. Git 로컬 인증 (git CLI)

### 인증 방식
- `GitCredentialsManager`가 GitHub App 토큰을 `~/.soma-work-git-credential`(권한 0600)에 쓴다. 갱신마다 새 파일로 바꿔
  끼운다(rename) — 읽는 중인 git은 옛 답이나 새 답을 온전히 받는다.
- git은 `https://github.com`에 로그인이 필요할 때 자격 증명 헬퍼를 부르고, 헬퍼가 그 파일을 읽어 답한다.
- 주소와 설정 값에는 토큰이 없다. `git remote -v` · `git config --list`는 주소와 설정을 그대로 찍으므로, 거기에 토큰이 있으면
  도구 결과와 로그에 남는다.
- 헬퍼는 답만 한다. git이 로그인 결과를 알려도(성공 `store` · 거절 `erase`) 파일을 바꾸지 않는다 — git 기본 `store` 헬퍼는 갱신
  사이에 끝난 fetch가 옛 토큰을 되살리고, 401 한 번에 항목을 지운다.

### 현재 설정
```bash
# ~/.soma-work-git-credential
username=x-access-token
password={ghs_token}

# ~/.gitconfig — 빈 값이 그 앞의 헬퍼(키체인, gh 로그인 …)를 모두 뺀다: github.com에는 봇만 로그인한다
[credential "https://github.com"]
	helper =
	helper = "!f() { … cat ~/.soma-work-git-credential … }; f"
```

사람이 넣은 값(다른 호스트의 헬퍼와 로그인, ssh·다른 주소의 `insteadOf`)은 그대로 둔다. 예전 방식이 남긴 토큰 든
`url.*.insteadOf` · `credential.https://github.com.username` · `~/.git-credentials`의 봇 줄은 다음 갱신 때 지운다.

헬퍼는 주소에 적힌 이름을 가리지 않는다. 봇이 도는 호스트의 그 계정에서는 `https://<이름>@github.com/…`으로 받은 클론도 봇으로
로그인한다. 사람이 자기 이름으로 올려야 하면 ssh 주소(`git@github.com:…`)를 쓴다.

### 누가 읽을 수 있나
- 이 파일이 닿는 범위는 `~/.gitconfig`와 같다: 샌드박스 셸은 읽는다(그래야 push한다), 파일 도구(Read·Grep)는 못 읽고, 어떤
  세션도 쓰지 못한다.
- 원격 노드에서 도는 턴은 못 읽는다. 노드가 봇도 돌리는 호스트일 수 있는데, 노드 턴의 git에는 자기 헬퍼가 따로 있다.
- `~/.git-credentials`는 모든 샌드박스에서 닫혀 있다 — 사람의 다른 로그인이 있을 수 있다. 그래서 토큰을 거기에 두지 않는다.

### 용도
- `git clone`, `git fetch`, `git pull`
- `git push` (일반 파일)
- `git commit` (로컬)

### 제한사항
- **`.github/workflows/*` 파일 push 불가** - GitHub App 토큰 사용 중이므로
- 토큰 만료 시 자동 갱신됨 (`TokenRefreshScheduler`)

### 확인 방법
```bash
git ls-remote origin HEAD      # 로그인이 되면 커밋 하나가 나온다
git config --get remote.origin.url
# https://github.com/org/repo.git
```

`git credential fill`은 토큰을 찍는다 — 확인용으로 쓰지 않는다.

---

## 상황별 사용 가이드

| 작업 | 권장 방식 | 이유 |
|------|----------|------|
| 일반 파일 push | Git 로컬 (3) | 자동 인증됨 |
| PR 생성 (일반 파일) | 어드민 세션: gh CLI (2) · 그 밖: dev-tools `gh` (1) | 비어드민 샌드박스의 `gh`는 TLS에서 실패한다 |
| workflow 파일이 든 변경 | 봇: 멈추고 유저에게 알린다 · 사람: 자기 터미널의 git / gh CLI | 봇의 App 토큰은 workflow 파일을 올릴 수 없다 |
| 파일 내용 읽기 | 받은 저장소: 파일 도구 · 아니면 gh (1·2) | 클론 없이 `gh api …/contents/…` |
| 리뷰 코멘트 | gh (1·2) | `gh api …/pulls/<n>/reviews`에 `commit_id`로 커밋을 고정 |

---

## GitHub App의 Workflows 권한 제한 (중요)

### 봇의 App에는 `workflows` 권한이 없다

`workflows`는 Contents와 따로 있는 저장소 권한이다. GitHub App도 받을 수 있지만 봇의 App에는 없어서, workflow 파일이 든 push를 GitHub가 거부한다.

그대로 두는 이유: `.github/workflows/*`는 저장소의 secrets를 쓰며 돈다. 그 파일을 바꿀 수 있으면 secrets를 밖으로 보낼 수도 있다. 권한을 더할지는 App의 주인이 정한다.

### 결론

봇은 workflow 파일을 올리지 않는다. 파일을 준비해 두고 유저에게 넘긴다(아래).

---

## Workflow 파일 수정이 필요한 경우

GitHub App 토큰으로는 `.github/workflows/*` 파일을 push할 수 없음.

### 봇 세션: 우회하지 말고 멈춘다

사람 계정의 토큰으로 바꿔 올리지 않는다. 막아 둔 권한을 사람 계정으로 넘는 일이고, 봇의 `gh auth token` 같은 호출은 정책이 거부한다.

1. workflow 파일을 뺀 나머지로 커밋하고 PR을 연다.
2. workflow 파일은 커밋하지 않은 채 준비해 둔다.
3. 유저에게 알린다:
```
GitHub App 권한 제한으로 workflow 파일을 올리지 못했습니다.
- 파일: .github/workflows/{name}.yml (전체 내용은 PR 본문에 있습니다)
- 넣을 브랜치: {branch-name}
```

### 사람: 자기 터미널이나 GitHub Web UI

- 터미널: 브랜치를 받아 파일을 넣고 평소처럼 `git push origin {branch-name}` (로그인한 토큰에 `workflow` scope 필요). 봇이 도는 호스트의 그 계정이 아닌 자기 컴퓨터에서 한다 — 거기서는 https push가 봇으로 로그인한다(위 §3)
- Web UI: 그 브랜치에서 파일을 직접 만들거나 고친다

---

## 관련 코드

| 파일 | 역할 |
|------|------|
| `src/github/git-credentials-manager.ts` | Git 로컬 인증 관리 |
| `src/github/token-refresh-scheduler.ts` | GitHub App 토큰 자동 갱신 |
| `src/github/api-client.ts` | GitHub API 클라이언트 |
| `packages/mcp-servers/dev-tools` | dev-tools `gh` 서버 |
| `config.json#mcpServers.github` | GitHub MCP 서버 설정 (선택) |

---

## 에러 메시지 해석

### "refusing to allow a GitHub App to create or update workflow"
```
! [remote rejected] branch -> branch (refusing to allow a GitHub App to create or update workflow `.github/workflows/xxx.yml` without `workflows` permission)
```
**원인**: GitHub App 토큰으로 workflow 파일 push 시도
**해결**: 봇이면 멈추고 유저에게 알린다([Workflow 파일 수정이 필요한 경우](#workflow-파일-수정이-필요한-경우)). 사람이면 자기 로그인으로 push한다.

### "Permission denied (publickey)"
```
git@github.com: Permission denied (publickey).
```
**원인**: SSH 키 미설정 상태에서 SSH URL 사용
**해결**: HTTPS URL 사용 (`git clone https://...`)
