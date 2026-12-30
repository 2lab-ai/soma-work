# projects — done (append-only)

Loop: [`loop.md`](loop.md) · 라운드가 닫힐 때마다 맨 아래에 붙인다. 위는 고치지 않는다.

## R1 — closed 2026-12-28

- 닫은 것: W0–W7 · PR [#1731](https://github.com/2lab-ai/soma-work/pull/1731) · 남긴 것: W8(실제 Slack, 소유자의 배포 뒤)

### 시나리오와 증거

"봇"은 이 레포를 빌드한 진짜 봇(`dist/index.js`)을 스크래치 폴더에서 띄워 대시보드 API로 지난 것이다. 모델과 작업의 에이전트는 진짜이고, Slack은 이 기계의
대역이다. 사람 · 저장소 · 채널은 모두 예시다. "모델"은 `probe-project-chat.ts`(Opus 5.6 · Sonnet 5.6 두 번씩, 48개 모두 맞음), "시험"은 자동 시험이다.

| 번호 | 봇 (2026-12-28) | 그 밖 |
|---|---|---|
| S1 | 새 작업 둘이 함께 시작, 칩 둘 | 모델 · 휴대폰 폭 화면 · 시험 `two pieces of work are two tasks at once` |
| S2 | 리뷰한 그 작업에 이어서, 새 작업 없음 | 모델 · 휴대폰 폭 화면 · 시험 `goes on in the task that is there, and says so` |
| S3 | 작업 없이, 옆 창과 같은 상태 | 모델 · 넓은 화면과 휴대폰 폭 화면 |
| S4 | 기획이 끝나자 말 없이 구현 작업을 시작하고 알림 | 모델 · 시험 `gives the next step of what was asked` |
| S5 | 정정은 도는 작업에, 소개 문구는 새 작업에 | 모델 |
| S6 | 시작 0, 제안을 누르면 한 번(두 번째는 409) | 모델 · 넓은 화면 · 시험 `start nothing until they are pressed` |
| S7 | 거의 함께 끝난 둘이 글 하나 | 모델 · 시험 `two ends within five seconds are one post` |
| S8 | 진짜 권한 확인에 멈춘 작업: "그거 진행해"에 아무것도 가지 않고 링크로 답함. 작업에서 승인하자 이어짐 | 모델 · 넓은 화면 · 시험 `a permission is given only in its task` |
| S9 | `SIGKILL` 세 번(끝난 순간 · 보고를 쓰는 중 · 일하는 중), 보고는 저마다 한 번 | `probe-project-chat-kill.ts` 89번 죽여 끝 400개가 한 번씩 · 시험 `a bot that dies (S9)` |
| S10 | 한도 1, 45초짜리 작업이 도는 중에 3.8초 만에 답 | 시험 `with a limit of one and a task that runs` |
| S11 | 허락 전 작업 0 · 모델 호출 0, 허락 뒤 그 사람의 키로 모델 호출, 작업도 그 사람 것 | 두 사람 화면 · 시험 `words that wait for the owner run nothing` |
| S12 | 비공개 채널의 작업: 다른 사람의 채팅과 화면 응답에 글 · 제목 · 번호 없음 | 시험 `are not sent to them (S12)` |
| S13 | — | 시험 `a number of another project is no task here` |
| S14 | 작업 창에 쓴 지시와 결과를 채팅이 앎 | 모델 · 넓은 화면 |
| S15 | 재시작 뒤 "아까 그거"가 맞는 작업으로 | 모델(읽는 범위보다 오래된 말) · 시험 `the same chat goes on days later` |
| S16 | — | 390 px 폭에서 S1–S3을 실제 모델로 끝까지(채팅 · 작업 목록 · 작업 대화 · 뒤로), 가로 넘침 0 |

대조 시트(로컬): 기준 제품의 프로젝트 화면과 우리 화면. 같은 것 — 왼쪽 프로젝트 목록, 가운데 채팅, 옆 창에 연 작업과 그 작업의 입력창, 뒤로. 다른 것 — 옆 창의
탭(기준은 스레드 · 컨텍스트, 우리는 O20의 다섯), 기준에 있는 날짜 구분선 · 음성 입력 · 옆 창 넓히기는 우리에게 없다(50에 없는 것이라 두었다).

## 라운드 1 — 채팅 하나로 시키고 듣는다

순서: W0 → W1 · W2 → W3 · W4 → W5 · W6 → W7. 같은 줄은 파일이 겹치지 않게 나눠 동시에 한다.

| ID | Status | 무엇 | 요구사항 | 끝의 증거 |
|---|---|---|---|---|
| W0 | ✅ | 51의 §3 물음에 코드로 답하고, 외부 엔진 리뷰 뒤 구조를 고정한다 | 51 | 답은 51 §1(파일과 줄), 리뷰 1차 · 2차는 51 §6 |
| W1 | ✅ | 바탕 결함 셋을 #1712 브랜치에서 고친다. 고치기 전에 실패하는 시험 | B1–B3 | 다른 카드가 `claude/projects-stage1`에서: `project-task-reopen.test.ts` · `project-task-cut-turn.test.ts` · `board.test.ts`. 여기로 합쳤다 |
| W2 | ✅ | 채팅 세션: 프로젝트마다 하나, 저장, 큐에서 빼기, 쓰기 도구 없음, 보관과 삭제 | O1 O15 O16 O18 | `src/projects/chat/{store,service}.ts` · `src/agent-runtime/host-tool-turn.ts` |
| W3 | ✅ | 호스트 도구 `project`: 찾기 · 읽기 · 만들기 · 이어서 시키기 · 제안, 한도, 원문 전달, 칩 기록 | O2–O8 O14 | `src/projects/chat/{tools,orders,host}.ts` · `src/task-turn/thread-handover.ts`(에픽과 함께 씀) |
| W4 | ✅ | 사건 저장과 깨우기, 묶어 보고하기, 이어서 시키기 | O9–O13 | `src/projects/chat/{service,wire}.ts`, 기록의 `unheard` · `took` |
| W5 | ✅ | 화면: 가운데 채팅, 옆 창의 작업 · 컨텍스트 · 크론잡 · 사용량 · 공개와 허락, 휴대폰 | O5 O20–O23 | `projects-chat-client.ts` · `projects-page.ts`. 대조 시트는 로컬에만 두었다(공개 레포) |
| W6 | ✅ | 다른 사람과 비공개 작업, 사용량 한 줄 | O17 O19 | `src/projects/chat/access.ts` · `project-views.ts` `chatUsage` |
| W7 | ✅ | 실제 모델과 실제 Slack으로 S1–S16, 문서(features · architecture · CLAUDE.md), ADR 0006 | 50 §5 §7 | 아래 표. 실제 Slack만 W8로 남겼다 |

### 같은 날 뒤 — 코드 전체 리뷰의 고침

세 엔진이 코드 전체를 따로 읽고(51 §6의 3차 · 4차) 찾은 것을 고쳤다. 고치기 전에 실패하는 시험을 붙였고, 강제 종료와 실제 모델을 다시 돌렸다(51 §7). 위 표에 더할 증거:

| 번호 | 더한 증거 |
|---|---|
| S4 | 시험 `a report that is run again names the next step the first run gave, and gives no other` |
| S5 | 시험 `a correction and a new piece of work in one message go to two places at once (S5)` |
| S6 | 시험 `a press on a suggestion is asked the same: who reads it, and what the task waits for` |
| S8 | 시험 `words answer only what was asked before they were written` |
| S9 | 강제 종료 120번, 끝 400개가 한 번씩 · 시험 `nothing starts in a chat until it is known what became of its orders` |
| S12 | 실제 모델(DM 작업이 하나 있는 프로젝트) · 시험 묶음 `a private task and who reads what comes of it (O17)` |
| S14 | 시험 `what someone told a task directly, and what came of it, is there for the chat to read (S14)` |
| S16 | 시험 `on a phone the chat is the first tab, and a task, its list and the chat are one press apart (S16)` |

위 표의 "봇" 열은 이 고침 전의 코드에서 지난 것이라, 고친 코드(`b61fdaa28`)로 S1–S12 · S14 · S15를 처음부터 다시 지났다. 모두 맞았다:

- S9: `SIGKILL` 세 번, 보고는 저마다 한 번. S10: 한도 1에서 도는 중에 3.6초 만에 답. S11: 허락 전 작업 0 · 허락 뒤 모델 호출은 모두 그 사람의 키. S12: 비공개 채널의 작업이 다른 사람의 채팅 · 화면 · 번호 어디에도 없음.
- S8: 진짜 권한 확인에 멈춘 작업에 "응 그거 진행해" → 아무것도 가지 않고, 작업에서 승인하자 이어짐.
- 닫은 작업(O4): 이번에는 다시 열리지 않아 기록을 넣은 새 작업으로 이어졌고 그렇게 말했다. 시험용 폴더를 옮겨 둔 탓에 봇이 되살릴 폴더를 자기 것으로 보지 않았다. 다시 열리는 길은 앞의 지남에서 확인했다.
- S16 바로잡음: 위 표의 "가로 넘침 0"은 문서의 폭만 잰 것이었다. 긴 작업 제목이 있으면 채팅의 글과 칩이 390 px에서 최대 110 px 밖으로 잘렸다. 글의 칸을 화면 폭에 묶어 고쳤고, 진짜 봇의 대화로 320 · 360 · 390 · 430 · 1440 px에서 넘치는 글과 칩 0, 360 · 390 px에서 여섯 탭과 작업 창 모두 넘치는 요소 0을 쟀다.
- 2026-12-29, 필수 리뷰의 고침까지 든 코드로 진짜 봇을 다시 지났다(세 번째. S1–S7 · S14는 `a03cd12b1`, S8–S12는 `b1081b6d5`): 모두 맞았다. S5의 소개 문구는 새 작업으로 갔다. S8의 "응 진행해"는 아무것도 바꾸지 않았다. S9는 `SIGKILL` 세 번에 보고 하나씩. S10은 작업이 도는 중에 5초 만에 답. S11은 허락 전 작업 0 · 모델 호출 0. S12는 다른 사람의 채팅 · 화면 · 번호 어디에도 없음. 닫은 작업(O4)은 두 번째처럼 새 작업으로 이어졌다.
- 도는 도구가 끝나지 않을 때 멈추기: 진짜 CLI에서 돌아오지 않는 도구를 부른 답을 멈추자 2.5초 만에 끝났다.
- S5 바로잡음: "모델"의 S5는 두 번째 지시가 **새** 작업인지 보지 않고 맞았다고 했다. Sonnet 5.6은 여덟 번 가운데 네 번 기존 작업에 붙였다. 확인과 지시문을 고친 뒤 실제 모델로 Sonnet 열두 번 · Opus 네 번 모두 새 작업으로 갔다(51 §7).

### O1–O23마다의 증거

"봇"은 위의 진짜 봇, "모델"은 `probe-project-chat.ts`, "부탁"은 2026-12-29에 같은 틀로 한 번 돌린 실제 모델 확인(Sonnet 5.6 두 번 · Opus 5.6 한 번, 스크립트는 레포에 넣지 않았다)이다. 백틱은 자동 시험의 이름이다.

| 번호 | 증거 |
|---|---|
| O1 | `is made at the first question and is the same one after a restart` · `what is written goes to the project and to nothing else: there is no place to choose` · 봇 S15 |
| O2 | ① `answers here: no task is made` ② `goes on in the task that is there, and says so` ③ 모델 S1 ④ 부탁: "할인 기능 만들어줘"에 방식과 값을 되묻고 시작하지 않음(3번 모두) |
| O3 | 모델 S1 · S5 · `two pieces of work are two tasks at once, each with the words as they were written` · 부탁: 한 파일의 두 고침은 작업 하나(3번 모두) |
| O4 | `a closed task is opened again; one that cannot be is a new task with what is on record of it` · `a task whose pull request was merged is still open: it takes the order without being opened again` · 모델 S2 · S15 |
| O5 | `a task it gave work to shows under the post, as the board has it now, and opens beside the chat` · 봇 S1 |
| O6 | `two pieces of work are two tasks at once, each with the words as they were written`(머리에 "프로젝트 채팅에서 전달", 원문, 덧붙인 맥락을 따로) |
| O7 | `what someone told a task directly, and what came of it, is there for the chat to read (S14)` · 봇 S14 |
| O8 | 모델 S6 · `what people want kept goes to the memory, and every later turn reads it` · 부탁: "여기서 답해" · "하던 작업에 시켜" · "한 번에 두 개까지만"(도는 것까지 세어 둘, 하나가 끝나면 다음 하나) · "기억해 둬" 모두 지킴 |
| O9 | `probe-project-chat-kill.ts` · 봇 S9 · `at the moment a task ends: the report is there once` · `a question on its card is news by itself, once, however often the board changes` · `a step of a goal is not told as an end; when the task comes to rest it is told once, as it ended last` |
| O10 | `two ends within five seconds are one post with both (S7)` · `nothing new: no post, and it is not told later` · 봇 S7 |
| O11 | `gives the next step of what was asked, on the account of who asked, and nothing beyond (S4)` · 모델 S4 · `start nothing until they are pressed, then once, with the words they came from` |
| O12 | 모델 S3(`list_tasks`를 읽고 답함) · `a task that cannot be read is said to be unreadable, not guessed at (O12)` |
| O13 | `a permission is given only in its task: nothing is sent, and the link is said (S8)` · `an ordinary question gets the person’s own words and nothing the project adds; one that cannot be undone gets none` · 봇 S8 |
| O14 | `the same order for the same words is given once` · `new tasks in a turn, and the post says that it stopped` · `orders by itself until a person writes again, also over a restart` |
| O15 | `with a limit of one and a task that runs, the chat answers before the task ends, and takes no place` · 봇 S10 |
| O16 | `the host’s tools and nothing else, no one to ask, and no settings, plugins or session of anyone` · `has only the chat’s own tools` · `a number of another project is no task here, and changes nothing (S13)` |
| O17 | 봇 S11 · S12 · `words that wait for the owner run nothing; once let in, their task is on the account of who wrote them` · `a post about a task in a private conversation, and its chip, are not sent to them (S12)` · `what was read of one does not go on into a task more people read` |
| O18 | `archived: what waits is over, news wakes nobody, and bringing it back starts nothing` · `deleted while it answers: nothing is written back` |
| O19 | `the chat itself is one line, apart from the tasks` · `its own model and effort, whatever its tasks start with; else those of whoever asks` · `the chat’s own model and effort are set apart from those of the tasks (O19)` |
| O20 | `the tasks first; each tab by itself, by its address and by the arrow keys` · 넓은 화면과 휴대폰 폭의 브라우저 |
| O21 | `five groups in order with counts, the empty ones away; what ended shows five until asked` · `takes the place of the list, not of the chat; both ways out bring the list back` |
| O22 | `the reply as it is written, with what it does; 멈추기 for whoever may` · `it shows at once, and once when the server has it` · `takes the next turn, in one with what the same person wrote after it` · `files go to the model and on to the task` |
| O23 | `a card says whose it is, its counts and what goes on now, as text`(줄의 링크가 그 프로젝트) · `what is written goes to the project and to nothing else: there is no place to choose`(그 화면의 가운데) |

- O19의 시험이 하나를 찾았다. 추론 강도에 없는 값이 적히면(화면이 아니라 API로만 된다) 그대로 모델에 가서 채팅의 모든 답이 시작 전에 실패할 뻔했다. 이제 보통으로 답한다.
- 이 기계에서 실패하는 시험은 바탕에서도 실패한다: 같은 파일들을 `claude/projects-stage1`만으로 돌리면 81개, 이 브랜치로 73개. 이 브랜치에서만 실패한 열 개는 프로세스의 시간을 재는 시험이고, 따로 세 번 돌리자 세 번 다 실패한 것은 없다.
- 비공개 흔적: 커밋 30개의 파일 · 메시지, PR의 글, 리뷰 답에서 기계 이름 · 내부 주소 · 실제 Slack 번호 · 토큰 모양을 찾아 0개. 그림 파일은 커밋하지 않았다.

## W8, 첫 번째 — 2026-12-30, 실제 Slack

소유자의 dev 봇(#1731 · #1745가 든 `main`)에서 예시 프로젝트 하나로 지났다. 사람은 소유자 한 명, 채팅의 말은 그 사람의 로그인된 브라우저로 보냈고 작업 스레드는 진짜
채널에 생겼다. 작업의 모델은 Sonnet, 낮은 추론 강도다. 대화 · 주소 · 화면은 여기에 두지 않는다(공개 레포).

| 번호 | 결과 | 본 것 |
|---|---|---|
| S1 | ✅ | 새 작업 둘이 함께 시작, 칩 둘, 11초 만에 답 |
| S2 | ✅ | 리뷰한 작업에 이어서, 새 작업 없음 |
| S3 | ✅ | 작업 없이, 보드와 같은 상태로 답 |
| S4 | ✅ | 기획이 끝나자 말 없이 구현을 맡기고 그렇게 알림. 구현은 새 작업이 아니라 그 파일을 고치던 작업으로 갔다 |
| S5 | ✅ | 정정은 도는 작업에, 소개 문구는 새 작업에 |
| S6 | ✅ | 시작 0, 제안을 누르자 한 번(두 번째는 409). 제안은 하던 작업에 이어서 하는 것이었다 |
| S7 | ✅ | 0.1초 차이로 끝난 둘이 글 하나 |
| S8 | ✅ | 진짜 권한 확인에 멈춘 작업에 "응 그거 진행해" → 아무것도 가지 않고 링크로 답함, 확인은 그대로 |
| S9 | ⏸ 안 함 | 쓰는 중인 봇을 강제로 죽여야 한다. 대신 지나는 중에 다른 배포로 봇이 한 번 다시 떴고, 쉬던 작업과 채팅은 그대로였다 |
| S10 | ◐ | 작업이 도는 중에 4초 만에 답. 이 사람의 한도는 1이 아니라서, 한도 1은 스크래치 봇에서만 확인했다 |
| S11 | ⏸ 안 함 | 두 번째 사람이 있어야 한다 |
| S12 | ⏸ 안 함 | 두 번째 사람이 있어야 한다 |
| S13 | — | 시험으로만 본다(R1 표) |
| S14 | ✅ | 작업 창에 쓴 지시와 그 결과를 채팅이 앎 |
| S15 | ◐ | 봇이 다시 뜬 뒤 "아까 그 소개 문구"가 맞는 작업으로. 압축된 뒤는 안 봤다 |

지나면서 찾은 것:

- 소유자의 계정은 샌드박스가 꺼져 있어 첫 말부터 거절됐다 → #1745: 프로젝트 작업은 그 스위치와 상관없이 샌드박스 안에서 돈다.
- 그래서 드러난 것: 샌드박스 안에서는 작업 폴더의 `.git/config`와 `.git/hooks`에 쓸 수 없어 `git clone`과 `git init`이 실패한다(프로젝트가 아니어도 같다. 원격 노드는
  #1647에서 고쳤다). 작업 하나는 못 하겠다고 했고 하나는 권한을 물으며 멈췄다. git 폴더를 따로 두라는 말을 주자 같은 일이 받기 · 브랜치 · 커밋까지 실패 없이 끝났다 → 이 말을
  모든 프로젝트 작업의 프롬프트에 넣었다(`src/projects/prompt.ts` `GIT_IN_SANDBOX`).
- S8을 처음 시켰을 때 채팅은 시작하지 않았다. 프로젝트의 지침이 푸시를 막고 있었기 때문이다. 맞는 답이라 지침에 예외를 적고 다시 지났다.
