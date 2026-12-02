/**
 * Two ends of an in-memory frame channel for the main side's node-turn tests (#1531): frames cross asynchronously, in
 * order and as JSON (as over a socket); closing one end closes the other right after.
 */
import type { ChannelClose, FrameChannel } from '@soma/remote-node/channel';
import type { Frame } from '@soma/remote-node/frames';

export interface RecordingChannel extends FrameChannel {
  /** Every frame this end received, in order. */
  readonly received: Frame[];
}

export function channelPair(): { main: RecordingChannel; node: RecordingChannel } {
  const make = () => ({
    frames: [] as Array<(frame: Frame) => void>,
    closes: [] as Array<(info: ChannelClose) => void>,
    received: [] as Frame[],
    closed: false,
  });
  const a = make();
  const b = make();
  const end = (side: typeof a, initiatedLocally: boolean, reason: string) => {
    if (side.closed) return;
    side.closed = true;
    for (const listener of side.closes) listener({ initiatedLocally, reason });
  };
  const channel = (self: typeof a, peer: typeof a): RecordingChannel => {
    self.frames.push((frame) => self.received.push(frame));
    return {
      received: self.received,
      send(frame) {
        if (self.closed) return false;
        const copy = JSON.parse(JSON.stringify(frame)) as Frame;
        setImmediate(() => {
          if (!peer.closed) for (const listener of [...peer.frames]) listener(copy);
        });
        return true;
      },
      onFrame: (listener) => void self.frames.push(listener),
      onClose: (listener) => void self.closes.push(listener),
      close(reason = 'closed') {
        end(self, true, reason);
        setImmediate(() => end(peer, false, reason));
      },
      get isClosed() {
        return self.closed;
      },
    };
  };
  return { main: channel(a, b), node: channel(b, a) };
}
