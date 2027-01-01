/** How a task gets into its project, stays in it, and what the project keeps of it. */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { projectDir, projectFile, projectVaultDir } from '@soma/process-shared/projects/memory.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ConversationSession } from '../../types';
import {
  carryProjectTask,
  firstLineOf,
  joinNewCard,
  leaveOfTurn,
  ownTitle,
  putArchivedIntoProject,
  putIntoProject,
  recordProjectTask,
  takeOutOfProject,
  taskRecordOf,
} from '../task';
import { projectTurnOf } from '../turn';
import { ARCHIVED_TEXT, type Project, ProjectVault, setProjectVault } from '../vault';

const OWNER = 'U0TASKOWN';
const OTHER = 'U0TASKOTH';
const KEY = 'C0TASK-1.1';
/** Shaped like a token, and put together here so that no file holds one. */
const TOKEN = `ghp_${'a1B2'.repeat(6)}`;

let dataDir: string;
let clock: number;
let vault: ProjectVault;
let project: Project;

function reopen(): void {
  vault = new ProjectVault(dataDir, () => clock);
  setProjectVault(vault);
}
function make(name: string, owner = OWNER): Project {
  const made = vault.create(owner, { name });
  if (!made.ok) throw new Error(made.message);
  return made.project;
}

beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'project-task-'));
  clock = 1_000;
  reopen();
  project = make('Rocket');
});
afterEach(() => {
  setProjectVault(undefined);
  delete process.env.SOMA_SANDBOX_ALLOW_UNAVAILABLE;
  delete process.env.SOMA_SANDBOX_OFF_ALLOWED;
  fs.rmSync(dataDir, { recursive: true, force: true });
});

function session(over: Partial<ConversationSession> = {}): ConversationSession {
  return {
    ownerId: OWNER,
    userId: OWNER,
    channelId: 'C0TASK',
    threadTs: '1.1',
    isActive: true,
    lastActivity: new Date(5_000),
    taskId: 'task-1',
    ...over,
  } as ConversationSession;
}
const kept = (id = project.id) => vault.tasks(id)[0];
/** No file of any task, in no project. */
const nothingKept = () => fs.existsSync(path.join(projectDir(dataDir, project.id), 'tasks'));

describe('firstLineOf', () => {
  it.each([
    ['## Title\nmore', 'Title'],
    ['\n\n  > - **굵게** 쓴 `code` 줄  \n둘째', '굵게 쓴 code 줄'],
    ['*로그인*을 _정말_ 고친다', '로그인을 정말 고친다'],
    ['user_id와 MAX_RETRY_COUNT 고쳐줘', 'user_id와 MAX_RETRY_COUNT 고쳐줘'],
    ['src/*.ts 를 ~/work 로', 'src/*.ts 를 ~/work 로'],
    ['get__total 과 __굵게__', 'get__total 과 굵게'],
    ['#123 고쳐줘', '#123 고쳐줘'],
    ['-1을 돌려준다', '-1을 돌려준다'],
    ['```ts\nconst a = 1;\n```', 'const a = 1;'],
    ['---\n***\n| --- |\n본문', '본문'],
    ['a\t\tb\r\nc', 'a b'],
    ['👍', '👍'],
    ['', ''],
    [undefined, ''],
    [' \n - \n```\n```', ''],
  ])('%j → %j', (text, line) => {
    expect(firstLineOf(text, 100)).toBe(line);
  });

  it('is cut to its length, never in the middle of an emoji', () => {
    expect(firstLineOf('x'.repeat(10), 10)).toBe('x'.repeat(10));
    expect(firstLineOf('x'.repeat(11), 10)).toBe(`${'x'.repeat(9)}…`);
    expect(firstLineOf(`${'x'.repeat(8)}😀😀`, 10)).toBe(`${'x'.repeat(8)}…`);
    expect(firstLineOf(`${'가 '.repeat(500_000)}`, 300)).toHaveLength(300);
  });

  it('takes a very long line of marks in its stride', () => {
    const from = Date.now();
    for (const mark of [' ', '- ', '_', '*', '`', '#', '> ', '| ', '~']) {
      expect(firstLineOf(`a${mark.repeat(200_000)}b`, 300).length).toBeLessThanOrEqual(300);
      expect(firstLineOf(`${mark.repeat(200_000)}b`, 300).length).toBeLessThanOrEqual(300);
    }
    expect(Date.now() - from).toBeLessThan(5_000);
  });

  it('leaves out a secret before it takes marks off or cuts', () => {
    expect(firstLineOf(`use ${TOKEN}`, 300)).toBe('use [REDACTED]');
    expect(firstLineOf(`${'x'.repeat(280)} ${TOKEN}`, 300)).not.toContain('gh');
  });
});

