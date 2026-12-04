/**
 * RN-8 (#1539) — the node's half of a node card's conversation mirror: the session files the turn's CLI writes go to the
 * main side over the turn's own data connection (`ch: 'mirror'`), as they are written, so the main side keeps its own
 * copy of the card's conversation (cost, usage, redelivery, rewind and restore read it there).
 *
 * - Which session: the one the CLI itself announces — the `"session_id"` of its stream-json lines on stdout (a top-level
 *   key: an escaped one inside a message is not taken). At most {@link MIRROR_SESSIONS_MAX} per turn.
 * - Which files: in the CLI's config folder (`CLAUDE_CONFIG_DIR`, or `~/.claude` of its HOME), `projects/<project>/` —
 *   the session's transcript `<id>.jsonl`, and `<id>/subagents/<name>.jsonl` · `<name>.meta.json` (their transcripts
 *   and metadata). Regular files only, reached through real folders; never a link; nothing else of the disk.
 * - From where: the spawn's `mirror.held` says what the main side holds of each file. When the node's file still begins
 *   with exactly those bytes (size and SHA-256), the bytes after them go; otherwise `reset`, then from 0. A file that
 *   shrinks while the turn runs is sent again whole after a `reset`.
 * - Bounded: pieces of at most one frame of bytes, only while the connection's send backlog is under
 *   {@link MIRROR_BACKLOG_BYTES} (the CLI's stdout keeps its own bounds) and at most {@link MIRROR_ROUND_BYTES} per
 *   round, a file at most `MAX_MIRROR_FILE_BYTES`, a turn at most {@link MIRROR_TURN_BYTES}. Past a cap, or a file that
 *   cannot be read, the turn's mirror is `lost` — said once, and nothing is sealed.
 * - Sealed: once the CLI exited, the executor's `exit` (and its close) wait while the node sends what is left and then
 *   `seal` — every file of the turn's sessions with its size and SHA-256 as it is now — at most
 *   {@link MIRROR_FINISH_TIMEOUT_MS}; the main side calls its copy complete only when it holds exactly those bytes.
 *   The exit goes on afterwards whatever happened (a closed connection included): the turn's end is never held back.
 *
 * The node answers facts; the main side judges. A spawn without `mirror` (a main side before RN-8) gets none of this:
 * the channel goes through untouched.
 */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { FrameChannel } from '@soma/remote-node/channel';
import {
  type Frame,
  fromWireData,
  isMirrorFile,
  MAX_FRAME_DATA_BYTES,
  MAX_MIRROR_FILE_BYTES,
  MAX_MIRROR_FILES,
  type MirrorFileFacts,
  type MirrorFrame,
  type SpawnFrame,
  toWireData,
} from '@soma/remote-node/frames';

/** How often a running turn's session files are looked at again (ms). */
export const MIRROR_POLL_MS = 1_000;
/** Pieces are queued only while the connection's send backlog is under this (bytes). */
export const MIRROR_BACKLOG_BYTES = 1024 * 1024;
/** The most bytes one round queues. */
export const MIRROR_ROUND_BYTES = 1024 * 1024;
/** The most bytes one turn's mirror carries. */
export const MIRROR_TURN_BYTES = 1024 * 1024 * 1024;
/** How long the exit may wait for the last pieces and the seal (ms). */
export const MIRROR_FINISH_TIMEOUT_MS = 15_000;
/** The most sessions one turn mirrors. */
export const MIRROR_SESSIONS_MAX = 4;

const SESSION_ID = /"session_id":"([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})"/g;
/** Kept from the end of one stdout piece for a key split across two. */
const SNIFF_CARRY = 80;

/** The CLI's config folder on this node: its env's `CLAUDE_CONFIG_DIR` when absolute, else `~/.claude` of its HOME. */
export function cliConfigDir(env: Readonly<Record<string, string | undefined>>): string | undefined {
  const dir = env.CLAUDE_CONFIG_DIR;
  if (dir && path.isAbsolute(dir)) return dir;
  return env.HOME && path.isAbsolute(env.HOME) ? path.join(env.HOME, '.claude') : undefined;
}

export interface TurnMirrorOptions {
  /** The CLI's config folder ({@link cliConfigDir}); none: the mirror is lost. */
  readonly configDir: string | undefined;
  readonly pollMs?: number;
  readonly finishTimeoutMs?: number;
  readonly backlogBytes?: number;
  readonly roundBytes?: number;
  readonly turnBytes?: number;
  readonly log?: (line: string) => void;
}

