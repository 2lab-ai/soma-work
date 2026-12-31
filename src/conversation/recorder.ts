import { stripEchoedDisplayLangTag } from '@soma/common/i18n';
import type { AssistantSpeech } from '@soma/slack/pipeline/stream-executor';
import { randomUUID } from 'crypto';
import { Logger } from '../logger';
import { getMetricsEmitter } from '../metrics/event-emitter';
import { isClientRef } from './client-ref';
import { answerText, type LiveAnswer, type SaidPart, settledParts, unsaidOf } from './live-answer';
import { ConversationStorage } from './storage';
import { generateSessionSummaryTitle, type SessionSummaryTitleLinks, summarizeResponse } from './summarizer';
import type { ConversationRecord, ConversationTurn, TurnCompaction, TurnOrigin } from './types';
import { getUserMediaStore, type TurnAttachment, type UserMediaFile } from './user-media';

const logger = new Logger('ConversationRecorder');

// Singleton storage instance
let storage: ConversationStorage | null = null;

// In-memory cache of active conversations with LRU eviction (keyed by conversationId)
const MAX_CACHE_SIZE = 100;
const activeConversations = new Map<string, ConversationRecord>();

// Per-conversation write locks to serialize disk writes and prevent race conditions
const writeLocks = new Map<string, Promise<void>>();

// One disk read per conversation at a time: concurrent cold reads share it, so
// two snapshots of the same conversation can never both be live.
const pendingLoads = new Map<string, Promise<ConversationRecord | null>>();

// Saves not yet on disk, per conversation. An entry here is never evicted from
// the cache — otherwise the next cold read could load the pre-save file and
// publish it over the writes still in flight.
const savesInFlight = new Map<string, number>();

// Whose words the conversation grows by now (.prd/49 §4): the turn that began last, until it ends. While its answer is
// open the conversation stays in the cache — its last words may not be on disk yet.
const speaking = new Map<string, Speech>();
const liveSaves = new Map<string, NodeJS.Timeout>();
/** Words said on the way are written at most this late: a turn can say many things a minute, each write is the file. */
const LIVE_SAVE_MS = 2_000;

// Optional callback fired after each turn is recorded
let _onTurnRecorded: ((conversationId: string, turn: ConversationTurn) => void) | null = null;

// Optional callback fired when a summary is generated for an assistant turn.
// Used to update session title on Slack thread header.
let _onSummaryGenerated: ((conversationId: string, turn: ConversationTurn, summaryTitle: string) => void) | null = null;

// Dashboard v2.1 — session summary title bridge. Populated by the app at
// startup to wire the recorder ↔ session-registry without a cyclical import.
// Returned object is a live pointer into the session; mutations are visible
// to subsequent reads.
export interface SessionTitleBridgeSnapshot {
  sessionKey: string;
  userMessages: string[];
  lastAssistantTurnId?: string;
  summaryTitleLastUpdatedAtMs?: number;
  links?: SessionSummaryTitleLinks;
  /** The session's user (initiator, else owner): the title call is metered under their own llmux key. */
  tenantUserId?: string;
  /** The session's model: the summary / title aux tiers follow its provider. */
  mainModel?: string;
}
export interface SessionTitleBridge {
  getSnapshot(conversationId: string): SessionTitleBridgeSnapshot | null;
  setLastAssistantTurnId(conversationId: string, turnId: string): void;
  applyTitle(sessionKey: string, title: string, turnId: string, model: 'haiku' | 'sonnet'): void;
}
let _sessionTitleBridge: SessionTitleBridge | null = null;
export function setSessionTitleBridge(bridge: SessionTitleBridge | null): void {
  _sessionTitleBridge = bridge;
}

// In-flight summary-title generation guard (module-level Map).
// Key: sessionKey. Drop additional requests while one is pending so
// simultaneous turns trigger at most one LLM call per session.
const _summaryTitleInFlight = new Map<string, Promise<void>>();

// 60s debounce between successful title regenerations.
const SUMMARY_TITLE_DEBOUNCE_MS = 60_000;
// Minimum user-message count before we attempt title generation.
const SUMMARY_TITLE_MIN_USER_MSG = 3;

/**
 * Set a callback that fires after each turn is recorded.
 * Used by the dashboard to broadcast real-time conversation updates.
 */
export function setOnTurnRecordedCallback(fn: (conversationId: string, turn: ConversationTurn) => void): void {
  _onTurnRecorded = fn;
}

