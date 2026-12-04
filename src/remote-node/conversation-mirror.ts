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
 * no file more or less). Otherwise it is `incomplete`, with the reason, and nothing reads it:
 * - a turn running on it (`running` is written before the spawn goes out — a restart in the middle leaves it so);
 * - a turn that ended without a seal (the connection lost, a restart), or whose node said it lost the mirror;
 * - a piece out of order, past a cap, a seal that does not match;
 * - a turn on it by an agent that does not mirror (before RN-8).
 * The next mirrored turn of the session sends what is missing (the spawn says what is held here: the node goes on
 * from it, or starts again), and its seal proves it again.
 *
 * Per turn and node (d): each session's record is judged by the turn that last began on it — a turn that ends after a
 * later one began does not touch it. Writes of one session go in order through one queue.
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
/** The one project folder name of a node's mirror (the readers scan `projects/*`). */
const PROJECT = 'node';

const NODE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA256_HEX = /^[0-9a-f]{64}$/;
/** How much of a transcript's end is looked at first for the card's latest point (it is near the end). */
const HOLDS_TAIL_BYTES = 4 * 1024 * 1024;

/** Whether the file has `needle`: its last {@link HOLDS_TAIL_BYTES} first, then all of it. */
function fileHolds(file: string, needle: string): boolean {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const { size } = fs.fstatSync(fd);
    const tail = Math.min(size, HOLDS_TAIL_BYTES);
    const buffer = Buffer.alloc(tail);
    fs.readSync(fd, buffer, 0, tail, size - tail);
    if (buffer.includes(needle)) return true;
    if (tail === size) return false;
    return fs.readFileSync(fd).includes(needle);
  } catch {
    return false;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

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

/** Whether a node's copy of a session may be read: complete (and where), or why not. */
export type MirrorProof =
  | { readonly complete: true; readonly configDir: string }
  | { readonly complete: false; readonly reason: string };

/** One node turn's mirror: what the spawn says is held here, the turn's frames, and its end. */
export interface MirrorTurn {
  readonly spawn: SpawnMirror;
  onFrame(frame: MirrorFrame): void;
  /**
   * The turn's connection ended (its `exit`, or a close): judge each session it touched. Once; never rejects.
   * `neverRan`: the connection never opened — the spawn reached no node, so nothing changed there: each session keeps
   * what it was before this turn.
   */
  end(options?: { readonly neverRan?: boolean }): Promise<void>;
}

export interface ConversationMirror {
  /**
   * At a node turn's spawn (synchronous, before the spawn frame goes out): the session it resumes is `running` from
   * now on, on disk. `mirrors` false (the node's agent does not mirror): it is `incomplete` instead, and no turn is
   * returned — the spawn carries no `mirror`.
   */
  begin(
    binding: MirrorBinding,
    args: readonly string[],
    options: { readonly mirrors: boolean },
  ): MirrorTurn | undefined;
  /**
   * Whether `nodeId`'s copy of session `sessionId` is proven complete, and the config folder that holds it. `holds`: an
   * entry (uuid) the copy must have — the card's latest point; a copy without it is behind the card (turns ran that
   * the mirror never saw, e.g. on a main host before RN-8) and is not proven.
   */
  proven(nodeId: string, sessionId: string, holds?: string): MirrorProof;
  /** Heard after a turn judged a session (complete or not). */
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
    !['running', 'complete', 'incomplete'].includes(r.state) ||
    !Array.isArray(r.files) ||
    !r.files.every((f) => isFacts(f, sessionId))
  ) {
    return undefined;
  }
  return r;
}

