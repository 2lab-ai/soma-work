/**
 * Projects: what a person's tasks belong to. Each has its goal and instructions, its own memory
 * (`@soma/process-shared/projects/memory`) and its own list of tasks, under `DATA_DIR/project-vault/<projectId>/`:
 *
 *   project.json          name, owner, goal, instructions, defaults, state
 *   memory.json           decisions, facts, proposals
 *   tasks/<taskId>.json   one record per task: what it was asked, how it ended, its thread, links and cost
 *   left/<taskId>.json    what was on record of a task that a person took out
 *
 * Which project a task belongs to is the NAME of its record. A task in a project never runs as an ordinary one until a
 * person takes it out (`leave`), so that answer must not hang on a file's content: a damaged record costs its text, not the membership, and a
 * damaged project stops its tasks (`projectTurnOf`) instead of letting them loose on the owner's personal memory. For
 * the same reason a deleted project leaves its folder, with the empty records of its tasks and nothing else.
 *
 * Who else may instruct its tasks is kept here too, and nowhere else (`mayInstruct`): the whole project's in
 * `project.json`, one task's in its record.
 *
 * Nothing here is in `sessions.json`, and no path holds a user's name: a project has an id and an owner.
 *
 * The bot's process is the only writer and every call is synchronous. Projects and records are held in memory and
 * written through; the memory file is read from disk each time (a turn's model-command server writes it too).
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { atomicWriteJson, readJsonWithBackup } from '@soma/common/atomic-json';
import { redactMemoryText } from '@soma/common/logger';
import {
  isProjectId,
  newProjectId,
  PROJECT_GOAL_MAX,
  PROJECT_INSTRUCTIONS_MAX,
  ProjectMemory,
  projectDir,
  projectFile,
  projectVaultDir,
} from '@soma/process-shared/projects/memory.js';
import { DATA_DIR } from '../env-paths';
import { Logger } from '../logger';
import type { SessionTokens } from '../task-turn/epic-cost';
import type { TaskWork } from './usage';

const logger = new Logger('ProjectVault');

export const PROJECT_NAME_MAX = 80;
export { PROJECT_GOAL_MAX, PROJECT_INSTRUCTIONS_MAX };
export const PROJECTS_PER_OWNER_MAX = 100;
const EARLIER_TEXTS_MAX = 10;

/** What a deleted project keeps of a task: that it was the project's. (`atomicWriteJson` writes `{}` as this.) */
const EMPTY_RECORD = '{}\n';
const TASK_ID = /^[A-Za-z0-9_-]{1,80}$/;
const TASK_RECORD = /^([A-Za-z0-9_-]{1,80})\.json(?:\.bak)?$/;

/** What a project starts a new task with, unless the task is given its own. */
export interface ProjectDefaults {
  channelId?: string;
  /** `owner/repo`. */
  repo?: string;
  /** The model's nickname, as the new-task form names it. */
  model?: string;
  effort?: string;
  /** What the project's chat itself thinks with, apart from its tasks. Not there: what the person who speaks uses. */
  chatModel?: string;
  chatEffort?: string;
}

/**
 * What people other than its owner see of a project: its name, goal and work (`work`, unless the owner says otherwise),
 * its instructions and memory too (`all`), or nothing (`owner`).
 */
export type ProjectShare = 'work' | 'all' | 'owner';
export const PROJECT_SHARES: readonly ProjectShare[] = ['work', 'all', 'owner'];

/** Someone the owner, or an admin, let instruct a project's tasks. */
export interface ProjectGuest {
  userId: string;
  name?: string;
  /** Who let them in. */
  by: string;
  at: number;
}

export interface Project extends ProjectDefaults {
  id: string;
  ownerId: string;
  name: string;
  goal: string;
  instructions: string;
  status: 'active' | 'archived';
  rev: number;
  createdAt: number;
  updatedAt: number;
  archivedAt?: number;
  /** Not there: `work`. */
  share?: ProjectShare;
  /** Who may instruct all of its tasks and start new ones, beside its owner. */
  guests?: ProjectGuest[];
  /** When the instructions became what they are; not there: nobody has changed them since this is kept. */
  instructionsAt?: number;
  /** The goal and instructions before each change of them. Newest last. */
  earlier: { rev: number; at: number; goal: string; instructions: string }[];
}

export interface ProjectTaskLink {
  kind: 'pr' | 'issue' | 'doc';
  url: string;
  label?: string;
  state?: 'open' | 'draft' | 'merged' | 'closed';
}

