/** The launcher hands the project to the pipeline on the first message's event: the new card joins it there. */
import { describe, expect, it, vi } from 'vitest';
import type { NewTaskSubmission } from '../new-task';
import { launchNewTask, type NewTaskLaunchDeps } from '../new-task-launcher';

const PROJECT = 'p-0123456789abcdef';

async function launchedEvent(projectId?: string) {
  const handleMessage = vi.fn(async () => {});
  const deps = {
    postMessage: async () => ({ ts: '1792735000.000100' }),
    getUserName: async () => 'Owner',
    uploadFiles: async () => [],
    postThreadNotice: async () => {},
    getPermalink: async () => 'https://slack.example/p1',
    getSessionKey: (channel: string, threadTs: string) => `${channel}:${threadTs}`,
    hasSession: () => handleMessage.mock.calls.length > 0,
    onStartRefused: () => () => {},
    handleMessage,
    makeSay: () => async () => ({ ts: 'say' }),
    sleep: async () => {},
    acceptTimeoutMs: 50,
  } as unknown as NewTaskLaunchDeps;
  const submission: NewTaskSubmission = {
    requestId: 'req-0123456789',
    prompt: 'Write the release notes',
    nickname: 'opus[1m]',
    model: 'claude-opus-5-5[1m]',
    effort: 'xhigh',
    channelId: 'C0WORK',
    autogoal: false,
    autoz: false,
    attachments: [],
    ...(projectId ? { projectId } : {}),
  };
  await launchNewTask('U0OWNER1', submission, deps);
  expect(handleMessage).toHaveBeenCalledTimes(1);
  return (handleMessage.mock.calls as unknown[][])[0][0];
}

describe('launchNewTask in a project', () => {
  it('the event carries the project', async () => {
    expect(await launchedEvent(PROJECT)).toMatchObject({ user: 'U0OWNER1', projectId: PROJECT });
  });

  it('an ordinary task’s has none', async () => {
    expect(await launchedEvent()).not.toHaveProperty('projectId');
  });
});
