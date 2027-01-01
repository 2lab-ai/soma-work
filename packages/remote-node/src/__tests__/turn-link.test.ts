/**
 * RN-10b (#1676, A52) — the resumable turn link: across a drop of its connection and a new one attached inside the
 * window, every frame both ways arrives exactly once and in order; past the window, on too much waiting to be resent,
 * or on a broken peer, the channel fails with a fixed reason — never a silent hang, never a frame run twice.
 *
 * The links here are in-memory pairs that cross asynchronously (as a socket does) and can be cut with messages still
 * in flight — those are lost, as on a dropped TCP connection.
 */
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';
import type { ChannelClose } from '../channel';
import type { Frame } from '../frames';
import {
  connectionLostReason,
  createTurnLink,
  decodeLinkMessage,
  encodeSeqFrame,
  frameTooLargeReason,
  type LinkMessage,
  resendOverflowReason,
  type TurnLink,
} from '../turn-link';
import { type WebSocketMessageChannel, webSocketMessageChannel } from '../websocket-channel';

interface FakeLink extends WebSocketMessageChannel<LinkMessage> {
  /** Every text this end wrote, in order. */
  readonly written: string[];
}

interface LinkPair {
  readonly a: FakeLink;
  readonly b: FakeLink;
  /** The connection drops: what is in flight is lost, both ends see a close they did not make. */
  cut(): void;
}

/** Two ends of one connection. Messages cross on a later tick, in order; `cut` loses what has not crossed yet. */
function linkPair(): LinkPair {
  const make = () => ({
    messages: [] as Array<(m: LinkMessage) => void>,
    closes: [] as Array<(info: ChannelClose) => void>,
    written: [] as string[],
    closed: false,
    inFlight: [] as string[],
  });
  const x = make();
  const y = make();
  let cutDone = false;
  const end = (side: typeof x, info: ChannelClose, dropInFlight = false) => {
    if (side.closed) return;
    side.closed = true;
    if (dropInFlight) side.inFlight.length = 0;
    for (const listener of side.closes) listener(info);
  };
  const channel = (self: typeof x, peer: typeof x): FakeLink => ({
    written: self.written,
    send(text) {
      if (self.closed) return false;
      self.written.push(text);
      self.inFlight.push(text);
      setImmediate(() => {
        const next = self.inFlight.shift();
        if (next === undefined || peer.closed || cutDone) return;
        let message: LinkMessage;
        try {
          message = decodeLinkMessage(next);
        } catch (error) {
          end(peer, { initiatedLocally: true, reason: (error as Error).message, malformed: true });
          setImmediate(() => end(self, { initiatedLocally: false, reason: 'peer closed' }));
          return;
        }
        for (const listener of [...peer.messages]) listener(message);
      });
      return true;
    },
    onMessage: (listener) => void self.messages.push(listener),
    onClose: (listener) => void self.closes.push(listener),
    close(reason = 'closed') {
      end(self, { initiatedLocally: true, reason });
      // A clean close still delivers what was written before it.
      setImmediate(() => setImmediate(() => end(peer, { initiatedLocally: false, reason })));
    },
    get isClosed() {
      return self.closed;
    },
    get bufferedAmount() {
      return self.inFlight.reduce((sum, text) => sum + text.length, 0);
    },
  });
  return {
    a: channel(x, y),
    b: channel(y, x),
    cut() {
      cutDone = true;
      end(x, { initiatedLocally: false, reason: 'socket closed (1006)', lost: true }, true);
      end(y, { initiatedLocally: false, reason: 'socket closed (1006)', lost: true }, true);
    },
  };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));
async function settle(rounds = 20): Promise<void> {
  for (let i = 0; i < rounds; i++) await tick();
}

interface Watched {
  readonly frames: Frame[];
  readonly closes: ChannelClose[];
  readonly states: string[];
}

function watch(link: TurnLink): Watched {
  const watched: Watched = { frames: [], closes: [], states: [] };
  link.onFrame((frame) => watched.frames.push(frame));
  link.onClose((info) => watched.closes.push(info));
  link.onState((state) => watched.states.push(state));
  return watched;
}

