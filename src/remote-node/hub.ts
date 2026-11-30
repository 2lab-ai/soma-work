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
 *            one-time token in `Authorization: Bearer`; carries one turn's RN-1 frames (stdio only for now).
 *
 * Who gets what:
 * - `revoked` goes only to a node whose registry row is deleted. An unknown node, another key, a stale clock, frames
 *   out of order — `bye` and a policy close, never `revoked`: a lost or damaged row must not make a node delete its key.
 * - A channel token is made only for a node whose control connection is authenticated and has said hello; it is bound
 *   to (node, control generation, sessionKey, turnId, channelId), kept as a SHA-256, good once and for
 *   {@link CHANNEL_TOKEN_TTL_MS}. Using it is one synchronous check-and-delete, so two upgrades racing with one token
 *   cannot both get in. A data connection is accepted only while the same generation's control connection is live.
 * - Every control connection is a new generation. When one ends (closed, replaced, silent, deleted) the generation
 *   moves on: its unused tokens die and its data connections — its turns — are ended at once (well inside the grace
 *   the node gives them; a reconnect revives nothing).
 * - Deleting a node ends its control connection (after `revoked`) and every data connection of it, at once.
 * - Numeric caps: handshakes waiting for auth, unused tokens and data connections per node. Over a cap the new thing
 *   is refused outright; what already runs is left alone.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { type FrameChannel, webSocketFrameChannel } from '@soma/remote-node';
import {
  type ControlFrame,
  decodeControlFrame,
  encodeControlFrame,
  type HelloFrame,
  type TurnEndedFrame,
  type TurnRef,
} from '@soma/remote-node/control-frames';
import { newChallengeNonce, verifyNodeAuth } from '@soma/remote-node/node-auth';
import type { WebSocket } from 'ws';
import { Logger } from '../logger';
import type { RemoteNodeAuditRecord } from './audit';
import type { RemoteNodeRegistry } from './registry';

/** How long a channel token is good for (ms): the node dials its data connection as soon as it is asked. */
export const CHANNEL_TOKEN_TTL_MS = 30_000;
/** Data connections (running turns) one node may hold at once. */
export const MAX_DATA_CHANNELS_PER_NODE = 16;
/** Channel tokens one node may hold unused at once. */
export const MAX_PENDING_CHANNELS_PER_NODE = 16;
/** Control connections that have not authenticated yet, across all nodes. */
export const MAX_PENDING_HANDSHAKES = 32;
/** A control connection must authenticate and say hello within this (ms). */
export const AUTH_TIMEOUT_MS = 10_000;
/** The main side pings an idle control connection this often (ms)… */
export const PING_INTERVAL_MS = 20_000;
/** …and ends one it heard nothing from for this long (ms). The node pings every 15 s. */
export const DEAD_AFTER_MS = 60_000;
/** `lastSeen` is written to the registry at most this often per node while it is connected (ms). */
const LAST_SEEN_EVERY_MS = 60_000;
/** Turns remembered per node for `turn-ended` (newest kept). */
const MAX_TURNS_PER_NODE = 256;

export interface HubTiming {
  readonly authTimeoutMs: number;
  readonly pingIntervalMs: number;
  readonly deadAfterMs: number;
  readonly channelTokenTtlMs: number;
}

/** The numeric caps (C8): over one, the new thing is refused outright and what already runs is left alone. */
export interface HubLimits {
  readonly maxDataChannelsPerNode: number;
  readonly maxPendingChannelsPerNode: number;
  readonly maxPendingHandshakes: number;
}

export interface HubOptions {
  readonly registry: RemoteNodeRegistry;
  readonly audit?: (record: RemoteNodeAuditRecord) => void;
  readonly timing?: Partial<HubTiming>;
  readonly limits?: Partial<HubLimits>;
  readonly now?: () => number;
  /** A turn the node reports ended with its CLI session cleared (`turn-ended {cleared: true}`). */
  readonly onTurnCleared?: (sessionKey: string, turnId: string) => void;
}

export interface ChannelRequest {
  readonly sessionKey: string;
  readonly turnId: string;
  readonly sdkVersion: string;
  readonly cliVersion: string;
}

