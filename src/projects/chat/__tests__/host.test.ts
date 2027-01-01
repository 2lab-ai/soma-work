/** What a project's chat gets of the bot: tasks started and instructed, orders found again, what a task waits for. */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const channels = vi.hoisted(() => new Map<string, { isPrivate: boolean }>());
vi.mock('../../../channel-registry', async (original) => ({
  ...(await original<object>()),
  getChannel: (id: string) => channels.get(id),
}));

import { type NewTaskContext, NewTaskError, type NewTaskSubmission } from '../../../conversation/new-task';
import type { ConversationTurn } from '../../../conversation/types';
import { openTestVault, type TestVault } from '../../../test-utils/project-vault';
import { setActiveUserTaskQueue } from '../../../user-task-queue/active';
import type { Project } from '../../vault';
import { type ChatHostDeps, createChatHost, waitOf } from '../host';
import type { ChatOrder } from '../store';
import { orderText } from '../words';

const OWNER = 'U0OWNER1';
const GUEST = 'U0GUEST1';
const OPEN = 'C0OPEN';
const OTHER = 'C0OTHER';
const CLOSED = 'C0CLOSED';

let test: TestVault;
let project: Project;
let context: NewTaskContext;
let started: NewTaskSubmission[];
let sent: Parameters<ChatHostDeps['send']>[0][];
let turns: Map<string, Partial<ConversationTurn>[]>;
let live: Map<string, { key: string; session: object; card: object }>;
let deps: ChatHostDeps;
const goes = () => undefined;

const order = (over: Partial<ChatOrder> = {}): ChatOrder => ({
  id: 'o-0123456789abcdef',
  key: 'k',
  at: 100,
  runId: 't-1#1',
  rootPostId: 'u-1',
  words: 'paint the rocket',
  userId: OWNER,
  how: 'new',
  title: 'Paint it',
  text: orderText('paint the rocket', 'Blue.', 'ko'),
  state: 'begun',
  ...over,
});

beforeEach(() => {
  test = openTestVault();
  channels.set(OPEN, { isPrivate: false }).set(OTHER, { isPrivate: false }).set(CLOSED, { isPrivate: true });
  project = test.project(OWNER, { channelId: OPEN, model: 'sonnet', effort: 'max' });
  context = {
    models: [
      { nickname: 'opus', model: 'claude-opus', label: 'Opus', battery: null },
      { nickname: 'sonnet', model: 'claude-sonnet', label: 'Sonnet', battery: null, effortLevels: ['low', 'high'] },
    ],
    defaultModel: 'opus',
    efforts: ['low', 'high', 'max'],
    defaultEffort: 'high',
    channels: [
      { id: OTHER, name: 'other', repos: [] },
      { id: OPEN, name: 'open', repos: [] },
    ],
    defaultChannelId: OTHER,
    autogoalDefault: true,
  } as unknown as NewTaskContext;
  started = [];
  sent = [];
  turns = new Map();
  live = new Map();
  deps = {
    board: () => ({ tasks: [], counts: {} as never, costUsd: 0, usage: {} as never }),
    live: (taskId) => live.get(taskId) as never,
    goesOn: (key) => key === 'busy',
    taskAt: () => 'made',
    readWorkLog: async () => ({ entries: [{ kind: 'final', text: 'All done.', seq: 1 } as never], hasMore: false }),
    readTurns: async (id) => (turns.get(id) ?? []) as ConversationTurn[],
    newTasks: {
      context: async () => context,
      start: async (_userId, submission) => {
        started.push(submission);
        return { channel: submission.channelId, threadTs: '1', sessionKey: 'k1', status: 'running' };
      },
    },
    launched: vi.fn(),
    send: async (input) => {
      sent.push(input);
      input.onAccepted();
    },
    queuedSend: () => false,
    reopen: async (_project, taskId) => ({ ok: true, taskId }),
    leaveFor: () => undefined,
    nameOf: (userId) => `name of ${userId}`,
    langOf: () => 'ko',
    account: async () => ({ env: {} }),
    modelOf: () => ({ model: 'm' }),
    think: async () => ({ end: 'done', text: '' }),
    heard: () => {},
    reads: () => true,
    hears: () => true,
    tell: async () => {},
    pageOf: () => undefined,
  };
});
afterEach(() => {
  setActiveUserTaskQueue(undefined);
  test.close();
});

