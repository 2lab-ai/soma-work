/**
 * The per-user task queue's ledger — plain data and pure steps over it, no I/O.
 *
 * One list for every person, kept in line order: a person's entries, read in list order, are their queue. An entry is
 * one task (one thread) that could not start because its owner already runs as many tasks as they may:
 *
 * - `request` — a message that would have started a turn; it is replayed as it arrived when its turn comes.
 * - `resume`  — a task that was stopped so another could go first (먼저 진행); a host turn carries it on.
 *
 * `waiting` entries stand in line. `admitted` ones were started and are on their way to their turn: they still hold
 * a place until the turn takes it (`take`), so a second release cannot start a task into the same free slot — save one
 * sent to its owner's node (`node`, #1535): a node card holds no slot (D5).
 *
 * It is a line like a lane's (`somalib/work-queue/line.ts`, .prd/36 v2): an entry names its work by keys, and what
 * leaves the line leaves a record — the person's queue history.
 */
import type { LineItem, LineRecord } from 'somalib/work-queue/line';
import { isLineRecord, personQueueId } from 'somalib/work-queue/line';

export type UserTaskKind = 'request' | 'resume';
export type UserTaskState = 'waiting' | 'admitted';
/**
 * #1535 (review round 3 of #1571) — where a node card's request is between its gate and its node turn, as the line keeps
 * it (persisted): `taken` (held to be sent to the node — an admitted entry, no slot, no expiry) → `started` (its node
 * turn surely started: written before the card is pinned) | `handedToMain` (handed back as a waiting main request — its
 * card's placement yields to it). Let go (it did not start and the person was told, or its message lives elsewhere now)
 * is no entry at all.
 */
export type NodeRequestState = 'taken' | 'started' | 'handedToMain';
// Review round 4 of #1571: a request handed back to main is the line's again (`taken`, no node) from its replay's
// admission until its main turn opens (`started`) — the dispatch keeps the message only in memory until then.
const NODE_REQUEST_STATES: readonly NodeRequestState[] = ['taken', 'started', 'handedToMain'];

/** The line holds the entry for its node turn (`taken` or `started`): no slot, no expiry, one admission taken already. */
export function heldForNode(e: Pick<UserTaskEntry, 'nodeRequest'>): boolean {
  return e.nodeRequest === 'taken' || e.nodeRequest === 'started';
}

export interface UserTaskThread {
  sessionKey: string;
  channel: string;
  threadTs: string;
}

export interface UserTaskEntry extends UserTaskThread {
  id: string;
  /** Whose task it is: the thread's owner (the sender, for a new thread). */
  userId: string;
  kind: UserTaskKind;
  /** A short line saying what the task is (the request's first words, or the stopped task's title). */
  preview: string;
  enqueuedAt: number;
  state: UserTaskState;
  admittedAt?: number;
  /** `request`: the message as it arrived (JSON), replayed when its turn comes. */
  message?: Record<string, unknown>;
  /** The Slack notice this entry posted, rewritten when it starts or leaves the line. */
  notice?: { channel: string; ts: string };
  /** `resume`: the task that went first and put this one back. */
  deferredFor?: UserTaskThread;
  /** The person let it go first (먼저 진행) while the running task's stop was still landing: it starts as such. */
  bypass?: boolean;
  /** The work keys the request names (`keysInText`); absent on an entry saved before keys. */
  keys?: string[];
  /**
   * #1535 (RN-3, V3.1) — 내 맥에서 실행: the person sent this waiting card to their own node (its id). Admitted at once,
   * outside their limit (it holds no slot, D5); its replay carries the node (`routeContext.nodeRun`). A restart keeps it
   * (review round 1 of #1571): the entry is tried on that node again, once, outside the limit — the ingress checks the
   * node is still the person's and online, else tells the thread and gates it as a main request.
   */
  node?: string;
  /**
   * #1535 (review rounds 2–3 of #1571) — a node card's request in the line's one state for it ({@link NodeRequestState}):
   * held from its replay's admission (or, for a turn that may be its card's first on the node, from its gate) until its
   * node turn starts, it comes back as a main request, or its run ends — so no restart loses it or runs it twice.
   */
  nodeRequest?: NodeRequestState;
  /**
   * #1768 — what the command a node card's request came with has left to do; absent: nothing of it is done. `goalId`: the
   * goal it set, which these words open. `command`: a `$skill`, still to be looked up. The message stays as it was sent.
   */
  left?: { readonly text: string; readonly goalId?: string; readonly command?: true };
}

