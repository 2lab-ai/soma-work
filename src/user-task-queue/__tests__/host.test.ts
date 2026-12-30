import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { joinNewCard } from '../../projects/task';
import { ProjectVault, setProjectVault } from '../../projects/vault';
import { nodeSpeaksFirst, noteNodesCanConnect, setUserNodeDirectory } from '../../remote-node-placement';
import { setRemoteNodesConfig } from '../../remote-nodes-config';
import type { ConversationSession } from '../../types';
import { createUserTaskQueueHost, replayEvent, resumeEvent, USER_TASK_QUEUE_BOOT_GRACE_MS } from '../host';
import type { UserTaskEntry } from '../ledger';
import type { RunningTask } from '../user-task-queue';

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'utq-host-'));
});
afterEach(() => {
  vi.useRealTimers();
  fs.rmSync(dir, { recursive: true, force: true });
});

const base: UserTaskEntry = {
  id: 'e1',
  userId: 'U1',
  kind: 'request',
  sessionKey: 'C1:2.0',
  channel: 'C1',
  threadTs: '2.0',
  preview: 'p',
  enqueuedAt: 1,
  state: 'admitted',
  message: {
    user: 'U1',
    channel: 'C1',
    ts: '2.01',
    thread_ts: '2.0',
    text: 'hi',
    routeContext: { skipAutoBotThread: true },
  },
};

describe('the events an entry starts with', () => {
  it('a request is replayed as it arrived, with its admission added', () => {
    expect(replayEvent(base)).toEqual({
      ...base.message,
      routeContext: { skipAutoBotThread: true, userTaskEntryId: 'e1' },
    });
  });

  it('a stopped task gets a host turn, not the person’s words', () => {
    const event = resumeEvent({ ...base, kind: 'resume', message: undefined });
    expect(event).toMatchObject({
      user: 'U1',
      channel: 'C1',
      thread_ts: '2.0',
      synthetic: true,
      routeContext: { hostTurn: true, verbatimPrompt: true, userTaskEntryId: 'e1' },
    });
    expect(String(event.text)).toContain('from the host');
  });
});

function host(over: Partial<Parameters<typeof createUserTaskQueueHost>[0]> = {}) {
  const running = new Map<string, RunningTask[]>();
  const handleMessage = vi.fn().mockResolvedValue(undefined);
  const abort = vi.fn().mockReturnValue(true);
  const h = createUserTaskQueueHost({
    dataDir: dir,
    isAdmin: (u) => u === 'UADMIN',
    runningTasksOf: (u) => running.get(u) ?? [],
    isTaskRunning: () => false,
    isTurnBusy: () => false,
    sessionAlive: () => true,
    handleMessage,
    makeSay: () => vi.fn(),
    abort,
    slackApi: {
      postMessage: vi.fn().mockResolvedValue({ ts: '9' }),
      updateMessage: vi.fn().mockResolvedValue(undefined),
      getPermalink: vi.fn().mockResolvedValue(null),
    },
    onChange: vi.fn(),
    ...over,
  });
  return { h, running, handleMessage, abort };
}

const gateInput = (sessionKey: string, threadTs: string) => ({
  userId: 'U1',
  sessionKey,
  channel: 'C1',
  threadTs,
  text: 'x',
  message: { user: 'U1', channel: 'C1', ts: `${threadTs}1`, thread_ts: threadTs, text: 'x' },
  continuation: 'none' as const,
  admitted: false,
});

