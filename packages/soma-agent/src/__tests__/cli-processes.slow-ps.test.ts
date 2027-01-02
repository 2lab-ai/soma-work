/** Bot review of #1768 at 839d1617 — the whole agent stands still while a sweep asks `ps` for a start time: not for ever. */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, it, vi } from 'vitest';

vi.mock('node:child_process', async (original) => {
  const real = await original<typeof import('node:child_process')>();
  const slow = (_ps: string, _args: string[], options: object) => real.execFileSync('/bin/sleep', ['20'], options);
  return { ...real, execFileSync: slow };
});

import { createCliProcessLedger, processStartTime, sweepOrphanClis } from '../cli-processes';

it('a sweep that `ps` does not tell the start time in time keeps the record, and signals nobody', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'slow-ps-'));
  const pid = 2 ** 22 + 99;
  const ref = { runId: 'a'.repeat(32), sessionKey: 's', turnId: 't', channelId: 'c' };
  createCliProcessLedger(dir).record({ ...ref, pid, startedAt: 'T1', marker: 'm', turnStartedAt: 1 });
  const signals: unknown[] = [];
  const asked = performance.now();
  const result = await sweepOrphanClis(dir, {
    graceMs: 0,
    hooks: {
      table: async () => [{ pid, ppid: 1, state: 'S', started: 'T1', command: 'x' }],
      listSession: async () => [pid],
      findMarked: async () => [],
      signal: (...sent) => signals.push(sent),
      signalGroup: (...sent) => signals.push(sent),
    },
  });
  expect(performance.now() - asked).toBeLessThan(15_000);
  expect([result.kept, signals]).toEqual([[ref.runId], []]);
  fs.rmSync(dir, { recursive: true });
}, 60_000);

it('… at a start it is waited for: a busy machine is no reason to refuse a turn', () => {
  const asked = performance.now();
  processStartTime(process.pid);
  expect(performance.now() - asked).toBeGreaterThan(19_000);
}, 60_000);
