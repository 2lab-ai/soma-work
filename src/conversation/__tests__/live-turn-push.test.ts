/** .prd/49 D22 — the live turn goes to the pages that show its chat, and its calls to those who may follow them. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { beginLiveTurn, type LiveTurnHandle } from '../../live-turn/live-turn';
import { createLiveTurnPush, type LiveClient, type LiveSight } from '../live-turn-push';

const T0 = 1_800_000_000_000;
const KEY = 'C1:1.1';
const WIRE = `inst::${KEY}`;

type Client = LiveClient & { got: any[]; sight?: LiveSight };
const client = (sight?: LiveSight): Client => {
  const got: any[] = [];
  return { got, sight, send: (data) => void got.push(JSON.parse(data)) };
};
const watch = (key: string, cols: unknown = 80) => JSON.stringify({ type: 'live', key, cols });

describe('the live turn push', () => {
  let turn: LiveTurnHandle;
  const clients = new Set<Client>();
  const push = createLiveTurnPush<Client>({
    clients: () => clients,
    wireKeyOf: (key) => `inst::${key}`,
    sessionKeyOf: (wire) => (wire.startsWith('inst::') ? wire.slice(6) : undefined),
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
    turn = beginLiveTurn(KEY, { activeLegStartedAtMs: T0 - 60_000 }, { model: 'claude-opus-5-6', effort: 'xhigh' });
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
    expect(here.got.slice(1)).toEqual([{ type: 'live_turn', key: WIRE, turn: null }]);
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
    expect(follower.got).toEqual([]);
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
