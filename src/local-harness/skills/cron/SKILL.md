---
name: cron
description: "Use when the user wants to see or change scheduled jobs, including a job's model or where its output goes. Triggers: 'cron', 'schedule', 'scheduler', '크론', '스케줄', '스케쥴', '스케줄러'."
---

# cron — 크론잡 관리 UI

유저가 `cron` / `schedule` / `크론` / `스케줄` / `스케쥴` 등을 입력하면 이 스킬로 진입한다.
목적: 현재 크론잡을 리스트업하고, 각 잡의 **모델**과 **출력 대상**을 버튼 몇 번으로 확인·변경하게 한다.

## 권한 모델 (admin scoping)

- 스코핑은 서버 측(`SOMA_CRON_CONTEXT.isAdmin`, 부모 프로세스가 ADMIN_USERS로 계산)에서 강제된다. 스킬은 이를 신뢰하고 그대로 렌더한다.
- **non-admin**: `cron_list`가 자기 잡만 반환한다. owner 파라미터는 서버가 거부한다.
- **admin**: `cron_list`가 모든 유저의 잡을 `owner:<@U...>`와 함께 반환한다. 다른 유저의 잡을 수정/삭제할 때는 `cron_update`/`cron_delete`에 **owner 파라미터를 반드시 명시**한다 (암묵적 cross-user 수정은 서버가 거부).

## Flow

### 1. 리스트업

`mcp__cron__cron_list`를 호출하고 결과를 그대로 가공해 보여준다. 잡마다 반드시 표기:

- 이름, 스케줄(`0 9 * * 1-5` + 사람이 읽는 설명, KST 변환 포함 — cron은 UTC 평가)
- **모델**: `model:default(creator current model)` → "만든 사람(오너)의 현재 기본 모델을 실행 시점에 사용" / `opus(latest)` · `fable(latest)` → 실행 시점의 최신 opus·fable(1M) / `fast` → sonnet / `custom(<id>)` → 고정 모델
- **출력 대상**: `target:channel`(모델이 실행) / `thread(ts:...)`(스레드에 프롬프트 글만 답글) / `dm`(오너에게 프롬프트 글만 DM) — 기본값도 생략하지 말고 명시
- admin 뷰면 owner(`<@U...>`)도 표기

잡이 없으면 "등록된 크론잡 없음" + `cron_create` 사용법 한 줄로 끝낸다.

### 2. 변경 대상 선택 — UIAskUserQuestion

`zworkflow:UIAskUserQuestion` 스킬(= `mcp__model-command__run` ASK_USER_QUESTION)로 **user_choice_group** 하나에 묶어 질문한다:

- Q1 "어떤 잡을 변경할까요?" — 잡당 옵션 1개 (label: 잡 이름, description: 현재 모델·출력 대상 요약) + "변경 안 함"
- Q2 "무엇을 변경할까요?" — `모델 변경` / `출력 대상 변경` / `스케줄·프롬프트 변경` / `삭제`

질문 prefix는 `[small]` 정도면 충분하다. 잡이 1개뿐이면 Q1을 생략하고 그 잡을 대상으로 Q2만 묻는다.
**버튼 상한 주의**: 질문당 옵션은 최대 4개다. 잡이 4개 이상이면 Q1 옵션에 전부 넣지 말고, 1단계 리스트에 번호를 붙인 뒤 상위 3개 + "다른 잡(번호/이름 입력)"으로 구성하고 나머지는 `✏️ Other` 입력으로 받는다.

### 3. 값 선택 — 두 번째 질문

**모델 변경** 선택 시 — Slack 버튼은 **질문당 최대 4개**(+자동 `✏️ Other`)이므로 2단계로 나눈다:

1단계 (recommended = default, 옵션 4개 — 상한 꽉 참):

- `default` — 만든 사람의 **현재** 기본 모델을 실행 시점에 사용 (override 해제, 추천) → 즉시 적용
- `opus` — 실행 시점의 최신 opus(1M) (`model_type=opus`) → 즉시 적용
- `fable` — 실행 시점의 최신 fable(1M) (`model_type=fable`) → 즉시 적용
- `다른 모델 선택` → 2단계 질문으로 진행

2단계 (특정 모델, 옵션 4개 + `✏️ Other`):

- `fast` — sonnet (`model_type=fast`) / `claude-sonnet-4-6` / `gpt-5.6-sol` / `gpt-6-astra[1m]` (고정 id는 `model_type=custom`; canonical id는 `src/user-settings-store.ts` AVAILABLE_MODELS 기준 — drift 주의)
- 그 외 모델(버전 고정 opus/fable, haiku 등)은 렌더러가 자동으로 붙이는 `✏️ Other` 입력으로 받아 `model_type=custom, model_name=<입력>`으로 전달 (5번째 이후 옵션은 잘리므로 절대 4개를 넘기지 말 것)

