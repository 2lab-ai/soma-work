/**
 * RN-10b (#1676, A52) — the agent's side of re-attaching a turn after its connection was lost (`turn-resume.ts`):
 *
 * - a turn whose link detaches is asked back (`resume-turn {sessionKey, turnId, resume}`) on the accepted control
 *   connection — at once while control is fine, else as soon as a new one is accepted;
 * - `resume-channel` → its new connection is dialled with that token and the link attached to it; a dial that fails is
 *   tried again after a pause; `resume-refused` ends the turn with the main side's code;
 * - a `resume-turn` with no answer means the control connection is dead too: it is ended (a reconnect follows);
 * - control lost: every resumable link is detached (a link never outlives its control connection);
 * - a turn's report waits while its link still holds what the main side must get.
 */
import type { TurnLink, TurnLinkState } from '@soma/remote-node/turn-link';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createTurnResumer } from '../turn-resume';

/** A turn link stand-in: its state is set by the test; the resumer's calls are recorded. */
function fakeLink() {
  let state: TurnLinkState = 'attached';
  const listeners: Array<(state: TurnLinkState, reason: string) => void> = [];
  const calls: string[] = [];
  const link = {
    get state() {
      return state;
    },
    onState: (listener: (state: TurnLinkState, reason: string) => void) => void listeners.push(listener),
    attach: vi.fn(() => {
      calls.push('attach');
      state = 'connecting';
      return true;
    }),
    detach: vi.fn((reason: string) => {
      calls.push(`detach:${reason}`);
      if (state === 'attached' || state === 'connecting') to('detached', reason);
    }),
    abandon: vi.fn((reason: string) => {
      calls.push(`abandon:${reason}`);
      to('finished', reason);
    }),
  };
  const to = (next: TurnLinkState, reason = 'test') => {
    state = next;
    for (const listener of listeners) listener(next, reason);
  };
  return { link: link as unknown as TurnLink, calls, to, spies: link };
}

const REF = { sessionKey: 'work:C1:1.1', turnId: 'turn-1' };
const SECRET = 's'.repeat(43);