describe('createUserTaskQueueHost', () => {
  it('limits come from the settings file: 1 by default, none for an admin', () => {
    const { h } = host();
    expect(h.limits.limitFor('U1')).toBe(1);
    expect(h.limits.limitFor('UADMIN')).toBe(Number.POSITIVE_INFINITY);
  });

  it('a request the process before had sent to a node is sent again once that node is back', () => {
    host().h.queue.holdForNode(gateInput('C1:2.0', '2.0'), 'node_a');
    let online = false;
    setRemoteNodesConfig({ registration: true, dispatch: true, publicUrl: 'https://soma.example.com' });
    setUserNodeDirectory({ isOnline: () => online } as any);
    expect(nodeSpeaksFirst('node_a', 'C1:2.0')).toBe(false); // no node can connect to this host yet
    noteNodesCanConnect();
    try {
      const { h, handleMessage } = host();
      h.release('U1');
      expect(handleMessage).not.toHaveBeenCalled();
      online = true;
      h.release('U1');
      expect(handleMessage.mock.calls[0]?.[0]).toMatchObject({ thread_ts: '2.0', routeContext: { nodeRun: 'node_a' } });
    } finally {
      noteNodesCanConnect(Number.NEGATIVE_INFINITY);
      setUserNodeDirectory(undefined);
      setRemoteNodesConfig({ registration: false });
    }
  });

  it('starting an entry replays it through the ingress', () => {
    const { h, running, handleMessage } = host();
    running.set('U1', [{ sessionKey: 'C1:1.0', channel: 'C1', threadTs: '1.0' }]);
    expect(h.queue.gate(gateInput('C1:2.0', '2.0')).action).toBe('queued');
    running.set('U1', []);
    h.release('U1');
    expect(handleMessage).toHaveBeenCalledTimes(1);
    expect(handleMessage.mock.calls[0][0].routeContext.userTaskEntryId).toBeTruthy();
  });

  it('먼저 진행 aborts the running turn as user-interrupted', () => {
    const { h, running, abort } = host({ isTaskRunning: () => true, isTurnBusy: () => true });
    running.set('U1', [{ sessionKey: 'C1:1.0', channel: 'C1', threadTs: '1.0' }]);
    const queued = h.queue.gate(gateInput('C1:2.0', '2.0'));
    if (queued.action !== 'queued') throw new Error('expected queued');
    expect(h.queue.bypass(queued.entry.id, 'U1')).toMatchObject({ ok: true });
    expect(abort).toHaveBeenCalledWith('C1:1.0');
  });

  it('the tick waits out the boot grace, then starts what may start', () => {
    vi.useFakeTimers();
    const t0 = Date.now();
    const { h, running, handleMessage } = host({ now: () => Date.now() });
    running.set('U1', [{ sessionKey: 'C1:1.0', channel: 'C1', threadTs: '1.0' }]);
    h.queue.gate(gateInput('C1:2.0', '2.0'));
    running.set('U1', []);
    h.start(1_000);
    vi.advanceTimersByTime(5_000);
    expect(handleMessage).not.toHaveBeenCalled();
    vi.setSystemTime(t0 + USER_TASK_QUEUE_BOOT_GRACE_MS + 1);
    vi.advanceTimersByTime(1_000);
    expect(handleMessage).toHaveBeenCalledTimes(1);
    h.stop();
  });

  it('a chain settling releases shortly after', () => {
    vi.useFakeTimers();
    const t0 = Date.now();
    const { h, running, handleMessage } = host({ now: () => Date.now() });
    vi.setSystemTime(t0 + USER_TASK_QUEUE_BOOT_GRACE_MS + 1);
    running.set('U1', [{ sessionKey: 'C1:1.0', channel: 'C1', threadTs: '1.0' }]);
    h.queue.gate(gateInput('C1:2.0', '2.0'));
    running.set('U1', []);
    h.scheduleRelease();
    h.scheduleRelease();
    vi.advanceTimersByTime(1_000);
    expect(handleMessage).toHaveBeenCalledTimes(1);
  });

  it('a stopped task whose session is gone leaves the line', () => {
    const { h, running, handleMessage } = host({ sessionAlive: () => false });
    running.set('U1', [{ sessionKey: 'C1:1.0', channel: 'C1', threadTs: '1.0' }]);
    const queued = h.queue.gate(gateInput('C1:2.0', '2.0'));
    if (queued.action !== 'queued') throw new Error('expected queued');
    h.queue.bypass(queued.entry.id, 'U1');
    // The one that went first was replayed; the stopped one waits for it.
    expect(handleMessage).toHaveBeenCalledTimes(1);
    expect(h.queue.takeAdmission(queued.entry.id, 'C1:2.0')).toBe(true);
    running.set('U1', []);
    h.release('U1');
    expect(handleMessage).toHaveBeenCalledTimes(1);
    expect(h.queue.snapshot().entries).toEqual([]);
  });
  it('먼저 진행 on a turn that is still starting keeps trying to stop it; the entry starts only after', () => {
    vi.useFakeTimers();
    let abortable = false;
    let busy = true;
    const abort = vi.fn(() => abortable);
    const { h, running, handleMessage } = host({
      abort,
      isTaskRunning: () => busy,
      isTurnBusy: () => busy,
      abortRetryMs: 100,
      abortRetryForMs: 5_000,
    });
    running.set('U1', [{ sessionKey: 'C1:1.0', channel: 'C1', threadTs: '1.0' }]);
    const queued = h.queue.gate(gateInput('C1:2.0', '2.0'));
    if (queued.action !== 'queued') throw new Error('expected queued');
    expect(h.queue.bypass(queued.entry.id, 'U1')).toMatchObject({ ok: true, pending: true });
    // Nothing runs beside the task that has not stopped yet.
    expect(handleMessage).not.toHaveBeenCalled();
    vi.advanceTimersByTime(300);
    expect(abort.mock.calls.length).toBeGreaterThan(1);
    abortable = true;
    vi.advanceTimersByTime(100);
    const landed = abort.mock.calls.length;
    vi.advanceTimersByTime(1_000);
    expect(abort.mock.calls.length).toBe(landed);
    // The stopped task carries on later; the entry starts when its slot frees.
    expect(h.queue.snapshot().entries.some((e) => e.kind === 'resume')).toBe(true);
    busy = false;
    running.set('U1', []);
    h.release('U1');
    expect(handleMessage).toHaveBeenCalledTimes(1);
  });

  it('a stop that was taken still waits for the turn to unwind: nothing starts while its slot is held', () => {
    vi.useFakeTimers();
    let busy = true;
    const abort = vi.fn(() => true);
    const { h, running, handleMessage } = host({
      abort,
      isTaskRunning: () => busy,
      isTurnBusy: () => busy,
      abortRetryMs: 100,
    });
    running.set('U1', [{ sessionKey: 'C1:1.0', channel: 'C1', threadTs: '1.0' }]);
    const queued = h.queue.gate(gateInput('C1:2.0', '2.0'));
    if (queued.action !== 'queued') throw new Error('expected queued');
    expect(h.queue.bypass(queued.entry.id, 'U1')).toMatchObject({ ok: true, pending: true });
    expect(abort).toHaveBeenCalledTimes(1);
    // A tool still unwinds: the slot is held, the entry waits.
    vi.advanceTimersByTime(1_000);
    expect(handleMessage).not.toHaveBeenCalled();
    expect(abort).toHaveBeenCalledTimes(1);
    // The turn settled: the slot frees, the stopped task carries on later, the entry starts.
    busy = false;
    running.set('U1', []);
    vi.advanceTimersByTime(100);
    expect(handleMessage).toHaveBeenCalledTimes(1);
    expect(h.queue.snapshot().entries.some((e) => e.kind === 'resume')).toBe(true);
  });

  it("over the limit (an admin lowered it): the entry still takes the stopped turn's slot when it frees", () => {
    vi.useFakeTimers();
    const busy = new Set(['C1:0.5', 'C1:1.0']);
    const { h, running, handleMessage } = host({
      abort: vi.fn(() => true),
      isTaskRunning: (key: string) => busy.has(key),
      isTurnBusy: (key: string) => busy.has(key),
      abortRetryMs: 100,
    });
    running.set('U1', [
      { sessionKey: 'C1:0.5', channel: 'C1', threadTs: '0.5', startedAt: 100 },
      { sessionKey: 'C1:1.0', channel: 'C1', threadTs: '1.0', startedAt: 500 },
    ]);
    const queued = h.queue.gate(gateInput('C1:2.0', '2.0'));
    if (queued.action !== 'queued') throw new Error('expected queued');
    expect(h.queue.bypass(queued.entry.id, 'U1')).toMatchObject({ ok: true, pending: true });
    // The newest task took the stop and let go of its slot; the older one still runs.
    busy.delete('C1:1.0');
    running.set('U1', [{ sessionKey: 'C1:0.5', channel: 'C1', threadTs: '0.5', startedAt: 100 }]);
    vi.advanceTimersByTime(100);
    expect(handleMessage).toHaveBeenCalledTimes(1);
    expect(handleMessage.mock.calls[0][0]).toMatchObject({ routeContext: { userTaskEntryId: queued.entry.id } });
  });

  it('a starting turn that ends by itself before the stop lands is not carried on', () => {
    vi.useFakeTimers();
    let busy = true;
    const { h, running } = host({
      abort: vi.fn(() => false),
      isTaskRunning: () => busy,
      isTurnBusy: () => busy,
      abortRetryMs: 100,
    });
    running.set('U1', [{ sessionKey: 'C1:1.0', channel: 'C1', threadTs: '1.0' }]);
    const queued = h.queue.gate(gateInput('C1:2.0', '2.0'));
    if (queued.action !== 'queued') throw new Error('expected queued');
    h.queue.bypass(queued.entry.id, 'U1');
    busy = false;
    vi.advanceTimersByTime(200);
    expect(h.queue.snapshot().entries.some((e) => e.kind === 'resume')).toBe(false);
  });

  it('between goal turns nothing runs: the stop counts as landed and the entry starts now', () => {
    const abort = vi.fn(() => false);
    const { h, running, handleMessage } = host({
      abort,
      isTaskRunning: () => true,
      isTurnBusy: () => false,
    });
    running.set('U1', [{ sessionKey: 'C1:1.0', channel: 'C1', threadTs: '1.0' }]);
    const queued = h.queue.gate(gateInput('C1:2.0', '2.0'));
    if (queued.action !== 'queued') throw new Error('expected queued');
    expect(h.queue.bypass(queued.entry.id, 'U1')).toMatchObject({ ok: true, deferred: expect.any(Object) });
    // Nothing runs to stop: the gate holds its next goal turn.
    expect(abort).not.toHaveBeenCalled();
    expect(handleMessage).toHaveBeenCalledTimes(1);
    expect(h.queue.snapshot().entries.some((e) => e.kind === 'resume')).toBe(true);
  });

  it('a settle in the boot grace releases nothing; after it, it does', () => {
    vi.useFakeTimers();
    const t0 = Date.now();
    const { h, running, handleMessage } = host({ now: () => Date.now() });
    running.set('U1', [{ sessionKey: 'C1:1.0', channel: 'C1', threadTs: '1.0' }]);
    h.queue.gate(gateInput('C1:2.0', '2.0'));
    running.set('U1', []);
    h.scheduleRelease();
    vi.advanceTimersByTime(1_000);
    expect(handleMessage).not.toHaveBeenCalled();
    vi.setSystemTime(t0 + USER_TASK_QUEUE_BOOT_GRACE_MS + 1);
    h.scheduleRelease();
    vi.advanceTimersByTime(1_000);
    expect(handleMessage).toHaveBeenCalledTimes(1);
  });

  it('a task that already ended is not stopped and not carried on', () => {
    const { h, running } = host({ abort: vi.fn(() => false), isTaskRunning: () => false });
    running.set('U1', [{ sessionKey: 'C1:1.0', channel: 'C1', threadTs: '1.0' }]);
    const queued = h.queue.gate(gateInput('C1:2.0', '2.0'));
    if (queued.action !== 'queued') throw new Error('expected queued');
    h.queue.bypass(queued.entry.id, 'U1');
    expect(h.queue.snapshot().entries.some((e) => e.kind === 'resume')).toBe(false);
  });

  it('nothing starts while the host shuts down', () => {
    let down = true;
    const { h, running, handleMessage } = host({ isShuttingDown: () => down });
    running.set('U1', [{ sessionKey: 'C1:1.0', channel: 'C1', threadTs: '1.0' }]);
    h.queue.gate(gateInput('C1:2.0', '2.0'));
    running.set('U1', []);
    h.release('U1');
    expect(handleMessage).not.toHaveBeenCalled();
    down = false;
    h.release('U1');
    expect(handleMessage).toHaveBeenCalledTimes(1);
  });
});

