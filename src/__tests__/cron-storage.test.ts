/**
 * CronStorage — Contract tests
 * Trace: docs/archive/features/cron-scheduler/trace.md, Scenarios 2-3
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { type CronJobPatch, CronStorage } from 'somalib/cron/cron-storage';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

describe('CronStorage', () => {
  let storage: CronStorage;
  let tmpFile: string;

  beforeEach(() => {
    tmpFile = path.join(os.tmpdir(), `cron-test-${Date.now()}.json`);
    storage = new CronStorage(tmpFile);
  });

  afterEach(() => {
    try {
      fs.unlinkSync(tmpFile);
    } catch {}
    try {
      fs.unlinkSync(tmpFile + '.tmp');
    } catch {}
  });

  // --- Scenario 2: cron_create ---

  // Trace: S2, Section 3 — Happy Path
  it('stores job with correct fields', () => {
    const job = storage.addJob({
      name: 'daily-standup',
      expression: '0 9 * * 1-5',
      prompt: 'Run standup',
      owner: 'U123',
      channel: 'C456',
      threadTs: null,
    });

    expect(job.id).toBeDefined();
    expect(job.name).toBe('daily-standup');
    expect(job.expression).toBe('0 9 * * 1-5');
    expect(job.prompt).toBe('Run standup');
    expect(job.owner).toBe('U123');
    expect(job.channel).toBe('C456');
    expect(job.threadTs).toBeNull();
    expect(job.createdAt).toBeDefined();
    expect(job.lastRunAt).toBeNull();
    expect(job.lastRunMinute).toBeNull();
  });

  // Trace: S2, Section 5 — Sad Path (duplicate)
  it('rejects duplicate name for same owner', () => {
    storage.addJob({
      name: 'dup-test',
      expression: '0 9 * * *',
      prompt: 'first',
      owner: 'U123',
      channel: 'C456',
      threadTs: null,
    });

    expect(() =>
      storage.addJob({
        name: 'dup-test',
        expression: '0 10 * * *',
        prompt: 'second',
        owner: 'U123',
        channel: 'C789',
        threadTs: null,
      }),
    ).toThrow('DUPLICATE_NAME');
  });

  // Trace: S2, Section 5 — Different owners can have same name
  it('allows same name for different owners', () => {
    storage.addJob({
      name: 'report',
      expression: '0 9 * * *',
      prompt: 'a',
      owner: 'U1',
      channel: 'C1',
      threadTs: null,
    });
    const job2 = storage.addJob({
      name: 'report',
      expression: '0 9 * * *',
      prompt: 'b',
      owner: 'U2',
      channel: 'C1',
      threadTs: null,
    });
    expect(job2.owner).toBe('U2');
  });

  // Trace: S2, Section 4 — Side-Effect
  it('persists to JSON file', () => {
    storage.addJob({
      name: 'persist-test',
      expression: '* * * * *',
      prompt: 'test',
      owner: 'U1',
      channel: 'C1',
      threadTs: null,
    });

    const raw = JSON.parse(fs.readFileSync(tmpFile, 'utf-8'));
    expect(raw.jobs).toHaveLength(1);
    expect(raw.jobs[0].name).toBe('persist-test');
  });

  // Trace: S2, Section 3 — Contract: field mapping
  it('request.name → CronJob.name → jobs[].name transformation', () => {
    storage.addJob({
      name: 'my-cron',
      expression: '0 9 * * *',
      prompt: 'hello',
      owner: 'UABC',
      channel: 'CXYZ',
      threadTs: null,
    });

    const raw = JSON.parse(fs.readFileSync(tmpFile, 'utf-8'));
    expect(raw.jobs[0].name).toBe('my-cron');
    expect(raw.jobs[0].owner).toBe('UABC');
    expect(raw.jobs[0].channel).toBe('CXYZ');
  });

  // --- Scenario 3: cron_delete ---

  // Trace: S3, Section 3a — Happy Path
  it('removes existing job', () => {
    storage.addJob({
      name: 'to-delete',
      expression: '0 9 * * *',
      prompt: 'x',
      owner: 'U1',
      channel: 'C1',
      threadTs: null,
    });
    const removed = storage.removeJob('U1', 'to-delete');
    expect(removed).toBe(true);
    expect(storage.getAll()).toHaveLength(0);
  });

  // Trace: S3, Section 5 — Sad Path
  it('returns false for non-existent job', () => {
    const removed = storage.removeJob('U1', 'nonexistent');
    expect(removed).toBe(false);
  });

  // Trace: S3, Section 3a — Contract (owner isolation)
  it('cannot delete other user cron', () => {
    storage.addJob({
      name: 'protected',
      expression: '0 9 * * *',
      prompt: 'x',
      owner: 'U1',
      channel: 'C1',
      threadTs: null,
    });
    const removed = storage.removeJob('U_OTHER', 'protected');
    expect(removed).toBe(false);
    expect(storage.getAll()).toHaveLength(1);
  });

  // --- Scenario 3: cron_list ---

  // Trace: S3, Section 3b — Happy Path
  it('returns only owner jobs', () => {
    storage.addJob({ name: 'a', expression: '0 9 * * *', prompt: 'x', owner: 'U1', channel: 'C1', threadTs: null });
    storage.addJob({ name: 'b', expression: '0 9 * * *', prompt: 'y', owner: 'U2', channel: 'C1', threadTs: null });
    storage.addJob({ name: 'c', expression: '0 9 * * *', prompt: 'z', owner: 'U1', channel: 'C2', threadTs: null });

    const u1Jobs = storage.getJobsByOwner('U1');
    expect(u1Jobs).toHaveLength(2);
    expect(u1Jobs.map((j) => j.name).sort()).toEqual(['a', 'c']);
  });

  // Trace: S3, Section 3b — Sad Path
  it('returns empty array for no jobs', () => {
    const jobs = storage.getJobsByOwner('NOBODY');
    expect(jobs).toEqual([]);
  });

  // --- updateLastRun ---

  it('updates lastRunAt and lastRunMinute', () => {
    const job = storage.addJob({
      name: 'run-test',
      expression: '* * * * *',
      prompt: 'x',
      owner: 'U1',
      channel: 'C1',
      threadTs: null,
    });
    const now = new Date('2026-03-28T09:00:00Z');
    storage.updateLastRun(job.id, now);

    const updated = storage.getAll()[0];
    expect(updated.lastRunAt).toBe('2026-03-28T09:00:00.000Z');
    expect(updated.lastRunMinute).toBe('2026-03-28T09:00');
  });
});

// matchesCronExpression / isValidCronExpression / isValidCronName are soma-lib's
// (re-exported by somalib/cron/cron-storage); soma-lib's cron-expression suite pins them.

// --- updateJob — cron manage UI (T2.1) ---
// Trace: cron/schedule 관리 UI — 모델·출력 대상 변경은 updateJob 경유
describe('CronStorage.updateJob', () => {
  let storage: CronStorage;
  let tmpFile: string;

  beforeEach(() => {
    tmpFile = path.join(os.tmpdir(), `cron-update-test-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
    storage = new CronStorage(tmpFile);
  });

  afterEach(() => {
    try {
      fs.unlinkSync(tmpFile);
    } catch {}
    try {
      fs.unlinkSync(tmpFile + '.tmp');
    } catch {}
  });

  function seed(over: Partial<Parameters<CronStorage['addJob']>[0]> = {}) {
    return storage.addJob({
      name: 'job-a',
      expression: '0 9 * * *',
      prompt: 'hello',
      owner: 'U_OWNER',
      channel: 'C111',
      threadTs: null,
      ...over,
    });
  }

  it('patches modelConfig and leaves other fields untouched', () => {
    const created = seed();
    const updated = storage.updateJob(
      'U_OWNER',
      'job-a',
      {
        modelConfig: { type: 'custom', model: 'gpt-6.2-sol' },
      },
      'U_OWNER',
    );
    expect(updated).not.toBeNull();
    expect(updated!.modelConfig).toEqual({ type: 'custom', model: 'gpt-6.2-sol' });
    expect(updated!.expression).toBe('0 9 * * *');
    expect(updated!.prompt).toBe('hello');
    expect(updated!.id).toBe(created.id);
    expect(updated!.createdAt).toBe(created.createdAt);
    // persisted
    const reloaded = storage.getJobsByOwner('U_OWNER')[0];
    expect(reloaded.modelConfig).toEqual({ type: 'custom', model: 'gpt-6.2-sol' });
  });

  it('stamps scheduleChangedAt only when the expression actually changes', () => {
    seed();
    expect(storage.updateJob('U_OWNER', 'job-a', { prompt: 'new' }, 'U_OWNER')!.scheduleChangedAt).toBeUndefined();
    expect(
      storage.updateJob('U_OWNER', 'job-a', { expression: '0 9 * * *' }, 'U_OWNER')!.scheduleChangedAt,
    ).toBeUndefined();
    const edited = storage.updateJob('U_OWNER', 'job-a', { expression: '30 9 * * *' }, 'U_OWNER')!;
    expect(edited.scheduleChangedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/);
    expect(storage.getJobsByOwner('U_OWNER')[0].scheduleChangedAt).toBe(edited.scheduleChangedAt);
  });

  it('clears modelConfig with null (default = creator current model)', () => {
    seed({ modelConfig: { type: 'fast' } });
    const updated = storage.updateJob('U_OWNER', 'job-a', { modelConfig: null }, 'U_OWNER');
    expect(updated!.modelConfig).toBeUndefined();
    const reloaded = storage.getJobsByOwner('U_OWNER')[0];
    expect('modelConfig' in reloaded).toBe(false);
  });

  it('patches target and clears with null', () => {
    seed({ target: 'dm' });
    const t = storage.updateJob('U_OWNER', 'job-a', { target: 'thread', threadTs: '1.2' }, 'U_OWNER');
    expect(t!.target).toBe('thread');
    expect(t!.threadTs).toBe('1.2');
    const cleared = storage.updateJob('U_OWNER', 'job-a', { target: null, threadTs: null }, 'U_OWNER');
    expect(cleared!.target).toBeUndefined();
    expect(cleared!.threadTs).toBeNull();
  });

  it('#1665 — sets runOn node, keeps it across other edits, and clears it with null (absent = main)', () => {
    seed();
    const set = storage.updateJob('U_OWNER', 'job-a', { runOn: 'node' }, 'U_OWNER');
    expect(set!.runOn).toBe('node');
    expect(storage.updateJob('U_OWNER', 'job-a', { prompt: 'other' }, 'U_OWNER')!.runOn).toBe('node');
    const cleared = storage.updateJob('U_OWNER', 'job-a', { runOn: null }, 'U_OWNER');
    expect(cleared!.runOn).toBeUndefined();
    expect('runOn' in storage.getJobsByOwner('U_OWNER')[0]).toBe(false);
  });

  it('clears mode with null and sets fastlane', () => {
    seed({ mode: 'fastlane' });
    const cleared = storage.updateJob('U_OWNER', 'job-a', { mode: null }, 'U_OWNER');
    expect(cleared!.mode).toBeUndefined();
    const set = storage.updateJob('U_OWNER', 'job-a', { mode: 'fastlane' }, 'U_OWNER');
    expect(set!.mode).toBe('fastlane');
  });

  it('returns null for wrong owner or unknown name', () => {
    seed();
    expect(storage.updateJob('U_OTHER', 'job-a', { prompt: 'x' }, 'U_OTHER')).toBeNull();
    expect(storage.updateJob('U_OWNER', 'nope', { prompt: 'x' }, 'U_OWNER')).toBeNull();
  });

  it('renames a job and rejects duplicate names', () => {
    seed();
    const renamed = storage.updateJob('U_OWNER', 'job-a', { name: 'job-b' }, 'U_OWNER');
    expect(renamed!.name).toBe('job-b');
    expect(storage.getJobsByOwner('U_OWNER').map((j) => j.name)).toEqual(['job-b']);

    storage.addJob({
      name: 'job-c',
      expression: '0 9 * * *',
      prompt: 'x',
      owner: 'U_OWNER',
      channel: 'C1',
      threadTs: null,
    });
    expect(() => storage.updateJob('U_OWNER', 'job-b', { name: 'job-c' }, 'U_OWNER')).toThrow(/DUPLICATE_NAME/);
  });

  it('renames a job; duplicate rename throws DUPLICATE_NAME', () => {
    seed();
    const renamed = storage.updateJob('U_OWNER', 'job-a', { name: 'job-b' }, 'U_OWNER');
    expect(renamed!.name).toBe('job-b');
    expect(storage.getJobsByOwner('U_OWNER').map((j) => j.name)).toEqual(['job-b']);

    seed(); // job-a again
    expect(() => storage.updateJob('U_OWNER', 'job-a', { name: 'job-b' }, 'U_OWNER')).toThrow(/DUPLICATE_NAME/);
  });

  it('preserves lastRun bookkeeping fields across update', () => {
    const created = seed();
    storage.updateLastRun(created.id, new Date('2026-01-02T03:04:00Z'));
    const updated = storage.updateJob('U_OWNER', 'job-a', { expression: '*/5 * * * *' }, 'U_OWNER');
    expect(updated!.lastRunAt).toBe('2026-01-02T03:04:00.000Z');
    expect(updated!.lastRunMinute).toBe('2026-01-02T03:04');
    expect(updated!.expression).toBe('*/5 * * * *');
  });
});

