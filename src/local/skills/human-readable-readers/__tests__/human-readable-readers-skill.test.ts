/** human-readable-readers: a special case of using-human-readable. Its rules are asserted here and nowhere else. */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const md = readFileSync(resolve(__dirname, '..', 'SKILL.md'), 'utf-8');

describe('human-readable-readers SKILL.md', () => {
  it('is a special case of the page contract and carries its own check', () => {
    expect(md).toMatch(/^name: human-readable-readers$/m);
    expect(md).toContain('One special case of `zworkflow:using-human-readable`');
    expect(md).toContain('\n## Check\n');
  });

  it('has three readers and opens on the first', () => {
    for (const rule of [
      '| 「Z」 / 「Z」, the default |',
      '| 「너(아마도)」 / 「You (probably)」 |',
      '| 「뉴비」 / 「Newbie」 |',
      'opens on the default reader',
      'If the request names one reader, build only the view in their row',
    ])
      expect(md).toContain(rule);
  });

  it('names a reader in the table only, so a rename is one edit', () => {
    const outside = md
      .split('\n')
      .filter((line) => !line.startsWith('|'))
      .join('\n');
    for (const name of ['「Z」', '너(아마도)', '뉴비', 'You (probably)', 'Newbie'])
      expect(outside, name).not.toContain(name);
  });

  it('does not pass the switch off as protection', () => {
    for (const rule of ['The switch hides, it does not protect', 'build a separate page that holds only their view'])
      expect(md).toContain(rule);
  });
});