describe('a new task', () => {
  it('starts in the project’s channel, on its model, with the order’s number and the files that came along', async () => {
    const picture = { id: 'f-1', name: 'a.png', mimetype: 'image/png', size: 1, data: Buffer.from('x') };
    const said = await createChatHost(deps).startTask(project, order(), [picture], goes);
    expect(said).toEqual({ state: 'sent', threadKey: 'k1', taskId: 'made' });
    expect(started[0]).toMatchObject({
      channelId: OPEN,
      model: 'claude-sonnet',
      // The nearest its model runs.
      effort: 'high',
      autogoal: true,
      projectId: project.id,
      projectOrder: { id: 'o-0123456789abcdef', title: 'Paint it' },
      attachments: [{ name: 'a.png', mimetype: 'image/png' }],
    });
    expect(started[0].prompt).toContain('paint the rocket');
    expect(deps.launched).toHaveBeenCalledWith('k1');
    // One the chat gives by itself says so: it is no person's word to the task.
    await createChatHost(deps).startTask(project, { ...order(), own: true }, [], goes);
    expect(started.map(({ projectOrder }: any) => projectOrder.own)).toEqual([undefined, true]);
  });

  it('in the person’s usual channel when the project’s open one is not theirs; never when that one is private', async () => {
    context.channels = [{ id: OTHER, name: 'other', repos: [] }];
    const host = createChatHost(deps);
    expect((await host.startTask(project, order(), [], goes)).state).toBe('sent');
    expect(started[0].channelId).toBe(OTHER);
    const kept = { ...project, channelId: CLOSED };
    const asked: string[] = [];
    const meant = (channelId: string) => void asked.push(channelId);
    expect(await host.startTask(kept, order(), [], meant)).toMatchObject({ state: 'refused' });
    expect(started).toHaveLength(1);
    // That it was meant for a private channel is known all the same.
    expect(asked).toEqual([CLOSED]);
  });

  it('is not made where what it says may not be read: asked with the channel it would really be in', async () => {
    context.channels = [{ id: OTHER, name: 'other', repos: [] }];
    const asked: string[] = [];
    const no = (channelId: string) => {
      asked.push(channelId);
      return 'others read there';
    };
    const said = await createChatHost(deps).startTask(project, order(), [], no);
    expect(said).toEqual({ state: 'refused', message: 'others read there' });
    expect([asked, started]).toEqual([[OTHER], []]);
  });

  it('that did not start says why; one whose session is not there yet is not known; a failure is not a refusal', async () => {
    const host = createChatHost(deps);
    deps.newTasks.start = async () => {
      throw new NewTaskError(409, '보관한 프로젝트입니다');
    };
    expect(await host.startTask(project, order(), [], goes)).toEqual({
      state: 'refused',
      message: '보관한 프로젝트입니다',
    });
    deps.newTasks.start = async () => ({ channel: OPEN, threadTs: '1', sessionKey: 'k1', status: 'starting' });
    expect(await host.startTask(project, order(), [], goes)).toEqual({ state: 'unknown', threadKey: 'k1' });
    deps.newTasks.start = async () => {
      throw new Error('socket closed');
    };
    await expect(host.startTask(project, order(), [], goes)).rejects.toThrow('socket closed');
  });
});

