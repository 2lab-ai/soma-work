/**
 * Every act of the project's chat, through the dashboard's own server: a real card is read (`taskNowOf`), the act makes
 * its request, the route takes it as the task's person and reaches the handler the bot wires there. An act that is new
 * and not in the table fails here.
 */
import { inspectUserActionScript } from 'somalib/user-action/user-action';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectTaskView } from '../../board';
import type { Project } from '../../vault';
import type { ActArgs, ActName } from '../acts';

vi.mock('../../../config', () => ({
  config: {
    conversation: { summaryModel: '', viewerHost: '127.0.0.1', viewerPort: 0, viewerUrl: '', viewerToken: 'tok' },
    oauth: {
      google: { clientId: '', clientSecret: '' },
      microsoft: { clientId: '', clientSecret: '' },
      jwtSecret: 'secret',
      jwtExpiresIn: 604800,
    },
  },
}));
vi.mock('../../../session/task-fork', async (original) => ({
  ...(await original<object>()),
  forkOf: () => ({ sessionId: 'sid1', uuid: 'u' }),
}));

const OWNER = 'U0OWNER';
const KEY = 'C1:t1';
const goal = (goalId: string, status: string) => ({
  ...{ goalId, objective: `do ${goalId}`, status, createdAt: 1, updatedAt: 1, createdBy: OWNER },
  ...{ continuationCount: 0, maxContinuations: 10, epoch: 1 },
});

/** What the act is given, and who hears of it with what; `wants` are the words of the handler's call. */
const ROUTES: Record<Exclude<ActName, 'take_in' | 'take_out' | 'reopen'>, [ActArgs, string, unknown[]?]> = {
  model: [{ value: 'opus' }, 'model', [KEY, 'opus']],
  effort: [{ value: 'high' }, 'effort', [KEY, 'high']],
  title: [{ value: ' Rocket ' }, 'title', [KEY, 'Rocket']],
  star: [{}, 'star', [KEY, true]],
  unstar: [{}, 'star', [KEY, false]],
  stop: [{}, 'stop', [KEY, { pauseGoalId: 'g1' }]],
  close: [{}, 'close', [KEY]],
  trash: [{}, 'trash', [KEY]],
  rollback: [{ id: '1' }, 'rollback', [KEY, expect.objectContaining({ anchor: 'n1' }), OWNER]],
  rollback_cancel: [{}, 'rollback', [KEY, { cancel: true }, OWNER]],
  rollback_redo: [{}, 'rollback', [KEY, { redo: true }, OWNER]],
  fork: [
    { value: 'go on otherwise', id: '1' },
    'fork',
    [OWNER, expect.objectContaining({ prompt: 'go on otherwise' })],
  ],
  goal_add: [{ value: 'fly' }, 'goal', [KEY, expect.objectContaining({ action: 'add', objective: 'fly' }), OWNER]],
  goal_edit: [{ id: 'g2', value: 'land' }, 'goal'],
  goal_move: [{ id: 'g2', value: '0' }, 'goal'],
  goal_pause: [{}, 'goal'],
  goal_resume: [{ id: 'g3' }, 'goal'],
  goal_delete: [{ id: 'g2' }, 'goal'],
  goal_continue: [{}, 'goalDecision', [KEY, { goalId: 'g1', decisionId: 'd1', decision: 'continue' }, OWNER]],
  goal_give_up: [{}, 'goalDecision', [KEY, { goalId: 'g1', decisionId: 'd1', decision: 'cancel' }, OWNER]],
  plan_start: [{}, 'plan', [expect.objectContaining({ decision: 'start', revision: 2, actorUserId: OWNER })]],
  plan_cancel: [{}, 'plan', [expect.objectContaining({ decision: 'cancel', revision: 2, actorUserId: OWNER })]],
  by_hand_done: [{ id: 'ua_1' }, 'byHand', [expect.objectContaining({ id: 'ua_1', status: 'done' })]],
  by_hand_failed: [{ id: 'ua_1' }, 'byHand', [expect.objectContaining({ id: 'ua_1', status: 'failed' })]],
  queue_now: [{ id: 'q1' }, 'queue', [expect.objectContaining({ op: 'promote', itemId: 'q1' })]],
  queue_edit: [{ id: 'q1', value: 'other words' }, 'queue', [expect.objectContaining({ op: 'edit', itemId: 'q1' })]],
  queue_cancel: [{ id: 'q1' }, 'queue', [expect.objectContaining({ op: 'cancel', itemId: 'q1' })]],
  line_first: [{}, 'bypass', ['e1', OWNER]],
  line_cancel: [{}, 'cancel', ['e1', OWNER]],
  let_in: [
    { id: 'iap_1' },
    'letIn',
    [expect.objectContaining({ requestId: 'iap_1', decision: 'approve', actor: OWNER, revision: 5 })],
  ],
  turn_away: [
    { id: 'iap_1' },
    'letIn',
    [expect.objectContaining({ requestId: 'iap_1', decision: 'deny', actor: OWNER })],
  ],
  process_pause: [{ id: '77' }, 'process', [{ sessionKey: KEY, pid: 77, startToken: 's', action: 'pause' }]],
  process_resume: [{ id: '77' }, 'process', [{ sessionKey: KEY, pid: 77, startToken: 's', action: 'resume' }]],
  start_over: [{ value: 'renew' }, 'command', [KEY, '/renew', [], OWNER, undefined, { task: 'task_1' }]],
  link: [
    { value: 'pr https://github.com/o/r/pull/1' },
    'command',
    [KEY, '/link pr https://github.com/o/r/pull/1', [], OWNER, undefined, { task: 'task_1' }],
  ],
  command: [{ value: '/compact --yes' }, 'command', [KEY, '/compact --yes', [], OWNER, undefined, { task: 'task_1' }]],
};
const NAMES = Object.keys(ROUTES) as (keyof typeof ROUTES)[];

