/** Bot review of #1768 at 839d1617 — the whole agent stands still while `ps` is asked for a start time: not for ever. */
import { expect, it, vi } from 'vitest';

vi.mock('node:child_process', async (original) => {
  const real = await original<typeof import('node:child_process')>();
  const slow = (_ps: string, _args: string[], options: object) => real.execFileSync('/bin/sleep', ['30'], options);
  return { ...real, execFileSync: slow };
});

import { processStartTime } from '../cli-processes';

it('a start time `ps` does not say in time is not known', () => {
  const asked = performance.now();
  expect(processStartTime(process.pid)).toBeUndefined();
  expect(performance.now() - asked).toBeLessThan(15_000);
}, 60_000);