const stdin = (n: number): Frame => ({ type: 'stdin', data: Buffer.from(`in-${n}\n`).toString('base64') });
const stdout = (n: number): Frame => ({ type: 'stdout', data: Buffer.from(`out-${n}\n`).toString('base64') });
const text = (frames: Frame[]) =>
  frames.map((f) => ('data' in f && typeof f.data === 'string' ? Buffer.from(f.data, 'base64').toString() : f.type));

afterEach(() => {
  vi.useRealTimers();
});

describe('the resumable turn link (RN-10b)', () => {
  it('writes nothing on a link before the peer’s resume, then carries frames both ways in order', async () => {
    const main = createTurnLink();
    const node = createTurnLink();
    const seenMain = watch(main);
    const seenNode = watch(node);
    main.send({ type: 'stdin-end' });
    const pair = linkPair();
    main.attach(pair.a);
    // Only the resume went out — the spawn waits for the peer's.
    expect(pair.a.written).toEqual(['{"type":"resume","lastSeenSeq":0}']);
    node.attach(pair.b);
    node.send(stdout(1));
    await settle();
    expect(main.state).toBe('attached');
    expect(node.state).toBe('attached');
    expect(seenNode.frames).toEqual([{ type: 'stdin-end' }]);
    expect(text(seenMain.frames)).toEqual(['out-1\n']);
  });

  it('a drop with frames in flight both ways, sends during the outage, a new link: none lost, none twice', async () => {
    const main = createTurnLink({ ackDelayMs: 5 });
    const node = createTurnLink({ ackDelayMs: 5 });
    const seenMain = watch(main);
    const seenNode = watch(node);
    const first = linkPair();
    main.attach(first.a);
    node.attach(first.b);
    await settle();
    for (let i = 1; i <= 50; i++) {
      main.send(stdin(i));
      node.send(stdout(i));
    }
    // Some crossed, the rest is in flight when the connection drops.
    await tick();
    await tick();
    first.cut();
    expect(main.state).toBe('detached');
    expect(node.state).toBe('detached');
    expect(main.isClosed).toBe(false);
    // The turn goes on while it is away: these wait.
    for (let i = 51; i <= 80; i++) {
      main.send(stdin(i));
      node.send(stdout(i));
    }
    const second = linkPair();
    main.attach(second.a);
    node.attach(second.b);
    await settle(60);
    const expected = (prefix: string) => Array.from({ length: 80 }, (_, i) => `${prefix}-${i + 1}\n`);
    expect(text(seenNode.frames)).toEqual(expected('in'));
    expect(text(seenMain.frames)).toEqual(expected('out'));
    expect(seenMain.closes).toEqual([]);
    expect(seenNode.closes).toEqual([]);
    expect(main.state).toBe('attached');
  });

  it('a frame sent again after a resume is dropped, not run twice', async () => {
    const node = createTurnLink();
    const seen = watch(node);
    const pair = linkPair();
    node.attach(pair.b);
    pair.a.send('{"type":"resume","lastSeenSeq":0}');
    pair.a.send(encodeSeqFrame(1, { type: 'kill', signal: 'SIGTERM' }));
    pair.a.send(encodeSeqFrame(1, { type: 'kill', signal: 'SIGTERM' }));
    pair.a.send(encodeSeqFrame(2, { type: 'stdin-end' }));
    await settle();
    expect(seen.frames).toEqual([{ type: 'kill', signal: 'SIGTERM' }, { type: 'stdin-end' }]);
    expect(seen.closes).toEqual([]);
  });

  it('a frame out of order fails the channel (a gap would lose a frame)', async () => {
    const node = createTurnLink();
    const seen = watch(node);
    const pair = linkPair();
    node.attach(pair.b);
    pair.a.send('{"type":"resume","lastSeenSeq":0}');
    pair.a.send(encodeSeqFrame(2, { type: 'stdin-end' }));
    await settle();
    expect(seen.frames).toEqual([]);
    expect(seen.closes[0]?.reason).toMatch(/out of order/);
    expect(node.state).toBe('finished');
  });

  it('after the peer broke the protocol the window still runs, its end is not `lost`; a resume clears that', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const closes = [];
    for (const resumed of [false, true]) {
      const main = createTurnLink({ windowMs: 1_000 });
      const node = createTurnLink({ windowMs: 1_000 });
      const seen = watch(main);
      const connect = async () => {
        const pair = linkPair();
        main.attach(pair.a);
        node.attach(pair.b);
        await settle();
        return pair;
      };
      const first = await connect();
      main.protocolFailed();
      first.cut();
      vi.advanceTimersByTime(999);
      expect(seen.closes).toEqual([]);
      if (resumed) (await connect()).cut();
      vi.advanceTimersByTime(1_001);
      closes.push(...seen.closes);
    }
    const reason = connectionLostReason(1_000);
    expect(closes).toEqual([
      { initiatedLocally: true, reason },
      { initiatedLocally: true, reason, lost: true },
    ]);
  });

  it('past the window the turn fails with the fixed reason, once', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const main = createTurnLink({ windowMs: 1_000 });
    const node = createTurnLink({ windowMs: 1_000 });
    const seenMain = watch(main);
    const pair = linkPair();
    main.attach(pair.a);
    node.attach(pair.b);
    await settle();
    pair.cut();
    vi.advanceTimersByTime(999);
    expect(seenMain.closes).toEqual([]);
    vi.advanceTimersByTime(2);
    expect(seenMain.closes).toEqual([{ initiatedLocally: true, reason: connectionLostReason(1_000), lost: true }]);
    expect(connectionLostReason(120_000)).toBe('the connection to the node was lost and not restored within 120 s');
    expect(main.state).toBe('finished');
    // A link offered afterwards is refused and closed.
    const late = linkPair();
    expect(main.attach(late.a)).toBe(false);
    expect(late.a.isClosed).toBe(true);
  });

  it('too much waiting to be resent fails the turn explicitly, never a silent drop', async () => {
    const main = createTurnLink({ maxUnackedFrames: 10 });
    const node = createTurnLink();
    const seenMain = watch(main);
    const pair = linkPair();
    main.attach(pair.a);
    node.attach(pair.b);
    await settle();
    pair.cut();
    const sent = Array.from({ length: 11 }, (_, i) => main.send(stdin(i)));
    expect(sent.slice(0, 10).every(Boolean)).toBe(true);
    expect(sent[10]).toBe(false);
    expect(seenMain.closes).toEqual([{ initiatedLocally: true, reason: resendOverflowReason(10, 32 * 1024 * 1024) }]);
    expect(main.state).toBe('finished');
  });

  it('acknowledged frames are let go: a long turn on a live link stays under the cap', async () => {
    const main = createTurnLink({ maxUnackedFrames: 100, ackDelayMs: 1 });
    const node = createTurnLink({ ackDelayMs: 1, ackEveryFrames: 10 });
    const seenNode = watch(node);
    const pair = linkPair();
    main.attach(pair.a);
    node.attach(pair.b);
    await settle();
    for (let round = 0; round < 20; round++) {
      for (let i = 0; i < 50; i++) expect(main.send(stdin(round * 50 + i))).toBe(true);
      await settle(10);
    }
    expect(seenNode.frames).toHaveLength(1000);
    expect(main.isClosed).toBe(false);
  });

  it('close() while the link is down still delivers the end — and what came before it — after a resume', async () => {
    const main = createTurnLink();
    const node = createTurnLink();
    const seenMain = watch(main);
    const seenNode = watch(node);
    const first = linkPair();
    main.attach(first.a);
    node.attach(first.b);
    await settle();
    first.cut();
    node.send({ type: 'exit', code: 0, signal: null, cleared: true });
    node.close('exited');
    expect(seenNode.closes).toEqual([{ initiatedLocally: true, reason: 'exited' }]);
    expect(node.state).toBe('detached');
    const second = linkPair();
    main.attach(second.a);
    node.attach(second.b);
    await settle(40);
    expect(seenMain.frames).toEqual([{ type: 'exit', code: 0, signal: null, cleared: true }]);
    expect(seenMain.closes).toEqual([{ initiatedLocally: false, reason: 'exited' }]);
    expect(main.state).toBe('finished');
    expect(node.state).toBe('finished');
  });

  // Bot review of #1768 at d5034312: a turn's settings may be closed between the connection and the peer's first word on it.
  it('asks once more right before the first frame goes out, and what it says no to stays here', async () => {
    const [main, node] = [createTurnLink(), createTurnLink()];
    const seen = [watch(main), watch(node)];
    const pair = linkPair();
    let allowed = true;
    const check = vi.fn(() => {
      if (!allowed) throw new Error('made stricter meanwhile');
    });
    main.beforeOpen?.(check);
    main.send(stdin(1));
    main.attach(pair.a);
    await settle();
    expect(check).not.toHaveBeenCalled(); // The connection alone sends nothing.
    allowed = false;
    node.attach(pair.b);
    await settle();
    expect(check).toHaveBeenCalledTimes(1);
    expect(seen[0].closes).toEqual([{ initiatedLocally: true, reason: 'made stricter meanwhile', neverOpened: true }]);
    expect([main.neverOpened, main.state]).toEqual([true, 'finished']);
    expect([seen[1].frames, seen[1].closes]).toEqual([[], [expect.objectContaining({ neverOpened: true })]]);

    // Yes: it goes, and a later connection of the same turn asks nothing.
    const [again, peer] = [createTurnLink(), createTurnLink()];
    const taken = watch(peer);
    const yes = vi.fn();
    again.beforeOpen?.(yes);
    again.send(stdin(1));
    for (let i = 0; i < 2; i += 1) {
      const next = linkPair();
      again.attach(next.a);
      peer.attach(next.b);
      await settle();
    }
    expect(text(taken.frames)).toEqual(['in-1\n']);
    expect(yes).toHaveBeenCalledTimes(1);
  });

  it('a link lost before its first resume exchange fails the turn as never opened (nothing crossed)', async () => {
    const main = createTurnLink();
    const seen = watch(main);
    main.send({ type: 'stdin-end' });
    const pair = linkPair();
    main.attach(pair.a);
    pair.cut();
    // The network went: the turn may be run again.
    const lost = { initiatedLocally: true, reason: 'socket closed (1006)', neverOpened: true, lost: true };
    expect(seen.closes).toEqual([lost]);
    expect(main.neverOpened).toBe(true);

    // … so did a peer that closes it: a node agent that stops does that before it says goodbye (bot review of #1768).
    const left = createTurnLink();
    const seenLeft = watch(left);
    const second = linkPair();
    left.attach(second.a);
    second.b.close('agent stopping');
    await settle();
    expect(seenLeft.closes).toEqual([{ ...lost, reason: 'agent stopping' }]);

    // … not one known to have broken the protocol, though this connection goes first (bot review at d5034312).
    const broke = createTurnLink();
    const seenBroke = watch(broke);
    const third = linkPair();
    broke.attach(third.a);
    broke.protocolFailed();
    third.cut();
    expect(seenBroke.closes).toEqual([{ ...lost, lost: undefined }].map(({ lost: _, ...rest }) => rest));

    // … an end of this side’s own choice is none.
    for (const end of ['close', 'abandon', 'detach'] as const) {
      const ended = createTurnLink();
      const seenEnded = watch(ended);
      ended.attach(linkPair().a);
      ended[end]('node revoked');
      expect(seenEnded.closes).toEqual([{ initiatedLocally: true, reason: 'node revoked', neverOpened: true }]);
    }
  });

  it('… as one that breaks the protocol there does: nothing crossed, and it is not run again', async () => {
    const main = createTurnLink();
    const seen = watch(main);
    main.send({ type: 'stdin-end' });
    const pair = linkPair();
    main.attach(pair.a);
    pair.b.send('{"type":"resume","lastSeenSeq":7}');
    await settle();
    expect(seen.closes).toEqual([
      { initiatedLocally: true, reason: expect.stringMatching(/^protocol: /), neverOpened: true },
    ]);
  });

  it('a link closed on a message it could not read fails the turn (it would only come again)', async () => {
    const node = createTurnLink();
    const seen = watch(node);
    const pair = linkPair();
    node.attach(pair.b);
    pair.a.send('{"type":"resume","lastSeenSeq":0}');
    await settle();
    pair.a.send('{"seq":1,"type":"stdin","data":"not base64!"}');
    await settle();
    expect(seen.closes[0]?.reason).toMatch(/^protocol: /);
    expect(node.state).toBe('finished');
  });

  it('a resume from a frame this end no longer holds fails the turn', async () => {
    const main = createTurnLink();
    const seen = watch(main);
    const pair = linkPair();
    main.attach(pair.a);
    main.send(stdin(1));
    pair.b.send('{"type":"resume","lastSeenSeq":5}');
    await settle();
    expect(seen.closes[0]?.reason).toMatch(/does not hold/);
  });

  it('abandon ends it now: nothing more delivered, no window', async () => {
    const main = createTurnLink();
    const node = createTurnLink();
    const seenMain = watch(main);
    const pair = linkPair();
    main.attach(pair.a);
    node.attach(pair.b);
    await settle();
    main.abandon('node revoked');
    expect(seenMain.closes).toEqual([{ initiatedLocally: true, reason: 'node revoked' }]);
    expect(main.state).toBe('finished');
    expect(main.send(stdin(1))).toBe(false);
  });

  it('decodes strictly: unknown link fields and a missing seq are refused', () => {
    expect(() => decodeLinkMessage('{"type":"ack","seq":1,"x":1}')).toThrow(/unexpected field/);
    expect(() => decodeLinkMessage('{"type":"stdin-end"}')).toThrow(/seq/);
    expect(() => decodeLinkMessage('{"seq":0,"type":"stdin-end"}')).toThrow(/seq/);
    expect(decodeLinkMessage('{"seq":3,"type":"stdin-end"}')).toMatchObject({
      kind: 'frame',
      seq: 3,
      frame: { type: 'stdin-end' },
    });
    expect(() => encodeSeqFrame(1, { type: 'stdin-end', seq: 2 } as unknown as Frame)).toThrow();
  });
});