describe('taskRecordOf', () => {
  it('has what the session says of its thread, its words, its links and its cost', () => {
    const record = taskRecordOf(
      session({
        conversationId: 'conv-1',
        summaryTitle: '쿠폰 합치기',
        initialInstruction: '# 쿠폰을 합쳐줘\n자세히',
        executiveSummary: { tldr: ['**PR**을 열었습니다', '둘째'], at: 1 },
        taskUsage: {
          costUsd: 1.25,
          inputTokens: 5,
          outputTokens: 6,
          cacheCreateTokens: 7,
          cacheReadTokens: 8,
        } as never,
        linkHistory: {
          issues: [
            { url: 'https://jira.acme.test/browse/ABC-1', type: 'issue', provider: 'jira', status: 'In Progress' },
          ],
          prs: [
            { url: 'https://github.com/acme/a/pull/1', type: 'pr', provider: 'github', status: 'open' },
            { url: 'https://github.com/acme/a/pull/2', type: 'pr', provider: 'github', status: 'merged' },
          ],
          docs: [{ url: 'https://wiki.acme.test/pages/1/Plan', type: 'doc', provider: 'unknown' }],
        } as never,
      }),
      KEY,
    );
    expect(record).toEqual({
      ownerId: OWNER,
      sessionKey: KEY,
      channelId: 'C0TASK',
      threadTs: '1.1',
      conversationId: 'conv-1',
      title: '쿠폰 합치기',
      request: '쿠폰을 합쳐줘',
      result: 'PR을 열었습니다',
      lastActivityAt: 5_000,
      costUsd: 1.25,
      tokens: { input: 5, output: 6, cacheWrite: 7, cacheRead: 8 },
      work: { prs: [], added: 0, removed: 0, files: 0, pages: 0 },
      links: [
        { kind: 'issue', url: 'https://jira.acme.test/browse/ABC-1', label: 'ABC-1' },
        { kind: 'pr', url: 'https://github.com/acme/a/pull/2', label: '#2', state: 'merged' },
        { kind: 'doc', url: 'https://wiki.acme.test/pages/1/Plan', label: 'Plan' },
        { kind: 'pr', url: 'https://github.com/acme/a/pull/1', label: '#1', state: 'open' },
      ],
    });
  });

  it('a session that says nothing yet leaves the words empty, without a stand-in title', () => {
    expect(taskRecordOf(session({ threadTs: undefined }), 'C0TASK')).toMatchObject({
      title: '',
      request: '',
      result: '',
      costUsd: 0,
      links: [],
    });
    for (const standIn of ['New Session', 'Session Reset', 'Direct (skipDispatch)', 'Untitled', undefined]) {
      expect(ownTitle(standIn)).toBe('');
    }
    expect(ownTitle('A title')).toBe('A title');
  });
});

