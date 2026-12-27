/** Who sees a project, how much of it, and who may start a task there. */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resetAdminUsersCache } from '../../admin-utils';
import { userSettingsStore } from '../../user-settings-store';
import {
  hasProjects,
  NO_PROJECT_TEXT,
  newTaskRefusal,
  ownProject,
  projectsOn,
  seenProject,
  seenProjects,
} from '../access';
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

const owner = { userId: OWNER };
const other = { userId: OTHER };
const admin = { userId: ADMIN, isAdmin: true };

describe('ownProject', () => {
  it('is there for its owner while they have projects on', () => {
    expect(ownProject(OWNER, project.id)).toEqual(project);
    userSettingsStore.setUserProjects(OWNER, false);
    expect(projectsOn(OWNER)).toBe(false);
    expect(ownProject(OWNER, project.id)).toBeUndefined();
  });

  it('is not there for another person, an admin, or nobody', () => {
    vault.allow(project.id, { userId: OTHER, by: OWNER });
    for (const user of [OTHER, ADMIN, undefined, '', '__proto__']) expect(ownProject(user, project.id)).toBeUndefined();
  });
});

describe('seenProject', () => {
  const how = (viewer: Parameters<typeof seenProject>[0]) => {
    const seen = seenProject(viewer, project.id);
    return seen && { isOwner: seen.isOwner, inside: seen.inside, instructs: seen.instructs };
  };
  const outside = { isOwner: false, inside: false, instructs: false };

  it('everyone signed in sees that it is there and how it goes, its owner all of it', () => {
    expect(how(owner)).toEqual({ isOwner: true, inside: true, instructs: true });
    expect(how(other)).toEqual(outside);
    expect(how(admin)).toEqual(outside);
    for (const nobody of [undefined, { userId: '' }]) {
      expect(how(nobody)).toBeUndefined();
      expect(seenProjects(nobody)).toEqual([]);
    }
  });

  it('someone who never turned projects on sees others’ all the same', () => {
    userSettingsStore.setUserProjects(OTHER, false);
    expect(how(other)).toEqual(outside);
  });

  it('kept to its owner: an admin still sees its work, others only once they are let in', () => {
    vault.setShare(project.id, 'owner');
    expect(how(other)).toBeUndefined();
    expect(seenProjects(other)).toEqual([]);
    expect(how(admin)).toEqual(outside);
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
    vault.allow(project.id, { userId: OTHER, by: OWNER }, 'task-1');
    expect(how(other)).toEqual(outside);
    vault.allow(project.id, { userId: OTHER, by: OWNER });
    expect(how(other)).toEqual({ isOwner: false, inside: true, instructs: true });
  });

  it('shown whole: its instructions and memory to everyone, and nobody instructs for that', () => {
    vault.setShare(project.id, 'all');
    expect(how(other)).toEqual({ isOwner: false, inside: true, instructs: false });
  });

  it('its owner turned projects off: nobody sees it, whoever was let in', () => {
    vault.allow(project.id, { userId: OTHER, by: OWNER });
    userSettingsStore.setUserProjects(OWNER, false);
    for (const viewer of [owner, other, admin]) {
      expect(how(viewer)).toBeUndefined();
      expect(newTaskRefusal(viewer, project.id, {})).toEqual(missing);
    }
  });

  it('hasProjects: theirs on, or someone’s seen; a vault that cannot be read keeps nobody off the dashboard', () => {
    userSettingsStore.setUserProjects(OTHER, false);
    expect(hasProjects(other)).toBe(true);
    vault.setShare(project.id, 'owner');
    expect([hasProjects(other), hasProjects(owner), hasProjects(undefined)]).toEqual([false, true, false]);
    const broken = path.join(dataDir, 'broken');
    fs.mkdirSync(broken);
    fs.writeFileSync(path.join(broken, 'project-vault'), 'not a folder');
    setProjectVault(new ProjectVault(broken));
    expect([hasProjects(other), hasProjects(owner)]).toEqual([false, true]);
  });

  it('an id that names none, or is no text, is the same answer', () => {
    for (const id of ['p-0000000000000000', '__proto__', '', undefined, null, 7, [project.id]]) {
      expect(ownProject(OWNER, id)).toBeUndefined();
      expect(seenProject(owner, id)).toBeUndefined();
      expect(newTaskRefusal(owner, id, {})).toEqual(missing);
    }
  });
});

describe('newTaskRefusal', () => {
  it('a new task may start, an epic may not; one its owner is asked about is not refused', () => {
    for (const viewer of [owner, other]) {
      expect(newTaskRefusal(viewer, project.id, {})).toBeUndefined();
      expect(newTaskRefusal(viewer, project.id, { epic: true })).toMatchObject({ status: 409 });
    }
  });

  it('not in an archived project, and not without a sure sandbox', () => {
    process.env.SOMA_SANDBOX_ALLOW_UNAVAILABLE = 'true';
    expect(newTaskRefusal(owner, project.id, {})).toMatchObject({ status: 409 });
    vault.setArchived(project.id, true);
    expect(newTaskRefusal(owner, project.id, {})).toEqual({ status: 409, message: ARCHIVED_TEXT });
  });
});
