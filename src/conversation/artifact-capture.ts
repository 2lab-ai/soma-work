/**
 * Turns the work-log stream into session artifacts — the files the model sent to
 * Slack and the links it posted there (send_link: a page or app the session
 * serves, a published video). A final answer is the chat's, never an artifact
 * (SSOT 2026-11-02 T6).
 *
 * Every step of a turn already reaches the daemon as a work-log entry
 * (src/index.ts wires the stream executor's `appendWorkLog` provider):
 *
 *   tool        mcp__slack-mcp__send_file|send_media  raw = the tool input JSON ({ file_path, filename, title, artifact_key, … })
 *   tool_result same tool                              raw = the tool's JSON reply ({ uploaded, file_id, filename, size, permalink, sha256, … })
 *   tool_result mcp__slack-mcp__send_link              raw = { sent, url, title, ts, permalink } — the reply alone
 *                                                       carries the link, so its call needs no pairing
 *
 * The slack-mcp server answers the CLI, not the daemon's stream, so this is the
 * one place the daemon sees both halves of an upload. A call and its result carry
 * the same `toolUseId`; the bytes are snapshotted when the call arrives — the
 * file the model asked to upload, before /tmp cleanup can take it — and kept
 * only if the result reports `uploaded: true`.
 *
 * Uploads made before this capture existed are recovered once per conversation
 * by `backfillArtifactsFromWorkLog` (stored work-log entries carry no tool-use
 * id; there a result pairs with the pending call of the same display name, else
 * the oldest pending one).
 *
 * #1584 — a file a cron job's turn sent to one of the job's output channels (`channel` in the call, `elsewhere` in the
 * reply) is none of this: who reads the card need not be in that channel. Not listed, no bytes kept, live or backfilled.
 *
 * RN-7 (#1538, R9) — a node card's file is on its node, at a path of the node: its bytes come from there (the host's
 * snapshot source, `setArtifactSnapshotSource` — installed with both remote-node switches on), never from whatever
 * file this host has at the same path. A node that cannot give them leaves the artifact listed without bytes.
 */

import * as path from 'node:path';
import { Logger } from '../logger';
import { type ArtifactSnapshot, type ArtifactStore, getArtifactStore } from './artifacts';
import { readWorkLog, readWorkLogRaw } from './work-log';

const logger = new Logger('ArtifactCapture');

/** `mcp__slack-mcp__send_file` / `mcp__slack-mcp__send_media`. */
export const UPLOAD_TOOL = /^mcp__slack-mcp__send_(?:file|media)$/;
/** `mcp__slack-mcp__send_link`. */
const LINK_TOOL = 'mcp__slack-mcp__send_link';

/** The work-log entry fields this module reads (a subset of WorkLogInput / WorkLogEntry). */
export interface CaptureEntry {
  kind: string;
  text: string;
  tool?: string;
  toolUseId?: string;
  /** Set on a subagent's entries (spec 12). Its uploads are still files sent to Slack. */
  agentId?: string;
  ok?: boolean;
  turnId?: string;
  ts?: number;
  raw?: string;
}

interface PendingUpload {
  tool: string;
  toolUseId?: string;
  filePath?: string;
  /** send_file `url`: where the session also serves the file. */
  url?: string;
  displayName: string;
  title?: string;
  /** #1074 — the model's `artifact_key`. */
  key?: string;
  /** #1584 — it goes to another channel. Kept in line all the same: its result is matched to it, not to the next one. */
  elsewhere?: boolean;
  snapshot: Promise<ArtifactSnapshot | null | 'later'>;
}

/**
 * RN-7 — where a node card's upload bytes come from: a snapshot (or null: the node cannot give them) for a node card's
 * conversation, undefined for any other (this host's file, as before). `later` (review R1 of #1611, F4): a node card
 * whose node reads are not up yet (the daemon's start) — no bytes now, and a backfill stops to run again later.
 */
export type ArtifactSnapshotSource = (
  conversationId: string,
  filePath: string,
  store: ArtifactStore,
) => Promise<ArtifactSnapshot | null | undefined | 'later'> | undefined;
let snapshotSource: ArtifactSnapshotSource | undefined;

/** RN-7 — the host's snapshot source for node cards (index.ts); undefined: every upload is this host's file. */
export function setArtifactSnapshotSource(source: ArtifactSnapshotSource | undefined): void {
  snapshotSource = source;
}

/** A card as the node card snapshot source reads it. */
export interface SnapshotCard {
  readonly ownerId?: string;
  readonly nodePlacement?: unknown;
}

