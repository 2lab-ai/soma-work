import type { MessageEvent } from './pipeline/types';

/**
 * Follow-up message queue — pure domain + state machine (U1 of `.prd/slack-agent-ui`).
 *
 * Why this exists: a user message that arrives while a turn is running must
 * neither be answered-and-consumed by the harness nor abort the live request.
 * It is parked here, shown as `Queue`, and dispatched later — either by the
 * drain at the next safe turn boundary (U4) or by an explicit `Send now`
 * reservation (U6). See `.prd/slack-agent-ui/ssot.md` §3.1–§3.5.
 *
 * Scope discipline (U1): NO Slack, network, env or filesystem access lives in
 * this file. Durability is an injected synchronous `save(snapshot)` boundary
 * that U2 implements on top of the repo's atomic temp+rename store pattern
 * (`somalib/permission/mcp-tool-grant-store.ts:121`, `rules/config.md` §3).
 * Persistence is committed BEFORE memory: `save` throwing leaves the queue
 * exactly as it was, so the UI receipt can never claim an item the disk lost.
 *
 * There is no timer, no auto-drain and no auto-replay in here. Every state
 * change is an explicit call from a caller that owns the execution boundary.
 */

/** Default per-session cap on pending (non-terminal) items. Overflow is rejected visibly (A15). */
export const FOLLOWUP_QUEUE_DEFAULT_CAPACITY = 100;

/** Stored as the `stateReason` of an item the user cancelled from the Queue panel. */
export const FOLLOWUP_CANCEL_DEFAULT_REASON = '사용자가 취소했습니다';

/**
 * `stateReason` of a row a restart cut before the model read it, put back in
 * line by the next boot (`settleRestartCut`, SSOT 2026-11-03).
 */
export const FOLLOWUP_REDELIVER_AFTER_RESTART_REASON = '재시작으로 전달되지 못해 다시 보냅니다';

/**
 * `stateReason` of a row a restart cut after the model had already read it —
 * the session's transcript says so — closed by the next boot (`settleRestartCut`).
 */
export const FOLLOWUP_READ_BEFORE_RESTART_REASON = '재시작 전에 모델이 읽었습니다';

/**
 * The note a restart appends to the reason of a row it took out of `steered`
 * (`RESTART_TRANSITIONS`): the model may have read it before the crash.
 */
export const FOLLOWUP_RESTART_STEERED_NOTE = '모델이 읽었는지 미확인';

export type FollowupItemState =
  | 'queued'
  | 'steered'
  | 'reserved'
  | 'claimed'
  | 'dispatched'
  | 'resolved'
  | 'failed'
  | 'uncertain'
  | 'paused'
  | 'cancelled';

/**
 * Execution context captured at enqueue time and replayed verbatim at dispatch.
 * The clicker of `Send now` is an authorization subject only — no field is
 * ever rewritten with the clicker's values (A30).
 */
export interface FollowupContext {
  /** Resolved working directory of the enqueueing turn, when the caller has one. */
  workingDirectory?: string;
}

export interface FollowupItem {
  /** Deterministic, stable across restarts: `<sessionKey>#<seq>`. */
  id: string;
  sessionKey: string;
  /** Monotone per session; survives rollback/retry so FIFO position is never lost. */
  seq: number;
  /**
   * Per-ITEM CAS version, bumped on every committed state change of this item.
   * Two tokens exist on purpose and they answer different questions:
   *   - `item.epoch`      — "is my view of THIS item current?" (lost-update guard)
   *   - `session.turnEpoch` — "is my button/write from the CURRENT turn generation?"
   *     (`ssot.md:116-120`, A12/A28)
   * A caller holding a button passes both; neither one substitutes for the other.
   */
  epoch: number;
  state: FollowupItemState;
  /** Slack event identity (`<channel>:<ts>`) — the dedup key for redelivery (A3). */
  eventKey: string;
  /** The original Slack payload, stored unmodified (text/files/author) (A14/A30). */
  message: MessageEvent;
  context: FollowupContext;
  enqueuedAt: number;
  updatedAt: number;
  /**
   * Why the item sits in its current state. A denied dispatch is
   * `state: 'queued'` + a reason (item stays in the queue, A13/A29); a freeze
   * is `state: 'paused'` and only an explicit resume clears it. The two are
   * never collapsed into one label.
   */
  stateReason?: string;
  /**
   * The `SDKUserMessage` uuid this item was pushed into the running turn's
   * input channel under (`steered`), and the ONLY handle the settlement events
   * carry back — the SDK never echoes a queue id (06 §6.6). Present exactly in
   * `steered` and in the `resolved` row a `markConsumed` produced, where it
   * stays as the receipt of which SDK message this item became; every other
   * transition clears it, so a uuid never names an item that is not the one the
   * SDK is holding (`enter`).
   */
  steerUuid?: string;
  /**
   * Evidence that THIS item's own turn reached the model: the first SDK event
   * of the run that dispatched it (`markDelivered`). `markDispatched` is not
   * that evidence — seconds of setup (lease, tenant key, MCP config) lie
   * between it and the SDK `query()`, and a stop in that window leaves words
   * the model never read.
   *
   * Kept through `uncertain` and the terminal states as history; cleared when
   * the item goes back to `queued`, so a retried run has to earn its own.
   * Read through {@link isFollowupDelivered} only: the loader does not
   * validate this advisory field (a malformed value must not fail the whole
   * queue closed), so anything but a finite number counts as "no evidence" —
   * the conservative answer.
   */
  deliveredAt?: number;
  /**
   * The `steerUuid` this row carried when a stop or a restart took it out of
   * `steered` (`freezeSessions`). History only — never a live handle: settlement
   * receipts look rows up by `steerUuid`, which the freeze cleared. The next
   * boot reads it to ask the session's transcript whether the model read the
   * message before the process went away (SSOT 2026-11-03). Cleared when the row
   * goes back to `queued`. Advisory like `deliveredAt`: the loader does not
   * validate it, and an older build ignores it.
   */
  cutSteerUuid?: string;
  /**
   * Since when this `queued` row waits only for its card's offline node ({@link FollowupQueue.setNodeWait}). The host
   * holds a message that waited a day; the wait is on the row because it goes on over a restart, while the row's other
   * times are not it: it may have waited behind a long turn before. A row that comes back in line for another reason
   * begins anew. Advisory like `deliveredAt`: the loader does not validate it, and an older build ignores it.
   */
  nodeWaitSince?: number;
  /**
   * A person let go what waited behind this `failed` row (Resume, the Retry of another one, …): the halt its failure
   * left is lifted, and a restart does not put it back. Advisory like `deliveredAt`; any change of state clears it.
   */
  letGo?: true;
}

/** Did this item's own turn reach the model? See `FollowupItem.deliveredAt`. */
export function isFollowupDelivered(item: Pick<FollowupItem, 'deliveredAt'>): boolean {
  return typeof item.deliveredAt === 'number' && Number.isFinite(item.deliveredAt);
}

export interface FollowupSessionSnapshot {
  sessionKey: string;
  nextSeq: number;
  /**
   * Turn-generation counter of the session (`ssot.md:116-120`). Advanced by
   * `beginTurn` at the start of EVERY dispatch — including a plain user message
   * that never touched the queue — and stamped into button payloads so a click
   * from an older generation is rejected as stale. When a bot-thread migration
   * ends, `raiseTurnEpochFloor` lifts the work-thread session to the slot's
   * counter so its next generation opens above every one the slot ever opened.
   * This is NOT `item.epoch`: see the two-token note on `FollowupItem.epoch`.
   */
  turnEpoch: number;
  /** Present while the session is frozen (stop / session end / restart). Blocks drain. */
  freeze?: { reason: string; at: number };
  items: FollowupItem[];
}

/** Plain JSON — this is exactly what U2 writes to disk. */
export interface FollowupQueueSnapshot {
  version: 1;
  sessions: FollowupSessionSnapshot[];
}

export type FollowupEnqueueResult =
  | { status: 'queued'; item: FollowupItem }
  | { status: 'duplicate'; item: FollowupItem }
  | { status: 'capacity'; capacity: number; pending: number };

