/** human-readable-document: a special case of using-human-readable. Its rules are asserted here and nowhere else. */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const md = readFileSync(resolve(__dirname, '..', 'SKILL.md'), 'utf-8');

describe('human-readable-document SKILL.md', () => {
  it('is a special case of the page contract and carries its own check', () => {
    expect(md).toMatch(/^name: human-readable-document$/m);
    expect(md).toContain('One special case of `zworkflow:using-human-readable`');
    expect(md).toContain('\n## Check\n');
  });

  it('keeps the order, with nothing to press', () => {
    for (const rule of [
      '**PDF or print.**',
      '**Document**',
      'no view switch and no listen button',
      'the record prints opened, still last',
    ])
      expect(md).toContain(rule);
  });
});
