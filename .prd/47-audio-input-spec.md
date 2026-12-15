# 47 — Audio input (GPT-6.3 Astra)
Status: shipped (https://github.com/2lab-ai/soma-work/pull/1667, https://github.com/2lab-ai/soma-work/pull/1668 on dev 2026-12-15)
Date: 2026-12-15

Original request and frozen scope: [audio-input/ssot.md](audio-input/ssot.md). Round log:
[audio-input/loop.md](audio-input/loop.md). Architecture: [48-audio-input-architecture.md](48-audio-input-architecture.md).
llmux side: 2lab-ai/llmux `.prd/29-audio-input.md` (PR https://github.com/2lab-ai/llmux/pull/365).

## Problem

A voice note recorded in the web UI composer, or an audio file attached to a message, always reaches the model as a
local transcript (A2T). GPT-6.3 Astra takes audio itself (openai/codex models.json: `input_modalities` = text, image,
audio), so for it the transcript loses what the transcript cannot hold (tone, speakers, non-speech sound) and depends on
the local A2T worker being up.

## Facts

[openai/codex @ 219674a394f6 and `codex-rs/utils/audio`, read 2026-12-15]
- Only `gpt-6.3-astra` lists `audio`. Formats: wav, mp3, m4a (mp4), webm, ogg. At most 50 MiB decoded and 20 minutes
  per clip.

[llmux PR #365]
- `/llmux/models` rows carry `input_modalities`. A Messages user-message `audio` block (base64) to an audio model becomes
  Responses `input_audio`; a new clip to any other model is a 400.
- llmux reads at most 64 MiB per request (`max_request_bytes`); base64 adds a third.

[soma-work main 0ac9e53c]
- Web UI attachments and voice notes are uploaded to the session's Slack thread and come back through the message
  pipeline as `ProcessedFile` (`steer-uploads.ts` → `FileHandler.downloadFile`), with `isAudio` set. The voice note is
  `voice-<ts>.webm`, `audio/webm`.
- `FileHandler.formatFilePrompt` writes every audio file as `## Audio` + A2T transcript. The model never gets the bytes.
- The turn's opening message is a string (`buildInitialUserMessage`). Steered images already go as content blocks.
- soma-lib's catalog normalization drops unknown row fields.

## Goals

1. G1 — soma-work knows which model takes audio: `modelCatalog.takesAudio(model)` from the row's `input_modalities`
   (wire and snapshot). Unknown model or an older llmux: false.
2. G2 — For an audio model, each accepted clip goes on the turn's opening user message as an `audio` block
   (`{type:'audio', source:{type:'base64', media_type:<canonical>, data}}`), after the prompt text; the prompt says the
   clip is attached and is not transcribed.
3. G3 — Limits: Codex's formats (canonical MIME), at most 20 minutes (ffprobe), at most 24 MiB per clip and 32 MiB per
   SDK session (base64 + resend under llmux's 64 MiB). A clip outside them is transcribed with the reason.
4. G4 — Every other model: the transcript as before, plus one line naming why (`<model> does not take audio input…`).
5. G5 — A node card keeps the transcript (its turn opens on the node; out of scope for v1), with the reason.

## Non-goals

- Node cards (remote execution) and steered messages (audio pushed into a running turn): transcript as before.
- Audio output / voice replies, realtime.
- Raising llmux's request ceiling.

## Acceptance

1. Unit: `audio-input.test.ts`, `model-catalog.audio.test.ts`, `file-handler.audio-input.test.ts`,
   `turn-input-channel.test.ts` (opening message), `stream-executor.audio-input.test.ts` (plan before prompt, clips on
   the turn).
2. Live (dev, owner's Mac): a web UI voice note "The secret word is pineapple." to a GPT-6.3 Astra card → the reply
   names pineapple; raw-io shows `input_audio` upstream; the prompt has no `Transcription:`.
3. Live: the same note to a Claude card → transcript with the line `claude-… does not take audio input, so the clip was
   transcribed instead.`