class MirrorLost extends Error {}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms).unref?.());

/** A file opened for reading without following a link, checked to be a regular file. */
async function openRegular(file: string): Promise<fs.promises.FileHandle | undefined> {
  let handle: fs.promises.FileHandle;
  try {
    // Not through a link; never waiting on a FIFO (O_NONBLOCK — a regular file reads the same).
    handle = await fs.promises.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // Gone, or a link (`ELOOP` from O_NOFOLLOW): not a session file of this turn.
    if (code === 'ENOENT' || code === 'ELOOP' || code === 'EMLINK') return undefined;
    throw error;
  }
  const stat = await handle.stat();
  if (!stat.isFile()) {
    await handle.close();
    return undefined;
  }
  return handle;
}

/** The SHA-256 (hex) of the first `size` bytes of an open file, or undefined when it is shorter. */
async function hashPrefix(handle: fs.promises.FileHandle, size: number): Promise<string | undefined> {
  const hash = createHash('sha256');
  const buffer = Buffer.alloc(Math.min(Math.max(size, 1), 1024 * 1024));
  let at = 0;
  while (at < size) {
    const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, size - at), at);
    if (bytesRead === 0) return undefined;
    hash.update(buffer.subarray(0, bytesRead));
    at += bytesRead;
  }
  return hash.digest('hex');
}

async function isRealDir(dir: string): Promise<boolean> {
  try {
    const stat = await fs.promises.lstat(dir);
    return stat.isDirectory();
  } catch {
    return false;
  }
}

class TurnMirror {
  private readonly held = new Map<string, { size: number; sha256: string }>();
  private readonly sessions: string[] = [];
  /** Per file: how many of its bytes the main side has now (what was sent, in order). */
  private readonly sent = new Map<string, number>();
  private readonly projectDirs = new Map<string, string>();
  private carry = '';
  private streamed = 0;
  private lost: string | undefined;
  private stopped = false;
  private timer: ReturnType<typeof setInterval> | undefined;
  private running: Promise<void> = Promise.resolve();
  private queued = false;
  private readonly pollMs: number;
  private readonly backlogBytes: number;
  private readonly roundBytes: number;
  private readonly turnBytes: number;

  constructor(
    spawn: SpawnFrame,
    private readonly channel: FrameChannel,
    private readonly options: TurnMirrorOptions,
  ) {
    for (const facts of spawn.mirror?.held ?? []) this.held.set(facts.file, { size: facts.size, sha256: facts.sha256 });
    this.pollMs = options.pollMs ?? MIRROR_POLL_MS;
    this.backlogBytes = options.backlogBytes ?? MIRROR_BACKLOG_BYTES;
    this.roundBytes = options.roundBytes ?? MIRROR_ROUND_BYTES;
    this.turnBytes = options.turnBytes ?? MIRROR_TURN_BYTES;
    if (!options.configDir) this.lose('this node has no CLI config folder to mirror from');
  }

  /** A piece of the CLI's stdout (base64): the session ids it announces. */
  sniff(data: string): void {
    if (this.stopped || this.sessions.length >= MIRROR_SESSIONS_MAX) return;
    const text = this.carry + fromWireData(data).toString('latin1');
    this.carry = text.slice(-SNIFF_CARRY);
    for (const match of text.matchAll(SESSION_ID)) {
      // A key inside a JSON string is escaped (`\"session_id\"`): only the line's own key counts.
      if (match.index !== undefined && match.index > 0 && text[match.index - 1] === '\\') continue;
      const sid = match[1].toLowerCase();
      if (this.sessions.includes(sid) || this.sessions.length >= MIRROR_SESSIONS_MAX) continue;
      this.sessions.push(sid);
      this.kick();
    }
  }

  private kick(): void {
    if (this.stopped || this.lost) return;
    this.timer ??= setInterval(() => this.kick(), this.pollMs);
    this.timer.unref?.();
    // One round waits behind the one running, never more: a slow round is not followed by a pile of them.
    if (this.queued) return;
    this.queued = true;
    this.running = this.running
      .then(() => {
        this.queued = false;
        return this.round(false);
      })
      .catch((error) => this.fail(error));
  }