/**
 * `stale-epoch` = the caller's view of the item is outdated; `stale-turn` = the
 * caller's button belongs to an earlier turn generation (`ssot.md:116-120`).
 * They are separate codes because the UI message differs: the first is a
 * lost race on one item, the second is a stale surface. `empty` is claim-only.
 * `busy` means another dispatch is already in flight for the session (single
 * winner). `frozen` means the session awaits an explicit resume. `capacity` is
 * the same visible ceiling `enqueue` enforces, reported from `retry`.
 */
export type FollowupOpFailure =
  | 'not-found'
  | 'stale-epoch'
  | 'stale-turn'
  | 'invalid-state'
  | 'busy'
  | 'frozen'
  | 'empty'
  | 'capacity';

export type FollowupOpResult = { ok: true; item: FollowupItem } | { ok: false; reason: FollowupOpFailure };

export interface FollowupQueueOptions {
  capacity?: number;
  /**
   * Durable sink for the about-to-be-committed snapshot. Synchronous on
   * purpose: the whole state machine is an in-process transaction, so there
   * is no await between check and commit and no mutex is needed. Throwing
   * aborts the transaction. The snapshot is frozen, and a session that did
   * not change is the same object as in the snapshot before it.
   */
  save?: (snapshot: FollowupQueueSnapshot) => void;
  /** Previously persisted state. Call `recover()` after restoring across a restart. */
  snapshot?: FollowupQueueSnapshot;
}

/**
 * Terminal = no longer occupies capacity and is NOT touched by session
 * cancellation. `ssot.md:157` enumerates exactly which states deletion cancels
 * (`queued`/`reserved`/`claimed`/`dispatched`/`paused`/`uncertain`) — `failed`
 * is deliberately absent, so a confirmed failure keeps its own reason as
 * history and never blocks new messages. `retry` (`ssot.md:150`) is its only
 * non-terminal exit.
 */
const TERMINAL_STATES: readonly FollowupItemState[] = ['resolved', 'failed', 'cancelled'];
/**
 * States a single-item Cancel may leave. `failed`/`uncertain` are included on
 * purpose — closing a known-bad item is the alternative to `retry` — while the
 * in-flight trio (`reserved`/`claimed`/`dispatched`) is deliberately absent:
 * aborting a running turn is the executor's job, not the queue's (§3.3).
 * `resolved`/`cancelled` are absent too, so history is never rewritten.
 */
const CANCELLABLE_STATES: readonly FollowupItemState[] = ['queued', 'paused', 'failed', 'uncertain'];
/**
 * `steered` is deliberately NOT in `CANCELLABLE_STATES`: the message is already
 * sitting in the SDK's own input queue, so cancelling it here would only
 * rewrite our row while the model still reads it (06 §3.4). The cancel path for
 * a steered item is `cancelSteered`, which the host calls **after** the SDK
 * confirmed `cancel_async_message`; a plain `cancelItem` keeps answering
 * `invalid-state` so the refusal is explicit instead of a silent lie.
 */
/**
 * A dispatch is being set up — blocks a competing `Send now` reservation.
 *
 * Exported because the dispatcher asks the same question about a session before
 * it steers (06 §3.2): while one of these is held, the turn a steer would push
 * into is the one `Send now` is about to kill. A second, hand-copied list is how
 * the two sides of that fence quietly drift apart.
 */
export const FOLLOWUP_PENDING_DISPATCH_STATES: readonly FollowupItemState[] = ['reserved', 'claimed'];
/**
 * Anything the executor may still be running — blocks a drain claim.
 *
 * `steered` is absent on purpose (06 §6.2): a steered item was handed to the
 * turn that is ALREADY running, so it is not a dispatch of ours and it must not
 * block one. Once that turn ends, a queued sibling is still drainable even
 * while the steered item waits for its consumption receipt — treating it as
 * in-flight would wedge the lane on an item no dispatch will ever settle.
 */
const IN_FLIGHT_STATES: readonly FollowupItemState[] = ['reserved', 'claimed', 'dispatched'];

/**
 * The states a freeze PARKS — the rows it exists to hold back (`freezeSessions`
 * writes exactly these, per `STOP_TRANSITIONS`/`RESTART_TRANSITIONS`).
 *
 * This is the SCOPE of a freeze, and it is a per-ITEM question, not a
 * per-session one. Everything the session held when it froze left `queued`, so
 * a `queued` row in a frozen session can only be a message that arrived AFTER
 * the freeze: it never ran, nothing about it is uncertain, and the pause has
 * nothing to protect it from. Holding those back was the 2026-09-17 live bug —
 * a thread frozen by a restart answered every new message with
 * "큐가 멈춰 있어 자동으로 실행되지 않습니다" and ran nothing until a Resume.
 *
 * Deliberately NOT a timestamp comparison (`enqueuedAt` vs `freeze.at`):
 * `Date.now()` has millisecond resolution, so a message enqueued in the same
 * millisecond as the freeze would be classified by a coin flip. The state IS
 * the record of what the freeze touched.
 *
 * Exported for the same reason as {@link FOLLOWUP_PENDING_DISPATCH_STATES}: the
 * renderer has to scope a freeze exactly as the gates here do (a control the
 * panel offers on a row the gates refuse is a button that can only fail), and a
 * second hand-copied list is how the two sides drift apart.
 */
export const FREEZE_PARKED_STATES: readonly FollowupItemState[] = ['paused', 'uncertain'];

/**
 * A freeze target: the state to enter, and optionally a note appended to the
 * freeze reason. The note exists for the one mapping whose STATE understates
 * what is known (`steered` on restart) — the row itself has to carry the doubt,
 * because nothing downstream can reconstruct it from `paused`.
 */
type FreezeTarget = FollowupItemState | { to: FollowupItemState; note: string };

/** States rewritten when a session is frozen; anything absent is left untouched. */
type FreezeTransitions = Partial<Record<FollowupItemState, FreezeTarget>>;

/**
 * stop / session end (`ssot.md:128-129`): a live process witnesses the event,
 * so an un-started `claimed` item is provably un-started → `paused`. Only the
 * items whose outcome nobody witnessed are `uncertain`.
 *
 * `steered` is one of them (review round 3). `freeze()` runs SYNCHRONOUSLY
 * inside the stop path, before the turn's settlement frame arrives, so at this
 * instant nobody knows whether the model already read the pushed message —
 * exactly the question `dispatched → uncertain` exists for. Calling it `paused`
 * would promise the user an un-run message and let `resume` replay it, which is
 * the double delivery the uuid dedup exists to stop.
 */
const STOP_TRANSITIONS: FreezeTransitions = {
  queued: 'paused',
  steered: 'uncertain',
  reserved: 'paused',
  claimed: 'paused',
  dispatched: 'uncertain',
};

/**
 * restart (`ssot.md:124`): nobody witnessed the crash, so `claimed` may already
 * have produced a query. `claimed` and `dispatched` both come back `uncertain`
 * — never blind-replayed.
 *
 * `steered` comes back `paused` (06 §4 S7): the SDK process that held the input
 * channel died with the restart, so nothing can still act on the message and
 * the uuid it was pushed under is meaningless to the next process. That is a
 * statement about the FUTURE, not about the past — the model may well have read
 * it before the crash — so the pause carries that doubt in its reason and only
 * an explicit resume puts it back in line.
 */
const RESTART_TRANSITIONS: FreezeTransitions = {
  queued: 'paused',
  steered: { to: 'paused', note: FOLLOWUP_RESTART_STEERED_NOTE },
  reserved: 'paused',
  claimed: 'uncertain',
  dispatched: 'uncertain',
};

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/** Freeze `value` and all it holds. Stops at what is frozen already, so a draft costs only the sessions it changed. */
function deepFreeze<T>(value: T): T {
  if (typeof value !== 'object' || value === null || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const held of Object.values(value)) deepFreeze(held);
  return value;
}

type FollowupFile = NonNullable<MessageEvent['files']>[number];

