---
name: diagram
description: "Use when the user asks for something to be shown visually and the kind of picture is not yet decided. Triggers: '비주얼로 표현해줘', '다이어그램 그려줘', '그림으로', '시각화해줘', 'visualize', 'draw diagram', 'show as diagram'."
allowed-tools: Read, Bash
version: 1.1.1
license: MIT
---

# Diagram Router

Classify the user's visual request into ONE of five categories, then delegate to the matching skill. Single-turn execution: classify → invoke → endTurn. No preamble, no follow-up question unless the input is truly unclassifiable.

## Classification

Score the user's request against these signal sets. Pick the category with the highest score. Ties go to **ARCHITECTURE**, after the DRAWING precedence below.

| Category | Korean signals | English signals | Delegate to |
|----------|----------------|-----------------|-------------|
| **ARCHITECTURE** | 아키텍처, 아키텍쳐, 구조도, 시스템 구성, 컴포넌트, 서비스 구성, 플로우차트, 순서도, 관계도 | architecture, system diagram, component, service, flowchart, sequence, dependency graph, topology | `zworkflow:architecture-diagram` |
| **NUMERIC** | 차트, 그래프, 매출, 증가율, 분포, 추이, 수치, 통계, 히스토그램 | chart, graph, plot, bar, line, histogram, distribution, trend, metric, percentage, over time | `stv:using-terminal-charts` |
| **GENERAL** | 그림, 일러스트, 개념도, 설명 그림, 아이콘, 스케치 | illustration, sketch, concept, explain visually, conceptual | vendored Excalidraw renderer (see **Fallback** below) |
| **DRAWING** | 도면, 치수, 치수 도면, 컴포넌트 해부, UI 해부, 스펙 시트, 레드라인, 사이트 뜯어줘, 컴포넌트 뜯어줘 | dimensional drawing, component anatomy, UI anatomy, spec sheet, redline, measured drawing | `zworkflow:dimensional-drawing` |
| **MIXED** | 두 개 이상 신호 동시 등장 (예: "아키텍처 + 성능 수치") | architecture+numeric both present | ARCHITECTURE first, then NUMERIC |

**Classification rule**: keyword count wins, with one precedence: DRAWING wins over ARCHITECTURE when a DRAWING signal is present AND the subject is one UI component, page or physical product (a file, URL, screenshot or named component). "Component" is a generic ARCHITECTURE signal, while a request for a 도면 / anatomy / spec sheet of a UI component asks for a measured drawing of that one component, not a system diagram. A DRAWING word aimed at a system, service or request flow ("서비스 구조 뜯어서 그려줘", "anatomy of the request flow") stays ARCHITECTURE. Otherwise, if the user supplies BOTH structural nouns (component/service/flow) AND numeric nouns (chart/metric/percentage), treat as MIXED and execute both in order.

## Execution

### ARCHITECTURE
Invoke the Skill tool with `skill="zworkflow:architecture-diagram"` and pass the user's original request as context. Do not re-interpret — let the sub-skill handle palette and JSON generation.

### DRAWING
Invoke the Skill tool with `skill="zworkflow:dimensional-drawing"` and pass the user's original request plus the source (repo file, URL or screenshot). If the user also asks for motion (영상, 애니메이션, animate), run `zworkflow:dimensional-drawing-motion` on the finished sheet afterwards.

### NUMERIC
Invoke the Skill tool with `skill="stv:using-terminal-charts"`. If that plugin is not installed on this environment, fall back to **GENERAL** with a note: "stv:using-terminal-charts not available — rendering as general diagram."

### GENERAL
No dedicated numeric-chart or component-architecture skill fits. Use the vendored Excalidraw renderer directly with a LIGHT background palette (this is the concept/illustration path, not the system-architecture path):

1. Run `pwd` once: `<dir>` below is that absolute path. Write `<dir>/diag-<slug>-<ts>.excalidraw` with:
   - `appState.viewBackgroundColor`: `"#ffffff"`
   - Text `strokeColor`: `"#1e293b"` (slate-800) — dark-on-light
   - Shape fills: soft pastels (`#dbeafe` blue, `#dcfce7` green, `#fef3c7` amber, `#fce7f3` pink)
   - `roughness: 0`, `roundness: { "type": 3 }`
2. Render. Shells usually do not set `CLAUDE_PLUGIN_ROOT`, so the first line sets it; `<base directory>` is the path in this skill's `Base directory for this skill: …` header. On a machine that has never rendered one, run architecture-diagram step 3 (the renderer's install) first:

   ```bash
   export CLAUDE_PLUGIN_ROOT="${CLAUDE_PLUGIN_ROOT:-<base directory>/../..}"
   REF="$CLAUDE_PLUGIN_ROOT/skills/architecture-diagram/references"
   uv run --project "$REF" python "$REF/render_excalidraw.py" "<dir>/diag-<slug>-<ts>.excalidraw"
   ```

3. Validate (same PNG composite checks as architecture-diagram step 6).
4. Upload the PNG alone via `mcp__slack-mcp__send_media` — one illustration, one artifact. Keep the `.excalidraw` in the working directory and name its path in the reply; send it with `mcp__slack-mcp__send_file` only when the user asks for the editable source.

### MIXED
Execute ARCHITECTURE first (full workflow, upload). Then execute NUMERIC. Each delivers its own artifact. Do not try to merge them into one image.

## Unclassifiable input

If the request has no directional verbs, no components, no numeric nouns, AND no clear subject (e.g., just "그려줘" or "draw"), ask ONE structured question via UIAskUserQuestion:

```
question: "What should I draw?"
choices:
  - architecture  (시스템 구조도)
  - chart         (수치/통계 차트)
  - illustration  (일반 개념도)
  - drawing       (컴포넌트 치수 도면)
```

Do not guess. Do not stall on unclassifiable input — ask once, then proceed.

## Anti-patterns

- Do NOT describe what you are about to do. Just classify and invoke.
- Do NOT re-implement architecture palette here. Delegate.
- Do NOT merge architecture + numeric into one image. Keep them as separate artifacts.
- Do NOT fall back silently. If a delegate skill is missing, log the reason in one line before falling back.
- Do NOT retry. If the delegate fails, surface the error once and endTurn.

## End turn

One-line confirmation of which sub-skill was invoked and the artifact paths. No preamble, no trailing question.
