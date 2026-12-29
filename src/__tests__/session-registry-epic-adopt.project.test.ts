/** `adoptEpicChild` refuses a project's task and changes nothing: the task stays in its project, for good. */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { TEST_DATA_DIR } = vi.hoisted(() => {
  const os2 = require('node:os');
  const path2 = require('node:path');
  return { TEST_DATA_DIR: path2.join(os2.tmpdir(), `soma-work-epic-adopt-project-${process.pid}`) };
});

vi.mock('../env-paths', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../env-paths')>()),
  DATA_DIR: TEST_DATA_DIR,
}));

import { __resetSessionLifecyclePolicyForTests } from '../session-lifecycle-policy';
import { SessionRegistry } from '../session-registry';
import { openTestVault, type TestVault } from '../test-utils/project-vault';

const OWNER = 'U0OWNER1';

let test: TestVault;

beforeEach(() => {
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
  fs.mkdirSync(path.join(TEST_DATA_DIR, 'archives'), { recursive: true });
  __resetSessionLifecyclePolicyForTests(path.join(TEST_DATA_DIR, 'session-lifecycle.json'));
  test = openTestVault();
});

afterEach(() => {
  test.close();
  __resetSessionLifecyclePolicyForTests();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
});

function world() {
  const registry = new SessionRegistry();
  const epic = registry.createSession(OWNER, 'Owner', 'C0EPIC', '1700000000.000100');
  registry.makeEpic(registry.getSessionKey('C0EPIC', '1700000000.000100'));
  const epicId = epic.taskId as string;
  registry.setEpicPlan(epicId, { nodes: [{ id: 'docs', title: 'Docs', kind: 'issue' }] }, 'epic');
  const task = registry.createSession(OWNER, 'Owner', 'C0WORK', '1700000001.000100');
  return { registry, epic, epicId, task, taskId: task.taskId as string };
}

describe('SessionRegistry.adoptEpicChild and a project’s task', () => {
  it('refuses it by name of the reason; the task and the epic are as they were', () => {
    const { registry, epic, epicId, task, taskId } = world();
    test.join(test.project(OWNER), taskId);
    const refused = registry.adoptEpicChild(epicId, taskId, 'docs');
    expect(refused).toMatchObject({ ok: false, code: 'in-a-project' });
    expect(task.parentTaskId).toBeUndefined();
    expect(task.planNodeId).toBeUndefined();
    expect(epic.childTaskIds ?? []).toEqual([]);
    expect(registry.getChildTasks(epicId)).toEqual([]);
    expect(test.vault.membershipOf(taskId)?.kind).toBe('project');
  });

  it('refuses it when nothing can be told of its project', () => {
    const { registry, epicId, taskId } = world();
    test.breakVault();
    expect(registry.adoptEpicChild(epicId, taskId, 'docs')).toMatchObject({ ok: false, code: 'in-a-project' });
  });

  it('adopts the same owner’s ordinary task, as before', () => {
    const { registry, epicId, task, taskId } = world();
    expect(registry.adoptEpicChild(epicId, taskId, 'docs')).toEqual({ ok: true });
    expect(task.parentTaskId).toBe(epicId);
  });
});
