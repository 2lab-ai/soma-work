/**
 * using-human-readable SKILL.md contract: when it fires, that the gate it describes is the checker it ships
 * (rendered measurement, three outcomes, two stages), and what the earlier source-reading gate said is gone.
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
// @ts-expect-error — plain ESM script shipped with the skill, no type declarations
import * as checker from '../scripts/check-page.mjs';

const { MAX_TABLE_ROWS, MIN_FONT_PX, RULE_IDS, VIEWPORTS } = checker;
const ROOT = resolve(__dirname, '..');
const md = () => readFileSync(resolve(ROOT, 'SKILL.md'), 'utf-8');
const frontmatter = () => md().match(/^---\n([\s\S]*?)\n---/)?.[1] ?? '';

describe('using-human-readable SKILL.md', () => {
  it('is named using-human-readable and fires on a human-readable page, in English and Korean', () => {
    const fm = frontmatter();
    expect(fm).toMatch(/^name: using-human-readable$/m);
    const description = fm.match(/^description: "(.*)"$/m)?.[1] ?? '';
    expect(description.startsWith('Use when ')).toBe(true);
    expect(description).toContain('human-readable report');
    expect(description).toContain('사람이 읽을 수 있게');
    expect(description.length).toBeLessThanOrEqual(400);
  });

  it('ships the checker and the fixtures its gate names, and no source-reading checker', () => {
    expect(md()).toContain('skills/using-human-readable/scripts/check-page.mjs');
    expect(md()).toContain('--selftest');
    for (const f of [
      'scripts/check-page.mjs',
      'scripts/fixtures/pass.html',
      'scripts/fixtures/pass.script-filled.html',
    ])
      expect(existsSync(resolve(ROOT, f)), f).toBe(true);
    for (const f of ['scripts/check-first-screen.mjs', 'scripts/named-references.mjs'])
      expect(existsSync(resolve(ROOT, f)), f).toBe(false);
  });

  it('names every rule the checker can fail, and its limits', () => {
    const body = md();
    expect(RULE_IDS).toHaveLength(20);
    for (const id of RULE_IDS) expect(body, id).toContain(`\`${id}\``);
    for (const v of VIEWPORTS) expect(body).toContain(`${v.width}×${v.height}`);
    expect(body).toContain(`at least ${MIN_FONT_PX}px`);
    expect(body).toContain(`no table of ${MAX_TABLE_ROWS + 1} or more rows`);
    expect(body).toContain(`No table over ${MAX_TABLE_ROWS} rows`);
  });

  it('explains the three outcomes and never calls a measured page a pass', () => {
    const body = md();
    for (const word of ['MEASURED', 'FAIL', 'NOT_VERIFIED']) expect(body).toContain(`**\`${word} `);
    expect(body).not.toMatch(/\bPASS\b/);
    expect(body).toMatch(/exit 0/);
    expect(body).toMatch(/exit 1/);
    expect(body).toMatch(/exit 2/);
  });

  it('says the page loads nothing from outside, and where Playwright is looked for', () => {
    const body = md();
    expect(body).not.toMatch(/may load from outside/);
    expect(body).not.toMatch(/as written/);
    expect(body).toMatch(/fonts are inline or a system stack/);
    expect(body).toContain('$CLAUDE_PLUGIN_ROOT/node_modules/playwright');
    expect(body).toMatch(/never downloaded during a check/);
  });

  it('requires the reader stage: a key written first, a fresh agent on the two captures, a verdict bound to the file', () => {
    const body = md();
    expect(body).toMatch(/Both are required/);
    expect(body).toMatch(/Write `key\.json` from those facts, before any page exists/);
    expect(body).toMatch(/fresh agent/);
    expect(body).toContain('first-screen-1440x900.png');
    expect(body).toContain('first-screen-390x844.png');
    expect(body).toMatch(/what is the state, what is the conclusion, and what must the reader do/);
    expect(body).toContain('verdict.json');
    expect(body).toContain('file_sha256');
    expect(body).toContain('VERDICT_OK');
    expect(body).toMatch(/proxy test of first-look comprehension/);
    expect(body).toMatch(/does not measure what a person understands/);
  });

  it('does not claim the older report skills pass this gate', () => {
    expect(md()).toContain('do not pass it yet');
  });

  it('names no channel, host or tracker: the only #names are its own anchor and the example reference', () => {
    const hashNames = md().match(/#[a-z][\w.-]*/gi) ?? [];
    expect(hashNames.filter((name) => name !== '#exec')).toEqual([]);
  });
});
