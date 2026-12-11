/**
 * RN-8 (#1539) — the main side's copy of a node card's conversation. A node card's CLI keeps its session file on the
 * node (R17); the node streams the bytes it writes over the turn's data connection (`ch: 'mirror'`, the agent's
 * `turn-mirror.ts`) and this module keeps them, byte for byte, under `DATA_DIR/remote-nodes/mirror/<nodeId>/` laid
 * out like a CLI config folder — `projects/node/<id>.jsonl` and `projects/node/<id>/subagents/…` — so what reads a
 * transcript here (cost, usage, redelivery) reads it unchanged, given that folder. Each node has its own folder: a
 * node owner's stream (R20: they can shape their own card's record) never lands in another node's.
 *
 * Main never trusts a copy it cannot prove complete (R20, A50). A session is `complete` only when the turn that last
 * wrote it ended with the node's seal and the bytes here are exactly the sealed ones (size and SHA-256 of every file,
 * no file more or less, the session the turn resumed named in it). Otherwise it is `incomplete`, with the reason, and
 * nothing reads it:
 * - a turn running on it (`running` is written before the spawn goes out — a restart in the middle leaves it so);
 * - a turn that ended without a seal (the connection lost, a restart), or whose node said it lost the mirror;
 * - a piece out of order, past a cap, a seal that does not match, a session the seal does not name;
 * - a turn on it by an agent that does not mirror (before RN-8), a storage failure here.
 * The next mirrored turn of the session sends what is missing (the spawn says what is held here: the node goes on
 * from it, or starts again), and its seal proves it again.
 *
 * Review R1 of #1627:
 * - Claims (N1): a session is held by one turn at a time — the one that resumed it, or the first to send a piece of it.
 *   A turn never takes a session another live turn holds, and an older turn never one a newer turn holds (turns are
 *   numbered as they begin): its frames for it are dropped, the holder's copy is untouched.
 *   The order outlives the holder (R2 P2): the last admitted turn of each session is kept apart from it.
 * - Order (N3): a turn's claim of the session it resumes waits for the previous turn on it to settle, then cuts the copy
 *   back to the record and writes `running` — and only then says what is held (`ready`; the spawn goes out after it).
 *   R2 P5: all of it within `settleWaitMs`; otherwise `ready` rejects with the reason and the spawn fails — never a
 *   takeover. Every write, cut, clean-up and judgment of a session runs in one queue with its owner checked when it
 *   runs.
 * - Files (N4, R2 P3): written, cut, removed and read only through real folders below the node's mirror folder, each
 *   file opened without following a link; a link on the way breaks the session and nothing is done through it.
 * - Seals (R2 P1): a seal of a session must name its transcript, or it proves nothing and removes nothing.
 * - Proof (N5): read only when checked in this process — the record complete and every file it names here with its size
 *   and SHA-256 (streamed, once per record; the uuids of the transcript kept for the latest-point check), no other file
 *   — so a proof survives a restart only if the bytes do. `proven` answers from that check; `prove` makes it. The boot
 *   check (`warm`) stops at its budget, inside a file too, and keeps nothing of a check cut short (R2 P5).
 * - Failures (N7): no storage error leaves the module; the session is unproven instead.
 * - Bounds (N8): resets count against the file cap; hashing streams one file at a time; the latest-point check is a
 *   lookup in the uuids the check kept.
 *
 * Loaded only with both remote-node switches on (the daemon installs it at boot; `services.node-mirror.test.ts`).
 */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { atomicWriteJson } from '@soma/common/atomic-json';
import {
  fromWireData,
  isMirrorFile,
  MAX_MIRROR_FILE_BYTES,
  MAX_MIRROR_FILES,
  MIRROR_SESSION_ID_LENGTH,
  type MirrorFileFacts,
  type MirrorFrame,
  type SpawnMirror,
} from '@soma/remote-node/frames';
import { Logger } from '../logger';

const logger = new Logger('RemoteNodeMirror');

/** The most sessions one turn mirrors; more are never proven. */
export const MIRROR_TURN_MAX_SESSIONS = 4;
/** The most bytes one turn's mirror writes here. */
export const MIRROR_TURN_MAX_BYTES = MAX_MIRROR_FILE_BYTES;
/** How long a turn's claim waits for the previous turn on its session to settle (the node's seal takes ≤ 15 s). */
export const MIRROR_SETTLE_WAIT_MS = 20_000;
/** The one project folder name of a node's mirror (the readers scan `projects/*`). */
const PROJECT = 'node';
/** The most uuids of a transcript kept for the latest-point check (the newest ones). */
const MAX_KEPT_UUIDS = 200_000;
/** Bytes read at a time when a copy is hashed. */
const HASH_CHUNK_BYTES = 1024 * 1024;

const NODE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const UUID_FIELD = /"uuid":"([0-9a-fA-F-]{36})"/g;

/** The session a turn resumes in place, from the CLI arguments the SDK built — none when it forks it. */
export function resumedSessionOf(args: readonly string[]): string | undefined {
  if (args.includes('--fork-session')) return undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const value = arg.startsWith('--resume=')
      ? arg.slice('--resume='.length)
      : arg === '--resume'
        ? args[i + 1]
        : undefined;
    if (value !== undefined) return SESSION_ID.test(value) ? value.toLowerCase() : undefined;
  }
  return undefined;
}

