/** Whether a card's work goes on without anyone (`cardGoesOn`): until it does not, a project's chat tells no end of it. */
import { afterEach, describe, expect, it } from 'vitest';
import { setActiveUserTaskQueue } from '../../user-task-queue/active';
import { cardGoesOn, setDashboardFollowupHandler, setDashboardSessionAccessor } from '../dashboard';

const KEY = 'C0WORK-1.1';

function card(session: object | undefined, items: string[] = [], more: { busy?: boolean; chainOpen?: boolean } = {}) {
  setDashboardSessionAccessor(
    () => new Map(session ? [[KEY, { channelId: 'C0WORK', threadTs: '1.1', ...session }]] : []),
  );
  setDashboardFollowupHandler({
    view: () => ({ items: items.map((state, n) => ({ id: `f${n}`, state })) }) as never,
    busy: () => more.busy === true,
    chainOpen: () => more.chainOpen === true,
    act: async () => ({ ok: true }),
  });
  return cardGoesOn(KEY);
}

afterEach(() => {
  setDashboardFollowupHandler(null);
  setDashboardSessionAccessor(() => new Map());
});

describe('cardGoesOn', () => {
  it('a card at rest with nothing in line does not; neither does one that is over or not there', () => {
    expect(card({ activityState: 'idle' })).toBe(false);
    expect(card(undefined, ['queued'])).toBe(false);
    expect(card({ activityState: 'working', terminated: true }, ['queued'])).toBe(false);
  });

  it('one that works does, and one between two runs or with a turn that has just been taken', () => {
    expect(card({ activityState: 'working' })).toBe(true);
    expect(card({ activityState: 'idle' }, [], { chainOpen: true })).toBe(true);
    expect(card({ activityState: 'idle' }, [], { busy: true })).toBe(true);
  });

  it.each([
    'queued',
    'steered',
    'reserved',
    'claimed',
    'dispatched',
  ])('a message that is %s is its next turn', (state) => {
    expect(card({ activityState: 'idle' }, ['cancelled', state])).toBe(true);
  });

  it('one that waits in its owner’s line does, and no longer once it is out of it', () => {
    const waiting = new Map([[KEY, { id: 'q1', userId: 'U0OWNER', kind: 'request', enqueuedAt: 1 }]]);
    const queue = { waitingEntryFor: (key: string) => waiting.get(key), viewFor: () => ({ waiting: [] }) };
    setActiveUserTaskQueue({ queue, limits: {}, release: () => undefined } as never);
    try {
      expect(card({ activityState: 'idle' })).toBe(true);
      waiting.clear();
      expect(card({ activityState: 'idle' })).toBe(false);
    } finally {
      setActiveUserTaskQueue(undefined);
    }
  });

  it.each([
    'paused',
    'uncertain',
    'failed',
    'cancelled',
    'consumed',
  ])('one that is %s starts nothing by itself', (state) => {
    expect(card({ activityState: 'idle' }, [state])).toBe(false);
  });
});