/** A turn of a task, as its record tells of it. */
export interface RecordedTurn {
  /** When it started: also its name, no two turns of a process have the same. */
  at: number;
  /** Who wrote the message that opened it. */
  by?: string;
  /** What they wrote, one line. A turn of the host's own has none. */
  request?: string;
  /** The dashboard's id of that message, when it was sent with one. */
  ref?: string;
}

/** A turn the bot did not live to end: its answer never came. */
export interface TaskCut extends Omit<RecordedTurn, 'at'> {
  /** When the next start found it. */
  at: number;
  /** The turn's own `at`. */
  since: number;
  /** Its thread was told. */
  told?: true;
}

export interface ProjectTask {
  taskId: string;
  /** The task's thread, `channel-threadTs` as the registry keys it. It moves when the task moves to a new thread. */
  sessionKey: string;
  channelId: string;
  threadTs?: string;
  conversationId?: string;
  /** Whose task it is; not there: the project's owner's. */
  ownerId?: string;
  /** Who may instruct this one task, beside the project's owner and guests. */
  allowed?: ProjectGuest[];
  title: string;
  /** The first request, one line. */
  request: string;
  /** How it stands or ended, one line. */
  result: string;
  joinedAt: number;
  /** Put into the project after it had started as an ordinary task. */
  joinedLate?: true;
  lastActivityAt: number;
  endedAt?: number;
  costUsd: number;
  /** Not there: a record of before they were counted, or one that cannot be read. */
  tokens?: SessionTokens;
  work?: TaskWork;
  links: ProjectTaskLink[];
  /** The turn that is open (cut-turns.ts). */
  turn?: RecordedTurn;
  /** The one that was cut last, until another one is with the model or a person closed the task. */
  cut?: TaskCut;
  /** The name (`RecordedTurn.at`) of the turn that ended last, until the project's chat has heard of it. */
  unheard?: number;
  /** The ids its turns were opened with (`RecordedTurn.ref`), the last ones: whoever sent a message asks here whether it arrived. */
  took?: string[];
  /** The record's file cannot be read: only its membership is known. */
  damaged?: true;
}

export type ProjectRefusalReason = 'conflict' | 'missing' | 'invalid' | 'archived' | 'too-many';
export interface ProjectRefusal {
  ok: false;
  reason: ProjectRefusalReason;
  /** Korean, for the person who asked. */
  message: string;
  project?: Project;
}
export type ProjectResult = { ok: true; project: Project; redacted: boolean } | ProjectRefusal;

export type ProjectPatch = Partial<Pick<Project, 'name' | 'goal' | 'instructions'>> & {
  [K in keyof ProjectDefaults]?: string | null;
};

/** What the vault knows of a task's project. `unreadable`: it has one, and nothing about it can be told. */
export type Membership =
  | { kind: 'project'; project: Project }
  | { kind: 'deleted'; projectId: string }
  | { kind: 'unreadable'; projectId: string };