export interface MirrorBinding {
  readonly nodeId: string;
  readonly sessionKey: string;
  readonly turnId: string;
}

/**
 * One proven file (N6): its proven size — a reader reads no byte past it — and `start`, which changes whenever the copy
 * was started again from its first byte (a reset, a file made anew): a reader drops what it read of an older start.
 */
export interface ProvenFile {
  readonly size: number;
  readonly start: string;
}

/** Whether a node's copy of a session may be read: complete (where, and each proven file), or why not. */
export type MirrorProof =
  | {
      readonly complete: true;
      readonly configDir: string;
      /** Each proven file, by its name relative to `projects/<project>/`. */
      readonly files: ReadonlyMap<string, ProvenFile>;
    }
  | { readonly complete: false; readonly reason: string };

/** One node turn's mirror: what the spawn says is held here, the turn's frames, and its end. */
export interface MirrorTurn {
  /** What the spawn carries. Its `held` is filled when {@link ready} resolves — the spawn goes out after that. */
  readonly spawn: SpawnMirror;
  /**
   * The session the turn resumes is this turn's (the previous turn on it settled), `running` on disk. Rejects — with
   * the reason — when that cannot be made within `settleWaitMs` (review R2 of #1627, P5): the spawn then fails.
   */
  readonly ready: Promise<void>;
  onFrame(frame: MirrorFrame): void;
  /**
   * The turn's connection ended (its `exit`, or a close): judge each session it holds. Once; never rejects.
   * `neverRan`: the connection never opened — the spawn reached no node, so nothing changed there: each session keeps
   * what it was before this turn.
   */
  end(options?: { readonly neverRan?: boolean }): Promise<void>;
}

export interface ConversationMirror {
  /**
   * At a node turn's spawn (synchronous): the turn's mirror, its claim of the session it resumes made in order
   * (`ready`). `mirrors` false (the node's agent does not mirror): that session is `incomplete` instead, and no turn is
   * returned — the spawn carries no `mirror`.
   */
  begin(
    binding: MirrorBinding,
    args: readonly string[],
    options: { readonly mirrors: boolean },
  ): MirrorTurn | undefined;
  /**
   * Whether `nodeId`'s copy of session `sessionId` is proven — from the check of its record made in this process (none
   * yet: not proven, and the check starts). `holds`: an entry (uuid) the copy must have — the card's latest point; a
   * copy without it is behind the card (turns ran that the mirror never saw) and is not proven.
   */
  proven(nodeId: string, sessionId: string, holds?: string): MirrorProof;
  /** {@link proven}, once the check of the record is made (streamed, once per record). */
  prove(nodeId: string, sessionId: string, holds?: string): Promise<MirrorProof>;
  /** Check the records judged complete since `sinceMs` ago (the daemon's boot, before anything reads), within `budgetMs`. */
  warm(options?: { readonly sinceMs?: number; readonly budgetMs?: number }): Promise<void>;
  /** Heard after a turn judged a session, or a check of a record finished (complete or not). */
  onSettled(listener: (nodeId: string, sessionId: string, complete: boolean) => void): void;
}

type State = 'running' | 'complete' | 'incomplete';

interface SessionRecord {
  readonly version: 1;
  readonly sessionId: string;
  readonly state: State;
  readonly reason?: string;
  readonly turnId?: string;
  readonly at: string;
  /** This side's copies, as they are on disk. */
  readonly files: readonly MirrorFileFacts[];
  /** Per file: the start it was last written from its first byte under ({@link ProvenFile.start}). */
  readonly starts?: Readonly<Record<string, string>>;
}

function isFacts(value: unknown, sessionId: string): value is MirrorFileFacts {
  const f = value as MirrorFileFacts;
  return (
    typeof f === 'object' &&
    f !== null &&
    typeof f.file === 'string' &&
    isMirrorFile(f.file) &&
    f.file.slice(0, MIRROR_SESSION_ID_LENGTH).toLowerCase() === sessionId &&
    Number.isSafeInteger(f.size) &&
    f.size >= 0 &&
    typeof f.sha256 === 'string' &&
    SHA256_HEX.test(f.sha256)
  );
}

function parseRecord(text: string, sessionId: string): SessionRecord | undefined {
  const r = JSON.parse(text) as SessionRecord;
  if (
    r?.version !== 1 ||
    r.sessionId !== sessionId ||
    typeof r.at !== 'string' ||
    !['running', 'complete', 'incomplete'].includes(r.state) ||
    !Array.isArray(r.files) ||
    !r.files.every((f) => isFacts(f, sessionId)) ||
    (r.starts !== undefined &&
      (typeof r.starts !== 'object' ||
        r.starts === null ||
        !Object.entries(r.starts).every(([name, start]) => isMirrorFile(name) && typeof start === 'string')))
  ) {
    return undefined;
  }
  return r;
}

/** Open flags: a copy is never reached through a link at its own name (N4). */
const WRITE_FRESH = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_NOFOLLOW;
const WRITE_APPEND = fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_NOFOLLOW;
const READ = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;

/** A copy's size and SHA-256, streamed — and, for a transcript, the uuids it holds (the newest kept). */
/** The check ran out of its time (P5): nothing of it is kept. */
const OUT_OF_TIME = Symbol('out of time');