/**
 * Set a callback that fires when summary generation completes.
 * Used to update session title on Slack and broadcast summary to dashboard.
 */
export function setOnSummaryGeneratedCallback(
  fn: (conversationId: string, turn: ConversationTurn, summaryTitle: string) => void,
): void {
  _onSummaryGenerated = fn;
}

/**
 * Serialize save operations per conversation to prevent race conditions.
 * Each conversation's writes are queued so only one writeFile runs at a time.
 */
async function serializedSave(conversationId: string, record: ConversationRecord): Promise<void> {
  await inWriteChain(conversationId, () => getStorage().save(record));
}

/**
 * Run `task` in this conversation's write chain: after every write queued
 * before it has landed on disk, and before any write queued after it.
 */
async function inWriteChain<T>(conversationId: string, task: () => Promise<T>): Promise<T> {
  savesInFlight.set(conversationId, (savesInFlight.get(conversationId) ?? 0) + 1);
  const previous = writeLocks.get(conversationId) || Promise.resolve();
  const current = previous.then(task);
  writeLocks.set(
    conversationId,
    current.then(
      () => undefined,
      (err) => {
        logger.error(`Write chain: prior save failed for ${conversationId}, next write will proceed`, err);
      },
    ),
  );
  try {
    return await current;
  } finally {
    const left = (savesInFlight.get(conversationId) ?? 1) - 1;
    if (left > 0) savesInFlight.set(conversationId, left);
    else savesInFlight.delete(conversationId);
  }
}

/**
 * Add a record to the in-memory cache with LRU eviction.
 * Oldest entries are evicted when cache exceeds MAX_CACHE_SIZE.
 */
function cacheRecord(id: string, record: ConversationRecord): void {
  // If already in cache, delete and re-insert to maintain insertion order (LRU)
  if (activeConversations.has(id)) {
    activeConversations.delete(id);
  }
  // Evict oldest entries if at capacity — skipping any with a save still in
  // flight (see savesInFlight). If every entry is mid-save the cache briefly
  // exceeds the cap rather than dropping unsaved state.
  for (const oldest of activeConversations.keys()) {
    if (activeConversations.size < MAX_CACHE_SIZE) break;
    if (savesInFlight.has(oldest) || speaking.get(oldest)?.live.turnId) continue;
    activeConversations.delete(oldest);
    writeLocks.delete(oldest);
    logger.debug(`Evicted conversation ${oldest} from cache (LRU)`);
  }
  activeConversations.set(id, record);
}

/**
 * Initialize the recorder with optional base directory
 */
export function initRecorder(baseDir?: string): void {
  storage = new ConversationStorage(baseDir);
  logger.info('Conversation recorder initialized', { baseDir: baseDir || 'default' });
}

/**
 * Get or create the storage instance
 */
function getStorage(): ConversationStorage {
  if (!storage) {
    storage = new ConversationStorage();
  }
  return storage;
}

/**
 * Create a new conversation and return its ID
 */
export function createConversation(
  channelId: string,
  threadTs: string,
  ownerId: string,
  ownerName: string,
  title?: string,
  workflow?: string,
): string {
  const id = randomUUID();
  const now = Date.now();

  const record: ConversationRecord = {
    id,
    channelId,
    threadTs,
    ownerId,
    ownerName,
    title,
    workflow,
    createdAt: now,
    updatedAt: now,
    turns: [],
  };

  cacheRecord(id, record);

  // Fire-and-forget: persist to disk (serialized per conversation)
  serializedSave(id, record).catch((err) => {
    logger.error(`Failed to persist new conversation ${id}`, err);
  });

  logger.info(`Created conversation ${id}`, { channelId, threadTs, ownerName });
  return id;
}

/**
 * Copy a turn's downloaded files into the user-media store (SSOT 2026-10-25).
 * Awaited by the caller BEFORE it records the turn and before the turn's temp
 * cleanup; bounded inside the store, never throws, never drops a file.
 */
export function captureUserMedia(conversationId: string, files: readonly UserMediaFile[]): Promise<TurnAttachment[]> {
  return getUserMediaStore().capture(conversationId, files);
}

/**
 * Record a user turn (fire-and-forget, non-blocking).
 * `attachments` — the files the user attached (from `captureUserMedia`); their
 * copies are committed once the turn is saved, before the dashboard is told.
 * `opts.timestamp` — when the user sent it, if earlier than now (a steered message).
 * `opts.origin` — who put the turn there (dashboard SSOT 2026-10-27 T1).
 */
