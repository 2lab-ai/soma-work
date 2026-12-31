/**
 * Two small adapters a node turn's data connection needs on the main side (#1531, .prd/42 §3, C11):
 *
 * - {@link deferredChannel}: the SDK's spawn hook is synchronous, the hub's `openChannel` is not (the node dials in
 *   after `open-channel`). Frames sent meanwhile wait, in order; a refused or failed open closes the channel with its
 *   reason and `neverOpened` — none of the frames (the spawn among them) reached the node, so the remote process ends
 *   confirmed and holds nothing (review round 1 of #1549). `neverOpened` is also readable at any moment, so a process
 *   that ends itself first (an unanswered SIGKILL before the connection came) knows before its exit (round 2). A close
 *   after the open says nothing of the kind: the spawn may have reached the node, and its end is the node's to confirm.
 * - {@link splitTurnChannel}: one connection carries the CLI's stdio and the turn's `api` and `rpc` channels. Frames
 *   with `ch` go to the turn's endpoints, the rest to the remote process — which never sees a channel frame.
 */
import type { ChannelClose, FrameChannel } from '@soma/remote-node/channel';
import { type Frame, isTurnChannelFrame, type TurnChannelFrame } from '@soma/remote-node/frames';

export function deferredChannel(pending: Promise<FrameChannel>): FrameChannel {
  let inner: FrameChannel | undefined;
  let closed = false;
  let closeReason: string | undefined;
  const queue: Frame[] = [];
  const frameListeners: Array<(frame: Frame) => void> = [];
  const closeListeners: Array<(info: ChannelClose) => void> = [];
  const end = (info: ChannelClose) => {
    if (closed) return;
    closed = true;
    queue.length = 0;
    for (const listener of closeListeners) listener(info);
  };
  pending.then(
    (channel) => {
      if (closed) {
        channel.close(closeReason ?? 'closed before it opened');
        return;
      }
      inner = channel;
      channel.onFrame((frame) => {
        for (const listener of frameListeners) listener(frame);
      });
      channel.onClose((info) => end(info));
      for (const frame of queue.splice(0)) channel.send(frame);
    },
    // Refused or failed before it opened (the node offline, a cap, its channel token refused, its upgrade failed):
    // the hub gave no connection, so nothing queued here was ever sent.
    (error: Error & { readonly lost?: boolean }) =>
      end({
        initiatedLocally: false,
        reason: error?.message ?? 'the channel could not be opened',
        neverOpened: true,
        ...(error?.lost === true ? { lost: true as const } : {}),
      }),
  );
  return {
    send(frame) {
      if (closed) return false;
      if (inner) return inner.send(frame);
      queue.push(frame);
      return true;
    },
    onFrame: (listener) => void frameListeners.push(listener),
    onClose: (listener) => void closeListeners.push(listener),
    close(reason = 'closed') {
      if (closed) return;
      if (inner) {
        inner.close(reason);
        return;
      }
      closeReason = reason;
      // Nothing queued was sent, and nothing will be: a connection that still comes is closed unused.
      end({ initiatedLocally: true, reason, neverOpened: true });
    },
    get isClosed() {
      return closed || (inner?.isClosed ?? false);
    },
    // No connection yet (or never): nothing queued here was sent. A turn link is here from the node's dial on, and holds
    // what it is given until the node's first message on it: until then nothing was sent either (#1768).
    get neverOpened() {
      return inner === undefined || inner.neverOpened === true;
    },
    get bufferedAmount() {
      return inner?.bufferedAmount ?? 0;
    },
    // RN-10b (G6) — before the connection, a withdrawn frame never went anywhere: it leaves the queue.
    withdraw(ch, id, types) {
      if (inner) return inner.withdraw?.(ch, id, types) ?? 0;
      let withdrawn = 0;
      for (let i = queue.length - 1; i >= 0; i--) {
        const frame = queue[i] as Frame & { readonly ch?: string; readonly id?: unknown };
        if (frame.ch === ch && frame.id === id && types.includes(frame.type)) {
          queue.splice(i, 1);
          withdrawn += 1;
        }
      }
      return withdrawn;
    },
  };
}

export interface SplitTurnChannel {
  /** The CLI's stdio: what the remote process reads and writes. Channel frames never reach it. */
  readonly stdio: FrameChannel;
  onTurnFrame(listener: (frame: TurnChannelFrame) => void): void;
  sendTurnFrame(frame: TurnChannelFrame): boolean;
  /** RN-10b (G6) — withdraw what was sent of one exchange and the node has not taken ({@link FrameChannel.withdraw}). */
  withdraw(ch: string, id: number, types: readonly string[]): number;
}

export function splitTurnChannel(channel: FrameChannel): SplitTurnChannel {
  const stdioListeners: Array<(frame: Frame) => void> = [];
  const turnListeners: Array<(frame: TurnChannelFrame) => void> = [];
  channel.onFrame((frame) => {
    if (isTurnChannelFrame(frame)) {
      for (const listener of turnListeners) listener(frame);
    } else {
      for (const listener of stdioListeners) listener(frame);
    }
  });
  return {
    stdio: {
      send: (frame) => channel.send(frame),
      onFrame: (listener) => void stdioListeners.push(listener),
      onClose: (listener) => channel.onClose(listener),
      close: (reason) => channel.close(reason),
      get isClosed() {
        return channel.isClosed;
      },
      get neverOpened() {
        return channel.neverOpened;
      },
      get bufferedAmount() {
        return channel.bufferedAmount;
      },
    },
    onTurnFrame: (listener) => void turnListeners.push(listener),
    sendTurnFrame: (frame) => channel.send(frame),
    withdraw: (ch, id, types) => channel.withdraw?.(ch, id, types) ?? 0,
  };
}
