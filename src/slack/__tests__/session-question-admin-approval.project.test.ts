/**
 * A question asked for admins in a project's task is its owner's to answer, and a project is nobody else's to read:
 * the 관리자 승인 screen, which every admin sees, does not list it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openTestVault, type TestVault } from '../../test-utils/project-vault';
import { sessionQuestionAdminApprovalAdapter } from '../session-question-admin-approval';

vi.mock('../../admin-utils', () => ({ isAdminUser: (userId: string) => userId === 'U0ADMIN1' }));

const session = (taskId: string) =>
  ({
    taskId,
    ownerId: 'U0OWNER1',
    channelId: 'C0WORK',
    threadRootTs: '100.000',
    threadTs: '100.000',
    activityState: 'waiting',
    actionPanel: {
      choiceMessageTs: '101.000',
      pendingChoice: { kind: 'single', turnId: 't1', choiceTs: '101.000', formIds: [], createdAt: 1 },
      pendingQuestion: {
        type: 'user_choice',
        audience: 'admins',
        question: 'Publish the notes?',
        choices: [{ id: 'yes', label: 'Yes' }],
      },
    },
  }) as never;

describe('관리자 승인 — a project’s task', () => {
  let test: TestVault;
  beforeEach(() => {
    test = openTestVault();
  });
  afterEach(() => test.close());

  it('its question is not listed and not answered there; an ordinary task’s is', async () => {
    test.join(test.project('U0OWNER1'), 'task_1');
    const answer = vi.fn(async (..._args: unknown[]) => undefined);
    const adapter = sessionQuestionAdminApprovalAdapter({
      sessions: () => [
        ['C0WORK-100.000', session('task_1')],
        ['C0WORK-200.000', session('task_2')],
      ],
      answer,
    });
    expect((await adapter.pending(0)).map(({ id }) => id)).toEqual(['session_question:C0WORK-200.000~101.000']);
    expect(await adapter.answer('C0WORK-100.000~101.000', 'yes', 'U0ADMIN1')).toMatchObject({ ok: false });
    expect(answer).not.toHaveBeenCalled();
    expect(await adapter.answer('C0WORK-200.000~101.000', 'yes', 'U0ADMIN1')).toMatchObject({ ok: true });
  });
});