export function recordUserTurn(
  conversationId: string,
  content: string,
  userName?: string,
  userId?: string,
  attachments?: readonly TurnAttachment[],
  opts: { timestamp?: number; origin?: TurnOrigin; compact?: boolean; anchor?: string; clientRef?: string } = {},
): void {
  // Fire-and-forget
  const speech = speaking.get(conversationId);
  _recordUserTurnAsync(conversationId, content, userName, userId, attachments, opts, speech).catch((err) => {
    logger.error(`Failed to record user turn for ${conversationId}`, err);
  });
  // Metrics: emit turn_used event (fire-and-forget)
  getMetricsEmitter()
    .emitTurnUsed(conversationId, userId, userName, 'user')
    .catch((err) => logger.debug('metrics emit failed', err));
}

async function _recordUserTurnAsync(
  conversationId: string,
  content: string,
  userName: string | undefined,
  userId: string | undefined,
  attachments: readonly TurnAttachment[] | undefined,
  opts: { timestamp?: number; origin?: TurnOrigin; compact?: boolean; anchor?: string; clientRef?: string },
  speech: Speech | undefined,
): Promise<void> {
  const record = await getOrLoadConversation(conversationId);
  if (!record) {
    // The copies stay pending and are swept (user-media.ts lifecycle).
    logger.warn(`Conversation ${conversationId} not found, skipping user turn recording`);
    return;
  }

  // What the running turn said so far stands before this message.
  if (speech) closeLiveAnswer(record, speech.live);

  const now = Date.now();
  const { timestamp, origin } = opts;
  // A compaction turn (the executor's flag) carries its record from the start —
  // empty, or the conversation's previous compaction time as the estimate.
  const estimateMs = opts.compact ? previousCompactionMs(record) : undefined;
  const turn: ConversationTurn = {
    id: randomUUID(),
    role: 'user',
    timestamp: typeof timestamp === 'number' && timestamp > 0 && timestamp <= now ? timestamp : now,
    userName,
    userId,
    rawContent: content,
    ...(attachments && attachments.length > 0 ? { attachments: [...attachments] } : {}),
    ...(origin ? { origin: { by: origin.by, ...(origin.steered === true ? { steered: true as const } : {}) } } : {}),
    ...(opts.compact ? { compact: estimateMs !== undefined ? { estimateMs } : {} } : {}),
    ...(typeof opts.anchor === 'string' && opts.anchor ? { anchor: opts.anchor } : {}),
    ...(isClientRef(opts.clientRef) ? { clientRef: opts.clientRef } : {}),
  };

  record.turns.push(turn);
  record.updatedAt = now;

  await serializedSave(conversationId, record);
  // Saved: the copies the turn lists may now be served — before anyone is told about it.
  if (turn.attachments) await getUserMediaStore().commit(conversationId, turn.attachments);
  if (_onTurnRecorded) _onTurnRecorded(conversationId, turn);
}

/**
 * The longest a compaction may run before the END that arrives is not its own
 * (`COMPACTION_IN_PROGRESS_MAX_MS` in @soma/slack/compact-state is 10 min) —
 * with slack for the gap between the turn being recorded and the compaction
 * starting.
 */
const COMPACT_RESULT_WINDOW_MS = 15 * 60 * 1000;

/** The duration of the conversation's latest compaction that reported one. */
function previousCompactionMs(record: ConversationRecord): number | undefined {
  for (let i = record.turns.length - 1; i >= 0; i--) {
    const ms = record.turns[i].compact?.durationMs;
    if (typeof ms === 'number' && Number.isFinite(ms) && ms > 0) return ms;
  }
  return undefined;
}

/**
 * Dashboard SSOT 2026-10-27 T2 — a compaction ended (the PostCompact hook /
 * `compact_boundary`, once per cycle): write its numbers onto the `/compact`
 * turn that ran it and push that turn to the dashboard again. The turn is the
 * latest user turn when it is a compaction turn (`compact` set at record time
 * from the executor's flag), recorded no longer ago than a
 * compaction can run; a result already on it only gets its missing numbers. A
 * compaction the SDK started inside an ordinary turn has no such turn —
 * nothing is written. Returns whether a turn was written.
 */
