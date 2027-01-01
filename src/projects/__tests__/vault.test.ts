/** Projects and their tasks' records over a real directory: what is kept, and what a crash or a damaged file does. */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  memoryFile,
  ProjectMemory,
  projectDir,
  projectFile,
  projectVaultDir,
} from '@soma/process-shared/projects/memory.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ARCHIVED_TEXT,
  goesOnInProject,
  PROJECT_GOAL_MAX,
  PROJECT_INSTRUCTIONS_MAX,
  PROJECT_NAME_MAX,
  PROJECTS_PER_OWNER_MAX,
  type Project,
  type ProjectPatch,
  type ProjectResult,
  type ProjectTask,
  ProjectVault,
  setProjectVault,
} from '../vault';

const OWNER = 'U0OWNER';
const OTHER = 'U0OTHER';
/** Shaped like a token, and put together here so that no file holds one. */
const TOKEN = `ghp_${'a1B2'.repeat(6)}`;

let dataDir: string;
let clock: number;
let vault: ProjectVault;
const open = () => new ProjectVault(dataDir, () => clock);

beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'project-vault-'));
  clock = 1_000;
  vault = open();
});
afterEach(() => {
  setProjectVault(undefined);
  fs.rmSync(dataDir, { recursive: true, force: true });
});

function saved(result: ProjectResult): Project {
  if (!result.ok) throw new Error(`${result.reason}: ${result.message}`);
  return result.project;
}
const make = (input: ProjectPatch = {}, owner = OWNER) => saved(vault.create(owner, { name: 'Rocket', ...input }));
function record(taskId: string, over: Partial<ProjectTask> = {}): Omit<ProjectTask, 'joinedAt'> {
  return {
    taskId,
    sessionKey: `C0ROCKET-${taskId}`,
    channelId: 'C0ROCKET',
    threadTs: '1.1',
    title: 'A title',
    request: 'Do it',
    result: '',
    lastActivityAt: clock,
    costUsd: 1.5,
    links: [],
    ...over,
  };
}
const taskFile = (projectId: string, taskId: string) =>
  path.join(projectDir(dataDir, projectId), 'tasks', `${taskId}.json`);
const tasksOf = (from: ProjectVault, projectId: string) => from.tasks(projectId).map((task) => task.taskId);
/** Every file and folder under the vault, relative to it. */
function everything(dir = projectVaultDir(dataDir), under = ''): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const name = path.join(under, entry.name);
    return entry.isDirectory() ? [name, ...everything(path.join(dir, entry.name), name)] : [name];
  });
}

