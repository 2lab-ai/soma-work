/**
 * RN-10b (#1676, A52) — the resumable turn link: across a drop of its connection and a new one attached inside the
 * window, every frame both ways arrives exactly once and in order; past the window, on too much waiting to be resent,
 * or on a broken peer, the channel fails with a fixed reason — never a silent hang, never a frame run twice.
 *
 * The links here are in-memory pairs that cross asynchronously (as a socket does) and can be cut with messages still
 * in flight — those are lost, as on a dropped TCP connection.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChannelClose } from '../channel';
import type { Frame } from '../frames';
import {
  connectionLostReason,
  createTurnLink,
  decodeLinkMessage,
  encodeSeqFrame,
  type LinkMessage,
  resendOverflowReason,
  type TurnLink,
} from '../turn-link';
import type { WebSocketMessageChannel } from '../websocket-channel';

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
      end(x, { initiatedLocally: false, reason: 'socket closed (1006)' }, true);
      end(y, { initiatedLocally: false, reason: 'socket closed (1006)' }, true);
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
    expect(seenMain.closes).toEqual([{ initiatedLocally: true, reason: connectionLostReason(1_000) }]);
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

  it('a link lost before its first resume exchange fails the turn as never opened (nothing crossed)', async () => {
    const main = createTurnLink();
    const seen = watch(main);
    main.send({ type: 'stdin-end' });
    const pair = linkPair();
    main.attach(pair.a);
    pair.cut();
    expect(seen.closes).toEqual([{ initiatedLocally: true, reason: 'socket closed (1006)', neverOpened: true }]);
    expect(main.neverOpened).toBe(true);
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
