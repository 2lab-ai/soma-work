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
