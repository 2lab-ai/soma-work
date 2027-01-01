/** Who lets a post in, and which ends of tasks a project's chat hears of. Over a real vault and the real approvals. */

import * as path from 'node:path';
import { setStreamExecutorProviders } from '@soma/slack/pipeline/stream-executor';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  setDashboardGoalDecisionHandler,
  setDashboardPermissionAnswerHandler,
  setDashboardSessionAccessor,
  setDashboardTaskPlanHandler,
} from '../../../conversation/dashboard';
import { offeredNewTaskModels } from '../../../conversation/new-task-provider';
import { InstructionApprovals, setInstructionApprovals } from '../../../instruction-approval';
import { openTestVault, type TestVault } from '../../../test-utils/project-vault';
import { userSettingsStore } from '../../../user-settings-store';
import { setActiveUserTaskQueue } from '../../../user-task-queue/active';
import type { Project } from '../../vault';
import { setProjectChats } from '../active';
import type { ProjectChats } from '../service';
import type { ChatPost } from '../store';
import { hears, leaveFor, modelOf, outOfLine, press, tellProjectChat } from '../wire';

const OWNER = 'U0OWNER1';
const GUEST = 'U0GUEST1';

let test: TestVault;
let project: Project;
let approvals: InstructionApprovals;
let now: number;
const release = vi.fn(async () => {});
const react = vi.fn(async () => {});
const postOwnerDm = vi.fn(async (_owner: string, _message: { text: string }) => ({ channel: 'D1', ts: '1' }));

const post = (id: string, over: Partial<ChatPost> = {}): ChatPost => ({
  id,
  at: 5,
  by: 'person',
  text: 'paint the rocket',
  userId: GUEST,
  state: 'held',
  ...over,
});
const tick = () => new Promise((resolve) => setImmediate(resolve));

beforeEach(() => {
  for (const mock of [release, react, postOwnerDm]) mock.mockClear();
  test = openTestVault();
  project = test.project(OWNER);
  now = 1_000;
  approvals = new InstructionApprovals({
    storeFile: path.join(test.dir, 'instruction-approvals.json'),
    getSession: () => undefined,
    saveSessions: () => {},
    isTrusted: () => false,
    trust: () => {},
    postOwnerDm,
    updateDm: async () => {},
    react,
    release,
    broadcast: () => {},
    now: () => now,
  });
  setInstructionApprovals(approvals);
});
afterEach(() => {
  setInstructionApprovals(undefined);
  setProjectChats(undefined);
  test.close();
});

describe('a yes said in the chat (O26)', () => {
  const thread = { channel: 'C1', threadTs: '1' };
  const yes = { userId: OWNER, quote: 'go ahead', stands: () => true };
  afterEach(() => {
    setStreamExecutorProviders({ appendWorkLog: () => {} });
    setDashboardSessionAccessor(() => new Map());
    setDashboardPermissionAnswerHandler(null);
    setDashboardGoalDecisionHandler(null);
    setDashboardTaskPlanHandler(null);
  });

  it('is answered where a press on the card is, as that person, and never as an admin', async () => {
    const permission = vi.fn(async () => ({ ok: true as const, pending: {} as never, disabledRuleIds: [] }));
    const goal = vi.fn(() => ({ ok: true as const, decision: 'continue' as const }));
    const plan = vi.fn(async () => ({ status: 200, body: {} }));
    setDashboardPermissionAnswerHandler(permission);
    setDashboardGoalDecisionHandler(goal);
    setDashboardTaskPlanHandler(plan);
    expect(await press.allow('k', 'p1', thread, yes)).toBeUndefined();
    const session = { conversationId: 'c1', channelId: 'C1', ownerId: OWNER, activityState: 'idle' };
    setDashboardSessionAccessor(() => new Map([['k', session]]) as never);
    const logged: string[] = [];
    setStreamExecutorProviders({
      appendWorkLog: (id, { text, chatQuote }) => void logged.push(`${id} ${text} “${chatQuote}”`),
    });
    expect(await press.goOn('k', { goalId: 'g1', decisionId: 'd1' }, yes)).toBeUndefined();
    expect(await press.startPlan('k', 2, yes)).toBeUndefined();
    // In whose words it was given stays with the task; for a call the one place that answers prompts sees to it.
    expect(logged).toEqual([
      expect.stringMatching(/^c1 .*목표.*“go ahead”$/),
      expect.stringMatching(/^c1 .*계획.*“go ahead”$/),
    ]);
    expect(permission).toHaveBeenCalledWith({
      approvalId: 'p1',
      actor: OWNER,
      decision: 'approve',
      thread,
      said: 'go ahead',
      stands: yes.stands,
    });
    expect(goal).toHaveBeenCalledWith('k', { goalId: 'g1', decisionId: 'd1', decision: 'continue' }, OWNER);
    // It may be taken back while the plan is on its way into the thread.
    expect(plan).toHaveBeenCalledWith({
      sessionKey: 'k',
      decision: 'start',
      revision: 2,
      actorUserId: OWNER,
      stands: yes.stands,
    });
  });

  it('says why it was not taken', async () => {
    expect(await press.allow('k', 'p1', thread, yes)).toContain('cannot be answered');
    setDashboardPermissionAnswerHandler(async () => ({ ok: false, reason: 'not_requester' }));
    expect(await press.allow('k', 'p1', thread, yes)).toContain('asked of');
    setDashboardGoalDecisionHandler(() => ({ ok: false, reason: 'not_owner' }));
    expect(await press.goOn('k', { goalId: 'g1', decisionId: 'd1' }, { ...yes, userId: GUEST })).toContain(
      'who set the goal',
    );
    setDashboardTaskPlanHandler(async () => ({ status: 409, body: { error: 'another plan' } }));
    expect(await press.startPlan('k', 2, yes)).toBe('another plan');
  });
});

