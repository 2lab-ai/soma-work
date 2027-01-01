/**
 * The main side of the node connections (#1529, .prd/42 §3 as amended: one lasting control connection per node, one
 * data connection per turn). The routes (`routes.ts`) hand it upgraded sockets; it runs the RN-2a control contract
 * and keeps the state that decides who may connect:
 *
 *   control  `/agent/connect` — main sends `challenge{nonce}` first; the node answers `auth{nodeId, nonce, ts, sig}`
 *            (Ed25519 over `nodeId|nonce|ts`, ±60 s: `verifyNodeAuth`), then `hello`; from then ping/pong both ways.
 *            The main side sends nothing but `challenge`, `bye` and `revoked` before `hello`, so its first other frame
 *            (the pong to the node's ping) tells the node it is in. A node's second connection ends the first.
 *   data     `/agent/channel/<channelId>` — opened by the node when asked with `open-channel`, with that channel's
 *            one-time token in `Authorization: Bearer`; carries one turn's RN-1 frames and its `api` · `rpc` frames
 *            (`ch`, RN-4a — served by `node-turns.ts`, not here).
 *   reads    RN-7 (#1538) — on the control connection, turn or no turn: `read {id, query}`, then `read-next {id, offset}`
 *            for each further piece until the node's `read-piece`s make up the size it named (`read`). Offline is
 *            refused before anything is sent; `read-failed`, silence past the piece time, a piece off the order, a size
 *            that changes, more than named or than the cap, or the control connection ending fail that read — never a
 *            partial answer taken as whole. A piece for a read this side did not ask for is ignored. A node whose agent
 *            predates the reads (`hello.agentVersion` below `NODE_READS_AGENT_VERSION`) is never sent one: it would take
 *            `read` as a protocol error and end its control connection, and every turn with it (review R1 of #1611).
 *   updates  RN-10a (#1675) — on the control connection: `update {version, sha256, size}` offers the agent bundle this
 *            host serves (`agent-updates.ts` decides when — an agent from `NODE_UPDATE_AGENT_VERSION` on, older than
 *            the served version, with no turn of the node held here), asked after every hello, every end of one of the
 *            node's turns and every keep-alive round; the node answers `update-deferred` · `updating` · `update-failed`.
 *            While the node is `updating` (restarting into the new bundle) a new turn is refused as offline.
 *
 * Who gets what:
 * - `revoked` goes only to a node whose registry row is deleted, or that its owner is deleting (a delete ends the
 *   connections even when the registry write fails). An unknown node, another key, a stale clock, frames out of order —
 *   `bye` and a policy close, never `revoked`: a lost or damaged row must not make a node delete its key.
 * - A channel token is made only for a node whose control connection is authenticated and has said hello; it is bound
 *   to (node, control generation, sessionKey, turnId, channelId), kept as a SHA-256, good once and for
 *   {@link CHANNEL_TOKEN_TTL_MS}. Using it is one synchronous check-and-delete, so two upgrades racing with one token
 *   cannot both get in. A data connection is accepted only while the same generation's control connection is live.
 * - Every control connection is a new generation. When one ends (closed, replaced, silent, deleted) the generation
 *   moves on: its unused tokens die and its data connections — its turns — are ended at once (well inside the grace
 *   the node gives them; a reconnect revives nothing).
 * - RN-10b (#1676, A52) — a turn of an agent from `NODE_RESUME_AGENT_VERSION` on gets a resume secret in its
 *   `open-channel` (kept here as a SHA-256 only) and its data channel is a resumable turn link (`turn-link.ts`): when its
 *   connection goes (with its generation, or alone) the turn is detached, not ended, for the resume window. The node
 *   re-attaches it with `resume-turn {sessionKey, turnId, resume}` on its current control connection — looked up in that
 *   node's own turns only, the secret compared in constant time — and gets `resume-channel` with a new one-time token of
 *   this generation (the same rules as every channel token), or `resume-refused`. Past the window the turn fails with a
 *   fixed reason; a deleted node's turns end at once; a `turn-ended` for a detached turn with no resume in flight (an
 *   agent that came back without it) ends it at once. A data connection still never outlives its generation.
 * - Deleting a node ends its control connection (after `revoked`) and every data connection of it, at once.
 * - Numeric caps (.prd/42 §3): handshakes waiting for auth, unused tokens, data connections and turns not yet
 *   confirmed ended, per node. Over a cap the new thing is refused outright; what already runs is left alone.
 * - Every `turn-ended` is answered with `turn-ended-ack` (its own fields): the node keeps re-sending until then. A turn's
 *   end may arrive more than once — its data `exit`, `turn-ended`, a re-send after a reconnect — and only the first
 *   `cleared: true` releases the session.
 * - A socket is closed with one of {@link ControlCloseReason}'s short ASCII codes, never a message: `ws` throws on a
 *   close reason over 123 bytes, and a throw in a socket's listener ends the daemon. The detail goes to the log, the
 *   `bye` frame and (for a protocol error) the audit ledger.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  type FrameChannel,
  type WebSocketMessageChannel,
  webSocketFrameChannel,
  webSocketMessageChannel,
} from '@soma/remote-node';
import {
  agentAtLeast,
  type ControlFrame,
  decodeControlFrame,
  encodeControlFrame,
  type HelloFrame,
  MAX_LIVE_TURNS,
  NODE_CHECKOUT_AGENT_VERSION,
  NODE_PROCESSES_AGENT_VERSION,
  NODE_READS_AGENT_VERSION,
  NODE_RESUME_AGENT_VERSION,
  NODE_TURN_AGENT_FLOOR,
  NODE_WAITS_AGENT_VERSION,
  type PathFactsAnswerFrame,
  type PathFactsFailedFrame,
  type ReadFailedFrame,
  type ReadPieceFrame,
  type ResumeRefusal,
  type ResumeTurnFrame,
  type TurnEndedFrame,
  type TurnRef,
  type UpdateDeferredFrame,
  type UpdateFailedFrame,
  type UpdatingFrame,
} from '@soma/remote-node/control-frames';
import { newChallengeNonce, verifyNodeAuth } from '@soma/remote-node/node-auth';
import { MAX_NODE_READ_ANSWER_BYTES } from '@soma/remote-node/node-read-limits';
import {
  createTurnLink,
  decodeLinkMessage,
  type LinkMessage,
  RESUME_WINDOW_MS,
  type TurnLink,
} from '@soma/remote-node/turn-link';
import { socketEndCause } from '@soma/remote-node/websocket-channel';
import type { WebSocket } from 'ws';
import { Logger } from '../logger';
import type { NodeAgentUpdates, NodeUpdateStatus, OfferCause } from './agent-updates';
import type { RemoteNodeAuditRecord } from './audit';
import type { RemoteNodeRegistry } from './registry';

/**
 * RN-9 (#1540) — how long a control `path-facts` question waits for its answer (ms): longer than the node's own limit
 * (20 s), so a node that gives up says so first.
 */
export const PATH_FACTS_TIMEOUT_MS = 25_000;
/** RN-9 — control `path-facts` questions in flight to one node at once; past them, `busy` (the node reads 4 at once). */
export const MAX_PATH_FACTS_PER_NODE = 4;
/** RN-9 — a `path-facts` question's id: a positive whole number below 2³¹ (the wire's bound). */
const MAX_PATH_FACTS_ID = 0x7fffffff;

/**
 * RN-10b (review round 3 of #1679, J3) — how old a node's clock sample may be before a side-effecting call (a pause) is
 * refused rather than sent with a deadline converted by it (ms): several keep-alive rounds.
 */
export const CLOCK_MAX_AGE_MS = 120_000;

/** How long a channel token is good for (ms): the node dials its data connection as soon as it is asked. */
export const CHANNEL_TOKEN_TTL_MS = 30_000;
/**
 * … and one for a turn of a card that ran there before, on an agent that lets it wait for that earlier turn ({@link
 * NODE_WAITS_AGENT_VERSION}): a little longer than the agent waits (`earlierTurnWaitMs`, 10 minutes), and shorter than
 * the SDK gives a CLI to start (11 minutes). A stop voids it at once, a control connection that goes too.
 */
export const WAITING_CHANNEL_TOKEN_TTL_MS = 10 * 60_000 + 10_000;
/** Why such a token ran out: the agent is there and says at once what else keeps it from opening a turn. */
export const EARLIER_TURN_REASON = 'an earlier run of this card has not ended on the node';
/** Why any other token ran out. */
const TOKEN_EXPIRED_REASON = 'channel token expired unused';
/** Why a channel nobody waits for any more is not opened. */
const TURN_STOPPED_REASON = 'the turn was stopped before the node came';
/** Data connections (running turns) one node may hold at once (.prd/42 §3). */
export const MAX_DATA_CHANNELS_PER_NODE = 32;
/** Channel tokens one node may hold unused at once (.prd/42 §3): every turn it may run can wait there for an earlier one. */
export const MAX_PENDING_CHANNELS_PER_NODE = MAX_DATA_CHANNELS_PER_NODE;
/** Control connections that have not authenticated yet (.prd/42 §3 — before auth no node is known: across all). */
export const MAX_PENDING_HANDSHAKES = 8;
/** A control connection must authenticate and say hello within this (ms, .prd/42 §3). */
export const AUTH_TIMEOUT_MS = 15_000;
/**
 * Turns one node was given whose end it has not confirmed (`cleared: true`), at most — as many as one `hello` can list
 * back. They are never dropped to make room: at the cap a new `open-channel` is refused.
 */
export const MAX_UNCONFIRMED_TURNS_PER_NODE = MAX_LIVE_TURNS;
/**
 * Turns of one session whose end is not confirmed (asked for, running or held), at most: a new `open-channel` for that
 * session is refused at this many (.prd/42 §3). A session runs one turn at a time, so this is room for a turn boundary,
 * not for parallel turns — and it bounds what the child registry keeps per session (confirmations that came before
 * their exit, which it never drops by a count).
 */
export const MAX_UNCONFIRMED_TURNS_PER_SESSION = 4;
/** The main side pings an idle control connection this often (ms)… */
export const PING_INTERVAL_MS = 20_000;
/** …and ends one it heard nothing from for this long (ms). The node pings every 15 s. */
export const DEAD_AFTER_MS = 60_000;
/** `lastSeen` is written to the registry at most this often per node while it is connected (ms). */
const LAST_SEEN_EVERY_MS = 60_000;
/** The longest `bye` reason sent (the node's decoder takes up to 512 characters). */
const MAX_BYE_REASON = 200;
/** When the main host stops: how long a node gets to answer the close before its sockets are cut (ms). */
const STOP_GRACE_MS = 1_000;
/** RN-7 — how long a read waits for its node's first piece (ms): the node reads its checkouts before it answers. */
export const READ_ANSWER_TIMEOUT_MS = 60_000;
/** RN-7 — how long a read waits for each further piece (ms). */
export const READ_PIECE_TIMEOUT_MS = 15_000;
/**
 * RN-7 (review R3 of #1611, H3) — reads in flight to one node at once, whoever asks (the collect, the elsewhere check,
 * the file view, the artifacts): the node holds 8 answers at once and refuses past them. A read past it waits for a slot,
 * which is freed only when a read settles (answered, refused, timed out, its connection gone) — never when a caller
 * stops waiting.
 */
