/** .prd/49 D22 — the live turn goes to the pages that show its chat, and its calls to those who may follow them. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { beginLiveTurn, type LiveTurnHandle } from '../../live-turn/live-turn';
import { createLiveTurnPush, type LiveClient, type LiveSight } from '../live-turn-push';

const T0 = 1_800_000_000_000;
const KEY = 'C1:1.1';
const WIRE = `inst::${KEY}`;

/** The session of the card: the turn was started in it. */
const SESSION = { conversationId: 'conv-a', activeLegStartedAtMs: T0 - 60_000 };
type Client = LiveClient & { got: any[]; sight?: LiveSight };
/** `calls`: may follow them. `turn`: sees the card. Neither: a stranger. */
const client = (who?: 'calls' | 'turn'): Client => {
  const got: any[] = [];
  const sight = who && { session: SESSION, calls: who === 'calls' };
  return { got, sight, send: (data) => void got.push(JSON.parse(data)) };
};
const watch = (key: string, cols: unknown = 80, rows: unknown = 8) => JSON.stringify({ type: 'live', key, cols, rows });

describe('the live turn push', () => {
  let turn: LiveTurnHandle;
  const clients = new Set<Client>();
  const push = createLiveTurnPush<Client>({
    clients: () => clients,
    sessionKeyOf: (wire) => (wire.startsWith('other::') ? undefined : wire.replace(/^inst::/, '')),
    sightOf: (c) => c.sight,
    drop: (c) => clients.delete(c),
  });
  const read = (id: string) =>
    turn.frame({
      type: 'assistant',
      message: { id, content: [{ type: 'tool_use', id, name: 'Read', input: { file_path: `/w/${id}.ts` } }] },
    });

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    turn = beginLiveTurn(KEY, SESSION, { model: 'claude-opus-5-6', effort: 'xhigh' });
  });
  afterEach(() => {
    turn.end();
    clients.clear();
    vi.useRealTimers();
  });

  it('answers a page that opens the chat at once, with how long ago things began and never a clock of its own', () => {
    const c = client('calls');
    clients.add(c);
    vi.setSystemTime(T0 + 5_000);
    push.heard(c, watch(WIRE));
    expect(c.got).toEqual([
      {
        type: 'live_turn',
        key: WIRE,
        conv: 'conv-a',
        turn: {
          id: T0 - 60_000,
          model: 'claude-opus-5-6',
          effort: 'xhigh',
          ms: 65_000,
          phaseMs: 5_000,
          phase: 'Working',
          out: 0,
          up: 0,
          down: 0,
        },
      },
    ]);
  });

  it('a clock that was set back does not hold an answer up', () => {
    const c = client('calls');
    clients.add(c);
    push.heard(c, watch(WIRE));
    vi.setSystemTime(T0 - 300_000);
    push.heard(c, watch(WIRE, 120));
    push.heard(c, JSON.stringify({ type: 'live', key: '', cols: 0, rows: 0 }));
    push.heard(c, watch(WIRE));
    const before = c.got.length;
    vi.advanceTimersByTime(250);
    expect(c.got.length).toBeGreaterThan(before);
  });

  it('sends what moved to the pages that show that chat only, and nothing twice', () => {
    const [here, elsewhere, closed] = [client('calls'), client('calls'), client('calls')];
    for (const c of [here, elsewhere, closed]) clients.add(c);
    push.heard(here, watch(WIRE));
    push.heard(elsewhere, watch('inst::C2:2.2'));
    push.heard(closed, watch(WIRE));
    push.heard(closed, watch(''));
    expect(push.watched(KEY)).toBe(true);
    expect(push.watched('C3:3.3')).toBe(false);
    here.got.length = elsewhere.got.length = closed.got.length = 0;
    push.send(KEY);
    expect(here.got).toEqual([]);
    read('a');
    push.send(KEY);
    push.send(KEY);
    expect(here.got.map((m) => m.turn.activity.header)).toEqual(['● Reading a.ts']);
    turn.end();
    push.send(KEY);
    push.send(KEY);
    expect(here.got.slice(1)).toEqual([
      { type: 'live_turn', key: WIRE, conv: 'conv-a', turn: null, ended: T0 - 60_000 },
    ]);
    expect(elsewhere.got).toEqual([]);
    expect(closed.got).toEqual([]);
  });

  it('the calls go to those who may follow them; whoever else sees the card gets the rest; a stranger nothing', () => {
    read('secret-plan');
    const [follower, viewer, stranger] = [client('calls'), client('turn'), client()];
    for (const c of [follower, viewer, stranger]) {
      clients.add(c);
      push.heard(c, watch(WIRE));
    }
    expect(JSON.stringify(follower.got)).toContain('secret-plan');
    expect(viewer.got).toEqual([expect.objectContaining({ turn: expect.objectContaining({ phase: 'Running' }) })]);
    expect(JSON.stringify(viewer.got)).not.toContain('secret-plan');
    expect(stranger.got).toEqual([]);
    // Who may follow is asked again at every push: the card can become private, a guest can leave.
    follower.sight = undefined;
    follower.got.length = 0;
    read('b');
    push.send(KEY);
    push.send(KEY);
    // What it was told before is taken back, once.
    expect(follower.got).toEqual([{ type: 'live_turn', key: WIRE, turn: null }]);
  });

  it('a page that names the session without the instance hears of it all the same, by the name it used', () => {
    const c = client('calls');
    clients.add(c);
    push.heard(c, watch(KEY));
    read('a');
    push.send(KEY);
    expect(c.got.map((m) => m.key)).toEqual([KEY, KEY]);
  });

  it('a turn of another session is nobody’s here, though it ran under the same key', () => {
    // A task was closed while its turn still ran; another one was opened again in the same thread.
    read('secret-plan');
    const c = client('calls');
    c.sight = { session: { conversationId: 'conv-b' }, calls: true };
    clients.add(c);
    push.heard(c, watch(WIRE));
    read('b');
    push.send(KEY);
    expect(c.got).toEqual([{ type: 'live_turn', key: WIRE, conv: 'conv-b', turn: null }]);
  });

  it('a page that opens the chat after the turn is told which leg ended', () => {
    turn.end();
    const c = client('turn');
    clients.add(c);
    push.heard(c, watch(WIRE));
    expect(c.got).toEqual([{ type: 'live_turn', key: WIRE, conv: 'conv-a', turn: null, ended: T0 - 60_000 }]);
  });

  it('a page that opens the chat is answered itself and at once; one that asks on and on, now and then', () => {
    const [c, other] = [client('calls'), client('calls')];
    for (const each of [c, other]) clients.add(each);
    push.heard(other, watch(WIRE));
    other.got.length = 0;
    for (let i = 0; i < 50; i++) push.heard(c, watch(WIRE));
    expect(c.got).toHaveLength(1);
    // Chat after chat, size after size: what is asked last is answered, once, and to nobody else.
    for (let i = 0; i < 50; i++) push.heard(c, watch(i % 2 ? WIRE : 'inst::C2:2.2', 40 + i));
    push.heard(c, watch('inst::C2:2.2'));
    expect(c.got).toHaveLength(1);
    vi.advanceTimersByTime(1_000);
    expect(c.got.slice(1)).toEqual([expect.objectContaining({ key: 'inst::C2:2.2', turn: null })]);
    expect(other.got).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a chat the page may not see, or that is not there, gets no answer', () => {
    const c = client();
    clients.add(c);
    for (let i = 0; i < 50; i++) push.heard(c, watch(`inst::C9:${i}`));
    vi.advanceTimersByTime(1_000);
    expect(c.got).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('shows as many rows as the page has room for', () => {
    for (let i = 0; i < 6; i++) {
      const input = { file_path: `/w/f${i}.ts`, old_string: 'a', new_string: 'b' };
      turn.frame({ type: 'assistant', message: { content: [{ type: 'tool_use', id: `e${i}`, name: 'Edit', input }] } });
    }
    const rows = (asked: unknown) => {
      const c = client('calls');
      clients.add(c);
      push.heard(c, watch(WIRE, 80, asked));
      return c.got[0].turn.activity.rows.length;
    };
    expect([0, 3, 8, 99, -1, undefined, 'x'].map(rows)).toEqual([0, 3, 6, 6, 0, 6, 6]);
  });

  it('lays the rows out for the page’s width', () => {
    for (let i = 0; i < 9; i++) read(`a-rather-long-name-${i}`);
    const [wide, phone] = [client('calls'), client('calls')];
    for (const c of [wide, phone]) clients.add(c);
    push.heard(wide, watch(WIRE, 200));
    push.heard(phone, watch(WIRE, 40));
    expect(phone.got[0].turn.activity.header.length).toBeLessThanOrEqual(40);
    expect(wide.got[0].turn.activity.header.length).toBeGreaterThan(100);
  });

  it('a message that is not this one is left to others; a broken one changes nothing', () => {
    const c = client('calls');
    clients.add(c);
    for (const data of ['{"type":"resync"}', 'x', '{}', '[]', 'null', watch('other::C1:1.1'), `{"type":"live"}`]) {
      expect(() => push.heard(c, data)).not.toThrow();
    }
    expect(push.heard(c, '{"type":"resync"}')).toBe(false);
    expect(push.watched(KEY)).toBe(false);
    for (const cols of [undefined, 'x', -5, 1e9]) push.heard(c, watch(WIRE, cols));
    expect(c.got.length).toBeGreaterThan(0);
  });

  it('sends nothing more to a page that does not read, and the last state once it does', () => {
    const c = client('calls');
    let waiting = 0;
    c.backlog = () => waiting;
    clients.add(c);
    push.heard(c, watch(WIRE));
    expect(c.got).toHaveLength(1);
    waiting = 5_000_000;
    for (let i = 0; i < 100; i++) {
      read(`r${i}`);
      push.send(KEY);
      push.heard(c, watch(WIRE, 60 + i));
      vi.advanceTimersByTime(300);
    }
    expect(c.got).toHaveLength(1);
    turn.end();
    push.send(KEY);
    waiting = 0;
    vi.advanceTimersByTime(1_000);
    expect(c.got).toHaveLength(2);
    expect(c.got[1]).toMatchObject({ turn: null, ended: T0 - 60_000 });
    // One that is gone is not waited for.
    waiting = 5_000_000;
    push.heard(c, watch(WIRE, 200));
    clients.delete(c);
    vi.advanceTimersByTime(1_000);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a socket that cannot be written to is dropped', () => {
    const c = client('calls');
    clients.add(c);
    c.send = () => {
      throw new Error('closed');
    };
    push.heard(c, watch(WIRE));
    expect(clients.size).toBe(0);
  });
});
