/**
 * An instruction to a project's task, and the bot is killed while it works on it: the answer does not vanish without a
 * word. From the message to what a person sees after the next start, through the real handler, registry and vault. How
 * the record says it is in project-task-cut-turn.test.ts; this file names none of that.
 *
 * The kill is a process that is dropped in the middle of its turn, with nothing told and nothing saved after it: the
 * turn never ends, and the next process reads the files as they are.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../slack/autoskill-fire', () => ({ buildAutoskillFire: vi.fn(() => null) }));

import { DATA_DIR } from '../env-paths';
import { getMetricsEmitter } from '../metrics/event-emitter';
import { projectBoard } from '../projects/board';
import { joinNewCard } from '../projects/task';
import { type Project, ProjectVault, projectVault, setProjectVault } from '../projects/vault';
import { __resetSessionLifecyclePolicyForTests } from '../session-lifecycle-policy';
import { SessionRegistry } from '../session-registry';
import { runBootRecovery } from '../slack/boot-recovery';
import { SlackHandler } from '../slack-handler';
import { openTestVault, type TestVault } from '../test-utils/project-vault';
import { userSettingsStore } from '../user-settings-store';

const OWNER = 'U0KILLOWN1';
const CHANNEL = 'C0KILLTASK';
const THREAD_TS = '700.001';
const ASKED = 'Fix the third one';

const pacing = (SlackHandler as any).CRASH_RECOVERY_DELAY_MS;

describe('the bot is killed while a project’s task works on an instruction', () => {
  let test: TestVault;
  let project: Project;
  let registry: SessionRegistry;
  let taskId: string;

  function wipe() {
    for (const name of fs.readdirSync(DATA_DIR)) {
      if (/^(sessions\.json|archives)/.test(name))
        fs.rmSync(path.join(DATA_DIR, name), { recursive: true, force: true });
    }
  }
  beforeEach(() => {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    wipe();
    __resetSessionLifecyclePolicyForTests(path.join(DATA_DIR, 'session-lifecycle.json'));
    (SlackHandler as any).CRASH_RECOVERY_DELAY_MS = 0;
    vi.spyOn(getMetricsEmitter(), 'emitFollowupQueue').mockResolvedValue(undefined);
    vi.spyOn(userSettingsStore, 'getUserAutoGoalEnabled').mockReturnValue(false);
    vi.spyOn(userSettingsStore, 'isUserAccepted').mockReturnValue(true);
    test = openTestVault();
    project = test.project(OWNER);
  });
  afterEach(() => {
    (SlackHandler as any).CRASH_RECOVERY_DELAY_MS = pacing;
    test.close();
    __resetSessionLifecyclePolicyForTests();
    wipe();
    vi.restoreAllMocks();
  });

  /** A process of the bot: it reads what is on disk, and its Slack is `postMessage`. */
  function start(postMessage = vi.fn().mockResolvedValue({ ok: true, ts: '9.9' })) {
    setProjectVault(new ProjectVault(test.dir));
    registry = new SessionRegistry();
    const claudeHandler = {
      loadSessions: (opts?: Parameters<SessionRegistry['loadSessions']>[0]) => registry.loadSessions(opts),
      isResumeHeldAfterUncleanExit: () => registry.isResumeHeldAfterUncleanExit(),
      getCrashRecoveredSessions: () => registry.getCrashRecoveredSessions(),
      clearCrashRecoveredSessions: () => registry.clearCrashRecoveredSessions(),
      takeIncidentResultsOwed: () => registry.takeIncidentResultsOwed(),
      getSessionRegistry: () => registry,
      getSessionKey: (channel: string, ts?: string) => registry.getSessionKey(channel, ts),
      getSession: (channel: string, ts?: string) => registry.getSession(channel, ts),
      getSessionByKey: (key: string) => registry.getSessionByKey(key),
      getAllSessions: () => registry.getAllSessions(),
      setActivityStateByKey: (key: string, state: never) => registry.setActivityStateByKey(key, state),
      saveSessions: () => registry.saveSessions(),
      canInterrupt: () => true,
      broadcastSessionUpdate: vi.fn(),
      steerTurn: vi.fn().mockReturnValue(false),
    } as any;
    const handler = new SlackHandler(
      { client: { chat: { postMessage } }, assistant: vi.fn() } as any,
      claudeHandler,
      {} as any,
      { followupRestartSweepDelaysMs: [] } as any,
    );
    return { handler, inner: handler as any, postMessage };
  }

  /** The task has answered once before, and now works on `ASKED`; the process ends there. */
  async function killedAtWork(): Promise<void> {
    const { handler, inner } = start();
    const session = registry.createSession(OWNER, 'Owner', CHANNEL, THREAD_TS);
    const key = registry.getSessionKey(CHANNEL, THREAD_TS);
    joinNewCard(session, key, { projectId: project.id, speaker: OWNER, request: 'List the coupons' });
    Object.assign(session, { sessionId: 'sdk-1', state: 'MAIN', activityState: 'idle' });
    taskId = session.taskId as string;
    registry.saveSessions();

    const leaf = () => vi.fn().mockResolvedValue(undefined);
    inner.slackApi = {
      addReaction: leaf(),
      removeReaction: leaf(),
      deleteMessage: leaf(),
      postMessage: vi.fn().mockResolvedValue({ ts: 'm' }),
      postSystemMessage: vi.fn().mockResolvedValue({ ts: 'm' }),
      postEphemeral: vi.fn().mockResolvedValue({ ts: 'm' }),
      getUserName: vi.fn().mockResolvedValue('Owner'),
    };
    inner.assistantStatusManager = { bumpEpoch: vi.fn().mockReturnValue(1), setStatus: leaf(), clearStatus: leaf() };
    inner.inputProcessor = {
      processFiles: vi.fn().mockResolvedValue({ files: [], shouldContinue: true }),
      routeCommand: vi.fn().mockResolvedValue({ handled: false }),
    };
    inner.messageValidator = {
      validateWorkingDirectory: vi.fn().mockReturnValue({ valid: true, workingDirectory: '/tmp/work' }),
    };
    inner.sessionInitializer = {
      validateWorkingDirectory: vi.fn().mockResolvedValue({ valid: true, workingDirectory: '/tmp/work' }),
      initialize: vi.fn(async () => ({
        session,
        sessionKey: key,
        isNewSession: false,
        userName: 'Owner',
        workingDirectory: '/tmp/work',
        abortController: new AbortController(),
        halted: false,
      })),
    };
    inner.threadPanel = { create: leaf(), updatePanel: leaf(), clearChoice: leaf() };
    // The model works, and never answers.
    const works = vi.fn(() => {
      registry.setActivityState(CHANNEL, THREAD_TS, 'working');
      return new Promise(() => {});
    });
    inner.createAgentSession = vi.fn(() => ({
      startWithContinuation: works,
      getLastTurnSucceeded: () => true,
      getRetryAfterMs: () => undefined,
    }));
    const message = { user: OWNER, channel: CHANNEL, team: 'T1', ts: '700.010', thread_ts: THREAD_TS, text: ASKED };
    void handler.handleMessage(message as any, vi.fn().mockResolvedValue({ ts: 'say' }));
    await vi.waitFor(() => expect(works).toHaveBeenCalledTimes(1));
  }

  /** The next start, in the order of src/index.ts; what the task's thread was told, and which turns were started. */
  async function boot(hostRebooted: boolean) {
    const { handler, inner, postMessage } = start();
    const resumed: string[] = [];
    inner.handleMessage = vi.fn(async (event: any) => {
      resumed.push(event.thread_ts);
      inner.noteTurnAccepted(event.channel, event.ts);
    });
    handler.loadSavedSessions({ hostRebooted });
    await runBootRecovery(handler, {
      hostRebooted,
      settleRebootRecovery: () => {},
      confirmSessionsSaved: () => {},
      timing: () => {},
      logger: { warn: () => {} },
    });
    const told = postMessage.mock.calls.map(([post]) => post).filter((post) => post.thread_ts === THREAD_TS);
    return { told: told.length, resumed };
  }

  /** The task's row on the project's page; no turn of this process runs. */
  function row() {
    const board = projectBoard(projectVault().get(project.id) as Project, (id) => {
      const session = registry.getSessionByTaskId(id);
      if (!session) return undefined;
      const card = { displayHeadline: '', lastActivity: new Date(0).toISOString() } as never;
      return { key: registry.getSessionKey(CHANNEL, session.threadTs), session, card, column: 'idle' };
    });
    return board.tasks.find((task) => task.taskId === taskId);
  }

  it('the host stayed up: the thread is told, the turn is taken up again, and until then the page says what was cut', async () => {
    await killedAtWork();
    expect(await boot(false)).toEqual({ told: 1, resumed: [THREAD_TS] });
    expect(row()).toMatchObject({ group: 'answer', note: 'interrupted', lost: ASKED });
  });

  it('the host went down too: the thread is told, nothing starts by itself, and the page says what was cut', async () => {
    await killedAtWork();
    expect(await boot(true)).toEqual({ told: 1, resumed: [] });
    expect(row()).toMatchObject({ group: 'answer', note: 'interrupted', lost: ASKED });
  });
});
