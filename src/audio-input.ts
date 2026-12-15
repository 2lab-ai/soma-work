/**
 * Audio input (`.prd/47-audio-input-spec.md`): which audio files of a turn go to the model as audio, not as a transcript.
 *
 * A model takes audio only when its llmux catalog row lists `audio` in `input_modalities` (GPT-6.3 Astra — llmux
 * `.prd/29-audio-input.md`, from openai/codex models.json). For that model a clip is attached to the turn's opening
 * user message as an Anthropic `audio` block, which llmux turns into Responses `input_audio`. Every other model, and
 * every clip outside the limits below, keeps the local transcription (A2T) with a line that says why.
 *
 * The limits are Codex's (formats, 20 minutes) and llmux's request ceiling: llmux reads at most 64 MiB per request,
 * base64 adds a third, and the clip rides again on every later request of the conversation (the CLI resends the
 * transcript). So one clip is at most {@link MAX_CLIP_BYTES} and a session sends at most {@link MAX_SESSION_BYTES}
 * as audio — below Codex's own 50 MiB, which no request through llmux could carry.
 */

import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';

/** Largest clip sent as audio (decoded bytes): 24 MiB is 32 MiB of base64, half of llmux's 64 MiB request ceiling. */
export const MAX_CLIP_BYTES = 24 * 1024 * 1024;
/** Most audio one session sends (decoded bytes): 32 MiB is ~43 MiB of base64, leaving room for the conversation. */
export const MAX_SESSION_BYTES = 32 * 1024 * 1024;
/** Longest recording Responses takes (Codex `MAX_AUDIO_SECONDS`). */
export const MAX_CLIP_SECONDS = 20 * 60;

/** Codex's MIME table (`codex-rs/utils/audio`): every spelling it accepts and the type it sends. */
const CANONICAL_TYPES: Record<string, string> = {
  'audio/wav': 'audio/wav',
  'audio/x-wav': 'audio/wav',
  'audio/wave': 'audio/wav',
  'audio/vnd.wave': 'audio/wav',
  'audio/mpeg': 'audio/mpeg',
  'audio/mp3': 'audio/mpeg',
  'audio/mp4': 'audio/mp4',
  'audio/m4a': 'audio/mp4',
  'audio/x-m4a': 'audio/mp4',
  'audio/webm': 'audio/webm',
  'audio/ogg': 'audio/ogg',
};

/** A generic upload type (`application/octet-stream`) is read by its extension, the way `isAudioFile` already is. */
const EXTENSION_TYPES: Record<string, string> = {
  wav: 'audio/wav',
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  webm: 'audio/webm',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
};

/** The canonical audio type of an upload, or null when Codex does not take its format. */
export function canonicalAudioType(mimetype: string, name?: string): string | null {
  const type = (mimetype || '').split(';')[0].trim().toLowerCase();
  if (CANONICAL_TYPES[type]) return CANONICAL_TYPES[type];
  // A browser's voice note is `video/webm` when it records with the camera's container, and Slack can report
  // `application/octet-stream`: only then does the extension decide.
  if (type === '' || type === 'application/octet-stream' || type === 'video/webm') {
    const ext = path
      .extname(name || '')
      .slice(1)
      .toLowerCase();
    return EXTENSION_TYPES[ext] ?? null;
  }
  return null;
}

/** Why a clip goes as a transcript — each says it in words the user reads under the file. */
export type AudioFallback =
  | 'model'
  | 'node-card'
  | 'format'
  | 'too-large'
  | 'too-long'
  | 'unmeasured'
  | 'not-audio'
  | 'session-budget';

export type AudioInputDecision =
  | { native: true; mediaType: string; seconds: number }
  | { native: false; reason: AudioFallback; note: string };

export function fallbackNote(reason: AudioFallback, model: string): string {
  switch (reason) {
    case 'model':
      return `${model} does not take audio input, so the clip is not sent as audio.`;
    case 'node-card':
      return 'This card runs on a remote node, which does not send audio to the model yet, so the clip is not sent as audio.';
    case 'format':
      return 'The model takes wav, mp3, m4a, webm or ogg audio only, so this clip is not sent as audio.';
    case 'too-large':
      return `The clip is over the ${MAX_CLIP_BYTES / (1024 * 1024)} MiB audio limit, so it is not sent as audio.`;
    case 'too-long':
      return `The clip is over the ${MAX_CLIP_SECONDS / 60}-minute audio limit, so it is not sent as audio.`;
    case 'not-audio':
      return 'The file carries more than audio (a video track, for example), so it is not sent as audio.';
    case 'unmeasured':
      return 'The clip length could not be measured, so it is not sent as audio.';
    case 'session-budget':
      return `This conversation already sent ${MAX_SESSION_BYTES / (1024 * 1024)} MiB of audio, so this clip is not sent as audio.`;
  }
}

