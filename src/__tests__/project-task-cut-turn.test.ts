/**
 * The bot is killed in the middle of a project task's turn. Starting a turn writes nothing to `sessions.json`, and a
 * card whose first turn has not reached the model was not in it at all: the next boot found the task idle, or did not
 * find it, and its answer was gone without a word. Now the task's record says that a turn is open, the boot keeps that
 * as cut, and what follows is told: the turn is resumed, or the thread and the project's page say that it was cut.
 *
 * The previous process is a registry and a vault of their own that are dropped without a word, as a SIGKILL leaves
 * them; the next one reads the same files. The boot runs in the order of src/index.ts.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DATA_DIR } from '../env-paths';
import { projectBoard } from '../projects/board';
import { closeRecordedTurn, openRecordedTurn, settleCutTurns, startedTurn } from '../projects/cut-turns';
import { joinNewCard } from '../projects/task';
import { type Project, ProjectVault, projectVault, setProjectVault } from '../projects/vault';
import { __resetSessionLifecyclePolicyForTests } from '../session-lifecycle-policy';
import { SessionRegistry } from '../session-registry';
import { runBootRecovery } from '../slack/boot-recovery';
import { SlackHandler } from '../slack-handler';
import { openTestVault, type TestVault } from '../test-utils/project-vault';

const OWNER = 'U0CUTOWNR1';
const GUEST = 'U0CUTGUES2';
const CHANNEL = 'C0CUTTASK';
const RESUMED = '자동으로 재개합니다';
const HELD = '재개 대기';
const CUT = '답을 만들지 못했습니다';

const pacing = (SlackHandler as any).CRASH_RECOVERY_DELAY_MS;

describe('a project’s task whose turn the bot did not live to end', () => {
  let test: TestVault;
  let project: Project;
  let registry: SessionRegistry;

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
    test = openTestVault();
    project = test.project(OWNER);
    registry = new SessionRegistry();
  });
  afterEach(() => {
    (SlackHandler as any).CRASH_RECOVERY_DELAY_MS = pacing;
    test.close();
    __resetSessionLifecyclePolicyForTests();
    wipe();
  });

  const message = (text: string, over: object = {}) => ({ user: OWNER, channel: CHANNEL, ts: '1.1', text, ...over });
  /** A task of the project that has talked to the model before, saved idle: its last turn ended well. */
  function task(threadTs: string, over: object = {}) {
    const session = registry.createSession(OWNER, 'Owner', CHANNEL, threadTs);
    const key = registry.getSessionKey(CHANNEL, threadTs);
    expect(joinNewCard(session, key, { projectId: project.id, speaker: OWNER, request: 'List them' })).toBeUndefined();
    Object.assign(session, { sessionId: `sdk-${threadTs}`, state: 'MAIN', activityState: 'idle', ...over });
    registry.saveSessions();
    return { session, key, taskId: session.taskId as string };
  }
  /** The turn of a message: open, and running as the registry tells it (which it does not save). */
  function running(at: ReturnType<typeof task>, event = message('Fix the third one\nand say how')) {
    const turn = startedTurn(event);
    openRecordedTurn(at.taskId, turn);
    registry.setActivityState(CHANNEL, at.session.threadTs, 'working');
    return turn;
  }
  /** Another process: nothing of the old one is told, everything is read from the disk. */
  async function boot(opts: { hostRebooted?: boolean; noticeFails?: boolean } = {}) {
    setProjectVault(new ProjectVault(test.dir));
    registry = new SessionRegistry();
    const postMessage = opts.noticeFails
      ? vi.fn().mockRejectedValue(new Error('channel_not_found'))
      : vi.fn().mockResolvedValue({ ok: true, ts: '9.9' });
    const claudeHandler = {
      loadSessions: (o?: Parameters<SessionRegistry['loadSessions']>[0]) => registry.loadSessions(o),
      isResumeHeldAfterUncleanExit: () => registry.isResumeHeldAfterUncleanExit(),
      getCrashRecoveredSessions: () => registry.getCrashRecoveredSessions(),
      clearCrashRecoveredSessions: () => registry.clearCrashRecoveredSessions(),
      takeIncidentResultsOwed: () => registry.takeIncidentResultsOwed(),
      getSessionByKey: (k: string) => registry.getSessionByKey(k),
      getAllSessions: () => registry.getAllSessions(),
      saveSessions: () => registry.saveSessions(),
      broadcastSessionUpdate: vi.fn(),
    } as any;
    const handler = new SlackHandler(
      { client: { chat: { postMessage } }, assistant: vi.fn() } as any,
      claudeHandler,
      {} as any,
      { followupRestartSweepDelaysMs: [] } as any,
    );
    const resumed: any[] = [];
    (handler as any).handleMessage = vi.fn(async (event: any) => {
      resumed.push(event);
      (handler as any).noteTurnAccepted(event.channel, event.ts);
    });
    handler.loadSavedSessions({ hostRebooted: opts.hostRebooted === true });
    await runBootRecovery(handler, {
      hostRebooted: opts.hostRebooted === true,
      settleRebootRecovery: () => {},
      confirmSessionsSaved: () => {},
      timing: () => {},
      logger: { warn: () => {} },
    });
    const said = postMessage.mock.calls.map(([{ thread_ts, text }]) => ({ thread_ts, text }));
    return { said, resumed };
  }
  const recordOf = (taskId: string) => projectVault().recordOf(taskId);
  /** The project's page: a session that is there is idle unless a turn of this process runs. */
  const row = (taskId: string) => {
    const current = projectVault().get(project.id) as Project;
    const board = projectBoard(current, (id) => {
      const session = registry.getSessionByTaskId(id);
      if (!session) return undefined;
      const card = { displayHeadline: '', lastActivity: new Date(0).toISOString() } as never;
      return { key: registry.getSessionKey(CHANNEL, session.threadTs), session, card, column: 'idle' };
    });
    return board.tasks.find((shown) => shown.taskId === taskId);
  };

  it('is resumed on a host that stayed up, and its thread is told once', async () => {
    const at = task('100.001');
    const turn = running(at);
    const { said, resumed } = await boot();
    expect(said).toEqual([{ thread_ts: '100.001', text: expect.stringContaining(RESUMED) }]);
    expect(resumed).toMatchObject([{ user: OWNER, thread_ts: '100.001', routeContext: { autoResume: true } }]);
    // Until that turn reaches the model the page says that the instruction was cut, and which one.
    expect(recordOf(at.taskId)?.cut).toMatchObject({ since: turn.at, by: OWNER, request: 'Fix the third one' });
    expect(row(at.taskId)).toMatchObject({ group: 'answer', note: 'interrupted', lost: 'Fix the third one' });
    expect(recordOf(at.taskId)?.turn).toBeUndefined();
  });

  it('is held after the host went down with it, and the page says it was cut until a turn reaches the model', async () => {
    const at = task('100.002');
    running(at);
    const { said, resumed } = await boot({ hostRebooted: true });
    expect(said).toEqual([{ thread_ts: '100.002', text: expect.stringContaining(HELD) }]);
    expect(resumed).toEqual([]);
    expect(row(at.taskId)).toMatchObject({ group: 'answer', note: 'interrupted' });

    // The next boot, a clean one: still cut, still held, and nothing is said twice.
    const again = await boot();
    expect(again).toEqual({ said: [], resumed: [] });
    expect(row(at.taskId)).toMatchObject({ note: 'interrupted' });
  });

  it('a card killed in its very first turn is not lost: it is saved from the moment it is the project’s', async () => {
    const session = registry.createSession(OWNER, 'Owner', CHANNEL, '100.003');
    const key = registry.getSessionKey(CHANNEL, '100.003');
    const turn = startedTurn(message('Write the notes'));
    joinNewCard(session, key, { projectId: project.id, speaker: OWNER, request: 'Write the notes', turn });
    // Record and open turn are one write: whoever reads the record knows whether its turn ended.
    const file = path.join(test.dir, 'project-vault', project.id, 'tasks', `${session.taskId}.json`);
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).turn).toMatchObject({ at: turn.at, request: 'Write the notes' });
    registry.saveSessions();

    const { said, resumed } = await boot();
    expect(registry.getSessionByKey(key)?.taskId).toBe(session.taskId);
    expect(said).toEqual([{ thread_ts: '100.003', text: expect.stringContaining(RESUMED) }]);
    expect(resumed).toHaveLength(1);
  });

  it('a card whose session was not saved at all: the thread and the page say what was lost', async () => {
    const session = registry.createSession(OWNER, 'Owner', CHANNEL, '100.004');
    const key = registry.getSessionKey(CHANNEL, '100.004');
    const turn = startedTurn(message('Write the notes'));
    joinNewCard(session, key, { projectId: project.id, speaker: OWNER, request: 'Write the notes', turn });
    const { said, resumed } = await boot();
    expect(said).toEqual([{ thread_ts: '100.004', text: expect.stringContaining(CUT) }]);
    expect(resumed).toEqual([]);
    expect(row(session.taskId as string)).toMatchObject({
      group: 'answer',
      note: 'interrupted',
      lost: 'Write the notes',
    });
    expect((await boot()).said).toEqual([]);
  });

  it('someone else’s instruction is not run again as the task’s owner: they are told', async () => {
    const at = task('100.005');
    projectVault().allow(project.id, { userId: GUEST, by: OWNER });
    running(at, message('And the footer', { user: GUEST }));
    const { said, resumed } = await boot();
    expect(resumed).toEqual([]);
    expect(said).toEqual([{ thread_ts: '100.005', text: expect.stringContaining(CUT) }]);
    expect(row(at.taskId)).toMatchObject({ note: 'interrupted', lost: 'And the footer' });
  });

  it('a permission the killed turn waited for does not hide that it was cut', async () => {
    const at = task('100.006');
    running(at);
    registry.setActivityState(CHANNEL, '100.006', 'waiting');
    const { said, resumed } = await boot();
    expect(said).toEqual([{ thread_ts: '100.006', text: expect.stringContaining(RESUMED) }]);
    expect(resumed).toHaveLength(1);
  });

  it('a turn stopped by a person, before or after an earlier stop, is told apart by when they stopped', async () => {
    const stopped = task('100.007');
    const turn = running(stopped);
    Object.assign(stopped.session, { personStoppedWorkAt: turn.at + 1 });
    const goesOn = task('100.008', { personStoppedWorkAt: 5 });
    running(goesOn);
    // The stop of long ago is what the disk still says: starting the next turn is not saved.
    goesOn.session.personStoppedWorkAt = 5;
    registry.saveSessions();
    const { said } = await boot();
    expect(said).toEqual([{ thread_ts: '100.008', text: expect.stringContaining(RESUMED) }]);
    expect(recordOf(stopped.taskId)).not.toHaveProperty('cut');
    expect(row(stopped.taskId)).toMatchObject({ group: 'resting' });
  });

  it('the question it had asked is what waits for its owner, not the turn that asked it', async () => {
    const pendingQuestion = { type: 'user_choice', question: 'Which?', choices: [] };
    const at = task('100.009');
    running(at);
    Object.assign(at.session, {
      actionPanel: { channelId: CHANNEL, userId: OWNER, waitingForChoice: true, pendingQuestion },
    });
    registry.setActivityState(CHANNEL, '100.009', 'waiting');
    const { resumed } = await boot();
    expect(resumed).toEqual([]);
    expect(recordOf(at.taskId)).not.toHaveProperty('cut');
  });

  it('a turn that ended, a task that was closed, and one of an archived project leave nothing behind', async () => {
    const ended = task('100.010');
    closeRecordedTurn(running(ended));
    registry.setActivityState(CHANNEL, '100.010', 'idle');
    const closed = task('100.011');
    running(closed);
    registry.terminateSession(closed.key);
    const other = test.project(OWNER, { name: 'Shelved' });
    test.join(other, 'task-shelved', { sessionKey: 'work:C0CUTTASK:7.7', channelId: CHANNEL, threadTs: '7.7' });
    openRecordedTurn('task-shelved', startedTurn(message('x')));
    projectVault().setArchived(other.id, true);
    const { said, resumed } = await boot();
    expect({ said, resumed }).toEqual({ said: [], resumed: [] });
    for (const taskId of [ended.taskId, closed.taskId, 'task-shelved']) {
      expect(recordOf(taskId)).not.toHaveProperty('turn');
      expect(recordOf(taskId)).not.toHaveProperty('cut');
    }
    expect(row(closed.taskId)).toMatchObject({ group: 'done' });
  });

  it('a notice that could not be posted is posted at the next boot; the page says it meanwhile', async () => {
    const session = registry.createSession(OWNER, 'Owner', CHANNEL, '100.012');
    joinNewCard(session, registry.getSessionKey(CHANNEL, '100.012'), {
      projectId: project.id,
      speaker: OWNER,
      turn: startedTurn(message('Write the notes')),
    });
    await boot({ noticeFails: true });
    expect(row(session.taskId as string)).toMatchObject({ note: 'interrupted' });
    expect((await boot()).said).toEqual([{ thread_ts: '100.012', text: expect.stringContaining(CUT) }]);
    expect((await boot()).said).toEqual([]);
  });

  describe('the record of an open turn', () => {
    it('two started in the same millisecond have two times, and an old one closes nothing of the next', () => {
      const at = task('200.001');
      const [first, second] = [
        startedTurn(message('One')),
        startedTurn(message('Two', { dashboardClientRef: 'ref-2' })),
      ];
      expect(second.at).toBeGreaterThan(first.at);
      openRecordedTurn(at.taskId, first);
      openRecordedTurn(at.taskId, second);
      closeRecordedTurn(first);
      expect(recordOf(at.taskId)?.turn).toEqual({ at: second.at, by: OWNER, request: 'Two', ref: 'ref-2' });
      closeRecordedTurn(second);
      expect(recordOf(at.taskId)).not.toHaveProperty('turn');
    });

    it('settled once: what it was, for each cut task, and nothing the second time', () => {
      const at = task('200.002');
      const turn = startedTurn(message('Fix it', { dashboardClientRef: 'ref-1' }));
      openRecordedTurn(at.taskId, turn);
      setProjectVault(new ProjectVault(test.dir));
      const cuts = settleCutTurns();
      expect([...cuts.keys()]).toEqual([at.taskId]);
      expect(cuts.get(at.taskId)).toEqual({
        at: expect.any(Number),
        since: turn.at,
        by: OWNER,
        request: 'Fix it',
        ref: 'ref-1',
      });
      expect(settleCutTurns().size).toBe(0);
    });

    it('a host’s own turn has no words of a person, and an ordinary task and a broken vault are left alone', () => {
      expect(startedTurn(message('Go on', { synthetic: true }))).not.toHaveProperty('request');
      expect(startedTurn(message('Go on', { routeContext: { hostTurn: true } }))).not.toHaveProperty('request');
      const plain = registry.createSession(OWNER, 'Owner', CHANNEL, '200.003');
      const turn = startedTurn(message('x'));
      openRecordedTurn(plain.taskId, turn);
      openRecordedTurn(undefined, turn);
      closeRecordedTurn(turn);
      test.breakVault();
      expect(() => openRecordedTurn('task_1', turn)).not.toThrow();
      expect(settleCutTurns().size).toBe(0);
    });
  });
});