interface Entry {
  id: string;
  state: 'ok' | 'deleted' | 'unreadable';
  project?: Project;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const refuse = (reason: ProjectRefusalReason, message: string, project?: Project): ProjectRefusal => ({
  ok: false,
  reason,
  message,
  ...(project ? { project } : {}),
});

const isGuest = (value: unknown): boolean =>
  isRecord(value) && typeof value.userId === 'string' && typeof value.by === 'string' && typeof value.at === 'number';
const areGuests = (value: unknown): boolean => value === undefined || (Array.isArray(value) && value.every(isGuest));

/** A project file, or `deleted` for the mark a deleted one leaves; anything else throws. */
function validProject(raw: unknown): Project | 'deleted' {
  if (!isRecord(raw) || !isProjectId(raw.id)) throw new Error('not a project');
  if (raw.status === 'deleted') return 'deleted';
  if (raw.status !== 'active' && raw.status !== 'archived') throw new Error('no state');
  for (const key of ['ownerId', 'name', 'goal', 'instructions'] as const) {
    if (typeof raw[key] !== 'string') throw new Error(`no ${key}`);
  }
  if (!raw.ownerId || typeof raw.rev !== 'number' || !Array.isArray(raw.earlier)) throw new Error('not a project');
  if (raw.share !== undefined && !PROJECT_SHARES.includes(raw.share as ProjectShare)) throw new Error('no such share');
  if (!areGuests(raw.guests)) throw new Error('bad guests');
  return raw as unknown as Project;
}

function validTask(raw: unknown): ProjectTask {
  if (!isRecord(raw) || typeof raw.taskId !== 'string' || typeof raw.sessionKey !== 'string') {
    throw new Error('not a task record');
  }
  for (const key of ['title', 'request', 'result', 'channelId'] as const) {
    if (typeof raw[key] !== 'string') throw new Error(`no ${key}`);
  }
  if (typeof raw.costUsd !== 'number' || !Array.isArray(raw.links)) throw new Error('not a task record');
  if (!areGuests(raw.allowed)) throw new Error('bad guests');
  return withoutBadParts(raw as unknown as ProjectTask);
}

const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0;

/** Counts and turns that are not as they should be are left out: the task stays, and the sums go without them. */
function withoutBadParts(task: ProjectTask): ProjectTask {
  const { tokens, work, turn, cut, unheard, took, ...rest } = task;
  const tokensOk =
    isRecord(tokens) && ['input', 'output', 'cacheWrite', 'cacheRead'].every((key) => isCount(tokens[key]));
  const workOk =
    isRecord(work) &&
    ['added', 'removed', 'files', 'pages'].every((key) => isCount(work[key])) &&
    Array.isArray(work.prs) &&
    work.prs.every((pr) => isRecord(pr) && typeof pr.url === 'string' && isCount(pr.added) && isCount(pr.removed));
  return {
    ...rest,
    ...(tokensOk ? { tokens } : {}),
    ...(workOk ? { work } : {}),
    ...(isRecord(turn) && isCount(turn.at) ? { turn } : {}),
    ...(isRecord(cut) && isCount(cut.at) && isCount(cut.since) ? { cut } : {}),
    ...(isCount(unheard) ? { unheard } : {}),
    ...(Array.isArray(took) && took.every((ref) => typeof ref === 'string') ? { took } : {}),
  };
}

const TOOK_MAX = 20;
/** The record with the message of its open turn among those it took. */
function withTaken<T extends Pick<ProjectTask, 'turn' | 'took'>>(record: T): T {
  const ref = record.turn?.ref;
  return ref ? { ...record, took: [...(record.took ?? []).filter((id) => id !== ref), ref].slice(-TOOK_MAX) } : record;
}

/** The words the project keeps: a summary that went away (the next request wipes it) takes no known result with it. */
function knownBefore(
  before: ProjectTask,
  change: Partial<ProjectTask>,
): Pick<ProjectTask, 'title' | 'request' | 'result'> {
  return {
    title: change.title || before.title,
    request: before.request || change.request || '',
    result: change.result || before.result,
  };
}

/** Of two cards of one thread, the one that stands for it: the one not closed, else the one closed last. */
export function lastInThread(a: ProjectTask, b: ProjectTask): ProjectTask {
  if ((a.endedAt === undefined) !== (b.endedAt === undefined)) return a.endedAt === undefined ? a : b;
  if (a.endedAt !== undefined && b.endedAt !== undefined && a.endedAt !== b.endedAt) {
    return b.endedAt > a.endedAt ? b : a;
  }
  return b.joinedAt >= a.joinedAt ? b : a;
}

/**
 * What the cards of one thread have in common: a closed task's thread takes another card, with an id and a record of
 * its own. Only a person's own cards in one channel: who may see a task is told by its channel and its owner, so nothing
 * of another one's may be taken for its part. One whose thread is not known is alone.
 */
export function threadOf(project: Project, record: ProjectTask): string {
  return JSON.stringify([record.sessionKey || record.taskId, record.channelId, record.ownerId ?? project.ownerId]);
}

export class ProjectVault {
  private entries: Map<string, Entry> | undefined;
  /** taskId → projectId: the names of the record files. */
  private readonly members = new Map<string, string>();
  private readonly records = new Map<string, ProjectTask>();

  constructor(
    private readonly dataDir: string = DATA_DIR,
    private readonly now: () => number = Date.now,
  ) {}