/** The audio files of a turn that the opening message carries (path, canonical type) — read when the turn opens. */
export interface OpeningAudio {
  path: string;
  mediaType: string;
  /** Decoded size, charged to the session's audio budget when the CLI opens the turn. */
  bytes: number;
}

/** The session's audio budget: bytes sent as audio in the SDK session `sessionId` (persisted). */
export interface AudioBudget {
  sessionId?: string;
  nativeAudio?: { sessionId?: string; bytes: number };
}

/** The audio bytes the session's current SDK session already carries; none before the SDK named the session. */
export function audioBudgetOf(session: AudioBudget): number {
  const budget = session.nativeAudio;
  return budget && session.sessionId !== undefined && budget.sessionId === session.sessionId ? budget.bytes : 0;
}

/**
 * Charge `bytes` to the SDK session `sessionId` that just opened a turn carrying them (its `system/init`): added to that
 * session's count, or a fresh count when the session is a new one (a reset leaves the old transcript's clips behind).
 */
export function chargeAudio(session: AudioBudget, sessionId: string, bytes: number): void {
  const prior = session.nativeAudio?.sessionId === sessionId ? session.nativeAudio.bytes : 0;
  session.nativeAudio = { sessionId, bytes: prior + bytes };
}

/**
 * Measures a clip of the given canonical type in seconds; `'not-audio'` when the file holds anything but audio streams
 * (a video track); null when it cannot.
 */
export type DurationProbe = (filePath: string, mediaType: string) => Promise<number | 'not-audio' | null>;

interface PlanFile {
  path: string;
  name: string;
  mimetype: string;
  isAudio: boolean;
  size: number;
  unavailable?: string;
}

export interface AudioPlanContext {
  /** The session's model: audio goes only when its catalog row lists `audio`. */
  takesAudio: boolean;
  model: string;
  /** A node card's turn opens on the node, which does not carry audio blocks yet. */
  nodeCard: boolean;
  /** Audio bytes this session already sent as audio. */
  sessionBytes: number;
  probe?: DurationProbe;
}

/**
 * Decide each downloaded audio file of a turn. Files that are not audio, or were not downloaded, get no decision (the
 * prompt already says what happened to them). The session budget is spent in file order.
 */
export async function planAudioInput<F extends PlanFile>(
  files: readonly F[],
  ctx: AudioPlanContext,
): Promise<Map<F, AudioInputDecision>> {
  const decisions = new Map<F, AudioInputDecision>();
  let spent = ctx.sessionBytes;
  const probe = ctx.probe ?? probeDuration;
  for (const file of files) {
    if (!file.isAudio || file.unavailable || !file.path) continue;
    const fallback = (reason: AudioFallback) =>
      decisions.set(file, { native: false, reason, note: fallbackNote(reason, ctx.model) });
    if (!ctx.takesAudio) {
      fallback('model');
      continue;
    }
    if (ctx.nodeCard) {
      fallback('node-card');
      continue;
    }
    const mediaType = canonicalAudioType(file.mimetype, file.name);
    if (!mediaType) {
      fallback('format');
      continue;
    }
    if (file.size > MAX_CLIP_BYTES) {
      fallback('too-large');
      continue;
    }
    if (spent + file.size > MAX_SESSION_BYTES) {
      fallback('session-budget');
      continue;
    }
    const seconds = await probe(file.path, mediaType);
    if (seconds === 'not-audio') {
      fallback('not-audio');
      continue;
    }
    if (seconds === null) {
      fallback('unmeasured');
      continue;
    }
    if (seconds > MAX_CLIP_SECONDS) {
      fallback('too-long');
      continue;
    }
    spent += file.size;
    decisions.set(file, { native: true, mediaType, seconds });
  }
  return decisions;
}

/** Where ffprobe may live: the daemon's PATH first, then the usual install places (a launchd PATH has none of them). */
const FFPROBE_CANDIDATES = ['/opt/homebrew/bin/ffprobe', '/usr/local/bin/ffprobe', '/usr/bin/ffprobe'];

function ffprobePath(): string | null {
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (!dir || !path.isAbsolute(dir)) continue;
    const candidate = path.join(dir, 'ffprobe');
    if (isExecutable(candidate)) return candidate;
  }
  return FFPROBE_CANDIDATES.find(isExecutable) ?? null;
}

