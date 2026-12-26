/**
 * An instruction the model proposed in a turn another person started: they may confirm it in an ordinary task, and no
 * more once the task is in a project, where only the owner says what it is told.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openTestVault, type TestVault } from '../../../test-utils/project-vault';
import { InstructionConfirmActionHandler } from '../instruction-confirm-action-handler';

const OWNER = 'U0OWNER1';
const OTHER = 'U0OTHER1';

let test: TestVault;

beforeEach(() => {
  test = openTestVault();
  test.join(test.project(OWNER), 't-project');
});

afterEach(() => test.close());

function setup(taskId: string) {
  const session: Record<string, unknown> = { taskId, ownerId: OWNER, channelId: 'C0WORK', threadTs: '100.000' };
  const updateSessionResources = vi.fn(() => ({ ok: true }));
  const entry = {
    requestId: 'r1',
    sessionKey: 'C0WORK-100.000',
    channelId: 'C0WORK',
    threadTs: '100.000',
    messageTs: '101.000',
    request: { instructionOperations: [{ action: 'add', text: 'x' }] },
    createdAt: 1,
    requesterId: OTHER,
  };
  const store = { get: () => entry, delete: vi.fn() };
  const handler = new InstructionConfirmActionHandler({
    slackApi: { updateMessage: vi.fn(async () => {}) },
    claudeHandler: { getSessionByKey: () => session, updateSessionResources },
    store,
  } as never);
  const press = (button: 'handleYes' | 'handleNo', user: string) =>
    handler[button]({ user: { id: user }, actions: [{ value: 'r1' }] }, vi.fn());
  return { press, session, store, updateSessionResources };
}

describe('InstructionConfirmActionHandler in a project’s task', () => {
  it('the person whose turn proposed it neither confirms nor rejects it', async () => {
    const { press, session, store, updateSessionResources } = setup('t-project');
    await press('handleYes', OTHER);
    await press('handleNo', OTHER);
    expect(updateSessionResources).not.toHaveBeenCalled();
    expect(session.pendingInstructionRejection).toBeUndefined();
    expect(store.delete).not.toHaveBeenCalled();
  });

  it('the owner does', async () => {
    const { press, updateSessionResources } = setup('t-project');
    await press('handleYes', OWNER);
    expect(updateSessionResources).toHaveBeenCalledTimes(1);
  });

  it('in an ordinary task that person does too, as before', async () => {
    const { press, updateSessionResources } = setup('t-ordinary');
    await press('handleYes', OTHER);
    expect(updateSessionResources).toHaveBeenCalledTimes(1);
  });
});