/** The types a pasted or uploaded file most often has, by name extension. */
const MIMETYPE_BY_EXTENSION: Readonly<Record<string, string>> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  heic: 'image/heic',
  svg: 'image/svg+xml',
  pdf: 'application/pdf',
  txt: 'text/plain',
  md: 'text/markdown',
  csv: 'text/csv',
  json: 'application/json',
  log: 'text/plain',
  mp4: 'video/mp4',
  mov: 'video/quicktime',
  m4a: 'audio/mp4',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
};

const filled = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '';

/**
 * A message's files as the store can keep them (SSOT 2026-11-06): Slack's
 * `files.info` answers right after an upload with an empty `mimetype`, and the
 * store rejected the whole snapshot for it — the message, text and all, was
 * never stored and the agent never saw it. A file's descriptive fields must
 * never cost the message, so blank ones are filled from what the file does
 * carry: the name from the id, the type from the name's extension, one URL from
 * the other, a missing size as 0. A file with neither an id nor any URL cannot
 * be fetched by anyone; it is left out and the message is kept.
 */
function storableFiles(files: readonly FollowupFile[]): FollowupFile[] {
  const kept: FollowupFile[] = [];
  for (const file of files) {
    const download = filled(file.url_private_download) ? file.url_private_download : file.url_private;
    if (!filled(file.id) || !filled(download)) continue;
    const name = filled(file.name) ? file.name : file.id;
    const dot = name.lastIndexOf('.');
    const extension = dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
    kept.push({
      ...file,
      name,
      mimetype: filled(file.mimetype)
        ? file.mimetype
        : (MIMETYPE_BY_EXTENSION[extension] ?? 'application/octet-stream'),
      filetype: filled(file.filetype) ? file.filetype : extension || 'binary',
      url_private: filled(file.url_private) ? file.url_private : download,
      url_private_download: download,
      size: typeof file.size === 'number' && Number.isFinite(file.size) ? file.size : 0,
    });
  }
  return kept;
}

/** `message` with its files made storable ({@link storableFiles}); a message without files is untouched. */
/** The edited message's 관리자 모드 flag follows the edit, never the words it replaced ({@link FollowupQueue.editQueued}). */
function withEditAdminMode(message: MessageEvent, adminMode: boolean): MessageEvent {
  const had = message.routeContext?.adminModeInstruction === true;
  if (had === adminMode) return message;
  const { adminModeInstruction: _old, ...route } = message.routeContext ?? {};
  const next = adminMode ? { ...route, adminModeInstruction: true } : route;
  const { routeContext: _route, ...rest } = message;
  return Object.keys(next).length > 0 ? { ...rest, routeContext: next } : rest;
}

/**
 * #1533 (review R2 of #1553) — the host's admission of a node card's replay covers its words only: edited words are new
 * words, which go through the owner-approval gate (the gate also binds the admission to the words it was made for).
 */
function withoutAdmittedReplay(message: MessageEvent): MessageEvent {
  const route = message.routeContext as Record<string, unknown> | undefined;
  if (!route || !('admittedReplay' in route)) return message;
  const { admittedReplay: _admitted, ...rest } = route;
  const { routeContext: _route, ...others } = message;
  return Object.keys(rest).length > 0 ? ({ ...others, routeContext: rest } as MessageEvent) : (others as MessageEvent);
}

function storableMessage(message: MessageEvent): MessageEvent {
  const copy = cloneJson(message);
  if (copy.files !== undefined) copy.files = storableFiles(copy.files);
  return copy;
}

/** The mark of a row a restart put back, which an edit keeps: the boot's later checks look for it. */
function putBackReason(item: FollowupItem): string | undefined {
  return item.stateReason === FOLLOWUP_REDELIVER_AFTER_RESTART_REASON ? item.stateReason : undefined;
}

/**
 * Items currently occupying a capacity slot. Single definition on purpose:
 * `enqueue` and `retry` are the only two doors into `queued`, so they must
 * count the ceiling identically — a second, slightly different tally is how a
 * terminal item ends up charged twice or not at all.
 */
function pendingCount(session: FollowupSessionSnapshot): number {
  return session.items.filter((item) => !TERMINAL_STATES.includes(item.state)).length;
}

/**
 * Identity invariants this module OWNS, checked once at load — it mints the
 * ids, so nobody else can guarantee they stay unique. Deliberately narrow: U2
 * validates the disk schema, this only rejects a snapshot that would make the
 * id/sequence space ambiguous (a lagging `nextSeq` mints a duplicate id, and
 * then every op silently hits the wrong item — the wrong person's message runs).
 *
 * Fail closed, never silently repaired: `rules/config.md:11` and `ssot.md:139-141`
 * both say a bad load must surface, not be quietly normalized away.
 */
function assertLoadableSnapshot(snapshot: FollowupQueueSnapshot): void {
  if (snapshot.version !== 1) {
    throw new Error(`FollowupQueue: unsupported snapshot version ${String(snapshot.version)} (expected 1)`);
  }
  const seenSessions = new Set<string>();
  for (const session of snapshot.sessions) {
    if (seenSessions.has(session.sessionKey)) {
      throw new Error(`FollowupQueue: duplicate session key ${session.sessionKey}`);
    }
    seenSessions.add(session.sessionKey);

    const ids = new Set<string>();
    const seqs = new Set<number>();
    let maxSeq = 0;
    for (const item of session.items) {
      if (ids.has(item.id)) throw new Error(`FollowupQueue: duplicate item id ${item.id}`);
      if (seqs.has(item.seq)) {
        throw new Error(`FollowupQueue: duplicate item seq ${item.seq} in ${session.sessionKey}`);
      }
      ids.add(item.id);
      seqs.add(item.seq);
      maxSeq = Math.max(maxSeq, item.seq);
    }
    if (!Number.isSafeInteger(session.nextSeq) || session.nextSeq <= maxSeq) {
      throw new Error(
        `FollowupQueue: nextSeq ${String(session.nextSeq)} is behind max seq ${maxSeq} in ${session.sessionKey}`,
      );
    }
    if (!Number.isSafeInteger(session.turnEpoch) || session.turnEpoch < 0) {
      throw new Error(`FollowupQueue: invalid turnEpoch ${String(session.turnEpoch)} in ${session.sessionKey}`);
    }
  }
}

export class FollowupQueue {
  readonly capacity: number;
  private readonly persist?: (snapshot: FollowupQueueSnapshot) => void;
  private state: FollowupQueueSnapshot;

  constructor(options: FollowupQueueOptions = {}) {
    const capacity = options.capacity ?? FOLLOWUP_QUEUE_DEFAULT_CAPACITY;
    if (!Number.isSafeInteger(capacity) || capacity < 1) {
      throw new Error(`FollowupQueue: capacity must be a positive integer, got ${String(capacity)}`);
    }
    this.capacity = capacity;
    this.persist = options.save;
    if (options.snapshot) assertLoadableSnapshot(options.snapshot);
    this.state = deepFreeze(options.snapshot ? cloneJson(options.snapshot) : { version: 1, sessions: [] });
  }

  /**
   * Current turn generation of the session (0 before the first dispatch).
   * Stamp it into every `Send now` button payload and into any deferred
   * surface write; compare on arrival to drop stale ones (A12/A28).
   */
  getTurnEpoch(sessionKey: string): number {
    return this.findSession(this.state, sessionKey)?.turnEpoch ?? 0;
  }

  /**
   * Open a new turn generation and persist it BEFORE the dispatch starts.
   * The host calls this for EVERY dispatch — drained item, `Send now`
   * promotion, and an ordinary user message that never entered the queue —
   * because a turn generation is a property of the session, not of an item.
   * The only method that OPENS a generation: `markDispatched` never advances
   * it, so a host that already called `beginTurn` can never be
   * double-incremented. The one other writer, `raiseTurnEpochFloor`, opens
   * nothing — it only moves the counter up to a generation already opened
   * elsewhere, so the NEXT `beginTurn` lands above it.
   */
  beginTurn(sessionKey: string): number {
    const next = this.draft();
    const session = this.ensureSession(next, sessionKey);
    session.turnEpoch += 1;
    this.commit(next);
    return session.turnEpoch;
  }

