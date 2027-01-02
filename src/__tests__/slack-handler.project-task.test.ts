/**
 * A project's task takes the words of its project's owner and of those they let in, and asks them about anyone else's;
 * it runs no turn while its project may not have one, and stops with its project. The real `SlackHandler` over a real vault, with its leaves faked as in slack-handler.person-stop.test.ts.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { projectFile } from '@soma/process-shared/projects/memory.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../slack/autoskill-fire', () => ({ buildAutoskillFire: vi.fn(() => null) }));

import type { FollowupQueueSnapshot } from '@soma/slack/followup-queue';
import { resetAdminUsersCache } from '../admin-utils';
import { instructionProgressOf, resetInstructionProgressForTests } from '../conversation/instruction-progress';
import * as turnsLeft from '../conversation/turns-left';
import { InstructionApprovals } from '../instruction-approval';
import { getMetricsEmitter } from '../metrics/event-emitter';
import { setProjectChats } from '../projects/chat/active';
import { archiveProject, setTaskSessions } from '../projects/lifecycle';
import { putIntoProject } from '../projects/task';
import { projectMembershipOf, projectRefusal } from '../projects/turn';
import { type Project, ProjectVault, setProjectVault } from '../projects/vault';
import { SlackHandler } from '../slack-handler';
import { openTestVault, type TestVault } from '../test-utils/project-vault';
import { userSettingsStore } from '../user-settings-store';
import { setActiveWorkQueueHost, type WorkQueueHost } from '../work-queue/host';

const OWNER = 'U0PROJOWN1';
const OTHER = 'U0PROJOTH2';
const ADMIN = 'U0PROJADM3';
const CHANNEL = 'C0PROJTASK';
const THREAD_TS = '900.001';
const KEY = `${CHANNEL}:${THREAD_TS}`;
const TASK = 'task_a';

const message = (over: Record<string, any> = {}): any => ({
  user: OWNER,
  channel: CHANNEL,
  team: 'T1',
  ts: '900.010',
  thread_ts: THREAD_TS,
  text: 'Go on with the notes',
  ...over,
});
const tick = () => new Promise((resolve) => setImmediate(resolve));

describe('SlackHandler — a project’s task', () => {
  let vault: TestVault;
  let project: Project;
  let dir: string;
  let handler: SlackHandler;
  let inner: any;
  let initializerDeps: any;
  let session: any;
  let approvals: InstructionApprovals;
  let turn: ReturnType<typeof vi.fn>;
  let steerTurn: ReturnType<typeof vi.fn>;
  const say = vi.fn().mockResolvedValue({ ts: 'say' });
  const release = vi.fn(async (_request: unknown, _held: unknown) => {});
  const postOwnerDm = vi.fn(async (_owner: string, _message: unknown) => ({ channel: 'D1', ts: '1.1' }));
  const postThreadNotice = vi.fn(async (_at: unknown, _text: string) => {});

  beforeEach(() => {
    for (const mock of [release, postOwnerDm, postThreadNotice]) mock.mockClear();
    vi.stubEnv('ADMIN_USERS', ADMIN);
    resetAdminUsersCache();
    vi.spyOn(getMetricsEmitter(), 'emitFollowupQueue').mockResolvedValue(undefined);
    vi.spyOn(userSettingsStore, 'getUserAutoGoalEnabled').mockReturnValue(false);
    vi.spyOn(userSettingsStore, 'getUserGoalMaxContinuations').mockReturnValue(10);
    vi.spyOn(userSettingsStore, 'isUserAccepted').mockReturnValue(true);

    vault = openTestVault();
    project = vault.project(OWNER);
    vault.join(project, TASK, { sessionKey: KEY });
    session = {
      ownerId: OWNER,
      taskId: TASK,
      channelId: CHANNEL,
      threadTs: THREAD_TS,
      threadRootTs: THREAD_TS,
      sessionId: 'sess-1',
      activityState: 'idle',
      lastActivity: new Date(),
    };
    steerTurn = vi.fn().mockReturnValue(true);
    const claudeHandler = {
      getSessionKey: vi.fn().mockReturnValue(KEY),
      getSession: vi.fn(() => session),
      getSessionByKey: vi.fn((key: string) => (key === KEY ? session : undefined)),
      getSessionRegistry: vi.fn(() => ({ getActivityStateByKey: () => session.activityState })),
      setActivityStateByKey: vi.fn((_key: string, state: string) => {
        session.activityState = state;
      }),
      saveSessions: vi.fn(),
      canInterrupt: vi.fn().mockReturnValue(true),
      broadcastSessionUpdate: vi.fn(),
      steerTurn,
    };
    const store = { load: () => undefined, save: (_: FollowupQueueSnapshot) => {}, recoveryWarning: undefined };
    handler = new SlackHandler({ client: {}, assistant: vi.fn() } as any, claudeHandler as any, {} as any, {
      followupQueueStore: store,
    });
    inner = handler as any;
    inner.slackApi = {
      addReaction: vi.fn().mockResolvedValue(undefined),
      removeReaction: vi.fn().mockResolvedValue(undefined),
      postMessage: vi.fn().mockResolvedValue({ ts: 'm' }),
      postSystemMessage: vi.fn().mockResolvedValue({ ts: 'm' }),
      deleteMessage: vi.fn().mockResolvedValue(undefined),
      postEphemeral: vi.fn().mockResolvedValue({ ts: 'eph' }),
      getUserName: vi.fn().mockResolvedValue('Someone'),
    };
    inner.assistantStatusManager = {
      bumpEpoch: vi.fn().mockReturnValue(1),
      setStatus: vi.fn().mockResolvedValue(undefined),
      clearStatus: vi.fn().mockResolvedValue(undefined),
    };
    inner.inputProcessor = {
      processFiles: vi.fn().mockResolvedValue({ files: [], shouldContinue: true }),
      routeCommand: vi.fn().mockResolvedValue({ handled: false }),
    };
    inner.messageValidator = {
      validateWorkingDirectory: vi.fn().mockReturnValue({ valid: true, workingDirectory: '/tmp/work' }),
    };
    initializerDeps = inner.sessionInitializer.deps;
    inner.sessionInitializer = {
      validateWorkingDirectory: vi.fn().mockResolvedValue({ valid: true, workingDirectory: '/tmp/work' }),
      initialize: vi.fn(async () => ({
        session,
        sessionKey: KEY,
        isNewSession: false,
        userName: 'Someone',
        workingDirectory: '/tmp/work',
        abortController: new AbortController(),
        halted: false,
      })),
    };
    inner.threadPanel = {
      create: vi.fn().mockResolvedValue(undefined),
      updatePanel: vi.fn().mockResolvedValue(undefined),
      clearChoice: vi.fn().mockResolvedValue(undefined),
    };
    turn = vi.fn().mockResolvedValue({ hasPendingChoice: false });
    inner.createAgentSession = vi.fn(() => ({
      startWithContinuation: turn,
      getLastTurnSucceeded: () => true,
      getRetryAfterMs: () => undefined,
    }));

    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sh-project-'));
    approvals = new InstructionApprovals({
      storeFile: path.join(dir, 'instruction-approvals.json'),
      getSession: (key) => (key === KEY ? session : undefined),
      saveSessions: vi.fn(),
      isTrusted: () => false,
      trust: vi.fn(),
      release,
      postOwnerDm,
      postThreadNotice,
    });
    handler.setInstructionApprovals(approvals);
  });
  afterEach(() => {
    setTaskSessions(undefined);
    vault.close();
    fs.rmSync(dir, { recursive: true, force: true });
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    resetAdminUsersCache();
  });

  const told = () => inner.slackApi.postSystemMessage.mock.calls.map((call: any[]) => call[1]);
  const queued = () => inner.getFollowupQueue().list(KEY);
  /** A turn that holds the session until `finish`. */
  function heldTurn() {
    const held = { finish: () => {}, signal: undefined as AbortSignal | undefined };
    turn.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          const controller = new AbortController();
          held.signal = controller.signal;
          inner.requestCoordinator.setController(KEY, controller);
          held.finish = () => {
            inner.requestCoordinator.removeController(KEY, controller);
            resolve({ hasPendingChoice: false });
          };
        }),
    );
    return held;
  }
  async function startTurn() {
    const held = heldTurn();
    const running = handler.handleMessage(message({ ts: '900.011' }), say);
    await vi.waitFor(() => expect(turn).toHaveBeenCalledTimes(1));
    return { ...held, held, end: () => (held.finish(), running) };
  }

  it('runs its owner’s message, and says nothing of a project', async () => {
    await handler.handleMessage(message(), say);
    expect(turn).toHaveBeenCalledTimes(1);
    expect(told()).toEqual([]);
  });

  describe('what a message was written to is asked again when it is taken', () => {
    const asked = (turnId: string) => ({ pendingChoice: { turnId, createdAt: 1 } });

    it('the same task and the same question: it goes in', async () => {
      session.actionPanel = asked('turn-1');
      await handler.handleMessage(message({ meantFor: { task: TASK, question: 'turn-1:1' } }), say);
      expect(turn).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['another task has the thread', { task: 'task_b' }],
      ['another question is asked', { question: 'turn-0:1' }],
      ['the answer it goes on from is not the last', { after: 'turn-9' }],
      ['its question was answered', { question: 'turn-5:' }],
    ])('%s: it does not, and the thread says so', async (_name, meantFor) => {
      resetInstructionProgressForTests();
      // The turn that asked keeps its number after the answer.
      session.actionPanel =
        'question' in meantFor && meantFor.question === 'turn-5:' ? { questionTurnId: 'turn-5' } : asked('turn-1');
      await handler.handleMessage(message({ meantFor, dashboardClientRef: 'pj-0a1b2c' }), say);
      expect(turn).not.toHaveBeenCalled();
      expect(told()).toEqual([expect.stringContaining('전하지 않았습니다')]);
      expect(instructionProgressOf(KEY)).toMatchObject({ stage: 'refused' });
    });

    it('also into a turn that runs', async () => {
      const { end } = await startTurn();
      await handler.handleMessage(message({ ts: '900.012', meantFor: { task: 'task_b' } }), say);
      // Nor a next step: what runs there is newer than the answer that offered it.
      vi.spyOn(turnsLeft, 'isLastSaid').mockResolvedValue(true);
      await handler.handleMessage(message({ ts: '900.013', meantFor: { task: TASK, after: 'turn-1' } }), say);
      expect([steerTurn.mock.calls.length, queued().length]).toEqual([0, 0]);
      await end();
      expect(turn).toHaveBeenCalledTimes(1);
    });
  });

  it('a stop from the page is done once: sent again under its number it stops nothing that has started since', async () => {
    resetInstructionProgressForTests();
    await handler.handleMessage(message({ text: '!', dashboardClientRef: 'pj-0a1b2d' }), say);
    expect(instructionProgressOf(KEY)).toMatchObject({ ref: 'pj-0a1b2d', stage: 'answered' });
    expect(session.answeredSends).toEqual([expect.objectContaining({ ref: 'pj-0a1b2d' })]);
  });

  describe('an answer that was held for the owner’s word', () => {
    const open = () => ({
      waitingForChoice: true,
      pendingQuestion: { type: 'user_choice', question: 'Which?' },
      pendingChoice: { kind: 'single', turnId: 'turn-1', createdAt: 1 },
    });
    const answer = (text: string, ts: string) => message({ ts, text, meantFor: { question: 'turn-1:1' } });

    it('is the answer whatever it says, and the first one let in is the one', async () => {
      session.actionPanel = open();
      const held = heldTurn();
      const both = ['help', '2'].map((text, n) => handler.handleMessage(answer(text, `900.02${n}`), say));
      await vi.waitFor(() => expect(turn).toHaveBeenCalledTimes(1));
      expect(turn.mock.calls[0][0]).toContain('help');
      expect(inner.inputProcessor.routeCommand).not.toHaveBeenCalled();
      expect(session.actionPanel.pendingQuestion).toBeUndefined();
      expect(told()).toEqual([expect.stringContaining('전하지 않았습니다')]);
      expect([steerTurn.mock.calls.length, queued().length]).toEqual([0, 0]);
      held.finish();
      await Promise.all(both);
      expect(turn).toHaveBeenCalledTimes(1);
    });

    it('that nothing kept leaves its question open', async () => {
      session.actionPanel = open();
      vi.spyOn(inner.followupDispatcher, 'runInitial').mockReturnValue({ status: 'failed', detail: 'disk' });
      await expect(handler.handleMessage(answer('1', '900.021'), say)).rejects.toThrow();
      expect(session.actionPanel).toMatchObject({ waitingForChoice: true, pendingQuestion: { question: 'Which?' } });
    });

    it.each([
      ['the thread is halted', () => vi.spyOn(inner, 'applySafeguardGate').mockResolvedValue({ result: 'safe' })],
      [
        'its directory is another one by now',
        () => vi.spyOn(inner, 'resolveDispatchWorkingDirectory').mockReturnValue({ ok: false, reason: 'it is gone' }),
      ],
    ])('is refused before any turn (%s): its question is open again', async (_name, refuse) => {
      session.actionPanel = open();
      refuse();
      await handler.handleMessage(answer('1', '900.022'), say);
      expect(turn).not.toHaveBeenCalled();
      expect(session.actionPanel).toMatchObject({ waitingForChoice: true, pendingQuestion: { question: 'Which?' } });
    });

    it('that the model never had, because its turn broke before that, is asked for again', async () => {
      session.actionPanel = open();
      turn.mockRejectedValueOnce(new Error('the model is away'));
      await handler.handleMessage(answer('1', '900.024'), say).catch(() => undefined);
      expect(session.actionPanel).toMatchObject({ waitingForChoice: true, pendingQuestion: { question: 'Which?' } });
    });

    it('that a person stopped before the model had it is asked for again', async () => {
      session.actionPanel = open();
      const held = heldTurn();
      const sent = handler.handleMessage(answer('1', '900.026'), say);
      await vi.waitFor(() => expect(turn).toHaveBeenCalledTimes(1));
      inner.classifyTurnOutcome = () => ({ result: 'interrupted', reason: 'user-stop' });
      held.finish();
      await sent;
      expect(session.actionPanel).toMatchObject({ waitingForChoice: true, pendingQuestion: { question: 'Which?' } });
    });

    it('is not asked for in a task that took the place of its own meanwhile', async () => {
      session.actionPanel = open();
      const later = { ...session, taskId: 'task_b', actionPanel: {} as Record<string, unknown> };
      vi.spyOn(inner, 'applySafeguardGate').mockImplementation(async () => {
        session = later;
        return { result: 'safe' };
      });
      await handler.handleMessage(answer('1', '900.025'), say);
      expect(later.actionPanel).toEqual({});
    });

    it('that its turn has had is over, however the turn ends', async () => {
      session.actionPanel = open();
      turn.mockImplementationOnce(async () => {
        const { turnEpoch } = inner.followupDispatcher.snapshot(KEY);
        inner.onFollowupTurnReachedModel({ sessionKey: KEY, turnEpoch });
        throw new Error('the model is away');
      });
      await handler.handleMessage(answer('1', '900.023'), say).catch(() => undefined);
      expect(turn).toHaveBeenCalledTimes(1);
      expect(session.actionPanel.pendingQuestion).toBeUndefined();
    });
  });

  it('a next step gives way to a question that was asked since, and is not put aside at a shutdown', async () => {
    vi.spyOn(turnsLeft, 'isLastSaid').mockResolvedValue(true);
    const step = () => message({ meantFor: { task: TASK, after: 'turn-1' } });
    session.actionPanel = { pendingQuestion: { type: 'user_choice', question: 'Which?' } };
    await handler.handleMessage(step(), say);
    expect([turn.mock.calls.length, told().length]).toEqual([0, 1]);
    session.actionPanel = undefined;
    inner.followupShutdownPreparing = true;
    await handler.handleMessage(step(), say);
    expect([queued().length, told().length]).toEqual([0, 2]);
    inner.followupShutdownPreparing = false;
  });

  it('a command that fails is not called answered', async () => {
    resetInstructionProgressForTests();
    inner.inputProcessor.routeCommand.mockResolvedValueOnce({ handled: true, error: 'Slack said no' });
    await handler.handleMessage(message({ text: 'help', dashboardClientRef: 'pj-0a1b2f' }), say).catch(() => {});
    expect(instructionProgressOf(KEY)).toMatchObject({ stage: 'not-delivered' });
    expect(session.answeredSends).toBeUndefined();
  });

  it('a command that takes a message whole leaves no word of a turn that never came', async () => {
    resetInstructionProgressForTests();
    inner.inputProcessor.routeCommand.mockResolvedValueOnce({ handled: true });
    await handler.handleMessage(message({ text: '/compact', dashboardClientRef: 'pj-0a1b2d' }), say);
    expect(turn).not.toHaveBeenCalled();
    expect(instructionProgressOf(KEY)).toMatchObject({ stage: 'answered' });
    // Kept with the session: sent again after a restart, it would run twice.
    expect(session.answeredSends).toEqual([{ ref: 'pj-0a1b2d', by: OWNER }]);
  });

  it('a skill that waits for its owner’s word is asked for: what asked for it did not fail', async () => {
    resetInstructionProgressForTests();
    inner.inputProcessor.routeCommand.mockResolvedValueOnce({ handled: true, awaitingPermission: true });
    await handler.handleMessage(message({ text: '$other:skill', dashboardClientRef: 'pj-0a1b2e' }), say);
    expect(instructionProgressOf(KEY)).toMatchObject({ stage: 'answered' });
  });

  it('messages let in together keep their order', async () => {
    const held = heldTurn();
    steerTurn.mockReturnValue(false);
    const both = [
      handler.handleMessage(message({ ts: '900.011', text: 'first', meantFor: { task: TASK } }), say),
      handler.handleMessage(message({ ts: '900.012', text: 'second' }), say),
    ];
    await vi.waitFor(() => expect(turn).toHaveBeenCalledTimes(1));
    expect(turn.mock.calls[0][0]).toContain('first');
    held.finish();
    await Promise.all(both);
    expect(turn.mock.calls[1][0]).toContain('second');
  });

  describe('what the disk knows of a turn that runs', () => {
    /** The record as the next process would read it. */
    const onDisk = () => new ProjectVault(vault.dir).recordOf(TASK);

    it('that it is open, with whose words, from its start to its end', async () => {
      const { end } = await startTurn();
      expect(onDisk()?.turn).toEqual({ at: expect.any(Number), by: OWNER, request: 'Go on with the notes' });
      await end();
      expect(onDisk()).not.toHaveProperty('turn');
    });

    it('a message from the thread’s line is a turn of its own', async () => {
      steerTurn.mockReturnValue(false);
      const first = await startTurn();
      const before = onDisk()?.turn;
      const second = heldTurn();
      await handler.handleMessage(message({ ts: '900.012', text: 'Then the date' }), say);
      expect(onDisk()?.turn).toEqual(before);
      const over = first.end();
      await vi.waitFor(() => expect(turn).toHaveBeenCalledTimes(2));
      expect(onDisk()?.turn).toMatchObject({ request: 'Then the date' });
      expect(onDisk()?.turn?.at).toBeGreaterThan(before?.at as number);
      second.finish();
      await over;
      expect(onDisk()).not.toHaveProperty('turn');
    });

    it('a turn the bot’s own stop cut stays open: the next start tells it like any other; a person’s stop ends it', async () => {
      const initialized = await inner.sessionInitializer.initialize();
      for (const [reason, open] of [
        ['shutdown', true],
        ['user-stop', false],
      ] as const) {
        const abortController = new AbortController();
        inner.sessionInitializer.initialize.mockResolvedValueOnce({ ...initialized, abortController });
        turn.mockClear();
        const { end } = await startTurn();
        abortController.abort(reason);
        await end();
        expect(!!onDisk()?.turn).toBe(open);
      }
    });

    it('a cut one is over once the next turn reaches the model, not before', async () => {
      vault.vault.openTurn(TASK, { at: 5, by: OWNER, request: 'Fix it' });
      vault.vault.settleOpenTurns();
      const { end } = await startTurn();
      expect(onDisk()?.cut).toMatchObject({ since: 5 });
      inner.onFollowupTurnReachedModel({ sessionKey: KEY });
      expect(onDisk()).not.toHaveProperty('cut');
      await end();
    });
  });

  describe('someone else’s words', () => {
    const NOT_ALLOWED = projectRefusal('not-allowed').text;
    const asked = () => approvals.pendingFor(KEY);
    const answer = (decision: 'approve' | 'approve_project' | 'deny') =>
      approvals.answer({ requestId: asked()[0].requestId, decision, actor: OWNER, surface: 'dashboard' });

    it('do not run: they wait for the project’s owner, who reads which project it is; the thread does not', async () => {
      await handler.handleMessage(message({ user: OTHER }), say);
      expect(turn).not.toHaveBeenCalled();
      expect(inner.inputProcessor.routeCommand).not.toHaveBeenCalled();
      expect(asked()).toEqual([
        expect.objectContaining({ ownerId: OWNER, requesterId: OTHER, project: true, count: 1 }),
      ]);
      expect(postOwnerDm).toHaveBeenCalledTimes(1);
      expect(postOwnerDm.mock.calls[0][0]).toBe(OWNER);
      expect(JSON.stringify(postOwnerDm.mock.calls[0][1])).toContain(project.name);
      expect(JSON.stringify([postThreadNotice.mock.calls, told()])).not.toContain(project.name);
    });

    it('in a guest’s own card the project’s owner is asked, not the card’s; the project’s owner speaks there', async () => {
      session.ownerId = OTHER;
      await handler.handleMessage(message({ user: OTHER }), say);
      expect(turn).not.toHaveBeenCalled();
      expect(asked()).toEqual([expect.objectContaining({ ownerId: OWNER, requesterId: OTHER })]);
      await handler.handleMessage(message({ ts: '900.011' }), say);
      expect(turn).toHaveBeenCalledTimes(1);
    });

    it('이 작업만: run as their sender in this task, now and later, and in no other', async () => {
      await handler.handleMessage(message({ user: OTHER }), say);
      const answered = answer('approve');
      if (!answered.ok) throw new Error(answered.reason);
      await answered.done;
      expect(release).toHaveBeenCalledTimes(1);
      expect(release.mock.calls[0][1]).toMatchObject({ text: 'Go on with the notes', event: { user: OTHER } });
      await handler.handleMessage(message({ user: OTHER, ts: '900.013' }), say);
      expect(turn).toHaveBeenCalledTimes(1);
      expect(asked()).toEqual([]);
      expect(vault.vault.mayInstruct(project, OTHER, TASK)).toBe(true);
      expect(vault.vault.mayInstruct(project, OTHER)).toBe(false);
    });

    it('계속 허용: in the whole project; 거절: not at all', async () => {
      await handler.handleMessage(message({ user: OTHER }), say);
      expect(answer('deny')).toMatchObject({ ok: true });
      expect(vault.vault.mayInstruct(project, OTHER, TASK)).toBe(false);
      await handler.handleMessage(message({ user: OTHER, ts: '900.013' }), say);
      expect(answer('approve_project')).toMatchObject({ ok: true });
      const now = vault.vault.get(project.id) as Project;
      expect(vault.vault.mayInstruct(now, OTHER)).toBe(true);
      expect(turn).not.toHaveBeenCalled();
    });

    it('no answer of a session’s is taken for a project, and only its owner’s, or an admin’s in 관리자 모드', async () => {
      await handler.handleMessage(message({ user: OTHER }), say);
      const { requestId } = asked()[0];
      for (const decision of ['approve_session', 'approve_always'] as const) {
        expect(approvals.answer({ requestId, decision, actor: OWNER, surface: 'dashboard' })).toMatchObject({
          ok: false,
          reason: 'invalid',
        });
      }
      for (const userId of [OTHER, ADMIN]) {
        expect(approvals.answer({ requestId, decision: 'approve', actor: userId, surface: 'dashboard' })).toMatchObject(
          { reason: 'not_owner' },
        );
      }
      expect(
        approvals.answer({ requestId, decision: 'approve', actor: ADMIN, surface: 'dashboard', adminMode: true }),
      ).toMatchObject({
        ok: true,
      });
    });

    it('a permission given to the session, or an admin’s mode that put them on no list, is none here', async () => {
      session.approvedInstructors = [OTHER];
      await handler.handleMessage(message({ user: OTHER, ts: '900.014' }), say);
      await handler.handleMessage(
        message({ user: ADMIN, ts: '900.013', routeContext: { adminModeInstruction: true } }),
        say,
      );
      expect(turn).not.toHaveBeenCalled();
      expect(asked()).toHaveLength(2);
    });

    it('wait for the next turn while another’s runs, in the order they came', async () => {
      vault.vault.allow(project.id, { userId: OTHER, by: OWNER });
      inner.claudeHandler.liveTurnSpeaker = vi.fn(() => OWNER);
      inner.claudeHandler.requestHoldRelease = vi.fn();
      const { end } = await startTurn();
      await handler.handleMessage(message({ user: OTHER, ts: '900.012' }), say);
      await handler.handleMessage(message({ ts: '900.013', text: 'And the date' }), say);
      expect(steerTurn).not.toHaveBeenCalled();
      expect(queued().map((item: any) => item.message.ts)).toEqual(['900.012', '900.013']);
      await end();
    });

    it('nobody is asked about a project that runs nothing now', async () => {
      vault.vault.setArchived(project.id, true);
      await handler.handleMessage(message({ user: OTHER }), say);
      expect(asked()).toEqual([]);
      expect(told()).toEqual([projectRefusal('archived').text]);
    });

    it('taken back while their message waited in line: it stays there, with the reason', async () => {
      vault.vault.allow(project.id, { userId: OTHER, by: OWNER });
      steerTurn.mockReturnValue(false);
      const { end } = await startTurn();
      await handler.handleMessage(message({ user: OTHER, ts: '900.012' }), say);
      vault.vault.disallow(project.id, OTHER);
      await end();
      await tick();
      expect(turn).toHaveBeenCalledTimes(1);
      expect(queued()).toEqual([expect.objectContaining({ state: 'queued', stateReason: NOT_ALLOWED })]);
    });

    it('a message queued before the task was put into the project stays queued, with the reason', async () => {
      session.taskId = 'task_plain';
      session.approvedInstructors = [OTHER];
      steerTurn.mockReturnValue(false);
      const { end } = await startTurn();
      await handler.handleMessage(message({ user: OTHER, ts: '900.015' }), say);
      expect(queued()).toHaveLength(1);
      expect(putIntoProject(session, KEY, project.id, OWNER)).toEqual({ ok: true });
      await end();
      await tick();
      expect(turn).toHaveBeenCalledTimes(1);
      expect(queued()).toEqual([expect.objectContaining({ state: 'queued', stateReason: NOT_ALLOWED })]);
    });
  });

  it('its owner’s message is steered into a running turn as before', async () => {
    const { end } = await startTurn();
    await handler.handleMessage(message({ ts: '900.016', text: 'And the date' }), say);
    expect(steerTurn).toHaveBeenCalledTimes(1);
    expect(steerTurn.mock.calls[0][1]).toMatchObject({ text: expect.stringContaining('And the date') });
    await end();
  });

  describe('a turn its project may not have', () => {
    const cases: [string, () => void, string][] = [
      ['archived', () => void vault.vault.setArchived(project.id, true), projectRefusal('archived').text],
      ['deleted', () => void vault.vault.delete(project.id), projectRefusal('deleted').text],
      [
        'unreadable',
        () => {
          const file = projectFile(vault.dir, project.id);
          for (const at of [file, `${file}.bak`]) fs.writeFileSync(at, 'cut off');
          setProjectVault(new ProjectVault(vault.dir));
        },
        projectRefusal('unreadable').text,
      ],
      ['a vault that cannot be listed', () => vault.breakVault(), projectRefusal('unreadable').text],
      [
        'on a node',
        () => {
          session.nodePlacement = { nodeId: 'node_a', workDir: '/work/a' };
        },
        projectRefusal('on-node').text,
      ],
      [
        'no sandbox',
        () => void vi.stubEnv('SOMA_SANDBOX_ALLOW_UNAVAILABLE', 'true'),
        '⛔ 이 호스트는 샌드박스 없이도 명령을 실행하도록 설정되어 있어 프로젝트 작업을 실행하지 않습니다. 관리자에게 `SOMA_SANDBOX_ALLOW_UNAVAILABLE` 설정 확인을 요청해 주세요.',
      ],
    ];

    it.each(cases)('%s: nothing starts, and the thread reads why, once', async (_name, close, sentence) => {
      close();
      session.activityState = 'working';
      await handler.handleMessage(message(), say);
      expect(turn).not.toHaveBeenCalled();
      expect(inner.sessionInitializer.initialize).not.toHaveBeenCalled();
      expect(told()).toEqual([sentence]);
      // A button marks the card working before it sends; nothing works now.
      expect(session.activityState).toBe('idle');
    });

    it('an admin who has the sandbox off is no such case: the turn runs', async () => {
      vi.stubEnv('ADMIN_USERS', `${ADMIN},${OWNER}`);
      resetAdminUsersCache();
      vi.stubEnv('SOMA_SANDBOX_OFF_ALLOWED', 'true');
      vi.spyOn(userSettingsStore, 'getUserSandboxDisabled').mockReturnValue(true);
      await handler.handleMessage(message(), say);
      expect(turn).toHaveBeenCalledTimes(1);
      expect(told()).toEqual([]);
    });

    it('a command in its thread still answers, and nothing else is said', async () => {
      vault.vault.setArchived(project.id, true);
      inner.inputProcessor.routeCommand.mockResolvedValue({ handled: true });
      await handler.handleMessage(message({ text: 'sandbox on' }), say);
      expect(inner.inputProcessor.routeCommand).toHaveBeenCalledTimes(1);
      expect(told()).toEqual([]);
      expect(turn).not.toHaveBeenCalled();
    });

    it.each([
      ['a goal’s next step', { synthetic: true, routeContext: { goalContinuation: true } }],
      ['the host’s own news', { routeContext: { hostTurn: true, verbatimPrompt: true } }],
    ])('%s is dropped without a word: nobody wrote it', async (_name, over) => {
      vault.vault.setArchived(project.id, true);
      await handler.handleMessage(message(over), say);
      expect(turn).not.toHaveBeenCalled();
      expect(told()).toEqual([]);
    });

    it('a follow-up its owner had queued waits with the reason, and runs once the project is back', async () => {
      steerTurn.mockReturnValue(false);
      const { end } = await startTurn();
      await handler.handleMessage(message({ ts: '900.017', text: 'Then the summary' }), say);
      vault.vault.setArchived(project.id, true);
      await end();
      await tick();
      expect(turn).toHaveBeenCalledTimes(1);
      const [item] = queued();
      expect(item).toMatchObject({ state: 'queued', stateReason: projectRefusal('archived').text });

      vault.vault.setArchived(project.id, false);
      expect(inner.authorizeFollowupDispatch(KEY, item.message, item.context)).toEqual({ allowed: true });
    });
  });

  it('an ordinary task of the same thread asks its project nothing', async () => {
    session.taskId = 'task_plain';
    vault.vault.setArchived(project.id, true);
    await handler.handleMessage(message(), say);
    expect(turn).toHaveBeenCalledTimes(1);
    await handler.handleMessage(message({ user: OTHER, ts: '900.018' }), say);
    expect(approvals.pendingFor(KEY)).toHaveLength(1);
    expect(projectMembershipOf('task_plain')).toBeUndefined();
  });

  describe('an order of the project’s chat', () => {
    it('of someone its owner let in for these words starts a new task without asking again', async () => {
      const fresh = { projectId: project.id, thread_ts: '901.001', ts: '901.001', user: OTHER };
      inner.claudeHandler.getSession.mockReturnValue(undefined);
      expect(inner.ownerApprovalHold(message(fresh))).toMatchObject({ project: { id: project.id } });
      const letIn = message({ ...fresh, routeContext: { projectLetInBy: OWNER } });
      expect(inner.ownerApprovalHold(letIn)).toBeUndefined();
      expect(inner.letNewTaskInBy(letIn)).toBe(OWNER);
    });

    it('that waits in the thread’s queue is found there by its number, until it is cancelled', () => {
      const items = [{ state: 'queued', message: { dashboardClientRef: 'o-1' } }];
      vi.spyOn(handler, 'getFollowupView').mockReturnValue({ sessionKey: KEY, items } as any);
      expect([handler.queuedSend(KEY, 'o-1'), handler.queuedSend(KEY, 'o-2')]).toEqual([true, false]);
      items[0].state = 'cancelled';
      expect(handler.queuedSend(KEY, 'o-1')).toBe(false);
    });

    it('that somebody has written anew in the thread’s queue is that order no more', async () => {
      const queue = (handler as any).followupQueue;
      for (const ref of ['o-1', 'panel-1']) {
        queue.enqueue(KEY, message({ ts: `9.${ref}`, dashboardClientRef: ref }));
        const { id: itemId, epoch } = queue.list(KEY).find((item: any) => item.message.ts === `9.${ref}`);
        const edit = { sessionKey: KEY, itemId, op: 'edit' as const, epoch, turnEpoch: 0, text: 'Do not.' };
        expect(await handler.handleDashboardFollowupAction({ ...edit, actorUserId: OWNER })).toEqual({ ok: true });
      }
      expect([handler.queuedSend(KEY, 'o-1'), handler.queuedSend(KEY, 'panel-1')]).toEqual([false, true]);
    });

    it('that waits in the thread’s queue is taken out of it again, and one a turn has is not', async () => {
      const queue = (handler as any).followupQueue;
      for (const ref of ['o-1', 'o-2']) queue.enqueue(KEY, message({ ts: `9.${ref}`, dashboardClientRef: ref }));
      const states = () => queue.list(KEY).map((item: any) => [item.message.dashboardClientRef, item.state]);
      expect(await handler.recallSend(KEY, 'o-3')).toBe(false);
      expect(await handler.recallSend(KEY, 'o-2')).toBe(true);
      expect(queue.claimNext(KEY).ok).toBe(true);
      expect(await handler.recallSend(KEY, 'o-1')).toBe(false);
      expect(states()).toEqual([
        ['o-1', 'claimed'],
        ['o-2', 'cancelled'],
      ]);
    });

    it.each([
      'failed',
      'uncertain',
    ])('that %s is nothing its sender can send once more, and is not said to be taken out', async (state) => {
      const queue = (handler as any).followupQueue;
      queue.enqueue(KEY, message({ ts: '9.1', dashboardClientRef: 'o-1' }));
      const row = () => queue.list(KEY)[0];
      queue.claimNext(KEY);
      queue.markDispatched(KEY, row().id, row().epoch);
      if (state === 'failed') queue.settle(KEY, row().id, row().epoch, 'failed', 'x');
      else queue.markInterrupted(KEY, row().id, row().epoch, 'x');
      const now = () => queue.list(KEY).map((item: any) => item.state);
      expect(now()).toEqual([state]);
      expect(await handler.recallSend(KEY, 'o-1')).toBe(false);
      expect(now()).toEqual(['cancelled']);
    });

    it.each([
      ['withdrawn', true],
      ['unreachable', true],
      ['already-dequeued', false],
    ] as const)('that went into the running turn is taken out while the model has not come to it: %s', async (verdict, out) => {
      const { end } = await startTurn();
      await handler.handleMessage(message({ ts: '9.1', text: 'Merge it', dashboardClientRef: 'o-1' }), say);
      await tick();
      expect(queued()[0].state).toBe('steered');
      inner.claudeHandler.cancelSteeredMessage = vi.fn(async () => verdict);
      expect(await handler.recallSend(KEY, 'o-1')).toBe(out);
      expect(handler.queuedSend(KEY, 'o-1')).toBe(!out);
      await end();
    });

    it('that is dropped where nothing else ran is no end of work', async () => {
      const ends: unknown[] = [];
      handler.setChainSettledListener((_key, outcome) => ends.push(outcome.result));
      const passed = vi.fn((_project: string, ref: string) =>
        ref === 'o-old' ? '승인한 지 하루가 지났습니다' : undefined,
      );
      setProjectChats({ passed, gave: () => true } as never);
      try {
        await handler.handleMessage(message({ ts: '9.1', dashboardClientRef: 'o-old' }), say);
        await tick();
        expect(ends).toEqual([]);
        await handler.handleMessage(message({ ts: '9.2', dashboardClientRef: 'o-new' }), say);
        await tick();
        expect(ends).toEqual(['safe']);
      } finally {
        setProjectChats(undefined);
      }
    });

    it('that the SDK gave back and the line could not write down is not taken for read: it may still run', async () => {
      const { end } = await startTurn();
      await handler.handleMessage(message({ ts: '9.1', text: 'Merge it', dashboardClientRef: 'o-1' }), say);
      await tick();
      inner.claudeHandler.cancelSteeredMessage = vi.fn(async () => 'withdrawn');
      const failing = vi.spyOn((handler as any).followupQueue, 'cancelSteered').mockReturnValue({ ok: false });
      await expect(handler.recallSend(KEY, 'o-1')).rejects.toThrow();
      failing.mockRestore();
      expect(await handler.recallSend(KEY, 'o-1')).toBe(true);
      await end();
    });

    it('whose approval passed is not pushed into a turn that runs either: it waits, and is dropped in its turn', async () => {
      const passed = vi.fn(() => '승인한 지 하루가 지났습니다');
      const { end } = await startTurn();
      setProjectChats({ passed, gave: () => true } as never);
      try {
        steerTurn.mockClear();
        await handler.handleMessage(message({ ts: '9.1', text: 'Merge it', dashboardClientRef: 'o-1' }), say);
        await tick();
        expect(steerTurn).not.toHaveBeenCalled();
        expect(queued()[0].state).toBe('queued');
        // Only asked: what becomes of it is written down when its turn comes.
        expect(passed.mock.calls[0]).toEqual([project.id, 'o-1', true]);
        await end();
        await tick();
      } finally {
        setProjectChats(undefined);
      }
      expect(turn).toHaveBeenCalledTimes(1);
      expect(told()).toEqual([expect.stringContaining('하루가 지났습니다')]);
    });

    it('whose approval passed while it waited starts no turn, and the thread says so; any other does', async () => {
      const passed = vi.fn((_project: string, ref: string) =>
        ref === 'o-old' ? '승인한 지 하루가 지났습니다' : undefined,
      );
      setProjectChats({ passed, gave: () => true } as never);
      try {
        for (const ref of ['o-old', 'o-new', 'panel-1']) {
          await handler.handleMessage(message({ ts: `9.${ref}`, dashboardClientRef: ref }), say);
          await tick();
        }
      } finally {
        setProjectChats(undefined);
      }
      expect(passed.mock.calls).toEqual([
        [project.id, 'o-old', false],
        [project.id, 'o-new', false],
      ]);
      expect(turn).toHaveBeenCalledTimes(2);
      expect(told()).toEqual([expect.stringContaining('하루가 지났습니다')]);
    });

    it('that waited in the line and was not run is not found there as one that arrived: it may go anew', async () => {
      const passed = vi.fn(() => '그 뒤에 새로 쓴 말을 먼저 읽습니다');
      const { end } = await startTurn();
      setProjectChats({ passed, gave: () => true } as never);
      try {
        await handler.handleMessage(message({ ts: '9.1', text: 'Merge it', dashboardClientRef: 'o-1' }), say);
        await tick();
        expect(handler.queuedSend(KEY, 'o-1')).toBe(true);
        expect(handler.waitingSend(KEY, 'o-1')).toBe(true);
        // One that is about to go to a turn has not been read either.
        const [row] = (handler as any).followupQueue.list(KEY);
        const view = vi.spyOn(handler, 'getFollowupView');
        for (const state of ['reserved', 'claimed', 'failed', 'uncertain', 'resolved']) {
          view.mockReturnValue({ items: [{ ...row, state }] } as never);
          expect([state, handler.waitingSend(KEY, 'o-1')]).toEqual([state, state !== 'resolved']);
        }
        view.mockRestore();
        await end();
        await tick();
      } finally {
        setProjectChats(undefined);
      }
      expect(turn).toHaveBeenCalledTimes(1);
      expect(handler.queuedSend(KEY, 'o-1')).toBe(false);
      expect((handler as any).followupQueue.list(KEY)).toMatchObject([{ state: 'resolved' }]);
    });
  });

  describe('a new card that may not start', () => {
    /** What the handler gives the initializer, which this file replaces. */
    const refuse = (sessionKey: string, notice: string) => initializerDeps.newCardRefused(sessionKey, notice);

    it('its sentence reaches who waits for that start, once', () => {
      const mine = vi.fn();
      const another = vi.fn();
      handler.onStartRefused(KEY, mine);
      handler.onStartRefused(`${CHANNEL}:900.099`, another);
      refuse(KEY, 'not started');
      refuse(KEY, 'not started again');
      expect(mine.mock.calls).toEqual([['not started']]);
      expect(another).not.toHaveBeenCalled();
    });

    it('nobody waits, or no longer: nothing happens; one that throws keeps nothing from going on', () => {
      expect(() => refuse(KEY, 'not started')).not.toThrow();
      const gone = vi.fn();
      handler.onStartRefused(KEY, gone)();
      refuse(KEY, 'not started');
      expect(gone).not.toHaveBeenCalled();
      handler.onStartRefused(KEY, () => {
        throw new Error('the page is gone');
      });
      expect(() => refuse(KEY, 'not started')).not.toThrow();
    });
  });

  describe('a thread whose new task of a project has not started yet', () => {
    const NOT_YET =
      '⏳ 이 스레드에서 시작할 작업이 아직 시작하지 않아서 이 메시지는 실행하지 않았습니다. 작업이 시작한 뒤에 다시 보내 주세요.';
    const started = () => inner.sessionInitializer.initialize;
    let task: any;

    beforeEach(() => {
      task = session;
      session = undefined;
      started().mockImplementation(async () => {
        session = task;
        return {
          session,
          sessionKey: KEY,
          isNewSession: true,
          userName: 'Someone',
          workingDirectory: '/tmp/work',
          abortController: new AbortController(),
          halted: false,
        };
      });
    });
    const lineWith = (entry: Record<string, unknown>) => {
      inner.userTaskQueue = {
        gate: vi.fn(() => ({ action: 'run' })),
        takeAdmission: vi.fn(() => true),
        dropSession: vi.fn(),
        projectWaitsFor: vi.fn((key: string) => key === KEY && (entry.message as any).projectId !== undefined),
      };
    };

    it('while it is opened: nobody’s words start other work there, and they are told; the task itself starts', async () => {
      const letGo = handler.keepThreadForNewTask(KEY);
      for (const user of [OTHER, OWNER]) await handler.handleMessage(message({ user, ts: `900.1${user}` }), say);
      expect(started()).not.toHaveBeenCalled();
      expect(told()).toEqual([NOT_YET, NOT_YET]);

      await handler.handleMessage(message({ ts: '900.011', projectId: project.id }), say);
      expect(turn).toHaveBeenCalledTimes(1);
      letGo();
    });

    it('a start that did not come gives the thread back', async () => {
      handler.keepThreadForNewTask(KEY)();
      await handler.handleMessage(message(), say);
      expect(started()).toHaveBeenCalledTimes(1);
      expect(told()).not.toContain(NOT_YET);
    });

    it('while it waits in its owner’s line: nobody’s words start anything, its owner’s neither', async () => {
      lineWith({ id: 't1', userId: OWNER, message: { projectId: project.id } });
      for (const user of [OTHER, OWNER]) await handler.handleMessage(message({ user, ts: `900.1${user}` }), say);
      expect(inner.userTaskQueue.gate).not.toHaveBeenCalled();
      expect(told()).toEqual([NOT_YET, NOT_YET]);
    });

    it('a copy of words that did not run, sent again by Slack, does not run either; the sender’s own second try does', async () => {
      const letGo = handler.keepThreadForNewTask(KEY);
      await handler.handleMessage(message(), say);
      letGo();
      session = task;
      await handler.handleMessage(message({ files: [{ id: 'F1' }] }), say);
      expect(started()).not.toHaveBeenCalled();
      expect(told()).toEqual([NOT_YET]);
      await handler.handleMessage(message({ ts: '900.012' }), say);
      expect(turn).toHaveBeenCalledTimes(1);
    });

    it('an ordinary task that waits in line keeps its thread open to others, as before', async () => {
      lineWith({ id: 't1', userId: OWNER, message: {} });
      await handler.handleMessage(message({ user: OTHER }), say);
      expect(inner.userTaskQueue.gate).toHaveBeenCalledTimes(1);
      expect(told()).not.toContain(NOT_YET);
    });

    it('while the project’s owner is asked for it: nobody’s words start anything, its requester’s neither', async () => {
      await handler.handleMessage(message({ user: OTHER, projectId: project.id }), say);
      expect(approvals.newTaskWaiting(KEY)).toEqual({ projectId: project.id });
      // The requester may instruct the whole project by now: their words would start beside the task that waits.
      vault.vault.allow(project.id, { userId: OTHER, by: OWNER });
      const senders = [OWNER, ADMIN, OTHER];
      for (const user of senders) await handler.handleMessage(message({ user, ts: `900.1${user}` }), say);
      expect(started()).not.toHaveBeenCalled();
      expect(told()).toEqual(senders.map(() => NOT_YET));
      // Nor is the owner asked about words that would not run after a yes.
      expect(approvals.pendingFor(KEY)).toEqual([expect.objectContaining({ count: 1 })]);
    });

    it('a project that is gone by now keeps no thread', async () => {
      await handler.handleMessage(message({ user: OTHER, projectId: project.id }), say);
      expect(approvals.newTaskOnItsWay(KEY)).toBe(true);
      expect(vault.vault.delete(project.id)).toBe(true);
      expect(approvals.newTaskOnItsWay(KEY)).toBe(false);
    });

    it('let in, until its words are back: the thread stays its own; what a yes sends back runs', async () => {
      await handler.handleMessage(message({ user: OTHER, projectId: project.id }), say);
      let back = () => {};
      release.mockImplementationOnce(() => new Promise<void>((resolve) => (back = resolve)));
      const { requestId } = approvals.pendingFor(KEY)[0];
      const answered = approvals.answer({ requestId, decision: 'approve', actor: OWNER, surface: 'dashboard' });
      await handler.handleMessage(message({ ts: '900.012' }), say);
      expect(told()).toEqual([NOT_YET]);
      expect(started()).not.toHaveBeenCalled();
      // Also words that were added to it and held before this was so: they have no project of their own.
      const replay = message({ user: OTHER, ts: '900.013', routeContext: { instructionApprovalId: requestId } });
      await handler.handleMessage(replay, say);
      expect(started()).toHaveBeenCalledTimes(1);
      await vi.waitFor(() => expect(release).toHaveBeenCalled());
      back();
      if (answered.ok) await answered.done;
      expect(approvals.newTaskOnItsWay(KEY)).toBe(false);
    });

    it('once it has its slot, words wait behind it and are not sent away, also before its card is there', async () => {
      const letGo = handler.keepThreadForNewTask(KEY);
      let ready = () => {};
      const card = started().getMockImplementation() as () => Promise<unknown>;
      started().mockImplementationOnce(async () => {
        await new Promise<void>((resolve) => (ready = resolve));
        return card();
      });
      const starting = handler.handleMessage(message({ ts: '900.011', projectId: project.id }), say);
      await vi.waitFor(() => expect(started()).toHaveBeenCalledTimes(1));
      expect(session).toBeUndefined();
      await handler.handleMessage(message({ ts: '900.012', text: 'And the date' }), say);
      expect(told()).not.toContain(NOT_YET);
      ready();
      await starting;
      letGo();
      await vi.waitFor(() => expect(turn).toHaveBeenCalledTimes(2));
    });

    it('a mention whose file comes after the start does not run by its second half', async () => {
      const letGo = handler.keepThreadForNewTask(KEY);
      await handler.handleMessage(message({ text: '' }), say);
      expect(told()).toEqual([NOT_YET]);
      letGo();
      session = task;
      await handler.handleMessage(message({ text: '', files: [{ id: 'F1' }] }), say);
      expect(turn).not.toHaveBeenCalled();
      expect(told()).toEqual([NOT_YET]);
    });

    it('a command that only answers still answers, and starts nothing', async () => {
      handler.keepThreadForNewTask(KEY);
      inner.commandRouter = { classifyText: () => 'control' };
      inner.inputProcessor.routeCommand.mockResolvedValue({ handled: true });
      await handler.handleMessage(message({ user: OTHER, text: 'help' }), say);
      expect(inner.inputProcessor.routeCommand).toHaveBeenCalledTimes(1);
      expect(started()).not.toHaveBeenCalled();
      expect(told()).toEqual([]);
    });
  });

  describe('stopped with its project (haltTask)', () => {
    const goal = () => ({
      goalId: 'g1',
      objective: 'Ship the notes',
      status: 'active',
      createdAt: 1,
      updatedAt: 1,
      createdBy: OWNER,
      continuationCount: 0,
      maxContinuations: 10,
      epoch: 7,
    });
    let dropSession: ReturnType<typeof vi.fn>;

    beforeEach(() => {
      dropSession = vi.fn(() => 1);
      inner.userTaskQueue = { dropSession };
    });

    it('its goal is paused before its turn is cut, its retry is off, its place in line is gone', async () => {
      const goalDriver = vi.fn();
      handler.setGoalTurnSettledHandler(goalDriver);
      const { held, end } = await startTurn();
      session.goal = goal();
      const fired = vi.fn();
      session.pendingRetryTimer = setTimeout(fired, 5);
      session.pendingRetryAt = Date.now() + 5;
      session.pendingRetrySessionId = 'sess-1';
      let goalWhenCut: unknown = 'not cut';
      held.signal?.addEventListener('abort', () => {
        goalWhenCut = session.goal;
      });

      handler.haltTask(KEY);

      expect(goalWhenCut).toBeUndefined();
      expect(held.signal?.reason).toBe('user-stop');
      expect(session.goalPaused).toEqual([expect.objectContaining({ goalId: 'g1', status: 'paused' })]);
      expect([session.pendingRetryTimer, session.pendingRetryAt, session.pendingRetrySessionId]).toEqual([
        undefined,
        undefined,
        undefined,
      ]);
      expect(dropSession).toHaveBeenCalledWith(KEY);
      expect(inner.claudeHandler.saveSessions).toHaveBeenCalled();

      // The cut turn's end finds no goal to go on with.
      inner.handleAssistantTurnCompleteForGoal(session, KEY, ['half of it']);
      await end();
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(goalDriver).not.toHaveBeenCalled();
      expect(fired).not.toHaveBeenCalled();
      expect(turn).toHaveBeenCalledTimes(1);
    });

    it('it leaves its lanes, so no turn of theirs is kept for it; lanes that cannot be changed keep nothing else up', () => {
      const dropHolder = vi.fn();
      setActiveWorkQueueHost({ dropHolder } as unknown as WorkQueueHost);
      try {
        session.goal = goal();
        handler.haltTask(KEY);
        expect(dropHolder.mock.calls).toEqual([[CHANNEL, THREAD_TS]]);

        // The caller reads the throw as "not stopped"; the rest of the task is.
        dropSession.mockClear();
        inner.claudeHandler.saveSessions.mockClear();
        dropHolder.mockImplementation(() => {
          throw new Error('the ledger is locked');
        });
        expect(() => handler.haltTask(KEY)).toThrow('the ledger is locked');
        expect(dropSession).toHaveBeenCalledWith(KEY);
        expect(inner.claudeHandler.saveSessions).toHaveBeenCalled();
      } finally {
        setActiveWorkQueueHost(undefined);
      }
    });

    it('a turn that was still being prepared does not start', async () => {
      inner.sessionInitializer.initialize.mockImplementation(async () => {
        handler.haltTask(KEY);
        return {
          session,
          sessionKey: KEY,
          isNewSession: false,
          userName: 'Someone',
          workingDirectory: '/tmp/work',
          abortController: new AbortController(),
          halted: false,
        };
      });
      await handler.handleMessage(message(), say);
      expect(turn).not.toHaveBeenCalled();
    });

    it('a task at rest keeps its paused goal as it is; a session nobody knows is left alone', () => {
      session.goalPaused = [{ ...goal(), status: 'paused' }];
      handler.haltTask(KEY);
      expect(session.goalPaused).toEqual([expect.objectContaining({ goalId: 'g1', status: 'paused' })]);
      dropSession.mockClear();
      inner.claudeHandler.saveSessions.mockClear();
      expect(() => handler.haltTask('C0NOBODY:1.1')).not.toThrow();
      expect(dropSession).not.toHaveBeenCalled();
      expect(inner.claudeHandler.saveSessions).not.toHaveBeenCalled();
    });

    it('archiving the project stops the running task, and its next message is refused', async () => {
      setTaskSessions({ keyOf: (id) => (id === TASK ? KEY : undefined), halt: (key) => handler.haltTask(key) });
      const { held, end } = await startTurn();
      expect(archiveProject(project.id)).toMatchObject({ result: { ok: true }, notStopped: 0 });
      expect(held.signal?.aborted).toBe(true);
      await end();
      await handler.handleMessage(message({ ts: '900.019' }), say);
      expect(turn).toHaveBeenCalledTimes(1);
      expect(told()).toEqual([projectRefusal('archived').text]);
    });
  });
});
