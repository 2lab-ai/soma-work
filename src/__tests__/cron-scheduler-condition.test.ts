/**
 * CronScheduler — a job's condition gates its SCHEDULED fires; its prompt values are filled at every fire.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { CronStorage } from 'somalib/cron/cron-storage';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { capacityVars, readCronVariables } from '../cron-condition-vars';
import { CronScheduler, type CronSchedulerDeps, type SyntheticMessageEvent } from '../cron-scheduler';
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
    storage.updateJob('U123', 'rtw-daily', { condition: null, prompt: 'plain ${HOME} prompt' });
    const run = await tickOnce(() => capacity(9));
    expect(run.readVariables).not.toHaveBeenCalled();
    expect(run.injected[0].text).toBe('[cron:rtw-daily] plain ${HOME} prompt');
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

  it('llmux unavailable or failing → not ok, with a de-identified reason', async () => {
    const off = await readCronVariables(['claude.subscriptions'], new Date(), async () => ({
      available: false,
      reason: 'auth mode is cct — llmux not in use',
      fetchedAtMs: 0,
      groups: [],
    }));
    expect(off).toEqual({ ok: false, reason: 'could not read LLM capacity: auth mode is cct — llmux not in use' });
    const refused = await readCronVariables(['claude.week'], new Date(), async () => {
      throw Object.assign(new Error('llmux GET /llmux/status → 403: secret detail http://host'), { status: 403 });
    });
    expect(refused).toEqual({ ok: false, reason: 'could not read LLM capacity: llmux admin credential required' });
  });
});
