/** Who a project is there for: its owner with projects on, and nobody else — an admin either. */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resetAdminUsersCache } from '../../admin-utils';
import { userSettingsStore } from '../../user-settings-store';
import { NO_PROJECT_TEXT, newTaskRefusal, ownProject, projectsOn } from '../access';
import { ARCHIVED_TEXT, type Project, ProjectVault, setProjectVault } from '../vault';

const OWNER = 'U0ACCOWN';
const OTHER = 'U0ACCOTH';
const ADMIN = 'U0ACCADM';

let dataDir: string;
let vault: ProjectVault;
let project: Project;

beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'project-access-'));
  vault = new ProjectVault(dataDir);
  setProjectVault(vault);
  process.env.ADMIN_USERS = ADMIN;
  resetAdminUsersCache();
  for (const user of [OWNER, OTHER, ADMIN]) userSettingsStore.setUserProjects(user, true);
  const made = vault.create(OWNER, { name: 'Rocket' });
  if (!made.ok) throw new Error(made.message);
  project = made.project;
});
afterEach(() => {
  setProjectVault(undefined);
  delete process.env.ADMIN_USERS;
  delete process.env.SOMA_SANDBOX_ALLOW_UNAVAILABLE;
  resetAdminUsersCache();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const missing = { status: 404, message: NO_PROJECT_TEXT };

describe('ownProject', () => {
  it('is there for its owner while they have projects on', () => {
    expect(ownProject(OWNER, project.id)).toEqual(project);
    userSettingsStore.setUserProjects(OWNER, false);
    expect(projectsOn(OWNER)).toBe(false);
    expect(ownProject(OWNER, project.id)).toBeUndefined();
    expect(newTaskRefusal(OWNER, project.id, {})).toEqual(missing);
  });

  it('is not there for another person, an admin, or nobody', () => {
    for (const user of [OTHER, ADMIN, undefined, '', '__proto__']) {
      expect(ownProject(user, project.id)).toBeUndefined();
      expect(newTaskRefusal(user, project.id, {})).toEqual(missing);
    }
  });

  it('an id that names none, or is no text, is the same answer', () => {
    for (const id of ['p-0000000000000000', '__proto__', '', undefined, null, 7, [project.id]]) {
      expect(ownProject(OWNER, id)).toBeUndefined();
      expect(newTaskRefusal(OWNER, id, {})).toEqual(missing);
    }
  });
});

describe('newTaskRefusal', () => {
  it('a new task may start, an epic may not', () => {
    expect(newTaskRefusal(OWNER, project.id, {})).toBeUndefined();
    expect(newTaskRefusal(OWNER, project.id, { epic: true })).toMatchObject({ status: 409 });
  });

  it('not in an archived project, and not without a sure sandbox', () => {
    process.env.SOMA_SANDBOX_ALLOW_UNAVAILABLE = 'true';
    expect(newTaskRefusal(OWNER, project.id, {})).toMatchObject({ status: 409 });
    vault.setArchived(project.id, true);
    expect(newTaskRefusal(OWNER, project.id, {})).toEqual({ status: 409, message: ARCHIVED_TEXT });
  });
});
