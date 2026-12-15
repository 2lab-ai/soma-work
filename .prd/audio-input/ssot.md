# audio-input — SSOT (frozen target)

Owner request, verbatim (2026-12-15 04:04 UTC, Slack, Z):

> llmux랑 soma-work에서 오디오 입력 받도록해줘 astra-6.3에서 오디오 입력 받도록 되어 있는데 뭘 받는지 스펙확인하고 해당 오디오 파일과 제한 사항에 맞게 오디오 입력 받도록 기능 추가해줘 모델별로 받을수 있는 것만 받고 아니면 거부하도록해줘 이거 클로드 코드에서는 안될 것 같은데 soma-work webui에서는 되니까 이거 구현해줘
>
> $local:using-dotprd

Frozen scope (soma-work side; llmux side: 2lab-ai/llmux `.prd/audio-input/ssot.md`):

1. A turn's audio file (web UI voice note or attachment, Slack upload) reaches the model as audio when the session's
   model takes audio — its llmux catalog row lists `audio` in `input_modalities` (today GPT-6.3 Astra only).
2. Codex's formats and limits apply (wav, mp3, m4a, webm, ogg; 20 minutes), within what one request through llmux can
   carry (64 MiB per request, the clip resent with the conversation).
3. Every other model does not get audio. Assumption stated to the owner 2026-12-15 04:10 UTC (Slack): soma-work keeps
   its local transcription (A2T) for those models and says why under the file; llmux refuses audio to them.
4. Done = a voice note sent from the soma-work web UI on the dev environment is heard by GPT-6.3 Astra (it answers from
   the audio, no transcript in the prompt), and the same note to a model without audio is transcribed with the reason.