  /**
   * Lift the session's turn generation to at least `floor`, durably; never
   * lower it.
   *
   * Exists for the end of a bot-thread migration. While the pair is bound the
   * work-thread session has no generation of its own that matters — the host
   * reads the SLOT's counter for it — so once the binding goes, the work key's
   * own counter must already stand where the slot's does. Otherwise its next
   * `beginTurn` would hand out a number the slot already used, and a late write
   * stamped with that number would pass against the new turn (A28,
   * `ssot.md:116-120`).
   *
   * Lowering is refused for the same reason in the other direction: it would
   * re-open generations the session has already superseded. At or above `floor`
   * is a no-write no-op. Durable first like every transition here: a save that
   * throws leaves committed memory exactly as it was. Returns the session's
   * generation after the call.
   */
  raiseTurnEpochFloor(sessionKey: string, floor: number): number {
    if (!Number.isSafeInteger(floor) || floor < 0) {
      throw new Error(`FollowupQueue: turn epoch floor must be a non-negative integer, got ${String(floor)}`);
    }
    const current = this.findSession(this.state, sessionKey)?.turnEpoch ?? 0;
    if (current >= floor) return current;
    const next = this.draft();
    const session = this.ensureSession(next, sessionKey);
    session.turnEpoch = floor;
    this.commit(next);
    return session.turnEpoch;
  }

  /**
   * Park a follow-up message. Callers decide WHETHER to enqueue (the queue only
   * intervenes while a turn is running, A26) — this method only decides how the
   * item lands: accepted, deduped, or visibly rejected for capacity.
   */
  enqueue(sessionKey: string, message: MessageEvent, context: FollowupContext = {}): FollowupEnqueueResult {
    const eventKey = `${message.channel}:${message.ts}`;
    const existing = this.findSession(this.state, sessionKey);

    // History (resolved/cancelled included) is kept so a Slack redelivery after
    // the item was already handled still dedups instead of running twice.
    const duplicate = existing?.items.find((item) => item.eventKey === eventKey);
    if (duplicate) return { status: 'duplicate', item: cloneJson(duplicate) };

    const pending = existing ? pendingCount(existing) : 0;
    if (pending >= this.capacity) return { status: 'capacity', capacity: this.capacity, pending };

    const next = this.draft();
    const session = this.ensureSession(next, sessionKey);
    const seq = session.nextSeq;
    session.nextSeq = seq + 1;
    const now = Date.now();
    const item: FollowupItem = {
      id: `${sessionKey}#${seq}`,
      sessionKey,
      seq,
      epoch: 0,
      state: 'queued',
      eventKey,
      message: storableMessage(message),
      context: cloneJson(context),
      enqueuedAt: now,
      updatedAt: now,
    };
    session.items.push(item);
    this.commit(next);
    return { status: 'queued', item: cloneJson(item) };
  }

  /** Items in arrival order. Defensive clone — callers cannot reach queue state. */
  list(sessionKey: string): FollowupItem[] {
    const session = this.findSession(this.state, sessionKey);
    return session ? cloneJson(session.items) : [];
  }

  get(sessionKey: string, itemId: string): FollowupItem | undefined {
    const item = this.findSession(this.state, sessionKey)?.items.find((candidate) => candidate.id === itemId);
    return item ? cloneJson(item) : undefined;
  }

  /**
   * Is the Slack message `channel:ts` parked here and still going to run (or
   * running now)? A host that injected a message and needs to know whether
   * it is still ahead — the dashboard's model switch waits on its queued
   * `compact --yes` — asks this after `handleMessage` returns. An item a stop
   * or a restart froze (`paused`) or cut off mid-run (`uncertain`) runs again
   * only on an explicit resume / retry, so it is not pending.
   */
  holdsPending(channel: string, ts: string): boolean {
    const eventKey = `${channel}:${ts}`;
    return this.state.sessions.some((session) =>
      session.items.some(
        (item) =>
          item.eventKey === eventKey &&
          item.state !== 'uncertain' &&
          item.state !== 'paused' &&
          !TERMINAL_STATES.includes(item.state),
      ),
    );
  }

  /** Full persistable state (defensive clone). */
  snapshot(): FollowupQueueSnapshot {
    return cloneJson(this.state);
  }

  /**
   * One session's persistable state (defensive clone), or undefined when the queue has never held it. A reader of one
   * session asks this, not {@link snapshot}: the dashboard reads a session per card and the thread surface one per
   * render, and copying every session's queue for each (~0.5 MB on dev, 2026-11-24) held the event loop for seconds.
   */
  sessionSnapshot(sessionKey: string): FollowupSessionSnapshot | undefined {
    const session = this.findSession(this.state, sessionKey);
    return session ? cloneJson(session) : undefined;
  }

  /** Why the session is frozen, for the UI to show alongside the paused items (A17). */
  freezeReason(sessionKey: string): string | undefined {
    return this.findSession(this.state, sessionKey)?.freeze?.reason;
  }

  /**
   * FIFO claim of one item, called by the drain at a safe turn boundary (U4).
   * Never called from inside this module — the domain does not start work.
   *
   * Only `queued` items are candidates: a `steered` item was already handed to
   * the running turn, so claiming it here would deliver the same message twice
   * (06 §3.2, "중복 전달 금지"). It does not block the claim of a queued sibling
   * either — see `IN_FLIGHT_STATES`.
   *
   * A freeze does not block the claim by itself, because it does not need to:
   * every row it parked is `paused`/`uncertain` and therefore not a candidate
   * (`FREEZE_PARKED_STATES`). What is left `queued` in a frozen session arrived
   * after the freeze and is ordinary work. The `frozen` answer survives for the
   * case it actually describes — a frozen session with nothing but parked rows —
   * so the caller still says "waiting for Resume" instead of "empty".
   */
  claimNext(sessionKey: string): FollowupOpResult {
    const next = this.draft();
    const session = this.draftSession(next, sessionKey);
    if (!session) return { ok: false, reason: 'empty' };
    if (session.items.some((item) => IN_FLIGHT_STATES.includes(item.state))) return { ok: false, reason: 'busy' };

    const item = session.items.filter((candidate) => candidate.state === 'queued').sort((a, b) => a.seq - b.seq)[0];
    if (!item) return { ok: false, reason: session.freeze ? 'frozen' : 'empty' };

    this.enter(item, 'claimed');
    this.commit(next);
    return { ok: true, item: cloneJson(item) };
  }

  /**
   * `Send now`: take one specific queued item out of FIFO order. Allowed while
   * an earlier item is `dispatched` — that running turn is precisely what the
   * caller is about to interrupt — but not while another reservation or claim
   * is already setting up a dispatch (single winner, A12).
   *
   * `expectedTurnEpoch` is the generation stamped into the clicked button and
   * it is REQUIRED: an optional fence is no fence, because the one caller that
   * forgets it silently skips the stale-turn check and a button rendered turns
   * ago jumps the queue (`ssot.md:116-120`, A12/A28).
   */
  reserve(sessionKey: string, itemId: string, expectedEpoch: number, expectedTurnEpoch: number): FollowupOpResult {
    return this.mutate(sessionKey, itemId, expectedEpoch, (item, session) => {
      if (this.parkedByFreeze(session, item)) return 'frozen';
      if (expectedTurnEpoch !== session.turnEpoch) return 'stale-turn';
      if (item.state !== 'queued') return 'invalid-state';
      if (session.items.some((other) => FOLLOWUP_PENDING_DISPATCH_STATES.includes(other.state))) return 'busy';
      this.enter(item, 'reserved');
      return undefined;
    });
  }

  /** Reserved item goes straight to claimed — a reservation is never re-claimed through the drain. */
  promote(sessionKey: string, itemId: string, expectedEpoch: number): FollowupOpResult {
    return this.mutate(sessionKey, itemId, expectedEpoch, (item) => {
      if (item.state !== 'reserved') return 'invalid-state';
      this.enter(item, 'claimed');
      return undefined;
    });
  }