export async function recordCompactResult(
  conversationId: string,
  result: Omit<TurnCompaction, 'estimateMs'> & { endedAt: number },
): Promise<boolean> {
  const record = await getOrLoadConversation(conversationId);
  if (!record) return false;
  let turn: ConversationTurn | undefined;
  for (let i = record.turns.length - 1; i >= 0; i--) {
    const t = record.turns[i];
    if (t.role !== 'user') continue;
    if (t.compact) turn = t;
    break;
  }
  if (!turn) return false;
  if (result.endedAt - turn.timestamp > COMPACT_RESULT_WINDOW_MS) return false;

  // Already written (a second END of the cycle, or the SDK's boundary landing
  // after the hook sealed it without numbers): fill what is missing, never
  // overwrite.
  const sealed = turn.compact?.endedAt !== undefined;
  const compact: TurnCompaction = sealed ? { ...turn.compact } : { ...turn.compact, endedAt: result.endedAt };
  let filled = false;
  for (const key of ['durationMs', 'preTokens', 'postTokens'] as const) {
    const v = result[key];
    if (sealed && compact[key] !== undefined) continue;
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0) {
      compact[key] = v;
      filled = true;
    }
  }
  if ((result.trigger === 'manual' || result.trigger === 'auto') && !(sealed && compact.trigger)) {
    compact.trigger = result.trigger;
    filled = true;
  }
  if (sealed && !filled) return false;
  turn.compact = compact;
  record.updatedAt = Date.now();
  await serializedSave(conversationId, record);
  if (_onTurnRecorded) {
    try {
      _onTurnRecorded(conversationId, turn);
    } catch (err) {
      logger.warn('onTurnRecorded callback failed', { conversationId, turnId: turn.id, error: err });
    }
  }
  return true;
}

/**
 * Record an assistant turn (fire-and-forget, non-blocking).
 * Generates summary asynchronously after saving raw content.
 * `speech` — the turn whose final text it is, when that turn spoke on the way: its answer settles, and is over.
 */
export function recordAssistantTurn(conversationId: string, content: string, speech?: AssistantSpeech): void {
  // Fire-and-forget
  const spoke = speech instanceof Speech ? speech : undefined;
  _recordAssistantTurnAsync(conversationId, content, spoke).catch((err) => {
    logger.error(`Failed to record assistant turn for ${conversationId}`, err);
  });
  // Metrics: emit turn_used event for assistant (fire-and-forget)
  getMetricsEmitter()
    .emitTurnUsed(conversationId, 'assistant', 'assistant', 'assistant')
    .catch((err) => logger.debug('metrics emit failed', err));
}

async function _recordAssistantTurnAsync(
  conversationId: string,
  content: string,
  speech: Speech | undefined,
): Promise<void> {
  const record = await getOrLoadConversation(conversationId);
  if (!record) {
    logger.warn(`Conversation ${conversationId} not found, skipping assistant turn recording`);
    return;
  }

  // The turn said things on the way (.prd/49 §4): its answer settles with them, and only what is new is added.
  const live = speech?.live;
  if (speech) speech.over = true;
  if (live?.shown) {
    const turn = liveTurnOf(record, live);
    live.turnId = undefined;
    if (turn) {
      turn.rawContent = stripEchoedDisplayLangTag(answerText(settledParts(live, content)));
      turn.timestamp = Date.now();
      await settleAnswer(record, turn);
      return;
    }
    // Its last words are in an answer a person's message closed: a new one only for what came after.
    const rest = unsaidOf(live, content);
    if (rest !== undefined && !rest.trim()) return;
    if (rest !== undefined) content = rest;
  }

  // #772 — a reply that echoed the host's <display-lang> note is kept without it.
  await settleAnswer(record, addAnswer(record, stripEchoedDisplayLangTag(content)));
}

/** An answer is whole: saved, told, and summarised. */
async function settleAnswer(record: ConversationRecord, turn: ConversationTurn): Promise<void> {
  const conversationId = record.id;
  delete turn.live;
  const saving = liveSaves.get(conversationId);
  if (saving) clearTimeout(saving);
  liveSaves.delete(conversationId);
  record.updatedAt = Date.now();

  // Save immediately with raw content (serialized to prevent race conditions)
  await serializedSave(conversationId, record);
  if (_onTurnRecorded) _onTurnRecorded(conversationId, turn);

  // Dashboard v2.1 — advance session's lastAssistantTurnId for stale-write
  // guards in summary-title regeneration.
  if (_sessionTitleBridge) {
    try {
      _sessionTitleBridge.setLastAssistantTurnId(conversationId, turn.id);
    } catch (err) {
      logger.debug('sessionTitleBridge.setLastAssistantTurnId failed', { error: err });
    }
  }

  // Then generate summary asynchronously (don't block)
  generateSummary(conversationId, turn.id, turn.rawContent, record.ownerId).catch((err) => {
    logger.error(`Failed to generate summary for turn ${turn.id}`, err);
  });
}

