# Git/GitHub 인증 방식 가이드

이 프로젝트에서 Git/GitHub 작업 시 3가지 인증 방식이 사용됨. 각각의 용도와 제한사항을 명확히 구분해야 함.

## 1. MCP GitHub (GitHub App 인증)

### 인증 방식
- GitHub App Installation Token (`ghs_*`)
- `config.json#mcpServers.github`에서 사용

### 용도
- PR 생성, 리뷰, 코멘트
- 파일 읽기/쓰기 (get_file_contents, create_or_update_file)
- Branch 생성/삭제
- Issue 관리

### 제한사항
- **`.github/workflows/*` 파일 수정 불가** - GitHub App은 `workflows` 권한을 가질 수 없음
- API rate limit: 5000 requests/hour per installation

### 사용 예시
```
MCP: github → create_pull_request
MCP: github → get_file_contents
MCP: github → create_branch
```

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
- `GitCredentialsManager`가 GitHub App 토큰을 주입
- `~/.git-credentials` 파일에 저장
- git config의 `url.*.insteadOf` 규칙으로 적용

### 현재 설정
```bash
# ~/.git-credentials
https://x-access-token:{ghs_token}@github.com

# git config
url.https://x-access-token:{ghs_token}@github.com/.insteadOf=https://github.com/
```

### 용도
- `git clone`, `git fetch`, `git pull`
- `git push` (일반 파일)
- `git commit` (로컬)

### 제한사항
- **`.github/workflows/*` 파일 push 불가** - GitHub App 토큰 사용 중이므로
- 토큰 만료 시 자동 갱신됨 (`TokenRefreshScheduler`)

### 확인 방법
```bash
git remote -v
# origin https://x-access-token:ghs_*@github.com/org/repo.git
```

---

## 상황별 사용 가이드

| 작업 | 권장 방식 | 이유 |
|------|----------|------|
| 일반 파일 push | Git 로컬 (3) | 자동 인증됨 |
| PR 생성 (일반 파일) | MCP GitHub (1) | API로 직접 생성 |
| workflow 파일이 든 변경 | 봇: 멈추고 유저에게 알린다 · 사람: 자기 터미널의 git / gh CLI | 봇의 App 토큰은 workflow 파일을 올릴 수 없다 |
| 파일 내용 읽기 | MCP GitHub (1) | 빠름, rate limit 여유 |
| 리뷰 코멘트 | MCP GitHub (1) | API 직접 호출 |

---

## GitHub App의 Workflows 권한 제한 (중요)

### GitHub App은 `workflows` 권한을 가질 수 없음

이건 GitHub App 설정 문제가 아니라 **GitHub 정책적 제한**임. GitHub App permissions 목록에 `workflows` scope 자체가 존재하지 않음.

| 권한 | GitHub App | PAT (Personal Access Token) |
|------|------------|-----|
| Contents (파일 읽기/쓰기) | ✅ 가능 | ✅ 가능 |
| Actions (workflow 실행 관리) | ✅ 가능 | ✅ 가능 |
| **Workflows (workflow 파일 수정)** | ❌ 불가능 | ✅ 가능 |

### 왜 막아놨나?

보안상 의도적으로 차단:
- `.github/workflows/*` 파일은 CI/CD 파이프라인을 정의
- 악의적인 앱이 workflow 수정 → secrets 탈취, 악성코드 실행 가능
- GitHub가 이 공격 벡터를 원천 차단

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

- 터미널: 브랜치를 받아 파일을 넣고 평소처럼 `git push origin {branch-name}` (로그인한 토큰에 `workflow` scope 필요)
- Web UI: 그 브랜치에서 파일을 직접 만들거나 고친다

---

## 관련 코드

| 파일 | 역할 |
|------|------|
| `src/github/git-credentials-manager.ts` | Git 로컬 인증 관리 |
| `src/github/token-refresh-scheduler.ts` | GitHub App 토큰 자동 갱신 |
| `src/github/api-client.ts` | GitHub API 클라이언트 |
| `config.json#mcpServers.github` | MCP GitHub 서버 설정 |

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
