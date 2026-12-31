import { describe, expect, it, vi } from 'vitest';
import { EventRouter, type EventRouterDeps, withoutHostOnlyFields } from '../event-router';

/** `projectId` puts a new task into a project of the person's. Only the dashboard's launcher sets it. */
describe('a Slack event that names a project', () => {
  const claimed = {
    user: 'U1',
    channel: 'C1',
    ts: '1.1',
    text: 'hi',
    projectId: 'p-0123456789abcdef',
  };

  it('loses it, and the caller’s object stays as it was', () => {
    expect(withoutHostOnlyFields(claimed)).toEqual({ user: 'U1', channel: 'C1', ts: '1.1', text: 'hi' });
    expect(claimed.projectId).toBe('p-0123456789abcdef');
  });

  it('reaches the pipeline without it', async () => {
    const app = { message: vi.fn(), event: vi.fn(), command: vi.fn() };
    const handled = vi.fn(async () => undefined);
    const router = new EventRouter(
      app as any,
      {
        slackApi: {
          getBotUserId: vi.fn(async () => 'B1'),
          getChannelInfo: vi.fn(async () => ({ name: 'general' })),
          addReaction: vi.fn(async () => true),
        },
        claudeHandler: {
          getSession: vi.fn(() => ({ ownerId: 'U1' })),
          findSessionsBySourceThread: vi.fn(() => []),
          setExpiryCallbacks: vi.fn(),
        },
        sessionManager: {},
        actionHandlers: { registerHandlers: vi.fn() },
      } as unknown as EventRouterDeps,
      handled as any,
    );
    await (router as any).messageHandler({ ...claimed }, vi.fn());
    router.cleanup();
    expect(handled).toHaveBeenCalledWith(
      { user: 'U1', saidBy: 'U1', channel: 'C1', ts: '1.1', text: 'hi' },
      expect.any(Function),
    );
  });
});
