/**
 * A project's card is one before its first turn, and stays one when its thread changes. Real registry, real vault and
 * the host's own rules (`joinNewCard`, `carryProjectTask`) as `SlackHandler` wires them.
 */
import * as fs from 'node:fs';
import { projectFile } from '@soma/process-shared/projects/memory.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../conversation', () => ({
  createConversation: vi.fn().mockReturnValue('conv-123'),
  getConversationUrl: vi.fn().mockReturnValue('http://localhost:3000/conversations/conv-123'),
}));
vi.mock('../../../dispatch-service', () => ({
  getDispatchService: vi.fn().mockReturnValue({
    classify: vi.fn().mockReturnValue({ workflow: 'default', title: 'Test' }),
    describe: vi.fn().mockResolvedValue({}),
  }),
}));

import { carryProjectTask, joinNewCard } from '../../../projects/task';
import { projectMembershipOf, projectRefusal } from '../../../projects/turn';
import { type Project, ProjectVault, setProjectVault } from '../../../projects/vault';
import { SessionRegistry } from '../../../session-registry';
import { openTestVault, type TestVault } from '../../../test-utils/project-vault';
import { userSettingsStore } from '../../../user-settings-store';
import { SessionInitializer } from '../session-initializer';

const OWNER = 'U0PROJOWN1';
const OTHER = 'U0PROJOTH2';
const CHANNEL = 'C0PROJTASK';
const HEADER = '900.001';
const BOT_THREAD = '900.002';

