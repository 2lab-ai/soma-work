# audio-input — convergence loop

SSOT: ./ssot.md (frozen) · Spec: ../47-audio-input-spec.md · Architecture: ../48-audio-input-architecture.md ·
Repo: 2lab-ai/soma-work · Companion: 2lab-ai/llmux `.prd/audio-input/` (PR https://github.com/2lab-ai/llmux/pull/365) ·
Channel: Slack thread 1797212173.484569 · Started: 2026-12-15 (13:04 KST)

## Round 1

| WU | Goal | State | Evidence |
| --- | --- | --- | --- |
| W1 | G1 catalog `takesAudio` | done (branch) | `model-catalog.audio.test.ts` |
| W2 | G2 opening message `audio` blocks + prompt line | done (branch) | `turn-input-channel.test.ts`, `file-handler.audio-input.test.ts`, `stream-executor.audio-input.test.ts` |
| W3 | G3 limits (format, 24 MiB, 32 MiB/session, 20 min) | done (branch) | `audio-input.test.ts` |
| W4 | G4/G5 transcript + reason for other models and node cards | done (branch) | `file-handler.audio-input.test.ts` |
| W5 | Live on dev (owner's Mac): web UI voice note → Astra hears it; Claude card transcribes with the reason | open | — |

RED → GREEN: with the implementation stashed the new suites fail (8 failed); restored, 37 passed.

## Next

- llmux #365 merged + preview on the owner's Mac (W5 needs it), this PR merged, dev deploy, W5.
