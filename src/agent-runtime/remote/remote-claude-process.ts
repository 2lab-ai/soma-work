/**
 * A Claude Code CLI that runs on a node, as the Agent SDK sees it: a `SpawnedProcess` whose stdio and lifecycle travel
 * as frames over a channel (#1526, ADR 0004). The SDK's control protocol — hook callbacks, permission prompts,
 * in-process MCP calls — rides on stdin/stdout unchanged, so every callback still runs here, on the main side.
 *
 * The contract kept:
 * - created synchronously (the SDK's spawn hook is synchronous): the `spawn` frame and any stdin written before the
 *   channel connects wait in the channel, in order;
 * - stdin → `stdin` frames (bounded pieces) and `stdin-end`; `stdout` frames → `stdout`, with flow control: a full
 *   buffer sends `flow pause`, the next read `flow resume`; `stderr` frames are always consumed into `onStderr`;
 * - `kill(signal)` → a `kill` frame; the SDK's forwarded abort signal kills with SIGTERM, as Node's spawn({signal})
 *   does for a local CLI. Before the channel opened (the node may take its time: an earlier turn of the session ends
 *   there first) a kill, and the turn's own abort, end the process here, and nothing is sent;
 * - 'exit' exactly once, 'error' at most once. A node that refused the spawn sends `error`, then an exit with no
 *   status (code and signal null). A channel that closes before the exit — lost, silent past its liveness bound, or a
 *   protocol violation — ends the process the same way: 'error' naming the cause, then 'exit' with no status. An
 *   'exit' with no status always follows an 'error', which is what fails the turn. Such an end is confirmed only when
 *   the channel never opened (`neverOpened`: the spawn frame reached nothing) — otherwise the CLI may still run there.
 *
 * The working folder is the node's: nothing here creates it, and a missing one fails the turn (the node refuses).
 *
 * Nothing that must stay on the main side crosses: the env is cut to the allowlist (`wire-env.ts`), and then the whole
 * spawn frame — env, CLI arguments (the MCP servers' env and headers inside `--mcp-config`, the env inside
 * `--settings`), cwd — is checked (`@soma/remote-node/wire-guard`). A frame with a finding is never sent: the factory
 * throws before it opens a channel, which fails the turn.
 */
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { Readable, Writable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import type { SpawnedProcess, SpawnOptions } from '@anthropic-ai/claude-agent-sdk';
import { NODE_CONNECTION_LOST_TEXT } from '@soma/common/node-connection';
import type { FrameChannel } from '@soma/remote-node/channel';
import {
  type Frame,
  fromWireData,
  MAX_FRAME_DATA_BYTES,
  type SpawnCheckout,
  type SpawnFrame,
  type SpawnMirror,
  type SpawnProfile,
  toWireData,
} from '@soma/remote-node/frames';
import { inspectSpawnFrame, mainPathsOf, secretValuesOf } from '@soma/remote-node/wire-guard';
import type { RemoteClaudeProcessFactory } from '../claude-child-process-registry';
import { wireEnv } from './wire-env';

/** stdout buffer on this side before the node is asked to pause (bytes). */
const STDOUT_HIGH_WATER_MARK = 64 * 1024;
/** How long the node has to answer a SIGKILL with the exit before the channel is closed on it (ms). */
export const DEFAULT_KILL_EXIT_DEADLINE_MS = 10_000;
/** stdout this side buffers at most; a node that goes on past it ignored the pause (bytes). */
export const DEFAULT_MAX_BUFFERED_STDOUT = 32 * 1024 * 1024;

/** A spawn refused on the main side: its frame would carry what must not cross. Names where, never the value. */
export class RemoteSpawnRefusedError extends Error {
  constructor(readonly findings: readonly string[]) {
    super(`refused to start the remote Claude Code CLI: the spawn frame would carry ${findings.join(', ')}`);
    this.name = 'RemoteSpawnRefusedError';
  }
}

export interface RemoteClaudeProcessOptions {
  readonly channel: FrameChannel;
  readonly spawn: Omit<SpawnFrame, 'type'>;
  /** The main side's credential values: none may appear anywhere in the spawn frame. */
  readonly secretValues?: readonly string[];
  /** The main side's own locations and LLM endpoint: none may appear anywhere in the spawn frame. */
  readonly mainPaths?: readonly string[];
  /** Review round 3 of #1564 — the node's own paths (its registered work root): never taken for main ones. */
  readonly nodePaths?: readonly string[];
  /** RN-9 (review K6) — the checkout the placement approved: the frame's `cwd` and `checkout.root` must be it. */
  readonly approvedCheckout?: { readonly root: string; readonly path: string };
  /** Default {@link DEFAULT_KILL_EXIT_DEADLINE_MS}. */
  readonly killExitDeadlineMs?: number;
  /** Default {@link DEFAULT_MAX_BUFFERED_STDOUT}. */
  readonly maxBufferedStdout?: number;
  /** The SDK's forwarded abort signal (fires after its stdin-EOF grace). */
  readonly signal?: AbortSignal;
  /** The turn's own abort, which fires at the stop itself: a turn whose channel has not opened yet ends then. */
  readonly abort?: AbortSignal;
  readonly onStderr?: (data: string) => void;
}

export class RemoteClaudeProcess extends EventEmitter implements SpawnedProcess {
  readonly remote = true as const;
  /** A remote CLI has no pid on this machine. */
  readonly pid: undefined = undefined;
  readonly stdin: Writable;
  readonly stdout: Readable;

  private readonly channel: FrameChannel;
  private readonly onStderr?: (data: string) => void;
  private readonly stderrDecoder = new StringDecoder('utf8');
  private code: number | null = null;
  private signalName: NodeJS.Signals | null = null;
  private wasKilled = false;
  private exited = false;
  private errored = false;
  private stdoutPaused = false;
  /** The CLI has said something: it runs. */
  private heard = false;
  /** Detach the abort listeners; called once the process has exited. */
  private readonly releaseSignals: Array<() => void> = [];
  private confirmed = false;
  private killDeadline: ReturnType<typeof setTimeout> | undefined;
  /** The main side's id for this turn's process (sent in the spawn frame; a confirmation names it). */
  readonly turnId: string;
  private readonly killExitDeadlineMs: number;
  private readonly maxBufferedStdout: number;

  constructor(options: RemoteClaudeProcessOptions) {
    super();
    this.channel = options.channel;
    this.onStderr = options.onStderr;
    this.turnId = options.spawn.turnId;
    this.killExitDeadlineMs = options.killExitDeadlineMs ?? DEFAULT_KILL_EXIT_DEADLINE_MS;
    this.maxBufferedStdout = options.maxBufferedStdout ?? DEFAULT_MAX_BUFFERED_STDOUT;
    this.stdin = new Writable({
      write: (chunk: Buffer, _encoding, callback) => {
        if (this.exited || this.channel.isClosed) {
          callback(new Error('the remote Claude Code process has exited'));
          return;
        }
        for (let at = 0; at < chunk.length; at += MAX_FRAME_DATA_BYTES) {
          this.channel.send({ type: 'stdin', data: toWireData(chunk.subarray(at, at + MAX_FRAME_DATA_BYTES)) });
        }
        callback();
      },
      final: (callback) => {
        if (!this.exited) this.channel.send({ type: 'stdin-end' });
        callback();
      },
    });
    this.stdout = new Readable({
      highWaterMark: STDOUT_HIGH_WATER_MARK,
      read: () => {
        if (!this.stdoutPaused) return;
        this.stdoutPaused = false;
        if (!this.exited) this.channel.send({ type: 'flow', state: 'resume' });
      },
    });

    const findings = inspectSpawnFrame(options.spawn, {
      secretValues: options.secretValues,
      mainPaths: options.mainPaths,
      nodePaths: options.nodePaths ?? [],
      ...(options.approvedCheckout ? { checkout: options.approvedCheckout } : {}),
    });
    if (findings.length > 0) {
      // Nothing was sent and nothing will be: close the channel now, fail once the SDK has its listeners on.
      const refused = new RemoteSpawnRefusedError(findings);
      // Nothing ran anywhere: this end is certain the CLI is not running, so the session is not held.
      this.confirmed = true;
      this.channel.close('refused before the spawn frame was sent');
      setImmediate(() => this.fail(refused.message));
      return;
    }

    this.channel.onFrame((frame) => this.onFrame(frame));
    this.channel.onClose((info) => {
      if (this.exited) return;
      // A channel that never opened delivered nothing — the spawn frame neither: nothing ran on the node, so the end is
      // certain and the session is not held (review round 1 of #1549). Any other close leaves it to the node.
      if (info.neverOpened === true) this.confirmed = true;
      // The SDK hands on only this message: a lost connection says so in the words the turn's retry reads.
      const closed = info.neverOpened
        ? 'the turn did not start on its node'
        : 'the remote channel closed before the CLI exited';
      this.fail(`${info.lost ? NODE_CONNECTION_LOST_TEXT : closed} (${info.reason})`);
    });
    this.channel.send({
      type: 'spawn',
      ...options.spawn,
      args: [...options.spawn.args],
      env: { ...options.spawn.env },
    });

    this.onAbort(options.signal, () => this.kill('SIGTERM'));
    this.onAbort(options.abort, () => {
      // Never opened: nothing has left, and the turn ends here. That is over in the step in which the spawn is written to
      // the connection: with a turn link at the node's first message, with a plain channel (an agent before 0.6.0) as
      // soon as the connection is there. From then on the node may have the spawn, so the stop goes behind it. While the
      // CLI has said nothing it goes now: the node does not start a CLI whose stop is there before it runs. One that has
      // is the SDK's to end, which gives it two seconds to finish by itself.
      if (this.channel.neverOpened === true || !this.heard) this.kill('SIGTERM');
    });
  }

  private onAbort(signal: AbortSignal | undefined, stop: () => void): void {
    if (!signal) return;
    const listener = () => {
      if (!this.exited) stop();
    };
    if (signal.aborted) {
      queueMicrotask(listener);
      return;
    }
    signal.addEventListener('abort', listener, { once: true });
    // A signal can outlive the process (one controller across spawns): do not keep the process alive through it.
    this.releaseSignals.push(() => signal.removeEventListener('abort', listener));
  }

  get exitCode(): number | null {
    return this.code;
  }

  get signalCode(): NodeJS.Signals | null {
    return this.signalName;
  }

  get killed(): boolean {
    return this.wasKilled;
  }

  /**
   * Whether the node reported the CLI's exit with its session confirmed empty (false: it ended here — channel lost,
   * silent, SIGKILL unanswered — or the node could not confirm its cleanup).
   */
  get exitConfirmed(): boolean {
    return this.confirmed;
  }

  kill(signal: NodeJS.Signals = 'SIGTERM'): boolean {
    if (this.exited || this.channel.isClosed) return false;
    if (signal !== 'SIGTERM' && signal !== 'SIGKILL' && signal !== 'SIGINT' && signal !== 'SIGHUP') return false;
    // Its spawn is still here, waiting for the node: it ends here, and nothing of it is sent. A kill put behind the spawn
    // would reach the node after it, and the CLI could have started in between (#1768).
    if (this.channel.neverOpened === true) {
      this.wasKilled = true;
      this.finish(null, signal, true);
      return true;
    }
    const sent = this.channel.send({ type: 'kill', signal });
    if (sent) this.wasKilled = true;
    if (sent && signal === 'SIGKILL' && !this.killDeadline) {
      // A node that does not answer a SIGKILL with the exit must not hold the next turn or a shutdown: give up on it.
      this.killDeadline = setTimeout(
        () => this.fail(`the node did not confirm the exit within ${this.killExitDeadlineMs} ms of SIGKILL`),
        this.killExitDeadlineMs,
      );
      this.killDeadline.unref?.();
    }
    return sent;
  }

  private onFrame(frame: Frame): void {
    if (this.exited) return;
    switch (frame.type) {
      case 'stdout':
        this.heard = true;
        if (!this.stdout.push(fromWireData(frame.data)) && !this.stdoutPaused) {
          this.stdoutPaused = true;
          this.channel.send({ type: 'flow', state: 'pause' });
        }
        if (this.stdout.readableLength > this.maxBufferedStdout) {
          this.fail(`the node kept sending stdout past ${this.maxBufferedStdout} buffered bytes despite the pause`);
        }
        return;
      case 'stderr': {
        this.heard = true;
        const text = this.stderrDecoder.write(fromWireData(frame.data));
        if (text) this.onStderr?.(text);
        return;
      }
      case 'error':
        this.emitErrorOnce(new Error(frame.message));
        return;
      case 'exit':
        // Confirmed only when the node says the CLI's whole session is gone (fail closed when it cannot tell).
        this.confirmed = frame.cleared === true;
        this.finish(frame.code, (frame.signal as NodeJS.Signals | null) ?? null);
        return;
      default:
        // spawn, stdin, stdin-end, kill and flow only flow the other way.
        this.fail(`protocol: the node sent a ${frame.type} frame`);
    }
  }

  private emitErrorOnce(error: Error): void {
    if (this.errored) return;
    this.errored = true;
    this.emit('error', error);
  }

  /** End the process without a status from the node: an error, then the exit, then the channel. */
  private fail(reason: string): void {
    if (this.exited) return;
    this.emitErrorOnce(new Error(reason));
    this.finish(null, null);
  }

  /** `later`: whoever made this process may not listen yet (a registry that drains kills it as it is tracked). */
  private finish(code: number | null, signal: NodeJS.Signals | null, later = false): void {
    if (this.exited) return;
    // Decided before the exit is emitted — the registry reads `exitConfirmed` on it: a channel that never opened
    // delivered nothing, the spawn neither, so nothing ran on the node (review round 2 of #1549: an unanswered SIGKILL
    // before the connection came). Any other end leaves it to the node.
    if (this.channel.neverOpened === true) this.confirmed = true;
    this.exited = true;
    for (const release of this.releaseSignals) release();
    if (this.killDeadline) clearTimeout(this.killDeadline);
    this.code = code;
    this.signalName = signal;
    const tail = this.stderrDecoder.end();
    if (tail) this.onStderr?.(tail);
    this.stdout.push(null);
    if (later) queueMicrotask(() => this.emit('exit', code, signal));
    else this.emit('exit', code, signal);
    this.channel.close('exited');
  }
}

export interface RemoteSpawnTarget {
  /** A new channel to the node for one process (may still be connecting), for the turn `turnId`. */
  readonly openChannel: (turnId: string) => FrameChannel;
  /** The Claude Code version this side's SDK pins; the node runs its own executable for it. */
  readonly cliVersion: string;
  /**
   * #1533 — the folder every spawn names, relative to the node's work root (it stands in for the SDK's `cwd`, so no node
   * path crosses). Absent: the SDK's (RN-1).
   */
  readonly cwd?: string;
  /** #1533 — the node profile every spawn asks for (plugin bundles by hash, uploads). Absent: none. */
  readonly profile?: SpawnProfile;
  /** RN-9 (#1540) — the card's chosen checkout every spawn names (node paths). Absent: the card's folder. */
  readonly checkout?: SpawnCheckout;
  /** RN-9 (review K6) — the checkout the placement approved (`{root, path}`), handed to the wire guard on its own. */
  readonly approvedCheckout?: { readonly root: string; readonly path: string };
  /**
   * The turn token for `turnId` (#1531), put on its spawn frame — issued once the frame passed the guard, before the
   * channel opens. Absent: the spawn frame carries none (RN-1).
   */
  readonly turnToken?: (turnId: string) => string;
  /**
   * RN-8 (#1539) — what the spawn of `turnId` says of the card's conversation mirror (`spawn.mirror`), given the CLI
   * arguments the SDK built — asked once the frame passed the guard, before the channel opens. Absent, or undefined:
   * the spawn carries none.
   */
  readonly mirror?: (turnId: string, args: readonly string[]) => SpawnMirror | undefined;
  /**
   * More main secret values and paths no spawn frame may carry, besides what the SDK's spawn env holds — the env a node
   * turn's options carry is already cut, so the credentials and paths it was cut from are named here (#1531).
   */
  readonly secretValues?: readonly string[];
  readonly mainPaths?: readonly string[];
  /** Review round 3 of #1564 — the node's own paths (its registered work root): never taken for main ones. */
  readonly nodePaths?: readonly string[];
  readonly killExitDeadlineMs?: number;
  readonly maxBufferedStdout?: number;
  /** The turn's own abort ({@link RemoteClaudeProcessOptions.abort}). */
  readonly abort?: AbortSignal;
}

/**
 * The factory the tracked spawner takes as its optional third argument (the remote factory): one channel and
 * one `RemoteClaudeProcess` per spawn. The command the SDK resolved (a path on this machine) is not sent; the args, the
 * working folder, the allowlisted env and (RN-4a) the turn token are.
 */
export function createRemoteProcessFactory(target: RemoteSpawnTarget): RemoteClaudeProcessFactory {
  return (options: SpawnOptions, onStderr?: (data: string) => void) => {
    const turnId = randomUUID();
    const frame = {
      cwd: target.cwd ?? options.cwd ?? '',
      args: options.args,
      env: wireEnv(options.env),
      cliVersion: target.cliVersion,
      turnId,
      ...(target.profile ? { profile: target.profile } : {}),
      ...(target.checkout ? { checkout: target.checkout } : {}),
    };
    const secretValues = [...secretValuesOf(options.env), ...(target.secretValues ?? [])];
    const mainPaths = [...mainPathsOf(options.env), ...(target.mainPaths ?? [])];
    const approvedCheckout = target.approvedCheckout;
    const findings = inspectSpawnFrame(frame, {
      secretValues,
      mainPaths,
      nodePaths: target.nodePaths ?? [],
      ...(approvedCheckout ? { checkout: approvedCheckout } : {}),
    });
    // Before any channel is opened: the SDK's spawn hook throwing fails the turn, and the node never hears of it.
    if (findings.length > 0) throw new RemoteSpawnRefusedError(findings);
    const turnToken = target.turnToken?.(turnId);
    const mirror = target.mirror?.(turnId, options.args);
    const withMirror = mirror === undefined ? frame : { ...frame, mirror };
    const spawn = turnToken === undefined ? withMirror : { ...withMirror, turnToken };
    return new RemoteClaudeProcess({
      channel: target.openChannel(turnId),
      spawn,
      secretValues,
      mainPaths,
      nodePaths: target.nodePaths ?? [],
      ...(approvedCheckout ? { approvedCheckout } : {}),
      signal: options.signal,
      ...(target.abort ? { abort: target.abort } : {}),
      onStderr,
      killExitDeadlineMs: target.killExitDeadlineMs,
      maxBufferedStdout: target.maxBufferedStdout,
    });
  };
}
