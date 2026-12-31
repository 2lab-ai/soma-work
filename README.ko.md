<h1 align="center">soma-work</h1>

<p align="center"><strong>슬랙에 말하면, 일하는 게 보입니다.</strong></p>

<p align="center">직접 띄워 쓰는 슬랙 봇입니다. 팀이 맡긴 일을 Claude Code 에이전트가 하고, 맡긴 일마다 열어 볼 수 있는 카드가 생깁니다.</p>

<p align="center">
  <a href="https://github.com/2lab-ai/soma-work/actions/workflows/ci.yml"><img src="https://github.com/2lab-ai/soma-work/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <a href="https://github.com/2lab-ai/soma-work/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-ISC-blue.svg" alt="License: ISC" /></a>
</p>

<p align="center">
  <a href="#슬랙에서-시키기">슬랙에서 시키기</a> · <a href="#대시보드에서-확인하기">대시보드에서 확인</a> · <a href="#카드에서-이어서-시키기">이어서 시키기</a> · <a href="#지켜보기">지켜보기</a> · <a href="#대시보드에서-바로-시키기">바로 시키기</a> · <a href="#끼어들기">끼어들기</a> · <a href="#프로젝트-실험">프로젝트</a> · <a href="#실행하기">실행하기</a> · <a href="#문서">문서</a> · <a href="./README.md">English</a>
</p>

