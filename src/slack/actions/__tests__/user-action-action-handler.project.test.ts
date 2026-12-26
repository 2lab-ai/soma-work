/** A user action of a project's task is its owner's alone, and the refusal says so (nobody is let in there). */
import type { UserActionRecord } from 'somalib/user-action/user-action';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { projectRefusal } from '../../../projects/turn';
import { openTestVault, type TestVault } from '../../../test-utils/project-vault';
import type { ConversationSession } from '../../../types';
import { USER_ACTION_DONE_ACTION_ID } from '../../user-action-card';
import { USER_ACTION_OWNER_ONLY_TEXT, UserActionActionHandler } from '../user-action-action-handler';

let test: TestVault;
beforeEach(() => {
  test = openTestVault();
});
afterEach(() => test.close());

async function refusedText(taskId: string): Promise<unknown> {
  const session = {
    ownerId: 'U0OWNER1',
    channelId: 'C1',
    threadTs: '1.0',
    taskId,
    userActions: [{ id: 'ua_1', status: 'pending' } as UserActionRecord],
  } as ConversationSession;
  const postEphemeral = vi.fn(async (_channel: string, _user: string, _text: string) => undefined);
  const handler = new UserActionActionHandler({
    slackApi: { postMessage: vi.fn(), updateMessage: vi.fn(), postEphemeral },
    getSessionByKey: () => session,
    persistAndBroadcast: vi.fn(),
    mayAnswer: () => false,
    messageHandler: vi.fn(),
  });
  await handler.handleResolve(
    {
      user: { id: 'U0OTHER1' },
      channel: { id: 'C1' },
      actions: [{ action_id: USER_ACTION_DONE_ACTION_ID, value: JSON.stringify({ sessionKey: 'C1:1.0', id: 'ua_1' }) }],
    },
    vi.fn(),
  );
  return postEphemeral.mock.calls[0]?.[2];
}

it('names the owner in a project’s task, and the approved people in an ordinary one', async () => {
  test.join(test.project('U0OWNER1'), 't-project');
  expect(await refusedText('t-project')).toBe(projectRefusal('not-owner').text);
  expect(await refusedText('t-ordinary')).toBe(USER_ACTION_OWNER_ONLY_TEXT);
});
