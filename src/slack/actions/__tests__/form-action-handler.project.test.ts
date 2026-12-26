/** A typed answer to a project task's question: only its owner's is taken, and nobody is told that the owner was asked. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setInstructionApprovals } from '../../../instruction-approval';
import { projectRefusal } from '../../../projects/turn';
import { openTestVault, type TestVault } from '../../../test-utils/project-vault';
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
      pendingChoice: { kind: 'single', turnId: 't1' },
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
  const handler = new FormActionHandler(
    { slackApi, claudeHandler, messageHandler, threadPanel: { resolveChoice: vi.fn(), clearChoice: vi.fn() } } as never,
    { get: () => undefined, set() {}, delete() {} } as never,
    { refuseAnswered: async () => false } as never,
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
  it.each(['single', 'multi'] as const)('a %s question: someone else reads that only the owner may', async (type) => {
    const { submit, slackApi, messageHandler, session } = setup('t-project');
    await submit(type, 'U0OTHER1');
    expect(slackApi.postEphemeral.mock.calls).toEqual([['C0WORK', 'U0OTHER1', projectRefusal('not-owner').text]]);
    expect(messageHandler).not.toHaveBeenCalled();
    expect(session.actionPanel.pendingQuestion).toBeDefined();
  });

  it('in an ordinary task the words wait for the owner’s approval, as before', async () => {
    const { submit, slackApi, messageHandler } = setup('t-ordinary');
    await submit('single', 'U0OTHER1');
    expect(messageHandler).toHaveBeenCalledTimes(1);
    expect(slackApi.postEphemeral).toHaveBeenCalledWith('C0WORK', 'U0OTHER1', expect.stringContaining('승인'));
  });
});