/**
 * RN-7 — the daemon's snapshot source (`src/index.ts`, with dispatch on): `cardOf` finds the card a conversation is (live
 * or archived); `reads` are the node card reads once they are up. A node card's upload: its bytes from its node (null
 * when the node cannot give them); `later` while there are no reads — not up yet, or (review R2 of #1611, G3) failed to
 * start — so nothing is recorded without bytes and no backfill is marked done: the next start with reads gets them.
 * Any other card: undefined (this host's file).
 */
export function nodeCardSnapshotSource(deps: {
  readonly cardOf: (conversationId: string) => Promise<SnapshotCard | undefined>;
  readonly reads: () =>
    | ((card: SnapshotCard) => { artifactBytes(filePath: string): Promise<Buffer | null> })
    | undefined;
}): ArtifactSnapshotSource {
  return async (conversationId, filePath, store) => {
    const card = await deps.cardOf(conversationId);
    if (card?.nodePlacement === undefined || card.nodePlacement === null) return undefined;
    const reads = deps.reads();
    if (!reads) return 'later';
    let bytes: Buffer | null = null;
    try {
      bytes = await reads(card).artifactBytes(filePath);
    } catch {
      bytes = null;
    }
    return bytes ? store.snapshotBytes(conversationId, bytes) : null;
  };
}

/**
 * A node card's upload from its node: the snapshot or null; `later` when its node reads are not up yet; undefined when
 * the conversation is not a node card's.
 */
async function nodeSnapshot(
  conversationId: string,
  filePath: string | undefined,
  store: ArtifactStore,
): Promise<ArtifactSnapshot | null | undefined | 'later'> {
  if (!snapshotSource || !filePath) return undefined;
  try {
    return await snapshotSource(conversationId, filePath, store);
  } catch (err) {
    // A source that failed cannot say the file is this host's: no bytes (the artifact is still listed).
    logger.warn(`Node upload not read for ${conversationId}`, err);
    return null;
  }
}

/**
 * The bytes of an upload: a node card's from its node, any other card's from this host's file. `later`: a node card's
 * whose node reads are not up yet — no bytes now (review R4 of #1611, L1: the upload's record reopens the backfill).
 */
async function snapshotOf(
  conversationId: string,
  filePath: string | undefined,
  store: ArtifactStore,
): Promise<ArtifactSnapshot | null | 'later'> {
  const fromNode = await nodeSnapshot(conversationId, filePath, store);
  if (fromNode === 'later') return 'later';
  return fromNode !== undefined ? fromNode : store.snapshot(conversationId, filePath);
}

/** A snapshot as the store takes it: `later` is none. */
const bytesOf = (s: ArtifactSnapshot | null | 'later'): ArtifactSnapshot | null => (s === 'later' ? null : s);

/** Calls without a result yet, per conversation. Bounded: a turn that dies mid-upload must not leak. */
const MAX_PENDING = 32;
const pendingByConversation = new Map<string, PendingUpload[]>();
/** The last upload result being recorded, per conversation: the next one records after it (#1074 r2). */
const recordChains = new Map<string, Promise<void>>();

function parseJsonObject(raw: string | undefined): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw);
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.length > 0 ? v : undefined);

function pendingFromCall(entry: CaptureEntry, input: Record<string, unknown> | null): Omit<PendingUpload, 'snapshot'> {
  const filePath = str(input?.file_path);
  return {
    tool: entry.tool as string,
    ...(entry.toolUseId ? { toolUseId: entry.toolUseId } : {}),
    filePath,
    url: str(input?.url),
    displayName: str(input?.filename) ?? (filePath ? path.basename(filePath) : ''),
    title: str(input?.title),
    key: str(input?.artifact_key),
    ...(input?.channel !== undefined ? { elsewhere: true } : {}),
  };
}

/** By tool-use id when the result has one; else same tool + display name; else the oldest of that tool. */
function takeMatching<T extends { tool: string; toolUseId?: string; displayName: string }>(
  queue: T[],
  tool: string,
  toolUseId: string | undefined,
  filename: string | undefined,
): T | undefined {
  let idx = toolUseId ? queue.findIndex((p) => p.toolUseId === toolUseId) : -1;
  if (idx < 0 && !toolUseId) {
    if (filename) idx = queue.findIndex((p) => p.tool === tool && p.displayName === filename);
    if (idx < 0) idx = queue.findIndex((p) => p.tool === tool);
  }
  if (idx < 0) return undefined;
  return queue.splice(idx, 1)[0];
}

/** A send_link result → the link to record, or null when it did not post. */
function linkReply(entry: CaptureEntry) {
  const reply = parseJsonObject(entry.raw);
  const url = str(reply?.url);
  if (entry.ok === false || reply?.sent !== true || !url) return null;
  return {
    url,
    title: str(reply?.title),
    messageTs: str(reply?.ts),
    channel: str(reply?.channel),
    permalink: str(reply?.permalink),
  };
}