describe('an approval that waits in its person’s line', () => {
  afterEach(() => setActiveUserTaskQueue(undefined));

  it('is taken out of it by its number, while nobody has started it', () => {
    const entry = (id: string, state: string, dashboardClientRef: string) => ({
      ...{ id, state, sessionKey: 'k', userId: OWNER, message: { dashboardClientRef } },
    });
    const entries = [entry('e1', 'admitted', 'o-1'), entry('e2', 'waiting', 'o-2')];
    const cancel = vi.fn(() => ({ ok: true }));
    expect(outOfLine('k', 'o-2')).toBe(false);
    setActiveUserTaskQueue({ queue: { snapshot: () => ({ entries }), cancel } } as never);
    expect([outOfLine('k', 'o-1'), outOfLine('other', 'o-2'), outOfLine('k', 'o-2')]).toEqual([false, false, true]);
    expect(cancel.mock.calls).toEqual([['e2', OWNER]]);
  });
});

describe('what the chat thinks with (O19)', () => {
  it('its own model and effort, whatever its tasks start with; else those of whoever asks', () => {
    const mine = userSettingsStore.getUserDefaultModel(OWNER);
    const other = offeredNewTaskModels(OWNER).find(({ model }) => model !== mine);
    if (!other) throw new Error('one model only: nothing to choose');
    const set = (fields: Partial<Project>) => modelOf({ ...project, ...fields }, OWNER);
    expect(set({})).toEqual({ model: mine, effort: 'medium' });
    // What a task starts with is nothing to the chat.
    expect(set({ model: other.nickname, effort: 'high' })).toEqual({ model: mine, effort: 'medium' });
    expect(set({ chatModel: other.nickname, chatEffort: 'low' })).toEqual({ model: other.model, effort: 'low' });
    // One that is not offered any more, or an effort it does not know: the chat still answers.
    expect(set({ chatModel: 'gone', chatEffort: 'gone' })).toEqual({ model: mine, effort: 'medium' });
  });
});

describe('who gets a DM for what waits', () => {
  it('everyone who did not switch DMs off', () => {
    expect(hears(OWNER)).toBe(true);
    userSettingsStore.patchNotification(OWNER, { slackDm: true });
    expect(hears(OWNER)).toBe(true);
    userSettingsStore.patchNotification(OWNER, { slackDm: false });
    expect(hears(OWNER)).toBe(false);
    userSettingsStore.patchNotification(OWNER, { slackDm: undefined });
  });
});

