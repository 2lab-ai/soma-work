# SSOT — dev-tools split (GitHub·전화 도구를 server-tools에서 뺀다)

Status: in-progress · 작성 2026-12-03 · 기준 커밋 main `cbe0356fe` · 에픽 #1578

## SSOT-LIST (시간 순, append-only)

이 레포는 sanitize 계약(공개 레포 — 사설 호스트 이름 · 고객 조직 이름 · 고객 도메인 금지)을 지킨다. 아래 원문에는 그런
이름이 없어 고친 글자가 없다. 원문 축자본은 소유자 작업 기록에 있다.

### SSOT_1 — 2026-12-01 (원문 그대로)

> 샌드박스 밖 server-tools에 gh 호출할수 있도록 추가해줘 이거 좀 일반화할수 없나? gh_read gh_pr 좇나 별로인데? 그리고
> 이건 서버 툴이 아님 지금 server-tools은 사실상 환경별 외부 환경 서버에 대한 컨트롤 용이고 gh는 일반적인 개발툴이잖아
> dev-tools mcp를 만들고 여기에 추가해줘야함 아니 지금 디폴트로 git mcp 제공해주는데 여기서 지금 pr 처리 못하는거지?

이 요청의 첫 부분(dev-tools MCP와 봇 신원 `gh`)은 #1574로 끝났다 — `docs/current/spec/07-permission-system.md`,
`docs/current/spec/dev-tools-gh-trace.md`.

### SSOT_2 — 2026-12-02 (원문 그대로)

> 이 다음에 해야할 일 계획해줘 당연히 지금 서버툴에 잘못들어간 내용을 분리하는 작업이지

### SSOT_3 — 2026-12-02 (계획 질문 "전화 도구도 분리하나"에 대한 답, 원문 그대로)

> 전화도 분리

### SSOT_4 — 2026-12-03 (원문 그대로)

> /zworkflow:using-dotprd 배포까지 진행

### SSOT_5 — 2026-12-03 (원문, 계정 주소만 치환)

> dev-tools에 gh에서도 `<AI 작업 계정 메일>`도 추가로 추가할 수 있도록해줘. 고를수 있도록 지금 이지랄함

(봇이 자기 PR을 승인하지 못해 사람에게 넘기던 카드를 붙여 보냄 — 43 결정 12.)

### SSOT_6 — 2026-12-03 (질문에 대한 답, 원문 그대로)

- 환경 · 개인 스킬의 승인을 새 경로로 바꾸는 수정이 막혔다는 질문에: "허용할 테니 바꿔라"
- 실제 전화 한 번으로 마지막 시험을 할지에: "걸지 마라"

## 확정 스코프

- server-tools에는 환경 서버를 다루는 도구만 남긴다: `list` · `list_service` · `list_stack` · `logs` · `ssh_exec` · `login` ·
  `cf_api` · `db_query` · `redis_query` · `mongodb_query` · `clickhouse_query`.
- GitHub은 `mcp__dev-tools__gh` 하나로 한다. 환경 계정이 필요한 일(승인 · 머지)은 같은 도구의 `account`로 한다.
  `gh_read` · `gh_pr`는 없어진다.
- 전화(`phone_call` · `phone_calls`)는 새 내부 MCP `phone`으로 옮긴다.
- 설정 위치(server-tools 서버의 `github` · `phone` 절)는 옮기지 않는다 — 2026-12-03 D0 R1 리뷰(43 결정 11).
- 환경의 PR 승인 · 머지 흐름이 중단 없이 새 경로로 돈다.
- "배포까지" = 단위마다 머지 → dev 배포(`deploy-dev` 대상 셋) → 배포 후 실측. 옛 도구의 제거(D5)는 43 결정 10의 조건(쓰기 경로
  7일 관측)이 선 뒤에만 한다 — 시간 조건이라 그 전에는 끝났다고 하지 않는다.

## 비스코프

- 봇 신원 `gh`(`account` 없음)의 허용표 변경.
- 원격 노드 중계 자체(#1532 RN-4b) — 이 워크스트림은 그 중계가 dev-tools · phone을 메인에서 돌린다는 사실에만 기댄다.
- 운영 호스트의 봇 데이터(환경 스킬) 전환은 레포 밖 운영 단계다. 설정 위치 이동은 이 워크스트림에 없다(43 결정 11).