function recordLinkFromEntry(conversationId: string, entry: CaptureEntry, store: ArtifactStore): void {
  const link = linkReply(entry);
  if (!link) return;
  store.recordLink({ conversationId, ...link, tool: 'send_link', turnId: entry.turnId, now: entry.ts });
}

function uploadReply(entry: CaptureEntry) {
  const reply = parseJsonObject(entry.raw);
  return {
    ok: entry.ok !== false && reply?.uploaded === true,
    filename: str(reply?.filename),
    fileId: str(reply?.file_id),
    permalink: str(reply?.permalink),
    url: str(reply?.url),
    size: typeof reply?.size === 'number' ? reply.size : undefined,
    sha256: str(reply?.sha256),
    elsewhere: reply?.elsewhere === true,
  };
}

/**
 * Observe one live work-log entry. Never throws — the work log must not break
 * the turn — and returns the recording promise (tests await it; production ignores it).
 */
export function captureArtifactFromWorkLog(
  conversationId: string,
  entry: CaptureEntry,
  store: ArtifactStore = getArtifactStore(),
): Promise<void> {
  try {
    if (!conversationId || !entry) return Promise.resolve();

    if (entry.kind === 'tool_result' && entry.tool === LINK_TOOL) {
      recordLinkFromEntry(conversationId, entry, store);
      return Promise.resolve();
    }

    if (entry.kind === 'tool' && entry.tool && UPLOAD_TOOL.test(entry.tool)) {
      const call = pendingFromCall(entry, parseJsonObject(entry.raw));
      const snapshot = call.elsewhere ? Promise.resolve(null) : snapshotOf(conversationId, call.filePath, store);
      const pending: PendingUpload = { ...call, snapshot };
      const queue = pendingByConversation.get(conversationId) ?? [];
      queue.push(pending);
      if (queue.length > MAX_PENDING) {
        const evicted = queue.shift();
        void evicted?.snapshot.then((s) => store.discardSnapshot(conversationId, bytesOf(s)));
      }
      pendingByConversation.set(conversationId, queue);
      return pending.snapshot.then(() => undefined);
    }

    if (entry.kind === 'tool_result' && entry.tool && UPLOAD_TOOL.test(entry.tool)) {
      const reply = uploadReply(entry);
      const queue = pendingByConversation.get(conversationId) ?? [];
      const pending = takeMatching(queue, entry.tool, entry.toolUseId, reply.filename);
      if (queue.length === 0) pendingByConversation.delete(conversationId);
      // Its answer says where it is: a call with the address of the card's own thread stayed here.
      if (reply.elsewhere || (pending?.elsewhere && !reply.ok)) return Promise.resolve();
      // #1074 r2 — results record one after another, in the order they arrived: a slow snapshot of the first upload
      // must not let the second become the earlier version of the same artifact.
      const prev = recordChains.get(conversationId) ?? Promise.resolve();
      const run = prev
        .then(async () => {
          const got = pending?.elsewhere
            ? await snapshotOf(conversationId, pending.filePath, store)
            : ((await pending?.snapshot) ?? null);
          const snap = bytesOf(got);
          if (!reply.ok) {
            await store.discardSnapshot(conversationId, snap);
            return;
          }
          await store.recordSlackUpload({
            conversationId,
            snapshot: snap,
            filename: reply.filename ?? pending?.displayName,
            title: pending?.title,
            slackFileId: reply.fileId,
            permalink: reply.permalink,
            url: reply.url ?? pending?.url,
            size: reply.size,
            tool: entry.tool?.replace(/^mcp__slack-mcp__/, ''),
            turnId: entry.turnId,
            now: entry.ts,
            // The model's own artifact_key, from the call. The reply's `artifact_key` is slack-mcp's derived key
            // (`name:…`, `key:…`) — the store derives that itself; passing it back would wrap it again (#1074 r1).
            key: pending?.key,
            sha256: reply.sha256,
          });
          // Review R4 of #1611 (L1): recorded without bytes because the node reads were not up — the conversation's
          // backfill runs again (the board's next read), and fills it once they are (H4).
          if (got === 'later') store.reopenBackfill(conversationId);
        })
        .catch((err) => logger.warn(`Upload artifact not recorded for ${conversationId}`, err));
      recordChains.set(conversationId, run);
      void run.then(() => {
        if (recordChains.get(conversationId) === run) recordChains.delete(conversationId);
      });
      return run;
    }
  } catch (err) {
    logger.warn('Artifact capture failed', err);
  }
  return Promise.resolve();
}

