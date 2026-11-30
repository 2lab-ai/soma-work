/**
 * The frames a remote Claude Code process speaks over its channel (#1526, ADR 0004).
 *
 * One channel carries one CLI process. The main side sends `spawn` first, then `stdin`, `stdin-end`, `kill` and
 * `flow`; the node sends `stdout`, `stderr`, `error` and, last, exactly one `exit`. Byte streams travel base64-encoded
 * in pieces of at most {@link MAX_FRAME_DATA_BYTES}; the channel keeps frames in order, so the bytes arrive in order.
 *
 * A `spawn` names no command: the node runs its own copy of the CLI for `cliVersion`, never a path the main side sent.
 * Decoding is strict — an unknown type, a missing or extra field, a signal off the list — and throws; a channel closes
 * on a frame it cannot decode rather than guess.
 */

/** The signals a `kill` frame may carry: the ones the SDK and the registry send. */
export const REMOTE_SIGNALS = ['SIGTERM', 'SIGKILL', 'SIGINT', 'SIGHUP'] as const;
export type RemoteSignal = (typeof REMOTE_SIGNALS)[number];

/** The most bytes one `stdin`/`stdout`/`stderr` frame carries (before base64). */
export const MAX_FRAME_DATA_BYTES = 64 * 1024;

export interface SpawnFrame {
  readonly type: 'spawn';
  /** The working folder on the node. It must already exist there; nobody creates it on the way. */
  readonly cwd: string;
  /** The CLI's arguments (the SDK's flags), without the executable. */
  readonly args: readonly string[];
  /** The session settings that may cross (the main side's allowlist); the node drops forbidden keys again. */
  readonly env: Readonly<Record<string, string>>;
  /** The Claude Code version the main side's SDK pins; the node picks its own executable for it. */
  readonly cliVersion: string;
  /** The main side's id for this turn's process (logs, correlation). */
  readonly turnId: string;
}
export interface StdinFrame {
  readonly type: 'stdin';
  readonly data: string;
}
export interface StdinEndFrame {
  readonly type: 'stdin-end';
}
export interface StdoutFrame {
  readonly type: 'stdout';
  readonly data: string;
}
export interface StderrFrame {
  readonly type: 'stderr';
  readonly data: string;
}
export interface KillFrame {
  readonly type: 'kill';
  readonly signal: RemoteSignal;
}
export interface ExitFrame {
  readonly type: 'exit';
  /** Both null: the CLI never ran (the spawn was refused); an `error` frame came first. */
  readonly code: number | null;
  readonly signal: string | null;
  /**
   * The node confirmed the CLI's whole session is gone (nothing it started is left running). Absent or false: not
   * confirmed — the main side keeps the session held.
   */
  readonly cleared?: boolean;
}
export interface ErrorFrame {
  readonly type: 'error';
  readonly message: string;
}
/** Flow control for stdout: the main side's buffer is full (`pause`) or has room again (`resume`). */
export interface FlowFrame {
  readonly type: 'flow';
  readonly state: 'pause' | 'resume';
}

export type Frame =
  | SpawnFrame
  | StdinFrame
  | StdinEndFrame
  | StdoutFrame
  | StderrFrame
  | KillFrame
  | ExitFrame
  | ErrorFrame
  | FlowFrame;

export class FrameProtocolError extends Error {
  constructor(detail: string) {
    super(`invalid frame: ${detail}`);
    this.name = 'FrameProtocolError';
  }
}

export function encodeFrame(frame: Frame): string {
  return JSON.stringify(frame);
}

export function toWireData(chunk: Uint8Array): string {
  return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength).toString('base64');
}

export function fromWireData(data: string): Buffer {
  return Buffer.from(data, 'base64');
}

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

type Fields = Record<string, unknown>;

function only(value: Fields, keys: readonly string[]): void {
  for (const key of Object.keys(value)) {
    if (!keys.includes(key)) throw new FrameProtocolError(`unexpected field "${key}" in ${String(value.type)}`);
  }
}

