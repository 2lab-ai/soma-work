/** What a project's chat gets of the bot: tasks started and instructed, orders found again, what a task waits for. */

import type { PendingApproval } from 'somalib/permission/shared-store';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const channels = vi.hoisted(() => new Map<string, { isPrivate: boolean }>());
vi.mock('../../../channel-registry', async (original) => ({
  ...(await original<object>()),
  getChannel: (id: string) => channels.get(id),
}));

import { type NewTaskContext, NewTaskError, type NewTaskSubmission } from '../../../conversation/new-task';
import type { ConversationTurn } from '../../../conversation/types';
import { setOpenQuestions } from '../../../slack/asked-question';
import { followUpTurnText } from '../../../slack/follow-up-continue';
import { openTestVault, type TestVault } from '../../../test-utils/project-vault';
import { setActiveUserTaskQueue } from '../../../user-task-queue/active';
import type { Project } from '../../vault';
import { cannotBeUndone } from '../grades';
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
let prompts: Map<string, PendingApproval>;
let pressed: unknown[][];
const goes = () => undefined;
const stands = () => true;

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
  prompts = new Map();
  pressed = [];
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
    waitingSend: () => false,
    callOf: async () => undefined,
    answerCall: async () => ({ ok: true }),
    sentFrom: () => [],
    request: async () => ({ status: 200, body: {} }),
    outside: async () => [],
    takeIn: async () => ({ ok: true, body: {} }),
    takeOut: () => ({ ok: true, body: {} }),
    recallSend: () => false,
    pullState: () => undefined,
    prompt: async (id) => prompts.get(id) ?? null,
    press: {
      allow: async (...args) => void pressed.push(['allow', ...args]),
      goOn: async (...args) => void pressed.push(['goOn', ...args]),
      startPlan: async (...args) => void pressed.push(['startPlan', ...args]),
    },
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

