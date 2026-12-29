/**
 * Answers to a project task's question: of those the project lets in. Anyone else's waits for the project's owner, and
 * the question stays open. The gate here is the real one, for a clicker whom the task's owner trusts and who is an
 * admin: neither lets them into a project.
 */
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetAdminUsersCache } from '../../../admin-utils';
import { InstructionApprovals, setInstructionApprovals } from '../../../instruction-approval';
import type { Project } from '../../../projects/vault';
import { openTestVault, type TestVault } from '../../../test-utils/project-vault';
import {
  ChoiceActionHandler,
  FORM_OWNER_ONLY_ERROR,
  FORM_OWNER_ONLY_TEXT,
  isAdminAudienceAnswer,
} from '../choice-action-handler';

const OWNER = 'U0OWNER1';
const ADMIN = 'U0ADMIN1';
const SESSION_KEY = 'C0WORK:100.000';

let test: TestVault;
let project: Project;
const savedAdmins = process.env.ADMIN_USERS;

beforeEach(() => {
  process.env.ADMIN_USERS = ADMIN;
  resetAdminUsersCache();
  test = openTestVault();
  project = test.project(OWNER);
  test.join(project, 't-project');
  setInstructionApprovals(
    new InstructionApprovals({
      storeFile: path.join(test.dir, 'instruction-approvals.json'),
      getSession: () => undefined,
      saveSessions: () => {},
      isTrusted: () => true,
      trust: () => {},
      postOwnerDm: async () => ({ channel: 'D0OWNER', ts: '1' }),
      updateDm: async () => {},
      postThreadNotice: async () => {},
      release: async () => {},
      broadcast: () => {},
    }),
  );
});

afterEach(() => {
  setInstructionApprovals(undefined);
  if (savedAdmins === undefined) delete process.env.ADMIN_USERS;
  else process.env.ADMIN_USERS = savedAdmins;
  resetAdminUsersCache();
  test.close();
});

function setup(taskId: string, audience?: 'admins') {
  const session: Record<string, any> = {
    taskId,
    ownerId: OWNER,
    channelId: 'C0WORK',
    threadRootTs: '100.000',
    threadTs: '100.000',
    activityState: 'waiting',
    actionPanel: {
      waitingForChoice: true,
      choiceMessageTs: '101.000',
      pendingChoice: { kind: 'single', turnId: 't1', choiceTs: '101.000' },
      pendingQuestion: { type: 'user_choice', question: 'Q?', choices: [{ id: '1', label: 'A' }], audience },
    },
  };
  const slackApi = {
    updateMessage: vi.fn().mockResolvedValue(undefined),
    postEphemeral: vi.fn().mockResolvedValue(undefined),
    postMessage: vi.fn().mockResolvedValue({ ts: '102.000' }),
    postSystemMessage: vi.fn().mockResolvedValue({ ts: '102.000' }),
  };
  const messageHandler = vi.fn().mockResolvedValue(undefined);
  const threadPanel = {
    resolveChoice: vi.fn().mockResolvedValue(true),
    clearChoice: vi.fn().mockResolvedValue(undefined),
    attachChoice: vi.fn().mockResolvedValue(undefined),
  };
  const claudeHandler = {
    getSessionByKey: vi.fn().mockReturnValue(session),
    getSession: vi.fn().mockReturnValue(session),
    setActivityStateByKey: vi.fn(),
    saveSessions: vi.fn(),
  };
  const form = {
    formId: 'f1',
    sessionKey: SESSION_KEY,
    channel: 'C0WORK',
    threadTs: '100.000',
    messageTs: '101.000',
    questions: [{ id: 'q1', question: 'Q1?', choices: [{ id: '1', label: 'A' }] }],
    selections: {},
    createdAt: Date.now(),
  };
  const formStore = {
    get: vi.fn(() => form),
    set: vi.fn(),
    delete: vi.fn(),
    getFormsBySession: () => new Map([['f1', form]]),
  };
  const handler = new ChoiceActionHandler(
    { slackApi, claudeHandler, messageHandler, threadPanel } as never,
    formStore as never,
  );
  return { handler, slackApi, messageHandler, threadPanel, session, form };
}

const click = (user: string, value: Record<string, unknown> = {}) => ({
  user: { id: user },
  channel: { id: 'C0WORK' },
  message: { ts: '101.000', thread_ts: '100.000' },
  actions: [
    {
      value: JSON.stringify({
        sessionKey: SESSION_KEY,
        choiceId: '1',
        label: 'A',
        question: 'Q?',
        turnId: 't1',
        ...value,
      }),
    },
  ],
});

