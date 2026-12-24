/**
 * A2T (Audio-to-Text) service types.
 * Whisper v3 Turbo based transcription service — plugin pattern.
 */

/** Configuration for the A2T service (from config.json "a2t" section) */
export interface A2tConfig {
  /** Enable/disable the service. Default: true */
  enabled?: boolean;
  /** Whisper model name. Default: 'large-v3-turbo' */
  model?: string;
  /** Device: 'auto' | 'cpu' | 'cuda'. Default: 'auto' */
  device?: string;
  /** CTranslate2 compute type: 'auto' | 'int8' | 'float16' | 'float32'. Default: 'auto' */
  computeType?: string;
  /** Minimum FREE memory in MB required to load the model (checked at each load). Default: 4000 */
  minMemoryMb?: number;
  /** Path to Python 3 executable. Default: 'python3' */
  pythonPath?: string;
  /** 'auto' (mlx-whisper on Apple Silicon when installed, else faster-whisper) | 'mlx' | 'faster-whisper'. Default: 'auto' */
  backend?: string;
  /**
   * The model is loaded for the first request and unloaded after this long without one (ms); the next request loads it
   * again. 0 (or more than 24 days) keeps it loaded once used. Default: 300000 (5 minutes). Voice notes and dictation each count their own.
   */
  idleUnloadMs?: number;
  /** 받아쓰기 (live dictation, a second worker): enabled (default true) and its free-memory floor (default 4000 MB). */
  dictation?: { enabled?: boolean; minMemoryMb?: number };
}

/** Transcription result from the worker */
export interface TranscriptionResult {
  text: string;
  language: string;
  languageProbability: number;
  duration: number;
}

/** Service lifecycle status */
export type A2tStatus =
  | { state: 'disabled' }
  /** Available, no worker running: the next request loads the model. */
  | { state: 'unloaded'; model: string }
  /** The model's files are being fetched to disk (minutes): nothing is taken until they are here. */
  | { state: 'downloading'; model: string }
  | { state: 'initializing'; model: string }
  | { state: 'ready'; model: string; device: string }
  /** The last start failed; it is tried again after a short wait. */
  | { state: 'error'; error: string }
  | { state: 'shutdown' };