[![41초 데모 영상: 슬랙에서 시킨 일이 대시보드에 카드로 뜨고, 카드에서 이어서 시키면 작업 목록과 작업 로그가 움직이고, 말로도 일을 맡긴다](assets/readme/ko/demo-poster.png)](https://github.com/2lab-ai/soma-work/releases/download/v0.3/soma-work-v0.3-demo-ko.mp4)

<p align="center"><sub>▶ <a href="https://github.com/2lab-ai/soma-work/releases/download/v0.3/soma-work-v0.3-demo-ko.mp4">데모 영상, 41초</a>: 슬랙에서 시키고, 대시보드에서 보고, 카드에서 이어서 시키고, 말로도 맡깁니다. 실제 세션 하나를 슬랙과 대시보드에서 찍었습니다. (<a href="https://github.com/2lab-ai/soma-work/releases/download/v0.3/soma-work-v0.3-demo-en.mp4">영문 UI</a> · <a href="https://github.com/2lab-ai/soma-work/releases/tag/v0.3">v0.3 릴리스</a>)</sub></p>

<p align="center">
  <a href="https://github.com/2lab-ai/soma-work/releases/download/v0.3/soma-work-llmux-demo-ko.mp4"><img src="assets/readme/ko/usage-poster.png" width="49%" alt="73초 실제 사용 데모: 슬랙에서 시킨 일을 카드에서 이어 가고, 말로 일을 맡기고, 여러 모델이 나눠 맡은 일의 요청 원문과 비용까지 연다" /></a>
  <a href="https://github.com/2lab-ai/soma-work/releases/download/v0.3/soma-work-x-llmux-ko.mp4"><img src="assets/readme/ko/llmux-poster.png" width="49%" alt="51초 soma-work × llmux 영상: 슬랙에서 시킨 일과 그 카드, 에이전트가 부른 모델 호출을 llmux에서 요청 원문까지 연다" /></a>
</p>

<p align="center"><sub>▶ <a href="https://github.com/2lab-ai/soma-work/releases/download/v0.3/soma-work-llmux-demo-ko.mp4">실제 사용 데모, 73초</a>: 슬랙에서 시키고, 카드에서 이어 가고, 말로 맡기고, 여러 모델에 나눠 맡기고, 요청 원문과 비용까지 봅니다. ▶ <a href="https://github.com/2lab-ai/soma-work/releases/download/v0.3/soma-work-x-llmux-ko.mp4">soma-work × llmux, 51초</a>: 에이전트의 모든 호출은 <a href="https://github.com/2lab-ai/llmux">llmux</a>를 거치고, 하나하나 열어 볼 수 있습니다. (영문판: <a href="https://github.com/2lab-ai/soma-work/releases/download/v0.3/soma-work-llmux-demo-en.mp4">데모</a> · <a href="https://github.com/2lab-ai/soma-work/releases/download/v0.3/soma-work-x-llmux-en.mp4">soma-work × llmux</a>)</sub></p>

![soma-work 대시보드: 맨 위에 프로젝트가 있고, 그 아래 응답 필요·실행 중·완료 세 열에 작업 카드가 놓인다. 카드마다 상태·슬랙 채널·비용이 보이고, 질문에 버튼으로 답하는 카드와 PR·TL;DR이 붙은 카드가 있다](assets/readme/ko/board.png)

<sub>예시 데이터로 찍은 대시보드입니다. 아래 녹화들은 2026년 11월의 실제 세션이라, 화면의 작은 부분은 지금과 조금 다를 수 있습니다.</sub>

## 슬랙에서 시키기

채널에서 봇을 멘션하면, 봇이 작업 스레드를 새로 열고 거기서 답합니다.

![슬랙: 봇을 멘션해 한 줄로 시키면, 봇이 작업 스레드를 새로 열고 거기서 답한다](assets/readme/ko/slack.gif)

## 대시보드에서 확인하기

같은 요청이 보드에 카드로 올라와 있습니다. 열면 **대화** 맨 위에 내가 슬랙에 쓴 메시지가, 그 아래에 에이전트의 답이 있습니다.

![대시보드: 슬랙 요청으로 생긴 카드를 열면 슬랙 메시지와 답이 보인다](assets/readme/ko/pickup.gif)

## 카드에서 이어서 시키기

카드 입력창에 다음 지시를 씁니다. 같은 슬랙 스레드에 올라가고(“via Dashboard” 표시), 에이전트는 하던 일을 이어 갑니다.

![열어 둔 카드에 다음 지시를 써서 보내면 에이전트가 이어서 일한다](assets/readme/ko/continue.gif)

## 지켜보기

- **대화:** 내 지시와 에이전트의 답이 차례로 보입니다.
- **작업:** 에이전트의 계획. 단계마다 완료·진행 중·대기가 표시됩니다.
- **작업 로그:** 도구 호출 하나하나가 실행되는 대로, 작업별로 묶여 쌓입니다(내 작업만, 관리자는 전부).
- **변경점:** 그 작업이 코드에서 바꾼 것을 봅니다.

![카드를 열면 대화, 작업 목록, 라이브 작업 로그 순서로 보인다](assets/readme/ko/work.gif)

## 대시보드에서 바로 시키기

- **새 작업:** 쓰고 **작업 시작**을 누릅니다. 고른 채널에 슬랙 스레드가 생깁니다.
- **계획:** 새 작업에서 켜면 에이전트가 계획부터 씁니다. 내가 시작해야 일이 시작됩니다.
- **받아쓰기:** 새 작업이나 카드 입력창에서 누르고 말하면, 말하는 대로 글자가 써집니다.

![새 작업에 지시를 입력해 보내면, 같은 문장 그대로 카드가 보드에 올라온다](assets/readme/ko/ask.gif)

![받아쓰기: 말하는 대로 새 작업 입력창에 글자가 써진다](assets/readme/ko/voice.gif)

## 끼어들기

- **물어 올 때:** 권한 요청이나 질문이 생기면 카드가 **응답 필요**로 옮겨집니다. 카드에서도, 슬랙에서도 답할 수 있습니다.
- **방향 바꾸기:** 일하는 중에 ↵는 다음 단계로 넣고, ⌘↵(Ctrl+↵)는 지금 반영합니다. 보낸 메시지는 채팅창에 바로 뜨고, 대기 중 · 처리 중 · 반영됨 상태가 말풍선 위에 표시됩니다.
- **중지·되돌리기:** 멈추거나, 문맥을 이전 시점으로 되돌립니다.

## 돌아오는 것

- 작업의 PR·이슈·문서가 카드에 붙습니다. PR과 이슈는 상태도 보입니다.
- 일이 끝나면 TL;DR이 붙습니다.
- 카드마다 비용·토큰·모델이 보입니다.

## 프로젝트 (실험)

며칠에 걸쳐 작업이 여럿 필요한 일을 위한 것입니다. 채팅 하나가 일을 나눠 시키고 결과를 알려 줍니다.

[![프로젝트: 채팅에 한 번 시키면 작업 둘이 생기고, 둘 다 끝나면 글 하나로 알려 준다](assets/readme/ko/projects.gif)](https://github.com/2lab-ai/soma-work/releases/download/v0.3/soma-work-projects-demo-ko.mp4)

- **한 번만 말합니다.** 프로젝트가 작업을 새로 시작하거나, 그 일을 아는 작업에 이어서 시킵니다.
- **한곳에서 듣습니다.** 작업이 끝나거나 내가 할 일이 생기면 같은 채팅에서 알려 줍니다.
- **기억합니다.** 모든 작업이 프로젝트의 목표와 지침, 메모리에서 시작합니다.
- **결정은 내가 합니다.** 스스로 승인하지 않습니다. 채팅에 "머지해"라고 쓰면 그 승인을 작업에 전합니다. 동료의 지시는 내가 허락할 때까지 기다립니다.

▶ [프로젝트 영상, 49초](https://github.com/2lab-ai/soma-work/releases/download/v0.3/soma-work-projects-demo-ko.mp4) ([영문 UI](https://github.com/2lab-ai/soma-work/releases/download/v0.3/soma-work-projects-demo-en.mp4)). 예시 데이터로 찍었습니다. 답변은 미리 써 둔 것이고, 작업은 실제로 일하지 않습니다. **[프로젝트가 무엇이고 어떻게 써 보는지](docs/misc/guides/projects.ko.md)**. 기본은 꺼져 있습니다. 봇에게 `projects on`을 보내면 켜집니다.

## 실행하기

내 컴퓨터에서 직접 띄웁니다. 지금은 소스에서 실행합니다(Node.js 20 이상).

1. [`infra/slack/slack-app-manifest.json`](infra/slack/slack-app-manifest.json)으로 슬랙 앱을 만들고 설치합니다. 봇 토큰(`xoxb-`)과 `connections:write` 권한의 앱 토큰(`xapp-`)을 복사합니다.
2. 모델을 연결합니다. 같은 컴퓨터에 [llmux](https://github.com/2lab-ai/llmux)를 띄우고 거기서 계정에 로그인합니다(▶ [llmux 소개 영상, 48초](https://github.com/2lab-ai/llmux/releases/download/v0.2.26/llmux-intro-ko.mp4)). soma-work는 `http://localhost:3456`의 llmux를 씁니다. 주소가 다르면 `.env`의 `ANTHROPIC_BASE_URL`에 적습니다.
3. 빌드하고 띄웁니다.

```bash
git clone https://github.com/2lab-ai/soma-work.git && cd soma-work
npm install && npm run build
cp .env.example .env    # SLACK_BOT_TOKEN, SLACK_APP_TOKEN, BASE_DIRECTORY, ADMIN_USERS(내 슬랙 유저 ID)
npm run dev
```

대시보드는 `http://127.0.0.1:3000/dashboard`입니다(`main`이 아닌 브랜치에서는 33000번 포트). 로그인하려면 슬랙에서 봇에게 `dashboard`라고 보내고 받은 링크를 여세요. 전체 안내: [soma-work 실행](docs/misc/guides/setup.ko.md)

## 워크플로우만 쓰기

soma-work의 에이전트 워크플로우 `zworkflow`는 Claude Code 플러그인입니다. 슬랙 없이 쓸 수 있습니다.

```text
/plugin marketplace add 2lab-ai/soma-work
/plugin install zworkflow@soma-work
```

자세한 내용: [zworkflow 플러그인 README](./src/local/README.ko.md)

## 문서

- [soma-work 실행](docs/misc/guides/setup.ko.md): 설치, 설정, 배포, GitHub, 문제 해결
- [프로젝트](docs/misc/guides/projects.ko.md): 일 하나에 채팅 하나 (실험)
- [명령어](docs/misc/guides/commands.ko.md): `/z`, `%`, `$`, 접두어 없는 명령어
- [기능과 아키텍처](docs/misc/guides/features.ko.md): 기능 전체
- [soma-work 개발](docs/misc/guides/contributing.ko.md): 프로젝트 구조, 설계 원칙, 테스트
- [문서 지도](docs/README.md), [ADR](docs/adr/README.md)

이 저장소에서 일하는 AI 에이전트라면 [`CLAUDE.md`](CLAUDE.md)와 [`AGENTS.md`](AGENTS.md)를 먼저 읽으세요.

## 라이선스

[ISC](./LICENSE)
