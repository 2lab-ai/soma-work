/**
 * An instruction the model proposed in a turn another person started: they may confirm it for that task, in a project
 * too, for their turn ran only because its owner had let them in. Nobody else may.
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

describe.each(['t-project', 't-ordinary'])('InstructionConfirmActionHandler, %s', (taskId) => {
  it('the owner and the person whose turn proposed it answer it', async () => {
    for (const who of [OWNER, OTHER]) {
      const { press, updateSessionResources } = setup(taskId);
      await press('handleYes', who);
      expect(updateSessionResources, who).toHaveBeenCalledTimes(1);
    }
  });

  it('nobody else does', async () => {
    const { press, store, updateSessionResources } = setup(taskId);
    await press('handleYes', 'U0THIRD1');
    await press('handleNo', 'U0THIRD1');
    expect(updateSessionResources).not.toHaveBeenCalled();
    expect(store.delete).not.toHaveBeenCalled();
  });
});