function isExecutable(file: string): boolean {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

/**
 * The ffmpeg demuxer each canonical type is read with. Forcing it means ffprobe never reads an upload as a playlist or
 * a concat list (formats that open other files), and a file that is not what its type says fails the probe — and so
 * goes as a transcript, not to the model.
 */
const DEMUXERS: Record<string, string> = {
  'audio/wav': 'wav',
  'audio/mpeg': 'mp3',
  'audio/mp4': 'mov',
  'audio/webm': 'matroska',
  'audio/ogg': 'ogg',
};

function ffprobe(bin: string, args: string[], maxBuffer: number): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(bin, args, { timeout: 10_000, maxBuffer }, (error, stdout) => resolve(error ? null : String(stdout)));
  });
}

/**
 * Containers Slack labels as video by their extension even when they hold only audio — a browser voice note is WebM
 * (the web UI recorder), and Slack reports every `.webm` upload as `video/webm`.
 */
const AUDIO_CAPABLE_VIDEO: Record<string, { demuxer: string; mediaType: string }> = {
  webm: { demuxer: 'matroska', mediaType: 'audio/webm' },
  mp4: { demuxer: 'mov', mediaType: 'audio/mp4' },
};

/**
 * The audio type of a file labelled video that holds nothing but audio streams (read with the demuxer its extension
 * names), or null — a real video, an unknown extension, no ffprobe.
 */
export async function audioOnlyType(filePath: string, name: string): Promise<string | null> {
  const container = AUDIO_CAPABLE_VIDEO[path.extname(name).slice(1).toLowerCase()];
  const bin = ffprobePath();
  if (!container || !bin) return null;
  const described = await ffprobe(
    bin,
    [
      '-v',
      'error',
      '-protocol_whitelist',
      'file',
      '-f',
      container.demuxer,
      '-show_entries',
      'stream=codec_type',
      '-of',
      'json',
      `file:${filePath}`,
    ],
    256 * 1024,
  );
  if (described === null) return null;
  try {
    const streams = (JSON.parse(described) as { streams?: Array<{ codec_type?: string }> }).streams ?? [];
    return streams.length > 0 && streams.every((stream) => stream.codec_type === 'audio') ? container.mediaType : null;
  } catch {
    return null;
  }
}

/**
 * The clip's length. Only a file whose every stream is audio is measured (the whole file is what reaches the model, so a
 * video track would go with it). The length is the container's duration, else the end of its last audio packet — a
 * browser's MediaRecorder WebM (the web UI voice note) is written as a stream and carries no duration. Null: no ffprobe,
 * an unknown type, a file the forced demuxer cannot read, or no answer within 10 s.
 */
export const probeDuration: DurationProbe = async (filePath, mediaType) => {
  const bin = ffprobePath();
  const demuxer = DEMUXERS[mediaType];
  if (!bin || !demuxer) return null;
  // `file:` and the protocol whitelist keep the path a plain local file, whatever its name.
  const base = ['-v', 'error', '-protocol_whitelist', 'file', '-f', demuxer];
  const input = `file:${filePath}`;
  const described = await ffprobe(
    bin,
    [...base, '-show_entries', 'stream=codec_type:format=duration', '-of', 'json', input],
    256 * 1024,
  );
  if (described === null) return null;
  let doc: { streams?: Array<{ codec_type?: string }>; format?: { duration?: string } };
  try {
    doc = JSON.parse(described);
  } catch {
    return null;
  }
  const streams = doc.streams ?? [];
  if (streams.length === 0) return null;
  if (streams.some((stream) => stream.codec_type !== 'audio')) return 'not-audio';
  const seconds = Number.parseFloat(doc.format?.duration ?? '');
  if (Number.isFinite(seconds) && seconds >= 0) return seconds;
  const packets = await ffprobe(
    bin,
    [...base, '-select_streams', 'a:0', '-show_entries', 'packet=pts_time,duration_time', '-of', 'csv=p=0', input],
    16 * 1024 * 1024,
  );
  let end: number | null = null;
  for (const line of (packets ?? '').split('\n')) {
    const [pts, duration] = line.split(',').map((v) => Number.parseFloat(v));
    if (!Number.isFinite(pts)) continue;
    const packetEnd = pts + (Number.isFinite(duration) ? duration : 0);
    if (end === null || packetEnd > end) end = packetEnd;
  }
  return end;
};

/**
 * The opening message's audio blocks, read from disk as the turn opens. A clip that cannot be read fails the turn
 * (thrown) rather than going missing: the prompt already told the model the clip is attached.
 */
export function openingAudioBlocks(clips: readonly OpeningAudio[] | undefined): Array<Record<string, unknown>> {
  return (clips ?? []).map((clip) => ({
    type: 'audio',
    source: { type: 'base64', media_type: clip.mediaType, data: fs.readFileSync(clip.path).toString('base64') },
  }));
}