  /**
   * The fresh user dispatch actually started. Refuses while another item of the
   * session is still `dispatched`: §3.3 (`ssot.md:109-111`) requires the old
   * turn to be interrupted and torn down FIRST — settle it, roll it back, or
   * `markInterrupted` it. Two live dispatches would also make a later stop
   * label both items `uncertain`, which would be a lie about the torn-down one.
   *
   * Does not touch `turnEpoch` — `beginTurn` is the only method that opens a generation.
   */
  markDispatched(sessionKey: string, itemId: string, expectedEpoch: number): FollowupOpResult {
    return this.mutate(sessionKey, itemId, expectedEpoch, (item, session) => {
      if (item.state !== 'claimed') return 'invalid-state';
      if (session.items.some((other) => other.id !== item.id && other.state === 'dispatched')) return 'busy';
      this.enter(item, 'dispatched');
      return undefined;
    });
  }

  /**
   * `Send now` interrupt: the running item was torn down mid-flight, so its
   * outcome is unknown → `uncertain` (`ssot.md:154`). Unlike `freeze` this does
   * NOT freeze the session, which is what lets the reserved item be promoted
   * and dispatched in the same breath while the interrupted item keeps its
   * `user-interrupted` history (A10/A11). Only a confirmed result may later
   * pin it via `settle`.
   */
  markInterrupted(sessionKey: string, itemId: string, expectedEpoch: number, reason: string): FollowupOpResult {
    return this.mutate(sessionKey, itemId, expectedEpoch, (item) => {
      if (item.state !== 'dispatched') return 'invalid-state';
      this.enter(item, 'uncertain', reason);
      return undefined;
    });
  }

  /**
   * The running item's turn reached the model (its first SDK event). Records
   * the evidence {@link resumeInterrupted} needs and nothing else.
   *
   * NOT a state change, so the epoch does not move: the run that dispatched the
   * item holds that epoch as its settle token, and bumping it here would make
   * the run's own outcome look like a stale owner's. Idempotent — every leg of
   * a continuing turn reports again, and only the first one is the fact.
   */
  markDelivered(sessionKey: string, itemId: string, expectedEpoch: number): FollowupOpResult {
    const current = this.get(sessionKey, itemId);
    if (current?.state === 'dispatched' && current.epoch === expectedEpoch && isFollowupDelivered(current)) {
      return { ok: true, item: current };
    }
    return this.mutate(sessionKey, itemId, expectedEpoch, (item) => {
      if (item.state !== 'dispatched') return 'invalid-state';
      item.deliveredAt = Date.now();
      item.updatedAt = item.deliveredAt;
      return undefined;
    });
  }

  /**
   * `uncertain → dispatched`: the run that resumes the conversation after a
   * restart takes over an item whose own turn the restart cut.
   *
   * Not a replay. The item's words already reached the model — the delivery
   * evidence says so — and the resuming run continues that very conversation,
   * so the item's work is what that run carries on with. Leaving the row
   * `uncertain` meanwhile told the user it had not been sent and offered a
   * Retry that would deliver it a second time. As `dispatched` it belongs to
   * the resuming run, whose outcome then settles it exactly like any other
   * dispatch (`resolved` / `failed` / `uncertain` again), which is the
   * confirmed result `settle` was waiting for (`ssot.md` §3.5).
   *
   * Refused without delivery evidence (`invalid-state`): the words may never
   * have been read, and calling the row running would hide that. Refused while
   * another item of the session runs (`busy`), like `markDispatched` — the
   * snapshot gate allows one `dispatched` row per session, so a second one
   * would make the next load fail closed. Which
   * `uncertain` rows a restart cut is the caller's question — this only checks
   * what the queue itself knows.
   */
  resumeInterrupted(sessionKey: string, itemId: string, expectedEpoch: number): FollowupOpResult {
    return this.mutate(sessionKey, itemId, expectedEpoch, (item, session) => {
      if (item.state !== 'uncertain' || !isFollowupDelivered(item)) return 'invalid-state';
      if (session.items.some((other) => other.id !== item.id && other.state === 'dispatched')) return 'busy';
      this.enter(item, 'dispatched');
      // The row it was parked as has left, so the freeze may have nothing left to hold.
      this.settleFreeze(session);
      return undefined;
    });
  }

  /**
   * The next boot's verdict on a row a restart cut (SSOT 2026-11-03: a message
   * a restart kept from being processed is sent afterwards, unless a person
   * stopped the work):
   *
   * - `unread` — the model never read it (it was waiting, or its turn never got
   *   that far, or the transcript does not hold it): back to `queued` at its
   *   original seq, so the ordinary drain — or a steer into the resuming turn —
   *   delivers it. Not a blind replay: the caller only says `unread` with that
   *   evidence in hand.
   * - `read` — the session's transcript holds it: the model read it before the
   *   process went away, and the resumed conversation carries it. `resolved`.
   *
   * `paused`/`uncertain` only — the states a freeze parks. Which rows a restart
   * cut, and which ones a person stopped, is the caller's question; this only
   * checks what the queue itself knows. Lifts a freeze left with nothing to hold.
   */
  settleRestartCut(
    sessionKey: string,
    itemId: string,
    expectedEpoch: number,
    verdict: 'unread' | 'read',
  ): FollowupOpResult {
    return this.mutate(sessionKey, itemId, expectedEpoch, (item, session) => {
      if (!FREEZE_PARKED_STATES.includes(item.state)) return 'invalid-state';
      if (verdict === 'read') this.enter(item, 'resolved', FOLLOWUP_READ_BEFORE_RESTART_REASON);
      else this.stayInLine(item, FOLLOWUP_REDELIVER_AFTER_RESTART_REASON);
      this.settleFreeze(session);
      return undefined;
    });
  }

  /**
   * Record a CONFIRMED outcome. `uncertain` is accepted on purpose: an item
   * parked as `uncertain` by a stop or a restart is only ever pinned to
   * `resolved`/`failed` once the result is actually known (`ssot.md:129`).
   * That confirmation is the only exit from `uncertain` besides an explicit
   * `retry` — nothing here decides an outcome on its own.
   *
   * `claimed` is NOT accepted: the state machine (`05-slack-agent-ui-architecture.md:145-164`)
   * gives a claim no terminal edge, because nothing has run yet. A claim that
   * cannot proceed leaves through `rollback` (back to the same seq) or a
   * freeze — settling it here would invent an outcome for a dispatch that
   * never started.
   */
  settle(
    sessionKey: string,
    itemId: string,
    expectedEpoch: number,
    outcome: 'resolved' | 'failed',
    reason?: string,
  ): FollowupOpResult {
    return this.mutate(sessionKey, itemId, expectedEpoch, (item, session) => {
      if (item.state !== 'dispatched' && item.state !== 'uncertain') return 'invalid-state';
      this.enter(item, outcome, reason);
      // A confirmed `uncertain` row is the fourth way out of a parked state.
      this.settleFreeze(session);
      return undefined;
    });
  }

  /**
   * Give a reserved/claimed item back to the queue at its original position —
   * used when `canInterrupt` or dispatch-time authorization says no. The item
   * is NOT lost and NOT paused: it stays `queued` with a denial reason (A13/A29).
   */
  rollback(sessionKey: string, itemId: string, expectedEpoch: number, reason: string): FollowupOpResult {
    return this.mutate(sessionKey, itemId, expectedEpoch, (item) => {
      if (item.state !== 'reserved' && item.state !== 'claimed') return 'invalid-state';
      this.enter(item, 'queued', reason);
      return undefined;
    });
  }

  /**
   * Explicit requeue of a confirmed `failed` or an `uncertain` item. Never
   * automatic (A16).
   *
   * NOT refused while the session is frozen: a retry IS the explicit user
   * decision the freeze is waiting for, aimed at one specific row (A17). The
   * old session-level refusal ("resume first") made the panel's own Retry a
   * dead end on exactly the rows that need it — and `resume` does not even move
   * an `uncertain` item, so there was no other door. Nothing undrainable is
   * created either: {@link settleFreeze} lifts the freeze once the last parked
   * row has left, and until then `claimNext` still only sees `queued` rows.
   *
   * Retrying a TERMINAL item (`failed`) re-admits it into the pending set, so
   * it faces the same visible ceiling as a fresh message (§3.1) — otherwise
   * retry is a side door around capacity. An `uncertain` item is already
   * counted, so it is let through even at a full queue.
   */
  retry(sessionKey: string, itemId: string, expectedEpoch: number): FollowupOpResult {
    return this.mutate(sessionKey, itemId, expectedEpoch, (item, session) => {
      if (item.state !== 'failed' && item.state !== 'uncertain') return 'invalid-state';
      if (TERMINAL_STATES.includes(item.state) && pendingCount(session) >= this.capacity) return 'capacity';
      this.enter(item, 'queued');
      this.settleFreeze(session);
      return undefined;
    });
  }

