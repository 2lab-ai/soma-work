/**
 * `memory` in a project task's thread: the owner's personal memory is neither shown (the thread is what the task
 * reads) nor changed there. Everywhere else the command is as it was.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openTestVault, type TestVault } from '../../../test-utils/project-vault';
import { addMemory, clearAllMemory, loadMemory } from '../../../user-memory-store';
import { MemoryHandler } from '../memory-handler';
import type { CommandContext } from '../types';

const OWNER = 'U0OWNER1';

let test: TestVault;

beforeEach(() => {
  test = openTestVault();
  test.join(test.project(OWNER), 't-project');
  clearAllMemory(OWNER);
  addMemory(OWNER, 'memory', 'A private note');
});

afterEach(() => {
  clearAllMemory(OWNER);
  test.close();
});

async function send(text: string, taskId: string | undefined, threadTs = '100.000') {
  const getSession = vi.fn(() => (taskId ? { taskId, ownerId: OWNER } : undefined));
  const say = vi.fn().mockResolvedValue({ ts: '1' });
  const getSessionKey = (channel: string, ts: string) => `${channel}-${ts}`;
  const handler = new MemoryHandler({ claudeHandler: { getSession, getSessionKey } } as never);
  expect(handler.canHandle(text)).toBe(true);
  const ctx = { user: OWNER, channel: 'C0WORK', threadTs, text, say } as unknown as CommandContext;
  expect(await handler.execute(ctx)).toEqual({ handled: true });
  expect(getSession).toHaveBeenCalledWith('C0WORK', threadTs);
  return say.mock.calls.map(([message]) => message);
}

describe('MemoryHandler in a project’s task', () => {
  it.each([
    'memory',
    'memory show',
    'memory save user Likes tea',
    'memory save memory Another note',
    'memory clear',
    'memory clear 1',
    'memory pages',
    'memory search note',
    'memory help',
  ])('`%s`: nothing is shown or changed, and the person reads where to go', async (text) => {
    const said = await send(text, 't-project');
    expect(said).toHaveLength(1);
    expect(said[0]).toMatchObject({
      thread_ts: '100.000',
      text: expect.stringMatching(/프로젝트.*대시보드.*다른 스레드/),
    });
    expect(JSON.stringify(said)).not.toContain('A private note');
    expect(loadMemory(OWNER, 'memory').entries).toEqual(['A private note']);
    expect(loadMemory(OWNER, 'user').entries).toEqual([]);
  });

  it('refuses while the project cannot be read, too', async () => {
    test.breakVault();
    const [said] = await send('memory clear', 't-project');
    expect(said.text).toContain('⛔');
    expect(loadMemory(OWNER, 'memory').entries).toEqual(['A private note']);
  });

  it.each([
    'memory',
    'memory search note',
    'memory clear',
  ])('`%s`: the same after the task was closed, as the next one in its thread goes on in the project', async (text) => {
    const said = await send(text, undefined);
    expect(said).toEqual([expect.objectContaining({ text: expect.stringMatching(/^⛔ 프로젝트/) })]);
    expect(JSON.stringify(said)).not.toContain('A private note');
    expect(loadMemory(OWNER, 'memory').entries).toEqual(['A private note']);
  });

  it.each([
    ['an ordinary task', 't-ordinary', '100.000'],
    ['a thread without a task', undefined, '200.000'],
  ])('works in %s', async (_where, taskId, threadTs) => {
    expect(JSON.stringify(await send('memory', taskId, threadTs))).toContain('A private note');
    await send('memory save memory Another note', taskId, threadTs);
    expect(loadMemory(OWNER, 'memory').entries).toEqual(['A private note', 'Another note']);
  });
});