describe('a project', () => {
  it('is made with its fields, and a second start sees all of it', () => {
    const one = make({
      name: '  결제\n 화면  ',
      goal: 'One step\r\nnot three',
      instructions: 'a\r\nb\rc',
      channelId: 'C0ROCKET',
      repo: 'acme/rocket.js',
      model: 'claude-opus-4-6',
      effort: 'high',
    });
    clock = 2_000;
    const two = make({ name: 'Second' });
    vault.memory(one.id).add({ type: 'user', userId: OWNER }, { kind: 'fact', title: 'kept' });
    expect(vault.join(one.id, record('t-1'))).toEqual({ ok: true });

    expect(one).toEqual({
      id: one.id,
      ownerId: OWNER,
      name: '결제 화면',
      goal: 'One step\nnot three',
      instructions: 'a\nb\nc',
      channelId: 'C0ROCKET',
      repo: 'acme/rocket.js',
      model: 'claude-opus-4-6',
      effort: 'high',
      status: 'active',
      rev: 1,
      createdAt: 1_000,
      updatedAt: 1_000,
      earlier: [],
    });
    const again = open();
    expect(again.get(one.id)).toMatchObject(one);
    expect(again.get(two.id)).toMatchObject(two);
    expect(again.tasks(one.id)).toEqual([{ ...record('t-1'), joinedAt: 2_000 }]);
    expect(again.membershipOf('t-1')).toMatchObject({ kind: 'project', project: { id: one.id } });
    expect(
      again
        .memory(one.id)
        .view()
        .items.map((item) => item.title),
    ).toEqual(['kept']);
  });

  it('is kept in files only the bot reads, under paths that name nobody', () => {
    const one = make({ name: 'Rocket for U0OWNER' });
    vault.join(one.id, record('t-1'));
    vault.record('t-1', { title: 'New' });
    saved(vault.update(one.id, one.rev, { goal: 'x' }));
    vault.memory(one.id).add({ type: 'user', userId: OWNER }, { kind: 'fact', title: 'x' });
    const paths = everything();
    expect(paths).toContain(path.join(one.id, 'tasks', 't-1.json'));
    expect(paths.join('\n')).not.toMatch(/U0OWNER|Rocket/i);
    for (const file of paths.filter((name) => name.includes('.json'))) {
      expect(fs.statSync(path.join(projectVaultDir(dataDir), file)).mode & 0o777).toBe(0o600);
    }
  });

  it.each([
    ['no name', { name: ' \n ' }],
    ['a null name', { name: null as never }],
    ['a name too long', { name: 'x'.repeat(PROJECT_NAME_MAX + 1) }],
    ['a goal too long', { goal: 'x'.repeat(PROJECT_GOAL_MAX + 1) }],
    ['instructions too long', { instructions: 'x'.repeat(PROJECT_INSTRUCTIONS_MAX + 1) }],
    ['a value that is no text', { goal: 7 as never }],
    ['a value that is a list', { repo: ['acme/rocket'] as never }],
    ['a repository without an owner', { repo: 'rocket' }],
    ['a repository by its address', { repo: 'https://github.com/acme/rocket' }],
    ['a repository that is a path', { repo: '../..' }],
    ['a channel with a space', { channelId: 'C0 ROCKET' }],
    ['a model with a line break', { model: 'opus\nhigh' }],
    ['an effort that is a path', { effort: '../high' }],
  ])('refuses %s, at the start and later', (_what, patch: ProjectPatch) => {
    expect(vault.create(OWNER, { name: 'Rocket', ...patch })).toMatchObject({ ok: false, reason: 'invalid' });
    expect(vault.ofOwner(OWNER)).toEqual([]);
    const one = make();
    const refused = vault.update(one.id, one.rev, patch);
    expect(refused).toMatchObject({ ok: false, reason: 'invalid', project: one });
    expect(vault.get(one.id)).toEqual(one);
  });

  it('needs an owner', () => {
    expect(vault.create('', { name: 'x' })).toMatchObject({ ok: false, reason: 'invalid' });
  });

  it('takes every field at its full length', () => {
    const goal = 'x'.repeat(PROJECT_GOAL_MAX);
    const instructions = '가'.repeat(PROJECT_INSTRUCTIONS_MAX);
    expect(PROJECT_INSTRUCTIONS_MAX).toBe(16_000);
    expect(make({ name: 'x'.repeat(PROJECT_NAME_MAX), goal, instructions })).toMatchObject({ goal, instructions });
  });

  it('null or an empty text clears a field, and what is not named stays', () => {
    const one = make({ goal: 'g', instructions: 'i', channelId: 'C0A', repo: 'acme/a', model: 'opus', effort: 'high' });
    const two = saved(vault.update(one.id, one.rev, { goal: null as never, channelId: null, model: ' ' }));
    expect(two).toMatchObject({ goal: '', instructions: 'i', repo: 'acme/a', effort: 'high' });
    expect('channelId' in two || 'model' in two).toBe(false);
    // When the instructions became what they are is kept apart from every other change.
    expect(two.instructionsAt).toBeUndefined();
    const three = saved(vault.update(one.id, two.rev, { repo: null, effort: null, instructions: null as never }));
    expect(three.instructionsAt).toBe(three.updatedAt);
    expect(Object.keys(three)).not.toEqual(expect.arrayContaining(['repo']));
    expect(open().get(one.id)).toMatchObject({ name: 'Rocket', goal: '', instructions: '' });
  });

  it('a name typed on another keyboard is the same name', () => {
    // A name copied from a macOS file comes with its letters taken apart; the delete dialog asks to type it again.
    expect(make({ name: '결제 é'.normalize('NFD') }).name).toBe('결제 é'.normalize('NFC'));
  });

  it('an older version of it changes nothing and brings the latest', () => {
    const one = make();
    const two = saved(vault.update(one.id, one.rev, { name: 'Moon' }));
    const late = vault.update(one.id, one.rev, { name: 'Mars', goal: 'mine' });
    expect(late).toMatchObject({ ok: false, reason: 'conflict', project: two });
    expect(open().get(one.id)).toMatchObject({ name: 'Moon', goal: '', rev: 2 });
    expect(vault.update('p-0000000000000000', 1, { name: 'x' })).toMatchObject({ ok: false, reason: 'missing' });
  });

  it('keeps the goal and the instructions before each change of them, the last ten', () => {
    let now = make({ goal: 'g0', instructions: 'i0' });
    clock = 2_000;
    now = saved(vault.update(now.id, now.rev, { name: 'Moon' }));
    expect(now.earlier).toEqual([]);
    now = saved(vault.update(now.id, now.rev, { goal: 'g1' }));
    expect(now.earlier).toEqual([{ rev: 2, at: 2_000, goal: 'g0', instructions: 'i0' }]);
    for (let n = 1; n <= 12; n += 1) now = saved(vault.update(now.id, now.rev, { instructions: `i${n}` }));
    expect(now.earlier).toHaveLength(10);
    expect(now.earlier.map((text) => text.instructions)).toEqual(Array.from({ length: 10 }, (_, n) => `i${n + 2}`));
    expect(open().get(now.id)?.earlier).toEqual(now.earlier);
  });

  it('leaves secrets out of its texts and says so', () => {
    const made = vault.create(OWNER, { name: `Key ${TOKEN}`, goal: TOKEN, instructions: `use\n${TOKEN}` });
    expect(made).toMatchObject({
      ok: true,
      redacted: true,
      project: { name: 'Key [REDACTED]', goal: '[REDACTED]', instructions: 'use\n[REDACTED]' },
    });
    const one = saved(made);
    expect(vault.update(one.id, one.rev, { goal: 'clean\r\ntext ' })).toMatchObject({ ok: true, redacted: false });
    expect(vault.update(one.id, 2, { name: TOKEN })).toMatchObject({ ok: true, redacted: true });
  });

  it('a person has up to a hundred, archived ones counted, and another person’s do not count', {
    timeout: 30_000,
  }, () => {
    make({}, OTHER);
    for (let n = 0; n < PROJECTS_PER_OWNER_MAX; n += 1) make({ name: `n${n}` });
    vault.setArchived(vault.ofOwner(OWNER)[0].id, true);
    expect(vault.create(OWNER, { name: 'one more' })).toMatchObject({ ok: false, reason: 'too-many' });
    vault.delete(vault.ofOwner(OWNER)[0].id);
    expect(vault.create(OWNER, { name: 'one more' }).ok).toBe(true);
    expect(vault.ofOwner(OWNER)).toHaveLength(PROJECTS_PER_OWNER_MAX);
    expect(vault.ofOwner(OTHER)).toHaveLength(1);
  });

  it('an id that names no project finds none', () => {
    for (const id of ['', '__proto__', 'constructor', '../x', 'p-0000000000000000']) {
      expect(vault.get(id)).toBeUndefined();
      expect(vault.setArchived(id, true)).toMatchObject({ ok: false, reason: 'missing' });
      expect(vault.delete(id)).toBe(false);
      expect(vault.join(id, record('t-1'))).toMatchObject({ ok: false, reason: 'missing' });
    }
    expect(fs.existsSync(projectVaultDir(dataDir))).toBe(false);
  });
});

