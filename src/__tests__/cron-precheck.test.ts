/**
 * Cron precheck — a host-side script decides whether a scheduled fire starts a session at all.
 *
 * Exit 0 fires, exit 1 skips quietly (history row, no session, no post), anything else — another exit, a timeout, a
 * spawn error, a bad config, the feature switched off, a path outside the host's precheck dir — fails closed: no fire,
 * a warning, a failed history row.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { CronStorage } from 'somalib/cron/cron-storage';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseCronPrecheck, runCronPrecheck } from '../cron-precheck';
import { CronScheduler, type CronSchedulerDeps } from '../cron-scheduler';
import { Logger } from '../logger';
import { SessionRegistry } from '../session-registry';

let root: string;
/** The host's precheck dir (SOMA_CRON_PRECHECK_DIR). */
let allowed: string;
/** A sibling sharing the allowed dir's name as a prefix — a string-prefix check would let it through. */
let outside: string;

function script(dir: string, name: string, body: string, mode = 0o755): string {
  const file = path.join(dir, name);
  fs.writeFileSync(file, `#!/bin/sh\n${body}\n`);
  fs.chmodSync(file, mode);
  return file;
}

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cron-precheck-')));
  allowed = path.join(root, 'prechecks');
  outside = path.join(root, 'prechecks-evil');
  fs.mkdirSync(allowed);
  fs.mkdirSync(outside);
});

