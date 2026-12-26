/** Moving a project's task to another channel, or on in a new thread here, keeps it in its project. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Project } from '../../../projects/vault';
import { projectVault } from '../../../projects/vault';
import { openTestVault, type TestVault } from '../../../test-utils/project-vault';
import { ChannelRouteActionHandler } from '../channel-route-action-handler';

const OWNER = 'U0OWNER1';
let test: TestVault;
let project: Project;
beforeEach(() => {
  test = openTestVault();
  project = test.project(OWNER);
  test.join(project, 't-project');
});
afterEach(() => test.close());

function setup(taskId: string | undefined) {
  const claudeHandler = {
    getSessionKey: (channel: string, thread: string) => `${channel}:${thread}`,
    getSessionByKey: vi.fn(() => (taskId ? { taskId, ownerId: OWNER } : undefined)),
    terminateSession: vi.fn(),
    setBotThread: vi.fn(),
  };
  const messageHandler = vi.fn(async (_event: { projectId?: string }) => undefined);
  const slackApi = {
    deleteMessage: vi.fn(async () => undefined),
    postMessage: vi.fn(async () => ({ ts: '9.9' })),
    getUserName: vi.fn(async () => 'Owner'),
  };
  const handler = new ChannelRouteActionHandler({ slackApi, claudeHandler, messageHandler } as any);
  const respond = vi.fn(async (_answer: { text: string }) => undefined);
  const value = {
    targetChannel: 'C2',
    targetChannelName: 'dev',
    originalChannel: 'C1',
    originalTs: '1.0',
    originalThreadTs: '1.0',
    advisoryTs: '1.1',
    userMessage: 'go on',
    userId: OWNER,
  };
  const body = { user: { id: OWNER }, actions: [{ value: JSON.stringify(value) }] };
  return { handler, claudeHandler, messageHandler, slackApi, respond, body };
}

describe.each(['handleMove', 'handleStay'] as const)('%s', (press) => {
  it('a project’s task starts in its project in the new thread', async () => {
    const { handler, messageHandler, claudeHandler, respond, body } = setup('t-project');
    await handler[press](body, respond);
    expect(claudeHandler.terminateSession).toHaveBeenCalledWith('C1:1.0');
    expect(messageHandler.mock.calls[0][0].projectId).toBe(project.id);
  });

  it.each([undefined, 't-ordinary'])('an ordinary task (%s) names none', async (taskId) => {
    const { handler, messageHandler, respond, body } = setup(taskId);
    await handler[press](body, respond);
    expect(messageHandler.mock.calls[0][0]).not.toHaveProperty('projectId');
  });

  it('a deleted project’s task goes nowhere: nothing is ended or removed, and the person is told', async () => {
    projectVault().delete(project.id);
    const { handler, messageHandler, claudeHandler, slackApi, respond, body } = setup('t-project');
    await handler[press](body, respond);
    expect(messageHandler).not.toHaveBeenCalled();
    expect(claudeHandler.terminateSession).not.toHaveBeenCalled();
    expect(slackApi.deleteMessage).not.toHaveBeenCalled();
    expect(respond.mock.calls[0][0]).toMatchObject({ text: expect.stringContaining('삭제') });
  });
});