describe('who may instruct', () => {
  const guest = { userId: OTHER, name: 'Kim', by: OWNER };

  it('its owner, someone let into the whole of it, and someone let into one task there', () => {
    const project = make();
    vault.join(project.id, record('t1'));
    vault.join(project.id, record('t2'));
    const may = (taskId?: string) =>
      vault.mayInstruct(saved(vault.allow(project.id, { userId: OWNER, by: OWNER })), OTHER, taskId);
    expect(vault.mayInstruct(project, OWNER)).toBe(true);
    expect([may(), may('t1'), vault.mayInstruct(project, undefined, 't1'), vault.mayInstruct(project, '')]).toEqual([
      false,
      false,
      false,
      false,
    ]);
    saved(vault.allow(project.id, guest, 't1'));
    expect([may(), may('t1'), may('t2'), may('t9')]).toEqual([false, true, false, false]);
    clock = 2_000;
    const after = saved(vault.allow(project.id, guest));
    expect(after.guests).toEqual([{ ...guest, at: 2_000 }]);
    expect(after.rev).toBe(project.rev);
    expect([may(), may('t2')]).toEqual([true, true]);
    // The owner was never put on a list, and one who may already is not listed twice.
    expect(saved(vault.allow(project.id, { ...guest, by: 'U0ADMIN' })).guests).toHaveLength(1);
  });

  it('a task of one project lets nobody into another', () => {
    const [one, two] = [make(), make({ name: 'Two' })];
    vault.join(one.id, record('t1'));
    saved(vault.allow(one.id, guest, 't1'));
    expect(vault.mayInstruct(two, OTHER, 't1')).toBe(false);
    expect(vault.allow(two.id, guest, 't1')).toMatchObject({ ok: false, reason: 'missing' });
    expect(vault.allow('p-0000000000000000', guest)).toMatchObject({ ok: false, reason: 'missing' });
  });

  it('is kept over a restart, and what was taken back does not come back with a damaged file', () => {
    const project = make();
    vault.join(project.id, record('t1'));
    vault.join(project.id, record('t2'));
    for (const at of [undefined, 't1', 't2']) {
      if (at) vault.allow(project.id, { ...guest, userId: 'U0ONE' }, at);
      else vault.allow(project.id, guest);
    }
    vault = open();
    expect(vault.mayInstruct(saved(vault.setShare(project.id, 'work')), OTHER)).toBe(true);
    saved(vault.disallow(project.id, 'U0ONE', 't1'));
    expect([vault.mayInstruct(project, 'U0ONE', 't1'), vault.mayInstruct(project, 'U0ONE', 't2')]).toEqual([
      false,
      true,
    ]);
    saved(vault.disallow(project.id, OTHER));
    fs.writeFileSync(projectFile(dataDir, project.id), '{');
    fs.writeFileSync(path.join(projectDir(dataDir, project.id), 'tasks', 't1.json'), '{');
    vault = open();
    const now = vault.get(project.id);
    expect(now && vault.mayInstruct(now, OTHER)).toBe(false);
    expect(now && vault.mayInstruct(now, 'U0ONE', 't1')).toBe(false);
  });

  it('an archived project lets nobody new in, and takes a permission back', () => {
    const project = make();
    saved(vault.allow(project.id, guest));
    vault.setArchived(project.id, true);
    expect(vault.allow(project.id, { userId: 'U0NEW', by: OWNER })).toMatchObject({ ok: false, reason: 'archived' });
    expect(vault.mayInstruct(saved(vault.disallow(project.id, OTHER)), OTHER)).toBe(false);
  });

  it('a turn’s record and a new task id keep who was let into the task', () => {
    const project = make();
    vault.join(project.id, record('t1'));
    vault.allow(project.id, guest, 't1');
    vault.record('t1', { result: 'done' });
    vault.carry('t1', record('t2'));
    expect(vault.mayInstruct(project, OTHER, 't1')).toBe(true);
    expect(vault.mayInstruct(project, OTHER, 't2')).toBe(true);
  });

  it('what others see is kept, and only what there is', () => {
    const project = make();
    expect(saved(vault.setShare(project.id, 'all'))).toMatchObject({ share: 'all', rev: project.rev });
    expect(open().get(project.id)?.share).toBe('all');
    expect(vault.setShare(project.id, 'everyone' as never)).toMatchObject({ ok: false, reason: 'invalid' });
  });
});

