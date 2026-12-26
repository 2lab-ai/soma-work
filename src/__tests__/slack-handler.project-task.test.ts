/**
 * A project's task takes its owner's words only, runs no turn while its project may not have one, and stops with its
 * project. The real `SlackHandler` over a real vault, with its leaves faked as in slack-handler.person-stop.test.ts.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { projectFile } from '@soma/process-shared/projects/memory.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../slack/autoskill-fire', () => ({ buildAutoskillFire: vi.fn(() => null) }));

import type { FollowupQueueSnapshot } from '@soma/slack/followup-queue';
import { resetAdminUsersCache } from '../admin-utils';
import { InstructionApprovals } from '../instruction-approval';
import { getMetricsEmitter } from '../metrics/event-emitter';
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

  beforeEach(() => {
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
      release: vi.fn(),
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

  describe('someone else’s words', () => {
    const NOT_OWNER = projectRefusal('not-owner').text;

    it('do not run, and its owner is not asked to let them in: the thread reads that, once', async () => {
      await handler.handleMessage(message({ user: OTHER }), say);
      expect(turn).not.toHaveBeenCalled();
      expect(inner.inputProcessor.routeCommand).not.toHaveBeenCalled();
      expect(approvals.pendingFor(KEY)).toEqual([]);
      expect(told()).toEqual([NOT_OWNER]);
      expect(inner.slackApi.postSystemMessage).toHaveBeenCalledWith(CHANNEL, NOT_OWNER, { threadTs: THREAD_TS });
    });

    it('are neither steered into a running turn nor kept for the next one', async () => {
      const { end } = await startTurn();
      await handler.handleMessage(message({ user: OTHER, ts: '900.012' }), say);
      expect(steerTurn).not.toHaveBeenCalled();
      expect(queued()).toEqual([]);
      expect(told()).toEqual([NOT_OWNER]);
      await end();
      await tick();
      expect(turn).toHaveBeenCalledTimes(1);
      expect(approvals.pendingFor(KEY)).toEqual([]);
    });

    it('are refused of an administrator in 관리자 모드 too, and of someone the owner had let into the thread', async () => {
      await handler.handleMessage(
        message({ user: ADMIN, ts: '900.013', routeContext: { adminModeInstruction: true } }),
        say,
      );
      session.approvedInstructors = [OTHER];
      await handler.handleMessage(message({ user: OTHER, ts: '900.014' }), say);
      expect(turn).not.toHaveBeenCalled();
      expect(told()).toEqual([NOT_OWNER, NOT_OWNER]);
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
      expect(queued()).toEqual([expect.objectContaining({ state: 'queued', stateReason: NOT_OWNER })]);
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
        () => {
          vi.stubEnv('ADMIN_USERS', `${ADMIN},${OWNER}`);
          resetAdminUsersCache();
          vi.stubEnv('SOMA_SANDBOX_OFF_ALLOWED', 'true');
          vi.spyOn(userSettingsStore, 'getUserSandboxDisabled').mockReturnValue(true);
        },
        projectRefusal('sandbox-off').text,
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