  /**
   * Edit = the user edited their own Slack message (06 §3.4/D3): the stored
   * text is replaced in place, nothing else is. There is no edit UI — the Slack
   * edit IS the edit — so this is the one write that changes `message` after
   * the enqueue, and it changes ONLY `text`: author, files, `eventKey` and
   * `seq` stay the original event's (A30), so the item keeps its FIFO position
   * and its dedup identity.
   *
   * `queued` only. A `steered` item is already sitting in the SDK's input queue
   * under a uuid, so rewriting our row would leave the model reading the OLD
   * text while the panel shows the new one; everything in flight or terminal is
   * refused for the same reason (`invalid-state`), and the caller says so
   * instead of silently editing nothing.
   *
   * The epoch still bumps even though the STATE is unchanged: a control
   * rendered against the previous text must not act on the new one (A12/A28).
   */
  editQueued(
    sessionKey: string,
    itemId: string,
    expectedEpoch: number,
    text: string,
    /**
     * Z 2026-11-27 — the edit was made by an admin in 관리자 모드 (the dashboard route checked it). New words carry the
     * mode only then: an edit made without it — or any Slack edit — drops the flag the old words had.
     */
    opts: { adminModeInstruction?: boolean } = {},
  ): FollowupOpResult {
    return this.mutate(sessionKey, itemId, expectedEpoch, (item) => {
      if (item.state !== 'queued') return 'invalid-state';
      item.message = withoutAdmittedReplay(
        withEditAdminMode({ ...item.message, text }, opts.adminModeInstruction === true),
      );
      this.stayInLine(item, putBackReason(item) ?? '편집됨');
      return undefined;
    });
  }

  /**
   * Attach files that arrived late to a `queued` item — the same message's
   * attachments delivered in a second Slack envelope (`app_mention` can omit
   * them; `file_share` carries them). `queued` only, for the reason
   * {@link editQueued} gives: anything handed over keeps what was handed over.
   * Files already on the item are kept; the epoch bumps like an edit.
   */
  attachFilesQueued(
    sessionKey: string,
    itemId: string,
    expectedEpoch: number,
    files: NonNullable<MessageEvent['files']>,
  ): FollowupOpResult {
    return this.mutate(sessionKey, itemId, expectedEpoch, (item) => {
      if (item.state !== 'queued') return 'invalid-state';
      item.message = { ...item.message, files: [...(item.message.files ?? []), ...storableFiles(cloneJson(files))] };
      this.stayInLine(item, putBackReason(item) ?? '첨부 추가됨');
      return undefined;
    });
  }

  // ------------------------------------------------------------- auto-steering
  //
  // `steered` = "pushed into the RUNNING turn's SDK input channel; the model has
  // not necessarily read it yet" (06 §3.1). It is the one state this queue does
  // not own the execution of: the message is in the SDK's queue, and the only
  // handle that comes back is the uuid it was pushed under, so the three
  // settlement doors below (`markConsumed`/`unsteer`/`cancelSteered`) exist to
  // translate an SDK fact into a queue transition — never to guess one.

  /**
   * `queued → steered`: the caller is about to push this item into the live
   * turn's input channel under `uuid`. Persisted BEFORE the push (the usual
   * durable-first rule) so a push that lands while we crash is still explained
   * by the stored row instead of vanishing.
   *
   * Refused for an item the freeze PARKED — that one is waiting for an explicit
   * resume (A17/A29). Not refused for a message that arrived after the freeze:
   * the turn it is being pushed into is alive right now, and the pause was never
   * about this message (`FREEZE_PARKED_STATES`). Refused unless the item is
   * `queued`: re-steering a steered item is exactly the double delivery `uuid`
   * dedup exists to stop.
   */
  steer(sessionKey: string, itemId: string, expectedEpoch: number, uuid: string): FollowupOpResult {
    return this.mutate(sessionKey, itemId, expectedEpoch, (item, session) => {
      if (this.parkedByFreeze(session, item)) return 'frozen';
      if (item.state !== 'queued') return 'invalid-state';
      this.enter(item, 'steered', 'steered');
      item.steerUuid = uuid;
      return undefined;
    });
  }

  /**
   * The SDK confirmed the model took the message (06 §6.6): `steered → resolved`
   * with a `consumed` reason. Terminal, so the item stops occupying capacity and
   * leaves the live queue — it is history, not a dispatch of ours, and no
   * `settle` will ever follow it.
   *
   * Addressed by uuid, not by item id, because the uuid is the only identity the
   * SDK's receipt carries. The uuid is KEPT on the resolved row, which is what
   * makes a redelivered settlement event answer `invalid-state` (already
   * consumed) instead of the misleading `not-found`.
   */
  markConsumed(sessionKey: string, uuid: string): FollowupOpResult {
    return this.mutateBySteerUuid(sessionKey, uuid, (item) => {
      if (item.state !== 'steered') return 'invalid-state';
      this.enter(item, 'resolved', 'consumed');
      item.steerUuid = uuid;
      return undefined;
    });
  }

  /**
   * `resolved (consumed) → queued`: the turn that read the message failed AND
   * its error handling dropped the SDK session, so the transcript the message
   * was written into is gone and the next turn starts a new conversation
   * (06 §6.12). A failed turn alone does not reopen a read row — the next turn
   * resumes the transcript that holds it.
   *
   * Only a row `markConsumed` closed under this very uuid: any other `resolved`
   * row is somebody else's verdict. Back at its original seq, the uuid dropped —
   * exactly where {@link unsteer} leaves a row the model never read. Not held to
   * capacity: the row was pending until moments ago, and refusing it here is
   * the loss this door exists to prevent.
   */
  reopenConsumed(sessionKey: string, uuid: string, reason?: string): FollowupOpResult {
    return this.mutateBySteerUuid(sessionKey, uuid, (item) => {
      if (item.state !== 'resolved' || item.stateReason !== 'consumed') return 'invalid-state';
      this.enter(item, 'queued', reason);
      return undefined;
    });
  }

  /**
   * `steered → queued`: the push did not stick, or the turn ended with the
   * message still sitting unread in the SDK queue (`still_queued`, 06 §3.2 S3).
   * The item returns to its original seq — FIFO position is never lost — and the
   * uuid is dropped, so the ordinary drain owns it again and no stale receipt
   * can re-settle it.
   */
  unsteer(sessionKey: string, uuid: string, reason?: string): FollowupOpResult {
    return this.mutateBySteerUuid(sessionKey, uuid, (item) => {
      if (item.state !== 'steered') return 'invalid-state';
      this.enter(item, 'queued', reason);
      return undefined;
    });
  }

  /**
   * End-of-turn sweep: every item still `steered` in this session goes back to
   * `queued` (uuid cleared) in ONE transaction, and the moved items are
   * returned so the caller can report each one.
   *
   * Why a sweep exists at all: `steered` is the only state whose exit depends on
   * a receipt this process does not produce. A settlement frame that never names
   * an item — a turn killed mid-flight, a frame the SDK dropped — would leave it
   * `steered` forever, and `steered` is invisible to the drain (`claimNext`
   * takes `queued` only). The host calls this when the turn it steered into is
   * over: after that instant no receipt can legitimately arrive, so anything
   * still holding the state was never witnessed and belongs back in line.
   *
   * Not a settlement of its own: it claims nothing about whether the model read
   * the message — it only restores drainability, which is why the caller passes
   * the reason the panel will show.
   */
  unsteerAll(sessionKey: string, reason: string): FollowupItem[] {
    const next = this.draft();
    const session = this.draftSession(next, sessionKey);
    if (!session) return [];
    const moved = session.items.filter((item) => item.state === 'steered');
    if (moved.length === 0) return []; // nothing to commit — no write, no epoch bump
    for (const item of moved) this.enter(item, 'queued', reason);
    this.commit(next);
    return cloneJson(moved);
  }

