/**
 * RN-8 (#1539) — the node's half of a node card's conversation mirror: the session files the turn's CLI writes go to the
 * main side over the turn's own data connection (`ch: 'mirror'`), as they are written, so the main side keeps its own
 * copy of the card's conversation (cost, usage, redelivery, rewind and restore read it there).
 *
 * - Which session: the one the CLI itself names — the top-level `session_id` of its own `system` and `result` records
 *   on stdout, each line read as JSON (review R1 of #1627, N1: never a nested key a model or a tool wrote, never a
 *   record of another type) — and the sessions the main side holds (`mirror.held`), so they are sealed too even when
 *   the CLI forked away from them (N2). At most {@link MIRROR_SESSIONS_MAX} announced per turn.
 * - Which files: only in the card's own project folder — `projects/<name>` of the CLI's config folder
 *   (`CLAUDE_CONFIG_DIR`, or `~/.claude` of its HOME), `<name>` being the CLI's name for the card's folder (every
 *   character but a letter or a digit as `-`, cut to 200 and a hash past that) — the session's transcript `<id>.jsonl`,
 *   and `<id>/subagents/<name>.jsonl` · `<name>.meta.json`. Regular files only, never a link, nothing else of the disk;
 *   each folder on the way is held to what it was when first seen (its device and inode, before and after every open
 *   — N4): a folder swapped for a link loses the mirror.
 * - Read errors: only "not there" (`ENOENT`, `ENOTDIR`) means absent; any other error — a folder that cannot be
 *   listed, a link, a FIFO — loses the mirror (N2): a subset is never sealed.
 * - From where: the spawn's `mirror.held` says what the main side holds of each file. When the node's file still begins
 *   with exactly those bytes (size and SHA-256), the bytes after them go; otherwise `reset`, then from 0. A file that
 *   shrinks while the turn runs is sent again whole after a `reset`. A new empty file is announced with a piece of no
 *   bytes, so the main side has every file the seal names.
 * - Bounded: pieces of at most one frame of bytes, only while the connection's send backlog is under
 *   {@link MIRROR_BACKLOG_BYTES} (the CLI's stdout keeps its own bounds) and at most {@link MIRROR_ROUND_BYTES} per
 *   round, a file at most `MAX_MIRROR_FILE_BYTES`, a turn at most {@link MIRROR_TURN_BYTES}, a stdout line read for its
 *   session at most {@link MIRROR_LINE_BYTES}. Past a cap, or a file that cannot be read, the turn's mirror is `lost`
 *   — said once, and nothing is sealed.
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
  MIRROR_SESSION_ID_LENGTH,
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
/** The longest stdout line read for its session (the CLI's own `system` and `result` records are far smaller). */
export const MIRROR_LINE_BYTES = 4 * 1024 * 1024;
/** The CLI cuts a project folder's name to this many characters and adds a hash after it. */
const PROJECT_NAME_MAX = 200;

const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The CLI's config folder on this node: its env's `CLAUDE_CONFIG_DIR` when absolute, else `~/.claude` of its HOME. */
export function cliConfigDir(env: Readonly<Record<string, string | undefined>>): string | undefined {
  const dir = env.CLAUDE_CONFIG_DIR;
  if (dir && path.isAbsolute(dir)) return dir;
  return env.HOME && path.isAbsolute(env.HOME) ? path.join(env.HOME, '.claude') : undefined;
}

/** The CLI's name for a folder's project (`projects/<name>`), as its SDK computes it: the whole name, or its prefix. */
function projectNames(folder: string): { exact?: string; prefix?: string } {
  const name = folder.replace(/[^a-zA-Z0-9]/g, '-');
  return name.length <= PROJECT_NAME_MAX ? { exact: name } : { prefix: `${name.slice(0, PROJECT_NAME_MAX)}-` };
}