describe('a task that is there', () => {
  const again = order({ how: 'again', taskId: 'a', userId: GUEST, letInBy: OWNER });

  it('gets the order as the person who said it, under its number', async () => {
    live.set('a', { key: 'work-a', session: {}, card: {} });
    expect(await createChatHost(deps).sendToTask(project, again, [])).toEqual({
      state: 'sent',
      taskId: 'a',
      threadKey: 'work-a',
    });
    expect(sent[0]).toMatchObject({
      sessionKey: 'work-a',
      userId: GUEST,
      text: again.text,
      order: { id: again.id, title: 'Paint it', letInBy: OWNER },
    });
  });

  it('that did not take it, or is not there any more, is a refusal', async () => {
    expect(await createChatHost(deps).sendToTask(project, again, [])).toMatchObject({ state: 'refused' });
    live.set('a', { key: 'work-a', session: {}, card: {} });
    deps.send = async () => {};
    expect(await createChatHost(deps).sendToTask(project, again, [])).toMatchObject({ state: 'refused' });
  });

  it('that asks something else by the time the files are there does not get it', async () => {
    const ask = (turnId: string) => ({
      key: 'work-a',
      session: {
        activityState: 'waiting',
        actionPanel: { pendingChoice: { turnId, question: { type: 'user_choice', question: 'Blue?', choices: [] } } },
      },
      card: {},
    });
    const fits: boolean[] = [];
    deps.send = async ({ stillFits }) => void fits.push(stillFits());
    live.set('a', ask('q1'));
    const answer = { ...again, answers: 'q1' };
    await createChatHost(deps).sendToTask(project, answer, []);
    await createChatHost(deps).sendToTask(project, again, []);
    live.set('a', ask('q2'));
    await createChatHost(deps).sendToTask(project, answer, []);
    live.set('a', { key: 'work-a', session: {}, card: {} });
    await createChatHost(deps).sendToTask(project, again, []);
    expect(fits).toEqual([true, false, false, true]);
  });

  it('that does not answer in time is not a refusal: it may still take it', async () => {
    vi.useFakeTimers();
    try {
      live.set('a', { key: 'work-a', session: {}, card: {} });
      deps.send = () => new Promise(() => {});
      const said = createChatHost(deps).sendToTask(project, again, []);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(await said).toEqual({ state: 'unknown' });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('an order the bot died over is found', () => {
  it('in the person’s line, before its task has a number', async () => {
    const entry = {
      id: 'e1',
      sessionKey: 'k9',
      message: { projectId: project.id, dashboardClientRef: 'o-0123456789abcdef' },
    };
    setActiveUserTaskQueue({ queue: { snapshot: () => ({ entries: [entry] }) } } as never);
    expect(await createChatHost(deps).findOrder(project, order())).toEqual({ threadKey: 'k9' });
  });

  it('in the thread’s queue, or in what was said there', async () => {
    test.join(project, 'a', { sessionKey: 'work-a', conversationId: 'c1' });
    const again = order({ how: 'again', taskId: 'a' });
    const host = createChatHost(deps);
    expect(await host.findOrder(project, again)).toBeUndefined();
    turns.set('c1', [{ clientRef: again.id }]);
    expect(await host.findOrder(project, again)).toEqual({ taskId: 'a', threadKey: 'work-a' });
    turns.clear();
    deps.queuedSend = (key, ref) => key === 'work-a' && ref === again.id;
    expect(await host.findOrder(project, again)).toEqual({ taskId: 'a', threadKey: 'work-a' });
  });

  it('in the turn the bot died in, before anything was said there', async () => {
    test.join(project, 'a', { sessionKey: 'work-a' });
    const again = order({ how: 'again', taskId: 'a' });
    test.vault.openTurn('a', { at: 5, ref: again.id });
    const host = createChatHost(deps);
    expect(await host.findOrder(project, again)).toEqual({ taskId: 'a', threadKey: 'work-a' });
    test.vault.settleOpenTurns();
    expect(await host.findOrder(project, again)).toEqual({ taskId: 'a', threadKey: 'work-a' });
    // The restart takes the task up again before anyone looks for the order: its turn is another one, and is over too.
    test.vault.openTurn('a', { at: 7 });
    test.vault.forgetCut('a');
    test.vault.closeTurn(7);
    expect(await host.findOrder(project, again)).toEqual({ taskId: 'a', threadKey: 'work-a' });
  });

  it('in the first record of a new task', async () => {
    const first = order({ at: 0 });
    test.join(project, 'a', { sessionKey: 'work-a', turn: { at: 5, ref: first.id } });
    test.vault.closeTurn(5);
    expect(await createChatHost(deps).findOrder(project, first)).toEqual({ taskId: 'a', threadKey: 'work-a' });
  });

  it('a new task’s is looked for only in tasks made since', async () => {
    test.join(project, 'a', { sessionKey: 'work-a', conversationId: 'c1' });
    turns.set('c1', [{ clientRef: 'o-0123456789abcdef' }]);
    const host = createChatHost(deps);
    expect(await host.findOrder(project, order({ at: Date.now() + 1_000 }))).toBeUndefined();
    expect(await host.findOrder(project, order({ at: 0 }))).toEqual({ taskId: 'a', threadKey: 'work-a' });
  });
});

describe('what is known of a task', () => {
  it('its last answer and what was said to it are read when its session is gone too', async () => {
    test.join(project, 'a', { conversationId: 'c1' });
    turns.set('c1', [
      { role: 'user', timestamp: 1, userId: OWNER, rawContent: orderText('paint it', 'Blue.', 'ko') },
      { role: 'assistant', timestamp: 2, rawContent: 'ok' },
      { role: 'user', timestamp: 3, rawContent: 'go on', origin: { by: 'system' } },
    ]);
    const host = createChatHost(deps);
    expect(await host.lastAnswer('a')).toEqual({ text: 'All done.', clipped: false });
    expect(await host.lastSaid('a')).toEqual([
      { at: 1, by: `name of ${OWNER}`, text: 'paint it' },
      { at: 3, by: 'the bot', text: 'go on' },
    ]);
    expect(await host.lastAnswer('nobody')).toBeUndefined();
  });

  it('a permission, a goal’s decision and a plan are a person’s on the card; a question is one in words', () => {
    const permission = { approvalId: 'p1', toolName: 'Bash', irreversible: 'force push' };
    const question = {
      type: 'user_choice',
      question: 'Which colour?',
      choices: [{ id: '1', label: 'Blue', description: 'like the sky' }],
    };
    const of = (session: object, card: object = {}) => waitOf({ session, card } as never);
    expect(of({}, { pendingPermissions: [permission] })).toEqual({
      kind: 'permission',
      id: 'p1',
      text: 'Bash · force push',
    });
    expect(of({}, { pendingGoalDecision: { decisionId: 'd1' } })).toMatchObject({
      kind: 'permission',
      id: 'd1',
      told: true,
    });
    expect(of({ taskPlan: { state: 'awaiting', revision: 2 } })).toMatchObject({ kind: 'permission', id: 'plan:2' });
    // What a person asked for is told them, a permission to the one who may give it; a goal and a plan are the owner's.
    expect(of({ currentInitiatorId: GUEST }, { pendingPermissions: [permission] })?.by).toBe(GUEST);
    const raised = { ...permission, requesterId: OWNER, createdAt: 7 };
    expect(of({ currentInitiatorId: GUEST }, { pendingPermissions: [raised] })).toMatchObject({ by: OWNER, at: 7 });
    expect(of({ currentInitiatorId: GUEST, taskPlan: { state: 'awaiting', revision: 2 } })?.by).toBeUndefined();
    const asks = { activityState: 'waiting', actionPanel: { pendingQuestion: question } };
    expect(of(asks)).toMatchObject({ kind: 'question', text: 'Which colour?\n- Blue: like the sky' });
    expect(of({ ...asks, actionPanel: { pendingChoice: { turnId: 'q1', question } } })?.id).toBe('q1');
    // Its form never came up: by the turn that asked, so that the same words asked again are another question.
    expect(of({ ...asks, actionPanel: { pendingQuestion: question, questionTurnId: 'q2' } })?.id).toBe('q2');
    // Answered: the work goes on.
    expect(of({ ...asks, activityState: 'working' })).toBeUndefined();
  });
});