  /**
   * Cancel of a steered item — allowed ONLY once the SDK confirmed
   * `cancel_async_message(uuid)`, which is why it is a separate door from
   * `cancelItem` (06 §3.4). This queue cannot dequeue the SDK's copy, so a
   * cancel that is not backed by that confirmation would mark the item
   * `cancelled` here while the model still reads it.
   *
   * Keyed by item id + `expectedEpoch` like every other panel operation: the
   * caller is a user action holding a rendered control, not an SDK receipt.
   */
  cancelSteered(sessionKey: string, itemId: string, expectedEpoch: number, reason?: string): FollowupOpResult {
    return this.mutate(sessionKey, itemId, expectedEpoch, (item) => {
      if (item.state !== 'steered') return 'invalid-state';
      this.enter(item, 'cancelled', reason ?? FOLLOWUP_CANCEL_DEFAULT_REASON);
      return undefined;
    });
  }

  /**
   * stop / session end / ASK gate: freeze the session and settle each item into
   * a state instead of replaying it. A live process is observing this event, so
   * a `claimed` item is known not to have started yet → `paused`; the items
   * whose outcome nobody witnessed — the one that was running and the ones
   * pushed into its input channel — become `uncertain` (`ssot.md:128-129`,
   * A17/A31). See `STOP_TRANSITIONS`.
   */
  freeze(sessionKey: string, reason: string, opts: { claimParked?: boolean } = {}): void {
    this.freezeSessions(reason, (session) => session.sessionKey === sessionKey, STOP_TRANSITIONS, opts.claimParked);
  }

  /**
   * Whether the card's node is what the session's `queued` rows wait for now ({@link FollowupItem.nodeWaitSince}): a row
   * whose wait begins gets the time, and all lose it once the node keeps them no more. No state change — no epoch moves,
   * a button stays good — and no write when nothing changes.
   */
  setNodeWait(sessionKey: string, waits: boolean): void {
    this.note(
      sessionKey,
      (item) => item.state === 'queued' && (item.nodeWaitSince !== undefined) !== waits,
      (item) => {
        item.nodeWaitSince = waits ? Date.now() : undefined;
      },
    );
  }

  /** The halt of the session's `failed` rows is lifted ({@link FollowupItem.letGo}). No state change, like the above. */
  letGoOfFailed(sessionKey: string): void {
    this.note(
      sessionKey,
      (item) => item.state === 'failed' && !item.letGo,
      (item) => {
        item.letGo = true;
      },
    );
  }

  /** Note something on the rows `applies` picks, in one write — none when it picks none. */
  private note(
    sessionKey: string,
    applies: (item: FollowupItem) => boolean,
    write: (item: FollowupItem) => void,
  ): void {
    if (!this.state.sessions.some((s) => s.sessionKey === sessionKey && s.items.some(applies))) return;
    const next = this.draft();
    this.draftSession(next, sessionKey)?.items.filter(applies).forEach(write);
    this.commit(next);
  }

  /** The only way out of `paused` — explicit user action (A17). Queue history is untouched. */
  resume(sessionKey: string): void {
    const next = this.draft();
    const session = this.draftSession(next, sessionKey);
    if (!session) return;
    session.freeze = undefined;
    for (const item of session.items) {
      if (item.state === 'paused') this.enter(item, 'queued');
    }
    this.commit(next);
  }

  /**
   * Park the named `queued` rows (`queued` → `paused`, `reason` on each) and freeze the session if it is not frozen
   * already — one write. The rows a freeze holds are its parked rows, so this is a freeze scoped to rows the caller
   * chose (04 A42: a person's newer message ran ahead of them), where {@link freeze} takes every row a stop leaves.
   * A row that is not `queued` (any more) is left as it is. Returns the rows it parked, as they are now.
   */
  parkItems(sessionKey: string, itemIds: readonly string[], reason: string): FollowupItem[] {
    const next = this.draft();
    const session = this.draftSession(next, sessionKey);
    if (!session) return [];
    const parked = session.items.filter((item) => item.state === 'queued' && itemIds.includes(item.id));
    if (parked.length === 0) return []; // nothing to commit — no write, no epoch bump
    for (const item of parked) this.enter(item, 'paused', reason);
    session.freeze ??= { reason, at: Date.now() };
    this.commit(next);
    return cloneJson(parked);
  }

  /**
   * One `paused` row back in line — the explicit act on THAT row (A17): a person pressed Send now on it. The
   * session's other parked rows stay where they are; Resume is still the door for all of them. The freeze ends with
   * its last parked row (`settleFreeze`), in the same write.
   *
   * Only `paused`: an `uncertain` row's door is Retry (its effect is unknown, R6).
   */
  resumeItem(sessionKey: string, itemId: string, expectedEpoch: number): FollowupOpResult {
    return this.mutate(sessionKey, itemId, expectedEpoch, (item, session) => {
      if (item.state !== 'paused') return 'invalid-state';
      this.enter(item, 'queued');
      this.settleFreeze(session);
      return undefined;
    });
  }

  /**
   * Process restart — deliberately NOT the same mapping as stop. After a crash
   * nobody observed what the claim did, so `claimed` is not provably unstarted
   * and comes back `uncertain` together with `dispatched` (`ssot.md:124`, A16).
   * `queued`/`reserved` come back `paused`, a confirmed `failed` stays `failed`,
   * and a session that had work in flight stays frozen until the user explicitly
   * resumes (A16/A21).
   *
   * Only sessions that still hold a NON-terminal item are frozen. A freeze is
   * the thing that holds items back, so a session whose queue is nothing but
   * history (or is empty) has nothing to hold: freezing it only makes the next
   * message the user sends wait for a Resume they were never told to press —
   * the 2026-09-17 live bug. Same rule the stop path already applies before it
   * freezes (`slack-handler.ts:3614`).
   */
  recover(reason: string): void {
    this.freezeSessions(
      reason,
      (session) => session.items.some((item) => !TERMINAL_STATES.includes(item.state)),
      RESTART_TRANSITIONS,
    );
    // A freeze that holds nothing back (written by an earlier build, or left
    // behind once its rows were cancelled) must not survive the restart: it
    // would only put a stale "재시작 전 항목" banner on a thread with no such item.
    const next = this.draft();
    let changed = false;
    for (const [index, { freeze }] of this.state.sessions.entries()) {
      if (!freeze) continue;
      const session = this.draftAt(next, index);
      this.settleFreeze(session);
      if (!session.freeze) changed = true;
    }
    if (changed) this.commit(next);
  }

  /**
   * Per-item Cancel from the Queue panel. The item becomes `cancelled` — a
   * terminal state that stays visible as history (A18) and gives its capacity
   * slot back exactly like a confirmed `failed` does.
   *
   * NOT allowed on `reserved`/`claimed`/`dispatched`: a turn that is already
   * being set up or running is torn down through the dispatch path
   * (`rollback`/`markInterrupted`), never by a queue write behind its back
   * (`ssot.md:109-111`). The panel still SHOWS Cancel there so the refusal is
   * an explicit `invalid-state` answer instead of a missing control.
   *
   * A freeze does not block this: `paused` items only exist while the session
   * is frozen, so gating on the freeze would make them uncancellable.
   */
  cancelItem(sessionKey: string, itemId: string, expectedEpoch: number, reason?: string): FollowupOpResult {
    return this.mutate(sessionKey, itemId, expectedEpoch, (item, session) => {
      if (!CANCELLABLE_STATES.includes(item.state)) return 'invalid-state';
      // A blank reason is a MISSING reason: storing `''` would leave the panel's
      // history line saying only `cancelled`, with no who and no why.
      this.enter(item, 'cancelled', reason?.trim() || FOLLOWUP_CANCEL_DEFAULT_REASON);
      this.settleFreeze(session);
      return undefined;
    });
  }

  /** Session deletion: cancel visibly, keep the history (A18). */
  cancelSession(sessionKey: string, reason: string): void {
    const next = this.draft();
    const session = this.draftSession(next, sessionKey);
    if (!session) return;
    for (const item of session.items) {
      if (!TERMINAL_STATES.includes(item.state)) this.enter(item, 'cancelled', reason);
    }
    this.settleFreeze(session);
    this.commit(next);
  }