function setup() {
  const sent: unknown[] = [];
  const dialled: Array<{ channelId: string; token: string }> = [];
  const finished: unknown[] = [];
  const abandoned: string[] = [];
  let online = true;
  const resumer = createTurnResumer({
    send: (frame) => {
      if (!online) return false;
      sent.push(frame);
      return true;
    },
    dial: (_ref, channelId, token) => {
      dialled.push({ channelId, token });
      return { marker: channelId } as never;
    },
    abandonControl: (why) => abandoned.push(why),
    onFinished: (ref) => finished.push(ref),
    log: () => undefined,
    answerTimeoutMs: 1_000,
    retryMs: 500,
  });
  return {
    resumer,
    sent,
    dialled,
    finished,
    abandoned,
    setOnline: (on: boolean) => {
      online = on;
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('RN-10b — the agent re-attaches a turn whose connection was lost', () => {
  it('a data connection lost while control is fine: asked back at once, dialled with the granted token, attached', () => {
    const t = setup();
    const f = fakeLink();
    t.resumer.add(REF, SECRET, f.link);
    t.resumer.accepted();
    expect(t.sent).toEqual([]);
    f.to('detached');
    expect(t.sent).toEqual([{ type: 'resume-turn', ...REF, resume: SECRET }]);
    t.resumer.answer({ type: 'resume-channel', ...REF, channelId: 'ch_2', token: 't'.repeat(43) });
    expect(t.dialled).toEqual([{ channelId: 'ch_2', token: 't'.repeat(43) }]);
    expect(f.spies.attach).toHaveBeenCalledWith({ marker: 'ch_2' });
  });

  it('control lost: links detached; nothing asked until a new control connection is accepted, then every one', () => {
    const t = setup();
    const a = fakeLink();
    const b = fakeLink();
    t.resumer.add(REF, SECRET, a.link);
    t.resumer.add({ sessionKey: 'work:C2:2.2', turnId: 'turn-2' }, 'u'.repeat(43), b.link);
    t.resumer.accepted();
    t.setOnline(false);
    t.resumer.controlLost();
    expect(a.calls).toEqual(['detach:control connection lost']);
    expect(b.calls).toEqual(['detach:control connection lost']);
    expect(t.sent).toEqual([]);
    t.setOnline(true);
    t.resumer.accepted();
    expect(t.sent).toEqual([
      { type: 'resume-turn', ...REF, resume: SECRET },
      { type: 'resume-turn', sessionKey: 'work:C2:2.2', turnId: 'turn-2', resume: 'u'.repeat(43) },
    ]);
  });

  it('no answer to resume-turn: the control connection is taken for dead and ended (a reconnect follows)', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const t = setup();
    const f = fakeLink();
    t.resumer.add(REF, SECRET, f.link);
    t.resumer.accepted();
    f.to('detached');
    vi.advanceTimersByTime(999);
    expect(t.abandoned).toEqual([]);
    vi.advanceTimersByTime(2);
    expect(t.abandoned).toEqual([expect.stringMatching(/no answer/)]);
  });

  it('a new connection that fails is tried again after a pause, not in a loop', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const t = setup();
    const f = fakeLink();
    t.resumer.add(REF, SECRET, f.link);
    t.resumer.accepted();
    f.to('detached');
    t.resumer.answer({ type: 'resume-channel', ...REF, channelId: 'ch_2', token: 't'.repeat(43) });
    // The dial is refused: the link is detached again.
    f.to('detached');
    expect(t.sent).toHaveLength(1);
    vi.advanceTimersByTime(499);
    expect(t.sent).toHaveLength(1);
    vi.advanceTimersByTime(2);
    expect(t.sent).toHaveLength(2);
  });

  it('resume-refused ends the turn with the main side’s code; a report waits only while the link holds frames', () => {
    const t = setup();
    const f = fakeLink();
    t.resumer.add(REF, SECRET, f.link);
    expect(t.resumer.holds(REF)).toBe(true);
    t.resumer.accepted();
    f.to('detached');
    t.resumer.answer({ type: 'resume-refused', ...REF, reason: 'unknown-turn' });
    expect(f.calls).toContain('abandon:the main host refused to re-attach the turn (unknown-turn)');
    expect(t.resumer.holds(REF)).toBe(false);
    expect(t.finished).toEqual([REF]);
  });

  it('G2 — `busy` is not the end of the turn: it is asked again after the pause, inside the window', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const t = setup();
    const f = fakeLink();
    t.resumer.add(REF, SECRET, f.link);
    t.resumer.accepted();
    f.to('detached');
    t.resumer.answer({ type: 'resume-refused', ...REF, reason: 'busy' });
    expect(f.calls.filter((c) => c.startsWith('abandon'))).toEqual([]);
    expect(t.sent).toHaveLength(1);
    vi.advanceTimersByTime(501);
    expect(t.sent).toHaveLength(2);
  });

  it('busy while any turn link is not done (RN-10a takes no update then)', () => {
    const t = setup();
    expect(t.resumer.busy()).toBe(false);
    const f = fakeLink();
    t.resumer.add(REF, SECRET, f.link);
    expect(t.resumer.busy()).toBe(true);
    f.to('finished');
    expect(t.resumer.busy()).toBe(false);
  });

  it('an answer for a turn this agent does not hold is ignored; abandonAll ends every turn now', () => {
    const t = setup();
    const f = fakeLink();
    t.resumer.add(REF, SECRET, f.link);
    t.resumer.answer({
      type: 'resume-channel',
      sessionKey: 'other',
      turnId: 'x',
      channelId: 'ch_9',
      token: 't'.repeat(43),
    });
    expect(t.dialled).toEqual([]);
    t.resumer.abandonAll('agent stopping');
    expect(f.calls).toEqual(['abandon:agent stopping']);
  });
});