describe('archiving and deleting', () => {
  it('an archived project takes no change and no task; brought back, everything is as it was', () => {
    const one = make({ goal: 'g', instructions: 'i', repo: 'acme/a' });
    vault.join(one.id, record('t-1'));
    vault.memory(one.id).add({ type: 'user', userId: OWNER }, { kind: 'decision', title: 'kept', body: 'why' });
    const memory = fs.readFileSync(memoryFile(dataDir, one.id), 'utf-8');
    const tasks = vault.tasks(one.id);

    clock = 5_000;
    const shelved = saved(vault.setArchived(one.id, true));
    expect(shelved).toMatchObject({ status: 'archived', archivedAt: 5_000, goal: 'g' });
    expect(vault.update(one.id, shelved.rev, { goal: 'x' })).toMatchObject({
      reason: 'archived',
      message: ARCHIVED_TEXT,
    });
    expect(vault.join(one.id, record('t-2'))).toMatchObject({ ok: false, reason: 'archived' });
    // Twice is once.
    expect(saved(vault.setArchived(one.id, true))).toEqual(shelved);
    expect(open().get(one.id)).toMatchObject(shelved);

    clock = 6_000;
    const back = saved(open().setArchived(one.id, false));
    const { rev: _rev, updatedAt: _at, version: _version, ...rest } = back as Project & { version?: number };
    const { rev: _oldRev, updatedAt: _oldAt, ...was } = one;
    expect(rest).toEqual(was);
    const again = open();
    expect(again.tasks(one.id)).toEqual(tasks);
    expect(fs.readFileSync(memoryFile(dataDir, one.id), 'utf-8')).toBe(memory);
  });

  it('an archived project keeps a start it refused: one that is over already', () => {
    const one = make();
    vault.setArchived(one.id, true);
    expect(vault.join(one.id, { ...record('t-1'), endedAt: 5_000 })).toEqual({ ok: true });
    const again = open();
    expect(again.membershipOf('t-1')).toMatchObject({ kind: 'project', project: { id: one.id } });
    expect(again.tasks(one.id)).toMatchObject([{ taskId: 't-1', endedAt: 5_000 }]);
  });

  it('a deleted project leaves its mark and that its tasks were its, and no word of them', () => {
    const one = make({ name: 'Secret plan', goal: 'moon' });
    vault.join(one.id, record('t-1', { title: 'Build the moon' }));
    vault.record('t-1', { result: 'moon built' });
    vault.join(one.id, record('t-2'));
    const memory = vault.memory(one.id);
    memory.add({ type: 'user', userId: OWNER }, { kind: 'fact', title: 'moon a' });
    memory.add({ type: 'user', userId: OWNER }, { kind: 'fact', title: 'moon b' });
    fs.writeFileSync(`${memoryFile(dataDir, one.id)}.1.ab.tmp`, 'moon');

    expect(vault.delete(one.id)).toBe(true);
    expect(everything(projectDir(dataDir, one.id))).toEqual([
      'project.json',
      'tasks',
      path.join('tasks', 't-1.json'),
      path.join('tasks', 't-2.json'),
    ]);
    expect(JSON.parse(fs.readFileSync(projectFile(dataDir, one.id), 'utf-8'))).toEqual({
      version: 1,
      id: one.id,
      status: 'deleted',
    });
    expect(fs.readFileSync(taskFile(one.id, 't-1'), 'utf-8')).toBe('{}\n');

    for (const from of [vault, open()]) {
      expect(from.get(one.id)).toBeUndefined();
      expect(from.ofOwner(OWNER)).toEqual([]);
      expect(from.tasks(one.id)).toEqual([]);
      expect(from.membershipOf('t-1')).toEqual({ kind: 'deleted', projectId: one.id });
      expect(from.projectOfThread('C0ROCKET-t-1')).toBeUndefined();
      expect(from.delete(one.id)).toBe(false);
      expect(from.setArchived(one.id, false)).toMatchObject({ ok: false, reason: 'missing' });
      from.record('t-1', { title: 'back' });
    }
    expect(memory.add({ type: 'user', userId: OWNER }, { title: 'late' })).toMatchObject({ ok: false, reason: 'gone' });
    expect(fs.existsSync(memoryFile(dataDir, one.id))).toBe(false);
    expect(fs.readFileSync(taskFile(one.id, 't-1'), 'utf-8')).toBe('{}\n');
  });

  it('the empty records are written whole and for the bot alone, like every other file', () => {
    const one = make();
    vault.join(one.id, record('t-1'));
    const file = taskFile(one.id, 't-1');
    fs.chmodSync(file, 0o644);
    const reader = fs.openSync(file, 'r');
    vault.delete(one.id);
    // Whoever had it open reads the old one to its end: it was replaced, not emptied under them.
    expect(JSON.parse(fs.readFileSync(reader, 'utf-8'))).toMatchObject({ title: 'A title' });
    fs.closeSync(reader);
    vault.carry('t-1', record('n-1'));
    for (const id of ['t-1', 'n-1']) {
      expect(fs.readFileSync(taskFile(one.id, id), 'utf-8')).toBe('{}\n');
      expect(fs.statSync(taskFile(one.id, id)).mode & 0o777).toBe(0o600);
    }
    expect(everything(path.join(projectDir(dataDir, one.id), 'tasks'))).toEqual(['n-1.json', 't-1.json']);
  });

  it('a crash between the mark and the clearing: the next start clears the rest', () => {
    const one = make({ goal: 'moon' });
    vault.join(one.id, record('t-1', { title: 'moon' }));
    vault.record('t-1', { result: 'moon' });
    vault.memory(one.id).add({ type: 'user', userId: OWNER }, { kind: 'fact', title: 'moon' });
    // As `delete` writes it: the project's last good copy is beside the mark.
    fs.copyFileSync(projectFile(dataDir, one.id), `${projectFile(dataDir, one.id)}.bak`);
    fs.writeFileSync(projectFile(dataDir, one.id), JSON.stringify({ version: 1, id: one.id, status: 'deleted' }));

    expect(open().membershipOf('t-1')).toEqual({ kind: 'deleted', projectId: one.id });
    expect(everything(projectDir(dataDir, one.id))).toEqual(['project.json', 'tasks', path.join('tasks', 't-1.json')]);
    expect(fs.readFileSync(taskFile(one.id, 't-1'), 'utf-8')).toBe('{}\n');
  });

  it('a deleted project whose files cannot be cleared does not stop everyone else', () => {
    const gone = make({ name: 'gone' });
    const other = make({ name: 'other' });
    vault.join(gone.id, record('t-1'));
    vault.join(other.id, record('t-2'));
    vault.delete(gone.id);
    // A folder where the record should be: it can be neither emptied nor written over.
    fs.rmSync(taskFile(gone.id, 't-1'));
    fs.mkdirSync(taskFile(gone.id, 't-1'));
    fs.writeFileSync(path.join(taskFile(gone.id, 't-1'), 'x'), 'x');

    const again = open();
    expect(again.membershipOf('t-1')).toEqual({ kind: 'deleted', projectId: gone.id });
    expect(again.membershipOf('t-2')).toMatchObject({ kind: 'project' });
    expect(again.membershipOf('ordinary')).toBeUndefined();
  });
});