describe('leaveFor', () => {
  const answer = async (id: string, decision: 'approve' | 'approve_project' | 'deny') => {
    const [ask] = approvals.pendingForProject(project.id);
    await approvals.answer({ requestId: ask.requestId, decision, actor: OWNER, surface: 'dashboard' });
    return leaveFor(project, post(id));
  };

  it('asks the project’s owner once, however often it is looked at, and touches no thread', async () => {
    expect(leaveFor(project, post('u-1'))).toBeUndefined();
    expect(leaveFor(project, post('u-1'))).toBeUndefined();
    await tick();
    expect(postOwnerDm).toHaveBeenCalledTimes(1);
    expect(postOwnerDm.mock.calls[0][0]).toBe(OWNER);
    expect(approvals.pendingForProject(project.id)).toMatchObject([{ count: 1, preview: 'paint the rocket' }]);
    // A second post of the same person joins the question.
    leaveFor(project, post('u-2', { text: 'and wash it' }));
    expect(approvals.pendingForProject(project.id)).toMatchObject([{ count: 2 }]);
    expect(react).not.toHaveBeenCalled();
  });

  it.each([
    ['approve', { by: OWNER }],
    ['approve_project', { by: OWNER }],
    ['deny', 'refused'],
  ] as const)('%s: as they said, for a bot that was not there to hear it too', async (decision, said) => {
    leaveFor(project, post('u-1'));
    await tick();
    expect(await answer('u-1', decision)).toEqual(said);
  });

  it('once lets in what was asked about, and asks again for the next words', async () => {
    leaveFor(project, post('u-1'));
    await tick();
    await answer('u-1', 'approve');
    expect(leaveFor(project, post('u-2'))).toBeUndefined();
    expect(approvals.pendingForProject(project.id)).toHaveLength(1);
  });

  it('a no stays one, also when the person is let into the whole project later', async () => {
    leaveFor(project, post('u-1'));
    await tick();
    await answer('u-1', 'deny');
    test.vault.allow(project.id, { userId: GUEST, by: OWNER });
    project = test.vault.get(project.id) as Project;
    expect(leaveFor(project, post('u-1'))).toBe('refused');
    expect(leaveFor(project, post('u-2'))).toEqual({ by: OWNER });
  });

  it('nobody answered in time: a no', async () => {
    leaveFor(project, post('u-1'));
    now += 25 * 60 * 60 * 1000;
    expect(leaveFor(project, post('u-1'))).toBe('refused');
  });
});

describe('tellProjectChat', () => {
  const taskNews = vi.fn();
  beforeEach(() => {
    taskNews.mockClear();
    setProjectChats({ taskNews } as unknown as ProjectChats);
    test.join(project, 't1');
  });

  it('says how a project’s task ended, and why when it failed', () => {
    tellProjectChat({ taskId: 't1' }, { outcome: 'completed' });
    tellProjectChat(
      { taskId: 't1', lastTurnError: { text: 'no credit' } as never },
      { outcome: 'failed', reason: 'x' },
    );
    tellProjectChat({ taskId: 't1' }, { outcome: 'cancelled', reason: 'user-stop' });
    expect(taskNews.mock.calls.map(([id, event]) => [id, event.kind, event.detail])).toEqual([
      [project.id, 'done', undefined],
      [project.id, 'failed', 'no credit'],
      [project.id, 'stopped', 'user-stop'],
    ]);
  });

  it('a turn that ran for another project is not told here; the next one is, also when it ends before it is built', () => {
    const session = { taskId: 't1', turnOfProject: 'another' } as Parameters<typeof tellProjectChat>[0];
    tellProjectChat(session, { outcome: 'completed' });
    expect(taskNews).not.toHaveBeenCalled();
    expect(session.endedInProject).toBe('another');
    tellProjectChat(session, { outcome: 'failed', reason: 'llmux is down' });
    expect(taskNews.mock.calls.map(([, event]) => event.kind)).toEqual(['failed']);
  });

  it('names an end by the turn that ended, so that the same one is known after a restart; then the record forgets it', () => {
    const { vault } = test;
    const heard = () => taskNews.mock.calls.map(([, event]) => event.id);
    vault.openTurn('t1', { at: 5 });
    vault.closeTurn(5);
    expect(vault.recordOf('t1')?.unheard).toBe(5);
    tellProjectChat({ taskId: 't1' }, { outcome: 'completed' });
    expect(vault.recordOf('t1')?.unheard).toBeUndefined();
    // The bot goes down in the next turn: the next start finds the very same one.
    vault.openTurn('t1', { at: 7 });
    tellProjectChat({ taskId: 't1' }, { outcome: 'interrupted', reason: 'shutdown' });
    expect(heard()).toEqual(['t1:5', 't1:7']);
    expect(vault.settleOpenTurns().get('t1')?.since).toBe(7);
    // A question is seen on its card; the turn that asked it is no news of its own.
    vault.openTurn('t1', { at: 9 });
    vault.closeTurn(9);
    tellProjectChat({ taskId: 't1' }, { outcome: 'waiting' });
    expect([heard().length, vault.recordOf('t1')?.unheard]).toEqual([2, undefined]);
  });

  it('is silent when nothing ended, when it asks (its card says so), and for an ordinary task', () => {
    tellProjectChat({ taskId: 't1' }, undefined);
    tellProjectChat({ taskId: 't1' }, { outcome: 'waiting' });
    tellProjectChat({ taskId: 'ordinary' }, { outcome: 'completed' });
    expect(taskNews).not.toHaveBeenCalled();
  });
});
