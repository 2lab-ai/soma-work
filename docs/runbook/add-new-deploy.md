# 신규 노드 배포 가이드 (플릿 배포 — 레거시)

> **이 문서가 다루는 것**: GitHub self-hosted runner + `/opt/soma-work/<env>` +
> `scripts/service.sh` 로 굴러가는 **기존 플릿 배포**에 macOS 노드를 하나 더 붙이는 절차.
> 지금 돌아가는 배포는 이것이며, 이 문서는 계속 유효하다.
>
> **이 문서가 다루지 않는 것**: 새 프로파일 패키지 온보딩(`somawork setup`). 그쪽은 노드도
> runner도 `/opt`도 `.env`도 쓰지 않고, 한 명령이 llmux·Slack·프로파일·서비스를 전부 세운다.
> 개요와 **현재 상태**(포뮬러 미배포, clean-machine·실 Slack 리시트 없음)는 `docs/misc/guides/setup.md`의
> "Getting soma-work running"을 보라. 둘은 **다른 배포 모델**이고 경로도 서비스 레이블도
> 겹치지 않는다.

**이 문서에서 삭제된 것** (되살리지 마라):

- Slack CLI로 토큰을 뽑아내던 hooks.json 교체 트릭, Manifest API용 **configuration token**
  발급 절차, 세 가지 앱 생성 "방법 A/B/C" 비교표. 토큰을 손으로 옮기는 경로는 새 온보딩이
  대체했고, 플릿 노드에 남는 수동 절차는 §7 하나로 충분하다.
- 3-Phase 자동화 스크립트 부록. `scripts/new-deploy-setup.sh`는 이제
  `somawork setup`으로 `exec` 하는 deprecation shim이며, 토큰을 묻지도 `/opt`를 만들지도
  않는다. 그 문서를 유지하면 존재하지 않는 절차를 안내하게 된다.
- AI 에이전트용 실행 체크리스트 부록. 본문 §3–§12의 중복이었다.

## 목차