**출력 대상 변경** 선택 시:

- `channel` — 프롬프트를 모델이 실행한다. `fastlane`이면 늘 새 스레드, `default`면 깨어 있는 잡의 세션에서, 없으면 채널에 새 메시지. `thread`였던 잡은 그 스레드를 그대로 지닌다(떼려면 `clear_threadTs: true`)
- `thread` — 프롬프트 글만 지정 스레드에 답글 (threadTs 필요 — 현재 스레드를 쓰려면 컨텍스트의 threadTs 전달)
- `dm` — 프롬프트 **글만** 잡 오너에게 DM으로 보낸다. 모델은 실행하지 않는데 히스토리에는 `success`로 남는다(`thread`도 같다) — 알림용이다. 결과를 DM으로 받을 잡은 `channel`로 두고 아래 `cron output <name> <@사람>`을 쓴다

### 4. 적용 + 확인

`mcp__cron__cron_update`로 적용한다 (부분 업데이트 — 바꿀 필드만 전달):

- 모델: `{name, model_type: 'default'}` (해제) / `{name, model_type: 'opus'}` · `{name, model_type: 'fable'}` (최신 추종) / `{name, model_type: 'fast'}` / `{name, model_type: 'custom', model_name: 'gpt-6.2-sol'}`
- 출력: `{name, target: 'dm'}` / `{name, target: 'thread', threadTs: '...'}` / `{name, target: 'channel'}`
- admin이 타인 잡 수정: `{name, owner: 'U...', ...}`
- 실행 조건: `{name, condition: 'claude.subscriptions > 5.0'}` / 해제 `{name, condition: ''}` (아래 §실행 조건)
- 삭제 선택 시엔 `mcp__cron__cron_delete` (`admin`은 owner 명시)

적용 후 `cron_list`를 다시 호출해 변경된 상태를 보여주고 종료한다. 스케줄러는 매 tick마다 디스크에서 다시 읽으므로 재시작 없이 다음 분부터 반영된다.

## 다른 채널에 게시하는 잡 (output channels)

- 잡은 자기 스레드에 답한다. 다른 채널을 읽거나 리포트를 올려야 하면 잡의 오너가 Slack에서 `cron output <name> <#채널 | @사람> …`를 직접 친다(비우기: `none`). 사람은 봇이 그 사람에게 보내는 DM이다 — `channel`에 그 사람의 ID(`U…`)를 준다. `cron_create`/`cron_update`로는 설정하지 못한다 — 유저에게 칠 명령을 그대로 알려 준다. `cron_list`는 `posts-to:…`로 보여준다(사람은 `U…(DM)`).
- 그 잡의 일을 하는 턴에는 slack-mcp 도구가 더 있다 — 잡의 발동, 그것을 잇는 턴(goal · 재시작 뒤 재개 · 대기하던 레인의 차례), 그 카드에서 로그인한 오너가 직접 한 말. 메일 · PR 알림 · 다른 사람의 말로 시작한 턴에는 없다. 그때는 게시할 내용을 작업 스레드에 적고 턴을 끝낸다. 오너가 답하거나 잡이 이어지면 다시 생긴다.
  - `get_channel_messages {channel, oldest?, thread_ts?, include_metadata?}` — 채널(또는 그 안의 스레드) 읽기. 사람 이름이 함께 온다. 한 쪽은 오래된 것부터이고, 채널의 `next_cursor`는 그보다 더 오래된 쪽이다 — 앞에 붙인다. 사람의 DM에서는 이 잡이 올린 글만 보인다.
  - `post_channel_message {channel, text | text_file, blocks?, metadata?, thread_ts?}` — 봇으로 게시. `text`는 Slack mrkdwn 그대로. 스크립트가 만든 긴 글은 옮겨 적지 말고 파일 경로를 `text_file`로 준다(40,000자까지). `blocks`는 보여주기만 하는 것(section · header · divider · context · image · rich_text · markdown · table) — 버튼과 입력은 거절된다. `ts`와 `permalink`를 돌려준다. `may have been posted`라고 답하면 다시 보내기 전에 채널을 읽는다.
  - `update_channel_message {channel, ts, text, blocks?}` — 이 잡이 올린 글을 준 내용으로 바꾸기(진행 상황). `blocks`를 빼면 글만 남는다. 다른 잡이나 호스트가 올린 글은 거절된다.
  - `send_file` · `send_media`에 `channel` + `thread_ts` — 방금 올린 글의 스레드에 파일.
