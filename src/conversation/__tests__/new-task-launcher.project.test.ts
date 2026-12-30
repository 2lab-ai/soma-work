/** The launcher hands the project to the pipeline on the first message's event: the new card joins it there. */
import { describe, expect, it, vi } from 'vitest';
import { ADMIN_MODE_ROUTE } from '../../instruction-approval';
import type { NewTaskSubmission } from '../new-task';
import { launchNewTask, type NewTaskLaunchDeps } from '../new-task-launcher';

const PROJECT = 'p-0123456789abcdef';

async function launch(change: Partial<NewTaskSubmission> = {}, starts = true, fake: Partial<NewTaskLaunchDeps> = {}) {
  const steps: string[] = [];
  const handleMessage = vi.fn(async () => void steps.push('start'));
  const postMessage = vi.fn(async (..._message: unknown[]) => ({ ts: '1792735000.000100' }));
  const deps = {
    postMessage,
    getUserName: async () => 'Owner',
    uploadFiles: async () => [],
    postThreadNotice: async () => {},
    getPermalink: async () => 'https://slack.example/p1',
    getSessionKey: (channel: string, threadTs: string) => `${channel}:${threadTs}`,
    hasSession: () => starts && handleMessage.mock.calls.length > 0,
    onStartRefused: () => () => {},
    keepThread: (sessionKey: string) => {
      steps.push(`keep ${sessionKey}`);
      return () => void steps.push('let go');
    },
    handleMessage,
    makeSay: () => async () => ({ ts: 'say' }),
    sleep: async () => {},
    acceptTimeoutMs: 50,
    ...fake,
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
    ...change,
  };
  const result = await launchNewTask('U0OWNER1', submission, deps).catch((error: Error) => ({ steps, error }) as never);
  if ('error' in result) return { steps } as never;
  expect(handleMessage).toHaveBeenCalledTimes(1);
  return { steps, result, event: (handleMessage.mock.calls as unknown[][])[0][0], root: postMessage.mock.calls[0] };
}

describe('launchNewTask in a project', () => {
  it('the event carries the project', async () => {
    expect((await launch({ projectId: PROJECT })).event).toMatchObject({ user: 'U0OWNER1', projectId: PROJECT });
  });

  it('an ordinary task’s has none', async () => {
    expect((await launch()).event).not.toHaveProperty('projectId');
  });

  it('of someone its owner is asked for: held, with no session to wait for', async () => {
    const { event, result } = await launch({ projectId: PROJECT, unasked: 'ask' }, false);
    expect(result).toMatchObject({ status: 'held', channel: 'C0WORK', permalink: 'https://slack.example/p1' });
    expect(event).not.toHaveProperty('routeContext.adminModeInstruction');
    // Let in meanwhile, it runs.
    expect((await launch({ projectId: PROJECT, unasked: 'ask' })).result.status).toBe('running');
  });

  it('of an admin in 관리자 모드: said to the pipeline, which then asks nobody', async () => {
    const { event, result } = await launch({ projectId: PROJECT, unasked: 'admin' });
    expect(result.status).toBe('running');
    expect(event).toMatchObject({ routeContext: ADMIN_MODE_ROUTE });
  });

  it('of the project’s chat: under the order’s number and title, whatever else the person has open', async () => {
    const { event, root } = await launch({
      projectId: PROJECT,
      projectOrder: { id: 'o-0123456789abcdef', title: 'Paint it', letInBy: 'U0OWNER2' },
    });
    // The thread's header says it too, and not the start of the instruction.
    expect(JSON.stringify(root)).toContain('Paint it');
    expect(JSON.stringify(root)).not.toContain('release notes');
    expect(event).toMatchObject({
      taskTitle: 'Paint it',
      dashboardClientRef: 'o-0123456789abcdef',
      routeContext: { skipAutoBotThread: true, userTaskSameWorkOk: true, projectLetInBy: 'U0OWNER2' },
    });
  });

  it('its thread is kept for it from the first post until it started, or did not', async () => {
    const kept = 'keep C0WORK:1792735000.000100';
    expect((await launch({ projectId: PROJECT })).steps).toEqual([kept, 'start', 'let go']);
    const attachments = [{ name: 'a.txt' }] as unknown as NewTaskSubmission['attachments'];
    const uploadFiles = async () => {
      throw new Error('no upload');
    };
    expect((await launch({ projectId: PROJECT, attachments }, true, { uploadFiles })).steps).toEqual([kept, 'let go']);
    expect((await launch()).steps).toEqual(['start']);
  });
});
