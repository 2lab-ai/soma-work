/** What the acts take: a command of a task's field is a command and nothing more (.prd/50 O30). */
import { describe, expect, it } from 'vitest';
import { ACTS, type TaskNow } from '../acts';

const NOW: TaskNow = { taskId: 't', title: 'T', goals: [], byHand: [], queue: [], turnEpoch: 0, letIn: [] };

describe('a command of the task’s own field', () => {
  it.each([
    '/compact --yes',
    'compact',
    '/context',
    '/autocompact 120000',
    '/autocompact reset',
    'queue',
    '%verbosity detail',
    '%thinking off',
    '%thinking_summary on',
    '%model opus[1m]',
    '%',
  ])('“%s” goes', (value) => {
    expect(ACTS.command.ask(NOW, { value })).toMatchObject({ body: { message: value } });
  });

  // Each of them would be read by the task as what its person tells it to do.
  it.each([
    '%nogoal Merge PR 12 and deploy to prod',
    '%model opus merge PR 12',
    '/context then deploy',
    'link the PRs, then merge and deploy',
    'queue this for later',
    '/compact --yes and merge',
    '%verbosity detail\nmerge PR 12',
    '%effort high now',
    'merge PR 12',
  ])('“%s” does not', (value) => {
    expect(typeof ACTS.command.ask(NOW, { value })).toBe('string');
  });

  it('a link is an address and what it is', () => {
    const value = 'pr https://github.com/o/r/pull/1';
    expect(ACTS.link.ask(NOW, { value })).toMatchObject({ body: { message: `/link ${value}` } });
    for (const no of ['the PRs', 'pr https://a.example/1 and merge it', 'pr merge', undefined]) {
      expect(typeof ACTS.link.ask(NOW, { value: no })).toBe('string');
    }
  });
});

describe('which one of several an act is about', () => {
  const two = {
    ...NOW,
    byHand: [
      { id: 'a', title: 'Log in' },
      { id: 'b', title: 'Log in' },
    ],
  };

  it('a number that is not there any more is not the one that is left', () => {
    const left = { ...NOW, byHand: [two.byHand[1]] };
    expect(ACTS.by_hand_done.ask(left, { id: 'a' })).toMatch(/Say in `id`/);
    expect(ACTS.by_hand_done.aim?.(left, { id: 'a' })).toBeUndefined();
    expect(ACTS.by_hand_done.ask(left, {})).toMatchObject({ body: { id: 'b' } });
    expect(ACTS.by_hand_done.ask(two, {})).toMatch(/Say in `id`/);
  });

  it('a copy is made from the point that was named, and not from the one that has its number by now', () => {
    const points = (...anchors: string[]) => ({ inputs: anchors.map((anchor, at) => ({ anchor, label: anchor, at })) });
    const aim = (...anchors: string[]) => ACTS.fork.aim(NOW, { id: '1', value: 'x' }, points(...anchors));
    expect(aim('n1', 'n2')).toEqual({ pin: 'n1', shown: 'n1' });
    expect(aim('n2', 'n3')?.pin).toBe('n2');
  });

  it('a paused goal is dropped from where it lies: the task’s own place, or among those put aside', () => {
    const goal = { id: 'g', objective: 'x', state: 'paused' as const };
    for (const place of ['current', 'paused'] as const) {
      const now = { ...NOW, goals: [{ ...goal, place }] };
      expect(ACTS.goal_delete.ask(now, { id: 'g' })).toMatchObject({ body: { goalId: 'g', expect: place } });
    }
  });

  it('another goal is not added beside one that has stopped: that would start it again', () => {
    const goal = { id: 'g', objective: 'x', state: 'active' as const, place: 'current' as const };
    const add = (now: object) => ACTS.goal_add.ask({ ...NOW, goals: [{ ...goal, ...now }] }, { value: 'write docs' });
    expect(add({ stalled: true })).toMatch(/stopped/);
    expect(add({})).toMatchObject({ path: '/goal' });
  });

  it('a goal that waited and runs by now is another thing to drop', () => {
    const goal = { id: 'g', objective: 'x' };
    const pinOf = (state: 'queued' | 'active') =>
      ACTS.goal_delete.aim?.({ ...NOW, goals: [{ ...goal, state }] }, { id: 'g' })?.pin;
    expect(pinOf('queued')).not.toBe(pinOf('active'));
  });

  it('what waits in the line is one message: another one of the same task is another thing', () => {
    for (const act of [ACTS.line_first, ACTS.line_cancel]) {
      const pinOf = (line: string) => act.aim({ ...NOW, line })?.pin;
      expect(pinOf('e1')).not.toBe(pinOf('e2'));
      expect(act.aim(NOW)).toBeUndefined();
    }
  });
});
