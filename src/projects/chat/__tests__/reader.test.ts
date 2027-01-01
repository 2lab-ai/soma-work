/** What counts as an answer of the second reading: all of it in the shape that was asked for, or none of it. */
import { describe, expect, it } from 'vitest';
import { dated, decisionsOf, type Operation, Readings, readerText } from '../reader';

const merge = (id: string, over: Partial<Operation> = {}): Operation => ({
  id,
  kind: 'merge',
  task: '“Fix” (#task=a)',
  what: 'https://github.com/example/shop/pull/12',
  ...over,
});
const SAID = { message: ['merge it', 'thanks'], earlier: [], open: [] };
const yes = { why: 'they say so', yes: true, says: [1], if: null };

describe('the answer', () => {
  it('is one decision for each operation', () => {
    const no = { why: 'not that one', yes: false, says: [], if: null };
    const text = JSON.stringify({ 1: { ...yes, says: [2, 1, 2], if: 'tests pass' }, 2: no });
    const found = [
      { why: 'they say so', yes: true, says: [0, 1], onlyIf: 'tests pass' },
      { why: 'not that one', yes: false, says: [] },
    ];
    expect(decisionsOf(text, 2, 2)).toEqual(found);
    // Some models put it into a block; nothing else may stand beside it.
    expect(decisionsOf(`\`\`\`json\n${text}\n\`\`\``, 2, 2)).toEqual(found);
    expect(() => decisionsOf(`No, but for example:\n\`\`\`json\n${text}\n\`\`\``, 2, 2)).toThrow();
  });

  it.each([
    ['nothing', ''],
    ['a list', JSON.stringify([yes])],
    ['one too few', JSON.stringify({})],
    ['one too many', JSON.stringify({ 1: yes, 2: yes })],
    ['another number', JSON.stringify({ 2: yes })],
    ['a yes that is no boolean', JSON.stringify({ 1: { ...yes, yes: 'true' } })],
    ['a yes without its sentences', JSON.stringify({ 1: { ...yes, says: [] } })],
    ['a yes by a sentence that is not there', JSON.stringify({ 1: { ...yes, says: [3] } })],
    ['a yes that does not say whether there is a condition', JSON.stringify({ 1: { ...yes, if: undefined } })],
    ['a condition by another name', JSON.stringify({ 1: { ...yes, condition: 'tests pass' } })],
    ['an empty condition', JSON.stringify({ 1: { ...yes, if: ' ' } })],
    ['a no without its why', JSON.stringify({ 1: { why: [], yes: false } })],
    ['a no with an empty why', JSON.stringify({ 1: { why: '', yes: false } })],
  ])('%s is no answer', (_what, text) => {
    expect(() => decisionsOf(text, 1, 2)).toThrow();
  });
});

describe('what is asked', () => {
  it('says how many of the sentences were there before a thing came up, and not when that was', () => {
    const [early, late, unknown] = dated(
      [merge('a', { at: 1 }), merge('b', { at: 5 }), merge('c')],
      [{ at: 3 }, { at: 5 }],
    );
    expect([early.cameAfter, late.cameAfter, unknown.cameAfter]).toEqual([undefined, 1, undefined]);
    const [shown] = Object.values(JSON.parse(readerText(SAID, [late])).operations);
    expect(shown).toMatchObject({ cameAfter: 1 });
    expect(shown).not.toHaveProperty('at');
  });

  it('a reading that ends after more was written says nothing of the longer words', async () => {
    const answers: ((text: string) => void)[] = [];
    const readings = new Readings(
      () => new Promise((resolve) => answers.push((text) => resolve({ end: 'done', text } as never))),
    );
    const no = { why: 'they took it back', yes: false };
    const first = readings.of(SAID, [merge('a 12')]);
    const second = readings.of({ ...SAID, message: [...SAID.message, 'no, do not'] }, [merge('a 12')]);
    answers[1](JSON.stringify({ 1: no }));
    expect(await second).toMatchObject([{ yes: false }]);
    answers[0](JSON.stringify({ 1: yes }));
    expect(await first).toMatchObject([{ yes: true }]);
    const again = await readings.of({ ...SAID, message: [...SAID.message, 'no, do not'] }, [merge('a 12')]);
    expect(again).toMatchObject([{ yes: false }]);
    expect(answers).toHaveLength(2);
  });

  it('is each operation once, by the host’s number', async () => {
    const asked: string[] = [];
    const readings = new Readings(async ({ text }) => {
      asked.push(text);
      const count = Object.keys(JSON.parse(text).operations).length;
      const all = Array.from({ length: count }, (_, at) => [at + 1, yes]);
      return { end: 'done', text: JSON.stringify(Object.fromEntries(all)) };
    });
    await readings.of(SAID, [merge('a 12'), merge('b 12')]);
    await readings.of(SAID, [merge('a 12')]);
    await readings.of(SAID, [merge('a 12 after 11', { onceMerged: ['x'] }), merge('b 12')]);
    expect(asked.map((text) => Object.values(JSON.parse(text).operations))).toEqual([
      [expect.objectContaining({ kind: 'merge' }), expect.objectContaining({ kind: 'merge' })],
      [expect.objectContaining({ onceMerged: ['x'] })],
    ]);
    // The number means nothing to the reader; the sentences have theirs.
    const text = readerText(SAID, [merge('a 12')]);
    expect(text).not.toContain('a 12');
    expect(JSON.parse(text).message).toEqual({ 1: 'merge it', 2: 'thanks' });
  });
});
