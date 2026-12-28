# loop — projects 구현 드라이브

Status: in-progress · 라운드 1 · 스펙 = [`../50-project-chat-spec.md`](../50-project-chat-spec.md) · 구조 = [`../51-project-chat-architecture.md`](../51-project-chat-architecture.md) · ssot = [`ssot.md`](ssot.md)

## 브랜치

`main` ← #1709 `claude/project-thread-tc77co` ← #1712 `claude/projects-stage1` ← `feat/projects-coordinator`(이 드라이브).
#1712에 고칠 것(W1)은 그 브랜치에 넣고 여기로 합친다. 병합과 배포는 소유자가 정한다.

## 라운드 1 — 채팅 하나로 시키고 듣는다

순서: W0 → W1 · W2 → W3 · W4 → W5 · W6 → W7. 같은 줄은 파일이 겹치지 않게 나눠 동시에 한다.

| ID | Status | 무엇 | 요구사항 | 끝의 증거 |
|---|---|---|---|---|
| W0 | 🔴 | 51의 §3 물음에 코드로 답하고, 외부 엔진 리뷰 뒤 구조를 고정한다 | 51 | 답마다 파일과 줄, 리뷰 기록 |
| W1 | 🔴 | 바탕 결함 셋을 #1712 브랜치에서 고친다. 고치기 전에 실패하는 시험 | B1–B3 | 실패 → 통과 시험 |
| W2 | 🔴 | 채팅 세션: 프로젝트마다 하나, 저장, 큐에서 빼기, 쓰기 도구 없음, 보관과 삭제 | O1 O15 O16 O18 | S10 S13 S15 |
| W3 | 🔴 | 호스트 도구 `project`: 찾기 · 읽기 · 만들기 · 이어서 시키기 · 제안, 한도, 원문 전달, 칩 기록 | O2–O8 O14 | S1–S3 S5 S6 |
| W4 | 🔴 | 사건 저장과 깨우기, 묶어 보고하기, 이어서 시키기 | O9–O13 | S4 S7–S9 S14 |
| W5 | 🔴 | 화면: 가운데 채팅, 옆 창의 작업 · 컨텍스트 · 크론잡 · 사용량 · 공개와 허락, 휴대폰 | O5 O20–O23 | S16, 대조 시트 |
| W6 | 🔴 | 다른 사람과 비공개 작업, 사용량 한 줄 | O17 O19 | S11 S12 |
| W7 | 🔴 | 실제 모델과 실제 Slack으로 S1–S16, 문서(features · architecture · CLAUDE.md), ADR 0006 | 50 §5 §7 | 시나리오마다 캡처나 기록 |

## 다음 착수점

W0. 답이 51과 다르면 51을 먼저 고친다.
