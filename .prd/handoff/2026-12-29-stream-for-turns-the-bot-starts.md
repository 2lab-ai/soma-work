# 봇이 스스로 시작한 턴도 Slack에 실시간으로 흐르게 한다

## 왜
사람이 보낸 메시지로 시작한 턴은 답이 쓰이는 대로 Slack에 흐른다. 봇이 스스로 시작한 턴(예약 실행, 재시작 뒤 이어가기, 목표 이어가기)은
흐르지 않는다. Slack이 스트림을 열어 주지 않기 때문이다. 보는 사람은 턴이 끝날 때까지 도는 중인지 알 수 없고, 경고 로그가 쌓인다.

## 어디서 발견했나
PR #1716을 배포한 뒤 봇 로그를 보다가 발견했다. 바쁜 봇에서 한 시간에 3–13번 `missing_recipient_team_id`가 났다.

## 확인한 사실
- `chat.startStream`은 채널 스레드에서 `recipient_user_id`와 `recipient_team_id`가 둘 다 있어야 한다. 하나라도 없으면 둘 다 빼고
  부르고, Slack은 `missing_recipient_team_id`로 거절한다 (`packages/slack/src/turn-surface.ts`, `startArgs`를 만드는 곳).
- 팀 id는 들어온 Slack 이벤트에서만 온다: `src/slack-handler.ts`의 `teamId: event.team ?? ''` 두 곳. 봇이 만든 이벤트에는 `team`이 없다.
- 그 값이 `packages/slack/src/pipeline/stream-executor.ts`의 `recipientTeamId: params.teamId || undefined`로 간다.
- 봇은 자기 팀을 이미 안다: `packages/slack/src/slack-api-helper.ts`의 `getAuthContext()`가 `auth.test`의 `teamId`를 받아 기억한다.

## 할 일
- 이벤트에 팀이 없으면 봇 자신의 팀(`getAuthContext()`의 `teamId`)을 쓴다. 사람이 보낸 이벤트의 팀은 지금처럼 그대로 쓴다.
- 여러 워크스페이스가 함께 쓰는 채널에서 봇의 팀이 받는 사람의 팀과 다를 때 Slack이 어떻게 답하는지는 확인하지 못했다 [추정: 거절].
  거절하면 지금처럼 스트림 없이 간다.

## 끝난 것으로 볼 기준
- `team`이 없는 이벤트로 시작한 턴이 두 필드를 모두 채워 `chat.startStream`을 부르는 시험이 있다.
- 배포한 봇에서 예약 실행 한 번이 실시간으로 흐르고, 로그에 `missing_recipient_team_id`가 새로 생기지 않는다.

## 지금 하지 않은 이유
메모리와 속도를 고치는 작업에서 발견했고, 그 작업의 범위 밖이다.