1. [아키텍처 개요](#1-아키텍처-개요)
2. [사전 준비 (수동)](#2-사전-준비-수동)
3. [SSH 접속 설정](#3-ssh-접속-설정)
4. [서버 환경 준비](#4-서버-환경-준비)
5. [GitHub Self-Hosted Runner 등록](#5-github-self-hosted-runner-등록)
6. [배포 디렉토리 준비](#6-배포-디렉토리-준비)
7. [Slack 앱 생성](#7-slack-앱-생성)
8. [설정 파일 작성](#8-설정-파일-작성)
9. [GitHub Environments 설정](#9-github-environments-설정)
10. [첫 배포 트리거](#10-첫-배포-트리거)
11. [서비스 검증](#11-서비스-검증)
12. [Slack 채널 설정](#12-slack-채널-설정)
13. [트러블슈팅](#13-트러블슈팅)
14. [부록: 다중 Runner 환경에서 특정 노드 배포](#부록-다중-runner-환경에서-특정-노드-배포)

---

## 1. 아키텍처 개요

```
┌─────────────┐     git push      ┌──────────────────┐
│  Developer   │ ──────────────▶  │  GitHub Actions   │
└─────────────┘                   │  (CI: lint+test)  │
                                  └────────┬─────────┘
                                           │ trigger
                                  ┌────────▼─────────┐
                                  │  Self-Hosted       │
                                  │  Runner (on Node)  │
                                  │  deploy.yml        │
                                  └────────┬─────────┘
                                           │ rsync
                        ┌──────────────────┼──────────────────┐
                        ▼                  ▼                  ▼
               /opt/soma-work/main  /opt/soma-work/dev   /opt/soma-work/<custom>
               (deploy/prod 브랜치) (main 브랜치)         (추가 브랜치)
                        │                  │                  │
                        ▼                  ▼                  ▼
               LaunchAgent           LaunchAgent          LaunchAgent
               (auto-restart)        (auto-restart)       (auto-restart)
                        │                  │                  │
                        ▼                  ▼                  ▼
               Slack App A           Slack App B          Slack App C
               (Socket Mode)        (Socket Mode)        (Socket Mode)
```

**핵심 원칙**:
- 배포 소스 브랜치 1개 = 배포 환경 1개 = Slack 앱 1개 = 전용 채널 1개
- 같은 Slack 토큰으로 2개 인스턴스 절대 금지 (메시지 중복/충돌)
- 설정 파일(.env 등)은 배포 시 보존됨 (rsync exclude)

> **devbox-a main bootstrap**: 첫 `deploy/prod` 배포는 self-hosted runner가 `/opt/soma-work/dev`의 설정 구조를 seed로 복사하고, legacy 운영 경로 `/Users/dd/app.claude-code-slack-bot/.env` 및 `/Users/dd/app.claude-code-slack-bot/data`를 `/opt/soma-work/main`으로 가져온 뒤 `.main-bootstrap.json` marker를 남긴다. marker가 생긴 뒤에는 이후 `deploy/prod` 배포가 코드만 갱신한다.

---

## 2. 사전 준비 (수동)

아래 항목은 자동화 불가. 사람이 직접 준비해야 함.

### 2.1 필요 계정/권한

| 항목 | 설명 |
|------|------|
| macOS 서버 | SSH 접속 가능한 물리/가상 macOS 머신 |
| GitHub 계정 | 레포 `2lab-ai/soma-work`에 admin 또는 write 접근 |
| Slack 워크스페이스 | 앱을 설치할 워크스페이스의 admin 권한 |
| llmux | 그 머신에서 도는 [llmux](https://github.com/2lab-ai/llmux)에 모델 계정이 로그인돼 있어야 한다 |

### 2.2 결정 사항

배포 전에 아래 값을 확정:

```bash
# ── 필수 결정 사항 ──
DEPLOY_ENV="staging"              # 환경 이름 (main, dev, staging, ...)
DEPLOY_BRANCH="staging"           # 배포할 git 브랜치
DEPLOY_DIR="/opt/soma-work/${DEPLOY_ENV}"
REPO="2lab-ai/soma-work"                # GitHub 레포
BASE_DIRECTORY="/tmp"                    # 유저 작업 디렉토리 기준 경로

# ── Slack 앱 설정 ──
SLACK_APP_NAME="Claude Code (Staging)"  # Slack 앱 이름 (35자 이내)
BOT_DISPLAY_NAME="Claude Code"          # 봇 표시 이름 (80자 이내, a-z 0-9 - _ .)
BOT_ICON_PATH="~/bot.png"              # 봇 프로필 이미지 (512x512 이상, PNG/JPEG)
SLACK_CHANNEL="#workspace-staging"       # 전용 Slack 채널
```

> **봇 @handle 참고**: Slack이 `SLACK_APP_NAME`에서 자동 생성한다.
> 예: "Claude Code (Staging)" → `@claudecodestaging`
> @handle을 직접 지정할 수 없음 (Slack 제약).
>
> **봇 아이콘 참고**: Slack API에 앱 아이콘 업로드 엔드포인트가 없다.
> 앱 설정 페이지에서 직접 올린다 (§7). `BOT_ICON_PATH`는 안내용 값일 뿐이다.

---

## 3. SSH 접속 설정

### 3.1 로컬 머신에서 SSH 키 설정

```bash
# 키가 없으면 생성
[ -f ~/.ssh/id_ed25519 ] || ssh-keygen -t ed25519 -C "deploy@soma-work"

# 공개키 확인
cat ~/.ssh/id_ed25519.pub
```

### 3.2 서버에 SSH 키 등록

```bash
# 서버 주소와 유저를 환경에 맞게 변경
SERVER_USER="deploy"
SERVER_HOST="192.168.1.100"

# 공개키 전송
ssh-copy-id ${SERVER_USER}@${SERVER_HOST}

# 접속 테스트
ssh ${SERVER_USER}@${SERVER_HOST} "echo 'SSH OK: $(hostname)'"
```

### 3.3 SSH config 등록 (선택)

```bash
cat >> ~/.ssh/config << 'EOF'
Host soma-staging
    HostName 192.168.1.100
    User deploy
    IdentityFile ~/.ssh/id_ed25519
    ForwardAgent yes
EOF

# 이후 ssh soma-staging 으로 접속 가능
```

---

## 4. 서버 환경 준비

> 이하 모든 명령은 **서버에 SSH 접속 후** 실행.

### 4.1 필수 도구 설치

```bash
# Homebrew (없는 경우)
command -v brew || /bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"

# 필수 도구
brew install node git gh curl jq

# 버전 확인
node --version   # v20+ 권장
git --version
gh --version
jq --version
```

### 4.2 GitHub CLI 인증

```bash
gh auth login
# → GitHub.com, HTTPS, Authenticate with a web browser
# → 브라우저에서 인증 완료

# 레포 접근 확인
gh repo view ${REPO} --json name -q '.name'
```

### 4.3 Claude Code 설치 (선택 - 에이전트용)

```bash
# Claude Code SDK가 필요한 경우
npm install -g @anthropic-ai/claude-code
```

---

## 5. GitHub Self-Hosted Runner 등록

### 5.1 자동 설치 스크립트

```bash
#!/bin/bash
# === GitHub Self-Hosted Runner 자동 설치 ===
set -euo pipefail

REPO="${REPO:-2lab-ai/soma-work}"
RUNNER_DIR="$HOME/actions-runner"
RUNNER_NAME="$(hostname -s)-$(date +%s)"

# 아키텍처 감지
ARCH=$(uname -m)
case "$ARCH" in
    arm64)  RUNNER_ARCH="osx-arm64" ;;
    x86_64) RUNNER_ARCH="osx-x64" ;;
    *)      echo "Unsupported: $ARCH"; exit 1 ;;
esac

# 최신 버전 조회
LATEST=$(gh api repos/actions/runner/releases/latest --jq '.tag_name' | sed 's/^v//')
echo "Runner version: $LATEST ($RUNNER_ARCH)"

# 다운로드 및 설치
mkdir -p "$RUNNER_DIR"
cd "$RUNNER_DIR"

if [ ! -f config.sh ]; then
    TARBALL="actions-runner-${RUNNER_ARCH}-${LATEST}.tar.gz"
    curl -sL -o "$TARBALL" \
      "https://github.com/actions/runner/releases/download/v${LATEST}/${TARBALL}"
    tar xzf "$TARBALL"
    rm -f "$TARBALL"
fi

# Registration token 발급
REG_TOKEN=$(gh api -X POST "repos/${REPO}/actions/runners/registration-token" --jq '.token')

# 등록 (비대화형)
./config.sh \
    --url "https://github.com/${REPO}" \
    --token "$REG_TOKEN" \
    --name "$RUNNER_NAME" \
    --labels "self-hosted,macOS,ARM64,soma-work" \
    --unattended \
    --replace

# LaunchAgent로 등록 (자동 시작)
./svc.sh install
./svc.sh start

# 상태 확인
sleep 3
RUNNER_STATUS=$(gh api "repos/${REPO}/actions/runners" \
    --jq ".runners[] | select(.name==\"${RUNNER_NAME}\") | .status")
echo "Runner status: ${RUNNER_STATUS:-unknown}"
```

### 5.2 Runner 확인

```bash
# GitHub에서 러너 목록 조회
gh api "repos/${REPO}/actions/runners" --jq '.runners[] | "\(.name): \(.status)"'
```

### 5.3 다중 Runner 주의

하나의 레포에 여러 Runner가 등록되면 GitHub가 임의로 Runner를 선택한다.
특정 노드에서만 배포하려면 **deploy.yml의 `runs-on` 레이블**을 지정:

```yaml
# .github/workflows/deploy.yml
jobs:
  deploy:
    runs-on: [self-hosted, soma-staging]  # 특정 레이블만 매칭
```

---

## 6. 배포 디렉토리 준비

### 6.1 디렉토리 생성

```bash
DEPLOY_ENV="${DEPLOY_ENV:-dev}"
DEPLOY_DIR="/opt/soma-work/${DEPLOY_ENV}"

# 디렉토리 생성 (첫 1회만 sudo 필요)
sudo mkdir -p /opt/soma-work
sudo chown "$(whoami):staff" /opt/soma-work

mkdir -p "${DEPLOY_DIR}"/{logs,data}
```

### 6.2 소스 코드 초기 배포

CI가 첫 배포를 하기 전에 수동으로 초기 설정:

```bash
DEPLOY_BRANCH="${DEPLOY_BRANCH:-main}"

# 클론 (또는 scripts/service.sh setup 사용)
git clone "https://github.com/${REPO}.git" "${DEPLOY_DIR}"
cd "${DEPLOY_DIR}"
git checkout "${DEPLOY_BRANCH}" 2>/dev/null || git checkout -b "${DEPLOY_BRANCH}"

# 빌드
npm ci
npm run build

# 디렉토리 확인
ls -la "${DEPLOY_DIR}/"
```

> **참고**: 이후 CI가 자동으로 `rsync`로 `dist/`, `node_modules/`, `package.json`을 동기화함.

---

## 7. Slack 앱 생성

플릿 노드는 환경마다 **전용 Slack 앱 1개**를 쓴다 (같은 토큰으로 두 인스턴스를 돌리면 메시지가
중복/충돌한다). 노드에는 패키징된 런타임이 없으므로 여기서는 웹 UI 수동 경로 하나만 쓴다.

1. https://api.slack.com/apps → **Create New App** → **From a manifest**
2. 워크스페이스 선택
3. `infra/slack/slack-app-manifest.json` 내용을 붙여넣는다.

   > ⚠️ 매니페스트의 앱 이름은 **`Somawork`** 다. 기존 앱에 이 매니페스트를 업로드하면
   > **그 앱과 봇의 표시 이름이 함께 바뀐다.** 환경별 이름을 유지하려면 저장 전에
   > `display_information.name` 과 `features.bot_user.display_name` 을 수정하라.
4. **Create**

생성 후 §8.1에 넣을 값 두 개를 확인한다:

| 값 | 위치 | 형식 |
|------|------|------|
| Bot Token | OAuth & Permissions → Bot User OAuth Token | `xoxb-...` |
| App Token | Basic Information → App-Level Tokens → Generate (scope: `connections:write`) | `xapp-...` |

**Signing Secret은 필요 없다.** 매니페스트가 Socket Mode를 켜므로 HTTP 서명 검증 경로를 쓰지
않는다. `SLACK_SIGNING_SECRET`은 HTTP 엔드포인트를 직접 노출할 때만 의미가 있다.

봇 아이콘은 Slack API에 업로드 엔드포인트가 없다 — 앱 설정 페이지에서 직접 올린다
(`open "https://api.slack.com/apps/<APP_ID>/general"`).

> 프로파일 패키지 경로에서는 이 절 전체가 자동이다: Slack CLI 티켓/챌린지로 인가하고,
> 패키징된 매니페스트로 앱을 만들고, 런타임 토큰은 훅에서 프로파일 전용 Unix 소켓을 거쳐
> `0600 secrets.env`로 들어간다. 사람이 토큰을 보거나 복사하는 단계가 없다.

---

## 8. 설정 파일 작성

### 8.1 .env 파일

플릿 노드의 런타임 자격증명은 여기 산다. 배포 시 rsync exclude로 보존된다.

```bash
DEPLOY_DIR="${DEPLOY_DIR:-/opt/soma-work/dev}"

cat > "${DEPLOY_DIR}/.env" << 'ENV_EOF'
# === Slack (필수) ===
SLACK_BOT_TOKEN=xoxb-PASTE-HERE
SLACK_APP_TOKEN=xapp-PASTE-HERE

# === 작업 디렉토리 (필수) ===
BASE_DIRECTORY=/tmp
ENV_EOF

chmod 600 "${DEPLOY_DIR}/.env"
echo ">>> .env 생성됨. 토큰 값을 직접 입력하세요."
```

선택 항목(`ANTHROPIC_BASE_URL` · `ANTHROPIC_API_KEY`(llmux 주소·키), `GITHUB_APP_ID` / `GITHUB_PRIVATE_KEY` / `GITHUB_INSTALLATION_ID`,
`GITHUB_TOKEN`, `JIRA_*`, `DEFAULT_UPDATE_CHANNEL`, `DEBUG`, `DISPATCH_MODEL`)의 목록과 의미는 `docs/misc/guides/setup.md`의 소스 개발 경로 §3에 있다 — 여기에 복붙해 두면 두 곳이
어긋난다.

`SLACK_SIGNING_SECRET`은 넣지 않는다 (§7 참조).

### 8.2 .system.prompt 파일

패키징된 중립 기본값을 복사한 뒤 이 노드에 맞게 고친다:

```bash
cp .system.prompt.example "${DEPLOY_DIR}/.system.prompt"
```

`.system.prompt.example`은 런타임 루트에 실려 있는 canonical 입력이며, 자격증명도 머신 고유
절대경로도 사설 호스트명도 담지 않는다. 이 노드가 다루는 레포 목록 같은 값은 복사본에만 적는다.

### 8.3 config.json 파일

```bash
cat > "${DEPLOY_DIR}/config.json" << 'CONFIG_EOF'
{
  "mcpServers": {
    "jira": {
      "type": "http",
      "url": "https://mcp.atlassian.com/v2/mcp"
    }
  },
  "plugin": {
    "marketplace": [
      {
        "name": "soma-work",
        "repo": "2lab-ai/soma-work",
        "ref": "main"
      }
    ],
    "plugins": [
      "zworkflow@soma-work"
    ],
    "localOverrides": []
  }
}
CONFIG_EOF
```

#### 비밀은 `secrets/`에 (`.prd/25-env-access-architecture.md` WU1)

비밀번호·토큰은 `config.json`에 값으로 적지 않는다. 배포 디렉터리의 `secrets/`에 비밀 하나당 파일 하나로 두고, 설정에는 이름만 적는다.
어떤 모델 세션도(어드민 포함) 이 폴더를 읽거나 쓰지 못한다 — 샌드박스가 OS 수준에서 막고(어드민도 어드민 프로필 샌드박스로 돈다,
#1210), 정책과 CLI 거부 규칙이 Read·Grep·Glob·Write·Edit를 막는다. 어떤 모델도 배포 디렉터리(`config.json` 등)를 고쳐 참조를
다른 곳으로 돌리지 못한다. 봇 프로세스와 server-tools만 읽는다.

플릿 배포는 `deploy/protected-paths.txt`에 있는 최상위 항목만 남기고 나머지는 지운다. `secrets/`는 그 목록에 있다.
그 줄이 없던 번들로 배포한 호스트는 이 폴더를 잃었으니 비밀을 다시 넣는다.

> **출시 게이트: 실제 비밀은 #1210이 그 호스트에 배포되고 dev 실측(어드민 세션이 샌드박스로 돌고, 배포 디렉터리 쓰기와 자격 파일
> 읽기가 거부됨)이 끝난 뒤에 옮긴다.** 그 호스트가 `SOMA_SANDBOX_OFF_ALLOWED=true`를 두면 그 호스트의 어드민 `sandbox off` 세션에는
> OS 규칙이 없다 — 비밀을 둔 호스트에서는 켜지 않는다.

```bash
install -d -m 700 "${DEPLOY_DIR}/secrets"
# 값은 화면·셸 기록에 남기지 않는다: 붙여 넣고 Ctrl-D
( umask 077; cat > "${DEPLOY_DIR}/secrets/dev2-db-app" )
```

```json
"server-tools": {
  "dev2": {
    "ssh": { "host": "dev2" },
    "databases": { "app": { "type": "mysql", "host": "127.0.0.1", "port": 3306, "user": "app",
                            "password": { "$secret": "dev2-db-app" } } }
  }
}
```

- 이름은 영문·숫자·`.`·`_`·`-`만(점으로 시작 금지). 파일 끝 줄바꿈 하나는 무시한다.
- 풀리지 않는 참조(파일 없음·빈 파일·폴더 밖 링크)가 있는 서버는 server-tools가 목록에서 뺀다. 다른 서버는 그대로 동작한다.
- 비밀 파일만 바꿨다면 `touch "${DEPLOY_DIR}/config.json"`으로 server-tools가 다시 읽게 한다.
- 평문 값도 계속 동작한다. 옮기는 순서: 파일을 만들고 → 설정의 값을 참조로 바꾸고 → 조회가 되는지 확인한다.
- 샌드박스를 띄울 수 없는 호스트(bubblewrap 없는 컨테이너 등)는 모델 명령이 실행되지 않는다(fail-closed).
  그런 호스트만 `.env`에 `SOMA_SANDBOX_ALLOW_UNAVAILABLE=true`를 명시한다. 그때 비밀 저장소는 정책 단계만 지킨다.
- 어드민도 샌드박스로 돈다(#1210). 어드민 프로필이 막는 작업(도커 소켓, `launchctl` 같은 시스템 서비스)이 급히 필요하면 그 호스트의
  `.env`에 `SOMA_SANDBOX_OFF_ALLOWED=true`를 두고 재시작한다 — 그때만 어드민의 `sandbox off`가 효과를 낸다. 일이 끝나면 지운다.
- macOS 호스트에서 비어드민 세션의 `gh`가 `x509: OSStatus -26276`으로 TLS 확인에 실패하면 `.env`에
  `SOMA_SANDBOX_WEAKER_NETWORK_ISOLATION=1`을 두고 재시작한다 — 모든 샌드박스 세션이 gh TLS(trustd 조회)를 얻고,
  그 뒤로는 어느 세션이든 봇으로 `gh`를 써 GitHub에 닿는다.
- 어떤 모델도 배포(설정 디렉터리 · 실행 코드 · 봇의 cwd · `data` · `plugins`)를 쓰지 못한다. 그래서 `BASE_DIRECTORY`(세션 작업
  디렉터리)는 배포 밖에 둔다 — 안에 두면 그 세션은 자기 디렉터리에 쓰지 못한다(저장소 체크아웃에서 봇을 띄우는 개발 모드도 같다).
  봇의 cwd가 `/`처럼 샌드박스 쓰기 디렉터리(`/tmp/{uid}`, 임시 디렉터리)를 품으면 그 경로는 보호에서 빠지고 에러 로그가 남는다 —
  서비스의 `WorkingDirectory`를 배포 디렉터리로 맞춘다.
- 모델은 Bash ssh를 못 하고 ssh 키를 못 읽는다. 호스트 명령은 server-tools `ssh_exec`(어드민 전용)로 한다: 위 `server-tools` 절의
  `ssh.host`가 봇 유저의 ssh 설정·키로 접속할 수 있어야 한다(`BatchMode=yes` — 비밀번호·호스트 키 질문 없이).

### 8.4 (제거됨) mcp-servers.json

`mcpServers` 섹션은 `config.json` 안에 통합됨 — 별도 파일 생성 불필요. PR #808 참조.

### 8.5 환경 플러그인 (배포 시 설치)

호스트마다 다른 값 — 배포 후 QA 대상, 트래커, QA 환경 URL, 테스트 계정의 출처 — 은 soma-work에
넣지 않는다 (공개 레포다). 그런 값은 **환경 플러그인**(호스트별 private 마켓플레이스 플러그인,
예: `acme-env`)에 두고, 플릿 배포가 runner마다 그 플러그인을 `config.json`에 등록한다. 재시작할 때
PluginManager가 받아서 로드한다.

설정 위치는 Actions **repo secrets** (Settings > Secrets and variables > Actions > Secrets), 채널마다
하나다. 배포 대상 목록과 달리 variable이 아니다 — 스텝의 env 헤더는 variable 값을 공개 실행 로그에
그대로 찍고, secret은 `***`로 찍는다:

| 시크릿 | 채널 | 짝이 되는 대상 목록 (variable) |
|------|------|------|
| `PREVIEW_ENV_PLUGINS` | 프리뷰 (`deploy/dev`, main dispatch) | `PREVIEW_DEPLOY_TARGETS` |
| `PRODUCTION_ENV_PLUGINS` | 프로덕션 (`deploy/prod`) | `PRODUCTION_DEPLOY_TARGETS` |

채널은 **자기 시크릿만** 읽는다. 워크플로우는 두 시크릿을 따로 넘기고 Deploy 스크립트가 배포 환경으로
고른다: `main`(프로덕션)이면 `PRODUCTION_ENV_PLUGINS`만, 그 밖이면 `PREVIEW_ENV_PLUGINS`만. 고른 시크릿이
비어 있으면 아무것도 설치하지 않는다 — 프로덕션 시크릿이 없다고 프리뷰 목록으로 넘어가지 않는다.

한 줄에 하나, `#` 주석과 빈 줄은 무시한다:

```text
# runner-label|marketplace-name|owner/repo[@ref]|plugin[,plugin...]
soma-staging|acme-env|acme/env-plugins@main|acme-env
```

Deploy 스텝은 이 스크립트를 두 번 부른다:

1. `service.sh stop` **전에** `node dist/deploy/apply-env-plugins.js --check "$TARGET"` — 아래 합치기를
   전부 계산하되 아무것도 쓰지 않고, 실제 적용이 하는 대상 검사(symlink·파일 종류·쓰기 권한)를 같이 해서
   같은 입력에서 같은 이유로 실패한다. 형식이 틀린 시크릿이나 쓸 수 없는 `config.json`은 기존 서비스가 아직
   도는 동안 배포를 실패시킨다. 타깃 디렉터리가 아직 없으면(첫 배포 — `sync-bundle.sh`가 만든다)
   `config.json`이 없는 것으로 본다.
2. `sync-bundle.sh` 직후, `install-target.sh`(재시작) 직전에 `node dist/deploy/apply-env-plugins.js "$TARGET"`
   — 그 runner의 줄만 골라 `<target>/config.json`에 합친다:

- `plugin.marketplace[]`에 `{name, repo, ref}` (ref를 생략하면 `main`). 같은 이름의 항목은 교체되고,
  같은 이름이 여러 개면 하나로 합쳐진다 (로더는 뒤의 것을 쓰므로 남은 중복이 교체를 가린다).
- `plugin.plugins[]`에 `plugin@marketplace-name` — 이미 있으면 다시 넣지 않는다.
- 다른 키는 건드리지 않는다. 바뀐 것이 없으면 쓰지 않고, 쓸 때는 원자적으로(임시 파일 → rename) 0600으로
  쓴다. `config.json`이 없으면 `plugin` 섹션만으로 만든다.
- **추가만 한다.** 시크릿에서 줄을 지워도 `config.json`의 항목은 남는다 — 제거는 `/z plugin remove`
  또는 손으로 한다.
- 형식이 틀린 줄이 **하나라도** 있으면 (다른 runner의 줄도) 그 배포는 실패한다. 줄의 runner label이 그
  채널의 배포 대상 label 집합(`*_DEPLOY_TARGETS` 전체 — 수동 실행의 `targets` 좁히기 전)에 없어도 실패한다.
  이 레포의 배포 로그는 공개이므로 메시지에는 줄 번호·필드 번호·개수만 나오고, 레포·플러그인·runner
  이름이나 경로는 나오지 않는다.
- 두 호출이 끝나면 스크립트는 `ENV_PLUGINS*`·`RUNNER_LABEL`·`CHANNEL_RUNNER_LABELS`를 `unset`한 뒤
  `install-target.sh`를 부른다 — 재시작된 데몬은 이 값들을 물려받지 않는다.
- 이 단계는 `npm ci` 전에 돈다 — 타깃에 `node_modules`가 없으므로 스크립트는 node 내장 모듈만 쓴다.
- 마켓플레이스 fetch는 호스트의 `gh`로 `gh api repos/<owner/repo>/tarball/<ref>`를 부른다. private
  마켓플레이스라면 그 호스트의 `gh` 인증이 그 레포를 읽을 수 있어야 한다. **fetch 실패는 배포를 실패시키지
  않는다** (PluginManager는 로그만 남기고 뜬다) — 첫 배포 뒤 다음 deploy 스레드의 프리플라이트 줄을 확인하라:
  `ℹ️ no post-deploy QA on this host`가 나오면 플러그인이 로드되지 않은 것이고, ⚠️ 줄이면 프로필이 덜 찼다.

**환경 플러그인 규약 — `post-deploy` 스킬.** 배포 워크플로우(`src/prompt/workflows/deploy.prompt`)는
환경 값을 모르고, 이름이 고정된 스킬 하나만 찾는다:

- 1단계(Pre-Validation): `<plugin>:post-deploy --preflight repo=<owner/repo> target=<branch>` → 정확히
  하나를 답한다: `applies` / `partial: <checks>` / `not-applicable` / `missing: <fields>`. 잠금·스크린샷
  폴더 생성 말고는 아무것도 쓰지 않는다. `partial`이면 ⚠️ 한 줄 뒤 축소 모드로 QA를 돌리고, `missing`·다른 답·
  스킬 오류는 ⚠️ 한 줄 뒤 배포만 계속한다(그 repo = `deployed, QA not run`). 어떤 답도 배포를 멈추거나 요청자를
  기다리게 하지 않는다.
- 7단계(배포 확인 + Post-Deploy QA): 모든 repo의 머지 결과가 정해진 뒤 두 단계로 돈다. ① 머지된 repo마다
  배포를 확인한다 — QA가 붙는 repo는 `<plugin>:post-deploy --confirm repo=<owner/repo> target=<branch> after=<sha>`가
  `confirmed` / `unconfirmed: …` / `failed: …` 중 하나로 답하고, 그 답이 그 repo의 배포 확인 줄이다. ② 확인된 QA repo마다
  하나씩 `<plugin>:post-deploy repo=<owner/repo> target=<branch> before=<sha> after=<sha>` — 같은 세션에서 배포 후 QA를
  끝까지 하고 최종 리포트를 그 스레드에 올린다. QA를 안 한 repo는 이유를 한 줄씩 적는다. 스킬이 오류로 끝나거나 최종
  리포트 없이 끝나면 워크플로우가 직접 `deployed, QA incomplete`를 보고한다(재실행 인자는 관리자용 참고 한 줄).
- 사전 조건 게이트(`deploy-qa` 5.5단계): 대상 이슈를 모두 `qa-issue --plan`으로 계획하고 사전 조건(계정·테스트 데이터·
  쓰기 권한·설정·외부 시스템·시간 제어)을 읽기 전용으로 확인한다. 기본은 묻지도 기다리지도 않는다: 부족한 것이 있으면
  미충족 표를 스레드에 올리고(`proceeding without: manual QA`), 열린 사전 조건을 모두 `waived`로 기록(`--by deploy-qa`,
  `--ref` 실행 id)한 뒤 잠금을 쥔 채 QA를 계속한다. QA를 건너뛰거나 줄이는 것이 아니다 — 돌릴 수 있는 케이스는 모두
  돌고, waived 케이스는 blocked로 남아 PASS가 될 수 없으며, 그 이슈는 필요한 것(`needs`)과 함께 수동 QA 목록에
  오른다. `ask=true`를 넘길 때만 잠금을 풀고 요청자에게 질문을 한 번 한 뒤
  `deployed, QA incomplete: waiting for precondition confirmation`으로 끝난다(실패가 아니다). 요청자가 스레드에서
  답하면 그 세션이 답을 게이트 파일(`<lockDir>/gates/…json`)에 기록하고 같은 인자에 `decisions=<게이트 파일>`을 붙여
  다시 부른다. `$autoz`로 요청한 배포에 워크플로우가 넘기는 `waive=autoz`는 그대로 받는다: waiver의 `--by`를 요청자,
  `--ref`를 요청 메시지 ts로 남기고 미충족 표에 `waived by $autoz`를 붙이며, `ask=true`보다 우선한다. 환경 스킬이
  `waive=`를 받지 않으면 `--preflight`를 다시 통과한 뒤 `zworkflow:deploy-qa`를 직접 부른다. 도구 문제(어댑터·스크린샷
  폴더·lockDir)는 사전 조건이 아니라 축소 모드로 처리한다. 프로필에 `qaEnv.accounts`(역할 → 계정 참조),
  `qaEnv.writes`(`allowed`/`forbidden`), `qaEnv.seed`(허용된 준비 동작과 정리), `qaEnv.logs`(서버 오류 로그 읽는 법)를
  적으면 그만큼 수동 QA로 넘어가는 케이스가 줄어든다. 없는 필드는 오류가 아니라 그 사전 조건이 `missing`이라는 뜻이다.
- QA 원장(`deploy-qa` Ledger, `scripts/ledger.mjs`): 환경마다 QA가 아직 끝나지 않은 이슈를 (이슈 키, 머지 묶음)당 한
  항목으로 기록한다. 프로필 `ledger`(원장 파일 경로, 기본 `<lockDir>/ledger.json`)와 `autoLimit`(한 실행이 자동 QA할
  최대 이슈 수, 기본 제한 없음)은 선택이다. 매 실행은 이번 배포 범위의 키를 넣고(배포 확인 = complete, CD 실패·미확인 =
  incomplete, 되돌림 = rolled-back), 아직 자동 QA를 시도하지 않은 이전 배포의 키까지 대상으로 삼는다. 최종 글은 이번
  결과, 수동 QA 목록(이유·필요한 것, 프로필 `report.mention`의 QA 그룹 멘션), 다음 자동 실행 대기 목록, 원장 대조 줄을
  싣고, 두 목록이 모두 비었을 때만 `QA complete`다. 트래커의 carry 라벨은 사람이 보는 표시로 남고, 무엇을 QA할지는
  원장이 정한다.
- 스킬 본문은 그 호스트의 적용표·프로필(`## Environment`)·정책(`## Policy`)을 들고, 절차는
  soma-work 번들 `zworkflow` 스킬 `deploy-qa` / `qa-issue` / `qa-report`를 호출한다.
- 이 스킬이 없는 호스트에서는 배포가 `ℹ️ no post-deploy QA on this host` 한 줄을 남기고 QA 없이 진행한다.

**환경 스킬 권한 — 어드민 승인.** 환경 플러그인의 스킬(이하 환경 스킬)은 그 호스트의 환경 값과 정책을 들고 있으므로
어드민(`ADMIN_USERS`)만 바로 쓴다. 그 밖의 사람은 어드민이 허용했을 때만 쓴다. 다른 사람의 개인 스킬을 쓸 때 소유자에게
허용을 묻는 흐름(`skill_perm_`)과 같은 방식이고, 여기서는 소유자 자리에 어드민이 있다.

- 어떤 플러그인이 환경 플러그인인지는 배포가 정한다. 위의 합치기가 `plugin.plugins[]`와 함께
  `plugin.envPlugins[]`에도 `plugin@marketplace-name`을 넣는다(추가만 한다). 이 표시가 붙은 플러그인의 스킬만 막힌다.
  설치 때 보안 스캔도 이 표시(이름과 마켓플레이스가 모두 같은 항목)로 갈린다 — 표시가 붙은 플러그인은 CRITICAL이어도
  지우지 않고 기록만 하고(리포트는 warn, 플러그인 이름·위험도를 적은 error 한 줄), 그 밖의 플러그인은 지금처럼 막고 지운다.
  그렇게 기록으로 남긴 설치는 그 항목이 표시된 동안만 캐시·백업·롤백에서 다시 쓰이고, 표시를 지우면 다음 기동이나
  `plugins update` 때 다시 검사해 막고 지운다. 이 검사가 들어간 첫 기동에서는 기존 캐시에 검사 기록이 없으므로 모든
  마켓플레이스 플러그인을 한 번씩 다시 받고, 예전에 Force Update로 들인 CRITICAL 플러그인은 지워진다(어드민이 Force
  Update를 다시 누를 때까지). 이름이 같은 플러그인을 두 마켓플레이스에서 함께 설정하면(예: 환경 플러그인 `acme-env@acme-env`와
  `acme-env@other`) 플러그인 디렉터리가 하나라 둘 다 로드하지 않고 그 디렉터리를 지우며(못 지우면 error 로그에 경로가
  남는다), error 로그가 하나를 이름을 바꾸라고 알린다. 스킬 목록·`$` 호출·autoskill은 플러그인 디렉터리에 있는 것이 아니라
  이번 기동(또는 `plugins update`·롤백)에서 설정되고 검사를 통과한 플러그인의 스킬만 쓴다 — 검사에 막혔거나 설정에서 뺀
  플러그인은 디렉터리가 남아 있어도 더는 쓰이지 않는다(번들 `zworkflow`·`local`은 그대로).
  표시가 없던 호스트는 이 기능이 들어간 첫 배포에서 표시가 붙는다(그 배포 로그는 `applied`).
- 막는 곳은 두 군데이고 판단은 한 함수다. 사람이 친 `$plugin:skill`(`SkillForceHandler`, 다른 스킬 안에 중첩된 참조
  포함)과 모델의 도구 호출(`evaluateToolPolicy` 6b단계)이다. 6b는 `Skill` 호출(배포 워크플로우가 `post-deploy`를
  부르는 길)과 함께 그 플러그인 파일을 직접 읽는 `Read`·`Glob`·`Grep`·`Bash`도 막는다 — 스킬 파일을 읽어 손으로
  따라 하는 우회를 닫기 위해서다. `<plugin>/skills/<skill>/` 아래는 그 스킬의 허용이, 플러그인의 다른 파일과
  `PLUGINS_DIR/.backups/<plugin>`은 "모든 환경 스킬" 허용이 있어야 읽힌다. `PLUGINS_DIR` 자체나 그 위 디렉터리를
  훑는 `Grep`·`Glob`도 같다. 경로는 세션 작업 디렉터리 기준으로 풀고 심볼릭 링크도 따라간다. `Write`·`Edit`·
  `NotebookEdit`로 그 파일을 고치는 것은 허용이 있어도 막는다(허용은 실행이지 수정이 아니다). `Bash`는 명령 문자열
  검사에 더해, 샌드박스가 켜진 비어드민 세션에 환경 플러그인 디렉터리와 백업의 OS 수준 읽기 금지
  (`sandbox.filesystem.denyRead`)가 걸린다 — 상대 경로·와일드카드·링크까지 막는다("모든 환경 스킬" 허용이면 풀린다).
  샌드박스를 끈 사용자(`sandbox off`)는 문자열 검사만 받는다. 어드민은 모두 묻지 않고 통과한다. 인시던트
  세션은 원래대로 그 위 단계에서 전부 막힌다. 스킬 이름이 없거나 문자열이 아닌 `Skill` 호출은 환경 플러그인이 있는
  호스트에서 거부한다(어드민에게 묻지는 않는다).
- 막히면 요청이 하나 기록되고(`DATA_DIR/skill-perm-requests.json`, 같은 스레드의 같은 요청은 다시 보내지 않는다)
  어드민 전원에게 DM이 간다. DM이 하나도 안 가면 요청한 스레드에 어드민을 멘션해 올리고, 그것도 안 되거나 어드민이
  없으면 요청을 닫고 요청자에게 그렇게 알린다. 요청자 스레드에는 어느 경우든 한 줄이 남는다.
- 어드민 버튼(env-access WU4, #1212): **✅ 수락 (이 스레드)** = 그 요청자가 그 스레드에서만 12시간 동안 그 스킬을 쓴다
  (한 배포가 같은 스킬을 여러 번 부르므로 그 실행 한 번이다. 메모리에만 있어 재시작하면 사라진다). **❌ 거절** = 허용 없음.
  **📋 이 스킬 항상** = 그 요청자에게 그 스킬을 영구 허용. **🌐 `<환경>` 전체 항상** = 그 스킬이 속한 환경(아래)의 모든
  스킬과 그 환경 서버의 server-tools 도구(`ssh_exec`·GitHub 승인 · 머지 포함)를 그 요청자에게 영구 허용 — 스킬이 어느 환경에도
  속하지 않으면 이 버튼은 없다. WU4 전에 나간 카드의 **🌐 모든 환경 스킬 항상 허용**은 계속 처리된다.
  영구 허용은 `DATA_DIR/env-skill-grants.json`(`{allowAll, perSkill, perEnvironment}`)에 원자적으로 저장된다.
- 환경 = `config.json` `server-tools`의 한 절에 `envUser`(`env:<org>-dev2`)와 `skills`(`plugin:skill` 또는 `plugin:*`)를
  둔 것. 같은 `envUser`의 절 여럿은 한 환경이다. 두 환경이 같은 스킬을 주장하면 그 스킬은 어느 환경에도 속하지 않는다.
  환경 서버의 server-tools 호출(`server` 인자)은 비어드민에게 그 환경의 허용으로만 열린다 — 환경 전체 허용, 또는 그
  환경 스킬 하나의 허용(항상, 또는 그 스레드)이 있으면 연다. 어느 어드민이든
  답할 수 있고 먼저 누른 사람의 답 하나만 반영되며, 다른 어드민들의 DM도 결과로 바뀐다.
- 허용되면 요청한 턴을 요청자 이름으로 다시 보낸다. `$` 호출은 그 원문을, 모델의 `Skill` 호출은 "이어서 진행하라"는
  메시지를 보낸다. 배포 세션이면 QA를 건너뛴 repo의 사전점검·배포 확인·QA를 같은 인자로 다시 돈다(`deploy.prompt`).
- 영구 허용을 거두는 곳은 대시보드 설정 › 스킬 › 환경 스킬(관리자 모드): "모든 환경 스킬", 스킬별, 그리고 환경별
  "전체(스킬·서버 도구)" 칸에서 사람을 뺀다(다음 호출부터 적용). 파일(`DATA_DIR/env-skill-grants.json`)을 손으로 고쳐도 된다.
- 카드는 만들 때의 환경을 요청에 적는다. 그 뒤 설정이 바뀌어 스킬이 다른 환경에 속하면 "전체 항상"은 거절되고 요청은
  열린 채 남는다. 두 환경이 같은 스킬을 주장하면 그 스킬의 허용은 어느 환경 서버도 열지 않는다. `config.json`이 잠깐
  깨지면 마지막으로 읽은 환경을 쓴다(게이트가 사라지지 않는다).

### 8.6 배포 워크플로우 샌드박스 허용 (배포 시 기록)

8단계 QA는 요청자의 배포 워크플로우 세션 안, SDK 샌드박스 안에서 돈다. 호스트에 따라 QA는 샌드박스가
허용하지 않는 것 — 호스트 디렉터리 쓰기(공유 QA lock, 실행 증거)와 QA 환경 호스트명으로의 네트워크 —
이 더 필요하다. 그 허용을 runner마다 `config.json#deploySandbox`에 쓴다. 설정 위치는 §8.5와 같은
Actions **repo secrets**, 채널마다 하나, 서로 넘어가지 않는다:

| 시크릿 | 채널 |
|------|------|
| `PREVIEW_DEPLOY_SANDBOX` | 프리뷰 (`deploy/dev`, main dispatch) |
| `PRODUCTION_DEPLOY_SANDBOX` | 프로덕션 (`deploy/prod`) |

```text
# runner-label|user[,user...]|domain[,domain...]|path[,path...]
runner-a|UAPPROVED1|qa.example.test,admin.qa.example.test|/srv/qa/lock,/srv/qa/runs
```

- user = Slack 사용자 ID. domain = **정확한 호스트명만** (소문자; 와일드카드·스킴·포트·경로·IP 리터럴 불가).
  path = 정규화된 절대 경로, 3단계 이상 (`/srv/qa/lock`은 되고 `/srv/qa`는 안 된다). 시스템 루트(`/tmp`,
  `/var`, `/private`, `/etc`, `/usr`, `/opt`, `/Library`, `/System`, `/Applications` 등)와 같거나, 그 아래거나,
  그 위인 경로는 안 된다. `/Users`·`/home`과 홈 디렉터리 자체(`/Users/<이름>`)도 안 되지만, 홈 디렉터리
  **안**(`/Users/<이름>/qa/lock`)은 된다. 데몬은 실행 시 심볼릭 링크를 거쳐 다른 곳으로 풀리는 경로를 버린다.
  domain·path 칸은 비워도 되고, 같은 runner의 여러 줄은 합쳐진다. 형식이 틀린 줄이나 채널 label 집합에
  없는 runner는 (다른 runner 줄이어도) 배포를 실패시킨다.
- 데몬은 이 허용을 **배포 워크플로우 세션**의 턴에만, 그 턴을 **보낸 사람과 세션 주인이 둘 다** user 목록에
  있을 때만 붙인다 (같은 사람이면 한 번으로 친다). 같은 스레드에 다른 사람이 답한 턴에도, 목록에 없는 사람이
  주인인 세션의 턴에도 붙지 않는다 — 세션 주인은 실행 중인 턴에 메시지를 밀어 넣을 수 있기 때문이다. path는
  항상, domain은 보낸 사람의 네트워크 허용 목록이 켜져 있을 때만 더해진다. 다른 워크플로우, 샌드박스가 꺼진
  사용자는 그대로다.
- §8.5와 달리 **교체**다: 그 runner의 줄이 있으면 키를 그 합집합으로 쓰고, 없으면(시크릿이 비었을 때 포함)
  키를 지운다 — **시크릿에서 줄을 지우면 다음 배포에서 허용이 회수된다.** 줄도 키도 없는 호스트는 대상을
  검사하지도 쓰지도 않는다 (`nothing to apply`).
- Deploy 스텝은 `apply-env-plugins.js` 옆에서 `node dist/deploy/apply-deploy-sandbox.js`를 같은 두 번
  (`--check`는 stop 전, 실제 기록은 restart 전) 부르고, 개수만 출력한 뒤 값을 `unset`한다. `/z plugin`
  저장은 이 키를 보존한다.

---

## 9. GitHub Environments 설정

새로운 브랜치를 배포하려면 `deploy.yml`에 브랜치를 추가하고, GitHub Environment를 설정해야 한다.

### 9.1 deploy.yml 수정

```yaml
# .github/workflows/deploy.yml
on:
  push:
    branches:
      - main
      - deploy/prod
      - staging    # ← 새 브랜치 추가
```

### 9.2 deploy.yml 환경 매핑 수정

현재 `deploy.yml`은 `main -> /opt/soma-work/dev`, `deploy/prod -> /opt/soma-work/main` 으로 분기한다. 추가 환경을 지원하려면:

```yaml
      - name: Determine environment
        id: env
        run: |
          case "${{ github.ref_name }}" in
            main)    echo "env=dev" >> "$GITHUB_OUTPUT" ;;
            deploy/prod) echo "env=main" >> "$GITHUB_OUTPUT" ;;
            staging) echo "env=staging" >> "$GITHUB_OUTPUT" ;;
            *)       echo "env=dev" >> "$GITHUB_OUTPUT" ;;
          esac
```

### 9.3 GitHub Environment 생성 (gh CLI)

```bash
REPO="${REPO:-2lab-ai/soma-work}"
ENV_NAME="staging"      # environment 이름
BRANCH_NAME="staging"   # 배포 브랜치

# Environment 생성
gh api -X PUT "repos/${REPO}/environments/${ENV_NAME}" \
    --input - << JSON
{
    "deployment_branch_policy": {
        "protected_branches": false,
        "custom_branch_policies": true
    }
}
JSON

# Branch policy 추가
gh api -X POST "repos/${REPO}/environments/${ENV_NAME}/deployment-branch-policies" \
    --field name="${BRANCH_NAME}" \
    --field type="branch"

echo "Environment '${ENV_NAME}' 생성 완료 (branch: ${BRANCH_NAME})"
```

### 9.4 scripts/service.sh 커스텀 환경 지원

`scripts/service.sh`는 기본적으로 `main`과 `dev`만 인식한다. 커스텀 환경을 추가하려면:

```bash
# scripts/service.sh의 resolve_env() 함수에 추가 필요:
# staging)
#     SERVICE_NAME="ai.2lab.soma-work.staging"
#     PROJECT_DIR="/opt/soma-work/staging"
#     ;;

# 또는 현재 디렉토리 모드로 사용:
cd /opt/soma-work/staging
/path/to/scripts/service.sh install    # ENV_ARG 없이 = 현재 디렉토리 사용
```

> **Tip**: main/dev 이외 환경은 `scripts/service.sh`를 직접 수정하거나,
> 배포 디렉토리에서 직접 `node dist/index.js`로 실행.

---

## 10. 첫 배포 트리거

### 10.1 브랜치 생성 및 푸시

```bash
# 로컬 레포에서
git checkout -b staging
git push -u origin staging
```

### 10.2 배포 확인

```bash
# GitHub Actions 실행 상태 확인
gh run list --repo ${REPO} --branch staging --limit 3

# 특정 실행 로그 확인
gh run view <RUN_ID> --repo ${REPO} --log
```

### 10.3 일부 호스트에만 배포 (dev)

`PREVIEW_DEPLOY_TARGETS`는 채널의 전체 목록이다. 여기서 호스트를 빼서 좁히지 않는다: env 플러그인·배포 샌드박스 secret 줄이 그 목록 전체를 기준으로 검사돼서, 빠진 호스트를 가리키는 줄이 남아 있으면 다른 호스트의 배포까지 실패한다. 대신 고른다:

```bash
# 봇·통합(contents 쓰기 권한만 있음): main HEAD를 고른 호스트에만. 대상은 반드시 적는다.
gh api repos/${REPO}/dispatches -f event_type=deploy-dev -f 'client_payload[targets]=<러너 라벨>'

# 사람(actions 쓰기 권한 있음): 같은 일을 workflow_dispatch로
gh workflow run deploy --repo ${REPO} --ref main -f confirm=deploy -f targets=<러너 라벨>

# deploy/dev push를 늘 일부 호스트로만 보내려면 (비우면 전부)
gh variable set PREVIEW_PUSH_TARGETS --repo ${REPO} --body '<러너 라벨>[,<러너 라벨>]'
```

### 10.4 수동 배포 (CI 없이)

CI 설정 전이거나 급한 경우:

```bash
cd /opt/soma-work/${DEPLOY_ENV}
git pull origin ${DEPLOY_BRANCH}
npm ci
npm run build

# scripts/service.sh로 재시작
/path/to/scripts/service.sh ${DEPLOY_ENV} reinstall
# 또는 직접
/path/to/scripts/service.sh ${DEPLOY_ENV} stop
/path/to/scripts/service.sh ${DEPLOY_ENV} start
```

---

## 11. 서비스 검증

### 11.1 서비스 상태 확인

```bash
# scripts/service.sh 사용
./scripts/service.sh ${DEPLOY_ENV} status

# 또는 직접 확인
launchctl list | grep soma-work

# 로그 확인
./scripts/service.sh ${DEPLOY_ENV} logs stderr 50
./scripts/service.sh ${DEPLOY_ENV} logs follow    # 실시간
```

### 11.2 Slack 연결 확인

```bash
# 로그에서 Slack 연결 메시지 확인
grep -i "connected\|socket\|ready" /opt/soma-work/${DEPLOY_ENV}/logs/stderr.log | tail -5
```

### 11.3 봇 응답 테스트

Slack에서:
1. 봇에게 DM: "안녕"
2. 채널에서 @mention: "@Claude Code 안녕"
3. 응답이 오면 성공

---

## 12. Slack 채널 설정

### 12.1 전용 채널 생성

각 배포 환경에 전용 채널을 만들어 사용:

```bash
# Slack API로 채널 생성 (Bot Token 필요)
# 참고: channels:manage scope이 추가로 필요할 수 있음

# 수동이 더 간단:
# Slack에서 #workspace-staging 채널 생성 → 봇 초대
```

### 12.2 봇을 채널에 초대

채널에서 `/invite @앱이름` 또는 앱 이름을 mention하면 자동 초대 프롬프트가 뜸.

### 12.3 채널별 CWD 설정

채널에서 봇에게:
```
cwd /path/to/project
```

---

## 13. 트러블슈팅

### 서비스가 시작되지 않음

```bash
# 로그 확인
./scripts/service.sh ${DEPLOY_ENV} logs stderr 100

# .env 파일 확인
cat /opt/soma-work/${DEPLOY_ENV}/.env | head -5

# 토큰 형식 확인
grep "^SLACK_BOT_TOKEN=" /opt/soma-work/${DEPLOY_ENV}/.env | cut -c1-15
# → "SLACK_BOT_TOKEN=xoxb-" 이어야 함
```

### Runner가 offline

```bash
# Runner 서비스 상태
cd ~/actions-runner
./svc.sh status

# 재시작
./svc.sh stop
./svc.sh start

# 재등록 (토큰 만료 시)
REG_TOKEN=$(gh api -X POST "repos/${REPO}/actions/runners/registration-token" --jq '.token')
./config.sh remove --token "$REG_TOKEN"
./config.sh --url "https://github.com/${REPO}" --token "$REG_TOKEN" --name "$(hostname -s)" \
    --labels "self-hosted,macOS,ARM64,soma-work" --unattended --replace
./svc.sh install
./svc.sh start
```

### 듀얼 인스턴스 충돌

**증상**: 메시지가 두 번 오거나, 응답이 끊김
**원인**: 같은 Slack 토큰으로 2개 인스턴스 실행
**해결**: 하나를 중지하거나, 각각 다른 Slack 앱 사용

```bash
# 모든 soma-work 서비스 상태 확인
./scripts/service.sh status-all

# 충돌하는 인스턴스 중지
./scripts/service.sh dev stop
```

### 배포 후 서비스가 구 버전

```bash
# dist/version.json 확인
cat /opt/soma-work/${DEPLOY_ENV}/dist/version.json | jq '.version, .commitHashShort'

# 수동 빌드 후 재시작
cd /opt/soma-work/${DEPLOY_ENV}
git pull
npm ci && npm run build
./scripts/service.sh ${DEPLOY_ENV} restart
```

### 배포 알림의 "변경 사항"이 이상하다

`DEFAULT_UPDATE_CHANNEL`에 오는 배포 알림은 **그 호스트**에서 무엇이 바뀌었는지를 보여 준다.
dev 태그는 어느 호스트에 배포하든 하나씩 생긴다. 그래서 직전 태그 기준으로 노트를 만들면 문제가 생긴다.
하루 한 번 배포되는 호스트는 건너뛴 변경을 놓친다. 다른 호스트가 먼저 받은 커밋을 받으면 범위가 비어 버린다.
예전에는 이 경우 노트가 "Initial release"로만 나왔다.

알림은 다음 세 파일로 만든다.

- 이전 버전: `dist/previous-version.json`. 배포가 덮어쓰기 직전의 `version.json`이다. `scripts/deploy/sync-bundle.sh`가 남긴다.
- 변경 목록: `dist/release-history.json`. main의 first-parent 이력을 PR 제목으로 적은 것이다. `scripts/version-bump.sh`가 `scripts/release-notes.mjs`로 만든다.
- 알린 기록: `data/release-notified.json`. 같은 빌드로 재시작하면 이 기록이 있어 알림을 다시 올리지 않는다.

```bash
cd /opt/soma-work/${DEPLOY_ENV}
jq '.tag, .commitHashShort' dist/previous-version.json dist/version.json
jq '.entries[:5]' dist/release-history.json
cat data/release-notified.json
```

이전 버전 파일이 없으면 번들의 기본 노트를 쓴다. 기본 노트는 같은 커밋이 아닌 직전 태그부터의 PR 목록이다.
첫 배포나 예전 배포 스크립트로 배포한 경우가 여기에 해당한다.

---

## (삭제됨) 부록 A · 부록 B

- **부록 A — 3-Phase 배포 스크립트.** `scripts/new-deploy-setup.sh`는 deprecation shim이 되었다:
  안내 한 줄을 출력하고 `somawork setup`으로 `exec` 한다 (`DEPLOY_ENV=dev` → `--profile preview`,
  `DEPLOY_ENV=main` → `--profile production`). 토큰 프롬프트, 레포 상대 `.env` 쓰기,
  `/opt/soma-work/<env>` 클론, `.new-deploy-state` 파일은 전부 삭제되었다. 플릿 노드는 이 문서
  §3–§12를 직접 따른다.
- **부록 B — AI 에이전트용 실행 체크리스트.** 본문의 중복이라 삭제했다. §3–§12가 그대로 실행
  순서다.

---

## 부록: 다중 Runner 환경에서 특정 노드 배포

여러 서버에 Runner가 등록된 경우, 특정 노드에서만 특정 브랜치를 배포하려면:

### Runner 레이블 전략

```bash
# 서버 A (deploy/prod 전용)
./config.sh ... --labels "self-hosted,macOS,ARM64,soma-work,prod-node"

# 서버 B (main 전용 dev 배포)
./config.sh ... --labels "self-hosted,macOS,ARM64,soma-work,dev-node"
```

### Workflow 매트릭스

```yaml
# .github/workflows/deploy.yml
jobs:
  deploy:
    runs-on:
      - self-hosted
      - soma-work
      - ${{ github.ref_name == 'deploy/prod' && 'prod-node' || 'dev-node' }}
```

현재 워크플로우에서는 main 브랜치가 devbox-a와 devbox-b의 `/opt/soma-work/dev`로 배포되고,
deploy/prod 브랜치는 devbox-a의 `/opt/soma-work/main`으로 배포된다.