export interface TurnMirrorOptions {
  /** The CLI's config folder ({@link cliConfigDir}); none: the mirror is lost. */
  readonly configDir: string | undefined;
  /** This node's work root: a spawn's folder is relative to it (#1533). */
  readonly workRoot?: string;
  readonly pollMs?: number;
  readonly finishTimeoutMs?: number;
  readonly backlogBytes?: number;
  readonly turnBytes?: number;
  readonly log?: (line: string) => void;
}

class MirrorLost extends Error {}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms).unref?.());

/** "Not there" — the only errors that mean absent (N2); any other is a failure. */
function absent(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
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

class TurnMirror {
  private readonly held = new Map<string, { size: number; sha256: string }>();
  /** The sessions the CLI named as its own. */
  private readonly announced: string[] = [];
  /** The sessions the main side holds files of: sealed too. */
  private readonly heldSessions: string[];
  /** Per file: how many of its bytes the main side has now (what was sent, in order). */
  private readonly sent = new Map<string, number>();
  /** Each folder on the way to a session file, as it was when first seen (N4). */
  private readonly witness = new Map<string, { dev: number; ino: number }>();
  private project: string | undefined;
  private line: Buffer[] = [];
  private lineBytes = 0;
  private skippingLine = false;
  private streamed = 0;
  private lost: string | undefined;
  private stopped = false;
  private timer: ReturnType<typeof setInterval> | undefined;
  private running: Promise<void> = Promise.resolve();
  private queued = false;
  private readonly pollMs: number;
  private readonly backlogBytes: number;
  private readonly turnBytes: number;

  constructor(
    private readonly spawn: SpawnFrame,
    private readonly channel: FrameChannel,
    private readonly options: TurnMirrorOptions,
  ) {
    for (const facts of spawn.mirror?.held ?? []) this.held.set(facts.file, { size: facts.size, sha256: facts.sha256 });
    this.heldSessions = [
      ...new Set([...this.held.keys()].map((file) => file.slice(0, MIRROR_SESSION_ID_LENGTH).toLowerCase())),
    ];
    this.pollMs = options.pollMs ?? MIRROR_POLL_MS;
    this.backlogBytes = options.backlogBytes ?? MIRROR_BACKLOG_BYTES;
    this.turnBytes = options.turnBytes ?? MIRROR_TURN_BYTES;
    if (!options.configDir) this.lose('this node has no CLI config folder to mirror from');
    if (this.heldSessions.length > 0) this.kick();
  }

  /** Every session the turn mirrors and seals: those the CLI named, and those the main side holds. */
  private sessions(): string[] {
    return [...new Set([...this.announced, ...this.heldSessions])];
  }

  /** A piece of the CLI's stdout (base64): whole lines are read as JSON for the CLI's own session (N1). */
  sniff(data: string): void {
    if (this.stopped) return;
    let bytes = fromWireData(data);
    for (let cut = bytes.indexOf(0x0a); cut !== -1; cut = bytes.indexOf(0x0a)) {
      const tail = bytes.subarray(0, cut);
      if (!this.skippingLine && this.lineBytes + tail.length <= MIRROR_LINE_BYTES) {
        this.take(Buffer.concat([...this.line, tail]));
      }
      this.line = [];
      this.lineBytes = 0;
      this.skippingLine = false;
      bytes = bytes.subarray(cut + 1);
    }
    if (bytes.length === 0 || this.skippingLine) return;
    if (this.lineBytes + bytes.length > MIRROR_LINE_BYTES) {
      // Too long to be the CLI's own record: dropped up to its end.
      this.line = [];
      this.lineBytes = 0;
      this.skippingLine = true;
      return;
    }
    this.line.push(Buffer.from(bytes));
    this.lineBytes += bytes.length;
  }

  /** One stdout line: a `system` or `result` record names the CLI's session at its top level, and nothing else does. */
  private take(line: Buffer): void {
    if (this.announced.length >= MIRROR_SESSIONS_MAX || line[0] !== 0x7b) return;
    let record: { type?: unknown; session_id?: unknown };
    try {
      record = JSON.parse(line.toString('utf8'));
    } catch {
      return;
    }
    if (record === null || typeof record !== 'object' || (record.type !== 'system' && record.type !== 'result')) return;
    const sid = record.session_id;
    if (typeof sid !== 'string' || !SESSION_ID.test(sid)) return;
    const id = sid.toLowerCase();
    if (this.announced.includes(id)) return;
    this.announced.push(id);
    this.kick();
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
    if (this.stopped) throw new MirrorLost('the mirror stopped');
    if (!this.channel.send(frame)) throw new MirrorLost('the turn’s connection closed');
  }

  /**
   * A folder on the way to a session file, held to what it was when first seen: a real folder, the same device and
   * inode. False: not there (yet). A link, or another folder in its place: lost.
   */
  private async checkDir(dir: string): Promise<boolean> {
    let stat: fs.Stats;
    try {
      stat = await fs.promises.lstat(dir);
    } catch (error) {
      if (absent(error) && !this.witness.has(dir)) return false;
      if (absent(error)) throw new MirrorLost('a session folder went away while the turn mirrored it');
      throw error;
    }
    if (!stat.isDirectory()) throw new MirrorLost('a session folder is a link or not a folder');
    const seen = this.witness.get(dir);
    if (!seen) this.witness.set(dir, { dev: stat.dev, ino: stat.ino });
    else if (seen.dev !== stat.dev || seen.ino !== stat.ino) {
      throw new MirrorLost('a session folder was replaced while the turn mirrored it');
    }
    return true;
  }

  /** The card's own project folder (N1), once it is there; undefined before the CLI made it. */
  private async projectDir(): Promise<string | undefined> {
    if (this.project) return (await this.checkDir(this.project)) ? this.project : undefined;
    const projects = path.join(this.options.configDir as string, 'projects');
    const given = this.spawn.cwd;
    const folder = path.isAbsolute(given) || !this.options.workRoot ? given : path.join(this.options.workRoot, given);
    let real = folder;
    try {
      real = await fs.promises.realpath(folder);
    } catch (error) {
      if (!absent(error)) throw error;
    }
    for (const spelling of new Set([real, folder])) {
      const { exact, prefix } = projectNames(spelling);
      let candidates: string[] = [];
      if (exact) candidates = [exact];
      else {
        try {
          candidates = (await fs.promises.readdir(projects)).filter((entry) => prefix && entry.startsWith(prefix));
        } catch (error) {
          if (!absent(error)) throw error;
        }
        if (candidates.length > 1) throw new MirrorLost('more than one project folder answers to the card folder');
      }
      for (const name of candidates) {
        const dir = path.join(projects, name);
        if (await this.checkDir(dir)) {
          this.project = dir;
          return dir;
        }
      }
    }
    return undefined;
  }

  /** The session files of `sid` on disk now, relative to the card's project folder. */
  private async filesOf(sid: string): Promise<{ dir: string; files: string[] } | undefined> {
    const dir = await this.projectDir();
    if (!dir) return undefined;
    const files = [`${sid}.jsonl`];
    const sessionDir = path.join(dir, sid);
    const subagents = path.join(sessionDir, 'subagents');
    if ((await this.checkDir(sessionDir)) && (await this.checkDir(subagents))) {
      let names: string[] = [];
      try {
        names = (await fs.promises.readdir(subagents)).sort();
      } catch (error) {
        if (!absent(error)) throw new MirrorLost(`a subagent folder could not be listed (${(error as Error).message})`);
      }
      for (const name of names) {
        const file = `${sid}/subagents/${name}`;
        if (isMirrorFile(file)) files.push(file);
      }
    }
    return { dir, files };
  }

  /** The folders a session file sits in, from the project folder down. */
  private foldersOf(dir: string, file: string): string[] {
    const parts = file.split('/').slice(0, -1);
    return [dir, ...parts.map((_, i) => path.join(dir, ...parts.slice(0, i + 1)))];
  }

  /**
   * A session file opened for reading: not through a link, never waiting on a FIFO, a regular file, and in the folders
   * first seen (checked before and after the open — N4). Undefined: not there. Anything else: lost.
   */
  private async open(dir: string, file: string): Promise<fs.promises.FileHandle | undefined> {
    const folders = this.foldersOf(dir, file);
    for (const folder of folders) if (!(await this.checkDir(folder))) return undefined;
    const target = path.join(dir, file);
    let handle: fs.promises.FileHandle;
    try {
      handle = await fs.promises.open(
        target,
        fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
      );
    } catch (error) {
      if (absent(error)) return undefined;
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ELOOP' || code === 'EMLINK') throw new MirrorLost('a session file is a link');
      throw error;
    }
    try {
      const stat = await handle.stat();
      if (!stat.isFile()) throw new MirrorLost('a session file is not a regular file');
      for (const folder of folders) await this.checkDir(folder);
      const now = await fs.promises.lstat(target);
      if (now.dev !== stat.dev || now.ino !== stat.ino)
        throw new MirrorLost('a session file was replaced as it opened');
      return handle;
    } catch (error) {
      await handle.close();
      throw error;
    }
  }

  /** Send what the main side lacks of `file` (at most `budget` bytes); the bytes queued. */
  private async stream(dir: string, file: string, budget: number, final: boolean): Promise<number> {
    const handle = await this.open(dir, file);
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
        } else if (size === 0) {
          // A new empty file: announced, so the main side has every file the seal names.
          this.send({ ch: 'mirror', type: 'piece', file, offset: 0, data: '' });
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
    let budget = final ? Number.POSITIVE_INFINITY : MIRROR_ROUND_BYTES;
    for (const sid of this.sessions()) {
      const found = await this.filesOf(sid);
      if (!found) continue;
      for (const file of found.files) {
        if (budget <= 0) return;
        budget -= await this.stream(found.dir, file, budget, final);
      }
    }
  }

  /** The facts of every session file as it is now, once the main side has all of each (undefined: look again). */
  private async facts(): Promise<MirrorFileFacts[] | undefined> {
    const out: MirrorFileFacts[] = [];
    for (const sid of this.sessions()) {
      const found = await this.filesOf(sid);
      // Review R2 of #1627 (P1): a session's seal is its transcript and what goes with it — a session whose transcript
      // is not in the card's folder proves nothing (never a seal of its subagents alone).
      if (!found) throw new MirrorLost('a session’s transcript is not in the card’s folder on this node');
      for (const file of found.files) {
        const handle = await this.open(found.dir, file);
        if (!handle) {
          if (file === `${sid}.jsonl`) {
            throw new MirrorLost('a session’s transcript is not in the card’s folder on this node');
          }
          // Listed, then gone: look again (a file that keeps going and coming loses the mirror after the tries).
          return undefined;
        }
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
        if (facts && !this.lost && !this.stopped) {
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
    // RN-10b (review round 1 of #1679, G9) — while the turn link waits for its connection, what is queued is a replay
    // backlog for its window: the deadline does not run then (the window bounds it; past it the channel closes).
    let remaining = Math.max(0, deadline - Date.now());
    let last = Date.now();
    const timedOut = new Promise<'timeout'>((resolve) => {
      const tick = () => {
        const now = Date.now();
        if (this.channel.waiting !== true) remaining -= now - last;
        last = now;
        if (remaining <= 0) resolve('timeout');
        else timer = setTimeout(tick, Math.min(remaining, 100));
      };
      timer = setTimeout(tick, Math.min(remaining, 100));
    });
    const outcome = await Promise.race([work.then(() => 'done' as const), timedOut]);
    if (timer) clearTimeout(timer);
    if (outcome === 'timeout') this.lose(`the last pieces and the seal took longer than ${timeoutMs} ms`);
    this.stopped = true;
    if (this.lost && !this.channel.isClosed) this.channel.send({ ch: 'mirror', type: 'lost', reason: this.lost });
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
    get waiting() {
      return channel.waiting;
    },
  };
}
