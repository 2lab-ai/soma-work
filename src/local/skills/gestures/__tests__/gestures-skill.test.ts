import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const SKILL_ROOT = resolve(__dirname, '..');
const SKILL_MD = resolve(SKILL_ROOT, 'SKILL.md');
const LICENSES_DIR = resolve(SKILL_ROOT, 'LICENSES');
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

describe('zworkflow:gestures skill — vendored contract', () => {
  const md = existsSync(SKILL_MD) ? readFileSync(SKILL_MD, 'utf8') : '';
  const { fm, body } = split(md);
  const attribution = body.split('\n').find((l) => l.startsWith('Vendored from ')) ?? '';

  it('frontmatter is valid YAML: name, an EN/KO trigger description within 1024 chars, allowed-tools, version, license', () => {
    expect(md).not.toBe('');
    expect(fm.name).toBe('gestures');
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
    for (const marker of [
      /^### Track phase rules$/m,
      /^### Release phase rules$/m,
      /^## Interruptibility is non-negotiable$/m,
      /[Vv]elocity/,
    ])
      expect(body).toMatch(marker);
  });

  it('keeps the scope paragraph and drops the greeting-only reply of the upstream Initial Response', () => {
    expect(body).toMatch(/How to build gestures that feel physical\./);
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

  it('points sheets at the @2lab.ai/ui drawer, not Vaul', () => {
    expect(attribution).toMatch(/The default for a sheet here is the `@2lab\.ai\/ui` drawer, not Vaul\./);
  });

  it("the body's own sheet default carries the local note (the @2lab.ai/ui drawer, not Vaul)", () => {
    const at = body.indexOf('default to [Vaul]');
    expect(at).toBeGreaterThan(-1);
    expect(body.slice(at, at + 700)).toMatch(
      /\*\*Local note \(soma-work\):\*\* here the default is the `@2lab\.ai\/ui` drawer/,
    );
  });

  it('every axis-specific touch-action keeps pinch-zoom (never disable zoom)', () => {
    expect(body).toMatch(/pan-[xy] pinch-zoom/);
    expect(body).not.toMatch(/touch-action: pan-[xy](?! pinch-zoom)/);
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
