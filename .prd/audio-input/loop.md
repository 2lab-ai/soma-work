# audio-input — convergence loop

SSOT: ./ssot.md (frozen) · Spec: ../47-audio-input-spec.md · Architecture: ../48-audio-input-architecture.md ·
Repo: 2lab-ai/soma-work · Companion: 2lab-ai/llmux `.prd/audio-input/` (PR https://github.com/2lab-ai/llmux/pull/365) ·
Channel: Slack thread 1797212173.484569 · Started: 2026-12-15 (13:04 KST)

## Round 1

| WU | Goal | State | Evidence |
| --- | --- | --- | --- |
| W1 | G1 catalog `takesAudio` | done | `model-catalog.audio.test.ts` |
| W2 | G2 opening message `audio` blocks + prompt line | done | `turn-input-channel.test.ts`, `file-handler.audio-input.test.ts`, `stream-executor.audio-input.test.ts` |
| W3 | G3 limits (format, 24 MiB, 32 MiB/session, 20 min) | done | `audio-input.test.ts` |
| W4 | G4/G5 transcript + reason for other models and node cards | done | `file-handler.audio-input.test.ts` |
| W5 | Live on dev (owner's Mac): web UI voice note → Astra hears it; Claude card transcribes with the reason | done | Round 2 + W7 |

RED → GREEN: with the implementation stashed the new suites fail (8 failed); restored, 37 passed.

Review round 1 (ROL on cc5227f9, https://github.com/2lab-ai/soma-work/pull/1667):
- P1 the first turn's charge (no SDK id yet) was dropped once the SDK named the session → `audioBudgetOf` carries a charge
  made without an id onto the session's current id (test `carries a first-turn charge…`).
- P1 a browser MediaRecorder WebM (the web UI voice note) has no container duration → `probeDuration` falls back to the
  last audio packet's end (test with a streamed WebM: container `N/A`, measured 2.5 s).
- P1 ffprobe could read an upload as a playlist / concat list → the demuxer is forced per canonical type, `file:` input
  with `-protocol_whitelist file`; a mislabeled file or a concat list is not measured → transcript.
- P2 capability read from the deduplication winner; notes no longer claim a transcript before A2T ran; SDK opening
  message, registry reload and real ffprobe covered by tests.

## Next

- llmux #365 merged + preview on the owner's Mac (W5 needs it), this PR merged, dev deploy, W5.

Review round 2 (ROL on f2bb13ca):
- P1 the budget was charged when the turn was planned, and a charge without an SDK id leaked into later sessions →
  `ClaudeHandler` charges the clips' bytes when the CLI opens the turn (`system/init`), under the session id it names
  (`chargeAudio`); a turn that never opens charges nothing; `audioBudgetOf` counts only the current SDK session.
- P1 a WebM / MP4 with a video track would have gone to the model whole → the probe requires every stream to be audio
  (`not-audio` → transcript with the reason).
- P1 "audio in the transcript breaks a later switch to a text-only model": llmux replaces history clips for such a model
  (llmux `audio_in_history_reaches_a_model_without_audio_as_placeholder`); stated at the plan site.
- Tests: playlist fixture uses a relative entry (the concat demuxer would follow it unforced), video-track WebM,
  init-time charge and no charge on a turn that never opens, a Claude card whose speaker defaults to Astra.

## Round 2 — live on dev (v after #1667, 2026-12-15 12:45Z)

- Web UI new task (dashboard API, signed in as the owner) with `voice-20261215-2140.webm` (streamed WebM, opus, the
  recorder's shape): Astra answered "Secret word: unknown. I received only metadata"; Opus the same. The conversation
  record shows why: the attachment came back from Slack as `video/webm` — Slack labels every `.webm` upload video —
  so `FileHandler` classified it a video (path withheld, neither transcribed nor sent as audio).
- Fix (W6): after download, a file labelled video whose extension is webm / mp4 and whose every stream is audio
  (ffprobe, demuxer forced) is audio (`audioOnlyType`): `isAudio`, canonical `audio/webm` / `audio/mp4`. A real video
  stays a video. Tests in `file-handler.test.ts` (RED with the fix removed: the voice note stays a video).

| WU | Goal | State | Evidence |
| --- | --- | --- | --- |
| W6 | Slack's `video/webm` voice note is audio | done | `FileHandler — an audio-only WebM labelled video is audio` |
| W7 | Live re-run after W6 deploys: Astra hears the note; Opus transcribes with the reason | done | below |

Live on dev with a `.wav` (which Slack labels audio), 2026-12-15 12:51Z, web UI new task as the owner:
- Astra (thread 1797339084.635259): "**Pineapple** — I heard the audio directly, not a transcript." — native path PASS.
- Opus (thread 1797339090.900829): "The secret word is **pineapple**. I didn't hear the recording. I read a text
  transcript of it. The host told me `claude-opus-5-5` can't take audio input…" — transcript + reason PASS.
- Opus also noticed `File type:` blank (Slack sent the `.wav` with no type) → the type now comes from the name for an
  audio upload without one (test `an audio upload with no type…`); and A2T's `Duration: 0.0s` — the A2T worker's own
  figure, outside this loop.

## W7 — live after #1668 (dev, 2026-12-15 13:36Z, web UI new task as the owner, `voice-20261215-2140.webm`)

- Attachment record: `kind: audio, mime: audio/webm` (was `video/webm`).
- Astra (thread 1797341729.835399): "**Pineapple** — I heard the audio directly, not a transcript."
- Opus (thread 1797341736.448299): "The secret word is **pineapple**. I didn't hear the audio. My model
  (claude-opus-5-5) can't take audio input, so the clip never reached me. I only read the text transcript…"
- Both QA answers noticed `Duration: 0.0s` in the transcript: the mlx-whisper A2T backend hard-coded 0. W8: the worker
  measures the loaded clip (`load_audio`, 16 kHz) and the prompt omits a zero duration.

| WU | Goal | State | Evidence |
| --- | --- | --- | --- |
| W8 | Transcript duration (mlx backend) | done (branch) | `a transcript whose worker reports no length…`; mlx `load_audio` on the voice note = 1.52 s |

## Next

- None open. Shipped: llmux https://github.com/2lab-ai/llmux/pull/365 (+ docs #381), soma-work #1667, #1668, W8 PR.