  private lose(reason: string): void {
    if (this.lost) return;
    this.lost = reason;
    this.options.log?.(`mirror lost: ${reason}`);
  }

  private fail(error: unknown): void {
    this.lose(
      error instanceof MirrorLost ? error.message : `a session file could not be read (${(error as Error)?.message})`,
    );
  }

  private send(frame: MirrorFrame): void {
    if (!this.channel.send(frame)) throw new MirrorLost('the turn’s connection closed');
  }

  private async projectDir(sid: string): Promise<string | undefined> {
    const known = this.projectDirs.get(sid);
    if (known) return known;
    const projects = path.join(this.options.configDir as string, 'projects');
    let entries: string[];
    try {
      entries = await fs.promises.readdir(projects);
    } catch {
      return undefined;
    }
    for (const entry of entries) {
      const dir = path.join(projects, entry);
      try {
        const stat = await fs.promises.lstat(path.join(dir, `${sid}.jsonl`));
        if (stat.isFile() && (await isRealDir(dir))) {
          this.projectDirs.set(sid, dir);
          return dir;
        }
      } catch {
        // not this project's session
      }
    }
    return undefined;
  }

  /** The session files of `sid` on disk now, relative to its project folder. */
  private async filesOf(sid: string): Promise<{ dir: string; files: string[] } | undefined> {
    const dir = await this.projectDir(sid);
    if (!dir) return undefined;
    const files = [`${sid}.jsonl`];
    const subagents = path.join(dir, sid, 'subagents');
    if ((await isRealDir(path.join(dir, sid))) && (await isRealDir(subagents))) {
      let names: string[] = [];
      try {
        names = (await fs.promises.readdir(subagents)).sort();
      } catch {
        names = [];
      }
      for (const name of names) {
        const file = `${sid}/subagents/${name}`;
        if (isMirrorFile(file)) files.push(file);
      }
    }
    return { dir, files };
  }

  /** Send what the main side lacks of `file` (at most `budget` bytes); the bytes queued. */
  private async stream(dir: string, file: string, budget: number, final: boolean): Promise<number> {
    const handle = await openRegular(path.join(dir, file));
    if (!handle) return 0;
    try {
      const { size } = await handle.stat();
      if (size > MAX_MIRROR_FILE_BYTES)
        throw new MirrorLost(`a session file is larger than ${MAX_MIRROR_FILE_BYTES} bytes`);
      let at = this.sent.get(file);
      if (at === undefined) {
        if (this.sent.size >= MAX_MIRROR_FILES)
          throw new MirrorLost(`the turn has more than ${MAX_MIRROR_FILES} session files`);
        const held = this.held.get(file);
        at = 0;
        if (held) {
          const same = size >= held.size && (await hashPrefix(handle, held.size)) === held.sha256;
          if (same) at = held.size;
          else this.send({ ch: 'mirror', type: 'reset', file });
        }
        this.sent.set(file, at);
      }
      if (size < at) {
        this.send({ ch: 'mirror', type: 'reset', file });
        at = 0;
        this.sent.set(file, 0);
      }
      let queued = 0;
      const buffer = Buffer.alloc(MAX_FRAME_DATA_BYTES);
      while (at < size && queued < budget) {
        if (this.stopped) return queued;
        if ((this.channel.bufferedAmount ?? 0) > this.backlogBytes) {
          if (!final) return queued;
          await sleep(20);
          continue;
        }
        const want = Math.min(MAX_FRAME_DATA_BYTES, size - at, budget - queued);
        const { bytesRead } = await handle.read(buffer, 0, want, at);
        if (bytesRead === 0) break;
        if (this.streamed + bytesRead > this.turnBytes) {
          throw new MirrorLost(`the turn's session files passed the cap of ${this.turnBytes} bytes`);
        }
        this.send({ ch: 'mirror', type: 'piece', file, offset: at, data: toWireData(buffer.subarray(0, bytesRead)) });
        at += bytesRead;
        queued += bytesRead;
        this.streamed += bytesRead;
        this.sent.set(file, at);
      }
      return queued;
    } finally {
      await handle.close();
    }
  }