  /**
   * Is this item one of the rows the session's freeze is holding back?
   *
   * The single definition of a freeze's SCOPE, asked by every gate that used to
   * ask `if (session.freeze)`. A session-level answer conflated two different
   * items: the restored/stopped row the user must decide about, and the message
   * they sent afterwards into a session that is still running (A29 — a pause and
   * a live message never share a sentence).
   */
  private parkedByFreeze(session: FollowupSessionSnapshot, item: FollowupItem): boolean {
    return session.freeze !== undefined && FREEZE_PARKED_STATES.includes(item.state);
  }

  /**
   * Drop a freeze that has nothing left to hold.
   *
   * A freeze IS its parked rows ({@link parkedByFreeze}). Once the last one has
   * left — resumed, retried, cancelled one by one or with the session — the
   * session is frozen in name only, and that name is not harmless: the panel
   * keeps showing a banner the user cannot clear, `claimNext` answers `frozen`
   * instead of `empty`, and the host reads "this thread is stopped" off a queue
   * that holds nothing but ordinary work.
   *
   * Called on the not-yet-committed session INSIDE the transaction that moved
   * the last row, so the freeze and the row it was holding disappear in one
   * durable write — never in two, with a crash in between.
   */
  private settleFreeze(session: FollowupSessionSnapshot): void {
    if (!session.freeze) return;
    if (session.items.some((item) => FREEZE_PARKED_STATES.includes(item.state))) return;
    session.freeze = undefined;
  }

  /**
   * `claimParked` — a person's stop: a row an earlier freeze (a restart) left
   * parked takes this stop's reason too, so the next boot reads the person's
   * decision off it instead of the restart's and does not send it again
   * (SSOT 2026-11-03: "작업이 중단된거 아니면").
   */
  private freezeSessions(
    reason: string,
    selector: (session: FollowupSessionSnapshot) => boolean,
    transitions: FreezeTransitions,
    claimParked = false,
  ): void {
    const next = this.draft();
    const at = Date.now();
    let found = false;
    for (const [index, committed] of this.state.sessions.entries()) {
      if (!selector(committed)) continue;
      found = true;
      const session = this.draftAt(next, index);
      session.freeze = { reason, at };
      for (const item of session.items) {
        const target = transitions[item.state];
        if (!target) {
          if (claimParked && FREEZE_PARKED_STATES.includes(item.state) && item.stateReason !== reason) {
            this.enter(item, item.state, reason);
          }
          continue;
        }
        const cutSteerUuid = item.state === 'steered' ? item.steerUuid : undefined;
        if (typeof target === 'string') this.enter(item, target, reason);
        else this.enter(item, target.to, `${reason} — ${target.note}`);
        // The live handle is gone (`enter`); the uuid stays as the record the next boot checks.
        if (cutSteerUuid) item.cutSteerUuid = cutSteerUuid;
      }
    }
    if (found) this.commit(next);
  }

  /**
   * One transaction: locate, check the epoch token, apply, bump the epoch,
   * persist, then swap memory. A stale token rejects late writes from a
   * superseded turn without touching state (A12/A28).
   */
  private mutate(
    sessionKey: string,
    itemId: string,
    expectedEpoch: number,
    apply: (item: FollowupItem, session: FollowupSessionSnapshot) => FollowupOpFailure | undefined,
  ): FollowupOpResult {
    const next = this.draft();
    const session = this.draftSession(next, sessionKey);
    const item = session?.items.find((candidate) => candidate.id === itemId);
    if (!session || !item) return { ok: false, reason: 'not-found' };
    if (item.epoch !== expectedEpoch) return { ok: false, reason: 'stale-epoch' };

    const failure = apply(item, session);
    if (failure) return { ok: false, reason: failure };

    this.commit(next);
    return { ok: true, item: cloneJson(item) };
  }

  /**
   * Same transaction as `mutate`, addressed by the uuid the item was steered
   * under instead of by item id. There is no epoch CAS here on purpose: the
   * caller is an SDK settlement receipt, not a rendered control, and the uuid is
   * itself a single-use token minted for exactly one push. `not-found` covers
   * both "no such session" and "no item carries that uuid" — including an item
   * that already left `steered` through a freeze, which clears it.
   */
  private mutateBySteerUuid(
    sessionKey: string,
    uuid: string,
    apply: (item: FollowupItem, session: FollowupSessionSnapshot) => FollowupOpFailure | undefined,
  ): FollowupOpResult {
    const next = this.draft();
    const session = this.draftSession(next, sessionKey);
    const item = session?.items.find((candidate) => candidate.steerUuid === uuid);
    if (!session || !item) return { ok: false, reason: 'not-found' };

    const failure = apply(item, session);
    if (failure) return { ok: false, reason: failure };

    this.commit(next);
    return { ok: true, item: cloneJson(item) };
  }

  /**
   * State change on a not-yet-committed item: new state, fresh epoch, reason.
   *
   * Clearing `steerUuid` is part of the transition, not of each call site: an
   * item that is no longer `steered` must not stay addressable by the uuid the
   * SDK holds, or a late receipt would settle a row that has since been paused,
   * requeued or cancelled. The two transitions that legitimately keep the uuid
   * (`steer`, `markConsumed`) re-set it right after calling this.
   */
  private enter(item: FollowupItem, state: FollowupItemState, reason?: string): void {
    item.state = state;
    item.stateReason = reason;
    item.steerUuid = undefined;
    item.letGo = undefined;
    // Back in line means a new run will carry it: that run earns its own
    // delivery evidence (`FollowupItem.deliveredAt`), and a new steer its own uuid.
    if (state === 'queued') {
      item.deliveredAt = undefined;
      item.cutSteerUuid = undefined;
      item.nodeWaitSince = undefined;
    }
    item.epoch += 1;
    item.updatedAt = Date.now();
  }

  /** `enter('queued')` for a row that did not leave its place: its wait for the node goes on. */
  private stayInLine(item: FollowupItem, reason: string): void {
    const { nodeWaitSince } = item;
    this.enter(item, 'queued', reason);
    item.nodeWaitSince = nodeWaitSince;
  }

  /**
   * Durable first, memory second. If the sink throws, committed memory still
   * holds the previous state and the caller's transaction never happened.
   *
   * What is committed is frozen, so neither the sink nor a later transition can
   * change it, and the sink needs no copy. A session no transition touched is
   * the same object as in the commit before: a sink may skip it by identity.
   */
  private commit(next: FollowupQueueSnapshot): void {
    deepFreeze(next);
    this.persist?.(next);
    this.state = next;
  }

  /**
   * A transaction's working copy: a new list of the committed sessions. Take a
   * session to change through {@link draftSession} or {@link ensureSession}.
   * Sessions stay in the queue for good, so a step must not cost all of them.
   */
  private draft(): FollowupQueueSnapshot {
    return { ...this.state, sessions: [...this.state.sessions] };
  }

  /** The draft's own copy of one session, put in place of the committed one. */
  private draftSession(next: FollowupQueueSnapshot, sessionKey: string): FollowupSessionSnapshot | undefined {
    const index = next.sessions.findIndex((session) => session.sessionKey === sessionKey);
    return index < 0 ? undefined : this.draftAt(next, index);
  }

  private draftAt(next: FollowupQueueSnapshot, index: number): FollowupSessionSnapshot {
    const copy = cloneJson(next.sessions[index]);
    next.sessions[index] = copy;
    return copy;
  }

  private findSession(snapshot: FollowupQueueSnapshot, sessionKey: string): FollowupSessionSnapshot | undefined {
    return snapshot.sessions.find((session) => session.sessionKey === sessionKey);
  }

  private ensureSession(snapshot: FollowupQueueSnapshot, sessionKey: string): FollowupSessionSnapshot {
    const existing = this.draftSession(snapshot, sessionKey);
    if (existing) return existing;
    const created: FollowupSessionSnapshot = { sessionKey, nextSeq: 1, turnEpoch: 0, items: [] };
    snapshot.sessions.push(created);
    return created;
  }
}
