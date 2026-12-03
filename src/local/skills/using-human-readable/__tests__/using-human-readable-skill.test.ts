/**
 * using-human-readable SKILL.md contract: when it fires, that the gate it names is the checker it ships, and that
 * the checks it lists are the checks the checker runs.
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
// @ts-expect-error — plain ESM script shipped with the skill, no type declarations
import * as checker from '../scripts/check-first-screen.mjs';

const {
  CHECK_IDS,
  MAX_BIG,
  MAX_EXEC_LETTERS,
  MAX_PAGE_LETTERS,
  MAX_RECORD_SHOWN_LETTERS,
  MAX_TABLE_ROWS,
  MIN_BIG,
  MIN_MARKS,
} = checker;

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

  it('ships the checker and the fixtures its gate step names', () => {
    expect(md()).toContain('skills/using-human-readable/scripts/check-first-screen.mjs');
    expect(md()).toContain('--selftest');
    for (const f of ['scripts/check-first-screen.mjs', 'scripts/fixtures/pass.html'])
      expect(existsSync(resolve(ROOT, f)), f).toBe(true);
  });

  it('states the limits the checker enforces', () => {
    const body = md();
    expect(body).toContain(`at most ${MAX_EXEC_LETTERS} letters`);
    expect(body).toContain(`no table of ${MAX_TABLE_ROWS + 1} or more rows`);
    expect(body).toContain(`No table over ${MAX_TABLE_ROWS} rows`);
    expect(body).toContain(`is at most ${MAX_PAGE_LETTERS}`);
    expect(body).toContain(`at most ${MAX_RECORD_SHOWN_LETTERS} letters before a click`);
    expect(body).toContain(`${MIN_BIG} to ${MAX_BIG} \`data-hr="big"\``);
    expect(body).toContain(`at least ${MIN_MARKS} marks`);
    expect(CHECK_IDS).toHaveLength(23);
    // the checks a reader cannot guess from their wording are named by id
    for (const id of ['parse', 'record', 'self-contained', 'mono']) expect(body).toContain(`(\`${id}\`)`);
  });

  it('names every first-screen mark the checker requires', () => {
    for (const kind of ['band', 'headline', 'big', 'mark', 'ask']) expect(md()).toContain(`data-hr="${kind}"`);
  });

  it('makes the first-screen read by a fresh agent a required step', () => {
    const body = md();
    expect(body).toMatch(/All three steps are required/);
    expect(body).toMatch(/fresh agent/);
    expect(body).toMatch(/what is the state, what is the conclusion, and what must the reader do/);
  });

  it('does not claim the older report skills pass this gate', () => {
    expect(md()).toContain('do not pass it yet');
  });

  it('names no channel, host or tracker: the only #names are its own anchor and the example reference', () => {
    const hashNames = md().match(/#[a-z][\w.-]*/gi) ?? [];
    expect(hashNames.filter((name) => name !== '#exec')).toEqual([]);
  });
});