export interface UserTaskLedger {
  version: 1;
  entries: UserTaskEntry[];
  /** What left the line, oldest first (`LINE_RECORDS_KEEP`); absent on a ledger saved before records. */
  records?: UserTaskRecord[];
}

/** With the number a page gave the message, and its thread: sent again under it, it is known that it was taken out. */
export type UserTaskRecord = LineRecord & { ref?: string; sessionKey?: string };

/** The entry as the shared line sees it: an admitted entry holds a place, as a running one does. */
export function lineItemOf(e: UserTaskEntry): LineItem {
  return {
    id: e.id,
    keys: e.keys ?? [],
    state: e.state === 'waiting' ? 'waiting' : 'running',
    holder: { user: e.userId, channel: e.channel, threadTs: e.threadTs },
    enteredAt: e.enqueuedAt,
  };
}

/** The record an entry leaves when it leaves the person's line. */
export function recordOf(
  e: UserTaskEntry,
  end: LineRecord['end'],
  now: number,
  extra: { reason?: string; startedAt?: number } = {},
): UserTaskRecord {
  return {
    id: e.id,
    queue: personQueueId(e.userId),
    keys: [...(e.keys ?? [])],
    holder: { user: e.userId, channel: e.channel, threadTs: e.threadTs },
    ...(e.preview ? { label: e.preview } : {}),
    enteredAt: e.enqueuedAt,
    ...(extra.startedAt !== undefined ? { startedAt: extra.startedAt } : {}),
    endedAt: now,
    end,
    ...(extra.reason ? { reason: extra.reason } : {}),
    ...(typeof e.message?.dashboardClientRef === 'string'
      ? { ref: e.message.dashboardClientRef, sessionKey: e.sessionKey }
      : {}),
  };
}

export function emptyLedger(): UserTaskLedger {
  return { version: 1, entries: [] };
}

export function entriesOf(ledger: UserTaskLedger, userId: string): UserTaskEntry[] {
  return ledger.entries.filter((e) => e.userId === userId);
}

export function waitingOf(ledger: UserTaskLedger, userId: string): UserTaskEntry[] {
  return ledger.entries.filter((e) => e.userId === userId && e.state === 'waiting');
}

/** The person's admitted entries that hold a slot: on their way to a main turn (not one sent to a node, #1535). */
export function admittedOf(ledger: UserTaskLedger, userId: string): UserTaskEntry[] {
  return ledger.entries.filter((e) => e.userId === userId && e.state === 'admitted' && e.node === undefined);
}

/** 1-based place among the person's waiting entries; 0 when the entry does not wait. */
export function positionOf(ledger: UserTaskLedger, id: string): number {
  const entry = ledger.entries.find((e) => e.id === id);
  if (!entry || entry.state !== 'waiting') return 0;
  return waitingOf(ledger, entry.userId).findIndex((e) => e.id === id) + 1;
}

export function findEntry(ledger: UserTaskLedger, id: string): UserTaskEntry | undefined {
  return ledger.entries.find((e) => e.id === id);
}

export function waitingForSession(ledger: UserTaskLedger, sessionKey: string): UserTaskEntry | undefined {
  return ledger.entries.find((e) => e.sessionKey === sessionKey && e.state === 'waiting');
}

export function append(ledger: UserTaskLedger, entry: UserTaskEntry): UserTaskLedger {
  return { ...ledger, entries: [...ledger.entries, entry] };
}

