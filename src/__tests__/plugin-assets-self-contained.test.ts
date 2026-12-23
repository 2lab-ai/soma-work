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

/** The text after the frontmatter: what the agent or command is told. */
function bodyOf(file: string): string {
  return fs
    .readFileSync(file, 'utf8')
    .replace(/^---\n[\s\S]*?\n---\n/, '')
    .trim();
}

describe('zworkflow assets are self-contained', () => {
  it.each(['agents', 'commands', 'skills'])('no Markdown under src/local/%s contains "@include("', (dir) => {
    const files = markdownUnder(path.join(pluginRoot, dir));
    expect(files.length).toBeGreaterThan(0);
    const offenders = files.filter((file) => fs.readFileSync(file, 'utf8').includes('@include('));
    expect(offenders.map((file) => path.relative(pluginRoot, file))).toEqual([]);
  });

  // The smallest whole file is about 450 characters; what a file kept around its old `@include(...)` line was under 100.
  it.each(['agents', 'commands'])('every file under src/local/%s has a body of its own', (dir) => {
    const files = markdownUnder(path.join(pluginRoot, dir));
    const short = files
      .map((file) => ({ file: path.relative(pluginRoot, file), length: bodyOf(file).length }))
      .filter(({ length }) => length < 300);
    expect(short).toEqual([]);
  });

  // The files whose instructions used to sit behind an include: each says the thing its caller needs from it.
  it.each([
    ['agents/reviewer', '### Verdict: [REJECT | CONCERNS | ACCEPTABLE | EXCELLENT | GAP_DETECTED]'],
    ['agents/oracle', '**Bottom line**'],
    ['agents/explore', '`file:line`'],
    ['agents/librarian', 'permalink'],
    ['commands/explore', 'subagent_type: "zworkflow:explore"'],
    ['commands/librarian', 'subagent_type: "zworkflow:librarian"'],
    ['commands/oracle', 'subagent_type: "zworkflow:astra-zhuge"'],
    ['commands/oracle-reviewer', 'subagent_type: "zworkflow:astra-zhuge"'],
  ])('%s holds its own instructions', (file, needle) => {
    const body = bodyOf(path.join(pluginRoot, `${file}.md`));
    expect(body).toContain(needle);
    if (file.startsWith('commands/')) expect(body).toContain('$ARGUMENTS');
  });
});
