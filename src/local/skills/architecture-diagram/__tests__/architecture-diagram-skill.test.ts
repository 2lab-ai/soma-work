import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = resolve(__dirname, '..');
const md = readFileSync(resolve(ROOT, 'SKILL.md'), 'utf8');
const palette = readFileSync(resolve(ROOT, 'references', 'color-palette.md'), 'utf8');

/** `| Component | `#fill` | `#stroke` … |` rows, as `component fill stroke`. */
const pairs = (text: string) =>
  [...text.matchAll(/^\| ([^|]+?) \| `(#[0-9a-f]{6})` \| `(#[0-9a-f]{6})`/gm)].map((m) => `${m[1]} ${m[2]} ${m[3]}`);

const luminance = (hex: string) => {
  const [r, g, b] = [1, 3, 5]
    .map((i) => Number.parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a: string, b: string) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};

describe('architecture-diagram: the palette file and the skill body are one dark palette', () => {
  const components = palette.slice(palette.indexOf('## Component Colors'), palette.indexOf('## Text'));
  const canvas = md.match(/`appState\.viewBackgroundColor`: `"(#[0-9a-f]{6})"`/)?.[1] ?? '';

  it('carries the same component pairs as the body, and the same canvas', () => {
    expect(pairs(md).length).toBeGreaterThanOrEqual(7);
    expect(pairs(components)).toEqual(pairs(md));
    expect(palette).toContain(`| Canvas background | \`${canvas}\``);
  });

  it('every text and line colour it names is readable on that canvas', () => {
    const section = palette.slice(palette.indexOf('## Text'), palette.indexOf('## Evidence'));
    const colors = [...section.matchAll(/`(#[0-9a-f]{6})`/g)].map((m) => m[1]);
    expect(colors.length).toBeGreaterThan(0);
    for (const c of colors) expect(contrast(c, canvas), c).toBeGreaterThanOrEqual(4.5);
    for (const p of pairs(components)) {
      const [fill, stroke] = p.split(' ').slice(-2);
      expect(contrast(stroke, canvas), p).toBeGreaterThanOrEqual(4.5);
      // The text inside a shape.
      expect(contrast('#e2e8f0', fill), p).toBeGreaterThanOrEqual(4.5);
    }
  });
});

describe('architecture-diagram and diagram: every command runs from an empty shell', () => {
  it.each(['architecture-diagram', 'diagram'])('%s: sets the plugin root in each block that uses it', (skill) => {
    const text = readFileSync(resolve(ROOT, '..', skill, 'SKILL.md'), 'utf8');
    const blocks = [...text.matchAll(/```bash\n([\s\S]*?)```/g)].map((m) => m[1]);
    const users = blocks.filter((b) => b.includes('CLAUDE_PLUGIN_ROOT'));
    expect(users.length).toBeGreaterThan(0);
    for (const b of users) {
      expect(b.trimStart()).toMatch(
        /^export CLAUDE_PLUGIN_ROOT="\$\{CLAUDE_PLUGIN_ROOT:-<base directory>\/\.\.\/\.\.\}"/,
      );
    }
    expect(text).not.toContain('pwd_of_json');
    // `$(pwd)` after a `cd` is the renderer's folder, not the session's.
    expect(text).not.toMatch(/cd "\$CLAUDE_PLUGIN_ROOT/);
  });
});