describe('joinNewCard', () => {
  it('the launcher’s project: the card is its task before it runs, with what was asked', () => {
    clock = 7_000;
    const card = session({ initialInstruction: undefined });
    expect(
      joinNewCard(card, KEY, { projectId: project.id, speaker: OWNER, request: '**쿠폰**을 합쳐줘' }),
    ).toBeUndefined();
    expect(kept()).toMatchObject({ taskId: 'task-1', sessionKey: KEY, request: '쿠폰을 합쳐줘', joinedAt: 7_000 });
    expect('joinedLate' in kept()).toBe(false);
    expect(projectTurnOf(card, OWNER)).toMatchObject({ project: { id: project.id } });
  });

  it.each([
    ['a project that is not there', () => ({ projectId: 'p-0000000000000000' }), 'deleted'],
    ['an id that is no text', () => ({ projectId: { id: 1 } }), 'deleted'],
    ['null', () => ({ projectId: null }), 'deleted'],
    ['an object’s own key', () => ({ projectId: '__proto__' }), 'deleted'],
    ['someone else’s project', () => ({ projectId: make('Theirs', OTHER).id }), 'not-allowed'],
    ['another speaker', () => ({ projectId: project.id, speaker: OTHER }), 'not-allowed'],
    ['an epic, an epic’s child, an incident', () => ({ projectId: project.id, special: true }), 'special'],
  ])('the launcher named %s: refused, and in no project', (_what, card, refused) => {
    expect(joinNewCard(session(), KEY, { speaker: OWNER, ...card() })).toMatchObject({ refused });
    expect(nothingKept()).toBe(false);
  });

  it('someone else’s: refused until they are let in, and one who was let in makes a task of their own', () => {
    const card = { projectId: project.id, speaker: OTHER };
    vault.allow(project.id, { userId: OTHER, by: OWNER });
    expect(joinNewCard(session({ ownerId: OTHER }), KEY, card)).toBeUndefined();
    expect(kept()).toMatchObject({ ownerId: OTHER });
    expect(kept()).not.toHaveProperty('allowed');
  });

  it('let in for this one task: it is theirs to go on with, also in a later card of its thread, and no other', () => {
    const card = { projectId: project.id, speaker: OTHER, letInBy: OWNER };
    expect(joinNewCard(session({ ownerId: OTHER }), KEY, card)).toBeUndefined();
    expect(kept()).toMatchObject({ allowed: [{ userId: OTHER, by: OWNER }] });
    expect(vault.mayInstruct(project, OTHER)).toBe(false);
    expect(joinNewCard(session({ taskId: 'task-2', ownerId: OTHER }), KEY, { speaker: OTHER })).toBeUndefined();
    expect(vault.mayInstruct(project, OTHER, 'task-2')).toBe(true);
    // Taken back: what they write there next is an ordinary task.
    vault.disallow(project.id, OTHER);
    expect(joinNewCard(session({ taskId: 'task-3', ownerId: OTHER }), KEY, { speaker: OTHER })).toBeUndefined();
    expect(vault.membershipOf('task-3')).toBeUndefined();
  });

  it('a session that is another person’s is refused', () => {
    const card = { projectId: project.id, speaker: OWNER };
    expect(joinNewCard(session({ ownerId: OTHER }), KEY, card)).toMatchObject({ refused: 'not-allowed' });
  });

  it('deleted meanwhile: refused, and in no project', () => {
    vault.delete(project.id);
    expect(joinNewCard(session(), KEY, { projectId: project.id, speaker: OWNER })).toMatchObject({
      refused: 'deleted',
    });
    expect(vault.membershipOf('task-1')).toBeUndefined();
  });

  describe('its own project does not take it now (archived, or without a sure sandbox)', () => {
    const card = { speaker: OWNER, request: 'Draft the notes' };
    const next = () => session({ taskId: 'task-2' });
    it.each([
      ['archived', () => vault.setArchived(project.id, true), () => vault.setArchived(project.id, false)],
      [
        'no-sandbox',
        () => {
          process.env.SOMA_SANDBOX_ALLOW_UNAVAILABLE = 'true';
        },
        () => {
          delete process.env.SOMA_SANDBOX_ALLOW_UNAVAILABLE;
        },
      ],
    ])('%s: refused and kept with the reason, and its thread stays the project’s', (refused, close, open) => {
      close();
      const refusal = joinNewCard(session(), KEY, { ...card, projectId: project.id });
      expect(refusal).toMatchObject({ refused });
      reopen();
      expect(vault.tasks(project.id)).toEqual([
        expect.objectContaining({
          taskId: 'task-1',
          sessionKey: KEY,
          request: 'Draft the notes',
          result: refusal?.text.replace(/`/g, ''),
          endedAt: expect.any(Number),
        }),
      ]);
      // Asked again in that thread: refused for the same reason, without another record.
      expect(joinNewCard(next(), KEY, card)).toEqual(refusal);
      expect(vault.membershipOf('task-2')).toBeUndefined();
      open();
      expect(joinNewCard(next(), KEY, card)).toBeUndefined();
      expect(vault.membershipOf('task-2')).toMatchObject({ project: { id: project.id } });
    });

    it('that it cannot be kept changes nothing of the refusal', () => {
      vault.setArchived(project.id, true);
      fs.writeFileSync(path.join(projectDir(dataDir, project.id), 'tasks'), 'not a folder');
      expect(joinNewCard(session(), KEY, { ...card, projectId: project.id })).toMatchObject({ refused: 'archived' });
      expect(joinNewCard(session({ taskId: undefined }), KEY, { ...card, projectId: project.id })).toMatchObject({
        refused: 'archived',
      });
      expect(vault.membershipOf('task-1')).toBeUndefined();
    });

    it('an epic is none of its tasks, whatever state it is in', () => {
      vault.setArchived(project.id, true);
      expect(joinNewCard(session(), KEY, { ...card, projectId: project.id, special: true })).toMatchObject({
        refused: 'archived',
      });
      expect(vault.membershipOf('task-1')).toBeUndefined();
    });
  });

  it('a card without a task id, one that cannot be saved, and an unreadable vault do not start', () => {
    const card = { projectId: project.id, speaker: OWNER };
    expect(joinNewCard(session({ taskId: undefined }), KEY, card)).toMatchObject({ refused: 'unreadable' });
    fs.writeFileSync(path.join(projectDir(dataDir, project.id), 'tasks'), 'not a folder');
    expect(joinNewCard(session(), KEY, card)).toMatchObject({ refused: 'unreadable' });
    expect(vault.membershipOf('task-1')).toBeUndefined();

    fs.rmSync(projectVaultDir(dataDir), { recursive: true });
    fs.writeFileSync(projectVaultDir(dataDir), 'not a folder');
    reopen();
    expect(joinNewCard(session(), KEY, card)).toMatchObject({ refused: 'unreadable' });
    expect(joinNewCard(session(), KEY, { speaker: OWNER })).toMatchObject({ refused: 'unreadable' });
  });

  describe('in a thread whose last task was the project’s', () => {
    beforeEach(() => {
      expect(joinNewCard(session(), KEY, { projectId: project.id, speaker: OWNER })).toBeUndefined();
    });
    const next = (over: Partial<ConversationSession> = {}) => session({ taskId: 'task-2', ...over });

    it('the owner’s new card goes on in the project', () => {
      clock = 2_000;
      expect(joinNewCard(next(), KEY, { speaker: OWNER, request: '이어서' })).toBeUndefined();
      expect(vault.membershipOf('task-2')).toMatchObject({ kind: 'project', project: { id: project.id } });
      expect(vault.tasks(project.id)).toHaveLength(2);
    });

    it('another person’s card, one in another thread, and an epic there are ordinary', () => {
      expect(joinNewCard(next({ ownerId: OTHER }), KEY, { speaker: OTHER })).toBeUndefined();
      expect(joinNewCard(next({ ownerId: OTHER }), KEY, { speaker: OWNER })).toBeUndefined();
      expect(joinNewCard(next(), KEY, { speaker: OTHER })).toBeUndefined();
      expect(joinNewCard(next(), 'C0TASK-9.9', { speaker: OWNER })).toBeUndefined();
      expect(joinNewCard(next(), KEY, { speaker: OWNER, special: true })).toBeUndefined();
      expect(vault.membershipOf('task-2')).toBeUndefined();
    });

    it('an archived or unreadable project holds it, a deleted one lets the thread start anew', () => {
      vault.setArchived(project.id, true);
      expect(joinNewCard(next(), KEY, { speaker: OWNER })).toMatchObject({ refused: 'archived' });
      const text = fs.readFileSync(projectFile(dataDir, project.id), 'utf-8');
      fs.rmSync(`${projectFile(dataDir, project.id)}.bak`, { force: true });
      fs.writeFileSync(projectFile(dataDir, project.id), '{');
      reopen();
      expect(joinNewCard(next(), KEY, { speaker: OWNER })).toMatchObject({ refused: 'unreadable' });
      expect(joinNewCard(next(), 'C0TASK-9.9', { speaker: OWNER })).toBeUndefined();
      fs.writeFileSync(projectFile(dataDir, project.id), text);
      reopen();
      vault.delete(project.id);
      expect(joinNewCard(next(), KEY, { speaker: OWNER })).toBeUndefined();
      expect(vault.membershipOf('task-2')).toBeUndefined();
      expect(vault.membershipOf('task-1')).toMatchObject({ kind: 'deleted' });
    });
  });
});

describe('carryProjectTask', () => {
  beforeEach(() => {
    expect(joinNewCard(session(), KEY, { projectId: project.id, speaker: OWNER, request: 'ask' })).toBeUndefined();
  });

  it('the same id in another thread: the record moves with it and is open', () => {
    recordProjectTask(session(), KEY, { ended: true });
    expect(carryProjectTask('task-1', session({ threadTs: '2.2' }), 'C0TASK-2.2')).toBe(true);
    expect(vault.tasks(project.id)).toHaveLength(1);
    expect(kept()).toMatchObject({ sessionKey: 'C0TASK-2.2', threadTs: '2.2', request: 'ask' });
    expect('endedAt' in kept()).toBe(false);
  });

  it('a new id joins the same project, an archived one too', () => {
    vault.setArchived(project.id, true);
    expect(carryProjectTask('task-1', session({ taskId: 'task-2' }), KEY)).toBe(true);
    reopen();
    expect(vault.membershipOf('task-2')).toMatchObject({ project: { id: project.id } });
    expect(vault.membershipOf('task-1')).toMatchObject({ project: { id: project.id } });
  });

  it('an ordinary task has nothing to carry', () => {
    expect(carryProjectTask(undefined, session({ taskId: 'task-2' }), KEY)).toBe(true);
    expect(carryProjectTask('task-9', session({ taskId: undefined }), KEY)).toBe(true);
    expect(vault.membershipOf('task-2')).toBeUndefined();
  });

  it('not saved, or without an id to save it under: false, and the session must not run', () => {
    expect(carryProjectTask('task-1', session({ taskId: undefined }), KEY)).toBe(false);
    const tasks = path.join(projectDir(dataDir, project.id), 'tasks');
    fs.mkdirSync(path.join(tasks, 'task-2.json'));
    expect(carryProjectTask('task-1', session({ taskId: 'task-2' }), KEY)).toBe(false);
    expect(vault.membershipOf('task-2')).toBeUndefined();

    fs.rmSync(projectVaultDir(dataDir), { recursive: true });
    fs.writeFileSync(projectVaultDir(dataDir), 'not a folder');
    reopen();
    expect(carryProjectTask('task-1', session({ taskId: 'task-2' }), KEY)).toBe(false);
  });
});

describe('recordProjectTask', () => {
  beforeEach(() => {
    expect(joinNewCard(session(), KEY, { projectId: project.id, speaker: OWNER })).toBeUndefined();
  });

  it('brings the record up to date: the summary’s line, else the turn’s first one', () => {
    recordProjectTask(session({ initialInstruction: 'Do it' }), KEY, { result: '\n**Done.**\nmore' });
    expect(kept()).toMatchObject({ request: 'Do it', result: 'Done.' });
    recordProjectTask(session({ executiveSummary: { tldr: ['Opened a PR'], at: 1 } }), KEY, { result: 'other' });
    expect(kept().result).toBe('Opened a PR');
    recordProjectTask(session(), KEY);
    expect(kept()).toMatchObject({ request: 'Do it', result: 'Opened a PR' });
  });

  it('a closed task stays ended when its last turn reports afterwards, and opens again with a new session', () => {
    const closed = session({ terminated: true });
    recordProjectTask(closed, KEY, { ended: true });
    const { endedAt } = kept();
    expect(endedAt).toBeGreaterThan(0);
    recordProjectTask(closed, KEY, { result: 'late' });
    expect(kept()).toMatchObject({ endedAt, result: 'late' });
    recordProjectTask(session(), KEY);
    expect('endedAt' in kept()).toBe(false);
  });

  it('never throws, and an ordinary task leaves nothing', () => {
    expect(() => recordProjectTask(undefined, KEY)).not.toThrow();
    recordProjectTask(session({ taskId: 'task-9' }), KEY, { result: 'x' });
    expect(vault.tasks(project.id)).toHaveLength(1);

    const tasks = path.join(projectDir(dataDir, project.id), 'tasks');
    fs.rmSync(tasks, { recursive: true });
    fs.writeFileSync(tasks, 'not a folder');
    expect(() => recordProjectTask(session(), KEY, { result: 'x' })).not.toThrow();
    fs.rmSync(projectVaultDir(dataDir), { recursive: true });
    fs.writeFileSync(projectVaultDir(dataDir), 'not a folder');
    reopen();
    expect(() => recordProjectTask(session(), KEY, { ended: true })).not.toThrow();
  });
});

describe('putIntoProject', () => {
  const put = (over: Partial<ConversationSession> = {}, by = OWNER, id = project.id) =>
    putIntoProject(session(over), KEY, id, by);

  it('an ordinary task is in, for good, and says that it came late', () => {
    clock = 8_000;
    expect(put({ initialInstruction: 'Do it', summaryTitle: 'A title' })).toEqual({ ok: true });
    expect(kept()).toMatchObject({ joinedLate: true, joinedAt: 8_000, request: 'Do it', title: 'A title' });
    recordProjectTask(session(), KEY);
    expect(kept()).toMatchObject({ joinedLate: true, joinedAt: 8_000 });
    const other = make('Other');
    for (const id of [project.id, other.id]) expect(put({}, OWNER, id)).toMatchObject({ ok: false, status: 409 });
    expect(vault.tasks(other.id)).toEqual([]);
  });

  it('a project or a task of another person is not there', () => {
    const missing = { ok: false, status: 404 };
    expect(put({}, OTHER)).toMatchObject(missing);
    expect(put({ ownerId: OTHER })).toMatchObject(missing);
    expect(put({}, OWNER, 'p-0000000000000000')).toMatchObject(missing);
    expect(put({}, OWNER, '../x')).toMatchObject(missing);
  });

  it.each([
    ['an epic', { kind: 'epic' as const }],
    ['an epic’s child', { parentTaskId: 'task-0' }],
    ['an incident', { incidentRequest: {} as never }],
    ['a card on a node', { nodePlacement: {} as never }],
    ['a session without a task id', { taskId: undefined }],
  ])('%s is refused with a reason', (_what, over) => {
    const refused = put(over);
    expect(refused).toMatchObject({ ok: false, status: 409 });
    expect(!refused.ok && refused.message.length).toBeGreaterThan(10);
    expect(vault.tasks(project.id)).toEqual([]);
  });

  it('without a sure sandbox its next turn would be refused, so it stays an ordinary task', () => {
    process.env.SOMA_SANDBOX_ALLOW_UNAVAILABLE = 'true';
    const put = putIntoProject(session(), KEY, project.id, OWNER);
    expect(put).toMatchObject({ ok: false, status: 409, message: expect.stringContaining('샌드박스') });
    expect(projectTurnOf(session(), OWNER)).toBeUndefined();
  });

  it('on a host where the sandbox can be off none is taken: it may have run outside, or still does', () => {
    process.env.SOMA_SANDBOX_OFF_ALLOWED = 'true';
    // Whatever the switch of who asks says now: the turn may be another admin's.
    expect(put()).toMatchObject({ ok: false, status: 409, message: expect.stringContaining('새 작업') });
    expect(vault.tasks(project.id)).toEqual([]);
    delete process.env.SOMA_SANDBOX_OFF_ALLOWED;
    expect(put()).toEqual({ ok: true });
  });

  it('an archived project takes none', () => {
    vault.setArchived(project.id, true);
    expect(put()).toEqual({ ok: false, status: 409, message: ARCHIVED_TEXT });
  });
});

describe('takeOutOfProject', () => {
  const join = (taskId: string, over = {}) => {
    const joined = vault.join(project.id, { ...taskRecordOf(session({ taskId }), KEY), taskId, ...over });
    if (!joined.ok) throw new Error(joined.message);
  };

  it('is an ordinary task from then on, also after a restart, with its thread’s earlier cards', () => {
    join('task-0', { endedAt: 5 });
    join('task-1');
    const live = session({
      taskId: 'task-1',
      systemPrompt: 'with the project',
      projectPrompt: { projectId: 'p1', userRevision: '1', text: 'x' },
    });
    const out = takeOutOfProject(project.id, 'task-1', OWNER, (id) => (id === 'task-1' ? live : undefined));
    expect(out).toMatchObject({ ok: true });
    expect(live.systemPrompt).toBeUndefined();
    expect(live.projectPrompt).toBeUndefined();
    for (const each of [vault, new ProjectVault(dataDir)]) {
      setProjectVault(each);
      expect(projectTurnOf(live, OWNER)).toBeUndefined();
      expect(each.tasks(project.id)).toEqual([]);
      expect(each.projectOfThread(KEY)).toBeUndefined();
    }
    reopen();
    // It can come back, or go to another project.
    expect(putIntoProject(live, KEY, make('Other').id, OWNER)).toEqual({ ok: true });
  });

  it('the turn that runs while it is taken out is the project’s to its end: its person’s memory hears nothing of it', () => {
    join('task-1');
    const live = session({ taskId: 'task-1', turnOfProject: project.id });
    const kept: string[] = [];
    const ends = (result: string) => leaveOfTurn(live, KEY, result, () => kept.push(result));
    ends('in the project');
    expect(vault.tasks(project.id)[0].result).toBe('in the project');
    expect(takeOutOfProject(project.id, 'task-1', OWNER, () => live)).toMatchObject({ ok: true });
    ends('taken out meanwhile');
    expect(vault.tasks(project.id)).toEqual([]);
    // Its next turn is an ordinary one (`build-stream-options.ts`).
    live.turnOfProject = undefined;
    ends('an ordinary one');
    expect(kept).toEqual(['an ordinary one']);
  });

  it('the turn that runs while it is moved to another project tells that one nothing', () => {
    join('task-1');
    const live = session({ taskId: 'task-1', turnOfProject: project.id });
    takeOutOfProject(project.id, 'task-1', OWNER, () => live);
    const other = make('Other');
    expect(putIntoProject(live, KEY, other.id, OWNER)).toEqual({ ok: true });
    leaveOfTurn(live, KEY, 'made on the first one’s instructions', () => {});
    expect(vault.tasks(other.id)[0].result).toBe('');
    live.turnOfProject = other.id;
    leaveOfTurn(live, KEY, 'its own', () => {});
    expect(vault.tasks(other.id)[0].result).toBe('its own');
  });

  it('by its owner or the project’s, and by nobody else', () => {
    join('task-1', { ownerId: OTHER });
    expect(takeOutOfProject(project.id, 'task-1', 'U0THIRD', () => undefined)).toMatchObject({
      ok: false,
      status: 404,
    });
    expect(takeOutOfProject(make('Other').id, 'task-1', OWNER, () => undefined)).toMatchObject({ ok: false });
    expect(vault.tasks(project.id)).toHaveLength(1);
    expect(takeOutOfProject(project.id, 'task-1', OTHER, () => undefined)).toMatchObject({ ok: true });
  });

  it('where the sandbox can be off, a task goes in once nothing of it runs', () => {
    process.env.SOMA_SANDBOX_OFF_ALLOWED = 'true';
    expect(putIntoProject(session(), KEY, project.id, OWNER, { atRest: true })).toEqual({ ok: true });
  });

  it('a closed task goes in as one that is over', () => {
    const archived = {
      archivedAt: 9_000,
      archiveReason: 'terminated' as const,
      sessionKey: KEY,
      taskId: 'task-9',
      ownerId: OWNER,
      channelId: 'C1',
      title: 'Old work',
      lastActivity: new Date(8_000).toISOString(),
    };
    expect(putArchivedIntoProject(archived, project.id, OTHER)).toMatchObject({ ok: false, status: 404 });
    expect(putArchivedIntoProject(archived, project.id, OWNER)).toEqual({ ok: true });
    expect(vault.recordOf('task-9')).toMatchObject({
      title: 'Old work',
      endedAt: 9_000,
      lastActivityAt: 8_000,
      joinedLate: true,
    });
    expect(putArchivedIntoProject(archived, project.id, OWNER)).toMatchObject({ ok: false, status: 409 });
  });
});
