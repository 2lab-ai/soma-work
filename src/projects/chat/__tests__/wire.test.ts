/** Who lets a post in, and which ends of tasks a project's chat hears of. Over a real vault and the real approvals. */

import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { offeredNewTaskModels } from '../../../conversation/new-task-provider';
import { InstructionApprovals, setInstructionApprovals } from '../../../instruction-approval';
import { openTestVault, type TestVault } from '../../../test-utils/project-vault';
import { userSettingsStore } from '../../../user-settings-store';
import type { Project } from '../../vault';
import { setProjectChats } from '../active';
import type { ProjectChats } from '../service';
import type { ChatPost } from '../store';
import { leaveFor, modelOf, tellProjectChat } from '../wire';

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

  it('a cut turn that is stopped before it goes on ends as itself; an older end nobody heard of stays to be told', () => {
    const { vault } = test;
    vault.openTurn('t1', { at: 5 });
    vault.closeTurn(5);
    vault.openTurn('t1', { at: 7 });
    vault.settleOpenTurns(); // the next start
    tellProjectChat({ taskId: 't1' }, { outcome: 'cancelled', reason: 'user-stop' });
    expect(taskNews.mock.calls.map(([, event, since]) => [event.id, event.kind, since])).toEqual([
      ['t1:7', 'stopped', 7],
    ]);
    expect(vault.recordOf('t1')?.unheard).toBe(5);
    // A newer turn that ended is the one a later stop is about.
    vault.openTurn('t1', { at: 9 });
    vault.closeTurn(9);
    tellProjectChat({ taskId: 't1' }, { outcome: 'cancelled', reason: 'user-stop' });
    expect(taskNews.mock.calls[1][1].id).toBe('t1:9');
    expect(vault.recordOf('t1')?.unheard).toBeUndefined();
  });

  it('is silent when nothing ended, when it asks (its card says so), and for an ordinary task', () => {
    tellProjectChat({ taskId: 't1' }, undefined);
    tellProjectChat({ taskId: 't1' }, { outcome: 'waiting' });
    tellProjectChat({ taskId: 'ordinary' }, { outcome: 'completed' });
    expect(taskNews).not.toHaveBeenCalled();
  });
});