describe('SessionInitializer — a project’s card', () => {
  let vault: TestVault;
  let project: Project;
  let registry: SessionRegistry;
  let slackApi: Record<string, ReturnType<typeof vi.fn>>;
  let deps: Record<string, any>;
  let initializer: SessionInitializer;

  beforeEach(() => {
    vault = openTestVault();
    project = vault.project(OWNER);
    for (const user of [OWNER, OTHER]) {
      userSettingsStore.createPendingUser(user, user);
      userSettingsStore.acceptUser(user, 'U0ADMIN001');
    }
    registry = new SessionRegistry();
    slackApi = {
      getUserName: vi.fn().mockResolvedValue('Test User'),
      postMessage: vi.fn().mockResolvedValue({ ts: BOT_THREAD }),
      postSystemMessage: vi.fn().mockResolvedValue({ ts: 'sys' }),
      getPermalink: vi.fn().mockResolvedValue('https://workspace.slack.com/archives/C0PROJTASK/p1'),
      postEphemeral: vi.fn().mockResolvedValue({ ts: 'eph' }),
      addReaction: vi.fn().mockResolvedValue(undefined),
      removeReaction: vi.fn().mockResolvedValue(undefined),
      updateMessage: vi.fn().mockResolvedValue(undefined),
      deleteMessage: vi.fn().mockResolvedValue(undefined),
      deleteThreadBotMessages: vi.fn().mockResolvedValue(undefined),
      getClient: vi.fn().mockReturnValue({}),
    };
    deps = {
      claudeHandler: registry,
      slackApi,
      messageValidator: { validateWorkingDirectory: vi.fn().mockReturnValue({ valid: true }) },
      workingDirManager: { createSessionBaseDir: vi.fn().mockReturnValue(undefined) },
      reactionManager: {
        setOriginalMessage: vi.fn(),
        clearSessionLifecycleEmojis: vi.fn().mockResolvedValue(undefined),
        clearTurnEndReaction: vi.fn().mockResolvedValue(undefined),
        getCurrentReaction: vi.fn().mockReturnValue(null),
        cleanup: vi.fn(),
      },
      contextWindowManager: { setOriginalMessage: vi.fn().mockResolvedValue(undefined) },
      requestCoordinator: {
        isRequestActive: vi.fn().mockReturnValue(false),
        setController: vi.fn(),
        abortSession: vi.fn(),
        getLastActivityAt: vi.fn().mockReturnValue(undefined),
        touchSession: vi.fn(),
      },
      assistantStatusManager: {
        setStatus: vi.fn().mockResolvedValue(undefined),
        clearStatus: vi.fn().mockResolvedValue(undefined),
        bumpEpoch: vi.fn().mockReturnValue(1),
        isEnabled: vi.fn().mockReturnValue(true),
      },
      placeNewCardOnNode: vi.fn(() => true),
      forgetPendingCheckout: vi.fn(),
      newCardRefused: vi.fn(),
      joinProject: vi.fn(
        (session: any, sessionKey: string, event: any) =>
          joinNewCard(session, sessionKey, {
            projectId: event.projectId,
            speaker: event.user,
            request: event.text,
            special: event.epicOverride === true || !!event.epicChild || !!session.incidentRequest,
          })?.text,
      ),
      keepInProject: vi.fn((from: string | undefined, session: any, sessionKey: string) =>
        carryProjectTask(from, session, sessionKey),
      ),
    };
    initializer = new SessionInitializer(deps as any);
  });
  afterEach(() => vault.close());

  /** The first message of a task the dashboard started, on its own header. */
  const launched = (over: Record<string, unknown> = {}) => ({
    user: OWNER,
    channel: CHANNEL,
    thread_ts: HEADER,
    ts: '900.0015',
    text: 'Draft the notes for the next release',
    botThreadRoot: true,
    routeContext: { skipAutoBotThread: true },
    projectId: project.id,
    ...over,
  });
  /** A message someone writes in a Slack thread. */
  const written = (over: Record<string, unknown> = {}) => ({
    user: OWNER,
    channel: CHANNEL,
    thread_ts: HEADER,
    ts: '900.0019',
    text: 'One more thing',
    ...over,
  });
  const open = (event: Record<string, unknown>) => initializer.initialize(event as any, '/tmp/work');
  const said = () => slackApi.postMessage.mock.calls.map(([channel, text, at]) => [channel, text, at?.threadTs]);
  const keyOf = (threadTs: string) => registry.getSessionKey(CHANNEL, threadTs);

  /**
   * Nothing of the card started; the thread reads the sentence once. `kept`: the project keeps the start it refused, as
   * a task that ended with that sentence; else nothing is left of the card.
   */
  async function expectRefused(event: Record<string, unknown>, sentence: string, { kept = false } = {}) {
    const workflow = vi.spyOn(registry, 'transitionToMain');
    const result = await open(event);
    expect(result.halted).toBe(true);
    expect(said()).toEqual([[CHANNEL, sentence, HEADER]]);
    expect(registry.getSession(CHANNEL, HEADER)).toBeUndefined();
    expect(workflow).not.toHaveBeenCalled();
    expect(deps.requestCoordinator.setController).not.toHaveBeenCalled();
    expect(deps.workingDirManager.createSessionBaseDir).not.toHaveBeenCalled();
    expect(deps.newCardRefused.mock.calls).toEqual([[keyOf(HEADER), sentence]]);
    const record = vault.vault.tasks(project.id).find((task) => task.taskId === result.session.taskId);
    if (kept)
      expect(record).toMatchObject({ sessionKey: keyOf(HEADER), result: sentence, endedAt: expect.any(Number) });
    else expect(projectMembershipOf(result.session.taskId)).toBeUndefined();
    return result;
  }

  describe('started from the launcher', () => {
    it('is in the project before anything of it starts, with what it was asked', async () => {
      let whenStarted: unknown;
      const start = registry.transitionToMain.bind(registry);
      vi.spyOn(registry, 'transitionToMain').mockImplementation((...args: Parameters<typeof start>) => {
        whenStarted = projectMembershipOf(registry.getSession(args[0], args[1])?.taskId);
        return start(...args);
      });
      const result = await open(launched());

      expect(result.halted).toBeFalsy();
      expect(whenStarted).toMatchObject({ kind: 'project', project: { id: project.id } });
      expect(deps.newCardRefused).not.toHaveBeenCalled();
      expect(vault.vault.tasks(project.id)).toEqual([
        expect.objectContaining({
          taskId: result.session.taskId,
          sessionKey: keyOf(HEADER),
          channelId: CHANNEL,
          threadTs: HEADER,
          request: 'Draft the notes for the next release',
        }),
      ]);
    });

    it('is asked once: a later message of the same thread decides nothing', async () => {
      await open(launched());
      await open(written());
      expect(deps.joinProject).toHaveBeenCalledTimes(1);
      expect(vault.vault.tasks(project.id)).toHaveLength(1);
    });

    it('a card without a project is an ordinary one', async () => {
      const result = await open(launched({ projectId: undefined }));
      expect(result.halted).toBeFalsy();
      expect(projectMembershipOf(result.session.taskId)).toBeUndefined();
      expect(vault.vault.tasks(project.id)).toEqual([]);
    });

    it('does not start in an archived project, which keeps what was asked and why it did not run', async () => {
      vault.vault.setArchived(project.id, true);
      await expectRefused(launched(), projectRefusal('archived').text, { kept: true });
      expect(vault.vault.tasks(project.id)).toMatchObject([{ request: 'Draft the notes for the next release' }]);
    });

    it('its thread is the project’s all the same: a message there is refused too, and runs in the project once it can', async () => {
      vault.vault.setArchived(project.id, true);
      await expectRefused(launched(), projectRefusal('archived').text, { kept: true });
      const again = () => {
        slackApi.postMessage.mockClear();
        deps.newCardRefused.mockClear();
      };
      again();
      await expectRefused(written(), projectRefusal('archived').text);
      vault.vault.setArchived(project.id, false);
      again();
      const result = await open(written({ ts: '900.0020' }));
      expect(result.halted).toBeFalsy();
      expect(projectMembershipOf(result.session.taskId)).toMatchObject({ project: { id: project.id } });
    });

    it('does not start in a project that was deleted meanwhile, nor under an id that is none', async () => {
      vault.vault.delete(project.id);
      await expectRefused(launched(), projectRefusal('deleted').text);
      slackApi.postMessage.mockClear();
      deps.newCardRefused.mockClear();
      await expectRefused(launched({ projectId: 42 }), projectRefusal('deleted').text);
    });

    it('does not start in another person’s project', async () => {
      await expectRefused(launched({ user: OTHER }), projectRefusal('not-allowed').text);
      expect(vault.vault.tasks(project.id)).toEqual([]);
    });

    it('does not start as an epic or as an epic’s child', async () => {
      await expectRefused(launched({ epicOverride: true }), projectRefusal('special').text);
      slackApi.postMessage.mockClear();
      deps.newCardRefused.mockClear();
      await expectRefused(
        launched({ epicChild: { epicTaskId: 'task_epic', childTaskId: 'task_child', planNodeId: 'a' } }),
        projectRefusal('special').text,
      );
    });

    it('does not start when its place in the project cannot be saved', async () => {
      vi.spyOn(vault.vault, 'join').mockImplementation(() => {
        throw new Error('disk full');
      });
      await expectRefused(launched(), projectRefusal('unreadable').text);
    });

    it('a refused card’s checkout, chosen for it before it was one, is let go; no node is asked', async () => {
      vault.vault.setArchived(project.id, true);
      await expectRefused(
        launched({ routeContext: { skipAutoBotThread: true, nodeRun: 'node_mine' } }),
        projectRefusal('archived').text,
        { kept: true },
      );
      expect(deps.forgetPendingCheckout).toHaveBeenCalledWith(keyOf(HEADER));
      expect(deps.placeNewCardOnNode).not.toHaveBeenCalled();
    });

    it('a sentence Slack does not take still leaves nothing running, and is not lost unsaid', async () => {
      vault.vault.setArchived(project.id, true);
      slackApi.postMessage.mockRejectedValue(new Error('channel_not_found'));
      const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
      const result = await open(launched());
      expect(result.halted).toBe(true);
      expect(registry.getSession(CHANNEL, HEADER)).toBeUndefined();
      const lines = logged.mock.calls.map(String).filter((line) => line.includes('not told why'));
      logged.mockRestore();
      expect(lines).toHaveLength(1);
      for (const told of [keyOf(HEADER), projectRefusal('archived').text, 'channel_not_found']) {
        expect(lines[0]).toContain(told);
      }
      expect(deps.newCardRefused.mock.calls).toEqual([[keyOf(HEADER), projectRefusal('archived').text]]);
      // The reason is not lost with the post: the project keeps it.
      expect(vault.vault.tasks(project.id)).toMatchObject([{ result: projectRefusal('archived').text }]);
    });

    it('is closed while its sentence is still on the way: Slack’s client tries a failed post again for long', async () => {
      vault.vault.setArchived(project.id, true);
      let post!: () => void;
      slackApi.postMessage.mockImplementation(
        () =>
          new Promise((resolve) => {
            post = () => resolve({ ts: '1.1' });
          }),
      );
      const opening = open(launched());
      await vi.waitFor(() => expect(slackApi.postMessage).toHaveBeenCalled());
      expect(registry.getSession(CHANNEL, HEADER)).toBeUndefined();
      // Whoever waits for the start hears it now, not when Slack has taken the post.
      expect(deps.newCardRefused.mock.calls).toEqual([[keyOf(HEADER), projectRefusal('archived').text]]);
      post();
      expect((await opening).halted).toBe(true);
    });
  });

  it('starts no card, not even an ordinary one, while the vault cannot be read', async () => {
    vault.breakVault();
    const result = await open(launched({ projectId: undefined }));
    expect(result.halted).toBe(true);
    expect(said()).toEqual([[CHANNEL, projectRefusal('unreadable').text, HEADER]]);
    expect(registry.getSession(CHANNEL, HEADER)).toBeUndefined();
  });

  describe('a message in the thread of a closed task', () => {
    beforeEach(async () => {
      await open(launched());
      registry.terminateSession(keyOf(HEADER));
      for (const mock of [
        slackApi.postMessage,
        deps.joinProject,
        deps.requestCoordinator.setController,
        deps.workingDirManager.createSessionBaseDir,
      ]) {
        mock.mockClear();
      }
    });

    it('goes on in the project, under the new thread the bot opens for it', async () => {
      const [closed] = vault.vault.tasks(project.id);
      const result = await open(written());

      expect(result.halted).toBeFalsy();
      expect(result.sessionKey).toBe(keyOf(BOT_THREAD));
      expect(result.session.taskId).not.toBe(closed.taskId);
      expect(projectMembershipOf(result.session.taskId)).toMatchObject({ project: { id: project.id } });
      const records = vault.vault.tasks(project.id);
      expect(records).toHaveLength(2);
      const moved = records.find((task) => task.taskId === result.session.taskId);
      expect(moved).toMatchObject({ sessionKey: keyOf(BOT_THREAD), threadTs: BOT_THREAD, request: 'One more thing' });
      // The thread it left was closed; the task was not.
      expect(moved?.endedAt).toBeUndefined();
      expect(closed.endedAt).toEqual(expect.any(Number));
    });

    it('is an ordinary card for anyone else', async () => {
      const result = await open(written({ user: OTHER }));
      expect(result.halted).toBeFalsy();
      expect(projectMembershipOf(result.session.taskId)).toBeUndefined();
      expect(vault.vault.tasks(project.id)).toHaveLength(1);
    });

    it('does not start once the project is archived, and says so', async () => {
      vault.vault.setArchived(project.id, true);
      await expectRefused(written(), projectRefusal('archived').text);
      expect(vault.vault.tasks(project.id)).toHaveLength(1);
    });

    it('does not start while the project cannot be read, and says so', async () => {
      const file = projectFile(vault.dir, project.id);
      for (const at of [file, `${file}.bak`]) fs.writeFileSync(at, 'cut off');
      setProjectVault(new ProjectVault(vault.dir));
      await expectRefused(written(), projectRefusal('unreadable').text);
    });

    it('starts an ordinary card once the project is deleted: nothing of it is left to go on with', async () => {
      vault.vault.delete(project.id);
      const result = await open(written());
      expect(result.halted).toBeFalsy();
      expect(projectMembershipOf(result.session.taskId)).toBeUndefined();
    });
  });

  it('a card that could not be kept in its project does not go on in its new thread', async () => {
    vi.spyOn(registry, 'adoptTaskId').mockReturnValue(false);
    vi.spyOn(vault.vault, 'carry').mockImplementation(() => {
      throw new Error('disk full');
    });
    const result = await open(launched({ routeContext: undefined }));

    expect(result.halted).toBe(true);
    expect(registry.getSession(CHANNEL, HEADER)).toBeUndefined();
    expect(registry.getSession(CHANNEL, BOT_THREAD)).toBeUndefined();
    expect(deps.requestCoordinator.setController).not.toHaveBeenCalled();
    const refusals = said().filter(([, text]) => String(text).startsWith('⛔'));
    expect(refusals).toEqual([
      [
        CHANNEL,
        '⛔ 이 작업을 프로젝트에 둔 채 새 스레드로 옮기지 못해 시작하지 않았습니다. 다시 보내 주세요.',
        BOT_THREAD,
      ],
    ]);
  });
});