async function factsOf(file: string, name: string): Promise<MirrorFileFacts | undefined> {
  try {
    const bytes = await fs.promises.readFile(file);
    return { file: name, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
  } catch {
    return undefined;
  }
}

export function createConversationMirror(options: { readonly dataDir: string }): ConversationMirror {
  const root = path.join(options.dataDir, 'remote-nodes', 'mirror');
  const configDirOf = (nodeId: string) => path.join(root, nodeId);
  const projectDirOf = (nodeId: string) => path.join(configDirOf(nodeId), 'projects', PROJECT);
  const recordFile = (nodeId: string, sid: string) => path.join(configDirOf(nodeId), 'sessions', `${sid}.json`);
  const key = (nodeId: string, sid: string) => `${nodeId}\u0000${sid}`;
  /** Which turn holds each (node, session): the last to begin on it. */
  const holders = new Map<string, symbol>();
  /** One write queue per (node, session). */
  const queues = new Map<string, Promise<void>>();
  const listeners: Array<(nodeId: string, sessionId: string, complete: boolean) => void> = [];
  /** Which entries a judged copy was found to hold, by its record (one look per record and entry). */
  const holdsCache = new Map<string, boolean>();

  const read = (nodeId: string, sid: string): SessionRecord | undefined => {
    let text: string;
    try {
      text = fs.readFileSync(recordFile(nodeId, sid), 'utf8');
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

  const write = (nodeId: string, sid: string, record: Omit<SessionRecord, 'version' | 'sessionId' | 'at'>) => {
    atomicWriteJson(recordFile(nodeId, sid), { version: 1, sessionId: sid, at: new Date().toISOString(), ...record });
  };

  const enqueue = (k: string, work: () => Promise<void>): Promise<void> => {
    const next = (queues.get(k) ?? Promise.resolve()).then(work, work);
    const settled = next.catch(() => undefined);
    queues.set(k, settled);
    void settled.then(() => {
      if (queues.get(k) === settled) queues.delete(k);
    });
    return next;
  };

  /** The files this side holds of `sid` on disk now (names relative to the project folder). */
  const heldFiles = async (nodeId: string, sid: string): Promise<string[]> => {
    const dir = projectDirOf(nodeId);
    const out: string[] = [];
    try {
      if ((await fs.promises.lstat(path.join(dir, `${sid}.jsonl`))).isFile()) out.push(`${sid}.jsonl`);
    } catch {
      // none
    }
    try {
      for (const name of (await fs.promises.readdir(path.join(dir, sid, 'subagents'))).sort()) {
        const file = `${sid}/subagents/${name}`;
        if (isMirrorFile(file)) out.push(file);
      }
    } catch {
      // none
    }
    return out;
  };

  /**
   * What the record says is held of `sid`, with every copy cut back to it (bytes past it — written by a turn that never
   * sealed — are not held); a copy shorter than its record, or not there, is dropped.
   */
  const settleToRecord = (nodeId: string, record: SessionRecord | undefined): MirrorFileFacts[] => {
    const dir = projectDirOf(nodeId);
    const kept: MirrorFileFacts[] = [];
    for (const facts of record?.files ?? []) {
      const file = path.join(dir, facts.file);
      try {
        const stat = fs.lstatSync(file);
        if (!stat.isFile() || stat.size < facts.size) {
          fs.rmSync(file, { force: true });
          continue;
        }
        if (stat.size > facts.size) fs.truncateSync(file, facts.size);
        kept.push(facts);
      } catch {
        // not there: not held
      }
    }
    return kept;
  };

  const settled = (nodeId: string, sid: string, complete: boolean) => {
    for (const listener of listeners) {
      try {
        listener(nodeId, sid, complete);
      } catch (error) {
        logger.warn('A node mirror listener failed', { error: (error as Error)?.message });
      }
    }
  };

  return {
    begin(binding, args, beginOptions) {
      const { nodeId } = binding;
      if (!NODE_ID.test(nodeId)) return undefined;
      const turn = Symbol(binding.turnId);
      const resumed = resumedSessionOf(args);
      const before = resumed ? read(nodeId, resumed) : undefined;
      if (!beginOptions.mirrors) {
        // The CLI writes the session there and nothing comes here: what this side holds is behind from now on.
        if (resumed) {
          holders.set(key(nodeId, resumed), turn);
          write(nodeId, resumed, {
            state: 'incomplete',
            reason: 'the node’s agent does not mirror the conversation (update the agent)',
            turnId: binding.turnId,
            files: settleToRecord(nodeId, before),
          });
        }
        return undefined;
      }
      const held = resumed ? settleToRecord(nodeId, before) : [];
      /** Per session the turn touches: whether this turn still holds it, and what it was before. */
      const sessions = new Map<string, { before: SessionRecord | undefined; wrote: boolean; broken?: string }>();
      const claim = (sid: string, prior: SessionRecord | undefined, files: readonly MirrorFileFacts[]) => {
        holders.set(key(nodeId, sid), turn);
        // Before the spawn goes out: a restart from here on finds it running — not proven.
        write(nodeId, sid, { state: 'running', turnId: binding.turnId, files });
        sessions.set(sid, { before: prior, wrote: false });
      };
      if (resumed) claim(resumed, before, held);
      /** The next offset of each file this side expects. */
      const expected = new Map<string, number>(held.map((f) => [f.file, f.size]));
      let bytes = 0;
      let seal: readonly MirrorFileFacts[] | undefined;
      let lost: string | undefined;
      let ended = false;
      let endPromise: Promise<void> | undefined;
      const handles = new Map<string, Promise<fs.promises.FileHandle>>();

      const sessionOf = (file: string): { sid: string; state: { wrote: boolean; broken?: string } } | undefined => {
        const sid = file.slice(0, MIRROR_SESSION_ID_LENGTH).toLowerCase();
        let state = sessions.get(sid);
        if (!state) {
          if (sessions.size >= MIRROR_TURN_MAX_SESSIONS) return undefined;
          const prior = read(nodeId, sid);
          // A session this turn did not resume: what this side holds of it is not what the node streams from (0).
          claim(sid, prior, []);
          state = sessions.get(sid);
          if (!state) return undefined;
          for (const old of prior?.files ?? []) fs.rmSync(path.join(projectDirOf(nodeId), old.file), { force: true });
        }
        return { sid, state };
      };
      const breakSession = (sid: string, reason: string) => {
        const state = sessions.get(sid);
        if (state && !state.broken) {
          state.broken = reason;
          logger.warn('A node card’s mirror broke', { nodeId, sessionKey: binding.sessionKey, reason });
        }
      };
      const handleOf = (file: string, truncate: boolean): Promise<fs.promises.FileHandle> => {
        let opened = handles.get(file);
        if (!opened || truncate) {
          const target = path.join(projectDirOf(nodeId), file);
          const previous = opened;
          opened = (async () => {
            if (previous) await (await previous).close().catch(() => undefined);
            await fs.promises.mkdir(path.dirname(target), { recursive: true });
            return fs.promises.open(target, truncate ? 'w' : 'a');
          })();
          handles.set(file, opened);
        }
        return opened;
      };

      return {
        spawn: { held },
        onFrame(frame) {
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
          // One session more than a turn mirrors is never claimed: never proven.
          const owner = sessionOf(frame.file);
          if (!owner) return;
          const { sid, state } = owner;
          if (state.broken || holders.get(key(nodeId, sid)) !== turn) return;
          state.wrote = true;
          if (frame.type === 'reset') {
            expected.set(frame.file, 0);
            void enqueue(key(nodeId, sid), async () => {
              if (holders.get(key(nodeId, sid)) === turn) await handleOf(frame.file, true);
            }).catch((error) => breakSession(sid, `a copy could not be cut (${(error as Error)?.message})`));
            return;
          }
          const data = fromWireData(frame.data);
          const at = expected.get(frame.file) ?? 0;
          if (frame.offset !== at) return breakSession(sid, `a piece came at ${frame.offset}, not ${at}`);
          if (!expected.has(frame.file) && expected.size >= MAX_MIRROR_FILES) {
            return breakSession(sid, `the turn mirrored more than ${MAX_MIRROR_FILES} files`);
          }
          if (bytes + data.length > MIRROR_TURN_MAX_BYTES) {
            return breakSession(sid, `the turn mirrored more than ${MIRROR_TURN_MAX_BYTES} bytes`);
          }
          bytes += data.length;
          const fresh = !expected.has(frame.file);
          expected.set(frame.file, at + data.length);
          void enqueue(key(nodeId, sid), async () => {
            // A later turn began on it meanwhile: it holds the copy now.
            if (holders.get(key(nodeId, sid)) !== turn) return;
            const handle = await handleOf(frame.file, fresh && at === 0);
            await handle.write(data, 0, data.length);
          }).catch((error) => breakSession(sid, `a piece could not be written (${(error as Error)?.message})`));
        },
        end(endOptions) {
          if (endPromise) return endPromise;
          ended = true;
          endPromise = (async () => {
            const judged: Array<[string, boolean]> = [];
            for (const [sid, state] of sessions) {
              const k = key(nodeId, sid);
              await enqueue(k, async () => undefined).catch(() => undefined);
              // A later turn began on it: that turn judges it.
              if (holders.get(k) !== turn) continue;
              if (endOptions?.neverRan === true) {
                if (state.before) write(nodeId, sid, { ...state.before });
                else fs.rmSync(recordFile(nodeId, sid), { force: true });
                holders.delete(k);
                continue;
              }
              const sealed = (seal ?? []).filter(
                (f) => f.file.slice(0, MIRROR_SESSION_ID_LENGTH).toLowerCase() === sid,
              );
              // A resumed session the turn did not write and the seal does not cover (the CLI forked it, or never
              // announced it): nothing of it changed through this turn — it keeps what it was.
              if (seal && !lost && !state.wrote && sealed.length === 0) {
                if (state.before) write(nodeId, sid, { ...state.before });
                else fs.rmSync(recordFile(nodeId, sid), { force: true });
                holders.delete(k);
                continue;
              }
              const names = await heldFiles(nodeId, sid);
              const sealedNames = new Set(sealed.map((f) => f.file));
              // The seal is the node's whole list: a copy it no longer has goes.
              if (seal) {
                for (const name of names) {
                  if (!sealedNames.has(name))
                    await fs.promises.rm(path.join(projectDirOf(nodeId), name), { force: true });
                }
              }
              const kept = seal ? names.filter((n) => sealedNames.has(n)) : names;
              const facts = (await Promise.all(kept.map((n) => factsOf(path.join(projectDirOf(nodeId), n), n)))).filter(
                (f): f is MirrorFileFacts => f !== undefined,
              );
              const mine = new Map(facts.map((f) => [f.file, f]));
              const reason =
                lost ??
                state.broken ??
                (!seal
                  ? 'the turn ended before the node sealed its conversation (a lost connection or a restart)'
                  : sealed.find((f) => mine.get(f.file)?.size !== f.size || mine.get(f.file)?.sha256 !== f.sha256)
                    ? 'what the main host holds is not what the node sealed'
                    : undefined);
              if (holders.get(k) !== turn) continue;
              write(nodeId, sid, {
                state: reason ? 'incomplete' : 'complete',
                ...(reason ? { reason } : {}),
                turnId: binding.turnId,
                files: facts,
              });
              holders.delete(k);
              judged.push([sid, !reason]);
            }
            for (const opened of handles.values())
              await (await opened.catch(() => undefined))?.close().catch(() => undefined);
            handles.clear();
            for (const [sid, complete] of judged) {
              if (!complete)
                logger.info('A node card’s mirror is not proven', { nodeId, sessionKey: binding.sessionKey });
              settled(nodeId, sid, complete);
            }
          })().catch((error) => {
            logger.error('A node card’s mirror could not be judged — not proven', {
              nodeId,
              error: (error as Error)?.message,
            });
          });
          return endPromise;
        },
      };
    },
    proven(nodeId, sessionId, holds) {
      if (!NODE_ID.test(nodeId) || !SESSION_ID.test(sessionId)) {
        return { complete: false, reason: 'no such session in the mirror' };
      }
      const sid = sessionId.toLowerCase();
      const record = read(nodeId, sid);
      if (!record) return { complete: false, reason: 'the main host holds no mirror of this conversation' };
      if (record.state === 'incomplete') return { complete: false, reason: record.reason ?? 'incomplete' };
      if (holders.has(key(nodeId, sid))) return { complete: false, reason: 'a turn of this card is running' };
      if (record.state === 'running') {
        return {
          complete: false,
          reason: 'the turn that last wrote it never ended here (a restart or a lost connection)',
        };
      }
      if (holds !== undefined) {
        const look = `${key(nodeId, sid)}\u0000${record.at}\u0000${holds}`;
        let has = holdsCache.get(look);
        if (has === undefined) {
          has =
            SESSION_ID.test(holds) && fileHolds(path.join(projectDirOf(nodeId), `${sid}.jsonl`), `"uuid":"${holds}"`);
          if (holdsCache.size >= 1024) holdsCache.clear();
          holdsCache.set(look, has);
        }
        if (!has) return { complete: false, reason: 'the mirror does not hold the card’s latest point (it is behind)' };
      }
      return { complete: true, configDir: configDirOf(nodeId) };
    },
    onSettled(listener) {
      listeners.push(listener);
    },
  };
}