afterEach(() => {
  delete process.env.SOMA_CRON_PRECHECK_DIR;
  delete process.env.SLACK_BOT_TOKEN;
  delete process.env.ANTHROPIC_API_KEY;
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('parseCronPrecheck', () => {
  it('defaults the timeout to 20 s and caps it at 120 s', () => {
    expect(parseCronPrecheck({ path: '/srv/prechecks/work-due.sh' })).toEqual({
      ok: true,
      precheck: { path: '/srv/prechecks/work-due.sh', args: [], timeoutMs: 20_000 },
    });
    expect(parseCronPrecheck({ path: '/srv/prechecks/work-due.sh', timeoutMs: 600_000 })).toMatchObject({
      ok: true,
      precheck: { timeoutMs: 120_000 },
    });
  });

  it.each([
    ['not an object', 'x'],
    ['null', null],
    ['an array', ['/srv/prechecks/work-due.sh']],
    ['no path', {}],
    ['a relative path', { path: 'prechecks/work-due.sh' }],
    ['non-string args', { path: '/srv/prechecks/work-due.sh', args: ['ok', 3] }],
    ['a zero timeout', { path: '/srv/prechecks/work-due.sh', timeoutMs: 0 }],
    ['a non-numeric timeout', { path: '/srv/prechecks/work-due.sh', timeoutMs: '20s' }],
  ])('rejects %s', (_label, raw) => {
    expect(parseCronPrecheck(raw).ok).toBe(false);
  });
});

describe('runCronPrecheck', () => {
  it('exit 0 → fire', async () => {
    const file = script(allowed, 'work-due.sh', 'exit 0');
    expect(await runCronPrecheck({ path: file }, allowed)).toEqual({ kind: 'fire' });
  });

  it('exit 1 → skip', async () => {
    const file = script(allowed, 'work-due.sh', 'exit 1');
    expect(await runCronPrecheck({ path: file }, allowed)).toEqual({ kind: 'skip' });
  });

  it('exit 2 → error naming the exit code', async () => {
    const file = script(allowed, 'work-due.sh', 'echo "state file unreadable" >&2\nexit 2');
    const outcome = await runCronPrecheck({ path: file }, allowed);
    expect(outcome.kind).toBe('error');
    expect(outcome.kind === 'error' && outcome.reason).toMatch(/exit 2/);
    expect(outcome.kind === 'error' && outcome.reason).toMatch(/state file unreadable/);
  });

  it('passes args, runs in the script dir, and hands the script only PATH and HOME', async () => {
    process.env.SLACK_BOT_TOKEN = 'xoxb-not-a-real-token';
    process.env.ANTHROPIC_API_KEY = 'not-a-real-key';
    const file = script(allowed, 'env.sh', '{ pwd; echo "$1 $2"; env | cut -d= -f1; } > seen.txt\nexit 0');
    expect(await runCronPrecheck({ path: file, args: ['deploy/staging', '--quiet'] }, allowed)).toEqual({
      kind: 'fire',
    });
    const [cwd, args, ...names] = fs.readFileSync(path.join(allowed, 'seen.txt'), 'utf-8').trim().split('\n');
    expect(cwd).toBe(allowed);
    expect(args).toBe('deploy/staging --quiet');
    expect(names).toContain('PATH');
    expect(names).toContain('HOME');
    expect(names).not.toContain('SLACK_BOT_TOKEN');
    expect(names).not.toContain('ANTHROPIC_API_KEY');
  });

  it('timeout → error, without waiting for a grandchild that holds the pipes, and the grandchild is killed', async () => {
    const file = script(allowed, 'slow.sh', 'sleep 30 &\necho $! > grandchild.pid\nwait');
    const started = Date.now();
    const outcome = await runCronPrecheck({ path: file, timeoutMs: 3_000 }, allowed);
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(outcome.kind).toBe('error');
    expect(outcome.kind === 'error' && outcome.reason).toMatch(/timed out/);
    const pid = Number(fs.readFileSync(path.join(allowed, 'grandchild.pid'), 'utf-8').trim());
    const alive = () => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    for (let waited = 0; alive() && waited < 3_000; waited += 50) await new Promise((r) => setTimeout(r, 50));
    expect(alive()).toBe(false);
  });

  it('SOMA_CRON_PRECHECK_DIR unset → error (the feature is off)', async () => {
    const file = script(allowed, 'work-due.sh', 'exit 0');
    const outcome = await runCronPrecheck({ path: file }, undefined);
    expect(outcome).toMatchObject({ kind: 'error' });
    expect(outcome.kind === 'error' && outcome.reason).toMatch(/SOMA_CRON_PRECHECK_DIR/);
  });

  it('a path outside the dir → error, even when it shares the dir name as a prefix', async () => {
    const file = script(outside, 'work-due.sh', 'exit 0');
    const outcome = await runCronPrecheck({ path: file }, allowed);
    expect(outcome).toMatchObject({ kind: 'error' });
    expect(outcome.kind === 'error' && outcome.reason).toMatch(/outside/);
  });

  it('a symlink inside the dir that points outside → error', async () => {
    const target = script(outside, 'evil.sh', 'exit 0');
    const link = path.join(allowed, 'work-due.sh');
    fs.symlinkSync(target, link);
    const outcome = await runCronPrecheck({ path: link }, allowed);
    expect(outcome).toMatchObject({ kind: 'error' });
    expect(outcome.kind === 'error' && outcome.reason).toMatch(/outside/);
  });

  it('a `..` path that climbs out of the dir → error', async () => {
    script(outside, 'evil.sh', 'exit 0');
    const outcome = await runCronPrecheck({ path: path.join(allowed, '..', 'prechecks-evil', 'evil.sh') }, allowed);
    expect(outcome).toMatchObject({ kind: 'error' });
  });

  it('a symlink inside the dir that stays inside → runs', async () => {
    const target = script(allowed, 'real.sh', 'exit 1');
    const link = path.join(allowed, 'work-due.sh');
    fs.symlinkSync(target, link);
    expect(await runCronPrecheck({ path: link }, allowed)).toEqual({ kind: 'skip' });
  });

  it('a non-executable file → error', async () => {
    const file = script(allowed, 'work-due.sh', 'exit 0', 0o644);
    const outcome = await runCronPrecheck({ path: file }, allowed);
    expect(outcome).toMatchObject({ kind: 'error' });
    expect(outcome.kind === 'error' && outcome.reason).toMatch(/executable/);
  });

  it('a missing file → error', async () => {
    const outcome = await runCronPrecheck({ path: path.join(allowed, 'missing.sh') }, allowed);
    expect(outcome).toMatchObject({ kind: 'error' });
  });

  it('a relative path → error', async () => {
    script(allowed, 'work-due.sh', 'exit 0');
    const outcome = await runCronPrecheck({ path: 'prechecks/work-due.sh' }, allowed);
    expect(outcome).toMatchObject({ kind: 'error' });
  });
});

// --- The scheduler gate ---

function setPrecheck(jobsFile: string, jobId: string, precheck: unknown): void {
  // A precheck is set only by editing the jobs file on the host — the storage API never writes one.
  const data = JSON.parse(fs.readFileSync(jobsFile, 'utf-8'));
  const job = data.jobs.find((j: { id: string }) => j.id === jobId);
  job.precheck = precheck;
  fs.writeFileSync(jobsFile, JSON.stringify(data, null, 2));
}

function schedulerFor(storage: CronStorage) {
  const threadCreator = vi.fn(async () => 'new-thread-ts');
  const messageInjector = vi.fn(async () => {});
  const deps: CronSchedulerDeps = {
    storage,
    sessionRegistry: new SessionRegistry(),
    messageInjector,
    threadCreator,
  };
  return { scheduler: new CronScheduler(deps), threadCreator, messageInjector };
}

describe('CronScheduler — precheck gate', () => {
  let jobsFile: string;
  let storage: CronStorage;
  let jobId: string;

  beforeEach(() => {
    jobsFile = path.join(root, 'data', 'cron-jobs.json');
    storage = new CronStorage(jobsFile);
    jobId = storage.addJob({
      name: 'nightly-check',
      expression: '* * * * *',
      prompt: 'QA the newest deploy',
      owner: 'U123',
      channel: 'C456',
      threadTs: null,
    }).id;
    process.env.SOMA_CRON_PRECHECK_DIR = allowed;
  });

  async function tickOnce(): Promise<ReturnType<typeof schedulerFor>> {
    const run = schedulerFor(storage);
    await run.scheduler.tick();
    await run.scheduler.settled();
    return run;
  }

  it('exit 0 → the job fires as usual', async () => {
    setPrecheck(jobsFile, jobId, { path: script(allowed, 'work-due.sh', 'exit 0') });
    const { threadCreator, messageInjector } = await tickOnce();
    expect(threadCreator).toHaveBeenCalledTimes(1);
    expect(messageInjector).toHaveBeenCalledTimes(1);
    expect(storage.getExecutionHistory('nightly-check')[0]).toMatchObject({
      status: 'success',
      executionPath: 'new_thread',
    });
  });

  it('exit 1 → no session, no post; history says skipped; the minute is marked but lastRunAt is not', async () => {
    setPrecheck(jobsFile, jobId, { path: script(allowed, 'work-due.sh', 'exit 1') });
    const warn = vi.spyOn(Logger.prototype, 'warn');
    const { threadCreator, messageInjector } = await tickOnce();
    expect(threadCreator).not.toHaveBeenCalled();
    expect(messageInjector).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
    const history = storage.getExecutionHistory('nightly-check');
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({ status: 'skipped', executionPath: 'precheck' });
    const job = storage.getAll()[0];
    expect(job.lastRunMinute).toEqual(expect.any(String));
    expect(job.lastRunAt).toBeNull();
    expect(job.precheck).toBeDefined();
  });

  it.each([
    ['exit 2', () => ({ path: script(allowed, 'work-due.sh', 'exit 2') }), /exit 2/],
    ['a timeout', () => ({ path: script(allowed, 'work-due.sh', 'sleep 5'), timeoutMs: 200 }), /timed out/],
    ['a path outside the dir', () => ({ path: script(outside, 'work-due.sh', 'exit 0') }), /outside/],
    [
      'a symlink escape',
      () => {
        const link = path.join(allowed, 'work-due.sh');
        fs.symlinkSync(script(outside, 'evil.sh', 'exit 0'), link);
        return { path: link };
      },
      /outside/,
    ],
    ['an invalid config', () => ({ path: 'work-due.sh' }), /absolute/],
  ])('%s → no fire, a warning naming the job, a failed precheck row', async (_label, makePrecheck, reason) => {
    setPrecheck(jobsFile, jobId, makePrecheck());
    const warn = vi.spyOn(Logger.prototype, 'warn');
    const { threadCreator, messageInjector } = await tickOnce();
    expect(threadCreator).not.toHaveBeenCalled();
    expect(messageInjector).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      expect.stringMatching(reason),
      expect.objectContaining({ name: 'nightly-check' }),
    );
    const [row] = storage.getExecutionHistory('nightly-check');
    expect(row).toMatchObject({ status: 'failed', executionPath: 'precheck' });
    expect(row.error).toMatch(reason);
    expect(storage.getAll()[0].lastRunAt).toBeNull();
  });

  it('SOMA_CRON_PRECHECK_DIR unset → no fire and a warning', async () => {
    setPrecheck(jobsFile, jobId, { path: script(allowed, 'work-due.sh', 'exit 0') });
    delete process.env.SOMA_CRON_PRECHECK_DIR;
    const warn = vi.spyOn(Logger.prototype, 'warn');
    const { threadCreator } = await tickOnce();
    expect(threadCreator).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      expect.stringMatching(/SOMA_CRON_PRECHECK_DIR/),
      expect.objectContaining({ name: 'nightly-check' }),
    );
    expect(storage.getExecutionHistory('nightly-check')[0]).toMatchObject({
      status: 'failed',
      executionPath: 'precheck',
    });
  });

  it('a job deleted while its precheck ran does not fire', async () => {
    setPrecheck(jobsFile, jobId, { path: script(allowed, 'work-due.sh', 'sleep 0.5\nexit 0') });
    const run = schedulerFor(storage);
    await run.scheduler.tick();
    storage.removeJob('U123', 'nightly-check');
    await run.scheduler.settled();
    expect(run.threadCreator).not.toHaveBeenCalled();
  });

  it.each([
    ['skips', 'exit 1'],
    ['fails', 'exit 2'],
  ])('a manual run in the next minute survives a precheck that %s afterwards for the older minute — the next tick does not fire again', async (_label, exit) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-01-02T03:04:10Z'));
      const every = storage.addJob({
        name: 'every-minute',
        expression: '* * * * *',
        prompt: 'x',
        owner: 'U123',
        channel: 'C456',
        threadTs: null,
      });
      storage.removeJob('U123', 'nightly-check');
      setPrecheck(jobsFile, every.id, { path: script(allowed, 'work-due.sh', `sleep 0.5\n${exit}`) });
      const run = schedulerFor(storage);
      await run.scheduler.tick(); // minute 03:04 — the precheck is still running

      vi.setSystemTime(new Date('2026-01-02T03:05:10Z'));
      expect((await run.scheduler.runJobNow('U123', 'every-minute')).ok).toBe(true); // takes minute 03:05
      await run.scheduler.settled(); // the 03:04 precheck stops now — it must not pull lastRunMinute back
      expect(storage.getAll()[0].lastRunMinute).toBe('2026-01-02T03:05');

      setPrecheck(jobsFile, every.id, { path: script(allowed, 'work-due.sh', 'exit 0') });
      vi.setSystemTime(new Date('2026-01-02T03:05:20Z'));
      await run.scheduler.tick(); // minute 03:05 again — already taken by the manual run
      await run.scheduler.settled();
      expect(run.threadCreator).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a manual run that lands while the precheck runs takes the turn — the scheduled fire does not fire again', async () => {
    setPrecheck(jobsFile, jobId, { path: script(allowed, 'work-due.sh', 'sleep 0.5\nexit 0') });
    const run = schedulerFor(storage);
    await run.scheduler.tick();
    expect((await run.scheduler.runJobNow('U123', 'nightly-check')).ok).toBe(true);
    await run.scheduler.settled();
    expect(run.threadCreator).toHaveBeenCalledTimes(1);
  });

  it('a manual run (▶ / cron run) is a person asking — it does not consult the precheck', async () => {
    setPrecheck(jobsFile, jobId, { path: script(allowed, 'work-due.sh', 'exit 1') });
    const { scheduler, threadCreator } = schedulerFor(storage);
    const result = await scheduler.runJobNow('U123', 'nightly-check');
    expect(result.ok).toBe(true);
    expect(threadCreator).toHaveBeenCalledTimes(1);
  });
});