/** What the backfill reads — the work-log store's read API (injectable for tests). */
export interface WorkLogReader {
  readWorkLog(
    conversationId: string,
    opts: { afterSeq?: number; limit?: number },
  ): Promise<{ entries: Array<CaptureEntry & { seq: number; rawBytes?: number }>; hasMore: boolean }>;
  readWorkLogRaw(conversationId: string, seq: number): Promise<{ raw: string } | null | 'budget'>;
}

const defaultReader: WorkLogReader = { readWorkLog, readWorkLogRaw } as unknown as WorkLogReader;

const BACKFILL_PAGE = 500;

/** RN-7 (review R1 of #1611, F4) — a node card's backfill before its node reads are up: not done, try again later. */
class BackfillLater extends Error {}
const backfillInflight = new Map<string, Promise<void>>();

/**
 * Record the uploads of a conversation's existing work log, once. Idempotent (Slack file id / turn id dedupe) and safe to race with live
 * capture. Bytes are kept when the uploaded file is still a readable /tmp file.
 */
export function backfillArtifactsFromWorkLog(
  conversationId: string,
  store: ArtifactStore = getArtifactStore(),
  reader: WorkLogReader = defaultReader,
): Promise<void> {
  if (!conversationId || store.isBackfilled(conversationId)) return Promise.resolve();
  const running = backfillInflight.get(conversationId);
  if (running) return running;
  const run = (async () => {
    const rawOf = async (seq: number): Promise<string | undefined> => {
      const r = await reader.readWorkLogRaw(conversationId, seq);
      return r && r !== 'budget' ? r.raw : undefined;
    };
    const pending: Array<Omit<PendingUpload, 'snapshot'>> = [];
    let afterSeq = 0;
    let sawAny = false;
    for (;;) {
      const page = await reader.readWorkLog(conversationId, { afterSeq, limit: BACKFILL_PAGE });
      for (const e of page.entries) {
        sawAny = true;
        afterSeq = Math.max(afterSeq, e.seq);
        if (e.kind === 'tool_result' && e.tool === LINK_TOOL) {
          recordLinkFromEntry(conversationId, { ...e, raw: e.rawBytes ? await rawOf(e.seq) : undefined }, store);
          continue;
        }
        if (e.tool && UPLOAD_TOOL.test(e.tool) && (e.kind === 'tool' || e.kind === 'tool_result')) {
          const raw = e.rawBytes ? await rawOf(e.seq) : undefined;
          if (e.kind === 'tool') {
            pending.push(pendingFromCall(e, parseJsonObject(raw)));
            continue;
          }
          const reply = uploadReply({ ...e, raw });
          const call = takeMatching(pending, e.tool, e.toolUseId, reply.filename);
          if (!reply.ok || reply.elsewhere) continue;
          // RN-7 — a node card's upload: its bytes from its node, never this host's file at that path. Its node reads
          // not up yet (review R1 of #1611, F4): the backfill stops here, unmarked, and runs again on a later read.
          const fromNode = await nodeSnapshot(conversationId, call?.filePath, store);
          if (fromNode === 'later') throw new BackfillLater();
          await store.recordSlackUpload({
            conversationId,
            ...(fromNode !== undefined ? { snapshot: fromNode } : { filePath: call?.filePath }),
            filename: reply.filename ?? call?.displayName,
            title: call?.title,
            slackFileId: reply.fileId,
            permalink: reply.permalink,
            url: reply.url ?? call?.url,
            size: reply.size,
            tool: e.tool.replace(/^mcp__slack-mcp__/, ''),
            turnId: e.turnId,
            now: e.ts,
            key: call?.key,
            sha256: reply.sha256,
          });
        }
      }
      if (!page.hasMore || page.entries.length === 0) break;
    }
    // Persist the marker only when there was a log to read; an empty one may still fill later.
    store.markBackfilled(conversationId, sawAny);
  })()
    .catch((err) => {
      // A node card whose node reads are not up yet: not marked — the next read of its artifacts backfills it.
      if (err instanceof BackfillLater) return;
      // Not again on every board build this process: an unreadable log stays unreadable.
      logger.warn(`Artifact backfill failed for ${conversationId}`, err);
      store.markBackfilled(conversationId, false);
    })
    .finally(() => backfillInflight.delete(conversationId));
  backfillInflight.set(conversationId, run);
  return run;
}

/** Tests only: forget pending uploads. */
export function resetArtifactCaptureForTests(): void {
  pendingByConversation.clear();
  recordChains.clear();
  backfillInflight.clear();
}