export const MAX_READS_PER_NODE = 4;
/** A read's id: a positive whole number below 2³¹ (the wire's bound). */
const MAX_READ_ID = 0x7fffffff;

/**
 * What the main side closes a control connection with — a fixed, short ASCII code (`ws` throws on a close reason over
 * 123 bytes). The words for a person travel in the `bye` before it.
 */
export type ControlCloseReason =
  | 'busy'
  | 'auth-timeout'
  | 'auth-refused'
  | 'protocol'
  | 'registry-unavailable'
  | 'revoked'
  | 'replaced'
  | 'silent'
  | 'bye'
  | 'stopping';

/** Close `socket` with `code` and a fixed `reason`; a socket that cannot take a close is cut. Never throws. */
function closeSocket(socket: WebSocket, code: number, reason: ControlCloseReason): void {
  try {
    socket.close(code, reason);
  } catch {
    try {
      socket.terminate();
    } catch {
      // Already gone.
    }
  }
}

export interface HubTiming {
  readonly authTimeoutMs: number;
  readonly pingIntervalMs: number;
  readonly deadAfterMs: number;
  readonly channelTokenTtlMs: number;
  /** See {@link WAITING_CHANNEL_TOKEN_TTL_MS}. */
  readonly waitingChannelTokenTtlMs: number;
  /** RN-7 — a read's wait for its first piece. */
  readonly readAnswerTimeoutMs: number;
  /** RN-7 — a read's wait for each further piece. */
  readonly readPieceTimeoutMs: number;
  /** RN-9 — a control `path-facts` question's wait for its answer. */
  readonly factsTimeoutMs: number;
  /** RN-10b — how long a turn whose connection was lost waits to be re-attached. */
  readonly resumeWindowMs: number;
  /** RN-10b (J3) — how old a node's clock sample may be for a side-effecting call's deadline. */
  readonly clockMaxAgeMs: number;
}

/** The numeric caps (C8): over one, the new thing is refused outright and what already runs is left alone. */
export interface HubLimits {
  readonly maxDataChannelsPerNode: number;
  readonly maxPendingChannelsPerNode: number;
  readonly maxPendingHandshakes: number;
  readonly maxUnconfirmedTurnsPerNode: number;
}

export interface HubOptions {
  readonly registry: RemoteNodeRegistry;
  readonly audit?: (record: RemoteNodeAuditRecord) => void;
  readonly timing?: Partial<HubTiming>;
  readonly limits?: Partial<HubLimits>;
  readonly now?: () => number;
  /** A turn the node reports ended with its CLI session cleared (`turn-ended {cleared: true}`). */
  readonly onTurnCleared?: (sessionKey: string, turnId: string) => void;
  /**
   * The node is being deleted (#1531, V2.4): called first, before its connections end — the turn tokens and git tokens
   * of its turns are revoked by the services. Called again by a retried delete.
   */
  readonly onNodeRevoked?: (nodeId: string) => void;
  /**
   * The node reported a turn it was given ended (`turn-ended`, cleared or not — #1531, review round 2 of #1549): the
   * services end that turn's powers now, even while its data connection is still open. Not called for a repeat.
   */
  readonly onTurnEnded?: (nodeId: string, sessionKey: string, turnId: string) => void;
  /** RN-10a (#1675) — when to offer a node's agent the served bundle; absent, no node is offered one. */
  readonly updates?: NodeAgentUpdates;
  /**
   * RN-10b — a resumable turn's connection was lost (`reconnecting`: the window runs), came back (`resumed`), or the
   * turn's link is over (`ended` — normally, failed, or abandoned; the turn's own end says how). For the card and the
   * thread; never a decision.
   */
  readonly onTurnLink?: (
    nodeId: string,
    sessionKey: string,
    turnId: string,
    state: TurnLinkEvent,
    windowMs: number,
  ) => void;
}

/** RN-10b — what {@link HubOptions.onTurnLink} reports. */
export type TurnLinkEvent = 'reconnecting' | 'resumed' | 'ended';

/** RN-10b — why a detached turn ended when its node reported it over while no resume was in flight. */
export const TURN_LEFT_BEHIND_REASON = 'the node came back without this turn';

export interface ChannelRequest {
  readonly sessionKey: string;
  readonly turnId: string;
  readonly sdkVersion: string;
  readonly cliVersion: string;
  /** The session ran on this node before: the turn may wait there for its earlier one to end. */
  readonly afterEarlierTurn?: boolean;
  /** Aborted once nobody waits for the channel any more (the turn was stopped): an unused token of it is void then. */
  readonly unwanted?: AbortSignal;
}

/** A claimed channel token: the data connection it admits, about to be attached. */
export interface ChannelClaim {
  readonly channelId: string;
  readonly nodeId: string;
  readonly generation: number;
  readonly sessionKey: string;
  readonly turnId: string;
  /** RN-10b — the SHA-256 of the turn's resume secret: its channel is a resumable turn link. */
  readonly resumeHash?: Buffer;
  /** RN-10b — this connection re-attaches the resumable turn of that key (`resume-channel`), not a new turn. */
  readonly resumeOf?: string;
  /** Settle the `openChannel` promise (the hub's own; routes pass the claim back as is). */
  readonly resolve: (channel: FrameChannel) => void;
  readonly reject: (error: Error) => void;
}

export type ClaimRefusal = 'unknown' | 'bad-token' | 'expired' | 'stale-generation' | 'node-offline' | 'too-many';

/** What made a refusal that is none of this side's choice; see {@link HubRefusedError}. */
type HubRefusedCause = { readonly lost?: boolean; readonly earlierTurn?: boolean };

export class HubRefusedError extends Error {
  /**
   * #1535 (review round 2 of #1571) — refused because the node is not online, before anything was sent to it (no
   * `open-channel`, no spawn frame): nothing of the turn ran there. A cap or any other refusal is not this.
   */
  readonly offline: boolean;
  /**
   * The node was asked for the channel and did not come: its connection was lost meanwhile, or it did not answer in
   * time. Nothing of the turn ran there, and the next try may work — unlike a refusal on purpose (a cap, a revoke, a stop).
   */
  readonly lost: boolean;
  /** The node waited for an earlier turn of the session to end there, as long as it may ({@link EARLIER_TURN_REASON}). */
  readonly earlierTurn: boolean;
  constructor(message: string, options: HubRefusedCause & { readonly offline?: boolean } = {}) {
    super(message);
    this.name = 'HubRefusedError';
    this.offline = options.offline === true;
    this.lost = options.lost === true;
    this.earlierTurn = options.earlierTurn === true;
  }
}

/**
 * RN-7 — why a read of a node failed: never a partial answer. `unsupported`: the node's agent predates the reads — refused
 * before anything was sent.
 */
export type NodeReadFailure = 'offline' | 'unsupported' | 'refused' | 'timeout' | 'protocol' | 'too-large';

/** RN-7 — a read of a node failed (`kind`); `refused` carries the node's own reason as its message. */
export class NodeReadError extends Error {
  readonly kind: NodeReadFailure;
  constructor(kind: NodeReadFailure, message: string) {
    super(message);
    this.name = 'NodeReadError';
    this.kind = kind;
  }
}

/**
 * RN-9 (#1540) — why a node's path facts were not had: never a partial answer. `offline` and `unsupported` (the agent is
 * older than 0.4.0) before anything was sent; `busy` past {@link MAX_PATH_FACTS_PER_NODE}; `refused` (the node's own
 * reason is the message); `timeout`; `protocol` (an answer of the wrong shape).
 */
export type NodeFactsFailure = 'offline' | 'unsupported' | 'busy' | 'refused' | 'timeout' | 'protocol';

export class NodeFactsError extends Error {
  readonly kind: NodeFactsFailure;
  constructor(kind: NodeFactsFailure, message: string) {
    super(message);
    this.name = 'NodeFactsError';
    this.kind = kind;
  }
}

/** RN-7 — a read in flight on one control connection. */
interface PendingRead {
  readonly id: number;
  readonly control: Control;
  readonly maxBytes: number;
  size?: number;
  received: number;
  readonly chunks: Buffer[];
  timer?: ReturnType<typeof setTimeout>;
  readonly resolve: (answer: Buffer) => void;
  readonly reject: (error: NodeReadError) => void;
}

/** RN-9 — a `path-facts` question on one control connection. */
interface PendingFacts {
  readonly id: number;
  readonly control: Control;
  readonly timer: ReturnType<typeof setTimeout>;
  readonly resolve: (answer: Record<string, string>) => void;
  readonly reject: (error: NodeFactsError) => void;
}

interface Control {
  readonly socket: WebSocket;
  readonly nodeId: string;
  readonly generation: number;
  readonly since: number;
  /**
   * RN-10b (H2 · J3) — this host's clock minus the node's: first from its signed login (`auth.ts`), then from each
   * answer to the keep-alive's clock probe (`time-probe` → `time`, 0.6.0 on). Taken as (when the answer came − its
   * time): the transit makes it a little high, so a deadline converted with it falls a little early on the node — the
   * safe side. Used only while fresh ({@link HubTiming.clockMaxAgeMs}).
   */
  clockOffsetMs: number;
  /** When {@link clockOffsetMs} was last measured (this host's clock). */
  clockSampleAt: number;
  /** The clock probe in flight, if any: its id. */
  timeProbe?: number;
  hello?: HelloFrame;
  /** Its WebSocket raised a protocol error; the close that follows (often a bare 1006) does not say so. */
  broken?: true;
}

interface PendingChannel {
  readonly channelId: string;
  readonly nodeId: string;
  readonly generation: number;
  readonly sessionKey: string;
  readonly turnId: string;
  readonly tokenHash: Buffer;
  readonly expiresAt: number;
  readonly timer: ReturnType<typeof setTimeout>;
  /** What the turn hears when the token ran out unused, whoever finds that: the timer, or a dial that comes too late. */
  readonly expired: { readonly reason: string; readonly cause?: HubRefusedCause };
  readonly resolve: (channel: FrameChannel) => void;
  readonly reject: (error: Error) => void;
  /** RN-10b — see {@link ChannelClaim.resumeHash}. */
  readonly resumeHash?: Buffer;
  /** RN-10b — see {@link ChannelClaim.resumeOf}. */
  readonly resumeOf?: string;
}

interface DataConnection {
  readonly channelId: string;
  readonly generation: number;
  readonly sessionKey: string;
  readonly turnId: string;
  /** End this connection: a plain channel's turn ends with it; a resumable turn's link only detaches. */
  readonly close: (reason: string, info?: { readonly lost?: true }) => void;
  readonly socket: WebSocket;
}