- 하루 한 번만 올리는 잡의 순서: `get_channel_messages`(`include_metadata`)로 오늘 표식이 있는지 확인 → 없으면 `post_channel_message`에 `metadata: {event_type, event_payload: {date}}` → 파일 → 다시 읽어 확인.
- 프롬프트와 스크립트에 `SLACK_BOT_TOKEN` · `chat.postMessage` · `.env`를 쓰지 않는다. 토큰은 에이전트에 없고(#1517), 호스트 파일에서 꺼내는 것은 우회다. 스크립트는 본문(text · blocks · metadata)만 만들고 게시는 도구로 한다.

## 실행 조건 (condition) · 프롬프트 값

- `condition`은 예약 실행마다 세션을 열기 전에 확인하는 필터다. 참이면 실행, 거짓이면 실행하지 않고 히스토리에 `skipped · condition` + 읽은 값(`조건 미충족: claude.subscriptions > 5.0 (claude.subscriptions = 3.42)`)을 남긴다(연속분은 한 줄 `×N`). 값을 못 읽으면(llmux 꺼짐·응답 없음) 실행하지 않고 `failed · condition`. 수동 실행(▶ / `cron run`)은 확인하지 않는다.
- 문법(패킷 필터식): `> >= < <= == !=`(`gt ge lt le eq ne`), `&& || !`(`and or not`), `in {1..5}` / `in {0, 6}`, 괄호, `+ - * / %`, 함수 `MAX MIN ROUND FLOOR CEIL ABS`. 결과는 참/거짓이어야 한다.
- 값: `claude.subscriptions`(지금 쓸 수 있는 Claude 구독 용량, 계정분 — 대시보드 LLM 용량의 "지금"), `claude.week`(이번 주 남은 양), `claude.total`, `claude.percent`(subscriptions/total×100), `claude.accounts`, `codex.*`(같은 다섯 개), `kst.hour` `kst.minute` `kst.weekday`(0=일) `kst.day` `kst.month`, `utc.*`(같음).
- 프롬프트 안의 `${ 식 }`은 실행할 때 그 값으로 바뀐다 — 예: `최대 이슈 갯수: ${ MAX(5, claude.subscriptions) }` → `최대 이슈 갯수: 7.43`(소수 둘째 자리, 정수가 필요하면 `FLOOR(…)`). 조건과 같은 실행에서 읽은 값을 쓴다. 값 이름(`claude.` `codex.` `kst.` `utc.`)이나 함수가 없는 `${…}`(셸 `${HOME}` 등)은 그대로 둔다.
- `cron_create`/`cron_update`는 잘못된 조건·프롬프트 값을 거절한다(그대로 두면 매번 실패하므로). `cron_list`는 `| if:<조건>`으로 보여준다.

## precheck (호스트 전용 — 보여주기만 한다)

- 잡에 `precheck: { path, args?, timeoutMs? }`가 있으면 예약 실행마다 세션을 열기 전에 호스트 스크립트를 먼저 돌린다 (셸 없이, 스크립트 폴더에서, PATH·HOME만 넘김; 기본 20초·최대 120초). exit 0 = 실행, exit 1 = 조용히 건너뜀(히스토리 `skipped`, 연속분은 한 줄 `×N`), 그 밖(다른 exit·타임아웃·설정 오류) = 실행 안 함 + 경고 + 히스토리 `failed`.
- 예: `*/10 * * * *` 잡 + `{"path": "/srv/prechecks/work-due.sh", "args": ["deploy/staging"]}` → 새 배포가 있을 때만 세션이 열린다.
- 스크립트는 호스트 env `SOMA_CRON_PRECHECK_DIR` 안(심볼릭 링크 해석 후)의 실행 파일이어야 한다. 미설정이면 기능이 꺼져 있고, precheck가 있는 잡은 실행되지 않는다.
- 호스트의 `cron-jobs.json`을 직접 고쳐서만 설정한다. `cron_create`/`cron_update`는 precheck를 설정·변경·삭제하지 못한다 — 요청받으면 호스트 운영자 몫이라고 답한다. `cron_list`의 `precheck:… (host-set, read-only)`는 그대로 보여준다.
- 수동 실행(▶ / `cron run`)은 precheck를 거치지 않는다.

## Anti-patterns

- 리스트만 보여주고 변경 버튼 없이 끝내기 — 이 스킬의 존재 이유가 "쉽게 선택하고 변경"이다.
- 모델/출력 대상을 생략하고 이름·스케줄만 보여주기.
- non-admin에게 다른 유저 잡을 보여주려고 시도하기 (서버가 어차피 안 준다).
- 변경을 위해 delete + create 재조합 — `cron_update`가 있다. lastRun 이력이 날아간다.
