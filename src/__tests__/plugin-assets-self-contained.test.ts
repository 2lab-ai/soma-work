/**
 * Every agent, command and skill of the zworkflow plugin carries its own text.
 *
 * Claude Code passes `@include(...)` in an agent or command file through as plain text: nothing expands it, so an agent
 * whose instructions sat behind that line ran without them. The text belongs in the file itself. Only Markdown is
 * checked: the ui-ux skill's Laravel data names Blade's own `@include(` directive.
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const pluginRoot = path.resolve(__dirname, '..', 'local');

function markdownUnder(dir: string): string[] {
  return fs
    .readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.md'))
    .map((entry) => path.join(entry.parentPath, entry.name));
}

describe('zworkflow assets are self-contained', () => {
  it.each(['agents', 'commands', 'skills'])('no Markdown under src/local/%s contains "@include("', (dir) => {
    const files = markdownUnder(path.join(pluginRoot, dir));
    expect(files.length).toBeGreaterThan(0);
    const offenders = files.filter((file) => fs.readFileSync(file, 'utf8').includes('@include('));
    expect(offenders.map((file) => path.relative(pluginRoot, file))).toEqual([]);
  });

  it.each([
    ['reviewer', '### Verdict: [REJECT | CONCERNS | ACCEPTABLE | EXCELLENT | GAP_DETECTED]'],
    ['oracle', '**Bottom line**'],
    ['explore', '`file:line`'],
    ['librarian', 'permalink'],
  ])('agent %s holds its own instructions', (agent, needle) => {
    expect(fs.readFileSync(path.join(pluginRoot, 'agents', `${agent}.md`), 'utf8')).toContain(needle);
  });
});