describe('a file that cannot be read', () => {
  it('a damaged record costs its words, not its place, and the next record writes it anew', () => {
    const one = make();
    vault.join(one.id, record('t-1'));
    fs.writeFileSync(taskFile(one.id, 't-1'), '{"taskId":');
    const again = open();
    expect(again.membershipOf('t-1')).toMatchObject({ kind: 'project' });
    expect(again.tasks(one.id)).toMatchObject([{ taskId: 't-1', damaged: true, title: '', costUsd: 0 }]);
    again.record('t-1', record('t-1', { title: 'Back', costUsd: 2 }));
    const [now] = open().tasks(one.id);
    expect(now).toMatchObject({ title: 'Back', costUsd: 2, request: 'Do it' });
    expect('damaged' in now).toBe(false);
  });

  it('a record with a good copy is read from it, also when only the copy is left', () => {
    const one = make();
    vault.join(one.id, record('t-1'));
    vault.record('t-1', { result: 'later' });
    fs.writeFileSync(taskFile(one.id, 't-1'), '');
    expect(open().tasks(one.id)).toMatchObject([{ title: 'A title', result: '' }]);
    fs.rmSync(taskFile(one.id, 't-1'));
    expect(open().tasks(one.id)).toMatchObject([{ title: 'A title', result: '' }]);
  });

  it('a damaged project keeps its tasks and tells nothing else; a project with a good copy goes on', () => {
    const one = make({ name: 'one' });
    const two = make({ name: 'two' });
    vault.join(one.id, record('t-1'));
    vault.join(two.id, record('t-2'));
    saved(vault.update(two.id, two.rev, { goal: 'later' }));
    fs.writeFileSync(projectFile(dataDir, one.id), '{}');
    fs.writeFileSync(projectFile(dataDir, two.id), '{}');

    const again = open();
    expect(again.membershipOf('t-1')).toEqual({ kind: 'unreadable', projectId: one.id });
    expect(again.get(one.id)).toBeUndefined();
    expect(again.ofOwner(OWNER).map((p) => p.name)).toEqual(['two']);
    expect(again.membershipOf('t-2')).toMatchObject({ kind: 'project', project: { goal: '' } });
    expect(again.join(one.id, record('t-3'))).toMatchObject({ ok: false, reason: 'missing' });
    again.record('t-1', { title: 'x' });
    expect(fs.readFileSync(taskFile(one.id, 't-1'), 'utf-8')).toContain('A title');

    // The folder without its file is the same: never "no project".
    fs.rmSync(projectFile(dataDir, one.id));
    expect(open().membershipOf('t-1')).toEqual({ kind: 'unreadable', projectId: one.id });
  });

  it('a thread whose last task is of a damaged project is not an ordinary one', () => {
    const one = make();
    vault.join(one.id, record('t-1'));
    fs.writeFileSync(projectFile(dataDir, one.id), '{}');
    const again = open();
    expect(() => again.projectOfThread('C0ROCKET-t-1')).toThrow(/cannot be read/);
    expect(again.projectOfThread('C0ROCKET-9.9')).toBeUndefined();
    setProjectVault(again);
    expect(goesOnInProject('C0ROCKET-t-1', OWNER)).toBe(true);
    expect(goesOnInProject('C0ROCKET-9.9', OWNER)).toBe(false);
  });

  it('a vault folder that cannot be listed throws every time, and works again when it can', () => {
    const one = make();
    vault.join(one.id, record('t-1'));
    const dir = projectVaultDir(dataDir);
    fs.renameSync(dir, `${dir}-away`);
    fs.writeFileSync(dir, 'not a folder');
    const again = open();
    setProjectVault(again);
    for (let n = 0; n < 2; n += 1) {
      expect(() => again.membershipOf('t-1')).toThrow();
      expect(() => again.membershipOf('ordinary')).toThrow();
      expect(() => again.get(one.id)).toThrow();
      expect(goesOnInProject('C0ROCKET-9.9', OWNER)).toBe(true);
    }
    fs.rmSync(dir);
    fs.renameSync(`${dir}-away`, dir);
    expect(again.membershipOf('t-1')).toMatchObject({ kind: 'project' });
    expect(again.membershipOf('ordinary')).toBeUndefined();
  });

  it('the records of a project that cannot be listed throw too', () => {
    const one = make();
    const dir = path.dirname(taskFile(one.id, 't-1'));
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    fs.writeFileSync(dir, 'not a folder');
    expect(() => open().membershipOf('ordinary')).toThrow();
  });

  it('what is no project and no record in the folders is left alone', () => {
    const one = make();
    vault.join(one.id, record('t-1'));
    fs.mkdirSync(path.join(projectVaultDir(dataDir), '.trash'));
    fs.writeFileSync(path.join(projectVaultDir(dataDir), 'notes.txt'), 'x');
    fs.writeFileSync(`${taskFile(one.id, 't-9')}.12.ab.tmp`, '{}');
    const again = open();
    expect(again.membershipOf('t-9')).toBeUndefined();
    expect(tasksOf(again, one.id)).toEqual(['t-1']);
  });

  it('a project that could not be saved was not made or changed', () => {
    const one = make();
    fs.mkdirSync(`${projectFile(dataDir, one.id)}.bak`);
    expect(() => vault.update(one.id, one.rev, { name: 'Moon' })).toThrow();
    expect(vault.get(one.id)).toEqual(one);
    fs.mkdirSync(path.join(projectDir(dataDir, one.id), 'tasks'));
    fs.mkdirSync(taskFile(one.id, 't-1'));
    expect(() => vault.join(one.id, record('t-1'))).toThrow();
    expect(vault.membershipOf('t-1')).toBeUndefined();
  });
});