async function factsOf(
  file: string,
  name: string,
  uuids?: Set<string>,
  bounds: { readonly chunkBytes?: number; readonly until?: () => boolean } = {},
): Promise<MirrorFileFacts | undefined | typeof OUT_OF_TIME> {
  let handle: fs.promises.FileHandle;
  try {
    handle = await fs.promises.open(file, READ);
  } catch {
    return undefined;
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) return undefined;
    const hash = createHash('sha256');
    const buffer = Buffer.alloc(bounds.chunkBytes ?? HASH_CHUNK_BYTES);
    let size = 0;
    let carry = '';
    for (;;) {
      // Review R2 of #1627 (P5) — a bounded check stops between two reads when its time is out.
      if (bounds.until?.()) return OUT_OF_TIME;
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, size);
      if (bytesRead === 0) break;
      const chunk = buffer.subarray(0, bytesRead);
      hash.update(chunk);
      size += bytesRead;
      if (uuids) {
        const text = carry + chunk.toString('latin1');
        for (const match of text.matchAll(UUID_FIELD)) {
          const id = match[1].toLowerCase();
          uuids.delete(id);
          uuids.add(id);
          if (uuids.size > MAX_KEPT_UUIDS) uuids.delete(uuids.values().next().value as string);
        }
        carry = text.slice(-50);
      }
    }
    return { file: name, size, sha256: hash.digest('hex') };
  } catch {
    return undefined;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms).unref?.());

/** A turn as the claims see it. */
interface Holder {
  readonly seq: number;
  /** Still able to write (not yet judged). */
  live: boolean;
}

/** What the check of a record found (N5). */
interface Check {
  readonly at: string;
  readonly ok: boolean;
  readonly reason?: string;
  readonly files: ReadonlyMap<string, ProvenFile>;
  readonly uuids: ReadonlySet<string>;
}

