/**
 * using-human-readable SKILL.md: that it ships, when it fires, and that it is a page contract a reader applies by
 * looking at the page. The skill ships no script.
 */
import { existsSync, readFileSync } from 'node:fs';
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

  it('covers documents, PDFs and chat replies: the same order, only the folding and the look change', () => {
    const description = frontmatter().match(/^description: "(.*)"$/m)?.[1] ?? '';
    for (const word of ['document', 'PDF', '문서']) expect(description).toContain(word);
    const media = body().split('## Other media')[1]?.split('\n## ')[0] ?? '';
    for (const medium of ['**PDF or print.**', '**Document**', '**Chat reply or message.**'])
      expect(media).toContain(medium);
    expect(body().indexOf('## Look')).toBeLessThan(body().indexOf('## Other media'));
    expect(body().indexOf('## Other media')).toBeLessThan(body().indexOf('## Before publishing'));
  });

  it('is written for one of three readers, and opens on Z', () => {
    const reader = body().split('## The reader')[1]?.split('\n## ')[0] ?? '';
    for (const label of ['「Z」', '「너(아마도)」', '「뉴비」']) expect(reader).toContain(label);
    expect(reader).toMatch(/opens on 「Z」/);
    expect(reader).toMatch(/hides, it does not protect/);
    expect(body().indexOf('## The reader')).toBeLessThan(body().indexOf('## The shape'));
  });

  it('opens with one conclusion, asks with a date and a cost, and a map that is drawn', () => {
    const shape = body().split('## The shape')[1]?.split('\n## ')[0] ?? '';
    for (const part of ['**the headline**', '**the ask**', '**a listen button**']) expect(shape).toContain(part);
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
    expect(shape).toMatch(/add up to the numbers in the 「Z」 headline/);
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

  it('speaks only when pressed, with a voice on the device, and shows the words too', () => {
    const listen = body().split('## The listen button')[1]?.split('\n## ')[0] ?? '';
    expect(listen).toMatch(/Never play by itself/);
    expect(listen).toContain('only a voice with `localService` true');
    expect(listen).toContain('About 40 seconds at most');
    expect(listen).toMatch(/caption/);
  });

  it('ships no script: a reader decides whether the page is readable', () => {
    expect(existsSync(resolve(ROOT, 'scripts'))).toBe(false);
    expect(body()).toContain('No script decides');
  });
});