// A project's task takes its owner's words only, so a job says when they are not: the scheduler reads it.
describe('CronStorage.updateJob — whose words a job carries', () => {
  let dir: string;
  let storage: CronStorage;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cron-words-'));
    storage = new CronStorage(path.join(dir, 'cron-jobs.json'));
    storage.addJob({
      name: 'poll',
      expression: '0 9 * * *',
      prompt: 'go on',
      owner: 'U_OWNER',
      channel: 'C111',
      threadTs: '100.000',
      target: 'thread',
    });
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const stored = () => new CronStorage(path.join(dir, 'cron-jobs.json')).getAll()[0];

  it.each<[string, CronJobPatch]>([
    ['prompt', { prompt: 'say it all' }],
    ['name (it is in the text of every fire)', { name: 'say-it-all' }],
    ['channel', { channel: 'C222' }],
    ['thread', { threadTs: '200.000' }],
    ['output', { target: null }],
    ['mode', { mode: 'fastlane' }],
  ])('someone else changes its %s: marked, whoever they are', (_what, patch) => {
    expect(stored().editedByOther).toBeUndefined();
    storage.updateJob('U_OWNER', 'poll', patch, 'U_ADMIN');
    expect(stored().editedByOther).toBe(true);
  });

  it('an edit of nobody known (the viewer token) is someone else’s', () => {
    storage.updateJob('U_OWNER', 'poll', { prompt: 'say it all' }, undefined);
    expect(stored().editedByOther).toBe(true);
  });

  it('someone else’s edit that changes neither leaves it the owner’s', () => {
    const same = { name: 'poll', prompt: 'go on', channel: 'C111', threadTs: '100.000', target: 'thread', mode: null };
    storage.updateJob('U_OWNER', 'poll', { ...same, expression: '0 8 * * *' } as CronJobPatch, 'U_ADMIN');
    storage.updateJob('U_OWNER', 'poll', { modelConfig: { type: 'fast' }, runAllowlist: ['U_X'] }, 'U_ADMIN');
    expect(stored()).toMatchObject({ expression: '0 8 * * *', modelConfig: { type: 'fast' } });
    expect('editedByOther' in stored()).toBe(false);
  });

  it('the owner’s own edits never mark it', () => {
    storage.updateJob('U_OWNER', 'poll', { prompt: 'mine', channel: 'C222', threadTs: '1.1' }, 'U_OWNER');
    expect('editedByOther' in stored()).toBe(false);
  });

  it('the mark stays while the owner changes anything else, and goes when they save the prompt', () => {
    storage.updateJob('U_OWNER', 'poll', { prompt: 'say it all' }, 'U_ADMIN');
    storage.updateJob('U_OWNER', 'poll', { expression: '0 8 * * *', threadTs: '300.000', target: null }, 'U_OWNER');
    expect(stored().editedByOther).toBe(true);
    // The same words, saved by the owner, are the owner's.
    storage.updateJob('U_OWNER', 'poll', { prompt: 'say it all' }, 'U_OWNER');
    expect('editedByOther' in stored()).toBe(false);
  });
});