/**
 * .prd/49 §4 — a turn begins to speak in this conversation: its answer grows by each thing it says, at once for whoever
 * watches. Everything is fire-and-forget, in the order asked. A turn that still speaks here is taken the place of: its
 * answer stops where it is.
 */
export function beginAssistantSpeech(conversationId: string): AssistantSpeech {
  const speech = new Speech(conversationId);
  speaking.get(conversationId)?.close();
  speaking.set(conversationId, speech);
  return speech;
}

/**
 * What the turn that runs here now says in the conversation's thread itself (`send_thread_message`): part of its answer.
 * Taken when the message is sent, told once Slack took it — after that turn has ended, it is an answer of its own.
 */
export function assistantThreadVoice(conversationId: string): (markdown: string) => void {
  const speech = speaking.get(conversationId) ?? new Speech(conversationId, true);
  return (markdown) => speech.hear(markdown, markdown, 'thread');
}

class Speech implements AssistantSpeech {
  readonly live: LiveAnswer = { parts: [], said: [], shown: false };

  constructor(
    private readonly conversationId: string,
    /** The turn has ended: no more is coming that would close an answer. */
    public over = false,
  ) {}

  say({ text, shown }: { text: string; shown: string }): void {
    this.hear(text, shown, 'answer');
  }

  hear(text: string, shown: string, via: SaidPart['via']): void {
    this.inOrder('record what was said', (record) => {
      if (via === 'answer') this.live.said.push(text);
      const words = stripEchoedDisplayLangTag(shown).trim();
      if (!words) return;
      if (this.over) return settleAnswer(record, addAnswer(record, words));
      growAnswer(record, this.live, { text: words, via });
    });
  }

  end(): void {
    if (speaking.get(this.conversationId) === this) speaking.delete(this.conversationId);
    this.close();
    this.inOrder('end the answer', () => void (this.over = true));
  }

  close(): void {
    this.inOrder('close the answer', (record) => closeLiveAnswer(record, this.live));
  }

  /** In line behind what was asked just before: each is done once the record is at hand. */
  private inOrder(what: string, run: (record: ConversationRecord) => void | Promise<void>): void {
    getOrLoadConversation(this.conversationId)
      .then((record) => (record ? run(record) : undefined))
      .catch((err) => {
        logger.error(`Failed to ${what} in ${this.conversationId}`, err);
      });
  }
}

const liveTurnOf = (record: ConversationRecord, live: LiveAnswer): ConversationTurn | undefined =>
  live.turnId ? record.turns.find((t) => t.id === live.turnId) : undefined;

function addAnswer(record: ConversationRecord, rawContent: string): ConversationTurn {
  const turn: ConversationTurn = {
    id: randomUUID(),
    role: 'assistant',
    timestamp: Date.now(),
    rawContent,
    summarized: false,
  };
  record.turns.push(turn);
  return turn;
}

function growAnswer(record: ConversationRecord, live: LiveAnswer, part: SaidPart): void {
  const conversationId = record.id;
  live.shown = true;
  live.parts.push(part);
  let turn = liveTurnOf(record, live);
  if (!turn) {
    turn = addAnswer(record, '');
    turn.live = true;
    live.turnId = turn.id;
  }
  turn.rawContent = answerText(live.parts);
  turn.timestamp = Date.now();
  record.updatedAt = turn.timestamp;
  if (!liveSaves.has(conversationId)) {
    const timer = setTimeout(() => {
      liveSaves.delete(conversationId);
      serializedSave(conversationId, record).catch((err) => {
        logger.error(`Failed to save what was said in ${conversationId}`, err);
      });
    }, LIVE_SAVE_MS);
    timer.unref?.();
    liveSaves.set(conversationId, timer);
  }
  if (_onTurnRecorded) _onTurnRecorded(conversationId, turn);
}

/** The answer that grows stops here, with what was said: the next words open another. */
function closeLiveAnswer(record: ConversationRecord, live: LiveAnswer): void {
  const turn = liveTurnOf(record, live);
  live.turnId = undefined;
  live.parts = [];
  if (!turn) return;
  settleAnswer(record, turn).catch((err) => {
    logger.error(`Failed to settle an answer of ${record.id}`, err);
  });
}

