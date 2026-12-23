import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const SKILL_ROOT = resolve(__dirname, '..');
const SKILL_MD = resolve(SKILL_ROOT, 'SKILL.md');
const LICENSES_DIR = resolve(SKILL_ROOT, 'LICENSES');
// Single source of standards: the canonical reference lives in the
// motion-design skill; review-motion cites it rather than duplicating it.
const SHARED_STANDARDS = resolve(SKILL_ROOT, '..', 'motion-design', 'references', 'motion-standards.md');

function parseFrontmatter(md: string): Record<string, string> {
  const match = md.match(/^---\n([\s\S]*?)\n---/);
  if (!match) return {};
  const out: Record<string, string> = {};
  for (const line of match[1].split('\n')) {
    const colon = line.indexOf(':');
    if (colon === -1) continue;
    const key = line.slice(0, colon).trim();
    const value = line
      .slice(colon + 1)
      .trim()
      .replace(/^"(.*)"$/, '$1');
    if (key) out[key] = value;
  }
  return out;
}

describe('zworkflow:review-motion skill — RED contract', () => {
  it('SKILL.md exists', () => {
    expect(existsSync(SKILL_MD)).toBe(true);
  });

  it('frontmatter has name: review-motion, and the model can load it when a motion review is asked for', () => {
    const md = readFileSync(SKILL_MD, 'utf8');
    const fm = parseFrontmatter(md);
    expect(fm.name).toBe('review-motion');
    const desc = (fm.description ?? '').toLowerCase();
    expect(desc).toMatch(/review/);
    expect(desc).toMatch(/animation|motion/);
    // The description limits it to a motion review somebody asked for, so it does not fire on every message …
    expect(fm.description).toMatch(/^Use when asked to review animation or motion code/);
    // … and hiding it would leave that review without its standards: motion-design sends reviews here.
    expect(fm['disable-model-invocation']).toBeUndefined();
    const motion = readFileSync(resolve(SKILL_ROOT, '..', 'motion-design', 'SKILL.md'), 'utf8');
    expect(motion).toMatch(/reviewing motion code \(review-motion\)/);
  });

  it('cites the shared motion-standards from motion-design (single source, no duplicate)', () => {
    expect(existsSync(SHARED_STANDARDS)).toBe(true);
    const md = readFileSync(SKILL_MD, 'utf8');
    // The reviewer must point at the canonical standards rather than fork them.
    expect(md).toMatch(/motion-design\/references\/motion-standards\.md/);
  });

  it('encodes the review method: non-negotiable standards + required Before/After table + verdict', () => {
    const md = readFileSync(SKILL_MD, 'utf8');
    expect(md).toMatch(/non-negotiable/i);
    // The Before/After table is the mandated output contract for the reviewer.
    expect(md).toMatch(/\|\s*Before\s*\|\s*After\s*\|\s*Why\s*\|/i);
    expect(md).toMatch(/verdict/i);
    expect(md).toMatch(/block|approve/i);
    // It reviews ONLY motion, not general code.
    expect(md).toMatch(/only.*motion|motion.*only|does not (write|review)/i);
  });

  it('LICENSES/ carries an attribution NOTICE for the upstream emilkowalski/skills', () => {
    expect(existsSync(LICENSES_DIR)).toBe(true);
    const files = readdirSync(LICENSES_DIR).map((f) => f.toLowerCase());
    expect(files.some((f) => f.includes('notice'))).toBe(true);
    // Upstream added an MIT license (commit 622957c); we vendor a verbatim copy.
    expect(files.some((f) => f.includes('mit'))).toBe(true);
    const notice = readFileSync(resolve(LICENSES_DIR, 'NOTICE.md'), 'utf8');
    expect(notice).toMatch(/emilkowalski\/skills/);
    expect(notice).toMatch(/MIT/);
  });
});
