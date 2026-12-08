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

  it('ships no script: a reader decides whether the page is readable', () => {
    expect(existsSync(resolve(ROOT, 'scripts'))).toBe(false);
    expect(body()).toContain('No script decides');
  });
});