/**
 * SSOT 2026-11-02 T7 — record the session's Executive Summary in its conversation (fire-and-forget,
 * never throws): one answer turn marked `executiveSummary` whose raw text is the whole document
 * and whose summary is its TL;DR. It is already a summary — the summarizer is not asked — and it
 * is not the model's reply, so the session title is not rebuilt from it.
 */
export function recordExecutiveSummaryTurn(conversationId: string, markdown: string, tldr: readonly string[]): void {
  _recordExecutiveSummaryTurnAsync(conversationId, markdown, tldr).catch((err) => {
    logger.error(`Failed to record the Executive Summary for ${conversationId}`, err);
  });
}

async function _recordExecutiveSummaryTurnAsync(
  conversationId: string,
  markdown: string,
  tldr: readonly string[],
): Promise<void> {
  const record = await getOrLoadConversation(conversationId);
  if (!record) {
    logger.warn(`Conversation ${conversationId} not found, skipping the Executive Summary turn`);
    return;
  }
  const now = Date.now();
  const turn: ConversationTurn = {
    id: randomUUID(),
    role: 'assistant',
    timestamp: now,
    rawContent: markdown,
    summaryTitle: 'Executive Summary',
    ...(tldr.length ? { summaryBody: tldr.join('\n') } : {}),
    summarized: true,
    executiveSummary: true,
  };
  record.turns.push(turn);
  record.updatedAt = now;
  await serializedSave(conversationId, record);
  if (_onTurnRecorded) _onTurnRecorded(conversationId, turn);
}

/**
 * Generate summary for an assistant turn and update the record.
 * `ownerId` = the conversation's owner: the summary call is metered
 * under their own llmux key.
 */
async function generateSummary(
  conversationId: string,
  turnId: string,
  content: string,
  ownerId: string | undefined,
): Promise<void> {
  // The live session's model (when one holds this conversation) picks the aux tier's provider.
  const mainModel = _sessionTitleBridge?.getSnapshot(conversationId)?.mainModel;
  const summary = await summarizeResponse(content, { tenantUserId: ownerId || undefined, mainModel });

  const record = await getOrLoadConversation(conversationId);
  if (!record) {
    logger.warn(`Conversation ${conversationId} disappeared during summary generation for turn ${turnId}`);
    return;
  }

  const turn = record.turns.find((t) => t.id === turnId);
  if (!turn) {
    logger.warn(`Turn ${turnId} not found in conversation ${conversationId} during summary — possible race condition`);
    return;
  }

  if (summary) {
    turn.summaryTitle = summary.title;
    turn.summaryBody = summary.body;
  } else {
    logger.warn(`Summary generation returned null for turn ${turnId} in conversation ${conversationId}`);
  }

  // Always mark as summarized so the UI can distinguish pending vs failed
  turn.summarized = true;
  record.updatedAt = Date.now();

  await serializedSave(conversationId, record);

  // Always broadcast the updated turn (with summary or failure) to dashboard via WebSocket.
  // The initial broadcast (in _recordAssistantTurnAsync) fires before summary exists;
  // this second broadcast delivers the completed/failed summary for live UI update.
  if (_onTurnRecorded) {
    try {
      _onTurnRecorded(conversationId, turn);
    } catch (err) {
      logger.warn('onTurnRecorded callback failed', { conversationId, turnId, error: err });
    }
  }

  if (summary) {
    logger.debug(`Summary generated for turn ${turnId}: "${summary.title}"`);
    // Notify session title update (e.g., update Slack thread header)
    if (_onSummaryGenerated) {
      try {
        _onSummaryGenerated(conversationId, turn, summary.title);
      } catch (err) {
        logger.warn('onSummaryGenerated callback failed', { conversationId, turnId, error: err });
      }
    }
  }

  // Dashboard v2.1 — trigger session summary title regeneration.
  // Fire-and-forget; guards + debounce + stale-check happen inside.
  maybeRegenerateSessionSummaryTitle(conversationId, turnId).catch((err) => {
    logger.debug('session summary title regeneration failed', { conversationId, turnId, error: err });
  });
}

/**
 * Debounce / version-guarded session-summary-title regeneration.
 * Triggered after each assistant turn is persisted.
 */