/** A claimed channel token: the data connection it admits, about to be attached. */
export interface ChannelClaim {
  readonly channelId: string;
  readonly nodeId: string;
  readonly generation: number;
  readonly sessionKey: string;
  readonly turnId: string;
  /** Settle the `openChannel` promise (the hub's own; routes pass the claim back as is). */
  readonly resolve: (channel: FrameChannel) => void;
  readonly reject: (error: Error) => void;
}

export type ClaimRefusal = 'unknown' | 'bad-token' | 'expired' | 'stale-generation' | 'node-offline' | 'too-many';

export class HubRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HubRefusedError';
  }
}

interface Control {
  readonly socket: WebSocket;
  readonly nodeId: string;
  readonly generation: number;
  readonly since: number;
  hello?: HelloFrame;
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
  readonly resolve: (channel: FrameChannel) => void;
  readonly reject: (error: Error) => void;
}

interface DataConnection {
  readonly channelId: string;
  readonly generation: number;
  readonly sessionKey: string;
  readonly turnId: string;
  readonly channel: FrameChannel;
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
   * `sessionKey\0turnId` of the turns this node was given a channel for, oldest first — the only turns its
   * `turn-ended` may speak for. `liveOnNode`: the node's last `hello` listed it among the turns whose CLI session it
   * has not confirmed gone.
   */
  readonly turns: Map<string, { sessionKey: string; turnId: string; liveOnNode: boolean }>;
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
  private readonly nodes = new Map<string, NodeState>();
  private readonly handshakes = new Set<WebSocket>();
  private closed = false;

  constructor(options: HubOptions) {
    this.registry = options.registry;
    this.audit = options.audit ?? (() => undefined);
    this.timing = {
      authTimeoutMs: AUTH_TIMEOUT_MS,
      pingIntervalMs: PING_INTERVAL_MS,
      deadAfterMs: DEAD_AFTER_MS,
      channelTokenTtlMs: CHANNEL_TOKEN_TTL_MS,
      ...options.timing,
    };
    this.limits = {
      maxDataChannelsPerNode: MAX_DATA_CHANNELS_PER_NODE,
      maxPendingChannelsPerNode: MAX_PENDING_CHANNELS_PER_NODE,
      maxPendingHandshakes: MAX_PENDING_HANDSHAKES,
      ...options.limits,
    };
    this.now = options.now ?? Date.now;
    this.onTurnCleared = options.onTurnCleared;
  }