  /** One look at every session's files: what is new goes, within the round's budget. */
  private async round(final: boolean): Promise<void> {
    if (this.stopped || this.lost || !this.options.configDir) return;
    let budget = final ? Number.POSITIVE_INFINITY : this.roundBytes;
    for (const sid of [...this.sessions]) {
      const found = await this.filesOf(sid);
      if (!found) continue;
      for (const file of found.files) {
        if (budget <= 0) return;
        budget -= await this.stream(found.dir, file, budget, final);
      }
    }
  }

  /** The facts of every session file as it is now, once the main side has all of each (undefined: not yet). */
  private async facts(): Promise<MirrorFileFacts[] | undefined> {
    const out: MirrorFileFacts[] = [];
    for (const sid of this.sessions) {
      const found = await this.filesOf(sid);
      if (!found) continue;
      for (const file of found.files) {
        const handle = await openRegular(path.join(found.dir, file));
        if (!handle) continue;
        try {
          const { size } = await handle.stat();
          if (this.sent.get(file) !== size) return undefined;
          const sha256 = await hashPrefix(handle, size);
          // Changed while it was read: look again.
          if (sha256 === undefined || (await handle.stat()).size !== size) return undefined;
          out.push({ file, size, sha256 });
        } finally {
          await handle.close();
        }
      }
    }
    return out.length > MAX_MIRROR_FILES ? undefined : out;
  }

  /** The CLI exited: send what is left, then the seal (or that the mirror was lost). Never rejects. */
  async finish(timeoutMs: number): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    const deadline = Date.now() + timeoutMs;
    const work = (async () => {
      await this.running;
      for (let attempt = 0; attempt < 5 && !this.lost && !this.stopped; attempt++) {
        await this.round(true);
        if (this.lost || this.stopped) break;
        const facts = await this.facts();
        if (facts) {
          this.send({ ch: 'mirror', type: 'seal', files: facts });
          return;
        }
      }
      if (!this.lost) {
        this.lose(
          this.stopped ? 'the turn’s connection closed' : 'the session files kept changing after the CLI exited',
        );
      }
    })().catch((error) => this.fail(error));
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), Math.max(0, deadline - Date.now()));
    });
    const outcome = await Promise.race([work.then(() => 'done' as const), timedOut]);
    if (timer) clearTimeout(timer);
    if (outcome === 'timeout') {
      this.lose(`the last pieces and the seal took longer than ${timeoutMs} ms`);
      this.stopped = true;
    }
    if (this.lost && !this.channel.isClosed) this.channel.send({ ch: 'mirror', type: 'lost', reason: this.lost });
    this.stopped = true;
  }

  /** The connection is gone: nothing more is read or sent. */
  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }
}

/**
 * The channel the executor gets: the same, with the turn's conversation mirrored when its spawn asks for it. The exit
 * (and the close after it) waits for the seal; every other frame goes through as it is.
 */
export function withTurnMirror(channel: FrameChannel, options: TurnMirrorOptions): FrameChannel {
  let mirror: TurnMirror | undefined;
  let exiting = false;
  let exitSent = false;
  let closeAfterExit: string | undefined;
  channel.onClose(() => mirror?.stop());
  const take = (frame: Frame) => {
    if (frame.type === 'spawn' && frame.mirror && !mirror) mirror = new TurnMirror(frame, channel, options);
  };
  return {
    send(frame) {
      if (!mirror) return channel.send(frame);
      if (frame.type === 'stdout') mirror.sniff(frame.data);
      if (frame.type !== 'exit') return channel.send(frame);
      if (exiting) return false;
      exiting = true;
      const current = mirror;
      void current.finish(options.finishTimeoutMs ?? MIRROR_FINISH_TIMEOUT_MS).then(() => {
        exitSent = true;
        // Handed over even on a closed connection: the agent keeps the turn's end on it.
        channel.send(frame);
        if (closeAfterExit !== undefined) channel.close(closeAfterExit);
      });
      return true;
    },
    onFrame(listener) {
      channel.onFrame((frame) => {
        take(frame);
        listener(frame);
      });
    },
    onClose: (listener) => channel.onClose(listener),
    close(reason) {
      if (exiting && !exitSent) {
        closeAfterExit = reason ?? 'closed';
        return;
      }
      channel.close(reason);
    },
    get isClosed() {
      return channel.isClosed;
    },
    get neverOpened() {
      return channel.neverOpened;
    },
    get bufferedAmount() {
      return channel.bufferedAmount;
    },
  };
}
