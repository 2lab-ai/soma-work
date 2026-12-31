import { describe, expect, it, vi } from 'vitest';
import { NewHandler } from '../new-handler';

function setup() {
  let session: object | undefined = { taskId: 'task_a', ownerId: 'U1' };
  const turn = { turnEpoch: 4 };
  const deps = {
    turn,
    getFollowupView: () => ({ ...turn }),
    claudeHandler: {
      getSessionKey: vi.fn().mockReturnValue('C1:171.100'),
      getSession: vi.fn(() => session),
      resetSessionContext: vi.fn().mockReturnValue(true),
    },
    requestCoordinator: { isRequestActive: vi.fn().mockReturnValue(false) },
    slackApi: {
      postSystemMessage: vi.fn().mockResolvedValue(undefined),
      removeReaction: vi.fn().mockResolvedValue(undefined),
    },
    contextWindowManager: { cleanupWithReaction: vi.fn(async () => {}) },
    reactionManager: { getOriginalMessage: vi.fn(), getCurrentReaction: vi.fn(), cleanup: vi.fn() },
  };
  const run = (text = 'new') =>
    new NewHandler(deps as never).execute({
      user: 'U1',
      channel: 'C1',
      threadTs: '171.100',
      text,
      say: vi.fn(),
    } as never);
  return { deps, run, replace: () => (session = { taskId: 'task_b', ownerId: 'U1' }) };
}

describe('NewHandler', () => {
  it('ends the conversation of the task it was written in', async () => {
    const { deps, run } = setup();
    expect(await run()).toEqual({ handled: true });
    expect(deps.claudeHandler.resetSessionContext).toHaveBeenCalledTimes(1);
  });

  it('another task that started there while Slack took its time keeps its conversation', async () => {
    const { deps, run, replace } = setup();
    deps.contextWindowManager.cleanupWithReaction.mockImplementation(async () => void replace());
    expect(await run()).toMatchObject({ handled: true, error: expect.any(String) });
    expect(deps.claudeHandler.resetSessionContext).not.toHaveBeenCalled();
    expect(deps.slackApi.postSystemMessage.mock.calls.flat().join()).toContain('전달하지 않았습니다');
  });

  it('a turn that started in the same task meanwhile is not reset under its feet', async () => {
    const { deps, run } = setup();
    deps.contextWindowManager.cleanupWithReaction.mockImplementation(
      async () => void deps.requestCoordinator.isRequestActive.mockReturnValue(true),
    );
    await run();
    expect(deps.claudeHandler.resetSessionContext).not.toHaveBeenCalled();
  });

  it('nor one that only has the thread so far, and gets ready', async () => {
    const { deps, run } = setup();
    deps.contextWindowManager.cleanupWithReaction.mockImplementation(async () => void (deps.turn.turnEpoch += 1));
    await run();
    expect(deps.claudeHandler.resetSessionContext).not.toHaveBeenCalled();
  });

  it.each([
    true,
    false,
  ])('what follows `new` does not go to a task that came while it was confirmed (reset: %s)', async (reset) => {
    const { deps, run, replace } = setup();
    deps.claudeHandler.resetSessionContext.mockReturnValue(reset);
    deps.slackApi.postSystemMessage.mockImplementationOnce(async () => void replace());
    expect(await run('new goal X')).toEqual({ handled: true, error: expect.any(String) });
  });
});
