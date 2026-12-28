/**
 * using-human-readable SKILL.md: that it ships, when it fires, and that it is a page contract a reader applies by
 * looking at the page. The skill ships no script.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = resolve(__dirname, '..');
const SKILL_MD = resolve(ROOT, 'SKILL.md');
const md = () => readFileSync(SKILL_MD, 'utf-8');
const frontmatter = () => md().match(/^---\n([\s\S]*?)\n---/)?.[1] ?? '';
const body = () => md().replace(/^---\n[\s\S]*?\n---\n/, '');

describe('using-human-readable SKILL.md', () => {
  it('ships as SKILL.md with frontmatter', () => {
    expect(existsSync(SKILL_MD)).toBe(true);
    expect(frontmatter()).not.toBe('');
  });

  it('is named using-human-readable and fires on a human-readable page, in English and Korean', () => {
    const fm = frontmatter();
    expect(fm).toMatch(/^name: using-human-readable$/m);
    const description = fm.match(/^description: "(.*)"$/m)?.[1] ?? '';
    expect(description.startsWith('Use when ')).toBe(true);
    expect(description).toContain('human-readable report');
    expect(description).toContain('사람이 읽을 수 있게');
    expect(description.length).toBeLessThanOrEqual(400);
  });

  it('fires on documents and PDFs too, and keeps a chat reply out', () => {
    const description = frontmatter().match(/^description: "(.*)"$/m)?.[1] ?? '';
    for (const word of ['document', 'PDF', '문서']) expect(description).toContain(word);
    expect(body()).toContain('A chat reply or message is not a page');
  });

  it('names every special-case skill in its table, and every one it names exists', () => {
    const named = [...body().matchAll(/^\| .* \| `zworkflow:(human-readable-[a-z-]+)` \|$/gm)].map((m) => m[1]).sort();
    const shipped = readdirSync(resolve(ROOT, '..')).filter((name) => name.startsWith('human-readable-'));
    expect(named).toEqual(shipped.sort());
    expect(named.length).toBeGreaterThan(0);
  });

  it('holds only what is true for every page: a special case is changed in its own skill', () => {
    for (const special of ['「', '뉴비', 'localService', 'caption', 'not confirmed', 'Google Docs'])
      expect(body(), special).not.toContain(special);
  });

  it('loads the readers skill for a named reader who is not the owner', () => {
    expect(body()).toContain(
      '| The request does not say that only the owner reads it | `zworkflow:human-readable-readers` |',
    );
  });

  it('is written for one reader, the owner unless the request names another', () => {
    const reader = body().split('## The reader')[1]?.split('\n## ')[0] ?? '';
    expect(reader).toContain('Unless the request names someone else, the reader is the owner');
    expect(body().indexOf('## The reader')).toBeLessThan(body().indexOf('## The shape'));
  });

  it('opens with one conclusion, asks with a date and a cost, and a map that is drawn', () => {
    const shape = body().split('## The shape')[1]?.split('\n## ')[0] ?? '';
    for (const part of ['**the headline**', '**the ask**']) expect(shape).toContain(part);
    expect(shape).not.toContain('**the big numbers**');
    const ask = shape.split('\n').find((line) => line.includes('**the ask**')) ?? '';
    for (const rule of [
      'at most three rows',
      'by when, or "no date set"',
      'what happens if it is not done',
      'a link to the place to do it',
    ])
      expect(ask).toContain(rule);
    expect(shape).toMatch(/one tile per item/);
    expect(shape).toMatch(/First decide what counts as an item/);
    expect(shape).toMatch(/add up to the numbers in the headline/);
    for (const part of ['**The map', '**The record at the bottom, folded.**']) expect(shape).toContain(part);
    expect(shape.indexOf('**The map')).toBeLessThan(shape.indexOf('**The record at the bottom, folded.**'));
  });

  it('allows one accent colour, only where the reader must look, and never colour alone', () => {
    const look = body().split('## Look')[1]?.split('\n## ')[0] ?? '';
    expect(look).toContain('**One accent colour**');
    expect(look).toContain('marks only what is stuck or waits for this reader');
    expect(look).toContain('Not for links, headings, decoration or a second meaning');
    expect(look).toMatch(/never by colour alone/);
    expect(body()).not.toMatch(/no chromatic accent/);
  });

  it('ships no script: a reader decides whether the page is readable', () => {
    expect(existsSync(resolve(ROOT, 'scripts'))).toBe(false);
    expect(body()).toContain('No script decides');
  });
});
