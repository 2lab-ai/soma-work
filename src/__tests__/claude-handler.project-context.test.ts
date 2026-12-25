/**
 * What a turn's model-command server is told of the task's project: the host's word alone. A project that was deleted
 * or cannot be read is named too, so that the server opens neither its memory nor the person's own.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ClaudeHandler } from '../claude-handler';
import { ProjectVault, setProjectVault } from '../projects/vault';
import { openTestVault, type TestVault } from '../test-utils/project-vault';

const OWNER = 'U0OWNER1';

describe('buildModelCommandContext — the project', () => {
  let test: TestVault;
  beforeEach(() => {
    test = openTestVault();
  });
  afterEach(() => test.close());

  const contextOf = (taskId?: string) => {
    const self = {
      sessionRegistry: {
        getSessionResourceSnapshot: () => ({}),
        modelCommandReceiptFile: () => '/receipt.json',
        writeModelCommandReceipt: () => undefined,
      },
    };
    // biome-ignore lint/suspicious/noExplicitAny: a private method, on the parts of the handler it reads
    return (ClaudeHandler.prototype as any).buildModelCommandContext.call(
      self,
      { title: 'T', ...(taskId ? { taskId } : {}) },
      { channel: 'C0WORK', threadTs: '100.000', user: OWNER },
    );
  };

  it('a project’s task names its project and itself', () => {
    const project = test.project(OWNER);
    test.join(project, 'task_1');
    expect(contextOf('task_1').project).toEqual({ id: project.id, taskId: 'task_1' });
  });

  it('a task in none, and an old one without an id, name none', () => {
    test.join(test.project(OWNER), 'task_1');
    expect(contextOf('task_2')).not.toHaveProperty('project');
    expect(contextOf()).not.toHaveProperty('project');
  });

  it('a deleted project, and one that cannot be read, are named all the same', () => {
    const project = test.project(OWNER);
    test.join(project, 'task_1');
    const named = { id: project.id, taskId: 'task_1' };
    const dir = path.join(test.dir, 'project-vault', project.id);
    const kept = fs.readFileSync(path.join(dir, 'project.json'), 'utf8');
    for (const name of fs.readdirSync(dir)) {
      if (name.startsWith('project.json')) fs.writeFileSync(path.join(dir, name), '{ broken');
    }
    setProjectVault(new ProjectVault(test.dir));
    expect(contextOf('task_1').project).toEqual(named);
    fs.writeFileSync(path.join(dir, 'project.json'), kept);
    const vault = new ProjectVault(test.dir);
    setProjectVault(vault);
    vault.delete(project.id);
    expect(contextOf('task_1').project).toEqual(named);
  });
});