async function maybeRegenerateSessionSummaryTitle(conversationId: string, turnId: string): Promise<void> {
  if (!_sessionTitleBridge) return;
  const snap = _sessionTitleBridge.getSnapshot(conversationId);
  if (!snap) return;
  const { sessionKey, userMessages, summaryTitleLastUpdatedAtMs, links, tenantUserId, mainModel } = snap;

  // Skip: not enough user signal yet.
  if (!userMessages || userMessages.length < SUMMARY_TITLE_MIN_USER_MSG) return;

  // Skip: 60s debounce window.
  if (summaryTitleLastUpdatedAtMs && Date.now() - summaryTitleLastUpdatedAtMs < SUMMARY_TITLE_DEBOUNCE_MS) {
    return;
  }

  // Skip (trailing): if a generation is already in flight for this session,
  // let it finish — the next turn will re-trigger if still stale.
  if (_summaryTitleInFlight.has(sessionKey)) return;

  // Version guard — record the turn id we're building against. If the
  // session's lastAssistantTurnId moves past this by the time we get the
  // response, discard our write.
  const startTurnId = turnId;

  const work = (async () => {
    const result = await generateSessionSummaryTitle(userMessages, links, { tenantUserId, mainModel });
    if (!result || !_sessionTitleBridge) return;
    const latest = _sessionTitleBridge.getSnapshot(conversationId);
    if (!latest || latest.sessionKey !== sessionKey) return;
    if (latest.lastAssistantTurnId && latest.lastAssistantTurnId !== startTurnId) {
      logger.debug('Discarding stale summary title write (turn advanced)', {
        sessionKey,
        startTurnId,
        latest: latest.lastAssistantTurnId,
      });
      return;
    }
    _sessionTitleBridge.applyTitle(sessionKey, result.title, startTurnId, result.model);
  })();

  _summaryTitleInFlight.set(sessionKey, work);
  try {
    await work;
  } finally {
    _summaryTitleInFlight.delete(sessionKey);
  }
}

/**
 * Re-generate summary for a specific assistant turn (e.g. after a failed summary).
 * Resets the summarized flag, clears stale summary data, and kicks off a new summary generation.
 */
export async function resummarizeTurn(conversationId: string, turnId: string): Promise<boolean> {
  const record = await getOrLoadConversation(conversationId);
  if (!record) return false;
  const turn = record.turns.find((t) => t.id === turnId);
  if (!turn || turn.role !== 'assistant') return false;

  // Guard: rawContent is required for summary generation.
  // Without it, clearing old summary data would cause permanent data loss.
  if (!turn.rawContent) {
    logger.warn(`Cannot resummarize turn ${turnId}: no rawContent available`);
    return false;
  }

  // Reset summarized flag
  turn.summarized = false;
  turn.summaryTitle = undefined;
  turn.summaryBody = undefined;
  await serializedSave(conversationId, record);

  // Re-generate summary
  const text = turn.role === 'assistant' ? stripEchoedDisplayLangTag(turn.rawContent) : turn.rawContent;
  generateSummary(conversationId, turnId, text, record.ownerId).catch((err) => {
    logger.error(`Resummarize failed for turn ${turnId}`, err);
  });
  return true;
}

/**
 * Get conversation from cache or load from disk
 */
async function getOrLoadConversation(id: string): Promise<ConversationRecord | null> {
  // Check in-memory cache first
  const cached = activeConversations.get(id);
  if (cached) return cached;

  // Load from disk — one read per conversation at a time (see pendingLoads).
  const pending = pendingLoads.get(id);
  if (pending) return pending;
  const load = loadAndCache(id).finally(() => pendingLoads.delete(id));
  pendingLoads.set(id, load);
  return load;
}

async function loadAndCache(id: string): Promise<ConversationRecord | null> {
  const record = await getStorage().load(id);
  // A writer that does not read first (createConversation) may have cached this
  // id while we were on the disk. That object is the live one; publishing our
  // snapshot over it would roll back its writes — e.g. a titleSub fill would
  // then see "empty" and overwrite the owner's subtitle.
  const raced = activeConversations.get(id);
  if (raced) return raced;
  // An answer still marked live was left by a process that stopped mid-turn: it is what was said, and no more comes.
  for (const turn of record?.turns ?? []) {
    if (!turn.live) continue;
    delete turn.live;
    // Not summarised, and nobody is at it: the page offers to ask for the summary instead of waiting for it.
    if (!turn.summaryTitle) turn.summarized = true;
  }
  if (record) {
    cacheRecord(id, record);
  }
  return record;
}

/**
 * Get a conversation record (for web viewer)
 */
export async function getConversation(id: string): Promise<ConversationRecord | null> {
  return getOrLoadConversation(id);
}

/** There is a file of this conversation: one that {@link getConversation} gave nothing for cannot be read. */
export function isConversationUnreadable(id: string): boolean {
  return getStorage().has(id);
}

