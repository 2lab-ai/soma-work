/** A project vault of a test's own, in a temporary directory, put in place of the bot's. */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { type Project, type ProjectPatch, type ProjectTask, ProjectVault, setProjectVault } from '../projects/vault';

export interface TestVault {
  dir: string;
  vault: ProjectVault;
  project(ownerId: string, input?: ProjectPatch): Project;
  /** Puts a task into the project. */
  join(project: Project, taskId: string, change?: Partial<ProjectTask>): void;
  /** Leaves the vault so that nothing about any task can be told. */
  breakVault(): void;
  close(): void;
}

export function openTestVault(): TestVault {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'project-vault-'));
  const vault = new ProjectVault(dir);
  setProjectVault(vault);
  return {
    dir,
    vault,
    project(ownerId, input = {}) {
      const made = vault.create(ownerId, { name: 'Release notes', ...input });
      if (!made.ok) throw new Error(made.message);
      return made.project;
    },
    join(project, taskId, change = {}) {
      const joined = vault.join(project.id, {
        taskId,
        sessionKey: 'C0WORK-100.000',
        channelId: 'C0WORK',
        title: '',
        request: '',
        result: '',
        lastActivityAt: 1,
        costUsd: 0,
        links: [],
        ...change,
      });
      if (!joined.ok) throw new Error(joined.message);
    },
    breakVault() {
      // A file where the folder should be: it cannot be listed.
      const broken = path.join(dir, 'broken');
      fs.mkdirSync(broken);
      fs.writeFileSync(path.join(broken, 'project-vault'), 'not a folder');
      setProjectVault(new ProjectVault(broken));
    },
    close() {
      setProjectVault(undefined);
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}