/** Put `entries` ahead of everything of their owner (in the given order). */
export function putFirst(ledger: UserTaskLedger, ...entries: UserTaskEntry[]): UserTaskLedger {
  const ids = new Set(entries.map((e) => e.id));
  return { ...ledger, entries: [...entries, ...ledger.entries.filter((e) => !ids.has(e.id))] };
}

export function remove(ledger: UserTaskLedger, id: string): UserTaskLedger {
  return { ...ledger, entries: ledger.entries.filter((e) => e.id !== id) };
}

export function update(ledger: UserTaskLedger, id: string, patch: Partial<UserTaskEntry>): UserTaskLedger {
  return { ...ledger, entries: ledger.entries.map((e) => (e.id === id ? { ...e, ...patch } : e)) };
}

/**
 * Review round 4 of #1571 — a request the line held on its way to its turn (`taken`) is back in line: it waits again —
 * on its node, or (no node: handed back to main) as the handed main request it is.
 */
export function backInLine(e: UserTaskEntry): UserTaskEntry {
  const { admittedAt: _dropped, ...rest } = e;
  if (rest.nodeRequest === 'taken') {
    if (rest.node) delete rest.nodeRequest;
    else rest.nodeRequest = 'handedToMain';
  }
  return { ...rest, state: 'waiting' };
}

/**
 * After a restart nothing admitted can still be on its way (the process that started it is gone): it waits again,
 * where it stood — one sent to its owner's node keeps that node (#1535, review round 1 of #1571): the line starts it
 * there again, once, outside the limit. A node request does one thing per state (review round 3 of #1571): `started`
 * — its node turn ran: never entered again, it stays as the word that its card ran there (a restart may have cut the
 * pin's save — bot review at 75b7c8df) until the host pins the card from it and lets it go; `taken` — no sign it
 * started, tried once more as it was sent; `handedToMain` — a main request, as it stood.
 */
export function recoverAfterRestart(ledger: UserTaskLedger): UserTaskLedger {
  return {
    ...ledger,
    entries: ledger.entries.flatMap((e) => {
      if (e.state !== 'admitted') return [e];
      if (e.nodeRequest === 'started') return [e];
      return [backInLine(e)];
    }),
  };
}

/** Throws on anything that is not a ledger (the store's schema gate). */
export function parseLedger(raw: unknown): UserTaskLedger {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('not an object');
  const { version, entries, records } = raw as { version?: unknown; entries?: unknown; records?: unknown };
  if (version !== 1) throw new Error(`unknown version ${String(version)}`);
  if (!Array.isArray(entries)) throw new Error('entries is not a list');
  if (records !== undefined && (!Array.isArray(records) || !records.every(isLineRecord))) {
    throw new Error('records is not a list of records');
  }
  for (const e of entries) {
    if (!e || typeof e !== 'object') throw new Error('entry is not an object');
    const entry = e as Partial<UserTaskEntry>;
    for (const field of ['id', 'userId', 'sessionKey', 'channel', 'threadTs'] as const) {
      if (typeof entry[field] !== 'string' || !entry[field]) throw new Error(`entry ${field} missing`);
    }
    if (entry.kind !== 'request' && entry.kind !== 'resume') throw new Error('entry kind unknown');
    if (entry.state !== 'waiting' && entry.state !== 'admitted') throw new Error('entry state unknown');
    if (entry.keys !== undefined && (!Array.isArray(entry.keys) || !entry.keys.every((k) => typeof k === 'string'))) {
      throw new Error('entry keys is not a list of keys');
    }
    if (entry.nodeRequest !== undefined && !NODE_REQUEST_STATES.includes(entry.nodeRequest)) {
      throw new Error('entry node request state unknown');
    }
    if (entry.node !== undefined && (typeof entry.node !== 'string' || !entry.node)) {
      throw new Error('entry node is not a node id');
    }
    // A request is replayed as it arrived: one without its message could never run.
    if (entry.kind === 'request') {
      const m = entry.message as { channel?: unknown } | undefined;
      if (!m || typeof m !== 'object' || Array.isArray(m) || typeof m.channel !== 'string') {
        throw new Error('request entry has no replayable message');
      }
    }
  }
  return raw as UserTaskLedger;
}