describe('what is done with a task', () => {
  it('is not done when its route was heard and it did not come about', async () => {
    const ask = { method: 'POST', path: '/queue/i/cancel' } as const;
    const does = () => createChatHost(deps).request(OWNER, project, { taskId: 'a' } as never, ask);
    expect(await does()).toEqual({ ok: true, body: {} });
    deps.request = async () => ({
      status: 200,
      body: { ok: true, message: 'It was read already.', unfulfilled: true },
    });
    expect(await does()).toEqual({ ok: false, message: 'It was read already.' });
    deps.request = async () => ({ status: 409, body: { error: 'busy' } });
    expect(await does()).toEqual({ ok: false, message: 'busy' });
  });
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
    // Its own answer to a question of the task is no person's word either.
    await createChatHost(deps).startTask(project, { ...order(), decided: true }, [], goes);
    expect(started.map(({ projectOrder }: any) => projectOrder.own)).toEqual([undefined, true, true]);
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
    expect(await createChatHost(deps).sendToTask(project, again, [], stands)).toEqual({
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
    expect(await createChatHost(deps).sendToTask(project, again, [], stands)).toMatchObject({ state: 'refused' });
    live.set('a', { key: 'work-a', session: {}, card: {} });
    deps.send = async () => {};
    expect(await createChatHost(deps).sendToTask(project, again, [], stands)).toMatchObject({ state: 'refused' });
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
    await createChatHost(deps).sendToTask(project, answer, [], stands);
    await createChatHost(deps).sendToTask(project, again, [], stands);
    live.set('a', ask('q2'));
    await createChatHost(deps).sendToTask(project, answer, [], stands);
    live.set('a', { key: 'work-a', session: {}, card: {} });
    await createChatHost(deps).sendToTask(project, again, [], stands);
    expect(fits).toEqual([true, false, false, true]);
  });

  it('that does not answer in time is not a refusal: it may still take it', async () => {
    vi.useFakeTimers();
    try {
      live.set('a', { key: 'work-a', session: {}, card: {} });
      deps.send = () => new Promise(() => {});
      const said = createChatHost(deps).sendToTask(project, again, [], stands);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(await said).toMatchObject({ state: 'unknown' });
      // What it says after all is heard: that it has the order, or that it turned it away.
      for (const takes of [true, false]) {
        let answer = () => {};
        deps.send = ({ onAccepted }) =>
          new Promise<void>((resolve) => {
            answer = () => {
              if (takes) onAccepted();
              resolve();
            };
          });
        const slow = createChatHost(deps).sendToTask(project, again, [], stands);
        await vi.advanceTimersByTimeAsync(60_000);
        const sent = await slow;
        answer();
        expect(sent.state === 'unknown' && (await sent.later)).toMatchObject(
          takes ? { state: 'sent', taskId: 'a', threadKey: 'work-a' } : { state: 'refused' },
        );
      }
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('an order nobody has read yet', () => {
  it('is taken back out of the thread it went to, by its number', () => {
    const recallSend = vi.fn((_key: string, _ref: string) => true);
    const host = createChatHost({ ...deps, recallSend });
    const went = order({ how: 'again', taskId: 'a' });
    // Neither the thread it went to nor the task’s own is known: there is nothing to look in.
    expect(host.recall(went)).toBe(false);
    live.set('a', { key: 'work-a', session: {}, card: {} });
    expect(host.recall(went)).toBe(true);
    expect(host.recall({ ...went, threadKey: 'work-then' })).toBe(true);
    expect(recallSend.mock.calls).toEqual([
      ['work-a', went.id],
      ['work-then', went.id],
    ]);
  });
});

describe('a yes to what a task waits for', () => {
  const YES = { userId: OWNER, quote: 'go ahead', stands };
  const asks = (approvalId: string, over = {}) => ({
    approvalId,
    toolName: 'Bash',
    requesterId: OWNER,
    createdAt: 7,
    ...over,
  });

  it('its calls come whole, each with who may allow it and what the bot itself thinks of it', async () => {
    const input = { command: 'git push --force' };
    const advice = { recommendation: 'deny' as const, summary: '', risk: '' };
    prompts.set('p1', { tool_name: 'Bash', input, created_at: 7, expires_at: 9, advice });
    prompts.set('p2', { tool_name: 'Bash', input: {}, created_at: 8, expires_at: 9 });
    const pendingPermissions = [asks('p1', { irreversible: 'force push' }), asks('p2'), asks('answered')];
    live.set('a', { key: 'k', session: {}, card: { pendingPermissions } });
    const host = createChatHost(deps);
    expect(await host.permitsOf('a')).toEqual([
      {
        id: 'p1',
        at: 7,
        text: 'Bash · force push',
        by: OWNER,
        irreversible: true,
        advisedAgainst: true,
        call: { tool: 'Bash', input },
      },
      { id: 'p2', at: 7, text: 'Bash', by: OWNER, call: { tool: 'Bash', input: {} } },
    ]);
    expect(host.waitsFor('a')).toMatchObject({ id: 'p1', at: 7 });
    expect(host.waitsOf('a')).toMatchObject([
      { id: 'p1', at: 7 },
      { id: 'p2', text: 'Bash' },
      { id: 'answered', text: 'Bash' },
    ]);
    // Nothing of the call itself is in what the chat's model reads.
    expect(JSON.stringify(host.waitsOf('a'))).not.toContain('--force');
    expect(await host.permitsOf('nobody')).toEqual([]);
  });

  it('presses that very button of the card, in that thread, as the person', async () => {
    const host = createChatHost(deps);
    const permit = async (id: string, card?: 'goal' | 'plan') =>
      host.permit('a', { id, text: '', ...(card ? { card } : {}) }, YES);
    live.set('a', {
      key: 'k',
      session: { channelId: OPEN, threadTs: '1.2' },
      card: { pendingPermissions: [asks('p1')] },
    });
    expect(await permit('p1')).toBeUndefined();
    const goal = { goalId: 'g1', decisionId: 'd1', ownerId: OWNER, objective: 'Ship it' };
    live.set('a', { key: 'k', session: {}, card: { pendingGoalDecision: goal } });
    expect(await host.permitsOf('a')).toMatchObject([{ id: 'd1', card: 'goal', by: OWNER }]);
    expect(await permit('d1', 'goal')).toBeUndefined();
    expect(await permit('d0', 'goal')).toContain('any more');
    live.set('a', { key: 'k', session: { taskPlan: { state: 'awaiting', revision: 2 } }, card: {} });
    expect(await permit('plan:2', 'plan')).toBeUndefined();
    // Another plan by now, or no yes any more.
    expect(await host.permit('a', { id: 'plan:2', text: '', card: 'plan' }, { ...YES, stands: () => false })).toContain(
      'taken back',
    );
    expect(await permit('plan:1', 'plan')).toContain('any more');
    expect(pressed).toEqual([
      ['allow', 'k', 'p1', { channel: OPEN, threadTs: '1.2' }, YES],
      ['goOn', 'k', goal, YES],
      ['startPlan', 'k', 2, YES],
    ]);
  });

  it('asks its model one thing with no tool and little effort, on the account of whoever speaks', async () => {
    const asked: unknown[] = [];
    deps.account = async (userId) => ({ env: { WHO: userId } });
    deps.modelOf = (_project, _userId, effort) => ({ model: 'm', effort });
    deps.think = async (input) => {
      asked.push(input);
      return { end: 'done', text: 'yes' };
    };
    const { signal } = new AbortController();
    const question = { systemPrompt: 'Is it so?', text: 'words', signal };
    expect(await createChatHost(deps).ask(project, OWNER, question)).toEqual({ end: 'done', text: 'yes' });
    expect(asked).toEqual([
      {
        systemPrompt: 'Is it so?',
        content: [{ type: 'text', text: 'words' }],
        signal,
        env: { WHO: OWNER },
        model: 'm',
        effort: 'low',
        userId: OWNER,
        server: 'reader',
        tools: [],
        maxSteps: 1,
      },
    ]);
  });

  it('work goes into a task that waits for a permission, and not into one whose plan or goal does', async () => {
    const fits: boolean[] = [];
    deps.send = async ({ stillFits }) => void fits.push(stillFits());
    const again = order({ how: 'again', taskId: 'a' });
    for (const [session, card] of [
      [{}, { pendingPermissions: [asks('p1')] }],
      [{ taskPlan: { state: 'awaiting', revision: 2 } }, {}],
      [{}, { pendingGoalDecision: { decisionId: 'd1', objective: 'x' } }],
    ]) {
      live.set('a', { key: 'k', session, card });
      await createChatHost(deps).sendToTask(project, again, [], stands);
    }
    // And into none once it was taken back.
    live.set('a', { key: 'k', session: {}, card: {} });
    await createChatHost(deps).sendToTask(project, again, [], () => false);
    expect(fits).toEqual([true, false, false, false]);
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
    // What a turn took stays in the queue as done.
    expect(host.isUnread(project, { ...again, threadKey: 'work-a' })).toBe(false);
    deps.waitingSend = (key, ref) => key === 'work-a' && ref === again.id;
    expect(host.isUnread(project, { ...again, threadKey: 'work-a' })).toBe(true);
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
      // The host going on with what was left unfinished: nobody said that, and ten of them would hide what was.
      ...[4, 5].map((timestamp) => ({
        role: 'user' as const,
        timestamp,
        rawContent: followUpTurnText({ reason: 'CI red', run: timestamp, same: 0 }),
        origin: { by: 'system' as const },
      })),
      // … but a person who quotes one says what they write.
      {
        role: 'user',
        timestamp: 6,
        userId: OWNER,
        rawContent: followUpTurnText({ reason: 'CI red', run: 4, same: 0 }),
        origin: { by: 'user' },
      },
    ]);
    const host = createChatHost(deps);
    expect(await host.lastAnswer('a')).toEqual({ text: 'All done.', clipped: false });
    expect(await host.lastSaid('a')).toEqual([
      { at: 1, by: `name of ${OWNER}`, text: 'paint it' },
      { at: 3, by: 'the bot', text: 'go on' },
      { at: 6, by: `name of ${OWNER}`, text: expect.stringContaining('CI red') },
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
    const goal = of({}, { pendingGoalDecision: { decisionId: 'd1', objective: 'Ship it' } });
    // Its DM comes from the goal itself.
    expect(goal).toMatchObject({ kind: 'permission', id: 'd1', card: 'goal', told: true, about: 'Ship it' });
    const plan = of({ taskPlan: { state: 'awaiting', revision: 2 } });
    expect(plan).toMatchObject({ kind: 'permission', id: 'plan:2', card: 'plan' });
    const gate = { state: 'awaiting', revision: 2, plan: { summary: 'Paint it red', submittedAt: 9 } };
    expect(of({ taskPlan: gate })).toMatchObject({ about: 'Paint it red', at: 9 });
    // What a person asked for is told them, a permission to the one who may give it; a goal and a plan are the owner's.
    expect(of({ currentInitiatorId: GUEST }, { pendingPermissions: [permission] })?.by).toBe(GUEST);
    const raised = { ...permission, requesterId: OWNER, createdAt: 7 };
    expect(of({ currentInitiatorId: GUEST }, { pendingPermissions: [raised] })).toMatchObject({ by: OWNER, at: 7 });
    expect(of({ currentInitiatorId: GUEST, taskPlan: { state: 'awaiting', revision: 2 } })?.by).toBeUndefined();
    const asks = { activityState: 'waiting', actionPanel: { pendingQuestion: question } };
    const text = 'Which colour?\n- Blue: like the sky';
    expect(of(asks)).toMatchObject({ kind: 'question', text, choices: ['Blue'] });
    expect(of({ ...asks, actionPanel: { pendingChoice: { turnId: 'q1', question } } })?.id).toBe('q1');
    // Its form never came up: by the turn that asked, so that the same words asked again are another question.
    expect(of({ ...asks, actionPanel: { pendingQuestion: question, questionTurnId: 'q2' } })?.id).toBe('q2');
    // One turn asked twice, and the second has taken the place of the first.
    const [first, second] = [5, 6].map((createdAt) =>
      of({ ...asks, actionPanel: { pendingChoice: { turnId: 'q1', createdAt, question } } }),
    );
    expect(first?.id).not.toBe(second?.id);
    // Answered: the work goes on.
    expect(of({ ...asks, activityState: 'working' })).toBeUndefined();
  });

  it('what stands over the questions of a form belongs to each of them', () => {
    const ask = (question: string) => ({ id: question, question, choices: [{ id: '1', label: 'A' }] });
    const question = {
      type: 'user_choices',
      title: 'Deploy to production',
      description: 'It cannot be undone.',
      questions: [ask('Which region?'), ask('Which window?')],
    };
    const session = { activityState: 'waiting', actionPanel: { pendingChoice: { turnId: 'q1', question } } };
    const wait = waitOf({ session, card: {} } as never);
    expect(wait?.text).toMatch(/^Deploy to production\n\nIt cannot be undone\.\n\nWhich region\?/);
    expect(cannotBeUndone(wait?.all ?? wait?.text ?? '', wait as never)).toBe(true);
  });

  it('a question says when it was asked, also without a form, and is not hidden by a prompt that was answered', () => {
    const asked = { id: 'a', question: 'Which colour?', choices: [{ id: '1', label: 'Blue' }] };
    const question = { type: 'user_choice', ...asked };
    const of = (actionPanel: object, card: object = {}) =>
      waitOf({ session: { activityState: 'waiting', actionPanel }, card } as never);
    expect(of({ pendingQuestion: question, questionTurnId: 'q1', questionAskedAt: 7 })).toMatchObject({ at: 7 });
    const stale = { pendingPermissions: [{ approvalId: 'p1', toolName: 'Bash' }] };
    expect(of({ pendingQuestion: question, questionTurnId: 'q1' }, stale)).toMatchObject({
      kind: 'question',
      id: 'q1',
    });
  });

  it('of a form that is answered in parts, what is left is the question', () => {
    const questions = ['Colour', 'Size'].map((name) => ({
      id: name,
      question: `Which ${name}?`,
      choices: [{ id: '1', label: `${name} 1` }],
    }));
    const of = (formIds: string[]) =>
      waitOf({
        session: {
          activityState: 'waiting',
          actionPanel: {
            pendingChoice: { turnId: 'q1', kind: 'multi', formIds, question: { type: 'user_choices', questions } },
          },
        },
        card: {},
      } as never);
    setOpenQuestions((session, all) =>
      session.actionPanel?.pendingChoice?.formIds.length === 1 ? all.filter(({ id }) => id === 'Size') : all,
    );
    try {
      const [whole, rest] = [of(['f1', 'f2']), of(['f2'])];
      expect([whole?.choices, rest?.choices]).toEqual([['Colour 1', 'Size 1'], ['Size 1']]);
      expect(rest?.text).not.toContain('Colour');
      // An answer that was given to the whole of it is none to the rest.
      expect(rest?.id).not.toBe(whole?.id);
      expect(of(['f2'])?.id).toBe(rest?.id);
      // It is one form all the same: whoever was told of it is not told again, and what it is about stays known.
      expect([whole?.form, rest?.form]).toEqual(['q1', 'q1']);
      expect(rest?.all).toContain('Colour');
    } finally {
      setOpenQuestions(undefined);
    }
  });
});