// Review round 1 of #1679 — paths that neither recovered cleanly nor failed explicitly.
describe('the resumable turn link — review round 1 (G1 · G3 · G4 · G5/G6 · G7 · G8 · G9)', () => {
  const raw = (pair: LinkPair, side: 'a' | 'b') => pair[side];

  it('G7 — acknowledged frames are not retained (released slots are let go, not only counted)', async () => {
    const main = createTurnLink({ ackDelayMs: 1, ackEveryFrames: 50 });
    const node = createTurnLink({ ackDelayMs: 1, ackEveryFrames: 50 });
    const pair = linkPair();
    main.attach(pair.a);
    node.attach(pair.b);
    await settle();
    for (let i = 0; i < 1000; i++) main.send(stdin(i));
    await settle(80);
    expect(main.stats().keptFrames).toBe(0);
    expect(main.stats().retainedSlots).toBe(0);
  });

  it('G8 — the caps and the ack threshold count UTF-8 bytes, not UTF-16 units', async () => {
    const korean = (n: number): Frame => ({ type: 'error', message: `가`.repeat(300) + n });
    // ~930 bytes each, ~330 UTF-16 units: two are over 1 000 bytes, not over 1 000 units.
    const sender = createTurnLink({ maxUnackedBytes: 1_000 });
    const seen = watch(sender);
    const pair = linkPair();
    sender.attach(pair.a);
    pair.b.send('{"type":"resume","lastSeenSeq":0}');
    await settle();
    expect(sender.send(korean(1))).toBe(true);
    expect(sender.send(korean(2))).toBe(false);
    expect(seen.closes[0]?.reason).toMatch(/waited to be resent/);

    const receiver = createTurnLink({ ackDelayMs: 60_000, ackEveryBytes: 1_000, ackEveryFrames: 1_000 });
    const other = linkPair();
    receiver.attach(other.b);
    raw(other, 'a').send('{"type":"resume","lastSeenSeq":0}');
    raw(other, 'a').send(encodeSeqFrame(1, korean(1)));
    raw(other, 'a').send(encodeSeqFrame(2, korean(2)));
    await settle();
    expect(other.b.written).toContain('{"type":"ack","seq":2}');
  });

  it('G3 — a resume that claims a frame never transmitted fails the turn', async () => {
    const main = createTurnLink();
    const seen = watch(main);
    main.send({ type: 'stdin-end' });
    const pair = linkPair();
    main.attach(pair.a);
    // The spawn waited for the peer's resume: it was never on a wire, so the peer cannot have it.
    pair.b.send('{"type":"resume","lastSeenSeq":1}');
    await settle();
    expect(seen.closes[0]?.reason).toMatch(/protocol: /);
    expect(main.state).toBe('finished');
  });

  it('G4 — a peer that never sends its resume: the connection is given up after the handshake deadline', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const main = createTurnLink({ handshakeMs: 500 });
    const seen = watch(main);
    const pair = linkPair();
    main.attach(pair.a);
    vi.advanceTimersByTime(501);
    expect(seen.closes).toEqual([
      { initiatedLocally: true, reason: expect.stringMatching(/no resume/), neverOpened: true, lost: true },
    ]);
  });

  it('G4 — an end the peer never acknowledges on a live connection still finishes within the window', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const node = createTurnLink({ windowMs: 1_000 });
    const pair = linkPair();
    node.attach(pair.b);
    pair.a.send('{"type":"resume","lastSeenSeq":0}');
    await vi.waitFor(() => expect(node.state).toBe('attached'));
    node.close('exited');
    vi.advanceTimersByTime(1_001);
    expect(node.state).toBe('finished');
  });

  it('G1 — a frame larger than the peer takes is never queued: the turn fails with a fixed reason', async () => {
    const main = createTurnLink({ maxFrameBytes: 1_000 });
    const seen = watch(main);
    const pair = linkPair();
    main.attach(pair.a);
    pair.b.send('{"type":"resume","lastSeenSeq":0}');
    await settle();
    expect(main.send({ type: 'error', message: 'x'.repeat(2_000) })).toBe(false);
    expect(seen.closes[0]?.reason).toBe(frameTooLargeReason(1_000));
    expect(pair.a.written.some((t) => t.includes('xxxx'))).toBe(false);
  });

  it('G1 — re-attaching does not restart the window while the peer never takes the frame that was stuck', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const main = createTurnLink({ windowMs: 1_000 });
    const seen = watch(main);
    const first = linkPair();
    main.attach(first.a);
    first.b.send('{"type":"resume","lastSeenSeq":0}');
    await vi.waitFor(() => expect(main.state).toBe('attached'));
    main.send(stdin(1));
    for (const at of [0, 400, 800]) {
      const pair = at === 0 ? first : linkPair();
      if (at > 0) {
        main.attach(pair.a);
        // The peer resumes without having taken frame 1 — then the connection drops again.
        pair.b.send('{"type":"resume","lastSeenSeq":0}');
        await vi.waitFor(() => expect(main.state).toBe('attached'));
      }
      pair.cut();
      vi.advanceTimersByTime(300);
    }
    vi.advanceTimersByTime(200);
    expect(seen.closes[0]?.reason).toBe(connectionLostReason(1_000));
  });

  it('G5/G6 — a withdrawn frame the peer had not taken is replayed as a skip: it never runs', async () => {
    const main = createTurnLink();
    const node = createTurnLink();
    const seenNode = watch(node);
    const first = linkPair();
    main.attach(first.a);
    node.attach(first.b);
    await settle();
    first.cut();
    main.send({ ch: 'rpc', type: 'call', id: 7, method: 'process-control', token: 't'.repeat(43), params: {} });
    main.send(stdin(1));
    expect(main.withdraw('rpc', 7, ['call'])).toBe(1);
    const second = linkPair();
    main.attach(second.a);
    node.attach(second.b);
    await settle(40);
    expect(seenNode.frames).toEqual([stdin(1)]);
    expect(second.a.written).toContain('{"type":"skip","seq":1}');
  });

  // Bot review of #1768 at 4596113a.
  it('closed here before the peer’s first resume: nothing crossed, and the close says so', async () => {
    const main = createTurnLink();
    const node = createTurnLink();
    const seen = watch(main);
    const pair = linkPair();
    main.attach(pair.a);
    main.send(stdin(1));
    await settle();
    main.close('stopped');
    expect(seen.closes).toEqual([{ initiatedLocally: true, reason: 'stopped', neverOpened: true }]);
    expect(pair.a.written).toEqual(['{"type":"resume","lastSeenSeq":0}']);
    const later = createTurnLink();
    const seenLater = watch(later);
    const second = linkPair();
    later.attach(second.a);
    node.attach(second.b);
    await settle();
    later.close('stopped');
    expect(seenLater.closes).toEqual([{ initiatedLocally: true, reason: 'stopped' }]);
  });

  it('G9 — `waiting` while nothing can go out (detached or not yet resumed), not while live', async () => {
    const main = createTurnLink();
    const node = createTurnLink();
    const pair = linkPair();
    expect(main.waiting).toBe(true);
    main.attach(pair.a);
    node.attach(pair.b);
    await settle();
    expect(main.waiting).toBe(false);
    pair.cut();
    expect(main.waiting).toBe(true);
  });
});