  /** Read once, at the first question. A vault folder that cannot be listed throws: no task may pass as ordinary. */
  private loaded(): Map<string, Entry> {
    if (this.entries) return this.entries;
    const entries = new Map<string, Entry>();
    let names: string[] = [];
    try {
      names = fs.readdirSync(projectVaultDir(this.dataDir));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    this.members.clear();
    this.records.clear();
    for (const id of names.filter(isProjectId)) {
      const entry = this.readEntry(id);
      entries.set(id, entry);
      for (const name of this.recordNames(id)) {
        const taskId = TASK_RECORD.exec(name)?.[1];
        if (!taskId || this.members.has(taskId)) continue;
        this.members.set(taskId, id);
        if (entry.state !== 'deleted') this.records.set(taskId, this.readRecord(id, taskId));
      }
      if (entry.state === 'deleted') {
        try {
          this.clearDeleted(id);
        } catch (error) {
          // It is known as deleted all the same: that is no reason to hold every other task.
          logger.error('A deleted project’s files were not all removed', { projectId: id, error });
        }
      }
    }
    this.entries = entries;
    return entries;
  }

  private readEntry(id: string): Entry {
    try {
      const read = readJsonWithBackup(projectFile(this.dataDir, id), validProject);
      if (read === 'deleted') return { id, state: 'deleted' };
      if (read) return { id, state: 'ok', project: read };
      logger.error('A project folder without its project file — its tasks do not run', { projectId: id });
    } catch (error) {
      logger.error('A project cannot be read — its tasks do not run', { projectId: id, error });
    }
    return { id, state: 'unreadable' };
  }

  private recordNames(id: string): string[] {
    try {
      return fs.readdirSync(this.tasksDir(id));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
  }

  private readRecord(projectId: string, taskId: string): ProjectTask {
    try {
      const read = readJsonWithBackup(this.taskFile(projectId, taskId), validTask);
      if (read) return read;
    } catch (error) {
      logger.warn('A project task’s record cannot be read — the task stays in its project', {
        projectId,
        taskId,
        error,
      });
    }
    return {
      taskId,
      sessionKey: '',
      channelId: '',
      title: '',
      request: '',
      result: '',
      joinedAt: 0,
      lastActivityAt: 0,
      costUsd: 0,
      links: [],
      damaged: true,
    };
  }

  private tasksDir(projectId: string): string {
    return path.join(projectDir(this.dataDir, projectId), 'tasks');
  }

  private taskFile(projectId: string, taskId: string): string {
    if (!TASK_ID.test(taskId)) throw new Error('not a task id');
    return path.join(this.tasksDir(projectId), `${taskId}.json`);
  }

  private saveProject(project: Project): void {
    atomicWriteJson(
      projectFile(this.dataDir, project.id),
      { version: 1, ...project },
      {
        validatePrevious: (parsed) => validProject(parsed) !== 'deleted',
      },
    );
    this.loaded().set(project.id, { id: project.id, state: 'ok', project });
  }

  // ── projects ──────────────────────────────────────────────────────────────────────────────────────────────────

  create(ownerId: string, input: ProjectPatch): ProjectResult {
    if (!ownerId) return refuse('invalid', '로그인한 사용자만 프로젝트를 만들 수 있습니다');
    if (this.ofOwner(ownerId).length >= PROJECTS_PER_OWNER_MAX) {
      return refuse('too-many', `프로젝트는 ${PROJECTS_PER_OWNER_MAX}개까지 만들 수 있습니다`);
    }
    const at = this.now();
    const blank: Project = {
      id: newProjectId(),
      ownerId,
      name: '',
      goal: '',
      instructions: '',
      status: 'active',
      rev: 1,
      createdAt: at,
      updatedAt: at,
      earlier: [],
    };
    const next = patched(blank, input);
    if ('reason' in next) return next;
    // Its memory first: a crash between the two leaves a folder that is no project, not a project without its memory.
    this.memory(next.project.id).start();
    this.saveProject(next.project);
    return { ok: true, ...next };
  }

  /** The project, when it is there and readable. */
  get(projectId: string): Project | undefined {
    return this.loaded().get(projectId)?.project;
  }

  /** The owner's projects, archived ones too, in no particular order. */
  ofOwner(ownerId: string): Project[] {
    return [...this.loaded().values()].flatMap((entry) => (entry.project?.ownerId === ownerId ? [entry.project] : []));
  }

  /** Every project that can be read, in no particular order. */
  all(): Project[] {
    return [...this.loaded().values()].flatMap((entry) => (entry.project ? [entry.project] : []));
  }

  update(projectId: string, rev: number, patch: ProjectPatch): ProjectResult {
    const project = this.get(projectId);
    if (!project) return refuse('missing', '프로젝트를 찾을 수 없습니다');
    if (project.status === 'archived') return refuse('archived', ARCHIVED_TEXT, project);
    if (project.rev !== rev) return refuse('conflict', '다른 곳에서 먼저 바뀌었습니다', project);
    const next = patched(project, patch);
    if ('reason' in next) return { ...next, project };
    const changedText = next.project.goal !== project.goal || next.project.instructions !== project.instructions;
    const saved: Project = {
      ...next.project,
      rev: project.rev + 1,
      updatedAt: this.now(),
      ...(next.project.instructions === project.instructions ? {} : { instructionsAt: this.now() }),
      earlier: changedText
        ? [
            ...project.earlier,
            { rev: project.rev, at: project.updatedAt, goal: project.goal, instructions: project.instructions },
          ].slice(-EARLIER_TEXTS_MAX)
        : project.earlier,
    };
    this.saveProject(saved);
    return { ok: true, project: saved, redacted: next.redacted };
  }

  setArchived(projectId: string, archived: boolean): ProjectResult {
    const project = this.get(projectId);
    if (!project) return refuse('missing', '프로젝트를 찾을 수 없습니다');
    if ((project.status === 'archived') === archived) return { ok: true, project, redacted: false };
    const { archivedAt: _was, ...rest } = project;
    const at = this.now();
    const saved: Project = {
      ...rest,
      status: archived ? 'archived' : 'active',
      ...(archived ? { archivedAt: at } : {}),
      rev: project.rev + 1,
      updatedAt: at,
    };
    this.saveProject(saved);
    return { ok: true, project: saved, redacted: false };
  }

  /** What others see of it. Not a change of the project's words: its `rev` stays, and so does what a task reads. */
  setShare(projectId: string, share: ProjectShare): ProjectResult {
    const project = this.get(projectId);
    if (!project) return refuse('missing', '프로젝트를 찾을 수 없습니다');
    if (!PROJECT_SHARES.includes(share)) return refuse('invalid', '잘못된 값입니다');
    this.saveProject({ ...project, share });
    return { ok: true, project: this.get(projectId) ?? project, redacted: false };
  }

  // ── who may instruct ──────────────────────────────────────────────────────────────────────────────────────────

  /**
   * Whether the person may instruct the project's tasks: its owner, one who was let in, or, asked of one task, one who
   * was let into it. The one place that says so.
   */
  mayInstruct(project: Project, userId: string | undefined, taskId?: string): boolean {
    if (!userId) return false;
    const lets = (guests: readonly ProjectGuest[] = []) => guests.some((guest) => guest.userId === userId);
    if (userId === project.ownerId || lets(project.guests)) return true;
    return !!taskId && this.members.get(taskId) === project.id && lets(this.records.get(taskId)?.allowed);
  }

  /** Let the person instruct the whole project, or one task of it. The first one who let them in stays on record. */
  allow(projectId: string, guest: Omit<ProjectGuest, 'at'>, taskId?: string): ProjectResult {
    const project = this.get(projectId);
    if (!project) return refuse('missing', '프로젝트를 찾을 수 없습니다');
    if (project.status === 'archived') return refuse('archived', ARCHIVED_TEXT, project);
    if (this.mayInstruct(project, guest.userId, taskId)) return { ok: true, project, redacted: false };
    const added = { ...guest, at: this.now() };
    if (taskId) {
      const record = this.records.get(taskId);
      if (!record || record.damaged || this.members.get(taskId) !== projectId) {
        return refuse('missing', '작업을 찾을 수 없습니다');
      }
      this.saveRecord(projectId, { ...record, allowed: [...(record.allowed ?? []), added] });
    } else {
      this.saveProject({ ...project, guests: [...(project.guests ?? []), added] });
    }
    return { ok: true, project: this.get(projectId) ?? project, redacted: false };
  }

  /**
   * Take the person's permissions back, the project's and every task's (or one task's, with the cards its thread had
   * before: they are one task). Each file is written twice: a damaged one is read from its copy, and the copy of one
   * write still lets them in.
   */
  disallow(projectId: string, userId: string, taskId?: string): ProjectResult {
    const project = this.get(projectId);
    if (!project) return refuse('missing', '프로젝트를 찾을 수 없습니다');
    const others = (guests: readonly ProjectGuest[]) => guests.filter((guest) => guest.userId !== userId);
    if (!taskId && project.guests?.some((guest) => guest.userId === userId)) {
      const without = { ...project, guests: others(project.guests) };
      this.saveProject(without);
      this.saveProject(without);
    }
    for (const record of taskId ? this.cardsOf(project, taskId) : this.tasks(projectId)) {
      if (!record.allowed?.some((guest) => guest.userId === userId)) continue;
      const without = { ...record, allowed: others(record.allowed) };
      this.saveRecord(projectId, without);
      this.saveRecord(projectId, without);
    }
    return { ok: true, project: this.get(projectId) ?? project, redacted: false };
  }

  /**
   * The project, its memory and its records are gone; its tasks stay known as a deleted project's. The mark is written
   * first: a crash after it leaves files that the next start clears, never a project without its memory.
   */
  delete(projectId: string): boolean {
    const entry = this.loaded().get(projectId);
    if (!entry || entry.state === 'deleted') return false;
    const file = projectFile(this.dataDir, projectId);
    atomicWriteJson(file, { version: 1, id: projectId, status: 'deleted' });
    this.loaded().set(projectId, { id: projectId, state: 'deleted' });
    this.clearDeleted(projectId);
    return true;
  }

  private clearDeleted(projectId: string): void {
    const dir = projectDir(this.dataDir, projectId);
    const mark = projectFile(this.dataDir, projectId);
    for (const name of fs.readdirSync(dir)) {
      const at = path.join(dir, name);
      if (at !== mark && name !== 'tasks') fs.rmSync(at, { recursive: true, force: true });
    }
    for (const [taskId, id] of this.members) {
      if (id !== projectId) continue;
      this.records.delete(taskId);
      const file = this.taskFile(projectId, taskId);
      if (!fs.existsSync(file) || fs.statSync(file).size > EMPTY_RECORD.length) {
        atomicWriteJson(file, {});
      }
    }
    for (const name of this.recordNames(projectId)) {
      if (!name.endsWith('.json')) fs.rmSync(path.join(this.tasksDir(projectId), name), { force: true });
    }
  }

  memory(projectId: string): ProjectMemory {
    return new ProjectMemory(this.dataDir, projectId, this.now);
  }

  // ── tasks ─────────────────────────────────────────────────────────────────────────────────────────────────────

  membershipOf(taskId: string | undefined): Membership | undefined {
    const entries = this.loaded();
    const projectId = taskId ? this.members.get(taskId) : undefined;
    if (!projectId) return undefined;
    const entry = entries.get(projectId);
    if (entry?.project) return { kind: 'project', project: entry.project };
    return { kind: entry?.state === 'deleted' ? 'deleted' : 'unreadable', projectId };
  }

  /**
   * The project whose task runs in this thread, or ran there last, with that task's record (a message to a closed
   * task's thread goes on in its project). Throws when that project cannot be read: who may go on there is not known
   * then, and a new task there must not pass as ordinary.
   */
  lastOfThread(sessionKey: string): { project: Project; record: ProjectTask } | undefined {
    this.loaded();
    let last: ProjectTask | undefined;
    for (const record of this.records.values()) {
      if (record.sessionKey === sessionKey) last = last ? lastInThread(last, record) : record;
    }
    const membership = last && this.membershipOf(last.taskId);
    if (membership?.kind === 'unreadable') throw new Error(`project ${membership.projectId} cannot be read`);
    return last && membership?.kind === 'project' ? { project: membership.project, record: last } : undefined;
  }

  projectOfThread(sessionKey: string): Project | undefined {
    return this.lastOfThread(sessionKey)?.project;
  }

  /** The task's card and the others of its thread (`threadOf`), the last active first. None: it is not this project's. */
  cardsOf(project: Project, taskId: string): ProjectTask[] {
    const records = this.tasks(project.id);
    const asked = records.find((record) => record.taskId === taskId);
    return asked ? records.filter((record) => threadOf(project, record) === threadOf(project, asked)) : [];
  }

  /** What is kept of one task. */
  recordOf(taskId: string): ProjectTask | undefined {
    this.loaded();
    return this.records.get(taskId);
  }

  /** The project's tasks, the last active first. */
  tasks(projectId: string): ProjectTask[] {
    this.loaded();
    return [...this.records.values()]
      .filter((record) => this.members.get(record.taskId) === projectId)
      .sort((a, b) => b.lastActivityAt - a.lastActivityAt);
  }

  /**
   * One check and one write, with nothing between: a task is in one project at a time. An archived project takes only
   * one that is over already: a start it refused.
   */
  join(projectId: string, record: Omit<ProjectTask, 'joinedAt'>): { ok: true } | ProjectRefusal {
    const project = this.get(projectId);
    if (!project) return refuse('missing', '프로젝트를 찾을 수 없습니다');
    if (project.status === 'archived' && record.endedAt === undefined) return refuse('archived', ARCHIVED_TEXT);
    const held = this.members.get(record.taskId);
    if (held === projectId) return { ok: true };
    if (held) return refuse('invalid', '이미 다른 프로젝트에 속한 작업입니다');
    this.saveRecord(projectId, { ...withTaken(record), joinedAt: this.now() });
    this.members.set(record.taskId, projectId);
    return { ok: true };
  }

  /**
   * A person takes the task out: the card that is asked for and the others of its thread, which are one task (`threadOf`).
   * What is on record of it goes to `left/`, where nothing looks for members. The copy first and the record last: a crash
   * in between leaves a member. From then on it is an ordinary task, and may be put into a project again.
   */
  leave(projectId: string, taskId: string, by: string): { ok: true; taskIds: string[] } | ProjectRefusal {
    const project = this.get(projectId);
    if (!project) return refuse('missing', '프로젝트를 찾을 수 없습니다');
    const cards = this.cardsOf(project, taskId);
    if (!cards.length) return refuse('missing', '작업을 찾을 수 없습니다');
    if (cards.some((card) => card.damaged)) return refuse('invalid', '기록을 읽을 수 없는 작업은 뺄 수 없습니다');
    // The one that runs last: until it is out, its thread is still known as the project's.
    for (const card of [...cards].sort((a, b) => (a.endedAt ?? Infinity) - (b.endedAt ?? Infinity))) {
      const file = this.taskFile(projectId, card.taskId);
      atomicWriteJson(path.join(projectDir(this.dataDir, projectId), 'left', `${card.taskId}.json`), {
        ...card,
        leftAt: this.now(),
        leftBy: by,
      });
      fs.rmSync(`${file}.bak`, { force: true });
      fs.rmSync(file, { force: true });
      this.members.delete(card.taskId);
      this.records.delete(card.taskId);
    }
    return { ok: true, taskIds: cards.map((card) => card.taskId) };
  }

  /**
   * A task that goes on under a new id stays in its project, whatever state the project is in, with those who may
   * instruct it and what was known of it.
   */
  carry(fromTaskId: string, record: Omit<ProjectTask, 'joinedAt'>): void {
    const entries = this.loaded();
    const projectId = this.members.get(fromTaskId);
    if (!projectId || this.members.has(record.taskId)) return;
    const from = this.records.get(fromTaskId);
    if (entries.get(projectId)?.state === 'ok') {
      this.saveRecord(projectId, {
        ...record,
        ...(from && !from.damaged ? knownBefore(from, record) : {}),
        ...(from?.joinedLate ? { joinedLate: true as const } : {}),
        ...(from?.allowed ? { allowed: from.allowed } : {}),
        ...(from?.took ? { took: from.took } : {}),
        joinedAt: from?.joinedAt || this.now(),
      });
    } else atomicWriteJson(this.taskFile(projectId, record.taskId), {});
    this.members.set(record.taskId, projectId);
  }

  // ── turns (cut-turns.ts) ──────────────────────────────────────────────────────────────────────────────────────

  /**
   * A turn of the task is open. What was cut before stays with it until the model has it (`forgetCut`): a host's turn
   * that takes the cut one up again says whose words it is about.
   */
  openTurn(taskId: string, turn: RecordedTurn): void {
    const record = this.writable(taskId);
    if (!record) return;
    const lost = turn.request ? undefined : record.kept.cut?.request;
    this.saveRecord(
      record.projectId,
      withTaken({ ...record.kept, turn: { ...turn, ...(lost ? { request: lost } : {}) } }),
    );
  }

  /** The turn of this name ended; one that is open since is another. */
  closeTurn(at: number): void {
    this.loaded();
    const open = [...this.records.values()].find((record) => record.turn?.at === at);
    const record = open && this.writable(open.taskId);
    if (record) this.saveRecord(record.projectId, { ...record.kept, turn: undefined, unheard: at });
  }

  /** The project's chat has the end of the turn of this name. */
  heard(taskId: string, at: number): void {
    const record = this.writable(taskId);
    if (record?.kept.unheard === at) this.saveRecord(record.projectId, { ...record.kept, unheard: undefined });
  }

  /** The turns that are open: of another process, which did not end them. Kept as cut, but where nobody waits. */
  settleOpenTurns(): Map<string, TaskCut> {
    this.loaded();
    const cuts = new Map<string, TaskCut>();
    for (const { taskId, turn } of [...this.records.values()]) {
      const record = turn && this.writable(taskId);
      if (!record) continue;
      const { at: since, ...said } = turn;
      // A closed task, or one of an archived project, was stopped by a person.
      const cut = record.kept.endedAt === undefined && record.active ? { ...said, at: this.now(), since } : undefined;
      this.saveRecord(record.projectId, { ...record.kept, turn: undefined, cut });
      if (cut) cuts.set(taskId, cut);
    }
    return cuts;
  }

  /** The tasks whose cut turn nobody was told of yet. */
  untoldCuts(): ProjectTask[] {
    this.loaded();
    return [...this.records.values()].filter(({ cut }) => cut && !cut.told);
  }

  cutTold(taskId: string): void {
    const record = this.writable(taskId);
    if (record?.kept.cut)
      this.saveRecord(record.projectId, { ...record.kept, cut: { ...record.kept.cut, told: true } });
  }

  forgetCut(taskId: string): void {
    const record = this.writable(taskId);
    if (record?.kept.cut) this.saveRecord(record.projectId, { ...record.kept, cut: undefined });
  }

  /** The task's record, when there is one to write to. */
  private writable(taskId: string): { projectId: string; active: boolean; kept: ProjectTask } | undefined {
    const membership = this.membershipOf(taskId);
    const kept = this.records.get(taskId);
    if (membership?.kind !== 'project' || !kept || kept.damaged) return undefined;
    return { projectId: membership.project.id, active: membership.project.status === 'active', kept };
  }

  /** Bring a task's record up to date. A task in no readable project, or a deleted one, records nothing. */
  record(taskId: string | undefined, change: Partial<Omit<ProjectTask, 'taskId' | 'joinedAt' | 'allowed'>>): void {
    const membership = this.membershipOf(taskId);
    const before = taskId ? this.records.get(taskId) : undefined;
    if (membership?.kind !== 'project' || !before) return;
    const { damaged: _was, ...known } = before;
    this.saveRecord(membership.project.id, {
      ...known,
      ...change,
      ...knownBefore(before, change),
      sessionKey: change.sessionKey || before.sessionKey,
      // Whoever closes the task has no more use for the answer that was cut.
      ...(change.endedAt === undefined ? {} : { cut: undefined }),
    });
  }

  private saveRecord(projectId: string, record: ProjectTask): void {
    const kept: ProjectTask = {
      ...record,
      title: redactMemoryText(record.title),
      request: redactMemoryText(record.request),
      result: redactMemoryText(record.result),
    };
    for (const key of ['endedAt', 'turn', 'cut', 'unheard'] as const) if (kept[key] === undefined) delete kept[key];
    if (!kept.allowed?.length) delete kept.allowed;
    atomicWriteJson(this.taskFile(projectId, record.taskId), kept, {
      validatePrevious: (parsed) => {
        validTask(parsed);
        return true;
      },
    });
    this.records.set(record.taskId, kept);
  }
}

export const ARCHIVED_TEXT = '보관한 프로젝트입니다. 먼저 되살려 주세요';

/** `project` with the patch's fields checked and applied, or why not. */
function patched(project: Project, patch: ProjectPatch): { project: Project; redacted: boolean } | ProjectRefusal {
  const next: Project = { ...project };
  let redacted = false;
  const text = (value: string) => {
    const kept = redactMemoryText(value);
    if (kept !== value) redacted = true;
    return kept;
  };
  for (const key of Object.keys(patch) as (keyof ProjectPatch)[]) {
    const value = patch[key];
    if (value === undefined) continue;
    if (value !== null && typeof value !== 'string') return refuse('invalid', '잘못된 값입니다');
    // In one Unicode form: the owner types the name again to delete the project.
    if (key === 'name') next.name = text((value ?? '').normalize('NFC').replace(/\s+/g, ' ').trim());
    else if (key === 'goal' || key === 'instructions') next[key] = text((value ?? '').replace(/\r\n?/g, '\n').trim());
    else if (value?.trim()) next[key] = value.trim();
    else delete next[key];
  }
  if (!next.name) return refuse('invalid', '프로젝트 이름을 써 주세요');
  if (next.name.length > PROJECT_NAME_MAX) return refuse('invalid', `이름은 ${PROJECT_NAME_MAX}자까지 쓸 수 있습니다`);
  if (next.goal.length > PROJECT_GOAL_MAX) return refuse('invalid', `목표는 ${PROJECT_GOAL_MAX}자까지 쓸 수 있습니다`);
  if (next.instructions.length > PROJECT_INSTRUCTIONS_MAX) {
    return refuse('invalid', `지침은 ${PROJECT_INSTRUCTIONS_MAX}자까지 쓸 수 있습니다`);
  }
  for (const key of ['channelId', 'model', 'effort', 'chatModel', 'chatEffort'] as const) {
    if (next[key] !== undefined && !/^[\w.:[\]-]{1,100}$/.test(next[key])) return refuse('invalid', '잘못된 값입니다');
  }
  if (next.repo && (!/^[\w.-]{1,100}\/[\w.-]{1,100}$/.test(next.repo) || /(?:^|\/)\.+(?:\/|$)/.test(next.repo))) {
    return refuse('invalid', '저장소는 owner/repo 형식으로 써 주세요');
  }
  return { project: next, redacted };
}

let vault: ProjectVault | undefined;

/** The bot's one vault. */
export function projectVault(): ProjectVault {
  vault ??= new ProjectVault();
  return vault;
}

/** Test seam: another vault, or the default one read anew. */
export function setProjectVault(next: ProjectVault | undefined): void {
  vault = next;
}

/** Whether a new card of this person in this thread would go on in a project (`joinNewCard`). */
export function goesOnInProject(sessionKey: string, userId: string): boolean {
  try {
    const last = projectVault().lastOfThread(sessionKey);
    return !!last && projectVault().mayInstruct(last.project, userId, last.record.taskId);
  } catch {
    // The card does not start anywhere until the vault can be read (`joinNewCard`).
    return true;
  }
}
