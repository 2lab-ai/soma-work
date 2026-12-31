/** The launcher hands the project to the pipeline on the first message's event: the new card joins it there. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ADMIN_MODE_ROUTE } from '../../instruction-approval';
import type { NewTaskSubmission } from '../new-task';
import { launchNewTask, type NewTaskLaunchDeps } from '../new-task-launcher';

const PROJECT = 'p-0123456789abcdef';

const submissionOf = (change: Partial<NewTaskSubmission> = {}): NewTaskSubmission => ({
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
});
const depsOf = (fake: object = {}) =>
  ({
    postMessage: async () => ({ ts: '1792735000.000100' }),
    getUserName: async () => 'Owner',
    uploadFiles: async () => [],
    postThreadNotice: async () => {},
    getPermalink: async () => 'https://slack.example/p1',
    getSessionKey: (channel: string, threadTs: string) => `${channel}:${threadTs}`,
    hasSession: () => true,
    onStartRefused: () => () => {},
    keepThread: () => () => {},
    handleMessage: async () => {},
    makeSay: () => async () => ({ ts: 'say' }),
    sleep: async () => {},
    acceptTimeoutMs: 50,
    ...fake,
  }) as unknown as NewTaskLaunchDeps;

async function launch(change: Partial<NewTaskSubmission> = {}, starts = true) {
  const handleMessage = vi.fn(async () => {});
  const postMessage = vi.fn(async (..._message: unknown[]) => ({ ts: '1792735000.000100' }));
  const hasSession = () => starts && handleMessage.mock.calls.length > 0;
  const result = await launchNewTask(
    'U0OWNER1',
    submissionOf(change),
    depsOf({ handleMessage, postMessage, hasSession }),
  );
  expect(handleMessage).toHaveBeenCalledTimes(1);
  return { result, event: (handleMessage.mock.calls as unknown[][])[0][0], root: postMessage.mock.calls[0] };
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

  describe('its thread', () => {
    const KEY = 'C0WORK:1792735000.000100';
    /** Something that is over when the test says so. */
    function later<T>() {
      let done = (_value: T) => {};
      const promise = new Promise<T>((resolve) => {
        done = resolve;
      });
      return { promise, done };
    }
    let kept: Set<string>;
    const keepThread = (sessionKey: string) => {
      kept.add(sessionKey);
      return () => void kept.delete(sessionKey);
    };
    beforeEach(() => {
      kept = new Set();
    });

    it('is kept for it from its first post on, and also after the launch has answered, until the start is taken', async () => {
      const echo = later<{ ts: string }>();
      const taken = later<void>();
      const postMessage = vi.fn(async (..._message: unknown[]) => ({ ts: '1792735000.000100' }));
      postMessage.mockResolvedValueOnce({ ts: '1792735000.000100' });
      postMessage.mockImplementationOnce(() => echo.promise);
      const handleMessage = vi.fn(() => taken.promise);
      const launched = launchNewTask('U0OWNER1', submissionOf({ projectId: PROJECT }), {
        ...depsOf({ postMessage, handleMessage, keepThread }),
        hasSession: () => false,
        acceptTimeoutMs: 5,
      } as NewTaskLaunchDeps);
      // The instruction is still being posted.
      await vi.waitFor(() => expect(postMessage).toHaveBeenCalledTimes(2));
      expect([...kept]).toEqual([KEY]);
      expect(handleMessage).not.toHaveBeenCalled();
      echo.done({ ts: '2' });
      // Nothing has taken the start yet, and whoever asked is told so.
      expect((await launched).status).toBe('starting');
      expect([...kept]).toEqual([KEY]);
      taken.done();
      await vi.waitFor(() => expect([...kept]).toEqual([]));
    });

    it('is given back at once when no start comes of it, before the thread is told', async () => {
      const seen: string[][] = [];
      const uploadFiles = vi.fn(async () => {
        seen.push([...kept]);
        throw new Error('no upload');
      });
      const postThreadNotice = vi.fn(async () => void seen.push([...kept]));
      const handleMessage = vi.fn(async () => {});
      const attachments = [{ name: 'a.txt' }] as unknown as NewTaskSubmission['attachments'];
      const deps = depsOf({ uploadFiles, postThreadNotice, keepThread, handleMessage });
      await expect(
        launchNewTask('U0OWNER1', submissionOf({ projectId: PROJECT, attachments }), deps),
      ).rejects.toMatchObject({ statusCode: 502 });
      expect(seen).toEqual([[KEY], []]);
      expect(handleMessage).not.toHaveBeenCalled();
    });

    it('is given back when the start fails later, whether or not Slack takes the word of it', async () => {
      const taken = later<void>();
      const failed = taken.promise.then(() => Promise.reject(new Error('no card')));
      const postThreadNotice = vi.fn(() => new Promise(() => {}));
      const launched = await launchNewTask('U0OWNER1', submissionOf({ projectId: PROJECT }), {
        ...depsOf({ handleMessage: () => failed, postThreadNotice, keepThread }),
        hasSession: () => false,
        acceptTimeoutMs: 5,
      } as unknown as NewTaskLaunchDeps);
      expect(launched.status).toBe('starting');
      expect([...kept]).toEqual([KEY]);
      taken.done();
      await vi.waitFor(() => expect(postThreadNotice).toHaveBeenCalledTimes(1));
      expect([...kept]).toEqual([]);
    });

    it('of an ordinary task is not kept', async () => {
      const keep = vi.fn(() => () => {});
      await launchNewTask('U0OWNER1', submissionOf(), depsOf({ keepThread: keep }));
      expect(keep).not.toHaveBeenCalled();
    });
  });
});
