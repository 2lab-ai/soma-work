/**
 * security-change-note SKILL.md contract: when it fires, that the builder makes every word people read, that the
 * note is one HTML and no PNG, and that hosts, channels and accounts come from the caller.
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = resolve(__dirname, '..');
const md = () => readFileSync(resolve(ROOT, 'SKILL.md'), 'utf-8');
const frontmatter = () => md().match(/^---\n([\s\S]*?)\n---/)?.[1] ?? '';
// "<name> channel" where <name> is not a generic word: a fixed destination written into the skill.
const GENERIC_BEFORE_CHANNEL = new Set([
  'the',
  'a',
  'an',
  'one',
  'that',
  'this',
  'each',
  'any',
  'its',
  'same',
  'host,',
]);
const namedChannels = (text: string) =>
  [...text.matchAll(/(\S+) channel\b/gi)]
    .filter((m) => !GENERIC_BEFORE_CHANNEL.has(m[1].toLowerCase()))
    .map((m) => `${m[1]} channel`);

describe('security-change-note SKILL.md', () => {
  it('is named security-change-note and fires on a security change note, in English and Korean', () => {
    const fm = frontmatter();
    expect(fm).toMatch(/^name: security-change-note$/m);
    const description = fm.match(/^description: "(.*)"$/m)?.[1] ?? '';
    expect(description.startsWith('Use when ')).toBe(true);
    expect(description).toContain('security change note');
    expect(description).toContain('보안 변경점');
    expect(description.length).toBeLessThanOrEqual(400);
  });

  it('ships its builder, plain-words check and template', () => {
    for (const f of ['scripts/build.mjs', 'scripts/plain.mjs', 'template.html'])
      expect(existsSync(resolve(ROOT, f)), f).toBe(true);
  });

  it('posts the builder texts verbatim and never hand-writes or edits them', () => {
    const body = md();
    expect(body).toContain('skills/security-change-note/scripts/build.mjs');
    expect(body).toMatch(/verbatim/);
    expect(body).toMatch(/never hand-write/i);
  });

  it('one HTML, no PNG (one visual, one artifact)', () => {
    const body = md();
    expect(body).toContain('No PNG');
    expect(body).not.toContain('send_media');
    expect(body).not.toMatch(/--output\s+\S+\.png/);
  });

  it('names the report standard it follows: summary picture first, plain words, record folded', () => {
    const body = md();
    expect(body).toMatch(/summary picture/i);
    expect(body).toMatch(/plain words/i);
    expect(body).toContain('data-raw');
  });

  it('takes the channel, language and time zone from the caller and writes no host, channel or account into the skill', () => {
    const body = md();
    expect(body).toMatch(/caller/);
    // no channel is named: the only #name in the skill is the report's own #exec anchor
    const hashNames = body.match(/#[a-z][\w.-]*/gi) ?? [];
    expect(hashNames.filter((name) => name !== '#exec')).toEqual([]);
    // nor by bare name ("<name> channel") or by Slack channel id
    expect(namedChannels(body)).toEqual([]);
    expect(body).not.toMatch(/\b[CG][0-9A-Z]{8,}\b/);
    expect(body).not.toMatch(/\/opt\/|\/tmp\/U[0-9A-Z]{6,}/);
  });

  it('the bare-channel check catches a named channel and passes the generic wording', () => {
    expect(namedChannels('Post it to the ops-alerts channel, then the qa2 channel.')).toEqual([
      'ops-alerts channel',
      'qa2 channel',
    ]);
    expect(namedChannels('one channel post; the channel; that channel; host, channel')).toEqual([]);
  });
});
