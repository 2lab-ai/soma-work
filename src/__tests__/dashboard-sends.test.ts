/** A message from the dashboard is on its way into a task's thread until its turn has ended, however it ends. */
import { expect, it } from 'vitest';
import { isMessageOnTheWay, whileOnTheWay } from '../dashboard-sends';

it('from the first moment to the end of the last one, also of one that fails; other tasks are not concerned', async () => {
  const ends: (() => void)[] = [];
  const send = () => whileOnTheWay('C1:1.1', () => new Promise<string>((resolve) => ends.push(() => resolve('sent'))));
  expect(isMessageOnTheWay('C1:1.1')).toBe(false);
  const first = send();
  const second = send();
  expect(isMessageOnTheWay('C1:1.1')).toBe(true);
  expect(isMessageOnTheWay('C1:2.2')).toBe(false);
  ends[0]();
  expect(await first).toBe('sent');
  expect(isMessageOnTheWay('C1:1.1')).toBe(true);
  ends[1]();
  await second;
  expect(isMessageOnTheWay('C1:1.1')).toBe(false);
  await expect(whileOnTheWay('C1:1.1', async () => Promise.reject(new Error('Slack is down')))).rejects.toThrow();
  expect(isMessageOnTheWay('C1:1.1')).toBe(false);
});