describe('a task', () => {
  it('is in one project for good', () => {
    const one = make({ name: 'one' });
    const two = make({ name: 'two' });
    expect(vault.join(one.id, record('t-1'))).toEqual({ ok: true });
    expect(vault.join(one.id, record('t-1', { title: 'again' }))).toEqual({ ok: true });
    expect(vault.tasks(one.id)).toMatchObject([{ title: 'A title' }]);
    expect(vault.join(two.id, record('t-1'))).toMatchObject({ ok: false, reason: 'invalid' });
    vault.delete(one.id);
    expect(vault.join(two.id, record('t-1'))).toMatchObject({ ok: false, reason: 'invalid' });
    expect(tasksOf(open(), two.id)).toEqual([]);
  });

  it('an id that is no file name is refused, and one that is an object’s own key is an id like any other', () => {
    const one = make();
    for (const bad of ['', '../x', 'a/b', 'a.b', 'x'.repeat(81)]) {
      expect(() => vault.join(one.id, record(bad))).toThrow(/not a task id/);
    }
    expect(vault.membershipOf('__proto__')).toBeUndefined();
    expect(vault.join(one.id, record('__proto__'))).toEqual({ ok: true });
    expect(vault.membershipOf('__proto__')).toMatchObject({ kind: 'project' });
    expect(open().membershipOf('constructor')).toBeUndefined();
    expect(vault.membershipOf(undefined)).toBeUndefined();
  });

  it('keeps the first request and the last known title and result', () => {
    const one = make();
    vault.join(one.id, record('t-1', { title: '', request: '' }));
    vault.record('t-1', { title: 'Named', request: 'First', result: 'Done', costUsd: 2, lastActivityAt: 5 });
    vault.record('t-1', { title: '', request: 'Second', result: '', sessionKey: '', costUsd: 3, lastActivityAt: 6 });
    expect(open().tasks(one.id)).toMatchObject([
      { title: 'Named', request: 'First', result: 'Done', sessionKey: 'C0ROCKET-t-1', costUsd: 3, lastActivityAt: 6 },
    ]);
    vault.record('ordinary', { title: 'x' });
    vault.record(undefined, { title: 'x' });
    expect(tasksOf(vault, one.id)).toEqual(['t-1']);
  });

  it('ends, and is open again', () => {
    const one = make();
    vault.join(one.id, record('t-1'));
    vault.record('t-1', { endedAt: 9_000 });
    expect(open().tasks(one.id)[0].endedAt).toBe(9_000);
    vault.record('t-1', { endedAt: undefined });
    expect('endedAt' in open().tasks(one.id)[0]).toBe(false);
  });

  it('its record holds no secret', () => {
    const one = make();
    vault.join(one.id, record('t-1', { title: `a ${TOKEN}`, request: `b ${TOKEN}` }));
    vault.record('t-1', { result: `c ${TOKEN}` });
    expect(fs.readFileSync(taskFile(one.id, 't-1'), 'utf-8')).not.toContain('ghp_');
    expect(vault.tasks(one.id)).toMatchObject([
      { title: 'a [REDACTED]', request: 'b [REDACTED]', result: 'c [REDACTED]' },
    ]);
  });

  it('goes on under a new id in its project, whatever state the project is in', () => {
    const one = make({ name: 'one' });
    const shelved = make({ name: 'shelved' });
    const gone = make({ name: 'gone' });
    const torn = make({ name: 'torn' });
    for (const [n, project] of [one, shelved, gone, torn].entries()) vault.join(project.id, record(`t-${n}`));
    vault.setArchived(shelved.id, true);
    vault.delete(gone.id);
    fs.writeFileSync(projectFile(dataDir, torn.id), '{}');
    const again = open();
    for (let n = 0; n < 4; n += 1) again.carry(`t-${n}`, record(`n-${n}`));
    again.carry('ordinary', record('n-9'));

    for (const from of [again, open()]) {
      expect(from.membershipOf('n-0')).toMatchObject({ kind: 'project', project: { id: one.id } });
      expect(from.membershipOf('n-1')).toMatchObject({ kind: 'project', project: { id: shelved.id } });
      expect(from.membershipOf('n-2')).toEqual({ kind: 'deleted', projectId: gone.id });
      expect(from.membershipOf('n-3')).toEqual({ kind: 'unreadable', projectId: torn.id });
      expect(from.membershipOf('n-9')).toBeUndefined();
    }
    expect(fs.readFileSync(taskFile(gone.id, 'n-2'), 'utf-8')).toBe('{}\n');
  });

  it('a thread’s project is that of the last task that joined from it, where it is now', () => {
    const one = make({ name: 'one' });
    const two = make({ name: 'two' });
    vault.join(two.id, record('t-2', { sessionKey: 'C0-1.1' }));
    clock = 2_000;
    vault.join(one.id, record('t-1', { sessionKey: 'C0-1.1' }));
    expect(vault.projectOfThread('C0-1.1')?.name).toBe('one');
    expect(open().projectOfThread('C0-1.1')?.name).toBe('one');
    vault.record('t-1', { sessionKey: 'C0-2.2' });
    expect(vault.projectOfThread('C0-2.2')?.name).toBe('one');
    expect(vault.projectOfThread('C0-1.1')?.name).toBe('two');
    expect(vault.projectOfThread('C0-3.3')).toBeUndefined();

    setProjectVault(vault);
    expect(goesOnInProject('C0-1.1', OWNER)).toBe(true);
    expect(goesOnInProject('C0-1.1', OTHER)).toBe(false);
  });

  it('a new project has its memory on the disk, and one whose memory is lost is not taken for a new one', () => {
    const one = make();
    expect(vault.memory(one.id).view().items).toEqual([]);
    expect(everything(projectDir(dataDir, one.id))).toEqual(['memory.json', 'project.json']);
    fs.rmSync(memoryFile(dataDir, one.id));
    for (const from of [vault, open()]) expect(() => from.memory(one.id).view()).toThrow(/lost/);
  });

  it('the memory it reads is the file itself: another writer’s item is there at once', () => {
    const one = make();
    const view = () =>
      vault
        .memory(one.id)
        .view()
        .items.map((item) => item.title);
    expect(view()).toEqual([]);
    new ProjectMemory(dataDir, one.id).add({ type: 'task', taskId: 't-1' }, { kind: 'fact', title: 'new' });
    expect(view()).toEqual(['new']);
  });
});
