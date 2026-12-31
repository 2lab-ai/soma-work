/** #1584 — which turn does a cron job's work, and what the job may do while it does. */
import type { CronJob } from 'somalib/cron/cron-storage';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const stop = vi.hoisted(() => ({ of: undefined as string | undefined }));
vi.mock('../../projects/crons', () => ({ projectStopOf: () => stop.of }));

import { cronJobOfTurn, jobOutputOf, noteCronWork } from '../cron-output';

type Turn = Parameters<typeof cronJobOfTurn>[0];
type Card = NonNullable<Parameters<typeof cronJobOfTurn>[1]>;

const OWNER = 'U0OWNER';
const J1 = { job: 'j1', now: true };
const card = (over: object = {}): Card => ({ ownerId: OWNER, cronJob: { id: 'made-it', name: 'report' }, ...over });
const turn = (over: object = {}): Turn => ({ user: OWNER, ...over }) as Turn;
const host = (routeContext: object, over: object = {}): Turn => turn({ synthetic: true, routeContext, ...over });
const fire = (jobId?: string): Turn =>
  host({ cronFire: true }, jobId ? { skipDispatch: true, cron: { jobId, jobName: 'n' } } : {});
const GOAL = { goalContinuation: true, goalContinuationSpent: { goalId: 'g', epoch: 1 } };

describe('whose work a turn does', () => {
  it('a fire does its own job’s, whatever card it lands in', () => {
    expect(cronJobOfTurn(fire('j1'), undefined)).toBe('j1');
    expect(cronJobOfTurn(fire('j2'), card({ cronWork: J1 }))).toBe('j2');
  });

  it('a host’s run that looks like a fire and has no job does none', () => {
    expect(cronJobOfTurn(fire(), card())).toBeUndefined();
  });

  it.each([
    ['the goal’s next turn', GOAL, true],
    ['the host’s word that its lane or its hand-off is through', { hostTurn: true, cardWake: 'work' }, true],
    // What was cut goes on with what it was asked: after a mail's turn, that is the mail.
    ['the turn a restart cut', { autoResume: true }, false],
    ['the turn a compaction cut', { hostTurn: true, cardWake: 'turn' }, false],
  ])('goes on in %s', (_what, route, afterAnother) => {
    expect(cronJobOfTurn(host(route), card({ cronWork: J1 }))).toBe('j1');
    expect(cronJobOfTurn(host(route), card({ cronWork: { ...J1, now: false } }))).toBe(afterAnother ? 'j1' : undefined);
    // The card's stamp alone says who made the card, not whose work goes on.
    expect(cronJobOfTurn(host(route), card())).toBeUndefined();
  });

  it.each([
    ['a mail, a pr-watch message, an epic’s wake', host({ hostTurn: true })],
    ['a goal that waited in the queue', host({ goalContinuation: true })],
    ['a send nobody signed, run as the owner', turn()],
    ['another person’s words', turn({ user: 'U0OTHER', saidBy: 'U0OTHER' })],
    ['an admin’s answer, run as the owner', turn({ saidBy: 'U0ADMIN' })],
  ])('is nobody’s in %s', (_what, event) => {
    expect(cronJobOfTurn(event, card({ cronWork: J1 }))).toBeUndefined();
  });

  it('is its owner’s to go on with, in their own words: a question the job asked is answered there', () => {
    const said = turn({ saidBy: OWNER });
    expect(cronJobOfTurn(said, card({ cronWork: { ...J1, now: false } }))).toBe('j1');
    expect(cronJobOfTurn(said, card())).toBe('made-it');
    expect(cronJobOfTurn(said, card({ cronJob: { name: 'an old stamp has no id' } }))).toBeUndefined();
    expect(cronJobOfTurn(said, undefined)).toBeUndefined();
  });

  it('stays what it was when a compaction parks the turn and replays it', () => {
    const replay = turn({ routeContext: { hostTurn: true, compactRedispatch: true, cronJobId: 'j1' } });
    expect(cronJobOfTurn(replay, card())).toBe('j1');
  });
});

describe('what a card remembers of it', () => {
  const left = (event: Turn, cronWork: Card['cronWork'] = J1) => {
    const c = card({ cronWork });
    noteCronWork(event, c);
    return c.cronWork;
  };

  it('the last fire’s job, until someone else’s instruction is what the card works on', () => {
    expect(left(fire('j2'))).toEqual({ job: 'j2', now: true });
    expect(left(turn({ saidBy: OWNER }))).toEqual(J1);
    expect(left(host(GOAL), { ...J1, now: false })).toEqual(J1);
    // A host turn is not the job's work, but the goal after it is still the job's.
    expect(left(host({ hostTurn: true }))).toEqual({ ...J1, now: false });
    expect(left(turn())).toBeUndefined();
    expect(left(turn({ user: 'U0OTHER', saidBy: 'U0OTHER' }))).toBeUndefined();
    expect(left(host({ goalContinuation: true }))).toBeUndefined();
  });

  it('nothing on a card where no job’s work goes on', () => {
    const c = card();
    noteCronWork(host({ hostTurn: true }), c);
    expect(c.cronWork).toBeUndefined();
    noteCronWork(turn({ saidBy: OWNER }), c);
    expect(c.cronWork).toEqual({ job: 'made-it', now: true });
  });
});

describe('what the job may do', () => {
  beforeEach(() => {
    stop.of = undefined;
  });
  const job = (over: Partial<CronJob> = {}): CronJob =>
    ({ id: 'j1', name: 'report', owner: OWNER, channel: 'C0WORK', threadTs: null, ...over }) as CronJob;
  const of = (jobs: CronJob[], id = 'j1', speaker: string | undefined = OWNER) => jobOutputOf(id, speaker, () => jobs);

  it('is what is declared on that one job now, for its owner', () => {
    const jobs = [job({ outputChannels: ['C0A'] }), job({ id: 'j2', name: 'other', outputChannels: ['C0B'] })];
    expect(of(jobs)).toEqual({ job: 'report', owner: OWNER, channels: ['C0A'] });
    expect(of([job()])).toEqual({ job: 'report', owner: OWNER, channels: [] });
    expect(of(jobs, 'gone')).toBeUndefined();
    expect(of(jobs, 'j1', 'U0OTHER')).toBeUndefined();
    expect(jobOutputOf('j1', undefined, () => jobs)).toBeUndefined();
  });

  it('is nothing once its project stops it', () => {
    stop.of = 'waits for the project’s owner';
    expect(of([job({ projectId: 'p1', outputChannels: ['C0A'] })])).toBeUndefined();
  });

  it('a jobs file that cannot be read gives none, and stops no turn', () => {
    const unreadable = () => {
      throw new Error('no');
    };
    expect(jobOutputOf('j1', OWNER, unreadable)).toBeUndefined();
  });
});