  /** Whether `nodeId` has an authenticated control connection that said hello. */
  isOnline(nodeId: string): boolean {
    return this.nodes.get(nodeId)?.control?.hello !== undefined;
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
    // First, on every path: `ws` reports a malformed frame as an 'error' event even while closing, and an 'error'
    // nobody listens to would throw and end the host.
    socket.on('error', () => {
      // The close that follows does the bookkeeping.
    });
    if (!this.acceptsHandshake()) {
      socket.close(1013, 'too many connections waiting to authenticate');
      return;
    }
    this.handshakes.add(socket);
    const nonce = newChallengeNonce();
    let phase: 'challenged' | 'authed' | 'online' | 'done' = 'challenged';
    let control: Control | undefined;
    const send = (frame: ControlFrame) => {
      if (socket.readyState === socket.OPEN) socket.send(encodeControlFrame(frame));
    };
    const refuse = (reason: string, code = 1008) => {
      phase = 'done';
      // An authenticated connection's generation ends now — not when the peer finishes the close handshake.
      const state = control ? this.nodes.get(control.nodeId) : undefined;
      if (state && control && state.control === control) {
        this.endControl(state, reason, { code });
        return;
      }
      send({ type: 'bye', reason });
      socket.close(code, reason.slice(0, 120));
    };
    const authTimer = setTimeout(() => {
      if (phase === 'challenged' || phase === 'authed') refuse('authentication timed out');
    }, this.timing.authTimeoutMs);
    authTimer.unref?.();
    let pingTimer: ReturnType<typeof setInterval> | undefined;

    const authenticate = (frame: Extract<ControlFrame, { type: 'auth' }>) => {
      let node: ReturnType<RemoteNodeRegistry['get']>;
      try {
        node = this.registry.get(frame.nodeId);
      } catch (error) {
        logger.error('Node registry unreadable; refusing a node login', { error: (error as Error)?.name });
        refuse('the main host cannot read its node registry right now', 1011);
        return;
      }
      if (node?.revokedAt !== undefined) {
        this.audit({ action: 'auth.refused', nodeId: frame.nodeId, reason: 'revoked', remote });
        phase = 'done';
        send({ type: 'revoked' });
        socket.close(1008, 'node revoked');
        return;
      }
      if (!node) {
        this.audit({ action: 'auth.refused', nodeId: frame.nodeId, reason: 'unknown-node', remote });
        refuse('authentication refused');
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
        refuse('authentication refused');
        return;
      }
      const state = this.stateOf(node.id);
      // A node's second connection ends the first (its generation ends with it).
      if (state.control) this.endControl(state, 'replaced by a newer connection');
      state.generation += 1;
      control = { socket, nodeId: node.id, generation: state.generation, since: this.now() };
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
        refuse(`protocol: ${(error as Error).message}`.slice(0, 200));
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
          if (phase !== 'challenged') return refuse('protocol: auth twice');
          return authenticate(frame);
        case 'hello':
          if (phase !== 'authed' || !control) return refuse('protocol: hello before auth');
          control.hello = frame;
          phase = 'online';
          clearTimeout(authTimer);
          this.recordHello(control.nodeId, frame);
          this.reconcileLiveTurns(control.nodeId, frame.liveTurns);
          pingTimer = setInterval(() => this.keepAlive(control as Control), this.timing.pingIntervalMs);
          pingTimer.unref?.();
          logger.info('Remote node online', { nodeId: control.nodeId, agentVersion: frame.agentVersion });
          return;
        case 'ping':
          if (phase !== 'online') return refuse('protocol: ping before hello');
          send({ type: 'pong' });
          return;
        case 'pong':
          if (phase !== 'online') return refuse('protocol: pong before hello');
          return;
        case 'turn-ended':
          if (phase !== 'online' || !control) return refuse('protocol: turn-ended before hello');
          this.turnEnded(control.nodeId, frame);
          return;
        case 'bye': {
          phase = 'done';
          // The node is leaving: its generation ends now, not when the close handshake finishes.
          const state = control ? this.nodes.get(control.nodeId) : undefined;
          if (state && control && state.control === control) this.endControl(state, frame.reason, { code: 1000 });
          else socket.close(1000);
          return;
        }
        default:
          refuse(`protocol: a node does not send ${frame.type}`);
      }
    });

    socket.on('close', () => {
      phase = 'done';
      clearTimeout(authTimer);
      if (pingTimer) clearInterval(pingTimer);
      this.handshakes.delete(socket);
      if (!control) return;
      const state = this.stateOf(control.nodeId);
      if (state.control === control) this.endControl(state, 'control connection lost');
    });
    send({ type: 'challenge', nonce });
  }

  /** Ping an idle control connection; end one that went silent. */
  private keepAlive(control: Control): void {
    const state = this.stateOf(control.nodeId);
    if (state.control !== control) return;
    if (this.now() - (state.lastHeard ?? 0) > this.timing.deadAfterMs) {
      logger.warn('Remote node went silent; ending its control connection', { nodeId: control.nodeId });
      this.endControl(state, 'no answer from the node');
      return;
    }
    if (control.socket.readyState === control.socket.OPEN) control.socket.send(encodeControlFrame({ type: 'ping' }));
  }

  /**
   * The end of a control generation: the socket closes (when it has not), the generation moves on, its unused
   * channel tokens die and its data connections — its turns — end now.
   */
  private endControl(state: NodeState, reason: string, opts: { revoked?: boolean; code?: number } = {}): void {
    const control = state.control;
    state.control = undefined;
    state.generation += 1;
    if (control) {
      try {
        if (control.socket.readyState === control.socket.OPEN) {
          control.socket.send(encodeControlFrame(opts.revoked ? { type: 'revoked' } : { type: 'bye', reason }));
          control.socket.close(opts.code ?? (opts.revoked ? 1008 : 1000), reason.slice(0, 120));
        } else {
          control.socket.terminate();
        }
      } catch {
        control.socket.terminate();
      }
      this.writeLastSeen(state, control.nodeId, true);
      logger.info('Remote node control connection ended', { nodeId: control.nodeId, reason });
    }
    for (const pending of [...state.pending.values()]) this.dropPending(state, pending, reason);
    for (const claim of [...state.claimed.values()]) this.abandonClaim(claim, reason);
    for (const data of [...state.data.values()]) data.channel.close(reason);
  }

  private recordHello(nodeId: string, hello: HelloFrame): void {
    try {
      this.registry.recordHello(nodeId, {
        os: hello.os,
        arch: hello.arch,
        cores: hello.cores,
        memBytes: hello.memBytes,
        workRoot: hello.workRoot,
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
   * with the token. Refused (rejects) when the node is not online or is at a cap; rejects when the token expires
   * unused, the control generation ends, or the node is deleted.
   */
  openChannel(nodeId: string, request: ChannelRequest): Promise<FrameChannel> {
    const state = this.nodes.get(nodeId);
    const control = state?.control;
    if (!state || !control?.hello || control.socket.readyState !== control.socket.OPEN) {
      return Promise.reject(new HubRefusedError(`node ${nodeId} is not online`));
    }
    if (state.pending.size >= this.limits.maxPendingChannelsPerNode) {
      return Promise.reject(new HubRefusedError(`node ${nodeId} has too many unused channel tokens`));
    }
    // Upgrades that spent their token but have not attached yet hold a place too.
    if (state.data.size + state.claimed.size >= this.limits.maxDataChannelsPerNode) {
      return Promise.reject(new HubRefusedError(`node ${nodeId} runs too many turns at once`));
    }
    const channelId = `ch_${randomBytes(12).toString('hex')}`;
    const token = randomBytes(32).toString('base64url');
    return new Promise<FrameChannel>((resolve, reject) => {
      const timer = setTimeout(() => {
        const pending = state.pending.get(channelId);
        if (pending) this.dropPending(state, pending, 'channel token expired unused');
      }, this.timing.channelTokenTtlMs);
      timer.unref?.();
      state.pending.set(channelId, {
        channelId,
        nodeId,
        generation: control.generation,
        sessionKey: request.sessionKey,
        turnId: request.turnId,
        tokenHash: hashToken(token),
        expiresAt: this.now() + this.timing.channelTokenTtlMs,
        timer,
        resolve,
        reject,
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
    else if (state.data.size + state.claimed.size >= this.limits.maxDataChannelsPerNode) refusal = 'too-many';
    if (refusal) {
      pending.reject(new HubRefusedError(`data connection for ${channelId} refused: ${refusal}`));
      return { refused: refusal };
    }
    const claim: ChannelClaim = {
      channelId,
      nodeId: pending.nodeId,
      generation: pending.generation,
      sessionKey: pending.sessionKey,
      turnId: pending.turnId,
      resolve: pending.resolve,
      reject: pending.reject,
    };
    state.claimed.set(channelId, claim);
    return claim;
  }

  /** The upgrade of a claimed channel failed, or its generation ended first: the turn learns now. */
  abandonClaim(claim: ChannelClaim, reason: string): void {
    const state = this.nodes.get(claim.nodeId);
    if (state?.claimed.get(claim.channelId) !== claim) return;
    state.claimed.delete(claim.channelId);
    claim.reject(new HubRefusedError(`data connection for ${claim.channelId} not attached: ${reason}`));
  }

  /** The upgraded data connection a claim admitted: becomes the turn's channel. */
  attachChannel(claim: ChannelClaim, socket: WebSocket): void {
    const state = this.stateOf(claim.nodeId);
    const channel = webSocketFrameChannel(socket);
    const stillClaimed = state.claimed.get(claim.channelId) === claim;
    state.claimed.delete(claim.channelId);
    if (!stillClaimed || state.generation !== claim.generation || !state.control) {
      // The generation ended between the claim and the upgrade: the turn is over.
      channel.close('the control connection that asked for this channel is gone');
      claim.reject(new HubRefusedError(`data connection for ${claim.channelId} refused: stale-generation`));
      return;
    }
    state.data.set(claim.channelId, {
      channelId: claim.channelId,
      generation: claim.generation,
      sessionKey: claim.sessionKey,
      turnId: claim.turnId,
      channel,
    });
    channel.onClose(() => state.data.delete(claim.channelId));
    claim.resolve(channel);
  }

  private dropPending(state: NodeState, pending: PendingChannel, reason: string): void {
    state.pending.delete(pending.channelId);
    clearTimeout(pending.timer);
    pending.reject(new HubRefusedError(`channel ${pending.channelId} not opened: ${reason}`));
  }

  /**
   * C6 — the node ended a turn without its `exit` reaching the main side (or confirmed it gone later). Only a turn this
   * node was given counts, and only `cleared` releases the main side's hold on that session (`onTurnCleared` →
   * the child registry's `confirmRemoteExit`); `cleared: false` keeps it — the node sends `cleared: true` once it
   * knows, after a reconnect if need be.
   */
  private turnEnded(nodeId: string, frame: TurnEndedFrame): void {
    const state = this.stateOf(nodeId);
    const key = turnKey(frame.sessionKey, frame.turnId);
    const turn = state.turns.get(key);
    if (!turn) {
      logger.warn('A node reported the end of a turn it was not given; ignored', { nodeId });
      return;
    }
    if (!frame.cleared) {
      turn.liveOnNode = true;
      logger.warn('A node ended a turn but could not confirm its CLI session gone; the session stays held', {
        nodeId,
        sessionKey: frame.sessionKey,
      });
      return;
    }
    state.turns.delete(key);
    try {
      this.onTurnCleared?.(frame.sessionKey, frame.turnId);
    } catch (error) {
      logger.error('Releasing a cleared remote turn failed', { nodeId, error: (error as Error)?.name });
    }
  }

  /**
   * C6 after a reconnect — `hello.liveTurns` names the turns whose CLI session the node has not confirmed gone. Those
   * stay held; nothing is released by its absence from the list (only `turn-ended {cleared: true}` releases). A turn
   * the main side never gave this node is reported, not adopted.
   */
  private reconcileLiveTurns(nodeId: string, liveTurns: readonly TurnRef[]): void {
    const state = this.stateOf(nodeId);
    const live = new Set(liveTurns.map((t) => turnKey(t.sessionKey, t.turnId)));
    for (const [key, turn] of state.turns) turn.liveOnNode = live.has(key);
    const unknown = [...live].filter((key) => !state.turns.has(key)).length;
    if (unknown > 0) logger.warn('A node reports live turns this main host did not give it', { nodeId, unknown });
  }

  /** The turns `nodeId`'s last hello (or a `cleared: false`) said are still alive there, among those it was given. */
  liveTurnsOf(nodeId: string): TurnRef[] {
    const state = this.nodes.get(nodeId);
    if (!state) return [];
    return [...state.turns.values()]
      .filter((t) => t.liveOnNode)
      .map((t) => ({ sessionKey: t.sessionKey, turnId: t.turnId }));
  }

  private rememberTurn(state: NodeState, sessionKey: string, turnId: string): void {
    const key = turnKey(sessionKey, turnId);
    state.turns.delete(key);
    state.turns.set(key, { sessionKey, turnId, liveOnNode: false });
    while (state.turns.size > MAX_TURNS_PER_NODE) state.turns.delete(state.turns.keys().next().value as string);
  }

  // ── delete ─────────────────────────────────────────────────────────────────────────────────────────────────────

  /** The node is deleted: `revoked` to its control connection, then that and every data connection end — now. */
  revoke(nodeId: string): void {
    const state = this.nodes.get(nodeId);
    if (!state) return;
    this.endControl(state, 'node revoked', { revoked: true });
    for (const data of [...state.data.values()]) data.channel.close('node revoked');
  }

  /** Close everything (the web server is stopping). */
  close(): void {
    this.closed = true;
    for (const state of this.nodes.values()) this.endControl(state, 'main host stopping');
    for (const socket of this.handshakes) socket.terminate();
    this.handshakes.clear();
  }

  private stateOf(nodeId: string): NodeState {
    let state = this.nodes.get(nodeId);
    if (!state) {
      state = { generation: 0, pending: new Map(), claimed: new Map(), data: new Map(), turns: new Map() };
      this.nodes.set(nodeId, state);
    }
    return state;
  }
}