describe('a project’s new task that leaves the line without starting', () => {
  let vault: ProjectVault;
  let projectId: string;
  beforeEach(() => {
    vault = new ProjectVault(dir);
    setProjectVault(vault);
    const made = vault.create('U1', { name: 'Rocket' });
    if (!made.ok) throw new Error(made.message);
    projectId = made.project.id;
  });
  afterEach(() => setProjectVault(undefined));

  /** What the dashboard's launch from the project's page sends to the ingress, while the person's one slot is taken. */
  function sent(h: ReturnType<typeof host>, text: string, over: Record<string, unknown> = { projectId }) {
    h.running.set('U1', [{ sessionKey: 'C1:1.0', channel: 'C1', threadTs: '1.0', keys: ['ABC-1'] }]);
    const input = gateInput('C1:2.0', '2.0');
    return h.h.queue.gate({ ...input, text, message: { ...input.message, text, ...over } });
  }
  /** What its owner writes in that thread next: a person's message names no project. */
  function writtenThere() {
    const session = { ownerId: 'U1', userId: 'U1', channelId: 'C1', threadTs: '2.0', taskId: 'next' };
    const refusal = joinNewCard(session as ConversationSession, 'C1:2.0', { speaker: 'U1', request: 'again' });
    const membership = vault.membershipOf('next');
    return { refusal, projectId: membership?.kind === 'project' ? membership.project.id : undefined };
  }

  it('cancelled by its owner: the project keeps it as over, with the reason, and what is written there is its own', () => {
    const h = host();
    const queued = sent(h, 'draw the plan');
    if (queued.action !== 'queued') throw new Error('expected queued');
    expect(vault.tasks(projectId)).toEqual([]);
    expect(h.h.queue.cancel(queued.entry.id, 'U1')).toEqual({ ok: true });
    expect(vault.tasks(projectId)).toEqual([
      expect.objectContaining({
        sessionKey: 'C1:2.0',
        channelId: 'C1',
        threadTs: '2.0',
        request: 'draw the plan',
        result: expect.stringContaining('시작하지 않았습니다'),
        endedAt: expect.any(Number),
      }),
    ]);
    expect(writtenThere()).toEqual({ refusal: undefined, projectId });
  });

  it('refused as work another of their tasks does: the same', () => {
    expect(sent(host(), 'look at ABC-1').action).toBe('same-work');
    expect(vault.tasks(projectId)).toEqual([
      expect.objectContaining({ request: 'look at ABC-1', result: expect.stringContaining('같은 작업') }),
    ]);
    expect(writtenThere()).toEqual({ refusal: undefined, projectId });
  });

  it('a message to a task the project has leaves no second record, and an ordinary request none at all', () => {
    const session = { ownerId: 'U1', userId: 'U1', channelId: 'C1', threadTs: '2.0', taskId: 'first' };
    expect(joinNewCard(session as ConversationSession, 'C1:2.0', { projectId, speaker: 'U1' })).toBeUndefined();
    for (const over of [{ projectId }, {}]) {
      const h = host({ dataDir: fs.mkdtempSync(path.join(dir, 'q-')) });
      const queued = sent(h, 'go on', over);
      if (queued.action !== 'queued') throw new Error('expected queued');
      h.h.queue.cancel(queued.entry.id, 'U1');
    }
    expect(vault.tasks(projectId).map((task) => task.taskId)).toEqual(['first']);
  });

  it('a project that is not there keeps nothing, and the entry leaves all the same; someone else’s keeps whose it was', () => {
    const other = vault.create('U2', { name: 'Theirs' });
    if (!other.ok) throw new Error(other.message);
    for (const id of ['p-0000000000000000', other.project.id, 7]) {
      const h = host({ dataDir: fs.mkdtempSync(path.join(dir, 'q-')) });
      const queued = sent(h, 'go on', { projectId: id });
      if (queued.action !== 'queued') throw new Error('expected queued');
      expect(h.h.queue.cancel(queued.entry.id, 'U1')).toEqual({ ok: true });
    }
    expect(vault.tasks(projectId)).toEqual([]);
    expect(vault.tasks(other.project.id)).toEqual([
      expect.objectContaining({ ownerId: 'U1', request: 'go on', result: expect.stringContaining('취소') }),
    ]);
  });
});
