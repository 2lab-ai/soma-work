/**
 * Run a command to its end without holding the event loop.
 *
 * soma-work's MCP servers run inside the bot (one instance per turn): a `spawnSync` of a 60 s ssh there would stop
 * every session, the dashboard and Slack for that minute. `runChild` answers with what `spawnSync` answers — status,
 * signal, both streams, and the same error (`ETIMEDOUT`, `ENOBUFS`, `ENOENT`, their messages) — and `commandFailure`
 * turns that into the error `execFileSync` throws, so the callers' words to the model did not change.
 *
 * The environment is the caller's to say: a child of the bot must never inherit the bot's own (its Slack tokens, the
 * GitHub App key, the dashboard secret), so there is no default.
 */
import { spawn } from 'node:child_process';

/** Node's default for the blocking calls: 1 MB per stream. */
const DEFAULT_MAX_BUFFER = 1024 * 1024;
/** How long a child asked to stop (SIGTERM) may take before it is killed. */
const KILL_GRACE_MS = 2_000;

export interface RunChildOptions {
  /** The child's whole environment. Required: nothing is inherited. */
  env: Readonly<Record<string, string | undefined>>;
  /** Default `/`, where the servers ran as processes of their own (never the bot's directory). */
  cwd?: string;
  /** Written to stdin, which is closed after it; without it stdin is `/dev/null`. */
  input?: string;
  /** Milliseconds until the child is stopped (`ETIMEDOUT`). */
  timeout: number;
  /** Bytes kept of stdout and of stderr, each; a stream past it stops the child (`ENOBUFS`). */
  maxBuffer?: number;
  /** The tool call's: aborted, the child is stopped (`ABORT_ERR`). */
  signal?: AbortSignal;
  killGraceMs?: number;
  /** Told the child's pid (a test checks that a stopped child is gone). */
  onSpawn?: (pid: number) => void;
}

/** What `spawnSync` returns, of what the callers read. */
export interface ChildResult {
  status: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  error?: NodeJS.ErrnoException;
}

export type RunChild = (command: string, args: readonly string[], options: RunChildOptions) => Promise<ChildResult>;

/** One stream, up to `limit` bytes. */
class Capture {
  private readonly chunks: Buffer[] = [];
  private size = 0;
  constructor(private readonly limit: number) {}

  /** False once a byte did not fit. */
  push(chunk: Buffer): boolean {
    const room = this.limit - this.size;
    if (room > 0) {
      const kept = chunk.length > room ? chunk.subarray(0, room) : chunk;
      this.chunks.push(kept);
      this.size += kept.length;
    }
    return chunk.length <= room;
  }

  text(): string {
    return Buffer.concat(this.chunks).toString('utf-8');
  }
}

/** The error `spawnSync` builds for `command`. */
function spawnError(command: string, code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`spawnSync ${command} ${code}`), { code, syscall: `spawnSync ${command}` });
}

export const runChild: RunChild = (command, args, options) =>
  new Promise((resolve) => {
    const empty = { status: null, signal: null, stdout: '', stderr: '' };
    if (options.signal?.aborted) {
      resolve({ ...empty, error: spawnError(command, 'ABORT_ERR') });
      return;
    }
    const limit = options.maxBuffer ?? DEFAULT_MAX_BUFFER;
    const stdout = new Capture(limit);
    const stderr = new Capture(limit);
    let stopped: NodeJS.ErrnoException | undefined;
    let settled = false;
    const timers: NodeJS.Timeout[] = [];

    const env = Object.fromEntries(Object.entries(options.env).filter(([, value]) => value !== undefined));
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command, [...args], {
        cwd: options.cwd ?? '/',
        env: env as NodeJS.ProcessEnv,
        stdio: [options.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
        shell: false,
        windowsHide: true,
      });
    } catch (error) {
      // Refused before a child exists (an argument with a NUL byte …).
      resolve({ ...empty, error: error as NodeJS.ErrnoException });
      return;
    }

    const settle = (status: number | null, signal: NodeJS.Signals | null, error?: NodeJS.ErrnoException) => {
      if (settled) return;
      settled = true;
      for (const timer of timers) clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      resolve({ status, signal, stdout: stdout.text(), stderr: stderr.text(), ...(error ? { error } : {}) });
    };
    /** Ask the child to stop; kill it if it does not; end the call even if its `close` never comes. */
    const stop = (code: string) => {
      if (stopped || settled) return;
      stopped = spawnError(command, code);
      const grace = options.killGraceMs ?? KILL_GRACE_MS;
      child.kill('SIGTERM');
      timers.push(
        setTimeout(() => {
          child.kill('SIGKILL');
          // A grandchild may hold the pipes open past the child's end.
          child.stdout?.destroy();
          child.stderr?.destroy();
          timers.push(setTimeout(() => settle(null, 'SIGKILL', stopped), grace));
        }, grace),
      );
    };
    const onAbort = () => stop('ABORT_ERR');

    if (child.pid !== undefined) options.onSpawn?.(child.pid);
    child.on('error', (error: NodeJS.ErrnoException) => {
      // A child that never started: spawnSync's words for it. An error of a running child (a failed kill) is its end's.
      if (child.pid === undefined)
        settle(
          null,
          null,
          Object.assign(spawnError(command, error.code ?? 'ERROR'), {
            errno: error.errno,
            path: command,
            spawnargs: [...args],
          }),
        );
    });
    child.on('close', (status, signal) => settle(status, signal, stopped));
    child.stdout?.on('data', (chunk: Buffer) => {
      if (!stdout.push(chunk)) stop('ENOBUFS');
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      if (!stderr.push(chunk)) stop('ENOBUFS');
    });
    // A stream's error (EPIPE: the child left without reading its input) is the child's business, never the bot's.
    for (const stream of [child.stdin, child.stdout, child.stderr]) stream?.on('error', () => undefined);
    timers.push(setTimeout(() => stop('ETIMEDOUT'), options.timeout));
    options.signal?.addEventListener('abort', onAbort, { once: true });
    if (options.input !== undefined) child.stdin?.end(options.input);
  });

/**
 * The error `execFileSync` throws for `result`, or undefined when the command succeeded: the spawn error with the
 * outcome on it, else `Command failed: <argv>` and its stderr. Callers read `status` · `stderr` off it, or keep it as
 * their own error's `cause`.
 */
export function commandFailure(command: string, args: readonly string[], result: ChildResult): Error | undefined {
  const { error, ...outcome } = result;
  if (error) return Object.assign(error, outcome);
  if (result.status === 0) return undefined;
  const head = `Command failed: ${[command, ...args].join(' ')}`;
  return Object.assign(new Error(result.stderr ? `${head}\n${result.stderr}` : head), outcome);
}
