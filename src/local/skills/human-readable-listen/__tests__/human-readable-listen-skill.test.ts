/** human-readable-listen: a special case of using-human-readable. Its rules are asserted here and nowhere else. */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const md = readFileSync(resolve(__dirname, '..', 'SKILL.md'), 'utf-8');

describe('human-readable-listen SKILL.md', () => {
  it('is a special case of the page contract and carries its own check', () => {
    expect(md).toMatch(/^name: human-readable-listen$/m);
    expect(md).toContain('One special case of `zworkflow:using-human-readable`');
    expect(md).toContain('\n## Check\n');
  });

  it('speaks only when pressed, briefly, and shows the words too', () => {
    for (const rule of ['Never play by itself', 'About 40 seconds at most', 'The words show as a caption'])
      expect(md).toContain(rule);
  });

  it('keeps the text on the device', () => {
    for (const rule of ['only a voice with `localService` true']) expect(md).toContain(rule);
  });
});
