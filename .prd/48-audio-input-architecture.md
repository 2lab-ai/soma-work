# 48 — Audio input: architecture

Spec: [47-audio-input-spec.md](47-audio-input-spec.md).

```
web UI voice note / attachment ─► Slack thread upload ─► FileHandler.downloadFile ─► ProcessedFile{isAudio}
  StreamExecutor (packages/slack)
    ├─ nodeCardPromptInputs
    ├─ fileHandler.planAudioInput(files, session, session.model || speaker default)   ← before the prompt
    │    src/audio-input.ts planAudioInput: takesAudio (catalog) · node card · canonical type · 24 MiB ·
    │    session budget 32 MiB (per SDK session) · ffprobe ≤ 20 min  →  file.audioInput = native | {reason, note}
    │    returns OpeningAudio[] (path, canonical type, bytes); nothing charged yet
    ├─ preparePrompt → formatFilePrompt: native → "attached as audio input", no A2T; else A2T + note
    └─ slackContext.audioInput = OpeningAudio[]  →  claudeHandler.streamAgentEvents
  ClaudeHandler.streamSdkQuery
    ├─ buildInitialUserMessage(prompt, uuid, openingAudioBlocks(slackContext.audioInput))
    └─ on system/init: chargeAudio(session, init.session_id, Σ bytes)  → session.nativeAudio (persisted)
         content = [{type:'text', text: prompt}, {type:'audio', source:{base64…}} …]   ← read from disk as the turn opens
  Claude Code CLI ─► llmux /v1/messages ─► audio gate ─► Codex Responses `input_audio`
```

- `src/audio-input.ts` — limits, Codex MIME table (+ extension for a generic type), `planAudioInput` (pure but for the
  injected probe), `probeDuration` (ffprobe from PATH or the usual install places, demuxer forced per type, every
  stream must be audio, container duration else last packet end; none → `unmeasured` → transcript),
  `openingAudioBlocks` (a read failure throws: the prompt already said the clip is attached).
- `src/model-catalog.ts` — `CatalogRow.inputModalities` read beside soma-lib's normalization; `takesAudio`.
- `src/file-handler.ts` — `planAudioInput` (budget per SDK session id), `formatFilePrompt` branches.
- `src/session-registry.ts` — `nativeAudio` saved and validated on load.
- `src/agent-runtime/turn-input-channel.ts` — `buildInitialUserMessage(prompt, uuid, attachments)`.
- Temp files: the clip is read when the turn opens, before `cleanupTempFiles` at the turn's end.