/**
 * List all conversations (for web viewer list page)
 */
export async function listConversations() {
  return getStorage().list();
}

/**
 * Get a specific turn's raw content (for lazy loading)
 */
export async function getTurnRawContent(conversationId: string, turnId: string): Promise<string | null> {
  const record = await getOrLoadConversation(conversationId);
  if (!record) return null;

  const turn = record.turns.find((t) => t.id === turnId);
  if (!turn?.rawContent) return null;
  // #772 — a reply recorded before the echo was stripped reads without it too.
  return turn.role === 'assistant' ? stripEchoedDisplayLangTag(turn.rawContent) || null : turn.rawContent;
}

/** The turns a rollback took out of the context: recorded after `from`, the last moment it keeps, and up to `to`. */
export function turnsOfSpan(
  turns: readonly ConversationTurn[],
  span: { from: number; to: number; keepsFinalReply?: boolean },
): ConversationTurn[] {
  // An older span starts before its answer; a newer one starts at it (a turn recorded exactly there) — nothing to keep.
  let first: ConversationTurn | undefined;
  for (const t of turns) if (t.timestamp > span.from && (!first || t.timestamp < first.timestamp)) first = t;
  const older = span.keepsFinalReply && !turns.some((t) => t.timestamp === span.from);
  const kept = older && first?.role === 'assistant' ? first : undefined;
  return turns.filter((t) => t !== kept && t.timestamp > span.from && t.timestamp <= span.to);
}

/**
 * SSOT 2026-11-25 ("해당 프롬프트까지 히스토리에서 삭제") — a context rollback ran: stamp the turns it dropped
 * (`rewoundAt`), so the dashboard chat leaves them out for good — the session's own list of dropped spans keeps only
 * the latest 10. Nothing is deleted. `span` is the rollback's: every turn recorded after `from` (the last moment it
 * keeps) and up to `to` (when it was asked for) left the context. A turn is stamped once. A save that fails takes
 * this call's stamps back (and throws), so the next try writes them. Returns how many turns this call stamped.
 */
export async function markRewoundTurns(
  conversationId: string,
  /** `keepsFinalReply`: kept up to a final reply — an older span (no turn recorded at `from`) keeps the answer first after it. */
  span: { from: number; to: number; at: number; keepsFinalReply?: boolean },
): Promise<number> {
  const record = await getOrLoadConversation(conversationId);
  if (!record) return 0;
  const stamped = turnsOfSpan(record.turns, span).filter((t) => t.rewoundAt === undefined);
  if (stamped.length === 0) return 0;
  for (const t of stamped) t.rewoundAt = span.at;
  try {
    await serializedSave(conversationId, record);
  } catch (error) {
    for (const t of stamped) t.rewoundAt = undefined;
    throw error;
  }
  return stamped.length;
}

/**
 * Update the subordinate-model generated title (titleSub) for a conversation
 */
export async function updateConversationTitleSub(conversationId: string, titleSub: string): Promise<boolean> {
  const record = await getOrLoadConversation(conversationId);
  if (!record) return false;
  record.titleSub = titleSub;
  record.updatedAt = Date.now();
  await serializedSave(conversationId, record);
  return true;
}

/**
 * Fill titleSub only while it is still empty, and return the stored value.
 * A subtitle written while the caller was generating (the owner's regenerate,
 * another viewer's fill) wins — a fill never overwrites.
 *
 * The check runs inside this conversation's write chain against the file on
 * disk, not against the cached object: every save queued before it has landed,
 * so the file is the truth even if the cached object was evicted and replaced
 * by an older read in the meantime. The fill writes onto that file's record (so
 * it cannot roll back anything else on disk) and mirrors titleSub into the
 * cached object. updatedAt is left alone: filling derived data is not
 * conversation activity. Returns null when the conversation does not exist.
 */
export async function fillConversationTitleSub(conversationId: string, titleSub: string): Promise<string | null> {
  return inWriteChain(conversationId, async () => {
    const stored = await getStorage().load(conversationId);
    const cached = activeConversations.get(conversationId);
    const target = stored ?? cached;
    if (!target) return null;
    // The cached object may hold a newer value whose save is queued after us.
    const existing = cached?.titleSub || stored?.titleSub;
    if (existing) {
      if (cached && !cached.titleSub) cached.titleSub = existing;
      return existing;
    }
    target.titleSub = titleSub;
    if (cached) cached.titleSub = titleSub;
    await getStorage().save(target);
    return titleSub;
  });
}