// Review round 2 of #1679.
describe('the resumable turn link — review round 2 (H1 · H3)', () => {
  /** A connection whose sends the test decides: refused (false), or refused by closing it right there. */
  function stubbornLink(mode: { refuse: boolean; closeOnSend: boolean }) {
    const pair = linkPair();
    const send = pair.a.send.bind(pair.a);
    let closeListener: ((info: ChannelClose) => void) | undefined;
    const a: FakeLink = {
      ...pair.a,
      written: pair.a.written,
      send(text) {
        if (text.startsWith('{"type":"resume"')) return send(text);
        if (mode.closeOnSend) {
          closeListener?.({ initiatedLocally: true, reason: 'send failed: EPIPE' });
          return false;
        }
        if (mode.refuse) return false;
        return send(text);
      },
      onClose(listener) {
        closeListener = listener;
        pair.a.onClose(listener);
      },
      onMessage: (listener) => pair.a.onMessage(listener),
      close: (reason) => pair.a.close(reason),
      get isClosed() {
        return pair.a.isClosed;
      },
      get bufferedAmount() {
        return pair.a.bufferedAmount;
      },
    };
    return { a, b: pair.b, cut: pair.cut };
  }

  it('H1 — a frame the connection refused is not counted as sent: a peer that claims it is a protocol failure', async () => {
    const main = createTurnLink();
    const seen = watch(main);
    const first = stubbornLink({ refuse: true, closeOnSend: false });
    main.attach(first.a);
    first.b.send('{"type":"resume","lastSeenSeq":0}');
    await settle();
    main.send(stdin(1));
    first.cut();
    const second = linkPair();
    main.attach(second.a);
    second.b.send('{"type":"resume","lastSeenSeq":1}');
    await settle();
    expect(seen.closes[0]?.reason).toMatch(/protocol: /);
  });

  // Bot review of #1768 at d774c3ff: the turn's own first frame is its spawn. Refused, nothing of the turn crossed.
  it('… nor is a turn opened by a first word behind which nothing could be sent: it is lost, and may be run again', async () => {
    const main = createTurnLink();
    const seen = watch(main);
    main.beforeOpen?.(() => undefined);
    main.send(stdin(1));
    const closing = stubbornLink({ refuse: true, closeOnSend: false });
    main.attach(closing.a);
    closing.b.send('{"type":"resume","lastSeenSeq":0}');
    await settle();
    expect(seen.closes).toEqual([expect.objectContaining({ neverOpened: true, lost: true })]);
    expect([main.neverOpened, main.state]).toEqual([true, 'finished']);

    // Its first frame went, the next did not: it may have begun there.
    const begun = createTurnLink();
    begun.beforeOpen?.(() => undefined);
    begun.send(stdin(1));
    begun.send(stdin(2));
    const mode = { refuse: false, closeOnSend: false };
    const half = stubbornLink(mode);
    const send = half.a.send;
    half.a.send = (text) => {
      const sent = send(text);
      if (!text.startsWith('{"type":"resume"')) mode.refuse = true;
      return sent;
    };
    begun.attach(half.a);
    half.b.send('{"type":"resume","lastSeenSeq":0}');
    await settle();
    expect([begun.neverOpened, begun.state]).toEqual([false, 'detached']);
  });

  it('H1 — a connection that fails during the replay leaves the link recovering, never `attached` without it', async () => {
    const main = createTurnLink();
    const first = linkPair();
    main.attach(first.a);
    first.b.send('{"type":"resume","lastSeenSeq":0}');
    await settle();
    first.cut();
    main.send(stdin(1));
    main.send(stdin(2));
    const second = stubbornLink({ refuse: false, closeOnSend: true });
    main.attach(second.a);
    second.b.send('{"type":"resume","lastSeenSeq":0}');
    await settle();
    expect(main.state).toBe('detached');
    expect(main.waiting).toBe(true);
  });

  it('H3 — after a re-attach the replayed backlog is still `waiting` until the peer took it (not congestion)', async () => {
    const main = createTurnLink({ ackDelayMs: 60_000, ackEveryFrames: 100_000, ackEveryBytes: 64 * 1024 * 1024 });
    const first = linkPair();
    main.attach(first.a);
    first.b.send('{"type":"resume","lastSeenSeq":0}');
    await settle();
    first.cut();
    for (let i = 1; i <= 20; i++) main.send(stdout(i));
    const second = linkPair();
    main.attach(second.a);
    second.b.send('{"type":"resume","lastSeenSeq":0}');
    await settle();
    expect(main.state).toBe('attached');
    expect(main.waiting).toBe(true);
    second.b.send('{"type":"ack","seq":20}');
    await settle();
    expect(main.waiting).toBe(false);
  });
});

