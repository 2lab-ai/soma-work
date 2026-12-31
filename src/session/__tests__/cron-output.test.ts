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
const NOT_NOW = { ...J1, now: false };
const goal = (over: object = {}) =>
  ({ goalId: 'g1', objective: 'o', signedBy: OWNER, ...over }) as unknown as Card['goal'];
const card = (over: object = {}): Card => ({
  ownerId: OWNER,
  cronJob: { id: 'made-it', name: 'report' },
  goal: goal(),
  ...over,
});
const turn = (over: object = {}): Turn => ({ user: OWNER, ...over }) as Turn;
const host = (routeContext: object, over: object = {}): Turn => turn({ synthetic: true, routeContext, ...over });
const fire = (jobId?: string): Turn =>
  host({ cronFire: true }, jobId ? { skipDispatch: true, cron: { jobId, jobName: 'n' } } : {});
const GOES_ON = host({ goalContinuation: true });
const OPENS = turn({ routeContext: { verbatimPrompt: true, goalOpeningId: 'g1' } });

describe('whose work a turn does', () => {
  it('a fire does its own job’s, whatever card it lands in', () => {
    expect(cronJobOfTurn(fire('j1'), undefined)).toBe('j1');
    expect(cronJobOfTurn(fire('j2'), card({ cronWork: J1 }))).toBe('j2');
  });

  it('a host’s run that looks like a fire and has no job does none', () => {
    expect(cronJobOfTurn(fire(), card({ cronWork: J1 }))).toBeUndefined();
  });

  it.each([
    ['the goal’s next turn', GOES_ON, true],
    ['the opening of the goal', OPENS, true],
    // What was cut goes on with what it was asked: after a mail's turn, that is the mail.
    ['the turn a restart cut', host({ autoResume: true }), false],
    ['the turn a compaction cut', host({ hostTurn: true, cardWake: 'turn' }), false],
  ])('goes on in %s', (_what, event, afterAnother) => {
    expect(cronJobOfTurn(event, card({ cronWork: J1 }))).toBe('j1');
    expect(cronJobOfTurn(event, card({ cronWork: NOT_NOW }))).toBe(afterAnother ? 'j1' : undefined);
    // Someone else's goal or hand-off in the same card.
    expect(cronJobOfTurn({ ...event, user: 'U0OTHER' }, card({ cronWork: J1 }))).toBeUndefined();
  });

  it('goes on when its lane or its hand-off is through, if the job’s own turn is what left the card waiting', () => {
    const wake = host({ hostTurn: true, cardWake: 'work' });
    expect(cronJobOfTurn(wake, card({ cronWork: J1 }))).toBe('j1');
    expect(cronJobOfTurn(wake, card({ cronWork: { ...NOT_NOW, left: true } }))).toBe('j1');
    expect(cronJobOfTurn(wake, card({ cronWork: NOT_NOW }))).toBeUndefined();
  });

  it('not in the turns of a goal somebody else worded, or nobody known, nor in the opening of another goal', () => {
    for (const event of [GOES_ON, OPENS]) {
      for (const signedBy of [undefined, 'U0OTHER']) {
        expect(cronJobOfTurn(event, card({ cronWork: J1, goal: goal({ signedBy }) }))).toBeUndefined();
      }
      expect(cronJobOfTurn(event, card({ cronWork: J1, goal: undefined }))).toBeUndefined();
    }
    expect(cronJobOfTurn(OPENS, card({ cronWork: J1, goal: goal({ goalId: 'g2' }) }))).toBeUndefined();
  });

  it.each([
    ['a mail, a pr-watch message, an epic’s wake', host({ hostTurn: true })],
    ['a send nobody signed, run as the owner', turn()],
    ['another person’s words', turn({ user: 'U0OTHER', saidBy: 'U0OTHER' })],
    ['an admin’s answer, run as the owner', turn({ saidBy: 'U0ADMIN' })],
  ])('is nobody’s in %s', (_what, event) => {
    expect(cronJobOfTurn(event, card({ cronWork: J1 }))).toBeUndefined();
  });

  it('is its owner’s to go on with, in their own words: a question the job asked is answered there', () => {
    const said = turn({ saidBy: OWNER });
    expect(cronJobOfTurn(said, card({ cronWork: NOT_NOW }))).toBe('j1');
    expect(cronJobOfTurn(said, card())).toBe('made-it');
    expect(cronJobOfTurn(said, card({ cronJob: { name: 'an old stamp has no id' } }))).toBeUndefined();
    expect(cronJobOfTurn(said, card({ cronJob: undefined }))).toBeUndefined();
    expect(cronJobOfTurn(said, undefined)).toBeUndefined();
  });

  it('stays what it was when a compaction parks the turn and replays it', () => {
    const replay = turn({ routeContext: { hostTurn: true, compactRedispatch: true, cronJobId: 'j1' } });
    expect(cronJobOfTurn(replay, card())).toBe('j1');
  });
});

describe('what a card remembers of it', () => {
  const left = (event: Turn, cronWork: Card['cronWork'] = J1, waiting = false) => {
    const c = card({ cronWork });
    noteCronWork(event, c, waiting);
    return c.cronWork;
  };

  it('the last fire’s job, and whether the last turn did its work; nobody else’s turn ends it', () => {
    expect(left(fire('j2'))).toEqual({ job: 'j2', now: true });
    expect(left(turn({ saidBy: OWNER }))).toEqual(J1);
    expect(left(GOES_ON, NOT_NOW)).toEqual(J1);
    for (const other of [host({ hostTurn: true }), turn(), turn({ user: 'U0OTHER', saidBy: 'U0OTHER' })]) {
      expect(left(other)).toEqual(NOT_NOW);
    }
  });

  it('that the job’s own turn left it waiting, over a host’s turn in between but not over a person’s', () => {
    const news = host({ hostTurn: true });
    const waits = { ...NOT_NOW, left: true as const };
    expect(left(news, J1, true)).toEqual(waits);
    expect(left(news, waits, true)).toEqual(waits);
    // The wait is over, or it was never the job's.
    expect(left(news, waits, false)).toEqual(NOT_NOW);
    expect(left(news, NOT_NOW, true)).toEqual(NOT_NOW);
    expect(left(turn(), J1, true)).toEqual(NOT_NOW);
  });

  it('nothing on a card where no job’s work goes on', () => {
    const c = card({ cronJob: undefined });
    for (const event of [host({ hostTurn: true }), turn({ saidBy: OWNER }), GOES_ON]) {
      noteCronWork(event, c, true);
      expect(c.cronWork).toBeUndefined();
    }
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
    expect(of(jobs)).toEqual({ id: 'j1', job: 'report', owner: OWNER, channels: ['C0A'] });
    expect(of([job()])).toEqual({ id: 'j1', job: 'report', owner: OWNER, channels: [] });
    expect(of(jobs, 'gone')).toBeUndefined();
    expect(of(jobs, 'j1', 'U0OTHER')).toBeUndefined();
    expect(jobOutputOf('j1', undefined, () => jobs)).toBeUndefined();
  });

  it('is nothing while someone else’s words are what the job says', () => {
    expect(of([job({ editedByOther: true, outputChannels: ['C0A'] })])).toBeUndefined();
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