describe('CronStorage — precheck is host-only', () => {
  let jobsFile: string;
  let storage: CronStorage;

  beforeEach(() => {
    jobsFile = path.join(root, 'data', 'cron-jobs.json');
    storage = new CronStorage(jobsFile);
  });

  it('addJob never stores a precheck, even when the caller passes one', () => {
    const input = {
      name: 'nightly-check',
      expression: '*/10 * * * *',
      prompt: 'x',
      owner: 'U123',
      channel: 'C456',
      threadTs: null,
      precheck: { path: '/srv/prechecks/work-due.sh' },
    };
    storage.addJob(input as Parameters<CronStorage['addJob']>[0]);
    expect(storage.getAll()[0].precheck).toBeUndefined();
    expect(JSON.parse(fs.readFileSync(jobsFile, 'utf-8')).jobs[0].precheck).toBeUndefined();
  });

  it('markMinuteHandled never moves lastRunMinute backwards', () => {
    const job = storage.addJob({
      name: 'nightly-check',
      expression: '* * * * *',
      prompt: 'x',
      owner: 'U123',
      channel: 'C456',
      threadTs: null,
    });
    storage.markMinuteHandled(job.id, new Date('2026-01-02T03:04:00Z'));
    expect(storage.getAll()[0].lastRunMinute).toBe('2026-01-02T03:04');
    storage.updateLastRun(job.id, new Date('2026-01-02T03:05:00Z'));
    storage.markMinuteHandled(job.id, new Date('2026-01-02T03:04:00Z'));
    expect(storage.getAll()[0]).toMatchObject({
      lastRunMinute: '2026-01-02T03:05',
      lastRunAt: '2026-01-02T03:05:00.000Z',
    });
  });

  it('updateJob keeps a host-set precheck when other fields change, and ignores a precheck in the patch', () => {
    const job = storage.addJob({
      name: 'nightly-check',
      expression: '*/10 * * * *',
      prompt: 'x',
      owner: 'U123',
      channel: 'C456',
      threadTs: null,
    });
    setPrecheck(jobsFile, job.id, { path: '/srv/prechecks/work-due.sh', args: ['deploy/staging'] });
    const patch = { prompt: 'y', precheck: { path: '/tmp/other.sh' } };
    storage.updateJob('U123', 'nightly-check', patch as Parameters<CronStorage['updateJob']>[2], 'U123');
    expect(storage.getAll()[0]).toMatchObject({
      prompt: 'y',
      precheck: { path: '/srv/prechecks/work-due.sh', args: ['deploy/staging'] },
    });
  });

  it('failed precheck rows collapse even when the error text differs; the newest error is kept', () => {
    const base = {
      jobId: 'j1',
      jobName: 'nightly-check',
      executionPath: 'precheck' as const,
      status: 'failed' as const,
    };
    storage.addExecution({ ...base, error: 'precheck: exit 2: at 10:00' });
    storage.addExecution({ ...base, error: 'precheck: exit 2: at 10:10' });
    const rows = storage.getExecutionHistory('nightly-check');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ repeats: 2, error: 'precheck: exit 2: at 10:10' });
  });

  it('consecutive identical precheck rows collapse into one, so they never push real runs out of the kept history', () => {
    const base = { jobId: 'j1', jobName: 'nightly-check' };
    storage.addExecution({ ...base, status: 'success', executionPath: 'new_thread' });
    for (let i = 0; i < 30; i++) storage.addExecution({ ...base, status: 'skipped', executionPath: 'precheck' });
    let rows = storage.getExecutionHistory('nightly-check');
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ status: 'skipped', executionPath: 'precheck', repeats: 30 });
    expect(rows[1]).toMatchObject({ status: 'success' });

    // A different outcome starts a new row; so does a skip after it.
    storage.addExecution({ ...base, status: 'failed', executionPath: 'precheck', error: 'precheck: exit 2' });
    storage.addExecution({ ...base, status: 'skipped', executionPath: 'precheck' });
    rows = storage.getExecutionHistory('nightly-check');
    expect(rows.map((r) => r.status)).toEqual(['skipped', 'failed', 'skipped', 'success']);
    expect(rows[0].repeats).toBeUndefined();
  });

  it('another job’s rows in between do not split a run of skips', () => {
    storage.addExecution({ jobId: 'j1', jobName: 'nightly-check', status: 'skipped', executionPath: 'precheck' });
    storage.addExecution({ jobId: 'j2', jobName: 'other', status: 'success', executionPath: 'new_thread' });
    storage.addExecution({ jobId: 'j1', jobName: 'nightly-check', status: 'skipped', executionPath: 'precheck' });
    const all = storage.getExecutionHistory();
    expect(all).toHaveLength(2);
    // The collapsed row moves to the end: it is the newest event.
    expect(all[0]).toMatchObject({ jobId: 'j1', repeats: 2 });
  });
});
