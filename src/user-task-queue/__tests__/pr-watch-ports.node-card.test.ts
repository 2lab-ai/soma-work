import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setUserNodeDirectory, type UserNodeDirectory } from '../../remote-node-placement';
import { parseRemoteNodesConfig, setRemoteNodesConfig } from '../../remote-nodes-config';
import { createSettledDelivery } from '../../session-pr-watch';
import { setActiveUserTaskQueue } from '../active';
import { prWatchDeliveryPorts } from '../pr-watch-ports';
import { type RunningTask, UserTaskQueue } from '../user-task-queue';

/**
 * #1535 (RN-3, D5) review round 1 of #1571 (astra P1 5) — pr-watch's CI and review messages wait for a free main slot
 * of their owner (`state` busy, `inject` reserves it): right for a main card, wrong for a card on its owner's own node,
 * which runs outside the limit and holds no slot. With the owner's only slot held by a main task, an idle node card
 * whose node is online gets its message now, without taking a main slot; a main card's message waits; a pinned card
 * whose node is offline waits for its node (never run on the main host instead).
 */
describe('pr-watch delivery to a personal node card (D5)', () => {
  const mainTask: RunningTask = { sessionKey: 'C1:1.0', channel: 'C1', threadTs: '1.0', title: 'main task' };
  let online: boolean;
  let running: RunningTask[];
  let queue: UserTaskQueue;
  let sessions: Map<string, any>;
  let injected: any[];

  const directory: UserNodeDirectory = {
    get: (id) => ({ id, owner: 'U1', name: 'owner-mac', workRoot: '/Users/u1/soma-work' }),
    ownedBy: () => [],
    isOnline: () => online,
    setSandbox: () => {
      throw new Error('unused');
    },
  };

  beforeEach(() => {
    vi.useFakeTimers();
    online = true;
    running = [mainTask];
    setRemoteNodesConfig(
      parseRemoteNodesConfig({ registration: true, dispatch: true, publicUrl: 'https://soma.example.com' }),
    );
    setUserNodeDirectory(directory);
    queue = new UserTaskQueue({
      store: { load: () => undefined, save: () => undefined },
      limitFor: () => 1,
      runningTasks: () => running,
      start: () => undefined,
      interrupt: () => 'stopped',
    });
    setActiveUserTaskQueue({ queue, limits: {} as any, release: () => undefined });
    const placement = { nodeId: 'node_mine', workDir: '/Users/u1/soma-work/s', placedBy: 'U1', pinnedAt: 1 };
    sessions = new Map([
      ['C1:5.0', { channelId: 'C1', threadTs: '5.0', ownerId: 'U1', activityState: 'idle', nodePlacement: placement }],
      ['C1:6.0', { channelId: 'C1', threadTs: '6.0', ownerId: 'U1', activityState: 'idle' }],
    ]);
    injected = [];
  });
  afterEach(() => {
    setActiveUserTaskQueue(undefined);
    setUserNodeDirectory(undefined);
    setRemoteNodesConfig({ registration: false });
    vi.useRealTimers();
  });

  const delivery = () =>
    createSettledDelivery({
      ...prWatchDeliveryPorts({
        getSession: (key) => sessions.get(key),
        isHostTurnFree: () => true,
        inject: async (event) => {
          injected.push(event);
        },
      }),
      retryMs: 100,
    });

  it('the main slot held: the node card’s message goes now, holding no main slot; the main card’s waits', async () => {
    const d = delivery();
    await d.deliver('C1:5.0', '[pr-watch] CI failed on PR #1');
    await d.deliver('C1:6.0', '[pr-watch] CI failed on PR #2');
    vi.advanceTimersByTime(300);
    expect(injected.map((e) => e.thread_ts)).toEqual(['5.0']);
    // No main slot was reserved for it: once the main task ends, the main slot is free for a main card.
    running = [];
    expect(queue.hasFreeSlot('U1', 'C1:7.0')).toBe(true);
    running = [mainTask];
    // Its gate lets it through as the node card's (outside the limit), without a reservation.
    expect(
      queue.gate({
        userId: 'U1',
        sessionKey: 'C1:5.0',
        channel: 'C1',
        threadTs: '5.0',
        message: injected[0],
        continuation: 'none',
        admitted: false,
        hostReserved: true,
        offLimit: true,
      }),
    ).toEqual({ action: 'run' });
    d.stop();
  });

  it('the main slot free: the node card’s message reserves none — a main request on the way still finds it free', async () => {
    running = [];
    const d = delivery();
    await d.deliver('C1:5.0', '[pr-watch] CI failed on PR #1');
    vi.advanceTimersByTime(300);
    expect(injected.map((e) => e.thread_ts)).toEqual(['5.0']);
    expect(queue.hasFreeSlot('U1', 'C1:7.0')).toBe(true);
    d.stop();
  });

  it('a pinned card whose node is offline: its message waits for the node — never sent toward the main host', async () => {
    online = false;
    const d = delivery();
    await d.deliver('C1:5.0', '[pr-watch] CI failed on PR #1');
    vi.advanceTimersByTime(300);
    expect(injected).toEqual([]);
    online = true;
    vi.advanceTimersByTime(100);
    expect(injected.map((e) => e.thread_ts)).toEqual(['5.0']);
    d.stop();
  });

  it('a pinned card whose node its owner removed runs nothing any more: nothing waits for it', async () => {
    online = false;
    setUserNodeDirectory({ ...directory, get: () => undefined });
    const d = delivery();
    await d.deliver('C1:5.0', '[pr-watch] CI failed on PR #1');
    vi.advanceTimersByTime(300);
    expect(injected).toEqual([]);
    expect(d.waiting('C1:5.0')).toBe(false);
    d.stop();
  });

  it('golden: either switch off — the placed card’s message waits for the main slot as before', async () => {
    setRemoteNodesConfig(parseRemoteNodesConfig({ registration: true, publicUrl: 'https://soma.example.com' }));
    const d = delivery();
    await d.deliver('C1:5.0', '[pr-watch] CI failed on PR #1');
    vi.advanceTimersByTime(300);
    expect(injected).toEqual([]);
    d.stop();
  });
});
