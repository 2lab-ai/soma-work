/** human-readable-incident: a special case of using-human-readable. Its rules are asserted here and nowhere else. */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const md = readFileSync(resolve(__dirname, '..', 'SKILL.md'), 'utf-8');

describe('human-readable-incident SKILL.md', () => {
  it('is a special case of the page contract and carries its own check', () => {
    expect(md).toMatch(/^name: human-readable-incident$/m);
    expect(md).toContain('One special case of `zworkflow:using-human-readable`');
    expect(md).toContain('\n## Check\n');
  });

  it('draws every known cause and marks what is not confirmed', () => {
    for (const rule of [
      'at least two steps of its cause are known',
      'Draw every cause that led there',
      'is dashed and says "not confirmed"',
    ])
      expect(md).toContain(rule);
  });
});
