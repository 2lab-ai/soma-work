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
}

/** Measures a clip of the given canonical type in seconds, or null when it cannot. */
export type DurationProbe = (filePath: string, mediaType: string) => Promise<number | null>;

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
 * The clip's length: the container's duration, else the end of its last audio packet — a browser's MediaRecorder WebM
 * (the web UI voice note) is written as a stream and carries no duration. Null: no ffprobe, an unknown type, a file
 * the forced demuxer cannot read, or no answer within 10 s.
 */
export const probeDuration: DurationProbe = async (filePath, mediaType) => {
  const bin = ffprobePath();
  const demuxer = DEMUXERS[mediaType];
  if (!bin || !demuxer) return null;
  // `file:` and the protocol whitelist keep the path a plain local file, whatever its name.
  const base = ['-v', 'error', '-protocol_whitelist', 'file', '-f', demuxer];
  const input = `file:${filePath}`;
  const container = await ffprobe(
    bin,
    [...base, '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', input],
    64 * 1024,
  );
  if (container === null) return null;
  const seconds = Number.parseFloat(container.trim());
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
