/**
 * A two-way, ordered channel of frames that carries one remote CLI process (#1526).
 *
 * RN-1 implements it over one WebSocket per process (`websocket-channel.ts`); the node agent's lasting connection
 * (RN-2) carries the same frames multiplexed. Whoever holds a channel sees the same contract either way.
 */
import type { Frame } from './frames';

export interface ChannelClose {
  /** This end closed it (`close()`, a liveness timeout, a frame it could not decode); otherwise the peer or the network did. */
  readonly initiatedLocally: boolean;
  readonly reason: string;
  /**
   * The channel never reached its peer: its connection was refused or failed before it opened, so nothing sent on it
   * was delivered (#1531). A remote process takes this as certain that nothing of it ran there.
   */
  readonly neverOpened?: true;
  /**
   * RN-10b (#1676) — this end closed it on a message it could not take (too large, or not decodable): a broken peer, not
   * a lost network. A resumable turn link fails on it rather than wait for a reconnect that would send it again.
   */
  readonly malformed?: true;
  /**
   * The connection went — the peer silent past the bound, the socket cut, no reconnect in time — rather than an end
   * either side chose or a message it could not take. The same turn run again may well go through.
   */
  readonly lost?: true;
}

export interface FrameChannel {
  /**
   * Queue a frame for the peer, in order. Frames sent before the underlying connection opens wait for it. False when
   * the channel is already closed and the frame was dropped.
   */
  send(frame: Frame): boolean;
  onFrame(listener: (frame: Frame) => void): void;
  /** Called once, when the channel closes for any reason. */
  onClose(listener: (info: ChannelClose) => void): void;
  /** `info.lost`: this end closes it because the connection to the peer is already gone ({@link ChannelClose.lost}). */
  close(reason?: string, info?: Pick<ChannelClose, 'lost'>): void;
  readonly isClosed: boolean;
  /**
   * True while nothing sent on this channel can have reached its peer — its connection has not opened, and may never
   * (#1531). Read synchronously: a remote process decides by it, before it reports an exit, whether its spawn ever left.
   * Absent where the transport cannot tell.
   */
  readonly neverOpened?: boolean;
  /**
   * Asked once, right before what waits on this channel goes out to its peer for the first time: a throw keeps it — the
   * channel closes with that reason, and {@link neverOpened}. Absent where nothing waits on an open channel.
   */
  beforeOpen?(check: () => void): void;
  /** Bytes this end has queued to send and not yet put on the network, where the transport can tell. */
  readonly bufferedAmount?: number;
  /**
   * RN-10b (review round 1 of #1679, G9) — nothing can go out now (a resumable turn link waiting for its connection):
   * what {@link bufferedAmount} reports is a replay backlog for the window, not a slow peer — hold output, do not end
   * the turn for it. Absent where the transport has no such state.
   */
  readonly waiting?: boolean;
  /**
   * RN-10b (G5 · G6) — withdraw what this end sent of one exchange (`ch`, `id`, of these frame `types`) and the peer
   * has not taken: a canceled exchange or a timed-out call never runs on a peer that had not taken it. How many were
   * withdrawn. Absent where the transport cannot.
   */
  withdraw?(ch: string, id: number, types: readonly string[]): number;
}