/** RN-10b — a turn whose data channel is a resumable turn link, until that link is finished. */
interface ResumableTurn {
  readonly sessionKey: string;
  readonly turnId: string;
  readonly link: TurnLink;
  /** SHA-256 of the turn's resume secret (the secret itself is never kept). */
  readonly secretHash: Buffer;
  /** The channel id of the connection it is on now, if any. */
  current?: string;
  /** The channel id of a `resume-channel` token out for it, not yet used. */
  resuming?: string;
}

/** A turn given to a node, until its end is confirmed and its data connection gone. */
interface GivenTurn {
  readonly sessionKey: string;
  readonly turnId: string;
  /** The node's last `hello` (or a `cleared: false`) listed it among the turns whose CLI session it has not confirmed gone. */
  liveOnNode: boolean;
  /** Channels asked for it that have not turned out never to open (a pending, claimed or attached one each). */
  attempts: number;
  /** Its data connections attached now. */
  attached: number;
  /** The node confirmed its end (`cleared: true`): released once; it leaves when its data connection is gone. */
  confirmed: boolean;
}

interface NodeState {
  generation: number;
  control?: Control;
  lastHeard?: number;
  lastSeenWritten?: number;
  readonly pending: Map<string, PendingChannel>;
  /** Tokens spent by an upgrade whose WebSocket handshake has not finished: settled by attach, abandon or a control end. */
  readonly claimed: Map<string, ChannelClaim>;
  readonly data: Map<string, DataConnection>;
  /**
   * `sessionKey\0turnId` of the turns this node was given a channel for and has not confirmed ended — the only turns
   * its `turn-ended` may speak for. A turn leaves when its end is confirmed (`cleared: true` on its data `exit` or in
   * `turn-ended`) and its data connection is gone, or when no channel of it ever opened; never to make room.
   */
  readonly turns: Map<string, GivenTurn>;
  /** RN-7 — reads in flight, by id (each tied to the control connection it was sent on). */
  readonly reads: Map<number, PendingRead>;
  /** RN-7 (review R3, H3) — reads waiting for a slot (`MAX_READS_PER_NODE`), first come first sent. */
  readonly readQueue: Array<{ readonly read: PendingRead; readonly send: () => void }>;
  /** RN-9 — `path-facts` questions in flight, by id (each tied to the control connection it was sent on). */
  readonly facts: Map<number, PendingFacts>;
  /** RN-10b — the resumable turns of this node, by `sessionKey\0turnId`, until their link is finished. */
  readonly resumables: Map<string, ResumableTurn>;
}

const logger = new Logger('RemoteNodeHub');

function turnKey(sessionKey: string, turnId: string): string {
  return `${sessionKey}\0${turnId}`;
}

function hashToken(token: string): Buffer {
  return createHash('sha256').update(token).digest();
}

function textOf(raw: unknown): string {
  if (typeof raw === 'string') return raw;
  if (Buffer.isBuffer(raw)) return raw.toString('utf8');
  if (Array.isArray(raw)) return Buffer.concat(raw as Buffer[]).toString('utf8');
  if (raw instanceof ArrayBuffer) return Buffer.from(raw).toString('utf8');
  return String(raw);
}

export class RemoteNodeHub {
  private readonly registry: RemoteNodeRegistry;
  private readonly audit: (record: RemoteNodeAuditRecord) => void;
  private readonly timing: HubTiming;
  private readonly limits: HubLimits;
  private readonly now: () => number;
  private readonly onTurnCleared?: (sessionKey: string, turnId: string) => void;
  private readonly onNodeRevoked?: (nodeId: string) => void;
  private readonly onTurnEnded?: (nodeId: string, sessionKey: string, turnId: string) => void;
  private readonly updates?: NodeAgentUpdates;
  private readonly onTurnLink?: HubOptions['onTurnLink'];
  private readonly nodes = new Map<string, NodeState>();
  private readonly handshakes = new Set<WebSocket>();
  private closed = false;
  private readSeq = 0;
  /** Reads in flight to one node at once (review R3 of #1611, H3). */
  readonly maxReadsPerNode: number = MAX_READS_PER_NODE;
  /** RN-9 — the last `path-facts` question id sent (ids are per hub, unique per node while in flight). */
  private factsSeq = 0;
  /** RN-10b (J3) — the last clock probe id sent. */
  private timeProbeSeq = 0;

  constructor(options: HubOptions) {
    this.registry = options.registry;
    this.audit = options.audit ?? (() => undefined);
    this.timing = {
      authTimeoutMs: AUTH_TIMEOUT_MS,
      pingIntervalMs: PING_INTERVAL_MS,
      deadAfterMs: DEAD_AFTER_MS,
      channelTokenTtlMs: CHANNEL_TOKEN_TTL_MS,
      waitingChannelTokenTtlMs: WAITING_CHANNEL_TOKEN_TTL_MS,
      readAnswerTimeoutMs: READ_ANSWER_TIMEOUT_MS,
      readPieceTimeoutMs: READ_PIECE_TIMEOUT_MS,
      factsTimeoutMs: PATH_FACTS_TIMEOUT_MS,
      resumeWindowMs: RESUME_WINDOW_MS,
      clockMaxAgeMs: CLOCK_MAX_AGE_MS,
      ...options.timing,
    };
    this.limits = {
      maxDataChannelsPerNode: MAX_DATA_CHANNELS_PER_NODE,
      maxPendingChannelsPerNode: MAX_PENDING_CHANNELS_PER_NODE,
      maxPendingHandshakes: MAX_PENDING_HANDSHAKES,
      maxUnconfirmedTurnsPerNode: MAX_UNCONFIRMED_TURNS_PER_NODE,
      ...options.limits,
    };
    this.now = options.now ?? Date.now;
    this.onTurnCleared = options.onTurnCleared;
    this.onNodeRevoked = options.onNodeRevoked;
    this.onTurnEnded = options.onTurnEnded;
    this.updates = options.updates;
    this.onTurnLink = options.onTurnLink;
  }

  /** Whether `nodeId` has an authenticated control connection that said hello. */
  isOnline(nodeId: string): boolean {
    return this.nodes.get(nodeId)?.control?.hello !== undefined;
  }

  /**
   * RN-10b (H2) — this host's clock minus `nodeId`'s (from its live control connection's login), else undefined: a
   * deadline for a side-effecting call is sent in the node's own clock.
   */
  clockOffsetOf(nodeId: string): number | undefined {
    const control = this.nodes.get(nodeId)?.control;
    // J3 — no fresh sample (a node that stopped answering the probe): no offset; a side-effecting call is not sent.
    if (!control || this.now() - control.clockSampleAt > this.timing.clockMaxAgeMs) return undefined;
    return control.clockOffsetMs;
  }

  /** RN-8 (#1539) — the agent version `nodeId`'s live control connection said in its hello, else undefined. */
  agentVersionOf(nodeId: string): string | undefined {
    return this.nodes.get(nodeId)?.control?.hello?.agentVersion;
  }

  /**
   * RN-6 — whether `nodeId` is online with an agent that answers a turn's `processes` (0.1.1 on): an older agent ends
   * the turn's channel on that call, so only such a node is asked.
   */
  answersProcesses(nodeId: string): boolean {
    const hello = this.nodes.get(nodeId)?.control?.hello;
    return hello !== undefined && agentAtLeast(hello.agentVersion, NODE_PROCESSES_AGENT_VERSION);
  }

  /**
   * RN-10a (A52) — whether `nodeId` is online with an agent the main side starts a turn on (`NODE_TURN_AGENT_FLOOR` on).
   * A node below it is refused a turn before anything is sent.
   */
  takesTurns(nodeId: string): boolean {
    const hello = this.nodes.get(nodeId)?.control?.hello;
    return hello !== undefined && agentAtLeast(hello.agentVersion, NODE_TURN_AGENT_FLOOR);
  }

  // ── agent updates (RN-10a) ──────────────────────────────────────────────────────────────────────────────────────

  /** RN-10a (#1675) — what became of `nodeId`'s agent update, while this host remembers one (the settings 노드 tab). */
  updateStatusOf(nodeId: string): NodeUpdateStatus | undefined {
    return this.updates?.statusOf(nodeId);
  }

  /**
   * RN-10a — offer `nodeId`'s agent the served bundle if it is due (`agent-updates.ts`): online with a hello, and idle —
   * no channel asked for, claimed or open, no turn whose end it has not confirmed, and (RN-10b) no turn link not yet
   * done (a turn waiting for its connection to come back, or one whose last frames are still on their way). `cause`: a hello, the end of one
   * of its turns, or a keep-alive round (only the rounds wait out a deferral). Never throws.
   */
  private considerUpdate(nodeId: string, cause: OfferCause): void {
    if (!this.updates) return;
    const state = this.nodes.get(nodeId);
    const control = state?.control;
    if (!state || !control?.hello || control.socket.readyState !== control.socket.OPEN) return;
    const idle =
      state.pending.size === 0 &&
      state.claimed.size === 0 &&
      state.data.size === 0 &&
      state.resumables.size === 0 &&
      ![...state.turns.values()].some((turn) => !turn.confirmed);
    try {
      const offer = this.updates.offer(nodeId, control.hello.agentVersion, idle, cause);
      if (offer) control.socket.send(encodeControlFrame(offer));
    } catch (error) {
      logger.warn('Offering a node its agent update failed', { nodeId, error: (error as Error)?.name });
    }
  }

  /** RN-10a — the node's answer to an offer (or its report of a rollback). */
  private updateAnswered(nodeId: string, frame: UpdateDeferredFrame | UpdatingFrame | UpdateFailedFrame): void {
    try {
      this.updates?.answered(nodeId, frame);
    } catch (error) {
      logger.warn('A node’s update answer could not be taken', { nodeId, error: (error as Error)?.name });
    }
  }

  // ── path facts with no turn running (RN-9) ────────────────────────────────────────────────────────────────────────

  /**
   * RN-9 (#1540, D6) — whether `nodeId` is online with an agent that works in a chosen checkout (its live
   * `hello.agentVersion` from 0.4.0 on): only such a node is asked `path-facts` here or sent a spawn naming a checkout.
   */
  worksInCheckouts(nodeId: string): boolean {
    const hello = this.nodes.get(nodeId)?.control?.hello;
    return hello !== undefined && agentAtLeast(hello.agentVersion, NODE_CHECKOUT_AGENT_VERSION);
  }

