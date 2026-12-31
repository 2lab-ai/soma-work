/** A typed answer to a project task's question, from someone the project has not let in: as in any task, it waits. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setInstructionApprovals } from '../../../instruction-approval';
import { openTestVault, type TestVault } from '../../../test-utils/project-vault';
import { ChoiceActionHandler } from '../choice-action-handler';
import { FormActionHandler } from '../form-action-handler';

const OWNER = 'U0OWNER1';
const SESSION_KEY = 'C0WORK:100.000';

let test: TestVault;

beforeEach(() => {
  test = openTestVault();
  test.join(test.project(OWNER), 't-project');
  setInstructionApprovals({
    allows: ({ senderId }: { senderId: string }) => senderId === OWNER,
  } as never);
});

afterEach(() => {
  setInstructionApprovals(undefined);
  test.close();
});

function setup(taskId: string) {
  const question = { type: 'user_choice', question: 'Q?', choices: [{ id: '1', label: 'A' }] };
  const session: Record<string, any> = {
    taskId,
    ownerId: OWNER,
    channelId: 'C0WORK',
    threadTs: '100.000',
    activityState: 'waiting',
    actionPanel: {
      waitingForChoice: true,
      choiceMessageTs: '101.000',
      pendingChoice: { kind: 'single', turnId: 't1', choiceTs: '101.000' },
      pendingQuestion: question,
    },
  };
  const slackApi = {
    postEphemeral: vi.fn().mockResolvedValue(undefined),
    updateMessage: vi.fn().mockResolvedValue(undefined),
    postMessage: vi.fn().mockResolvedValue({ ts: '102.000' }),
  };
  const messageHandler = vi.fn().mockResolvedValue(undefined);
  const claudeHandler = { getSessionByKey: () => session, setActivityStateByKey: vi.fn() };
  const choiceHandler = new ChoiceActionHandler({ slackApi, claudeHandler, messageHandler } as never, {} as never);
  vi.spyOn(choiceHandler, 'refuseAnswered').mockResolvedValue(false);
  const handler = new FormActionHandler(
    { slackApi, claudeHandler, messageHandler, threadPanel: { resolveChoice: vi.fn(), clearChoice: vi.fn() } } as never,
    { get: () => undefined, set() {}, delete() {} } as never,
    choiceHandler,
  );
  const submit = (type: 'single' | 'multi', user: string) =>
    handler.handleCustomInputSubmit(
      { user: { id: user } },
      {
        private_metadata: JSON.stringify({
          sessionKey: SESSION_KEY,
          question: 'Q?',
          channel: 'C0WORK',
          messageTs: '101.000',
          threadTs: '100.000',
          type,
          formId: 'f1',
          questionId: 'q1',
          turnId: 't1',
        }),
        state: { values: { custom_input_block: { custom_input_text: { value: 'my words' } } } },
      },
    );
  return { submit, slackApi, messageHandler, session };
}

describe('FormActionHandler in a project’s task', () => {
  it.each([
    't-project',
    't-ordinary',
  ])('%s: the words wait for its owner’s approval, and the question stays', async (taskId) => {
    const { submit, slackApi, messageHandler, session } = setup(taskId);
    await submit('single', 'U0OTHER1');
    expect(messageHandler).toHaveBeenCalledTimes(1);
    expect(messageHandler.mock.calls[0][0]).toMatchObject({ user: 'U0OTHER1', text: 'my words' });
    expect(messageHandler.mock.calls[0][0]).not.toHaveProperty('questionAnswer');
    expect(slackApi.postEphemeral).toHaveBeenCalledWith('C0WORK', 'U0OTHER1', expect.stringContaining('승인'));
    expect(session.actionPanel.pendingQuestion).toBeDefined();
  });

  it('a form is its owner’s to fill', async () => {
    const { submit, slackApi, messageHandler } = setup('t-project');
    await submit('multi', 'U0OTHER1');
    expect(messageHandler).not.toHaveBeenCalled();
    expect(slackApi.postEphemeral).toHaveBeenCalledTimes(1);
  });
});
