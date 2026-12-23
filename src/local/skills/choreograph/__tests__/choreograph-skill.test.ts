import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const SKILL_ROOT = resolve(__dirname, '..');
const SKILL_MD = resolve(SKILL_ROOT, 'SKILL.md');
const LICENSES_DIR = resolve(SKILL_ROOT, 'LICENSES');
const SUPPORT_FILES = ['RECIPES.md'];
/** Upstream skill names not installed under that name in soma-work → the local skills they map to ([] = not vendored). */
const UPSTREAM_MAP: Record<string, string[]> = {
  animate: ['motion-design'],
  'emil-design-eng': ['motion-design'],
  'review-animations': ['review-motion'],
  'animate-expo': [],
  prototype: [],
  'pick-ui-library': [],
};

/** Splits SKILL.md into its YAML frontmatter (parsed — malformed YAML throws) and the body below it. */
function split(md: string): { fm: Record<string, unknown>; body: string } {
  const match = md.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
  if (!match) return { fm: {}, body: '' };
  return { fm: (parse(match[1]) ?? {}) as Record<string, unknown>, body: match[2] };
}

describe('zworkflow:choreograph skill — vendored contract', () => {
  const md = existsSync(SKILL_MD) ? readFileSync(SKILL_MD, 'utf8') : '';
  const { fm, body } = split(md);
  const attribution = body.split('\n').find((l) => l.startsWith('Vendored from ')) ?? '';

  it('frontmatter is valid YAML: name, an EN/KO trigger description within 1024 chars, allowed-tools, version, license', () => {
    expect(md).not.toBe('');
    expect(fm.name).toBe('choreograph');
    expect(typeof fm.description).toBe('string');
    const description = fm.description as string;
    expect(description).toMatch(/Triggers(?::| on) /);
    expect(description).toMatch(/[가-힣]/);
    expect(description.length).toBeLessThanOrEqual(1024);
    expect(fm['allowed-tools']).toBe('Read, Grep, Glob, Edit, Write');
    expect(fm.version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(fm.license).toBe('MIT');
  });

  it('the body carries the upstream instructions (checked apart from the description)', () => {
    for (const marker of [/^### Overlap: the stagger$/m, /^## Interruption$/m, /^## Reduced Motion$/m])
      expect(body).toMatch(marker);
  });

  it('keeps the scope paragraph and drops the greeting-only reply of the upstream Initial Response', () => {
    expect(body).toMatch(/This skill handles the relationships \*between\* animations/);
    expect(body).not.toMatch(/## Initial Response/);
    expect(body).not.toMatch(/respond only with/i);
  });

  it('maps every upstream-only skill name the body mentions to a local skill that exists, or says it is not vendored', () => {
    const rest = body.replace(attribution, '');
    let cited = 0;
    for (const [n, targets] of Object.entries(UPSTREAM_MAP)) {
      if (!rest.includes(`\`${n}\``)) continue;
      cited++;
      if (targets.length === 0) expect(attribution, n).toMatch(new RegExp(`\`${n}\`[^;]*?not vendored`));
      for (const t of targets) {
        expect(attribution, `${n} → ${t}`).toMatch(new RegExp(`\`${n}\`[^;.]*?→[^;.]*?\`${t}\``));
        expect(existsSync(resolve(SKILL_ROOT, '..', t, 'SKILL.md')), t).toBe(true);
      }
    }
    expect(cited).toBeGreaterThan(0);
    expect(fm.description as string).not.toMatch(
      /\b(review-animations|emil-design-eng|animate-expo|pick-ui-library)\b/,
    );
  });

  it('its supporting files exist and are linked from the body', () => {
    for (const f of SUPPORT_FILES) {
      expect(existsSync(resolve(SKILL_ROOT, f)), f).toBe(true);
      expect(body).toContain(`(${f})`);
    }
  });

  it('the hover-buildup gate guards only the decorative replay, never the action (local note)', () => {
    expect(body).toMatch(/\*\*Local note \(soma-work\):\*\* gate only the decorative replay, never the action\./);
    const recipes = readFileSync(resolve(SKILL_ROOT, 'RECIPES.md'), 'utf8');
    expect(recipes).toMatch(/Local note \(soma-work\): the action itself runs first/);
    // The recipe's code does it, not only its comment: the action runs before the gate.
    expect(recipes).toMatch(/const onClick = \(\) => \{\n {2}onAction\(\);\n {2}if \(!ready\.current\) return;/);
    // play() stops the old handles before the next steps are built (a factory, never an array of started animations).
    expect(recipes).toMatch(
      /function play\(makeSteps: \(\) => ReturnType<typeof animate>\[\]\) \{\n {2}running\.current\.forEach\(\(a\) => a\.stop\(\)\);[^\n]*\n {2}running\.current = makeSteps\(\);/,
    );
    expect(recipes).not.toMatch(/\bplay\(\[/);
  });

  it('links its attribution; LICENSES/ carries the upstream MIT license and a NOTICE pinned to a commit', () => {
    expect(attribution).toMatch(/\[`LICENSES\/NOTICE\.md`\]\(\.\/LICENSES\/NOTICE\.md\)/);
    const notice = readFileSync(resolve(LICENSES_DIR, 'NOTICE.md'), 'utf8');
    expect(notice).toMatch(/emilkowalski\/skills/);
    expect(notice).toMatch(/MIT/);
    expect(notice).toMatch(/[0-9a-f]{40}/);
    expect(notice).toMatch(/^## Local changes$/m);
    const mit = readFileSync(resolve(LICENSES_DIR, 'emilkowalski-skills-MIT.txt'), 'utf8');
    expect(mit).toMatch(/Permission is hereby granted, free of charge/);
  });
});