  /**
   * RN-9 (#1540, D6) — ask `nodeId` for path facts with no turn running: `params` is RN-5's query as `rpc` params
   * (`encodePathFactsQuery`), the answer RN-5's answer (`decodePathFactsAnswer` reads it against the query). Rejects
   * with {@link NodeFactsError}: `offline` or `unsupported` before anything is sent, `busy`, `refused` (the node's
   * reason), `timeout`, `protocol`; the control connection ending meanwhile fails it as `offline`.
   */
  pathFacts(nodeId: string, params: Readonly<Record<string, string>>): Promise<Record<string, string>> {
    const state = this.nodes.get(nodeId);
    const control = state?.control;
    if (!state || !control?.hello || control.socket.readyState !== control.socket.OPEN) {
      return Promise.reject(new NodeFactsError('offline', `node ${nodeId} is not online`));
    }
    if (!agentAtLeast(control.hello.agentVersion, NODE_CHECKOUT_AGENT_VERSION)) {
      return Promise.reject(
        new NodeFactsError(
          'unsupported',
          `node ${nodeId} runs agent ${control.hello.agentVersion}, older than checkouts`,
        ),
      );
    }
    if (state.facts.size >= MAX_PATH_FACTS_PER_NODE) {
      return Promise.reject(new NodeFactsError('busy', `node ${nodeId} is being asked enough already`));
    }
    let id = this.factsSeq;
    do id = id >= MAX_PATH_FACTS_ID ? 1 : id + 1;
    while (state.facts.has(id));
    this.factsSeq = id;
    return new Promise<Record<string, string>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.settleFacts(
          state,
          id,
          new NodeFactsError('timeout', `no answer from the node within ${this.timing.factsTimeoutMs} ms`),
        );
      }, this.timing.factsTimeoutMs);
      timer.unref?.();
      state.facts.set(id, { id, control, timer, resolve, reject });
      try {
        control.socket.send(encodeControlFrame({ type: 'path-facts', id, query: JSON.stringify(params) }));
      } catch {
        this.settleFacts(state, id, new NodeFactsError('offline', `node ${nodeId} could not be asked`));
      }
    });
  }

  /** The question `id` is over: answered (`outcome` its answer) or failed. Once only. */
  private settleFacts(state: NodeState, id: number, outcome: Record<string, string> | NodeFactsError): void {
    const pending = state.facts.get(id);
    if (!pending) return;
    state.facts.delete(id);
    clearTimeout(pending.timer);
    if (outcome instanceof NodeFactsError) pending.reject(outcome);
    else pending.resolve(outcome);
  }

  /** A node's `path-facts-answer` or `path-facts-failed`: only for a question asked on that same connection. */
  private factsAnswered(control: Control, frame: PathFactsAnswerFrame | PathFactsFailedFrame): void {
    const state = this.stateOf(control.nodeId);
    const pending = state.facts.get(frame.id);
    if (!pending || pending.control !== control) {
      logger.debug('A node answered a path-facts question this side is not waiting for; ignored', {
        nodeId: control.nodeId,
      });
      return;
    }
    if (frame.type === 'path-facts-failed') {
      this.settleFacts(state, frame.id, new NodeFactsError('refused', frame.reason));
      return;
    }
    let answer: unknown;
    try {
      answer = JSON.parse(frame.answer);
    } catch {
      answer = undefined;
    }
    if (
      typeof answer !== 'object' ||
      answer === null ||
      Array.isArray(answer) ||
      !Object.values(answer).every((value) => typeof value === 'string')
    ) {
      this.settleFacts(state, frame.id, new NodeFactsError('protocol', 'the answer is not the facts by question'));
      return;
    }
    this.settleFacts(state, frame.id, answer as Record<string, string>);
  }

  /** When the main side last heard from `nodeId` on a live connection (ms), else undefined. */
  lastHeard(nodeId: string): number | undefined {
    const state = this.nodes.get(nodeId);
    return state?.control ? state.lastHeard : undefined;
  }

  /** The data connections `nodeId` holds right now. */
  dataChannelCount(nodeId: string): number {
    return this.nodes.get(nodeId)?.data.size ?? 0;
  }

  // ── control ────────────────────────────────────────────────────────────────────────────────────────────────────

  /** Whether one more control connection may wait for its authentication now (the routes ask before upgrading). */
  acceptsHandshake(): boolean {
    return !this.closed && this.handshakes.size < this.limits.maxPendingHandshakes;
  }

  /** Serve one control connection the routes upgraded. */
  acceptControl(socket: WebSocket, remote = ''): void {
    // Declared before the listener that reads it: a refused socket (below) raises its errors with none yet.
    let control: Control | undefined;
    // First, on every path: `ws` reports a malformed frame as an 'error' event even while closing, and an 'error'
    // nobody listens to would throw and end the host.
    socket.on('error', (error: Error) => {
      // The close that follows does the bookkeeping.
      if (!control || socketEndCause(error) !== 'broken') return;
      control.broken = true;
      // Its turns' connections may close before this one does.
      const state = this.nodes.get(control.nodeId);
      if (state?.control === control) for (const turn of state.resumables.values()) turn.link.protocolFailed();
    });
    if (!this.acceptsHandshake()) {
      closeSocket(socket, 1013, 'busy');
      return;
    }
    this.handshakes.add(socket);
    const nonce = newChallengeNonce();
    let phase: 'challenged' | 'authed' | 'online' | 'done' = 'challenged';
    const send = (frame: ControlFrame) => {
      if (socket.readyState === socket.OPEN) socket.send(encodeControlFrame(frame));
    };
    /** Turn the connection away: `bye` with `detail`, then a close with the fixed `close` code. */
    const refuse = (close: ControlCloseReason, detail: string, code = 1008) => {
      phase = 'done';
      if (close === 'protocol') {
        logger.warn('A node control connection broke the protocol; closed', { nodeId: control?.nodeId, detail });
        this.audit({
          action: 'control.refused',
          ...(control ? { nodeId: control.nodeId } : {}),
          reason: detail,
          remote,
        });
      }
      // An authenticated connection's generation ends now — not when the peer finishes the close handshake.
      const state = control ? this.nodes.get(control.nodeId) : undefined;
      if (state && control && state.control === control) {
        this.endControl(state, detail, { code, close, ...(close === 'protocol' ? { cause: 'broken' as const } : {}) });
        return;
      }
      send({ type: 'bye', reason: detail.slice(0, MAX_BYE_REASON) });
      closeSocket(socket, code, close);
    };
    const authTimer = setTimeout(() => {
      if (phase === 'challenged' || phase === 'authed') refuse('auth-timeout', 'authentication timed out');
    }, this.timing.authTimeoutMs);
    authTimer.unref?.();
    let pingTimer: ReturnType<typeof setInterval> | undefined;

    const authenticate = (frame: Extract<ControlFrame, { type: 'auth' }>) => {
      let node: ReturnType<RemoteNodeRegistry['get']>;
      try {
        node = this.registry.get(frame.nodeId);
      } catch (error) {
        logger.error('Node registry unreadable; refusing a node login', { error: (error as Error)?.name });
        refuse('registry-unavailable', 'the main host cannot read its node registry right now', 1011);
        return;
      }
      if (node?.revokedAt !== undefined) {
        this.audit({ action: 'auth.refused', nodeId: frame.nodeId, reason: 'revoked', remote });
        phase = 'done';
        send({ type: 'revoked' });
        closeSocket(socket, 1008, 'revoked');
        return;
      }
      if (!node) {
        this.audit({ action: 'auth.refused', nodeId: frame.nodeId, reason: 'unknown-node', remote });
        refuse('auth-refused', 'authentication refused');
        return;
      }
      const verdict = verifyNodeAuth(frame, {
        nodeId: node.id,
        nonce,
        publicKey: node.publicKey,
        now: this.now(),
      });
      if (!verdict.ok) {
        this.audit({ action: 'auth.refused', nodeId: frame.nodeId, reason: verdict.reason, remote });
        refuse('auth-refused', 'authentication refused');
        return;
      }
      const state = this.stateOf(node.id);
      // A node's second connection ends the first (its generation ends with it).
      if (state.control) {
        const cause = state.control.broken ? 'broken' : 'lost';
        this.endControl(state, 'replaced by a newer connection', { close: 'replaced', cause });
      }
      state.generation += 1;
      control = {
        socket,
        nodeId: node.id,
        generation: state.generation,
        since: this.now(),
        clockOffsetMs: this.now() - frame.ts,
        clockSampleAt: this.now(),
      };
      state.control = control;
      state.lastHeard = this.now();
      this.handshakes.delete(socket);
      phase = 'authed';
      this.writeLastSeen(state, node.id, true);
    };

    socket.on('message', (raw: unknown) => {
      if (phase === 'done') return;
      let frame: ControlFrame;
      try {
        frame = decodeControlFrame(textOf(raw), 'node');
      } catch (error) {
        refuse('protocol', `protocol: ${(error as Error).message}`);
        return;
      }
      if (control) {
        const state = this.stateOf(control.nodeId);
        if (state.control !== control) return; // replaced: this socket is on its way out
        state.lastHeard = this.now();
        this.writeLastSeen(state, control.nodeId, false);
      }
      switch (frame.type) {
        case 'auth':
          if (phase !== 'challenged') return refuse('protocol', 'protocol: auth twice');
          return authenticate(frame);
        case 'hello':
          if (phase !== 'authed' || !control) return refuse('protocol', 'protocol: hello before auth');
          control.hello = frame;
          phase = 'online';
          clearTimeout(authTimer);
          this.recordHello(control.nodeId, frame);
          this.reconcileLiveTurns(control.nodeId, frame.liveTurns);
          // RN-10a — the end of an update it was given, either way; then whether one is due now.
          try {
            this.updates?.hello(control.nodeId, frame.agentVersion);
          } catch (error) {
            logger.warn('A node’s hello could not be checked against its update', { error: (error as Error)?.name });
          }
          this.considerUpdate(control.nodeId, 'hello');
          pingTimer = setInterval(() => this.keepAlive(control as Control), this.timing.pingIntervalMs);
          pingTimer.unref?.();
          logger.info('Remote node online', { nodeId: control.nodeId, agentVersion: frame.agentVersion });
          return;
        case 'ping':
          if (phase !== 'online') return refuse('protocol', 'protocol: ping before hello');
          send({ type: 'pong' });
          return;
        case 'pong':
          if (phase !== 'online') return refuse('protocol', 'protocol: pong before hello');
          return;
        case 'turn-ended':
          if (phase !== 'online' || !control) return refuse('protocol', 'protocol: turn-ended before hello');
          this.turnEnded(control.nodeId, frame);
          this.turnNotOpened(control.nodeId, frame);
          // Every report is answered — a repeat too — so the node stops re-sending it.
          send({ type: 'turn-ended-ack', sessionKey: frame.sessionKey, turnId: frame.turnId, cleared: frame.cleared });
          return;
        case 'read-piece':
        case 'read-failed':
          if (phase !== 'online' || !control) return refuse('protocol', `protocol: ${frame.type} before hello`);
          this.readAnswered(control, frame);
          return;
        case 'path-facts-answer':
        case 'path-facts-failed':
          if (phase !== 'online' || !control) return refuse('protocol', `protocol: ${frame.type} before hello`);
          this.factsAnswered(control, frame);
          return;
        case 'update-deferred':
        case 'updating':
        case 'update-failed':
          if (phase !== 'online' || !control) return refuse('protocol', `protocol: ${frame.type} before hello`);
          this.updateAnswered(control.nodeId, frame);
          return;
        case 'time':
          if (phase !== 'online' || !control) return refuse('protocol', 'protocol: time before hello');
          // J3 — the answer to this connection's last probe only (an old one says nothing about now).
          if (control.timeProbe === frame.id) {
            control.timeProbe = undefined;
            control.clockOffsetMs = this.now() - frame.ts;
            control.clockSampleAt = this.now();
          }
          return;
        case 'resume-turn':
          if (phase !== 'online' || !control) return refuse('protocol', 'protocol: resume-turn before hello');
          this.resumeTurn(control, frame, send, remote);
          return;
        case 'bye': {
          phase = 'done';
          // The node is leaving: its generation ends now, not when the close handshake finishes.
          const state = control ? this.nodes.get(control.nodeId) : undefined;
          if (state && control && state.control === control) {
            this.endControl(state, frame.reason, { code: 1000, close: 'bye' });
          } else {
            closeSocket(socket, 1000, 'bye');
          }
          return;
        }
        default:
          refuse('protocol', `protocol: a node does not send ${frame.type}`);
      }
    });

    socket.on('close', (code: number) => {
      phase = 'done';
      clearTimeout(authTimer);
      if (pingTimer) clearInterval(pingTimer);
      this.handshakes.delete(socket);
      if (!control) return;
      const state = this.stateOf(control.nodeId);
      if (state.control !== control) return;
      const cause = control.broken ? 'broken' : socketEndCause(code);
      this.endControl(state, 'control connection lost', { close: 'bye', ...(cause ? { cause } : {}) });
    });
    send({ type: 'challenge', nonce });
  }

  /** Ping an idle control connection; end one that went silent. */
  private keepAlive(control: Control): void {
    const state = this.stateOf(control.nodeId);
    if (state.control !== control) return;
    if (this.now() - (state.lastHeard ?? 0) > this.timing.deadAfterMs) {
      logger.warn('Remote node went silent; ending its control connection', { nodeId: control.nodeId });
      this.endControl(state, 'no answer from the node', { close: 'silent', cause: control.broken ? 'broken' : 'lost' });
      return;
    }
    if (control.socket.readyState === control.socket.OPEN) {
      control.socket.send(encodeControlFrame({ type: 'ping' }));
      // RN-10b (J3) — the node's clock, asked again each round (a clock corrected mid-connection is followed).
      if (control.hello && agentAtLeast(control.hello.agentVersion, NODE_RESUME_AGENT_VERSION)) {
        this.timeProbeSeq = this.timeProbeSeq >= MAX_PATH_FACTS_ID ? 1 : this.timeProbeSeq + 1;
        control.timeProbe = this.timeProbeSeq;
        control.socket.send(encodeControlFrame({ type: 'time-probe', id: this.timeProbeSeq }));
      }
    }
    // RN-10a — a deferral's or a failure's wait may have run out, or a turn ended without a signal this side saw.
    this.considerUpdate(control.nodeId, 'tick');
  }

  /**
   * The end of a control generation: the socket closes (when it has not) with the fixed `close` code, the generation
   * moves on, its unused channel tokens die and its data connections — its turns — end now. `reason` is for people:
   * the log, and the `bye` the node gets.
   */
  private endControl(
    state: NodeState,
    reason: string,
    opts: {
      readonly close: ControlCloseReason;
      readonly revoked?: boolean;
      readonly code?: number;
      /**
       * Why, when nobody chose it (a removal, a stop, a `bye`, a clean close): `lost` — the connection went, a plain
       * channel's turn may run again; `broken` — it broke the protocol, no turn it ends does. A resumable turn waits out
       * its window either way: past it the node did not come back, which is a loss — but not after `broken`.
       */
      readonly cause?: 'lost' | 'broken';
    },
  ): void {
    const control = state.control;
    state.control = undefined;
    state.generation += 1;
    if (control) {
      const socket = control.socket;
      if (socket.readyState === socket.OPEN) {
        try {
          socket.send(
            encodeControlFrame(
              opts.revoked ? { type: 'revoked' } : { type: 'bye', reason: reason.slice(0, MAX_BYE_REASON) },
            ),
          );
        } catch {
          // The close below still ends it.
        }
        closeSocket(socket, opts.code ?? (opts.revoked ? 1008 : 1000), opts.close);
      } else {
        try {
          socket.terminate();
        } catch {
          // Already gone.
        }
      }
      this.writeLastSeen(state, control.nodeId, true);
      logger.info('Remote node control connection ended', { nodeId: control.nodeId, reason });
    }
    // A turn that waits for its node has nothing there yet. A node that leaves (its agent stops, or restarts) is lost for
    // it as one whose connection went: it asks again when the node is back. Not when this side ends it, nor `broken`.
    const lost = { lost: opts.cause === 'lost' || (opts.cause === undefined && opts.close === 'bye') };
    for (const pending of [...state.pending.values()]) this.dropPending(state, pending, reason, lost);
    for (const claim of [...state.claimed.values()]) this.abandonClaim(claim, reason, lost);
    // … nor one whose data connection is there and has not said its first word: no spawn crossed, and no window waits.
    if (lost.lost) {
      for (const turn of [...state.resumables.values()]) {
        if (turn.link.neverOpened) turn.link.abandon(reason, { lost: true });
      }
    }
    // A plain channel's turn ends with it; a resumable turn's link only detaches (the window starts).
    if (opts.cause === 'broken') for (const turn of state.resumables.values()) turn.link.protocolFailed();
    for (const data of [...state.data.values()]) data.close(reason, opts.cause === 'lost' ? { lost: true } : undefined);
    // RN-9 — the questions asked on that connection have no answer to wait for any more.
    for (const pending of [...state.facts.values()]) {
      if (pending.control === control) {
        this.settleFacts(state, pending.id, new NodeFactsError('offline', `the control connection ended: ${reason}`));
      }
    }
    for (const waiting of state.readQueue.splice(0)) {
      waiting.read.reject(new NodeReadError('offline', `the control connection ended: ${reason}`));
    }
    for (const read of [...state.reads.values()]) {
      this.settleRead(state, read, new NodeReadError('offline', `the control connection ended: ${reason}`));
    }
  }

  // ── reads (RN-7) ───────────────────────────────────────────────────────────────────────────────────────────────

  /** Whether `nodeId` is online with an agent that answers `read` (its `hello.agentVersion`, review R1 of #1611). */
  answersReads(nodeId: string): boolean {
    const hello = this.nodes.get(nodeId)?.control?.hello;
    return hello !== undefined && agentAtLeast(hello.agentVersion, NODE_READS_AGENT_VERSION);
  }

  /**
   * Read from `nodeId` over its control connection: `query` is the `read` frame's (`encodeNodeReadQuery`). Resolves
   * with the whole answer; rejects with {@link NodeReadError} — `offline` before anything is sent when the node is not
   * online (or when its connection ends mid-read), `unsupported` before anything is sent when its agent predates the
   * reads, `refused` with the node's reason, `timeout`, `protocol`, or `too-large` past `maxBytes` (at most
   * {@link MAX_NODE_READ_ANSWER_BYTES}).
   *
   * Review C1b (RN-9) — `authorize`, when given, runs at the moment the frame would be sent (at once, or when a slot
   * opens for a read that waited in the node's line): a throw and the read is not sent, it fails with that error.
   */
  read(
    nodeId: string,
    query: string,
    options: { readonly maxBytes?: number; readonly authorize?: () => void } = {},
  ): Promise<Buffer> {
    const state = this.nodes.get(nodeId);
    const control = state?.control;
    if (!state || !control?.hello || control.socket.readyState !== control.socket.OPEN) {
      return Promise.reject(new NodeReadError('offline', `node ${nodeId} is not online`));
    }
    if (!agentAtLeast(control.hello.agentVersion, NODE_READS_AGENT_VERSION)) {
      return Promise.reject(
        new NodeReadError(
          'unsupported',
          `node ${nodeId} runs agent ${control.hello.agentVersion}, which does not answer reads`,
        ),
      );
    }
    this.readSeq = this.readSeq >= MAX_READ_ID ? 1 : this.readSeq + 1;
    const id = this.readSeq;
    const maxBytes = Math.min(options.maxBytes ?? MAX_NODE_READ_ANSWER_BYTES, MAX_NODE_READ_ANSWER_BYTES);
    return new Promise<Buffer>((resolve, reject) => {
      const read: PendingRead = { id, control, maxBytes, received: 0, chunks: [], resolve, reject };
      const send = () => {
        try {
          options.authorize?.();
        } catch (error) {
          reject(error);
          return;
        }
        state.reads.set(id, read);
        this.armRead(state, read, this.timing.readAnswerTimeoutMs);
        try {
          control.socket.send(encodeControlFrame({ type: 'read', id, query }));
        } catch {
          this.settleRead(state, read, new NodeReadError('offline', `node ${nodeId} could not be asked`));
        }
      };
      // Review R3 of #1611 (H3): a slot of the node's share, or a place in its line.
      if (state.reads.size < this.maxReadsPerNode) send();
      else state.readQueue.push({ read, send });
    });
  }

  /** A slot is free: the next read in the node's line goes — unless its control connection is gone (then: offline). */
  private sendNextRead(state: NodeState): void {
    while (state.reads.size < this.maxReadsPerNode && state.readQueue.length > 0) {
      const next = state.readQueue.shift() as { read: PendingRead; send: () => void };
      if (
        state.control !== next.read.control ||
        next.read.control.socket.readyState !== next.read.control.socket.OPEN
      ) {
        next.read.reject(new NodeReadError('offline', 'the control connection ended before the read was sent'));
        continue;
      }
      next.send();
    }
  }

  /** The read's wait for its next piece: `ms` from now, then it fails as timed out. */
  private armRead(state: NodeState, read: PendingRead, ms: number): void {
    if (read.timer) clearTimeout(read.timer);
    read.timer = setTimeout(() => {
      this.settleRead(state, read, new NodeReadError('timeout', `no answer from the node within ${ms} ms`));
    }, ms);
    read.timer.unref?.();
  }

  /** The read is over: answered (`outcome` a buffer) or failed. Once only. */
  private settleRead(state: NodeState, read: PendingRead, outcome: Buffer | NodeReadError): void {
    if (state.reads.get(read.id) !== read) return;
    state.reads.delete(read.id);
    if (read.timer) clearTimeout(read.timer);
    if (outcome instanceof NodeReadError) read.reject(outcome);
    else read.resolve(outcome);
    // The slot is free only now that the read has settled (review R3 of #1611, H3).
    this.sendNextRead(state);
  }

  /** A node's `read-piece` or `read-failed`: the piece is checked against what was asked and what came before. */
  private readAnswered(control: Control, frame: ReadPieceFrame | ReadFailedFrame): void {
    const state = this.stateOf(control.nodeId);
    const read = state.reads.get(frame.id);
    if (!read || read.control !== control) {
      logger.debug('A node answered a read this side is not waiting for; ignored', { nodeId: control.nodeId });
      return;
    }
    if (frame.type === 'read-failed') {
      this.settleRead(state, read, new NodeReadError('refused', frame.reason));
      return;
    }
    const fail = (detail: string) => this.settleRead(state, read, new NodeReadError('protocol', detail));
    if (frame.offset !== read.received) {
      fail('a piece of the answer came out of order');
      return;
    }
    if (read.size === undefined) {
      if (frame.size > read.maxBytes) {
        this.settleRead(
          state,
          read,
          new NodeReadError('too-large', `the answer is larger than ${read.maxBytes} bytes`),
        );
        return;
      }
      read.size = frame.size;
    } else if (frame.size !== read.size) {
      fail('the answer’s size changed between its pieces');
      return;
    }
    const data = Buffer.from(frame.data, 'base64');
    if (read.received + data.length > read.size) {
      fail('the node sent more than the size it named');
      return;
    }
    if (data.length === 0 && read.received < read.size) {
      fail('an empty piece of an answer not yet whole');
      return;
    }
    read.chunks.push(data);
    read.received += data.length;
    if (read.received === read.size) {
      this.settleRead(state, read, Buffer.concat(read.chunks, read.size));
      return;
    }
    this.armRead(state, read, this.timing.readPieceTimeoutMs);
    if (control.socket.readyState === control.socket.OPEN) {
      control.socket.send(encodeControlFrame({ type: 'read-next', id: read.id, offset: read.received }));
    }
  }

  private recordHello(nodeId: string, hello: HelloFrame): void {
    try {
      this.registry.recordHello(nodeId, {
        os: hello.os,
        arch: hello.arch,
        cores: hello.cores,
        memBytes: hello.memBytes,
        workRoot: hello.workRoot,
        // RN-7 (review R2 of #1611, G4) — whether it answers reads, said of it while it is offline too.
        agentVersion: hello.agentVersion,
      });
    } catch (error) {
      logger.warn('Could not record a node hello', { nodeId, error: (error as Error)?.name });
    }
  }

  private writeLastSeen(state: NodeState, nodeId: string, force: boolean): void {
    const now = this.now();
    if (!force && state.lastSeenWritten !== undefined && now - state.lastSeenWritten < LAST_SEEN_EVERY_MS) return;
    state.lastSeenWritten = now;
    try {
      this.registry.touch(nodeId, now);
    } catch (error) {
      logger.warn('Could not record a node lastSeen', { nodeId, error: (error as Error)?.name });
    }
  }

  // ── data channels ──────────────────────────────────────────────────────────────────────────────────────────────

  /**
   * Ask `nodeId` to open a data connection for one turn; resolves with the main side's end once the node dialed in
   * with the token. Refused (rejects) when the node is not online or is at a cap — the turns it has not confirmed
   * ended included; rejects when the token expires unused, the control generation ends, or the node is deleted.
   */
  openChannel(nodeId: string, request: ChannelRequest): Promise<FrameChannel> {
    // First: a turn that was stopped is not one whose node is offline (that one may run on the main host instead).
    if (request.unwanted?.aborted) return Promise.reject(new HubRefusedError(TURN_STOPPED_REASON));
    const state = this.nodes.get(nodeId);
    const control = state?.control;
    if (!state || !control?.hello || control.socket.readyState !== control.socket.OPEN) {
      return Promise.reject(new HubRefusedError(`node ${nodeId} is not online`, { offline: true }));
    }
    // RN-10a (A52) — no turn on an agent below the protocol floor: it may not understand the spawn. Nothing is sent.
    if (!agentAtLeast(control.hello.agentVersion, NODE_TURN_AGENT_FLOOR)) {
      return Promise.reject(
        new HubRefusedError(
          `node ${nodeId} runs agent ${control.hello.agentVersion}, older than ${NODE_TURN_AGENT_FLOOR} — run the install line on it once more`,
        ),
      );
    }
    // RN-10a — the node is restarting into a new agent bundle: it is about to go offline; nothing is sent to it.
    if (this.updates?.statusOf(nodeId)?.phase === 'updating') {
      return Promise.reject(new HubRefusedError(`node ${nodeId} is updating its agent`, { offline: true }));
    }
    // RN-10b (review round 1 of #1679, G2) — re-attach tokens are not new turns: at most one per resumable turn (which
    // holds its own place), never counted here — and they do not crowd out new turns either.
    if (this.newTurnTokens(state) >= this.limits.maxPendingChannelsPerNode) {
      return Promise.reject(new HubRefusedError(`node ${nodeId} has too many unused channel tokens`));
    }
    // Upgrades that spent their token but have not attached yet hold a place too — and (RN-10b) turns waiting for
    // their connection to come back.
    if (this.runningChannels(state) >= this.limits.maxDataChannelsPerNode) {
      return Promise.reject(new HubRefusedError(`node ${nodeId} runs too many turns at once`));
    }
    // Bounded at admission, never by dropping: a session with this many turns not confirmed ended takes no new one.
    if (this.unconfirmedTurnsOf(request.sessionKey, request.turnId) >= MAX_UNCONFIRMED_TURNS_PER_SESSION) {
      return Promise.reject(
        new HubRefusedError(
          `session ${request.sessionKey} already has ${MAX_UNCONFIRMED_TURNS_PER_SESSION} turns whose end is not confirmed — it takes no new one`,
        ),
      );
    }
    // A held turn is never dropped to make room (its `turn-ended` must still find it): at the cap, no new one.
    if (state.turns.size >= this.limits.maxUnconfirmedTurnsPerNode) {
      return Promise.reject(
        new HubRefusedError(`node ${nodeId} holds too many turns it has not confirmed ended — it takes no new one`),
      );
    }
    const channelId = `ch_${randomBytes(12).toString('hex')}`;
    const token = randomBytes(32).toString('base64url');
    // RN-10b — an agent that resumes gets the turn's secret (only once, here); this side keeps its hash.
    const resume = agentAtLeast(control.hello.agentVersion, NODE_RESUME_AGENT_VERSION)
      ? randomBytes(32).toString('base64url')
      : undefined;
    const waits =
      request.afterEarlierTurn === true && agentAtLeast(control.hello.agentVersion, NODE_WAITS_AGENT_VERSION);
    const ttlMs = waits ? this.timing.waitingChannelTokenTtlMs : this.timing.channelTokenTtlMs;
    const expired = waits
      ? { reason: EARLIER_TURN_REASON, cause: { earlierTurn: true } }
      : { reason: TOKEN_EXPIRED_REASON, cause: { lost: true } };
    return new Promise<FrameChannel>((resolve, reject) => {
      const timer = setTimeout(() => {
        const pending = state.pending.get(channelId);
        if (pending) this.dropPending(state, pending, expired.reason, expired.cause);
      }, ttlMs);
      timer.unref?.();
      request.unwanted?.addEventListener(
        'abort',
        () => {
          const pending = state.pending.get(channelId);
          if (!pending) return;
          this.dropPending(state, pending, TURN_STOPPED_REASON);
          // The node may wait with it for an earlier turn: told, it neither waits on nor dials with a void token.
          if (waits) control.socket.send(encodeControlFrame({ type: 'channel-unwanted', channelId }));
        },
        { once: true },
      );
      state.pending.set(channelId, {
        channelId,
        nodeId,
        generation: control.generation,
        sessionKey: request.sessionKey,
        turnId: request.turnId,
        tokenHash: hashToken(token),
        expiresAt: this.now() + ttlMs,
        timer,
        expired,
        resolve,
        reject,
        ...(resume ? { resumeHash: hashToken(resume) } : {}),
      });
      this.rememberTurn(state, request.sessionKey, request.turnId);
      control.socket.send(
        encodeControlFrame({
          type: 'open-channel',
          channelId,
          token,
          sdkVersion: request.sdkVersion,
          cliVersion: request.cliVersion,
          sessionKey: request.sessionKey,
          turnId: request.turnId,
          ...(resume ? { resume } : {}),
          // A little less than the token lives: the dial needs its time too.
          ...(waits ? { waitMs: ttlMs - Math.min(10_000, Math.ceil(ttlMs / 10)) } : {}),
        }),
      );
    });
  }

  /**
   * Spend the token of data connection `channelId` (from the upgrade's `Authorization` header, never a URL): the
   * claim when it admits the connection now, else why not. A token that does not match leaves the channel waiting
   * for the right one; anything else that is wrong with a matching token ends the channel.
   */
  claimChannel(channelId: string, authorization: unknown): ChannelClaim | { refused: ClaimRefusal } {
    let found: { state: NodeState; pending: PendingChannel } | undefined;
    for (const state of this.nodes.values()) {
      const pending = state.pending.get(channelId);
      if (pending) found = { state, pending };
    }
    if (!found) return { refused: 'unknown' };
    const { state, pending } = found;
    const match = typeof authorization === 'string' ? /^Bearer ([\x21-\x7e]{16,512})$/.exec(authorization) : null;
    if (!match || !timingSafeEqual(hashToken(match[1]), pending.tokenHash)) return { refused: 'bad-token' };
    // The right token: whatever happens now, it is spent.
    state.pending.delete(channelId);
    clearTimeout(pending.timer);
    const control = state.control;
    let refusal: ClaimRefusal | undefined;
    if (this.now() >= pending.expiresAt) refusal = 'expired';
    else if (pending.generation !== state.generation || control?.generation !== pending.generation) {
      refusal = 'stale-generation';
    } else if (!control?.hello || control.socket.readyState !== control.socket.OPEN) refusal = 'node-offline';
    // A re-attach takes no new place: its turn holds one already.
    else if (!pending.resumeOf && this.runningChannels(state) >= this.limits.maxDataChannelsPerNode)
      refusal = 'too-many';
    if (refusal) {
      this.unclaimed(state, pending);
      // Too late, or the connection that asked for it is going: nothing of the turn ran, and it may be asked again.
      // A node that broke the protocol is no lost connection, here as at that connection's close.
      const lost = refusal !== 'too-many' && control?.broken !== true;
      const cause = refusal === 'expired' ? pending.expired.cause : { lost };
      const why = refusal === 'expired' ? pending.expired.reason : refusal;
      pending.reject(new HubRefusedError(`data connection for ${channelId} refused: ${why}`, cause));
      return { refused: refusal };
    }
    const claim: ChannelClaim = {
      channelId,
      nodeId: pending.nodeId,
      generation: pending.generation,
      sessionKey: pending.sessionKey,
      turnId: pending.turnId,
      ...(pending.resumeHash ? { resumeHash: pending.resumeHash } : {}),
      ...(pending.resumeOf ? { resumeOf: pending.resumeOf } : {}),
      resolve: pending.resolve,
      reject: pending.reject,
    };
    state.claimed.set(channelId, claim);
    return claim;
  }

  /** The upgrade of a claimed channel failed, or its generation ended first: the turn learns now. */
  abandonClaim(claim: ChannelClaim, reason: string, cause?: { readonly lost: boolean }): void {
    const state = this.nodes.get(claim.nodeId);
    if (state?.claimed.get(claim.channelId) !== claim) return;
    state.claimed.delete(claim.channelId);
    // No data connection, so no spawn reached the node: nothing of the turn ran there.
    this.unclaimed(state, claim);
    claim.reject(new HubRefusedError(`data connection for ${claim.channelId} not attached: ${reason}`, cause));
  }

  /**
   * A channel token that never became a connection (refused, unused, its upgrade failed): a new turn's channel leaves
   * the turn (nothing of it ran); a re-attach (RN-10b) only stops being in flight — the turn stays detached.
   */
  private unclaimed(
    state: NodeState,
    pending: {
      readonly channelId: string;
      readonly sessionKey: string;
      readonly turnId: string;
      readonly resumeOf?: string;
    },
  ): void {
    if (pending.resumeOf === undefined) {
      this.forgetTurn(state, pending.sessionKey, pending.turnId);
      return;
    }
    const entry = state.resumables.get(pending.resumeOf);
    if (entry?.resuming === pending.channelId) entry.resuming = undefined;
  }

  /** Unused channel tokens for new turns (re-attach tokens, one per resumable turn at most, are not counted — G2). */
  private newTurnTokens(state: NodeState): number {
    let count = 0;
    for (const pending of state.pending.values()) if (pending.resumeOf === undefined) count += 1;
    return count;
  }

  /** Data connections a node holds a place for: attached, claimed, and (RN-10b) resumable turns detached from theirs. */
  private runningChannels(state: NodeState): number {
    let detached = 0;
    for (const entry of state.resumables.values()) if (entry.current === undefined) detached += 1;
    return state.data.size + state.claimed.size + detached;
  }

  /** The upgraded data connection a claim admitted: becomes the turn's channel. */
  attachChannel(claim: ChannelClaim, socket: WebSocket): void {
    const state = this.stateOf(claim.nodeId);
    const stillClaimed = state.claimed.get(claim.channelId) === claim;
    state.claimed.delete(claim.channelId);
    const stale = !stillClaimed || state.generation !== claim.generation || !state.control;
    if (claim.resumeOf !== undefined) {
      this.reattach(state, claim, socket, stale);
      return;
    }
    if (claim.resumeHash !== undefined && !stale) {
      this.attachResumable(state, claim, socket);
      return;
    }
    const channel = webSocketFrameChannel(socket);
    if (stale) {
      // The generation ended between the claim and the upgrade: the turn is over before anything of it ran.
      channel.close('the control connection that asked for this channel is gone');
      if (stillClaimed) this.forgetTurn(state, claim.sessionKey, claim.turnId);
      claim.reject(new HubRefusedError(`data connection for ${claim.channelId} refused: stale-generation`));
      return;
    }
    state.data.set(claim.channelId, {
      channelId: claim.channelId,
      generation: claim.generation,
      sessionKey: claim.sessionKey,
      turnId: claim.turnId,
      close: (reason, info) => channel.close(reason, info),
      socket,
    });
    const turn = this.rememberTurn(state, claim.sessionKey, claim.turnId, { attempt: false });
    turn.attached += 1;
    channel.onClose(() => {
      state.data.delete(claim.channelId);
      turn.attached -= 1;
      // A confirmed turn leaves only now: the confirmation is not forgotten while its data connection is still there.
      if (turn.confirmed && turn.attached <= 0 && state.turns.get(turnKey(turn.sessionKey, turn.turnId)) === turn) {
        state.turns.delete(turnKey(turn.sessionKey, turn.turnId));
      }
      this.considerUpdate(claim.nodeId, 'turn-ended');
    });
    // The turn's `exit` with `cleared: true` confirms its end (a later `turn-ended` for it is a repeat). Any other end
    // keeps it until the node's `turn-ended {cleared: true}`.
    channel.onFrame((frame) => {
      if (frame.type === 'exit' && frame.cleared === true) {
        this.confirmTurn(state, claim.nodeId, claim.sessionKey, claim.turnId);
      }
    });
    claim.resolve(channel);
  }

  /**
   * RN-10b — the first connection of a resumable turn: the turn's channel is a turn link over it (resolved to the
   * turn now), kept here until the link is finished so the node can re-attach it.
   */
  private attachResumable(state: NodeState, claim: ChannelClaim, socket: WebSocket): void {
    const connection = webSocketMessageChannel(socket, decodeLinkMessage);
    const key = turnKey(claim.sessionKey, claim.turnId);
    // One link per turn: an earlier one of the same turn (a second channel asked for it) is over.
    state.resumables.get(key)?.link.abandon('replaced by a new channel for the same turn');
    const link = createTurnLink({ windowMs: this.timing.resumeWindowMs });
    const entry: ResumableTurn = {
      sessionKey: claim.sessionKey,
      turnId: claim.turnId,
      link,
      secretHash: claim.resumeHash as Buffer,
    };
    state.resumables.set(key, entry);
    const turn = this.rememberTurn(state, claim.sessionKey, claim.turnId, { attempt: false });
    // The turn holds its place for the link's whole life, across its connections.
    turn.attached += 1;
    link.onState((linkState, reason) => {
      if (linkState === 'detached') {
        logger.info('A node turn’s connection was lost; waiting for it to come back', {
          nodeId: claim.nodeId,
          sessionKey: claim.sessionKey,
          reason,
        });
        this.tellTurnLink(claim.nodeId, entry, 'reconnecting');
      } else if (linkState === 'attached' && entry.current !== claim.channelId) {
        logger.info('A node turn’s connection came back', { nodeId: claim.nodeId, sessionKey: claim.sessionKey });
        this.tellTurnLink(claim.nodeId, entry, 'resumed');
      } else if (linkState === 'finished') {
        if (state.resumables.get(key) === entry) state.resumables.delete(key);
        turn.attached -= 1;
        // Stopped or lost before the first exchange: no spawn went out on it, as with a token nobody used.
        if (link.neverOpened) this.forgetTurn(state, claim.sessionKey, claim.turnId);
        if (turn.confirmed && turn.attached <= 0 && state.turns.get(key) === turn) state.turns.delete(key);
        this.tellTurnLink(claim.nodeId, entry, 'ended');
        // RN-10a × RN-10b — a resumable turn is over when its link is: a deferred update may go now.
        this.considerUpdate(claim.nodeId, 'turn-ended');
      }
    });
    link.onFrame((frame) => {
      if (frame.type === 'exit' && frame.cleared === true) {
        this.confirmTurn(state, claim.nodeId, claim.sessionKey, claim.turnId);
      }
    });
    this.carry(state, entry, claim, socket, connection);
    claim.resolve(link);
  }

  /** RN-10b — a `resume-channel` connection: the turn's link goes on over it (the resume exchange first). */
  private reattach(state: NodeState, claim: ChannelClaim, socket: WebSocket, stale: boolean): void {
    const connection = webSocketMessageChannel(socket, decodeLinkMessage);
    const entry = state.resumables.get(claim.resumeOf as string);
    if (entry?.resuming === claim.channelId) entry.resuming = undefined;
    if (stale || !entry || entry.link.state === 'finished') {
      connection.close('this turn can no longer be re-attached');
      return;
    }
    this.audit({ action: 'turn.resume', nodeId: claim.nodeId, session: claim.sessionKey });
    this.carry(state, entry, claim, socket, connection);
  }

  /** RN-10b — put `entry`'s link on this connection (counted as one of the node's data connections while open). */
  private carry(
    state: NodeState,
    entry: ResumableTurn,
    claim: ChannelClaim,
    socket: WebSocket,
    connection: WebSocketMessageChannel<LinkMessage>,
  ): void {
    state.data.set(claim.channelId, {
      channelId: claim.channelId,
      generation: claim.generation,
      sessionKey: claim.sessionKey,
      turnId: claim.turnId,
      close: (reason) => connection.close(reason), // A link that never opened has its reason already (`endControl`).
      socket,
    });
    connection.onClose(() => {
      state.data.delete(claim.channelId);
      if (entry.current === claim.channelId) entry.current = undefined;
    });
    entry.current = claim.channelId;
    entry.link.attach(connection);
  }

  private tellTurnLink(nodeId: string, entry: ResumableTurn, event: TurnLinkEvent): void {
    try {
      this.onTurnLink?.(nodeId, entry.sessionKey, entry.turnId, event, this.timing.resumeWindowMs);
    } catch (error) {
      logger.warn('Reporting a node turn’s connection state failed', { nodeId, error: (error as Error)?.name });
    }
  }

  /**
   * RN-10b — the node asks to re-attach a turn whose connection it lost. Only a turn this node holds as resumable, with
   * that turn's secret, gets a new one-time channel token of this generation; anything else is refused with a code.
   * A connection this side still holds for the turn goes first (the node says it is gone).
   */
  private resumeTurn(
    control: Control,
    frame: ResumeTurnFrame,
    send: (frame: ControlFrame) => void,
    remote: string,
  ): void {
    const state = this.stateOf(control.nodeId);
    const entry = state.resumables.get(turnKey(frame.sessionKey, frame.turnId));
    const refuseResume = (reason: ResumeRefusal) => {
      this.audit({
        action: 'turn.resume-refused',
        nodeId: control.nodeId,
        session: frame.sessionKey,
        reason,
        ...(remote ? { remote } : {}),
      });
      send({ type: 'resume-refused', sessionKey: frame.sessionKey, turnId: frame.turnId, reason });
    };
    if (!entry || entry.link.state === 'finished') {
      refuseResume('unknown-turn');
      return;
    }
    if (!timingSafeEqual(hashToken(frame.resume), entry.secretHash)) {
      refuseResume('bad-secret');
      return;
    }
    // The node dropped the connection before the hub heard its first word, and asks here before the close arrives: no
    // spawn went to it. The turn asks again with a channel of its own; this one is over on both sides.
    if (entry.link.neverOpened) {
      entry.link.abandon('the connection to the node was lost before its first message', { lost: true });
      refuseResume('unknown-turn');
      return;
    }
    // One re-attach at a time: an earlier token not yet used is dropped first.
    if (entry.resuming !== undefined) {
      const earlier = state.pending.get(entry.resuming);
      if (earlier) this.dropPending(state, earlier, 'a newer re-attach of the same turn');
      entry.resuming = undefined;
    }
    if (entry.current !== undefined) state.data.get(entry.current)?.close('the node is re-attaching this turn');
    const channelId = `ch_${randomBytes(12).toString('hex')}`;
    const token = randomBytes(32).toString('base64url');
    const timer = setTimeout(() => {
      const pending = state.pending.get(channelId);
      if (pending) this.dropPending(state, pending, TOKEN_EXPIRED_REASON);
    }, this.timing.channelTokenTtlMs);
    timer.unref?.();
    state.pending.set(channelId, {
      channelId,
      nodeId: control.nodeId,
      generation: control.generation,
      sessionKey: frame.sessionKey,
      turnId: frame.turnId,
      tokenHash: hashToken(token),
      expiresAt: this.now() + this.timing.channelTokenTtlMs,
      timer,
      expired: { reason: TOKEN_EXPIRED_REASON },
      // Nothing waits on a re-attach's token: the turn's channel was handed over at its first connection.
      resolve: () => undefined,
      reject: () => undefined,
      resumeOf: turnKey(frame.sessionKey, frame.turnId),
    });
    entry.resuming = channelId;
    send({ type: 'resume-channel', sessionKey: frame.sessionKey, turnId: frame.turnId, channelId, token });
  }

  private dropPending(state: NodeState, pending: PendingChannel, reason: string, cause?: HubRefusedCause): void {
    state.pending.delete(pending.channelId);
    clearTimeout(pending.timer);
    // The token was never used: the node never had this turn's data connection, so nothing of it ran there.
    this.unclaimed(state, pending);
    pending.reject(new HubRefusedError(`channel ${pending.channelId} not opened: ${reason}`, cause));
  }

  /**
   * The node reported the end of a turn whose token it has not used: it will not open it (its record could not be
   * written, or its dial did not get here). Nobody waits for the token to run out.
   */
  private turnNotOpened(nodeId: string, { sessionKey, turnId }: TurnEndedFrame): void {
    const state = this.stateOf(nodeId);
    for (const pending of [...state.pending.values()]) {
      if (pending.resumeOf === undefined && pending.sessionKey === sessionKey && pending.turnId === turnId) {
        this.dropPending(state, pending, 'the node could not open it', { lost: true });
      }
    }
  }

  /**
   * C6 — the node's final result for a turn (sent for every turn, kept and re-sent by the node until acked), or a later
   * confirmation that its CLI session is gone. Only a
   * turn this node was given and has not confirmed ended counts, and only `cleared` releases the main side's hold on
   * that session (`onTurnCleared` → the child registry's `confirmRemoteExit`); `cleared: false` keeps it. A report for
   * a turn already confirmed (its data `exit`, an earlier `turn-ended`) is a repeat: nothing changes. The caller acks
   * every report.
   */
  private turnEnded(nodeId: string, frame: TurnEndedFrame): void {
    const state = this.stateOf(nodeId);
    const key = turnKey(frame.sessionKey, frame.turnId);
    // RN-10b — the node says the turn is over while its link waits for a connection no one is bringing back (no
    // re-attach in flight — an agent keeps its own report until its link is done): it ends now, not at the window. So does
    // one that has not had the node's first word (#1768), its connection there or not: that word, still on its way, would
    // send the spawn to a turn that is over.
    const resumable = state.resumables.get(key);
    const waitsInVain = resumable && resumable.current === undefined && resumable.resuming === undefined;
    if (resumable && (waitsInVain || resumable.link.neverOpened)) {
      resumable.link.abandon(TURN_LEFT_BEHIND_REASON, { lost: true });
    }
    const turn = state.turns.get(key);
    if (!turn || turn.confirmed) {
      // Routine since every turn's final result comes as `turn-ended` too (RN-2a round 3): a repeat of an end already
      // confirmed (its data `exit`, an earlier report, a re-send after a reconnect), or a turn that is not its. Acked,
      // nothing else.
      logger.debug('A node reported the end of a turn it holds no place for (a repeat, or not its turn); acked', {
        nodeId,
      });
      return;
    }
    // The turn is over on the node, whatever it could confirm: its powers end now (its data connection may stay open).
    try {
      this.onTurnEnded?.(nodeId, frame.sessionKey, frame.turnId);
    } catch (error) {
      logger.error('Ending a node turn’s powers failed', { nodeId, error: (error as Error)?.name });
    }
    if (!frame.cleared) {
      turn.liveOnNode = true;
      logger.warn('A node ended a turn but could not confirm its CLI session gone; the session stays held', {
        nodeId,
        sessionKey: frame.sessionKey,
      });
      return;
    }
    this.confirmTurn(state, nodeId, frame.sessionKey, frame.turnId);
  }

  /**
   * The node confirmed the turn's CLI session gone (`cleared: true` — on its data `exit` or in `turn-ended`, whichever
   * comes first): the session's hold is released, once (the second is a no-op), and the turn leaves when its data
   * connection is gone — at once when it has none. A confirmation that overtakes the data connection's end is kept by
   * the child registry, so the unconfirmed exit that may follow holds nothing.
   */
  private confirmTurn(state: NodeState, nodeId: string, sessionKey: string, turnId: string): void {
    const key = turnKey(sessionKey, turnId);
    const turn = state.turns.get(key);
    if (!turn || turn.confirmed) return;
    turn.confirmed = true;
    turn.liveOnNode = false;
    if (turn.attached <= 0) state.turns.delete(key);
    try {
      this.onTurnCleared?.(sessionKey, turnId);
    } catch (error) {
      logger.error('Releasing a cleared remote turn failed', { nodeId, error: (error as Error)?.name });
    }
    this.considerUpdate(nodeId, 'turn-ended');
  }

  /**
   * C6 after a reconnect — `hello.liveTurns` names the turns whose CLI session the node has not confirmed gone. Those
   * stay held; nothing is released by its absence from the list (only `turn-ended {cleared: true}` releases). A turn
   * the main side never gave this node is reported, not adopted.
   */
  private reconcileLiveTurns(nodeId: string, liveTurns: readonly TurnRef[]): void {
    const state = this.stateOf(nodeId);
    const live = new Set(liveTurns.map((t) => turnKey(t.sessionKey, t.turnId)));
    for (const [key, turn] of state.turns) turn.liveOnNode = !turn.confirmed && live.has(key);
    const unknown = [...live].filter((key) => !state.turns.has(key)).length;
    if (unknown > 0) logger.warn('A node reports live turns this main host did not give it', { nodeId, unknown });
  }

  /** The turns `nodeId`'s last hello (or a `cleared: false`) said are still alive there, among those it was given. */
  liveTurnsOf(nodeId: string): TurnRef[] {
    const state = this.nodes.get(nodeId);
    if (!state) return [];
    return [...state.turns.values()]
      .filter((t) => t.liveOnNode && !t.confirmed)
      .map((t) => ({ sessionKey: t.sessionKey, turnId: t.turnId }));
  }

  /** Turns of `sessionKey`, on any node, not confirmed ended — `turnId` itself not counted (another channel for it). */
  private unconfirmedTurnsOf(sessionKey: string, turnId: string): number {
    let count = 0;
    for (const state of this.nodes.values()) {
      for (const turn of state.turns.values()) {
        if (turn.sessionKey === sessionKey && turn.turnId !== turnId && !turn.confirmed) count += 1;
      }
    }
    return count;
  }

  /**
   * A turn given to the node (one more channel asked for it, unless `attempt: false`): it holds a place until its end
   * is confirmed and its data connection is gone — never dropped to make room.
   */
  private rememberTurn(
    state: NodeState,
    sessionKey: string,
    turnId: string,
    options: { readonly attempt: boolean } = { attempt: true },
  ): GivenTurn {
    const key = turnKey(sessionKey, turnId);
    let turn = state.turns.get(key);
    if (!turn) {
      turn = { sessionKey, turnId, liveOnNode: false, attempts: 0, attached: 0, confirmed: false };
      state.turns.set(key, turn);
    }
    if (options.attempt) turn.attempts += 1;
    return turn;
  }

  /**
   * One channel asked for the turn never opened (unused, refused, its upgrade failed): no spawn reached the node by it.
   * The turn leaves when that was its only one — never while another channel of it is asked for or ran.
   */
  private forgetTurn(state: NodeState, sessionKey: string, turnId: string): void {
    const key = turnKey(sessionKey, turnId);
    const turn = state.turns.get(key);
    if (!turn) return;
    turn.attempts -= 1;
    if (turn.attempts <= 0 && turn.attached <= 0) state.turns.delete(key);
    const nodeId = state.control?.nodeId;
    if (nodeId) this.considerUpdate(nodeId, 'turn-ended');
  }

  // ── delete ─────────────────────────────────────────────────────────────────────────────────────────────────────

  /**
   * The node is deleted: `revoked` to its control connection, then that and every data connection end and its unused
   * tokens die — now. Safe to call again (a retried delete): it ends whatever came back.
   */
  revoke(nodeId: string): void {
    // Its turns' tokens first (#1531): whatever the connections still carry is refused from now on.
    try {
      this.onNodeRevoked?.(nodeId);
    } catch (error) {
      logger.error('Revoking a deleted node’s turn tokens failed', { nodeId, error: (error as Error)?.name });
    }
    this.updates?.forget(nodeId);
    const state = this.nodes.get(nodeId);
    if (!state) return;
    this.endControl(state, 'node revoked', { revoked: true, close: 'revoked' });
    for (const data of [...state.data.values()]) data.close('node revoked');
    // RN-10b — no window for a deleted node: its detached turns end now, and none can be re-attached.
    for (const entry of [...state.resumables.values()]) entry.link.abandon('node revoked');
  }

  /**
   * Close everything, and take nothing new (the web server is stopping). Called before the HTTP server closes: the
   * node sockets are upgraded connections it would otherwise wait for.
   */
  close(): void {
    this.closed = true;
    const sockets: WebSocket[] = [];
    for (const state of this.nodes.values()) {
      if (state.control) sockets.push(state.control.socket);
      for (const data of state.data.values()) sockets.push(data.socket);
      this.endControl(state, 'main host stopping', { close: 'stopping', code: 1001 });
      for (const entry of [...state.resumables.values()]) entry.link.abandon('main host stopping');
    }
    const cut = (socket: WebSocket) => {
      try {
        socket.terminate();
      } catch {
        // Already gone.
      }
    };
    for (const socket of this.handshakes) cut(socket);
    this.handshakes.clear();
    // A node that does not answer the close (`ws` would wait 30 s for it) must not hold the stop: cut what is left.
    if (sockets.length > 0) {
      const timer = setTimeout(() => {
        for (const socket of sockets) if (socket.readyState !== socket.CLOSED) cut(socket);
      }, STOP_GRACE_MS);
      timer.unref?.();
    }
  }

  private stateOf(nodeId: string): NodeState {
    let state = this.nodes.get(nodeId);
    if (!state) {
      state = {
        generation: 0,
        pending: new Map(),
        claimed: new Map(),
        data: new Map(),
        turns: new Map(),
        reads: new Map(),
        readQueue: [],
        facts: new Map(),
        resumables: new Map(),
      };
      this.nodes.set(nodeId, state);
    }
    return state;
  }
}