describe('what a person can do with a task, on the dashboard’s own routes', () => {
  let web: typeof import('../../../conversation/web-server');
  let dashboard: typeof import('../../../conversation/dashboard');
  let run: (
    name: ActName,
    args: ActArgs,
    over?: { line?: true; as?: string; stands?: () => boolean },
  ) => Promise<{ ok: boolean; message?: string }>;
  /** The goal waits for a yes to go on. */
  let current: { capDecisionId?: string };
  const heard: Record<string, ReturnType<typeof vi.fn>> = {};
  const on = (name: string, answer: unknown = undefined) => {
    heard[name] = vi.fn(async () => answer);
    return heard[name] as never;
  };
  const now = (name: string, answer: unknown) => {
    heard[name] = vi.fn(() => answer);
    return heard[name] as never;
  };

  // The dashboard is a big module: once is enough.
  beforeAll(async () => {
    web = await import('../../../conversation/web-server');
    dashboard = await import('../../../conversation/dashboard');
    await web.startWebServer({ listen: false });
  }, 120_000);
  afterAll(async () => {
    const { setActiveUserTaskQueue } = await import('../../../user-task-queue/active');
    setActiveUserTaskQueue(undefined);
    dashboard.setDashboardProcessSource(null);
    await web.stopWebServer();
  });

  beforeEach(async () => {
    const { setActiveUserTaskQueue } = await import('../../../user-task-queue/active');
    const { createChatHost } = await import('../host');
    const { doAct } = await import('../act-desk');
    const byHand = {
      ...{ id: 'ua_1', title: 'Sign in', host: 'owner-mac', why: 'x', script: 'true', shell: 'bash', expect: 'x' },
      ...{ effects: 'x', optional: false, createdAt: 1, status: 'pending' },
      inspection: inspectUserActionScript('true', 'bash', { checked: true, ok: true, tool: 'bash -n' }),
    };
    current = { ...goal('g1', 'active'), capDecisionId: 'd1', capDmPendingAt: 1 } as never;
    const session = {
      ...{
        taskId: 'task_1',
        sessionId: 'sid1',
        conversationId: 'conv1',
        ownerId: OWNER,
        channelId: 'C1',
        threadTs: 't1',
      },
      ...{ title: 'Paint', model: 'm1', state: 'MAIN', activityState: 'idle', lastActivity: new Date() },
      goal: current,
      goalQueue: [goal('g2', 'active')],
      goalPaused: [goal('g3', 'paused')],
      taskPlan: { state: 'awaiting', revision: 2, updatedAt: 1 },
      userActions: [byHand],
    };
    dashboard.setDashboardSessionAccessor(() => new Map([[KEY, session]]) as never);
    dashboard.setDashboardModelHandler(on('model', { status: 'switched' }));
    dashboard.setDashboardEffortHandler(on('effort', { effort: 'high' }));
    dashboard.setDashboardTitleWriter(now('title', undefined));
    dashboard.setDashboardLifecycleHandler({
      star: now('star', { ok: true, sessionKey: KEY, starred: true, revived: false }),
      revive: vi.fn(),
      restore: vi.fn(),
    } as never);
    dashboard.setDashboardStopHandler(on('stop'));
    dashboard.setDashboardCloseHandler(on('close'));
    dashboard.setDashboardTrashHandler(on('trash'));
    dashboard.setDashboardCommandHandler(on('command'));
    dashboard.setDashboardRollbackHandler({
      points: async () => ({ inputs: [{ anchor: 'n1', label: 'first', at: 1 }], worklog: [] }),
      request: on('rollback', { ok: true }),
    });
    dashboard.setDashboardNewTaskProvider({
      context: async () => ({
        models: [{ nickname: 'a', model: 'm1' }],
        defaultEffort: 'low',
        channels: [{ id: 'C1' }],
      }),
      start: on('fork', { channel: 'C1', threadTs: '9', sessionKey: 'C1:9', status: 'running' }),
    } as never);
    dashboard.setDashboardGoalHandler(on('goal', { ok: true }));
    dashboard.setDashboardGoalDecisionHandler(now('goalDecision', { ok: true, decision: 'continue' }));
    dashboard.setDashboardTaskPlanHandler(on('plan', { status: 200, body: { ok: true } }));
    dashboard.setDashboardUserActionHandler(on('byHand', { status: 200, body: { ok: true } }));
    const item = { id: 'q1', text: 'later', files: [], enqueuedAt: 1, state: 'queued', epoch: 4 };
    dashboard.setDashboardFollowupHandler({
      view: () => ({ items: [item], turnEpoch: 3, count: 1, state: 'queued', epoch: 4 }),
      act: on('queue', { ok: true }),
    } as never);
    const asked = {
      requestId: 'iap_1',
      sessionKey: KEY,
      requesterId: 'U0GUEST',
      preview: 'paint it red',
      askedAt: 1,
      count: 5,
    };
    dashboard.setDashboardInstructionApprovals({
      pendingFor: () => [asked],
      get: () => asked,
      answer: now('letIn', { ok: true, decision: 'approve' }),
      allows: () => true,
    } as never);
    const sample = {
      node: { id: 'n', name: 'n' },
      sampledAt: 1,
      sessions: [{ sessionKey: KEY, processes: [{ pid: 77, startToken: 's', command: 'npm', cwd: '/' }] }],
    };
    dashboard.setDashboardProcessSource({
      onSample: () => () => {},
      latest: () => undefined,
      snapshot: () => undefined,
      fresh: async () => sample,
      control: on('process', { ok: true, pid: 77, state: 'stopped' }),
    } as never);
    setActiveUserTaskQueue({
      queue: {
        entry: (id: string) => (id === 'e1' ? { id, userId: OWNER } : undefined),
        waitingEntryFor: () => undefined,
        bypass: now('bypass', { ok: true }),
        cancel: now('cancel', { ok: true }),
      },
    } as never);

    const host = createChatHost({
      live: (taskId: string) => {
        const live = taskId === 'task_1' ? dashboard.liveCardOf(KEY) : undefined;
        return live && { key: KEY, ...live };
      },
      request: web.requestAs,
    } as never);
    const task = { taskId: 'task_1', title: 'Paint', request: 'paint', group: 'resting' } as unknown as ProjectTaskView;
    run = (name, args, { line, as = OWNER, stands } = {}) =>
      doAct(host, { id: 'p1' } as Project, as, name, line ? { ...task, taskId: 'line:e1' } : task, args, {
        stands,
      }) as never;
  });

  it.each(NAMES)('%s arrives', async (name) => {
    const [args, handler, words] = ROUTES[name];
    const line = name.startsWith('line_') ? { line: true as const } : {};
    // Another goal would be a yes to that.
    if (name === 'goal_add') {
      expect(await run(name, args)).toMatchObject({ ok: false });
      delete current.capDecisionId;
    }
    expect(await run(name, args, line)).toMatchObject({ ok: true });
    expect(heard[handler]).toHaveBeenCalledTimes(1);
    if (words) expect(heard[handler]).toHaveBeenCalledWith(...words);
  });

  it.each(NAMES)('%s is refused to somebody whose task it is not', async (name) => {
    const [args, handler] = ROUTES[name];
    const line = name.startsWith('line_') ? { line: true as const } : {};
    // Who may instruct, and who may answer for the owner, is asked by the handler the route hands the actor to.
    const byActor = ['goalDecision', 'letIn', 'rollback', 'plan', 'byHand', 'command'].includes(handler);
    const done = await run(name, args, { ...line, as: 'U0STRANGER' });
    if (!byActor) expect(done.ok).toBe(false);
    if (done.ok) expect(JSON.stringify(heard[handler].mock.calls)).toContain('U0STRANGER');
    else expect(heard[handler]).not.toHaveBeenCalled();
  });

  it('a plan’s own route can ask, right before it sends it, whether the person still wants it', async () => {
    let wanted = true;
    heard.plan.mockImplementationOnce((async ({ stands }: { stands?: () => boolean }) => {
      const before = stands?.();
      wanted = false;
      return { status: 200, body: { asked: [before, stands?.()] } };
    }) as never);
    expect(await run('plan_start', {}, { stands: () => wanted })).toMatchObject({ body: { asked: [true, false] } });
  });

  it('the table has them all; the rest is the project’s own (projects-routes, outside)', async () => {
    const { ACT_NAMES } = await import('../acts');
    expect([...NAMES, 'take_in', 'take_out', 'reopen'].sort()).toEqual([...ACT_NAMES].sort());
  });
});