export function createConversationMirror(options: {
  readonly dataDir: string;
  /** Default {@link MIRROR_SETTLE_WAIT_MS}: the longest a resumed claim waits before its spawn fails (P5). */
  readonly settleWaitMs?: number;
  /** Bytes read at a time when a copy is hashed (default 1 MiB). */
  readonly hashChunkBytes?: number;
  readonly now?: () => number;
}): ConversationMirror {
  const root = path.join(options.dataDir, 'remote-nodes', 'mirror');
  const settleWaitMs = options.settleWaitMs ?? MIRROR_SETTLE_WAIT_MS;
  const now = options.now ?? Date.now;
  const configDirOf = (nodeId: string) => path.join(root, nodeId);
  const sessionsDirOf = (nodeId: string) => path.join(configDirOf(nodeId), 'sessions');
  const key = (nodeId: string, sid: string) => `${nodeId}\u0000${sid}`;
  let turnSeq = 0;
  let writeSeq = 0;
  /** Sessions whose record could not be written in this process: not proven here, whatever the disk says (N7). */
  const poisoned = new Set<string>();
  /** Which turn holds each (node, session) now. */
  const holders = new Map<string, Holder>();
  /**
   * Review R2 of #1627 (P2) — the last turn admitted to each (node, session), apart from who holds it now: a holder
   * goes when its turn is judged, but an older turn stays older — its late first piece is refused after the newer turn
   * ended too. (One number per session this process saw; it goes with the process.)
   */
  const admitted = new Map<string, number>();
  const admit = (k: string, seq: number) => admitted.set(k, Math.max(admitted.get(k) ?? 0, seq));
  const newerAdmitted = (k: string, seq: number) => (admitted.get(k) ?? 0) > seq;
  /** Each (node, session)'s last claiming turn, settled (its judgment done) — the next claim waits for it. */
  const settledOf = new Map<string, Promise<void>>();
  /** One queue per (node, session): every write, cut, clean-up and judgment in order. */
  const queues = new Map<string, Promise<void>>();
  /** The checks of records made in this process, and those running. */
  const checks = new Map<string, Check>();
  const checking = new Map<string, Promise<Check | undefined>>();
  const listeners: Array<(nodeId: string, sessionId: string, complete: boolean) => void> = [];

  const read = (nodeId: string, sid: string): SessionRecord | undefined => {
    let text: string;
    try {
      // Through real folders only (review R3 of #1627): a record behind a link is no record.
      const dir = realFolder(nodeId, ['sessions']);
      if (!dir) return undefined;
      const fd = fs.openSync(path.join(dir, `${sid}.json`), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      try {
        text = fs.readFileSync(fd, 'utf8');
      } finally {
        fs.closeSync(fd);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        logger.warn('A node mirror record could not be read — not proven', {
          nodeId,
          code: (error as NodeJS.ErrnoException).code,
        });
      }
      return undefined;
    }
    try {
      const record = parseRecord(text, sid);
      if (!record) logger.warn('A node mirror record is damaged — not proven', { nodeId });
      return record;
    } catch {
      logger.warn('A node mirror record is not JSON — not proven', { nodeId });
      return undefined;
    }
  };

  /** Write a record; false when it could not be (N7 — the caller treats the session as unproven, nothing throws). */
  const write = (nodeId: string, sid: string, record: Omit<SessionRecord, 'version' | 'sessionId' | 'at'>): boolean => {
    try {
      const file = path.join(ensureDirs(nodeId, ['sessions']), `${sid}.json`);
      // Review R4 of #1627 — a record that is not a plain file (a link) is removed first, so the backup step never
      // reads through it; the record is then written anew.
      try {
        if (!fs.lstatSync(file).isFile()) fs.unlinkSync(file);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      atomicWriteJson(file, {
        version: 1,
        sessionId: sid,
        at: `${new Date(now()).toISOString()}#${++writeSeq}`,
        ...record,
      });
      poisoned.delete(key(nodeId, sid));
      return true;
    } catch (error) {
      logger.error('A node mirror record could not be written — the session is not proven', {
        nodeId,
        error: (error as Error)?.message,
      });
      poisoned.add(key(nodeId, sid));
      checks.delete(key(nodeId, sid));
      // A record that says more than is true must not stay: without one the session is unknown (not proven). Removed
      // only through real folders (review R3 of #1627): a folder that failed the check is never followed to clean up.
      removeRecord(nodeId, sid);
      return false;
    }
  };

  const enqueue = (k: string, work: () => Promise<void>): Promise<void> => {
    const next = (queues.get(k) ?? Promise.resolve()).then(work, work);
    const done = next.catch(() => undefined);
    queues.set(k, done);
    void done.then(() => {
      if (queues.get(k) === done) queues.delete(k);
    });
    return next;
  };

  /**
   * The folders from the node's mirror folder down to `parts` exist and are real folders, not links (N4) — made when
   * missing. Throws otherwise.
   */
  const ensureDirs = (nodeId: string, parts: readonly string[]): string => {
    // Review R3/R4 of #1627 — every folder from the data folder down is checked before the next one is made: the
    // folders this module makes above the node's (`remote-nodes`, `mirror`) too, so nothing is made beyond a link.
    fs.mkdirSync(options.dataDir, { recursive: true });
    let dir = options.dataDir;
    for (const part of ['remote-nodes', 'mirror', nodeId, ...parts]) {
      dir = path.join(dir, part);
      try {
        fs.mkdirSync(dir, { mode: 0o700 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
      if (!fs.lstatSync(dir).isDirectory()) throw new Error('a mirror folder on the way is not a folder');
    }
    return dir;
  };

  /** The folder a copy goes in, checked (N4). */
  const copyFolder = (nodeId: string, file: string): string =>
    ensureDirs(nodeId, ['projects', PROJECT, ...file.split('/').slice(0, -1)]);

  /**
   * Review R2 of #1627 (P3) — the folder of `parts` below the node's mirror folder, every folder on the way a real
   * folder (never through a link), for reading, cutting and removing copies as writing does (N4). Undefined: one is not
   * there. Throws: one is a link or not a folder.
   */
  const realFolder = (nodeId: string, parts: readonly string[]): string | undefined => {
    try {
      if (!fs.lstatSync(path.dirname(root)).isDirectory()) throw new Error('the mirror root is a link or not a folder');
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
      throw error;
    }
    let dir = root;
    for (const part of ['', nodeId, ...parts]) {
      if (part) dir = path.join(dir, part);
      let stat: fs.Stats;
      try {
        stat = fs.lstatSync(dir);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
        throw error;
      }
      if (!stat.isDirectory()) throw new Error('a mirror folder on the way is a link or not a folder');
    }
    return dir;
  };

  /** A session's record removed through real folders only (review R3 of #1627); a folder that fails is left alone. */
  const removeRecord = (nodeId: string, sid: string): void => {
    try {
      const dir = realFolder(nodeId, ['sessions']);
      if (dir) fs.rmSync(path.join(dir, `${sid}.json`), { force: true });
    } catch {
      // A link or a folder that cannot be read on the way: nothing is removed through it.
    }
  };

  /** Where a copy is, reached through real folders only (P3); undefined when its folder is not there. */
  const copyPath = (nodeId: string, file: string): string | undefined => {
    const folder = realFolder(nodeId, ['projects', PROJECT, ...file.split('/').slice(0, -1)]);
    return folder ? path.join(folder, path.basename(file)) : undefined;
  };

  /** Remove a copy reached through real folders only (a link at its own name is removed as the link). */
  const removeCopy = async (nodeId: string, file: string): Promise<void> => {
    const at = copyPath(nodeId, file);
    if (at) await fs.promises.rm(at, { force: true });
  };

  /**
   * The files this side holds of `sid` on disk now (names relative to the project folder), through real folders only
   * (P3 — a folder on the way that is a link throws).
   */
  const heldFiles = async (nodeId: string, sid: string): Promise<string[]> => {
    const out: string[] = [];
    const dir = realFolder(nodeId, ['projects', PROJECT]);
    if (!dir) return out;
    try {
      if ((await fs.promises.lstat(path.join(dir, `${sid}.jsonl`))).isFile()) out.push(`${sid}.jsonl`);
    } catch {
      // none
    }
    const subagents = realFolder(nodeId, ['projects', PROJECT, sid, 'subagents']);
    if (subagents) {
      for (const name of (await fs.promises.readdir(subagents)).sort()) {
        const file = `${sid}/subagents/${name}`;
        if (isMirrorFile(file)) out.push(file);
      }
    }
    return out;
  };

  /**
   * Every copy of `sid` cut back to what the record says is held; a copy shorter than that, or not there, dropped —
   * reached through real folders only (P3: a folder on the way that is a link throws, and nothing is cut or removed).
   */
  const settleToRecord = async (nodeId: string, record: SessionRecord | undefined): Promise<MirrorFileFacts[]> => {
    const kept: MirrorFileFacts[] = [];
    for (const facts of record?.files ?? []) {
      const file = copyPath(nodeId, facts.file);
      if (!file) continue;
      try {
        const stat = await fs.promises.lstat(file);
        if (!stat.isFile() || stat.size < facts.size) {
          await fs.promises.rm(file, { force: true });
          continue;
        }
        if (stat.size > facts.size) {
          const handle = await fs.promises.open(file, fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW);
          try {
            await handle.truncate(facts.size);
          } finally {
            await handle.close();
          }
        }
        kept.push(facts);
      } catch {
        // not there, or not reachable as a file: not held
      }
    }
    return kept;
  };

  const emit = (nodeId: string, sid: string, complete: boolean) => {
    for (const listener of listeners) {
      try {
        listener(nodeId, sid, complete);
      } catch (error) {
        logger.warn('A node mirror listener failed', { error: (error as Error)?.message });
      }
    }
  };

  /** Check a complete record against the copy (N5): every file it names, size and SHA-256, and no other. */
  const check = (nodeId: string, sid: string, until?: () => boolean): Promise<Check | undefined> => {
    const k = key(nodeId, sid);
    const running = checking.get(k);
    if (running) return running;
    const bounds = { chunkBytes: options.hashChunkBytes ?? HASH_CHUNK_BYTES, ...(until ? { until } : {}) };
    const task = enqueue(k, async () => undefined)
      .catch(() => undefined)
      .then(async (): Promise<Check | undefined> => {
        const record = read(nodeId, sid);
        if (!record || record.state !== 'complete') return undefined;
        const cached = checks.get(k);
        if (cached?.at === record.at) return cached;
        const uuids = new Set<string>();
        const files = new Map<string, ProvenFile>();
        let reason: string | undefined;
        try {
          for (const facts of record.files) {
            // P3 — read through real folders only.
            const at = copyPath(nodeId, facts.file);
            const mine = at
              ? await factsOf(
                  at,
                  facts.file,
                  facts.file.endsWith('.jsonl') && !facts.file.includes('/') ? uuids : undefined,
                  bounds,
                )
              : undefined;
            // Out of time: nothing of this check is kept — the record stays unchecked (not proven) here.
            if (mine === OUT_OF_TIME) return undefined;
            if (!mine || mine.size !== facts.size || mine.sha256 !== facts.sha256) {
              reason = 'the copy on this host is not what was sealed (changed or gone since)';
              break;
            }
            files.set(facts.file, { size: facts.size, start: record.starts?.[facts.file] ?? record.at });
          }
          if (!reason) {
            const extra = (await heldFiles(nodeId, sid)).filter((name) => !files.has(name));
            if (extra.length > 0) reason = 'the copy on this host holds a file that was not sealed';
          }
        } catch {
          reason = 'a folder of the copy on this host is a link or cannot be read';
        }
        const result: Check = { at: record.at, ok: !reason, ...(reason ? { reason } : {}), files, uuids };
        if (read(nodeId, sid)?.at === record.at) checks.set(k, result);
        return result;
      })
      .finally(() => {
        if (checking.get(k) === task) checking.delete(k);
      });
    checking.set(k, task);
    return task;
  };

  /** The answer for a record and its check, if both are there. */
  const answer = (
    nodeId: string,
    sid: string,
    holds: string | undefined,
    record: SessionRecord | undefined,
    result: Check | undefined,
  ): MirrorProof => {
    if (poisoned.has(key(nodeId, sid))) {
      return { complete: false, reason: 'its record could not be written on this host' };
    }
    if (!record) return { complete: false, reason: 'the main host holds no mirror of this conversation' };
    if (record.state === 'incomplete') return { complete: false, reason: record.reason ?? 'incomplete' };
    const holder = holders.get(key(nodeId, sid));
    if (holder?.live) return { complete: false, reason: 'a turn of this card is running' };
    if (record.state === 'running') {
      return {
        complete: false,
        reason: 'the turn that last wrote it never ended here (a restart or a lost connection)',
      };
    }
    if (!result || result.at !== record.at) return { complete: false, reason: 'the copy is not checked yet' };
    if (!result.ok) return { complete: false, reason: result.reason ?? 'the copy is not what was sealed' };
    if (holds !== undefined && !result.uuids.has(holds.toLowerCase())) {
      return { complete: false, reason: 'the mirror does not hold the card’s latest point (it is behind)' };
    }
    return { complete: true, configDir: configDirOf(nodeId), files: result.files };
  };

  const validIds = (nodeId: string, sessionId: string) => NODE_ID.test(nodeId) && SESSION_ID.test(sessionId);

  return {
    begin(binding, args, beginOptions) {
      const { nodeId } = binding;
      if (!NODE_ID.test(nodeId)) return undefined;
      const me: Holder = { seq: ++turnSeq, live: true };
      const resumed = resumedSessionOf(args);
      if (!beginOptions.mirrors) {
        // The CLI writes the session there and nothing comes here: what this side holds is behind from now on.
        if (resumed) {
          const k = key(nodeId, resumed);
          holders.set(k, { seq: me.seq, live: false });
          admit(k, me.seq);
          checks.delete(k);
          const before = read(nodeId, resumed);
          write(nodeId, resumed, {
            state: 'incomplete',
            reason: 'the node’s agent does not mirror the conversation (update the agent)',
            turnId: binding.turnId,
            files: before?.files ?? [],
            ...(before?.starts ? { starts: before.starts } : {}),
          });
        }
        return undefined;
      }
      /** Per session this turn holds: what it was before, whether the turn wrote it, why it broke. */
      const sessions = new Map<
        string,
        { before: SessionRecord | undefined; beforeCheck?: Check; wrote: boolean; broken?: string }
      >();
      /** Sessions refused to this turn (another turn holds them): their frames are dropped. */
      const refused = new Set<string>();
      const spawn: { held: MirrorFileFacts[] } = { held: [] };
      /** The next offset of each file this side expects. */
      const expected = new Map<string, number>();
      /** Files this turn wrote from their first byte (a reset, a file new here): a new start for the readers (N6). */
      const restarted = new Set<string>();
      let bytes = 0;
      let seal: readonly MirrorFileFacts[] | undefined;
      let lost: string | undefined;
      let ended = false;
      let endPromise: Promise<void> | undefined;
      let settle: () => void = () => undefined;
      const settled = new Promise<void>((resolve) => {
        settle = resolve;
      });
      const holds = (sid: string) => holders.get(key(nodeId, sid)) === me;

      const breakSession = (sid: string, reason: string) => {
        const state = sessions.get(sid);
        if (state && !state.broken) {
          state.broken = reason;
          logger.warn('A node card’s mirror broke', { nodeId, sessionKey: binding.sessionKey, reason });
        }
      };

      /** Take `sid` for this turn, written `running` before anything else of it (in its queue). */
      const claim = (sid: string, prior: SessionRecord | undefined, files: readonly MirrorFileFacts[]) => {
        const k = key(nodeId, sid);
        const beforeCheck = checks.get(k);
        holders.set(k, me);
        admit(k, me.seq);
        checks.delete(k);
        settledOf.set(k, settled);
        sessions.set(sid, { before: prior, ...(beforeCheck ? { beforeCheck } : {}), wrote: false });
        if (
          !write(nodeId, sid, {
            state: 'running',
            turnId: binding.turnId,
            files,
            ...(prior?.starts ? { starts: prior.starts } : {}),
          })
        ) {
          breakSession(sid, 'its record could not be written');
        }
      };

      // N3 — the resumed session: after the previous turn on it settled (bounded), in its queue.
      // N3 — the resumed session: after the previous turn on it settled, in its queue. Review R2 of #1627 (P5): within
      // `settleWaitMs` in all — the previous turn's judgment or the session's queue still busy then, the claim is not
      // made and `ready` rejects with the reason (the spawn fails; nothing is taken over).
      const deadline = now() + settleWaitMs;
      const remaining = () => Math.max(0, deadline - now());
      let abandoned = false;
      const ready = (async () => {
        if (!resumed) return;
        const k = key(nodeId, resumed);
        const previous = settledOf.get(k);
        settledOf.set(k, settled);
        const fail = (reason: string): never => {
          abandoned = true;
          refused.add(resumed);
          // The next turn waits for the one before this one, not for this one that never claimed.
          if (settledOf.get(k) === settled) {
            if (previous) settledOf.set(k, previous);
            else settledOf.delete(k);
          }
          settle();
          throw new Error(`${reason} — the turn was not started; send it again`);
        };
        if (previous) {
          const done = await Promise.race([previous.then(() => true), sleep(remaining()).then(() => false)]);
          if (!done) fail('the previous turn on this conversation is still being judged by its mirror');
        }
        let busy = false;
        const claimed = enqueue(k, async () => {
          if (abandoned) return;
          const current = holders.get(k);
          if ((current && current !== me && current.seq > me.seq) || newerAdmitted(k, me.seq)) {
            refused.add(resumed);
            return;
          }
          if (current && current !== me && current.live) {
            busy = true;
            return;
          }
          const before = read(nodeId, resumed);
          let files: MirrorFileFacts[] = [];
          try {
            files = await settleToRecord(nodeId, before);
          } catch (error) {
            logger.warn('A node mirror copy could not be cut to its record', {
              nodeId,
              error: (error as Error)?.message,
            });
          }
          if (abandoned) return;
          claim(resumed, before, files);
          for (const facts of files) expected.set(facts.file, facts.size);
          spawn.held.push(...files);
        });
        const finished = await Promise.race([claimed.then(() => true), sleep(remaining()).then(() => false)]);
        if (!finished) fail('the conversation mirror is busy with this session');
        if (busy) fail('the previous turn on this conversation is still being judged by its mirror');
      })();
      // Rejections are read by the spawn (node-turns); none is left unhandled when nothing waits for it.
      ready.catch(() => undefined);

      /** The session of a frame's file, claimed for this turn when nobody newer or live holds it (N1). */
      const sessionOf = (file: string): string | undefined => {
        const sid = file.slice(0, MIRROR_SESSION_ID_LENGTH).toLowerCase();
        if (refused.has(sid)) return undefined;
        if (sessions.has(sid)) return holds(sid) ? sid : undefined;
        const k = key(nodeId, sid);
        const current = holders.get(k);
        if (
          sid === resumed ||
          (current && current !== me && (current.live || current.seq > me.seq)) ||
          newerAdmitted(k, me.seq)
        ) {
          // The resumed one is claimed in order (`ready`); another turn's — live, or newer — is not this turn's.
          if (sid !== resumed) refused.add(sid);
          return undefined;
        }
        if (sessions.size >= MIRROR_TURN_MAX_SESSIONS) {
          refused.add(sid);
          return undefined;
        }
        const prior = read(nodeId, sid);
        claim(sid, prior, []);
        // What this side held of it is not what the node streams from (0): those copies go, in order.
        void enqueue(k, async () => {
          if (!holds(sid)) return;
          for (const old of prior?.files ?? []) await removeCopy(nodeId, old.file);
        }).catch((error) => breakSession(sid, `an old copy could not be removed (${(error as Error)?.message})`));
        return sid;
      };

      const onFrame = (frame: MirrorFrame) => {
        if (ended) return;
        if (frame.type === 'seal') {
          if (seal) lost ??= 'the node sealed twice';
          seal ??= frame.files;
          return;
        }
        if (frame.type === 'lost') {
          lost ??= frame.reason;
          return;
        }
        const sid = sessionOf(frame.file);
        if (!sid) return;
        const state = sessions.get(sid);
        if (!state || state.broken) return;
        const k = key(nodeId, sid);
        // N8 — every file this turn names counts against the cap, a reset's as a piece's, before anything is opened.
        if (!expected.has(frame.file) && expected.size >= MAX_MIRROR_FILES) {
          return breakSession(sid, `the turn mirrored more than ${MAX_MIRROR_FILES} files`);
        }
        state.wrote = true;
        if (frame.type === 'reset') {
          expected.set(frame.file, 0);
          restarted.add(frame.file);
          void enqueue(k, async () => {
            if (!holds(sid) || state.broken) return;
            const handle = await fs.promises.open(
              path.join(copyFolder(nodeId, frame.file), path.basename(frame.file)),
              WRITE_FRESH,
              0o600,
            );
            await handle.close();
          }).catch((error) => breakSession(sid, `a copy could not be cut (${(error as Error)?.message})`));
          return;
        }
        const data = fromWireData(frame.data);
        const at = expected.get(frame.file) ?? 0;
        if (frame.offset !== at) return breakSession(sid, `a piece came at ${frame.offset}, not ${at}`);
        if (bytes + data.length > MIRROR_TURN_MAX_BYTES) {
          return breakSession(sid, `the turn mirrored more than ${MIRROR_TURN_MAX_BYTES} bytes`);
        }
        bytes += data.length;
        const fresh = !expected.has(frame.file) || at === 0;
        if (fresh) restarted.add(frame.file);
        expected.set(frame.file, at + data.length);
        void enqueue(k, async () => {
          // A later turn took it meanwhile, or it broke: nothing more of this turn is written.
          if (!holds(sid) || state.broken) return;
          const handle = await fs.promises.open(
            path.join(copyFolder(nodeId, frame.file), path.basename(frame.file)),
            fresh ? WRITE_FRESH : WRITE_APPEND,
            0o600,
          );
          try {
            if (!fresh && (await handle.stat()).size !== at) throw new Error('the copy is not where its pieces end');
            if (data.length > 0) await handle.write(data, 0, data.length);
          } finally {
            await handle.close();
          }
        }).catch((error) => breakSession(sid, `a piece could not be written (${(error as Error)?.message})`));
      };

      return {
        spawn,
        ready,
        onFrame(frame) {
          // N7 — nothing of the mirror reaches the socket's listener.
          try {
            onFrame(frame);
          } catch (error) {
            lost ??= `the main host could not take a mirror frame (${(error as Error)?.message})`;
          }
        },
        end(endOptions) {
          if (endPromise) return endPromise;
          ended = true;
          endPromise = (async () => {
            await ready.catch(() => undefined);
            const judged: Array<[string, boolean]> = [];
            for (const [sid, state] of sessions) {
              const k = key(nodeId, sid);
              await enqueue(k, async () => {
                // A later turn began on it: that turn judges it.
                if (!holds(sid)) return;
                me.live = false;
                if (endOptions?.neverRan === true) {
                  // The record as it was (its own `at`): its check, if one was made, stands — the bytes did not move.
                  if (state.before && write(nodeId, sid, { ...state.before }) && state.beforeCheck) {
                    checks.set(k, state.beforeCheck);
                  } else if (!state.before) removeRecord(nodeId, sid);
                  holders.delete(k);
                  return;
                }
                const sealed = (seal ?? []).filter(
                  (f) => f.file.slice(0, MIRROR_SESSION_ID_LENGTH).toLowerCase() === sid,
                );
                const sealedNames = new Set(sealed.map((f) => f.file));
                // Review R2 of #1627 (P1): a seal of a session names its transcript, or it proves nothing and removes
                // nothing.
                const sealsTranscript = sealedNames.has(`${sid}.jsonl`);
                const names = await heldFiles(nodeId, sid);
                // The seal is the node's whole list for a session it names: a copy it no longer has goes — in this
                // session's queue, its owner checked (N3): a later turn's files are never this turn's to remove.
                if (seal && sealsTranscript) {
                  for (const name of names) {
                    if (!sealedNames.has(name)) await removeCopy(nodeId, name);
                  }
                }
                const kept = seal && sealsTranscript ? names.filter((n) => sealedNames.has(n)) : names;
                const uuids = new Set<string>();
                const facts: MirrorFileFacts[] = [];
                // N8 — one file at a time, streamed.
                for (const name of kept) {
                  const at = copyPath(nodeId, name);
                  const mine = at
                    ? await factsOf(at, name, name === `${sid}.jsonl` ? uuids : undefined, {
                        chunkBytes: options.hashChunkBytes ?? HASH_CHUNK_BYTES,
                      })
                    : undefined;
                  if (mine && mine !== OUT_OF_TIME) facts.push(mine);
                }
                const mineByName = new Map(facts.map((f) => [f.file, f]));
                const reason =
                  lost ??
                  state.broken ??
                  (!seal
                    ? 'the turn ended before the node sealed its conversation (a lost connection or a restart)'
                    : sealed.length === 0
                      ? 'the node’s seal does not name this conversation'
                      : !sealsTranscript
                        ? 'the node’s seal does not name the conversation’s transcript'
                        : sealed.find(
                              (f) =>
                                mineByName.get(f.file)?.size !== f.size || mineByName.get(f.file)?.sha256 !== f.sha256,
                            )
                          ? 'what the main host holds is not what the node sealed'
                          : facts.length !== sealed.length
                            ? 'what the main host holds is not what the node sealed'
                            : undefined);
                if (!holds(sid)) return;
                // Each file keeps its start unless this turn wrote it from its first byte (or it is new here).
                const start = `${binding.turnId}#${me.seq}`;
                const starts: Record<string, string> = {};
                for (const f of facts) {
                  const before = state.before?.starts?.[f.file];
                  starts[f.file] = restarted.has(f.file) || before === undefined ? start : before;
                }
                const written = write(nodeId, sid, {
                  state: reason ? 'incomplete' : 'complete',
                  ...(reason ? { reason } : {}),
                  turnId: binding.turnId,
                  files: facts,
                  starts,
                });
                const record = written ? read(nodeId, sid) : undefined;
                if (record && !reason) {
                  checks.set(k, {
                    at: record.at,
                    ok: true,
                    files: new Map(facts.map((f) => [f.file, { size: f.size, start: starts[f.file] }])),
                    uuids,
                  });
                }
                holders.delete(k);
                judged.push([sid, written && !reason]);
              }).catch((error) => {
                logger.error('A node card’s mirror could not be judged — not proven', {
                  nodeId,
                  error: (error as Error)?.message,
                });
                if (holds(sid)) {
                  write(nodeId, sid, { state: 'incomplete', reason: 'its judgment failed', files: [] });
                  holders.delete(k);
                }
                judged.push([sid, false]);
              });
            }
            me.live = false;
            for (const [sid, complete] of judged) {
              if (!complete)
                logger.info('A node card’s mirror is not proven', { nodeId, sessionKey: binding.sessionKey });
              emit(nodeId, sid, complete);
            }
          })()
            .catch((error) => {
              logger.error('A node card’s mirror could not be judged — not proven', {
                nodeId,
                error: (error as Error)?.message,
              });
            })
            .finally(() => settle());
          return endPromise;
        },
      };
    },
    proven(nodeId, sessionId, holds) {
      if (!validIds(nodeId, sessionId)) return { complete: false, reason: 'no such session in the mirror' };
      const sid = sessionId.toLowerCase();
      const record = read(nodeId, sid);
      const result = checks.get(key(nodeId, sid));
      const proof = answer(nodeId, sid, holds, record, result);
      if (!proof.complete && record?.state === 'complete' && (!result || result.at !== record.at)) {
        // Not checked in this process yet: checked now, heard when done.
        void check(nodeId, sid).then((done) => {
          if (done) emit(nodeId, sid, done.ok);
        });
      }
      return proof;
    },
    async prove(nodeId, sessionId, holds) {
      if (!validIds(nodeId, sessionId)) return { complete: false, reason: 'no such session in the mirror' };
      const sid = sessionId.toLowerCase();
      const record = read(nodeId, sid);
      if (record?.state === 'complete') await check(nodeId, sid);
      return answer(nodeId, sid, holds, read(nodeId, sid), checks.get(key(nodeId, sid)));
    },
    async warm(warmOptions) {
      const since = now() - (warmOptions?.sinceMs ?? 24 * 60 * 60_000);
      const deadline = now() + (warmOptions?.budgetMs ?? 30_000);
      let nodes: string[] = [];
      try {
        nodes = (await fs.promises.readdir(root)).filter((n) => NODE_ID.test(n));
      } catch {
        return;
      }
      for (const nodeId of nodes) {
        let names: string[] = [];
        try {
          names = await fs.promises.readdir(sessionsDirOf(nodeId));
        } catch {
          continue;
        }
        for (const name of names) {
          if (now() > deadline) return;
          const sid = name.replace(/\.json$/, '');
          if (!name.endsWith('.json') || !SESSION_ID.test(sid)) continue;
          const record = read(nodeId, sid);
          if (record?.state !== 'complete' || Date.parse(record.at.split('#')[0]) < since) continue;
          // P5 — the budget holds inside a file too: a check cut short keeps nothing (that record stays unchecked).
          await check(nodeId, sid, () => now() > deadline);
        }
      }
    },
    onSettled(listener) {
      listeners.push(listener);
    },
  };
}
