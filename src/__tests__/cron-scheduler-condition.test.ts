/**
 * CronScheduler — a job's condition gates its SCHEDULED fires; its prompt values are filled at every fire.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { CronStorage } from 'somalib/cron/cron-storage';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { capacityVars, readCronVariables } from '../cron-condition-vars';
import { CronScheduler, type CronSchedulerDeps, type SyntheticMessageEvent } from '../cron-scheduler';
import { buildWorkSessionKey } from '../session-identity';
import { SessionRegistry } from '../session-registry';

type Read = Awaited<ReturnType<NonNullable<CronSchedulerDeps['readVariables']>>>;

function schedulerFor(storage: CronStorage, read: (names: readonly string[]) => Read) {
  const threadCreator = vi.fn(async () => 'new-thread-ts');
  const injected: SyntheticMessageEvent[] = [];
  const messageInjector = vi.fn(async (event: SyntheticMessageEvent) => {
    injected.push(event);
  });
  const readVariables = vi.fn(async (names: readonly string[]) => read(names));
  const deps: CronSchedulerDeps = {
    storage,
    sessionRegistry: new SessionRegistry(),
    messageInjector,
    threadCreator,
    readVariables,
  };
  return { scheduler: new CronScheduler(deps), threadCreator, messageInjector, injected, readVariables };
}

const capacity = (subscriptions: number): Read => ({
  ok: true,
  vars: { 'claude.subscriptions': subscriptions, 'kst.hour': 5 },
});

describe('CronScheduler — condition gate', () => {
  let storage: CronStorage;

  beforeEach(() => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cron-cond-'));
    storage = new CronStorage(path.join(dir, 'cron-jobs.json'));
    storage.addJob({
      name: 'rtw-daily',
      expression: '* * * * *',
      prompt: 'Process the day — 최대 이슈 갯수: ${ MAX(5, claude.subscriptions) }',
      owner: 'U123',
      channel: 'C456',
      threadTs: null,
      condition: 'claude.subscriptions > 5.0',
    });
  });

  async function tickOnce(read: (names: readonly string[]) => Read) {
    const run = schedulerFor(storage, read);
    await run.scheduler.tick();
    await run.scheduler.settled();
    return run;
  }

  it('condition true → fires, and the prompt carries the value read for the same fire', async () => {
    const run = await tickOnce(() => capacity(7.4321));
    expect(run.threadCreator).toHaveBeenCalledTimes(1);
    expect(run.injected[0].text).toBe('[cron:rtw-daily] Process the day — 최대 이슈 갯수: 7.43');
    // One read for the condition and the prompt together.
    expect(run.readVariables).toHaveBeenCalledTimes(1);
    expect(run.readVariables.mock.calls[0][0]).toEqual(['claude.subscriptions']);
    expect(storage.getExecutionHistory('rtw-daily')[0]).toMatchObject({
      status: 'success',
      executionPath: 'new_thread',
    });
  });

  it('condition false → no session, no post; history says it did not run because of the condition, with the values', async () => {
    const run = await tickOnce(() => capacity(3.42));
    expect(run.threadCreator).not.toHaveBeenCalled();
    expect(run.messageInjector).not.toHaveBeenCalled();
    const [row] = storage.getExecutionHistory('rtw-daily');
    expect(row).toMatchObject({ status: 'skipped', executionPath: 'condition' });
    expect(row.detail).toBe('조건 미충족: claude.subscriptions > 5.0 (claude.subscriptions = 3.42)');
    const job = storage.getAll()[0];
    expect(job.lastRunMinute).toEqual(expect.any(String));
    expect(job.lastRunAt).toBeNull();
  });

  it('values that cannot be read → no fire (fail closed), a failed condition row naming why', async () => {
    const run = await tickOnce(() => ({ ok: false, reason: 'could not read LLM capacity: llmux unreachable' }));
    expect(run.threadCreator).not.toHaveBeenCalled();
    const [row] = storage.getExecutionHistory('rtw-daily');
    expect(row).toMatchObject({ status: 'failed', executionPath: 'condition' });
    expect(row.error).toBe('condition: could not read LLM capacity: llmux unreachable');
  });

  it('a stored condition that does not compile (hand-edited jobs file) → no fire, a failed row', async () => {
    const file = (storage as unknown as { filePath: string }).filePath;
    const data = JSON.parse(fs.readFileSync(file, 'utf-8'));
    data.jobs[0].condition = 'claude.subscription > 5';
    fs.writeFileSync(file, JSON.stringify(data));
    const run = await tickOnce(() => capacity(9));
    expect(run.threadCreator).not.toHaveBeenCalled();
    expect(storage.getExecutionHistory('rtw-daily')[0]).toMatchObject({ status: 'failed', executionPath: 'condition' });
    expect(storage.getExecutionHistory('rtw-daily')[0].error).toMatch(/unknown variable 'claude.subscription'/);
  });

  it('consecutive condition skips collapse into one row, so they never push real runs out of the history', async () => {
    const file = (storage as unknown as { filePath: string }).filePath;
    for (let i = 0; i < 3; i++) {
      // Each fire takes the minute; clear it so the next scheduler fires again.
      const data = JSON.parse(fs.readFileSync(file, 'utf-8'));
      data.jobs[0].lastRunMinute = null;
      fs.writeFileSync(file, JSON.stringify(data));
      await tickOnce(() => capacity(1));
    }
    const rows = storage.getExecutionHistory('rtw-daily');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: 'skipped', executionPath: 'condition', repeats: 3 });
  });

  it('a manual run is a person asking — it does not consult the condition, but fills the prompt values', async () => {
    const run = schedulerFor(storage, () => capacity(2));
    const result = await run.scheduler.runJobNow('U123', 'rtw-daily');
    expect(result.ok).toBe(true);
    expect(run.injected[0].text).toBe('[cron:rtw-daily] Process the day — 최대 이슈 갯수: 5');
  });

  it('a manual run whose prompt values cannot be read does not run, and says why', async () => {
    const run = schedulerFor(storage, () => ({ ok: false, reason: 'could not read LLM capacity: llmux unreachable' }));
    const result = await run.scheduler.runJobNow('U123', 'rtw-daily');
    expect(result).toEqual({ ok: false, message: expect.stringMatching(/prompt values: could not read LLM capacity/) });
    expect(run.threadCreator).not.toHaveBeenCalled();
    expect(storage.getExecutionHistory('rtw-daily')[0]).toMatchObject({
      status: 'failed',
      executionPath: 'condition',
      manual: true,
    });
  });

  it('a job with neither a condition nor prompt values never reads llmux', async () => {
    storage.updateJob('U123', 'rtw-daily', { condition: null, prompt: 'plain ${HOME} prompt' }, 'U123');
    const run = await tickOnce(() => capacity(9));
    expect(run.readVariables).not.toHaveBeenCalled();
    expect(run.injected[0].text).toBe('[cron:rtw-daily] plain ${HOME} prompt');
  });
});

describe('CronScheduler — a queued fire runs with the values its fire read (the drain reads nothing)', () => {
  // A job whose prompt has values reads before it queues, so it queues after a plain one of the same tick: the
  // second job is there only when a test needs a fire behind the first.
  function busySetup(prompt: string, read: () => Read, second = true) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cron-cond-drain-'));
    const file = path.join(dir, 'cron-jobs.json');
    const storage = new CronStorage(file);
    storage.addJob({
      name: 'queued-a',
      expression: '* * * * *',
      prompt,
      owner: 'U123',
      channel: 'C456',
      threadTs: 'thread-1',
    });
    if (second)
      storage.addJob({
        name: 'queued-b',
        expression: '* * * * *',
        prompt: 'second',
        owner: 'U123',
        channel: 'C456',
        threadTs: 'thread-1',
      });
    const run = schedulerFor(storage, read);
    const registry = (run.scheduler as unknown as { deps: CronSchedulerDeps }).deps.sessionRegistry;
    registry.createSession('U123', 'TestUser', 'C456', 'thread-1');
    registry.transitionToMain('C456', 'thread-1', 'default');
    registry.setActivityState('C456', 'thread-1', 'working');
    return { storage, file, run, registry };
  }

  it('the prompt is written in from the fire-time reading, not a later one; the drain injects at once', async () => {
    let reading: Read = capacity(2.9);
    const { storage, run, registry } = busySetup('pick ${ FLOOR(claude.subscriptions) } issues', () => reading, false);
    await run.scheduler.tick();
    await run.scheduler.settled();
    expect(run.injected).toHaveLength(0);
    expect(storage.getExecutionHistory('queued-a')[0]).toMatchObject({ status: 'queued' });
    const readsAtFire = run.readVariables.mock.calls.length;

    reading = capacity(7.6);
    registry.setActivityState('C456', 'thread-1', 'idle');
    // Synchronous: injected before any await.
    expect(run.injected).toHaveLength(1);
    expect(run.injected[0].text).toBe('[cron:queued-a] pick 2 issues');
    expect(run.readVariables.mock.calls.length).toBe(readsAtFire);
  });

  it('a job due again while its fire waits runs once, with the latest reading', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      let reading: Read = capacity(2.9);
      const { run, registry } = busySetup('pick ${ FLOOR(claude.subscriptions) } issues', () => reading, false);
      for (const next of [capacity(7.6), capacity(4.1)]) {
        await run.scheduler.tick();
        await run.scheduler.settled();
        vi.setSystemTime(Date.now() + 60_000);
        reading = next;
      }
      registry.setActivityState('C456', 'thread-1', 'idle');
      registry.setActivityState('C456', 'thread-1', 'working');
      registry.setActivityState('C456', 'thread-1', 'idle');
      expect(run.injected.map((e) => e.text)).toEqual(['[cron:queued-a] pick 7 issues']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a fire that waits is not started while a newer one of its job is being decided: they become one run', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      let read: () => Promise<Read> | Read = () => capacity(2.9);
      const { run, registry } = busySetup('pick ${ FLOOR(claude.subscriptions) } issues', () => read() as Read, false);
      await run.scheduler.tick();
      await run.scheduler.settled();
      let answer: (value: Read) => void = () => {};
      read = () => new Promise<Read>((resolve) => (answer = resolve));
      vi.setSystemTime(Date.now() + 60_000);
      await run.scheduler.tick(); // due again: its capacity read takes a while
      registry.setActivityState('C456', 'thread-1', 'idle');
      await vi.advanceTimersByTimeAsync(3_000);
      expect(run.injected).toEqual([]);
      answer(capacity(7.6));
      await vi.advanceTimersByTimeAsync(3_000);
      expect(run.injected.map((e) => e.text)).toEqual(['[cron:queued-a] pick 7 issues']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('… and it keeps its place in line meanwhile: the fire behind it does not go first', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      let read: () => Promise<Read> | Read = () => capacity(2.9);
      const { run, registry } = busySetup('pick ${ FLOOR(claude.subscriptions) } issues', () => read() as Read, false);
      await run.scheduler.tick();
      await run.scheduler.settled();
      const { storage } = (run.scheduler as unknown as { deps: CronSchedulerDeps }).deps;
      const where = { owner: 'U123', channel: 'C456', threadTs: 'thread-1' };
      storage.addJob({ ...where, name: 'behind', expression: '0 0 1 1 *', prompt: 'second' });
      await run.scheduler.runJobNow('U123', 'behind');
      let answer: (value: Read) => void = () => {};
      read = () => new Promise<Read>((resolve) => (answer = resolve));
      vi.setSystemTime(Date.now() + 60_000);
      await run.scheduler.tick();
      registry.setActivityState('C456', 'thread-1', 'idle');
      await vi.advanceTimersByTimeAsync(3_000);
      expect(run.injected).toEqual([]);
      answer(capacity(7.6));
      await vi.advanceTimersByTimeAsync(3_000);
      expect(run.injected.map((e) => e.text)).toEqual(['[cron:queued-a] pick 7 issues', '[cron:behind] second']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('nothing is sent when the scheduler stops while the values are read', async () => {
    let answer: (value: Read) => void = () => {};
    const slow = new Promise<Read>((resolve) => (answer = resolve));
    const { storage, run } = busySetup(
      'pick ${ FLOOR(claude.subscriptions) } issues',
      () => slow as unknown as Read,
      false,
    );
    const dmSender = vi.fn(async () => {});
    (run.scheduler as unknown as { deps: CronSchedulerDeps }).deps.dmSender = dmSender;
    storage.updateJob('U123', 'queued-a', { target: 'dm' }, 'U123');
    await run.scheduler.tick();
    run.scheduler.stop();
    answer(capacity(7.6));
    await run.scheduler.settled();
    expect(dmSender).not.toHaveBeenCalled();
    expect(storage.getExecutionHistory('queued-a')).toEqual([]);
  });

  it('a prompt edited while queued to need a value its fire did not read fails — and the next queued fire still runs', async () => {
    const { storage, run, registry } = busySetup('plain', () => capacity(9));
    await run.scheduler.tick();
    await run.scheduler.settled();
    expect(run.scheduler.getPendingQueueSize(buildWorkSessionKey('C456', 'thread-1'))).toBe(2);
    storage.updateJob('U123', 'queued-a', { prompt: 'now ${ claude.week }' }, 'U123');
    registry.setActivityState('C456', 'thread-1', 'idle');
    expect(run.injected.map((e) => e.text)).toEqual(['[cron:queued-b] second']);
    expect(storage.getExecutionHistory('queued-a')[0]).toMatchObject({
      status: 'failed',
      executionPath: 'condition',
      error: expect.stringMatching(/^prompt values: .*no value for 'claude.week'.*not read when the fire was due/),
    });
  });

  it('a condition edited while queued is checked against the fire-time values, not a later reading', async () => {
    let reading: Read = capacity(3);
    const { storage, run, registry } = busySetup('n=${ claude.subscriptions }', () => reading, false);
    await run.scheduler.tick();
    await run.scheduler.settled();
    storage.updateJob('U123', 'queued-a', { condition: 'claude.subscriptions > 5' }, 'U123');
    // A later reading would pass the new condition; the fire holds the one it read (3).
    reading = capacity(9);
    registry.setActivityState('C456', 'thread-1', 'idle');
    expect(run.injected).toHaveLength(0);
    const [row] = storage.getExecutionHistory('queued-a');
    expect(row).toMatchObject({ status: 'skipped', executionPath: 'condition' });
    expect(row.detail).toBe('조건 미충족: claude.subscriptions > 5 (claude.subscriptions = 3)');
  });

  it('a manual fire queued behind the session keeps its presser when it fails at the drain', async () => {
    const { storage, run, registry } = busySetup('plain', () => capacity(3));
    const result = await run.scheduler.runJobNow('U123', 'queued-a', { triggeredBy: 'U_OTHER' });
    expect(result.ok).toBe(true);
    storage.updateJob('U123', 'queued-a', { prompt: 'x ${ claude.total }' }, 'U123');
    registry.setActivityState('C456', 'thread-1', 'idle');
    expect(run.injected).toHaveLength(0);
    expect(storage.getExecutionHistory('queued-a')[0]).toMatchObject({
      status: 'failed',
      triggeredBy: 'U_OTHER',
      manual: true,
    });
  });
});

describe('CronScheduler — races and gaps the review found', () => {
  function oneJob(over: Record<string, unknown> = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cron-cond-race-'));
    const file = path.join(dir, 'cron-jobs.json');
    const storage = new CronStorage(file);
    storage.addJob({
      name: 'r',
      expression: '* * * * *',
      prompt: 'p',
      owner: 'U123',
      channel: 'C456',
      threadTs: null,
      ...over,
    } as never);
    return { storage, file };
  }

  it('a condition edited while its own read ran is checked again — the edited one decides', async () => {
    const { storage } = oneJob({ condition: 'claude.subscriptions > 1' });
    let first = true;
    const run = schedulerFor(storage, () => {
      if (first) {
        first = false;
        storage.updateJob('U123', 'r', { condition: 'claude.subscriptions > 100' }, 'U123');
      }
      return capacity(9);
    });
    await run.scheduler.tick();
    await run.scheduler.settled();
    expect(run.threadCreator).not.toHaveBeenCalled();
    expect(storage.getExecutionHistory('r')[0]).toMatchObject({ status: 'skipped', executionPath: 'condition' });
  });

  it('a manual run that lands during the second condition read (after an edit) still drops the scheduled fire', async () => {
    const { storage } = oneJob({ condition: 'claude.subscriptions > 1', target: 'dm' });
    let reads = 0;
    const run = schedulerFor(storage, () => {
      reads++;
      if (reads === 1) storage.updateJob('U123', 'r', { condition: 'claude.subscriptions > 2' }, 'U123');
      if (reads === 2) storage.updateLastRun(storage.getAll()[0].id, new Date(Date.now() + 60_000));
      return capacity(9);
    });
    await run.scheduler.tick();
    await run.scheduler.settled();
    expect(reads).toBe(2);
    expect(run.threadCreator).not.toHaveBeenCalled();
    expect(run.messageInjector).not.toHaveBeenCalled();
  });

  it('a condition added while the prompt values were read decides, on the values that fire read', async () => {
    const { storage } = oneJob({ prompt: 'n=${ claude.subscriptions }' });
    const run = schedulerFor(storage, () => {
      storage.updateJob('U123', 'r', { condition: 'claude.subscriptions > 100' }, 'U123');
      return capacity(9);
    });
    await run.scheduler.tick();
    await run.scheduler.settled();
    expect(run.threadCreator).not.toHaveBeenCalled();
    expect(storage.getExecutionHistory('r')[0]).toMatchObject({
      status: 'skipped',
      executionPath: 'condition',
      detail: '조건 미충족: claude.subscriptions > 100 (claude.subscriptions = 9)',
    });
  });

  it('a job deleted while its prompt values were read is not delivered', async () => {
    const { storage } = oneJob({ prompt: 'n=${ claude.subscriptions }' });
    const run = schedulerFor(storage, () => {
      storage.removeJob('U123', 'r');
      return capacity(9);
    });
    await run.scheduler.tick();
    await run.scheduler.settled();
    expect(run.threadCreator).not.toHaveBeenCalled();
  });

  it('a fire by hand that took the minute while the scheduled fire read its values: the scheduled one is dropped', async () => {
    const { storage } = oneJob({ prompt: 'n=${ claude.subscriptions }' });
    const run = schedulerFor(storage, () => {
      const job = storage.getAll()[0];
      storage.updateLastRun(job.id, new Date(Date.now() + 60_000));
      return capacity(9);
    });
    await run.scheduler.tick();
    await run.scheduler.settled();
    expect(run.threadCreator).not.toHaveBeenCalled();
  });

  it('a false condition stays a skip even when a value only the prompt needs cannot be read', async () => {
    const { storage } = oneJob({ condition: 'kst.hour > 99', prompt: 'n=${ claude.subscriptions }' });
    const run = schedulerFor(storage, (names) =>
      names.some((n) => n.startsWith('claude.')) ? { ok: false, reason: 'llmux unreachable' } : capacity(1),
    );
    await run.scheduler.tick();
    await run.scheduler.settled();
    expect(storage.getExecutionHistory('r')[0]).toMatchObject({ status: 'skipped', executionPath: 'condition' });
  });

  it('a scheduled prompt-value failure without a condition: nothing delivered, failed row, minute handled, no retry', async () => {
    // One frozen minute for both ticks: a real clock can cross a minute boundary between them.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-04T09:30:10Z'));
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const { storage, file } = oneJob({ prompt: 'n=${ claude.subscriptions }' });
    const failing = () => ({ ok: false, reason: 'could not read LLM capacity: llmux unreachable' }) as Read;
    const run = schedulerFor(storage, failing);
    await run.scheduler.tick();
    await run.scheduler.settled();
    expect(run.threadCreator).not.toHaveBeenCalled();
    const job = JSON.parse(fs.readFileSync(file, 'utf-8')).jobs[0];
    expect(job.lastRunAt).toBeNull();
    expect(job.lastRunMinute).toBe('2026-12-04T09:30');
    expect(storage.getExecutionHistory('r')[0]).toMatchObject({
      status: 'failed',
      executionPath: 'condition',
      error: 'prompt values: could not read LLM capacity: llmux unreachable',
    });
    const again = schedulerFor(storage, failing);
    await again.scheduler.tick();
    await again.scheduler.settled();
    expect(again.readVariables).not.toHaveBeenCalled();
    expect(storage.getExecutionHistory('r')).toHaveLength(1);
  });
});

describe('cron variables — the values a fire reads', () => {
  it('clock values in KST and UTC; llmux untouched when no capacity value is asked for', async () => {
    const readCapacity = vi.fn();
    const read = await readCronVariables(['kst.hour'], new Date('2026-12-04T20:00:00Z'), readCapacity);
    expect(read).toEqual({
      ok: true,
      vars: expect.objectContaining({
        'kst.hour': 5,
        'kst.weekday': 6,
        'utc.hour': 20,
        'utc.weekday': 5,
        'kst.day': 5,
      }),
    });
    expect(readCapacity).not.toHaveBeenCalled();
  });

  it('capacity values come from the dashboard capacity view, in max accounts worth', async () => {
    const view = {
      available: true,
      fetchedAtMs: 0,
      groups: [{ group: 'claude', now: 6.25, week: 8.5, total: 10, accountCount: 11 }],
    } as never;
    const read = await readCronVariables(['claude.subscriptions'], new Date(), async () => view);
    expect(read.ok && read.vars).toMatchObject({
      'claude.subscriptions': 6.25,
      'claude.week': 8.5,
      'claude.total': 10,
      'claude.percent': 62.5,
      'claude.accounts': 11,
      'codex.subscriptions': 0,
      'codex.accounts': 0,
    });
    expect(capacityVars({ available: true, fetchedAtMs: 0, groups: [] })['claude.percent']).toBe(0);
  });

  it('a provider whose accounts are all uncounted has no capacity value — asking for one fails closed, not 0', async () => {
    const view = {
      available: true,
      fetchedAtMs: 0,
      groups: [{ group: 'codex', state: 'unknown', now: 0, week: 0, total: 0, accountCount: 3 }],
    } as never;
    const read = await readCronVariables(['codex.percent'], new Date(), async () => view);
    expect(read).toEqual({ ok: false, reason: expect.stringMatching(/no counted account for codex\.percent/) });
    const accounts = await readCronVariables(['codex.accounts'], new Date(), async () => view);
    expect(accounts.ok && accounts.vars['codex.accounts']).toBe(3);
  });

  it('llmux unavailable or failing → not ok, with a de-identified reason', async () => {
    const off = await readCronVariables(['claude.subscriptions'], new Date(), async () => ({
      available: false,
      reason: 'llmux unreachable',
      fetchedAtMs: 0,
      groups: [],
    }));
    expect(off).toEqual({ ok: false, reason: 'could not read LLM capacity: llmux unreachable' });
    const refused = await readCronVariables(['claude.week'], new Date(), async () => {
      throw Object.assign(new Error('llmux GET /llmux/status → 403: secret detail http://host'), { status: 403 });
    });
    expect(refused).toEqual({ ok: false, reason: 'could not read LLM capacity: llmux admin credential required' });
  });
});

describe('CronStorage — condition rows collapse only between scheduled fires', () => {
  it('a manual row stands on its own and is never folded into, or folds, a scheduled row', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cron-cond-hist-'));
    const storage = new CronStorage(path.join(dir, 'cron-jobs.json'));
    const job = storage.addJob({
      name: 'h',
      expression: '* * * * *',
      prompt: 'p',
      owner: 'U1',
      channel: 'C1',
      threadTs: null,
    });
    const base = { jobId: job.id, jobName: 'h', executionPath: 'condition' as const, status: 'failed' as const };
    storage.addExecution({ ...base, error: 'a' });
    storage.addExecution({ ...base, error: 'b', manual: true, triggeredBy: 'U2' });
    storage.addExecution({ ...base, error: 'c' });
    storage.addExecution({ ...base, error: 'd', manual: true });
    storage.addExecution({ ...base, error: 'e', manual: true });
    const rows = storage.getExecutionHistory('h');
    expect(rows.map((r) => [r.error, r.repeats ?? 1, r.manual ?? false])).toEqual([
      ['e', 1, true],
      ['d', 1, true],
      ['c', 1, false],
      ['b', 1, true],
      ['a', 1, false],
    ]);
    expect(rows[3].triggeredBy).toBe('U2');
    storage.addExecution({ ...base, status: 'skipped', error: undefined, detail: 'x' });
    storage.addExecution({ ...base, status: 'skipped', error: undefined, detail: 'y' });
    expect(storage.getExecutionHistory('h')[0]).toMatchObject({ status: 'skipped', detail: 'y', repeats: 2 });
  });
});