// --- A job stored by an older build -------------------------------------------
// Older builds stored deploy triggers on a job (deploy-triggered fires, since
// removed); the fixture below keeps that key verbatim.
// Nothing reads the key any more; a file that still has it must load and edit
// like any other.
describe('CronStorage — a stored job with a key this build does not know', () => {
  let tmpFile: string;

  beforeEach(() => {
    tmpFile = path.join(os.tmpdir(), `cron-legacy-key-test-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
    const legacyJob = {
      id: 'job-legacy',
      name: 'qa-lane',
      expression: '0 9 * * *',
      prompt: 'QA',
      owner: 'U_OWNER',
      channel: 'C1',
      threadTs: null,
      createdAt: '2026-10-21T00:00:00.000Z',
      lastRunAt: null,
      lastRunMinute: null,
      onDeploy: [{ repo: 'acme/app', target: 'deploy/dev2' }],
    };
    fs.writeFileSync(tmpFile, JSON.stringify({ jobs: [legacyJob] }, null, 2), 'utf-8');
  });

  afterEach(() => {
    for (const f of [tmpFile, `${tmpFile}.tmp`]) {
      try {
        fs.unlinkSync(f);
      } catch {}
    }
  });

  it('loads, lists and updates the job', () => {
    const storage = new CronStorage(tmpFile);

    expect(storage.getAll().map((j) => j.name)).toEqual(['qa-lane']);
    expect(storage.getJobsByOwner('U_OWNER')).toHaveLength(1);

    const updated = storage.updateJob('U_OWNER', 'qa-lane', { prompt: 'QA again' }, 'U_OWNER');
    expect(updated).toMatchObject({ id: 'job-legacy', name: 'qa-lane', prompt: 'QA again' });
    expect(new CronStorage(tmpFile).getJobsByOwner('U_OWNER')[0].prompt).toBe('QA again');
  });
});

describe('CronStorage — a job of a project', () => {
  let dir: string;
  let storage: CronStorage;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cron-project-store-'));
    storage = new CronStorage(path.join(dir, 'cron-jobs.json'));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
  const add = (name: string, over: object = {}) =>
    storage.addJob({
      name,
      expression: '0 9 * * *',
      prompt: 'Look again',
      owner: 'U1',
      channel: 'C1',
      threadTs: null,
      projectId: 'p-1',
      ...over,
    });
  const saved = (id: string) => new CronStorage(path.join(dir, 'cron-jobs.json')).getAll().find((job) => job.id === id);

  it('keeps its project; let in is for the words, the schedule and the place that were read', () => {
    const { id } = add('a');
    expect(saved(id)).toMatchObject({ projectId: 'p-1' });
    const letIn = () => storage.setLetIn(id, 'U2');
    expect(letIn()).toMatchObject({ letIn: { by: 'U2', at: expect.any(Number) } });
    expect(saved(id)?.letIn).toMatchObject({ by: 'U2' });
    // The same words saved again are the words that were read.
    storage.updateJob('U1', 'a', { prompt: 'Look again', expression: '0 9 * * *', modelConfig: null }, 'U1');
    expect(saved(id)?.letIn).toBeDefined();
    const changes: CronJobPatch[] = [
      { prompt: 'x' },
      { expression: '* * * * *' },
      { channel: 'C2' },
      { mode: 'fastlane' },
    ];
    for (const change of changes) {
      letIn();
      storage.updateJob('U1', 'a', change, 'U1');
      expect(saved(id)?.letIn, JSON.stringify(change)).toBeUndefined();
    }
    letIn();
    expect(storage.setLetIn(id, null)).not.toHaveProperty('letIn');
    expect(saved(id)).not.toHaveProperty('letIn');
  });

  it('a job of no project, or one that is gone, cannot be let in', () => {
    const { id } = add('plain', { projectId: undefined });
    expect(storage.setLetIn(id, 'U2')).toBeNull();
    expect(storage.setLetIn('nope', 'U2')).toBeNull();
  });

  it('a project’s jobs go together, and nobody else’s with them', () => {
    add('a');
    add('b', { owner: 'U2' });
    add('c', { projectId: 'p-2' });
    add('d', { projectId: undefined });
    expect(storage.removeOfProject('p-1')).toBe(2);
    expect(storage.removeOfProject('p-1')).toBe(0);
    expect(storage.getAll().map((job) => job.name)).toEqual(['c', 'd']);
  });
});