// Review round 3 of #1679.
describe('the resumable turn link — review round 3 (J1)', () => {
  it('J1 — a real connection that is CLOSING when the replay goes out: the link stays recovering, never attached unsent', async () => {
    const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await new Promise<void>((resolve) => wss.once('listening', () => resolve()));
    try {
      const main = createTurnLink({ ackDelayMs: 60_000 });
      const first = linkPair();
      main.attach(first.a);
      first.b.send('{"type":"resume","lastSeenSeq":0}');
      await settle();
      first.cut();
      for (let i = 1; i <= 5; i++) main.send(stdout(i));
      // The peer: a node end that answers the resume at once.
      wss.on('connection', (socket) => socket.send('{"type":"resume","lastSeenSeq":0}'));
      const raw = new WebSocket(`ws://127.0.0.1:${(wss.address() as AddressInfo).port}`);
      const real = webSocketMessageChannel(raw, decodeLinkMessage);
      // The socket starts closing right as the peer's resume arrives: every replay send is refused, no close yet.
      let right: { state: string; waiting: boolean } | undefined;
      const closing: WebSocketMessageChannel<LinkMessage> = {
        send: (text) => real.send(text),
        onMessage: (listener) =>
          real.onMessage((message) => {
            if (message.kind === 'resume') raw.close();
            listener(message);
            // What the link says the moment it took the resume (before the socket's close completes).
            if (message.kind === 'resume') right = { state: main.state, waiting: main.waiting };
          }),
        onClose: (listener) => real.onClose(listener),
        close: (reason) => real.close(reason),
        get isClosed() {
          return real.isClosed;
        },
        get bufferedAmount() {
          return real.bufferedAmount;
        },
      };
      main.attach(closing);
      await vi.waitFor(() => expect(right).toBeDefined());
      expect(right?.state).not.toBe('attached');
      expect(right?.waiting).toBe(true);
      await settle();
      expect(main.state).not.toBe('attached');
    } finally {
      for (const client of wss.clients) client.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    }
  });
});
