/**
 * A2T Service — Audio-to-Text transcription using Whisper v3 Turbo.
 *
 * Plugin-pattern service: reports status, checks memory before a load,
 * degrades gracefully when unavailable.
 *
 * Whisper runs in a Python subprocess (services/a2t/worker.py) that holds
 * gigabytes, so it runs only while it is used: the first request loads it, and
 * it is stopped after `idleUnloadMs` without one (OnDemandWorker).
 */

import { OnDemandWorker, SYSTEM_CLOCK, type WorkerClock } from '@soma/common/on-demand-worker';
import { type ChildProcess, execFileSync, spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as readline from 'readline';
import { Logger } from '../logger';
import type { A2tConfig, A2tStatus, TranscriptionResult } from './types';

export type { A2tConfig, A2tStatus, TranscriptionResult } from './types';

const logger = new Logger('A2tService');

/**
 * Memory the OS can hand a new worker now, in MB. On macOS `os.freemem()` is the free list only: a 128 GB Mac at rest
 * reports ~2 GB free with ~40 GB inactive (reclaimable on demand), so a 4 GB floor refused to start Whisper at boot.
 * There it counts free + inactive + speculative pages from `vm_stat` — what the Python worker's own check
 * (psutil `available`) counts. Elsewhere it is `os.freemem()` (MemAvailable on Linux). Never below `os.freemem()`.
 */
export function availableMemoryMb(opts: { platform?: NodeJS.Platform; vmStat?: () => string } = {}): number {
  const free = os.freemem() / (1024 * 1024);
  if ((opts.platform ?? process.platform) !== 'darwin') return free;
  try {
    const out = (opts.vmStat ?? (() => execFileSync('vm_stat', { encoding: 'utf8', timeout: 2000 })))();
    const page = Number(/page size of (\d+) bytes/.exec(out)?.[1] ?? 0);
    const pages = (label: string) => Number(new RegExp(`Pages ${label}:\\s+(\\d+)`).exec(out)?.[1] ?? 0);
    const mb = ((pages('free') + pages('inactive') + pages('speculative')) * page) / (1024 * 1024);
    return Math.max(free, mb);
  } catch {
    return free;
  }
}

// ── Singletons ─────────────────────────────────────────────
// Making one loads nothing. Two of them, so two workers when both are in use: a voice note being transcribed never
// holds up a live stream, and the stream's smaller memory floor (Whisper turbo on mlx needs ~2 GB) does not lower the
// voice note's (epic #737, #739).

/** Voice notes. */
let instance: A2tService | null = null;
/** 받아쓰기 (live dictation). */
let dictationInstance: A2tService | null = null;

/** The voice-note A2T service (null until initialized). */
export function getA2tService(): A2tService | null {
  return instance;
}

/** The live-dictation A2T service (null until initialized, or when it is turned off). */
export function getDictationA2tService(): A2tService | null {
  return dictationInstance;
}

/** Makes the voice-note service available. Its worker starts with the first request. */
export function initA2tService(config: A2tConfig = {}): A2tService {
  instance ??= new A2tService(config);
  return instance;
}

/** Makes the live-dictation service available — null when it is turned off. Its worker starts with the first use. */
export function initDictationA2tService(config: A2tConfig = {}): A2tService | null {
  const dictation = config.dictation ?? {};
  if (dictation.enabled === false) return null;
  dictationInstance ??= new A2tService({
    ...config,
    minMemoryMb: dictation.minMemoryMb ?? MIN_MEMORY_MB,
  });
  return dictationInstance;
}

/** Shutdown the voice-note service. */
export function shutdownA2tService(): void {
  instance?.shutdown();
  instance = null;
}

/** Shutdown the live-dictation service. */
export function shutdownDictationA2tService(): void {
  dictationInstance?.shutdown();
  dictationInstance = null;
}

// ── Service Class ──────────────────────────────────────────

const WORKER = path.resolve(__dirname, '../../services/a2t/worker.py');
/** Request timeout for transcription (5 minutes — long audio files) */
const REQUEST_TIMEOUT_MS = 5 * 60 * 1000;
/** Init timeout: a start, and separately a check that has to download the model's files first. */
const INIT_TIMEOUT_MS = 10 * 60 * 1000;
/** One live-dictation window (a few seconds of audio) — a worker this slow is stuck. */
const PCM_TIMEOUT_MS = 20 * 1000;
/** Free memory a worker needs to start: Whisper turbo takes ~2 GB, for as long as it is used. */
const MIN_MEMORY_MB = 4000;
const IDLE_UNLOAD_MS = 5 * 60 * 1000;
/** After a failed start: long enough that one dictation's windows do not each try again. */
const RETRY_MS = 30 * 1000;

/** What the service runs on — replaced in tests. */
export interface A2tServiceDeps {
  clock?: WorkerClock;
  availableMb?: () => number;
}

export class A2tService {
  private readonly config: Required<Omit<A2tConfig, 'dictation'>>;
  private readonly availableMb: () => number;
  private readonly clock: WorkerClock;
  private readonly worker: OnDemandWorker;
  /** Where the last check found the model's files, and the backend they are for. */
  private model: { path: string; backend: string } | null = null;
  /** The check that is running, resolved once it has an answer — or has started a download. */
  private finding: Promise<void> | null = null;
  private findingProcess: ChildProcess | null = null;
  private downloading = false;

  constructor(config: A2tConfig = {}, deps: A2tServiceDeps = {}) {
    this.config = {
      enabled: config.enabled ?? true,
      model: config.model ?? 'large-v3-turbo',
      device: config.device ?? 'auto',
      computeType: config.computeType ?? 'auto',
      minMemoryMb: config.minMemoryMb ?? MIN_MEMORY_MB,
      pythonPath: config.pythonPath ?? 'python3',
      backend: config.backend ?? 'auto',
      idleUnloadMs: config.idleUnloadMs ?? IDLE_UNLOAD_MS,
    };
    this.availableMb = deps.availableMb ?? availableMemoryMb;
    this.clock = deps.clock ?? SYSTEM_CLOCK;
    this.worker = new OnDemandWorker({
      spawn: () => this.spawnWorker(),
      spawnError: (e) => this.spawnError(e),
      startTimeoutMs: INIT_TIMEOUT_MS,
      idleMs: this.config.idleUnloadMs,
      retryMs: RETRY_MS,
      log: (event) => logger.info(`A2T worker ${event}`),
      clock: this.clock,
    });
  }

  // ── Public API ─────────────────────────────────────────

  getStatus(): A2tStatus {
    if (!this.config.enabled) return { state: 'disabled' };
    const { model, device } = this.config;
    const worker = this.worker.status();
    switch (worker.state) {
      case 'stopped':
        if (this.downloading) return { state: 'downloading', model };
        return { state: this.finding ? 'initializing' : 'unloaded', model };
      case 'starting':
        return { state: 'initializing', model };
      case 'up':
        return {
          state: 'ready',
          model: String(worker.ready.model ?? model),
          device: String(worker.ready.device || device),
        };
      case 'failed':
        return { state: 'error', error: worker.error };
      case 'closed':
        return { state: 'shutdown' };
    }
  }

  /** It can take a request: enabled, not known to be broken, not fetching its model. That may still have to load. */
  isReady(): boolean {
    return !['disabled', 'downloading', 'error', 'shutdown'].includes(this.getStatus().state);
  }

  /** Human-readable status message (for prompt injection). */
  getStatusMessage(): string {
    const status = this.getStatus();
    switch (status.state) {
      case 'disabled':
        return 'A2T service is disabled in configuration.';
      case 'unloaded':
        return `A2T ready (model: ${status.model}, loads on the next request)`;
      case 'downloading':
        return `A2T service is downloading the model files (${status.model}), ready in a few minutes`;
      case 'initializing':
        return `A2T service loading model: ${status.model}...`;
      case 'ready':
        return `A2T ready (model: ${status.model}, device: ${status.device})`;
      case 'error':
        return `A2T service error: ${status.error}`;
      case 'shutdown':
        return 'A2T service shut down.';
    }
  }

  /**
   * Whether the worker could start here, without loading a model: a Python with a Whisper backend, the model's files on
   * disk, enough free memory. A "no" counts as a failed start (isReady() false, with the reason; asked again after a
   * short wait). Missing files are downloaded: that goes on after this has answered false.
   */
  async check(): Promise<boolean> {
    if (!this.isReady()) return false;
    await this.findModel();
    if (this.getStatus().state === 'unloaded') {
      const short = this.memoryShortage();
      if (short) this.worker.fail(short);
    }
    return this.isReady();
  }

  /** Load the model now, ahead of the requests that are about to come. Rejects when it cannot start. */
  async warmUp(): Promise<void> {
    await this.prepare();
    return this.worker.start();
  }

  /**
   * 받아쓰기: transcribe one window of a live stream — 16 kHz mono PCM. Waits its turn behind other requests; one whose
   * signal is aborted by then (the listener went away) is never sent.
   */
  async transcribePcm(
    pcm: Int16Array,
    opts: { language?: string; prompt?: string; signal?: AbortSignal } = {},
  ): Promise<string> {
    await this.prepare();
    const bytes = Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength);
    const response = await this.worker.request(
      {
        type: 'transcribe_pcm',
        pcm: bytes.toString('base64'),
        language: opts.language ?? 'ko',
        prompt: opts.prompt ?? '',
      },
      { timeoutMs: PCM_TIMEOUT_MS, signal: opts.signal },
    );
    return String(response.text ?? '');
  }

  /**
   * Transcribe an audio file. Returns transcription result or throws.
   * Caller should check isReady() first for graceful UX — and again after a throw: false means the worker could not
   * start, not that this clip failed.
   */
  async transcribe(audioPath: string): Promise<TranscriptionResult> {
    await this.prepare();
    const response = await this.worker.request(
      { type: 'transcribe', path: audioPath },
      { timeoutMs: REQUEST_TIMEOUT_MS },
    );

    return {
      text: (response.text as string) || '',
      language: (response.language as string) || 'unknown',
      languageProbability: (response.language_probability as number) ?? 0,
      duration: (response.duration as number) ?? 0,
    };
  }

  shutdown(): void {
    this.worker.close();
    this.findingProcess?.kill('SIGKILL');
  }

  // ── Internal ───────────────────────────────────────────

  /** Before a request: throws when it cannot be taken. The worker is started only with the model's files on disk. */
  private async prepare(): Promise<void> {
    if (this.isReady()) await this.findModel();
    if (!this.isReady()) throw new Error(this.getStatusMessage());
    if (!this.model) throw new Error('The Whisper check timed out');
  }

  /**
   * Runs `worker.py --check` unless the model's folder is known and still there (it is in a cache, which people empty)
   * and the last start did not fail: a file of it may be gone.
   * Resolves when it has the answer, or has found that it must download: no caller waits for that.
   */
  private async findModel(): Promise<void> {
    const worker = this.worker.status();
    if (worker.state !== 'stopped') return;
    if (this.model && !worker.error && fs.existsSync(this.model.path)) return;
    this.finding ??= new Promise<void>((known) => {
      /** Why not; null while it has not said, '' when it never got to say. */
      let failure: string | null = null;
      let model: typeof this.model = null;
      let lastError = '';
      let cancelLimit = () => {};
      let over = false;
      const ended = () => {
        if (over) return;
        over = true;
        cancelLimit();
        this.finding = null;
        this.findingProcess = null;
        this.downloading = false;
        this.model = model;
        if (model) logger.info('A2T model files on disk', model);
        else if (failure) this.worker.fail(failure);
        known();
      };
      try {
        const child = this.python(['--check']);
        this.findingProcess = child;
        cancelLimit = this.clock.after(INIT_TIMEOUT_MS, () => {
          // One that has not even started a download by now: the machine is busy, which says nothing about Whisper.
          failure = this.downloading ? 'The Whisper model download timed out' : '';
          child.kill('SIGKILL');
        });
        child.on('error', (e) => {
          failure = this.spawnError(e);
          if (child.pid === undefined) ended();
        });
        child.stderr?.on('data', (data: Buffer) => {
          lastError = data.toString().trim().split('\n').pop() || lastError;
        });
        readline.createInterface({ input: child.stdout as NodeJS.ReadableStream }).on('line', (line) => {
          let message: Record<string, unknown>;
          try {
            message = JSON.parse(line);
          } catch {
            return;
          }
          if (message.type === 'downloading') {
            logger.info('A2T model files are missing, downloading them', { model: this.config.model });
            this.downloading = true;
            known();
          } else if (message.type === 'ok') {
            model = { path: String(message.path), backend: String(message.backend) };
          } else {
            failure = String(message.error);
          }
        });
        child.on('close', (code, signal) => {
          failure ??= `The Whisper check failed (${signal ?? `code ${code}`})${lastError && `: ${lastError}`}`;
          ended();
        });
      } catch (e) {
        failure = this.spawnError(e as Error);
        ended();
      }
    });
    await this.finding;
  }

  private spawnWorker(): ChildProcess {
    const short = this.memoryShortage();
    if (short) throw new Error(short);
    return this.python([], this.model ? { A2T_BACKEND: this.model.backend, A2T_MODEL_PATH: this.model.path } : {});
  }

  /** Runs worker.py. Its stderr goes to the debug log. */
  private python(args: string[], env: NodeJS.ProcessEnv = {}): ChildProcess {
    const child = spawn(this.config.pythonPath, ['-u', WORKER, ...args], {
      env: {
        ...process.env,
        A2T_MODEL: this.config.model,
        A2T_DEVICE: this.config.device,
        A2T_COMPUTE_TYPE: this.config.computeType,
        A2T_MIN_MEMORY_MB: String(this.config.minMemoryMb),
        A2T_BACKEND: this.config.backend,
        PYTHONUNBUFFERED: '1',
        ...env,
      },
      stdio: 'pipe',
    });
    child.stderr?.on('data', (data: Buffer) => {
      const text = data.toString().trim();
      if (text) logger.debug(`[a2t-worker] ${text}`);
    });
    return child;
  }

  /** Loading the model on a machine that has no room for it would push everything else out of memory. */
  private memoryShortage(): string {
    const availableMb = this.availableMb();
    if (availableMb >= this.config.minMemoryMb) return '';
    return `Insufficient free memory for A2T: ${Math.round(availableMb)}MB available, ${this.config.minMemoryMb}MB required`;
  }

  private spawnError(error: Error): string {
    return error.message.includes('ENOENT')
      ? `Python not found at '${this.config.pythonPath}'. Install Python 3 and faster-whisper to enable A2T.`
      : `Worker spawn error: ${error.message}`;
  }
}