function str(value: Fields, key: string): string {
  const v = value[key];
  if (typeof v !== 'string') throw new FrameProtocolError(`${String(value.type)}.${key} must be a string`);
  return v;
}

function data(value: Fields): string {
  const v = str(value, 'data');
  if (v.length % 4 !== 0 || !BASE64.test(v)) throw new FrameProtocolError(`${String(value.type)}.data must be base64`);
  // The decoded size, from the text alone: refuse an oversized piece before allocating it.
  const padding = v.endsWith('==') ? 2 : v.endsWith('=') ? 1 : 0;
  if ((v.length / 4) * 3 - padding > MAX_FRAME_DATA_BYTES) {
    throw new FrameProtocolError(`${String(value.type)}.data is larger than ${MAX_FRAME_DATA_BYTES} bytes`);
  }
  return v;
}

function nullableInt(value: Fields, key: string): number | null {
  const v = value[key];
  if (v === null) return null;
  if (typeof v !== 'number' || !Number.isInteger(v))
    throw new FrameProtocolError(`${String(value.type)}.${key} must be an integer or null`);
  return v;
}

function nullableStr(value: Fields, key: string): string | null {
  const v = value[key];
  if (v === null) return null;
  if (typeof v !== 'string') throw new FrameProtocolError(`${String(value.type)}.${key} must be a string or null`);
  return v;
}

/** Parse one frame, or throw {@link FrameProtocolError}. */
export function decodeFrame(text: string): Frame {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new FrameProtocolError('not JSON');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed))
    throw new FrameProtocolError('not an object');
  const value = parsed as Fields;
  switch (value.type) {
    case 'spawn': {
      only(value, ['type', 'cwd', 'args', 'env', 'cliVersion', 'turnId']);
      const args = value.args;
      if (!Array.isArray(args) || !args.every((arg) => typeof arg === 'string')) {
        throw new FrameProtocolError('spawn.args must be a list of strings');
      }
      const env = value.env;
      if (typeof env !== 'object' || env === null || Array.isArray(env))
        throw new FrameProtocolError('spawn.env must be an object');
      for (const [key, v] of Object.entries(env)) {
        if (typeof v !== 'string') throw new FrameProtocolError(`spawn.env.${key} must be a string`);
      }
      return {
        type: 'spawn',
        cwd: str(value, 'cwd'),
        args: [...args] as string[],
        env: { ...(env as Record<string, string>) },
        cliVersion: str(value, 'cliVersion'),
        turnId: str(value, 'turnId'),
      };
    }
    case 'stdin':
    case 'stdout':
    case 'stderr':
      only(value, ['type', 'data']);
      return { type: value.type, data: data(value) };
    case 'stdin-end':
      only(value, ['type']);
      return { type: 'stdin-end' };
    case 'kill': {
      only(value, ['type', 'signal']);
      const signal = str(value, 'signal');
      if (!(REMOTE_SIGNALS as readonly string[]).includes(signal))
        throw new FrameProtocolError(`kill.signal ${signal} is not allowed`);
      return { type: 'kill', signal: signal as RemoteSignal };
    }
    case 'exit': {
      only(value, ['type', 'code', 'signal', 'cleared']);
      const frame: ExitFrame = { type: 'exit', code: nullableInt(value, 'code'), signal: nullableStr(value, 'signal') };
      if (value.cleared === undefined) return frame;
      if (typeof value.cleared !== 'boolean') throw new FrameProtocolError('exit.cleared must be a boolean');
      return { ...frame, cleared: value.cleared };
    }
    case 'error':
      only(value, ['type', 'message']);
      return { type: 'error', message: str(value, 'message') };
    case 'flow': {
      only(value, ['type', 'state']);
      const state = value.state;
      if (state !== 'pause' && state !== 'resume') throw new FrameProtocolError('flow.state must be pause or resume');
      return { type: 'flow', state };
    }
    default:
      throw new FrameProtocolError(`unknown type ${JSON.stringify(value.type)}`);
  }
}
