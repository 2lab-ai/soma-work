---
name: zkorean
description: "Use when Korean text written by an AI reads unnaturally and should sound like a person wrote it. Triggers: 'zkorean', 'AI 티 없애줘', 'AI 번역투 고쳐', '사람이 쓴 것처럼 윤문', '한글 윤문', '번역투 제거', 'humanize Korean'."
---

# zkorean

AI 한글 텍스트를 [`zkorean`](../../agents/zkorean.md) 단일 보수 에이전트에 넘긴다. 에이전트가 [`references/rules.md`](references/rules.md) 룰북을 읽고 자연어 판단으로 명백히 어색한 부분만 교정한다.

> 같은 이름의 SKILL과 agent가 둘 다 `zkorean`이다 — 이 repo에선 처음. SKILL이 진입점, agent가 실행자.

## 절차

1. **입력 확보** — 사용자가 텍스트를 붙여넣었는지, 파일을 첨부했는지, "위 메시지" 같은 지시어를 썼는지 판별. 모호하면 `mcp__model-command__run` (`commandId: "ASK_USER_QUESTION"`)으로 확인.
2. **에이전트 1회 호출** — `Agent` 도구로 `zkorean`:
   - `text` — 입력 전문 (genre·register는 에이전트가 전체 텍스트로 자체 판단)
   - `genre` — 사용자가 명시한 경우만 전달 (`column` | `report` | `blog` | `formal`)
   - `intensity` — `conservative` (기본, edit만) | `standard` (edit + hint)
3. **응답 포매팅** — 에이전트 JSON에서 `corrected_text`를 본문, `edits`를 ID별로 집계해 메타 한 줄, `hints`/`warnings`가 있으면 한 줄씩 부록.

## 응답 포맷

```
{corrected_text}

---
변경률 X% / 적용 N건
적용: {id별 카운트, edits[]를 id별로 집계 — 예: A-2×3, D-1×1}
{hints 있으면 ID별 한 줄}
{warnings 있으면 한 줄}
```

## 옵션 (사용자 자연어)

- 장르: `칼럼` (column) / `리포트` (report) / `블로그` (blog) / `공적` (formal)
- 강도: `보수` (conservative, edit만) / `기본` (standard, edit + hint)
- 후속: "이 문단만 다시" / "강도 낮춰줘" / "2차 윤문" — 옵션 변경 후 재호출

## 비목표

- AI 탐지기 우회 (한글 글쓰기 품질 개선만)
- 사실관계 수정 (윤문 ≠ 사실 검증)
- 어조·장르·register 변경 (격식체 ↔ 반말, 학술 → 일상체 변환 금지)

## 구성

```
src/local/skills/zkorean/
├── SKILL.md                  진입점 (이 파일)
├── LICENSE.upstream          MIT (im-not-ai 원본)
└── references/
    └── rules.md              룰북 + 보존 원칙 (단일 소스)

src/local/agents/
└── zkorean.md                단일 보수 에이전트 (출력 JSON 스키마 단일 소스)
```

## 출처

룰 분류 — [`epoko77-ai/im-not-ai`](https://github.com/epoko77-ai/im-not-ai) v2.0 (MIT). 라이선스 원문 [`LICENSE.upstream`](LICENSE.upstream).