describe('a single question of a project’s task', () => {
  it('an admin’s click is no answer: the question stays, the gate is handed it, and they read that its owner is asked', async () => {
    const { handler, threadPanel, messageHandler, slackApi, session } = setup('t-project');
    await handler.handleUserChoice(click(ADMIN));
    expect(threadPanel.resolveChoice).not.toHaveBeenCalled();
    expect(session.actionPanel.pendingQuestion).toBeDefined();
    expect(messageHandler).toHaveBeenCalledTimes(1);
    expect(messageHandler.mock.calls[0][0]).toMatchObject({ user: ADMIN, channel: 'C0WORK', text: '1' });
    expect(messageHandler.mock.calls[0][0]).not.toHaveProperty('questionAnswer');
    expect(slackApi.postEphemeral.mock.calls).toEqual([['C0WORK', ADMIN, expect.stringContaining('승인')]]);
  });

  it('nor is an admin’s answer from the dashboard in admin mode', async () => {
    const { handler, threadPanel, messageHandler } = setup('t-project');
    await handler.handleChoiceFromDashboard(SESSION_KEY, '1', 'A', 'Q?', ADMIN, { adminMode: true });
    expect(threadPanel.resolveChoice).not.toHaveBeenCalled();
    // The gate gets the words without the mark of admin mode, and holds them.
    expect(messageHandler.mock.calls[0][0]).not.toHaveProperty('routeContext');
  });

  it('the owner’s click answers it', async () => {
    const { handler, messageHandler, slackApi } = setup('t-project');
    await handler.handleUserChoice(click(OWNER));
    expect(messageHandler.mock.calls[0][0]).toMatchObject({ user: OWNER, text: '1', questionAnswer: true });
    expect(slackApi.postEphemeral).not.toHaveBeenCalled();
  });

  it('so does someone the project lets in, into all of it or into this task', async () => {
    test.vault.allow(project.id, { userId: 'U0OTHER1', by: OWNER }, 't-project');
    test.vault.allow(project.id, { userId: ADMIN, by: OWNER });
    for (const user of ['U0OTHER1', ADMIN]) {
      const { handler, messageHandler } = setup('t-project');
      await handler.handleUserChoice(click(user));
      expect(messageHandler.mock.calls[0][0]).toMatchObject({ user, text: '1', questionAnswer: true });
    }
  });

  it('in an ordinary task the same admin, whom the owner trusts, answers', async () => {
    const { handler, messageHandler } = setup('t-ordinary');
    await handler.handleUserChoice(click(ADMIN));
    expect(messageHandler.mock.calls[0][0]).toMatchObject({ user: ADMIN, text: '1', questionAnswer: true });
  });
});

describe('a question asked of the admins', () => {
  it('in a project’s task no admin answers it from the approvals list: the owner’s turn does not run on their words', async () => {
    const { handler, messageHandler, session } = setup('t-project', 'admins');
    const claimed = vi.fn();
    expect(isAdminAudienceAnswer(session, ADMIN)).toBe(false);
    await expect(
      handler.handleChoiceFromDashboard(SESSION_KEY, '1', 'A', 'Q?', ADMIN, { adminAnswer: true, onClaimed: claimed }),
    ).rejects.toThrow('Not an admin question');
    expect(claimed).not.toHaveBeenCalled();
    expect(messageHandler).not.toHaveBeenCalled();
    expect(session.actionPanel.pendingQuestion).toBeDefined();
  });

  it('in an ordinary task an admin answers it, as before', async () => {
    const { handler, messageHandler, session } = setup('t-ordinary', 'admins');
    expect(isAdminAudienceAnswer(session, ADMIN)).toBe(true);
    await handler.handleChoiceFromDashboard(SESSION_KEY, '1', 'A', 'Q?', ADMIN, { adminAnswer: true });
    expect(messageHandler.mock.calls[0][0]).toMatchObject({ user: OWNER, text: expect.stringContaining(ADMIN) });
  });
});

describe('a form of a project’s task', () => {
  const acts: [string, (handler: ChoiceActionHandler, body: any) => Promise<void>][] = [
    ['choose', (handler, body) => handler.handleMultiChoice(body)],
    ['edit', (handler, body) => handler.handleEditChoice(body)],
    ['submit', (handler, body) => handler.handleFormSubmit(body)],
    ['reset', (handler, body) => handler.handleFormReset(body)],
    ['submit the recommended', (handler, body) => handler.handleSubmitAllRecommended(body)],
  ];

  it.each(acts)('someone else’s %s is refused with why', async (_act, press) => {
    const { handler, slackApi, messageHandler, form } = setup('t-project');
    await press(handler, click(ADMIN, { formId: 'f1', questionId: 'q1' }));
    expect(slackApi.postEphemeral.mock.calls).toEqual([['C0WORK', ADMIN, FORM_OWNER_ONLY_TEXT]]);
    expect(messageHandler).not.toHaveBeenCalled();
    expect(form.selections).toEqual({});
  });

  it('nor from the dashboard, in admin mode too', async () => {
    const { handler, messageHandler } = setup('t-project');
    for (const opts of [{}, { adminMode: true }]) {
      await expect(handler.handleMultiChoiceFromDashboard(SESSION_KEY, {}, ADMIN, opts)).rejects.toThrow(
        FORM_OWNER_ONLY_ERROR,
      );
      await expect(handler.handleSubmitRecommendedFromDashboard(SESSION_KEY, ADMIN, opts)).rejects.toThrow(
        FORM_OWNER_ONLY_ERROR,
      );
    }
    expect(messageHandler).not.toHaveBeenCalled();
  });
});
