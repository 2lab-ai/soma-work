/** Whether a session's turn is a project's and may run: every answer, over a real vault and real user settings. */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { memoryFile, projectFile, projectVaultDir } from '@soma/process-shared/projects/memory.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resetAdminUsersCache } from '../../admin-utils';
import { CONFIG_FILE } from '../../env-paths';
import { sandboxOffFor } from '../../sandbox/sandbox-state';
import { userSettingsStore } from '../../user-settings-store';
import {
  mayInstructProjectTask,
  ProjectTurnRefusedError,
  projectMembershipOf,
  projectPromptOfTurn,
  projectRefusal,
  projectSandboxRefusal,
  projectTurnOf,
} from '../turn';
import { type Project, ProjectVault, setProjectVault } from '../vault';

const OWNER = 'U0TURNOWN';
const OTHER = 'U0TURNOTH';

let dataDir: string;
let vault: ProjectVault;
let project: Project;

const reopen = () => {
  vault = new ProjectVault(dataDir);
  setProjectVault(vault);
};

beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'project-turn-'));
  reopen();
  const made = vault.create(OWNER, { name: 'Secret name', goal: 'moon' });
  if (!made.ok) throw new Error(made.message);
  project = made.project;
  vault.join(project.id, {
    taskId: 'task-1',
    sessionKey: 'C0-1.1',
    channelId: 'C0',
    title: '',
    request: '',
    result: '',
    lastActivityAt: 1,
    costUsd: 0,
    links: [],
  });
});
afterEach(() => {
  setProjectVault(undefined);
  delete process.env.ADMIN_USERS;
  delete process.env.SOMA_SANDBOX_OFF_ALLOWED;
  delete process.env.SOMA_SANDBOX_ALLOW_UNAVAILABLE;
  resetAdminUsersCache();
  userSettingsStore.setUserSandboxDisabled(OWNER, false);
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const session = { taskId: 'task-1', ownerId: OWNER };
const refusedOf = (...args: Parameters<typeof projectTurnOf>) => {
  const turn = projectTurnOf(...args);
  return turn && 'refused' in turn ? turn.refused : turn && 'ran';
};

describe('projectTurnOf', () => {
  it('the owner’s turn runs, with the project as it stands', () => {
    expect(projectTurnOf(session, OWNER)).toEqual({ project, taskId: 'task-1' });
    const saved = vault.update(project.id, project.rev, { goal: 'mars' });
    expect(saved.ok).toBe(true);
    expect(projectTurnOf(session, OWNER)).toMatchObject({ project: { goal: 'mars' } });
  });

  it('an ordinary task is none, whoever speaks, wherever it runs and whatever its sandbox', () => {
    process.env.SOMA_SANDBOX_ALLOW_UNAVAILABLE = 'true';
    for (const ordinary of [
      undefined,
      {},
      { taskId: 'task-9', ownerId: OWNER },
      { taskId: 'task-9', nodePlacement: {} },
    ]) {
      for (const speaker of [OWNER, OTHER, undefined]) expect(projectTurnOf(ordinary, speaker)).toBeUndefined();
    }
  });

  it('another speaker, an admin too, and an unknown one may not until they are let in', () => {
    process.env.ADMIN_USERS = OTHER;
    resetAdminUsersCache();
    for (const speaker of [OTHER, undefined, '']) expect(refusedOf(session, speaker)).toBe('not-allowed');
    // Whose card it is changes nothing: the project's owner speaks in a guest's task too.
    expect(refusedOf({ ...session, ownerId: OTHER }, OWNER)).toBe('ran');
    expect(refusedOf({ ...session, ownerId: OTHER }, OTHER)).toBe('not-allowed');
  });

  it('someone let into one task speaks in that one, let into the project in all; taken back, from the next turn', () => {
    vault.join(project.id, { ...vault.tasks(project.id)[0], taskId: 'task-2', sessionKey: 'C0-2.2' });
    const second = { taskId: 'task-2', ownerId: OWNER };
    vault.allow(project.id, { userId: OTHER, by: OWNER }, 'task-1');
    expect(refusedOf(session, OTHER)).toBe('ran');
    expect(refusedOf(second, OTHER)).toBe('not-allowed');
    vault.allow(project.id, { userId: OTHER, by: OWNER });
    expect(refusedOf(second, OTHER)).toBe('ran');
    expect(mayInstructProjectTask('task-2', OTHER)).toBe(true);
    vault.disallow(project.id, OTHER);
    for (const at of [session, second]) expect(refusedOf(at, OTHER)).toBe('not-allowed');
    expect(mayInstructProjectTask('task-1', OTHER)).toBe(false);
    expect(mayInstructProjectTask('task-9', OTHER)).toBeUndefined();
  });

  it('an archived project’s task is refused until the project is back', () => {
    vault.setArchived(project.id, true);
    for (const speaker of [OWNER, OTHER]) expect(refusedOf(session, speaker)).toBe('archived');
    vault.setArchived(project.id, false);
    expect(refusedOf(session, OWNER)).toBe('ran');
  });

  it('a deleted project’s task never runs again, after a restart either', () => {
    vault.delete(project.id);
    expect(refusedOf(session, OWNER)).toBe('deleted');
    reopen();
    expect(refusedOf(session, OWNER)).toBe('deleted');
  });

  it('a project or a vault that cannot be read stops the turn; with no vault to read, ordinary tasks too', () => {
    fs.writeFileSync(projectFile(dataDir, project.id), '{');
    reopen();
    expect(refusedOf(session, OWNER)).toBe('unreadable');
    expect(projectTurnOf({ taskId: 'task-9', ownerId: OWNER }, OWNER)).toBeUndefined();

    fs.rmSync(projectVaultDir(dataDir), { recursive: true });
    fs.writeFileSync(projectVaultDir(dataDir), 'not a folder');
    reopen();
    expect(refusedOf(session, OWNER)).toBe('unreadable');
    expect(refusedOf({ taskId: 'task-9', ownerId: OWNER }, OWNER)).toBe('unreadable');
    expect(projectMembershipOf('task-9')).toEqual({ kind: 'unreadable', projectId: '' });
  });

  it('a card on a node is refused, whatever its placement says', () => {
    expect(refusedOf({ ...session, nodePlacement: { nodeId: 'n' } }, OWNER)).toBe('on-node');
    expect(refusedOf({ ...session, nodePlacement: null }, OWNER)).toBe('on-node');
    expect(refusedOf({ ...session, nodePlacement: undefined }, OWNER)).toBe('ran');
  });

  it('the sandbox: an admin who has it off works in one here; a host where it is not sure to be on refuses', () => {
    userSettingsStore.setUserSandboxDisabled(OWNER, true);
    process.env.SOMA_SANDBOX_OFF_ALLOWED = 'true';
    process.env.ADMIN_USERS = OWNER;
    resetAdminUsersCache();
    expect(sandboxOffFor(OWNER)).toBe(true);
    expect(sandboxOffFor(OWNER, { projectTask: true })).toBe(false);
    expect(refusedOf(session, OWNER)).toBe('ran');

    process.env.SOMA_SANDBOX_ALLOW_UNAVAILABLE = 'true';
    const refused = projectTurnOf(session, OWNER);
    expect(refused).toMatchObject({ refused: 'no-sandbox' });
    // Nothing the person can switch helps there: the text says who can.
    expect(refused && 'text' in refused && refused.text).toMatch(/관리자/);
  });

  it('who has no sandbox at all is refused: an id that is no folder name, and an environment user', () => {
    fs.mkdirSync(path.dirname(CONFIG_FILE), { recursive: true });
    fs.writeFileSync(CONFIG_FILE, JSON.stringify({ 'server-tools': { dev2: { envUser: 'env:acme-dev2' } } }));
    try {
      for (const user of ['', '../U0', 'a/b', 'env:acme-dev2']) {
        expect(projectSandboxRefusal(user), user).toEqual(projectRefusal('no-sandbox'));
      }
    } finally {
      fs.rmSync(CONFIG_FILE);
    }
    expect(projectSandboxRefusal(OWNER)).toBeUndefined();
  });

  it('no refusal names the project: others read the thread', () => {
    const codes = [
      'unreadable',
      'deleted',
      'archived',
      'not-allowed',
      'no-sandbox',
      'on-node',
      'other-task',
      'special',
    ] as const;
    for (const code of codes) {
      const { refused, text } = projectRefusal(code);
      expect(refused).toBe(code);
      expect(text).toMatch(/^⛔ .+\.$/);
      expect(text).not.toContain(project.name);
    }
    expect(new Set(codes.map((code) => projectRefusal(code).text)).size).toBe(codes.length);
  });
});

describe('projectPromptOfTurn', () => {
  it.each([
    ['cannot be read', () => fs.writeFileSync(memoryFile(dataDir, project.id), '{')],
    ['is lost', () => fs.rmSync(memoryFile(dataDir, project.id))],
  ])('a memory that %s stops the turn with a sentence, and is never an empty one', (_how, damage) => {
    const turn = { project, taskId: 'task-1' };
    expect(projectPromptOfTurn(turn).text).toContain('moon');
    damage();
    let thrown: unknown;
    try {
      projectPromptOfTurn(turn);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ProjectTurnRefusedError);
    expect(thrown).toMatchObject({
      code: 'PROJECT_TURN_REFUSED',
      message: projectRefusal('unreadable').text,
      refusal: { refused: 'unreadable' },
    });
  });
});
