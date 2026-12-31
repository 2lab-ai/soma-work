/** #1584 — whose turn may use a job's output channels. */
import type { CronJob } from 'somalib/cron/cron-storage';
import { describe, expect, it } from 'vitest';
import { jobOutputOf } from '../cron-output';

const job = (over: Partial<CronJob>): CronJob =>
  ({ id: 'j1', name: 'report', owner: 'U0OWNER', channel: 'C0WORK', threadTs: null, ...over }) as CronJob;
const card = (over: object = {}) => ({
  channelId: 'C0WORK',
  threadTs: '1.1',
  cronJob: { id: 'j1', name: 'report' },
  ...over,
});
const of = (jobs: CronJob[], session: object | undefined, speaker?: string) =>
  jobOutputOf(session as never, speaker, () => jobs);

describe('jobOutputOf', () => {
  const declared = job({ outputChannels: ['C0A'] });

  it('is the job’s, in the thread its fire opened, when its owner speaks — a rename does not matter', () => {
    const out = { job: 'renamed', owner: 'U0OWNER', channels: ['C0A'] };
    expect(of([job({ name: 'renamed', outputChannels: ['C0A'] })], card(), 'U0OWNER')).toEqual(out);
  });

  it('is nobody else’s, and no other thread’s', () => {
    expect(of([declared], card(), 'U0OTHER')).toBeUndefined();
    expect(of([declared], card(), undefined)).toBeUndefined();
    expect(of([declared], card({ cronJob: undefined }), 'U0OWNER')).toBeUndefined();
    expect(of([declared], undefined, 'U0OWNER')).toBeUndefined();
    expect(of([job({ id: 'made-again', outputChannels: ['C0A'] })], card(), 'U0OWNER')).toBeUndefined();
  });

  it('a job with nothing declared has the tools, and no channel', () => {
    expect(of([job({})], card(), 'U0OWNER')).toEqual({ job: 'report', owner: 'U0OWNER', channels: [] });
  });

  it('is the job’s that runs in this thread, too', () => {
    const anchored = job({ id: 'j2', name: 'here', threadTs: '1.1', outputChannels: ['C0B'] });
    const plain = card({ cronJob: undefined });
    expect(of([anchored], plain, 'U0OWNER')).toEqual({ job: 'here', owner: 'U0OWNER', channels: ['C0B'] });
    expect(of([job({ ...anchored, channel: 'C0ELSE' })], plain, 'U0OWNER')).toBeUndefined();
    // Two jobs in one thread: what either may.
    expect(of([declared, anchored], card(), 'U0OWNER')).toMatchObject({ channels: ['C0A', 'C0B'] });
  });

  it('a jobs file that cannot be read gives none, and stops no turn', () => {
    expect(
      jobOutputOf(card() as never, 'U0OWNER', () => {
        throw new Error('no');
      }),
    ).toBeUndefined();
  });
});
