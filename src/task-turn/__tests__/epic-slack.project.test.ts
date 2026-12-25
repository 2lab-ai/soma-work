/** An epic and its owner's project tasks: they are not found, not by their titles either, and not adopted. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Project } from '../../projects/vault';
import { openTestVault, type TestVault } from '../../test-utils/project-vault';
import { createSlackEpicHost } from '../epic-slack';

const OWNER = 'U0OWNER1';
const NOW = Date.parse('2026-11-06T15:30:00Z');

let test: TestVault;
let project: Project;

beforeEach(() => {
  test = openTestVault();
  project = test.project(OWNER);
  test.join(project, 't-project');
});

afterEach(() => test.close());

const session = (taskId: string, extra: object = {}) => ({
  taskId,
  ownerId: OWNER,
  channelId: 'C0WORK',
  threadTs: `${taskId}.0`,
  title: `Release notes ${taskId}`,
  activityState: 'idle',
  startedAt: NOW,
  lastActivity: new Date(NOW),
  ...extra,
});

function found(query: object = {}) {
  const epic = session('t-epic', { kind: 'epic' });
  const sessions = [epic, session('t-project'), session('t-ordinary')];
  const host = createSlackEpicHost({
    getSessionByTaskId: (id: string) => sessions.find((s) => s.taskId === id),
    getChildTasks: () => [],
    getAllSessions: () => new Map(sessions.map((s) => [`${s.channelId}-${s.threadTs}`, s])),
    adoptEpicChild: vi.fn(),
    keyOf: (s: { channelId: string; threadTs: string }) => `${s.channelId}-${s.threadTs}`,
    gate: { refusal: () => undefined, record: () => {} },
    logger: { info() {}, warn() {} },
    timezone: 'Asia/Seoul',
    now: () => NOW,
  } as never);
  return JSON.stringify(host.findTasks(epic as never, query));
}

describe('find_tasks and a project’s task', () => {
  it('lists the owner’s ordinary task and says nothing of the project’s', () => {
    const listed = found();
    expect(listed).toContain('t-ordinary');
    expect(listed).not.toContain('t-project');
    expect(found({ query: 'release t-project' })).not.toContain('t-project');
    expect(found({ day: 'today' })).not.toContain('t-project');
  });

  it.each([
    ['archived', () => void test.vault.setArchived(project.id, true)],
    ['deleted', () => void test.vault.delete(project.id)],
  ])('nor when the project is %s', (_state, change) => {
    change();
    expect(found()).not.toContain('t-project');
  });
});
