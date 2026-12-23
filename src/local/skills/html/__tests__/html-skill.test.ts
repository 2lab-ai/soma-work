import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const SKILL_ROOT = resolve(__dirname, '..');
const SKILL_MD = resolve(SKILL_ROOT, 'SKILL.md');
const RENDERER = resolve(SKILL_ROOT, 'renderer', 'render.mjs');
const INDEX_JSON = resolve(SKILL_ROOT, 'templates', 'index.json');
const TEMPLATES_DIR = resolve(SKILL_ROOT, 'templates', 'skills');
const LICENSES_DIR = resolve(SKILL_ROOT, 'LICENSES');

// The 8 curated v1 templates — frozen to keep the auto-pick rubric stable.
// Adding more templates is fine, but these 8 must stay so the classifier
// in SKILL.md keeps working without a rewrite.
const REQUIRED_TEMPLATES = [
  'data-report',
  'meeting-notes',
  'resume-modern',
  'deck-simple',
  'eng-runbook',
  'saas-landing',
  'social-x-post-card',
  'doc-kami-parchment',
] as const;

interface TemplateIndexEntry {
  name: string;
  description?: string;
  surface?: string;
  viewport?: {
    width: number;
    height: number;
    fullPage?: boolean;
    selector?: string;
  };
}

function parseFrontmatter(md: string): Record<string, string> {
  // Minimal YAML frontmatter parser (string values + simple keys).
  // The real SKILL.md format only uses flat string fields, so a full YAML
  // parser is overkill and adds a runtime dep we don't otherwise need.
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

describe('zworkflow:html skill — RED contract', () => {
  it('SKILL.md exists', () => {
    expect(existsSync(SKILL_MD)).toBe(true);
  });

  it('SKILL.md frontmatter has name: html and description covering HTML + Slack upload (the HTML only)', () => {
    const md = readFileSync(SKILL_MD, 'utf8');
    const fm = parseFrontmatter(md);
    expect(fm.name).toBe('html');
    expect(fm.description).toBeDefined();
    const desc = fm.description ?? '';
    // The description says only when to use it (skill-description rule); delivery lives in the body.
    expect(desc).toMatch(/^Use when /);
    expect(desc.toLowerCase()).toMatch(/html/);
    // SSOT 2026-11-02 T2: a visualization ships as HTML only — the PNG is a local QA snapshot.
    expect(md).toContain('The HTML is the artifact — the only file uploaded');
    expect(md).toContain('no image of it is made');
    expect(md).not.toMatch(/upload both files/);
  });

  it('SSOT 2026-11-02 T2 — delivery uploads the HTML only; the PNG is a QA snapshot that is never uploaded', () => {
    const md = readFileSync(SKILL_MD, 'utf8');
    const step8 = md.slice(md.indexOf('### 8.'), md.indexOf('### 9.'));
    expect(step8).toContain('mcp__slack-mcp__send_file(');
    expect(step8).not.toContain('mcp__slack-mcp__send_media(');
    expect(step8).toContain('No PNG is made and none is uploaded');
    expect(md).toContain('### 5. Check the page in a headless browser (no image)');
    expect(md).not.toMatch(/Dual upload/i);
  });

  it('SKILL.md encodes the global anti-AI-slop design discipline', () => {
    const md = readFileSync(SKILL_MD, 'utf8');
    // These four constraints come straight from html-anything's hard rules.
    // They are what stops the model from freestyling ugly defaults.
    expect(md).toMatch(/CJK|Noto Sans SC|source-han/i);
    expect(md).toMatch(/8\s*px|baseline grid/i);
    expect(md).toMatch(/contrast.*4\.5|4\.5.*contrast/i);
    expect(md).toMatch(/no lorem|real data|must use.*data/i);
  });

  it('SKILL.md wires in the design skill before generating HTML (Step 3.5)', () => {
    const md = readFileSync(SKILL_MD, 'utf8');
    // The design skill is consulted for visual direction + anti-AI-slop before
    // Step 4. This wiring is the whole point of the design-skill integration —
    // if it silently disappears, html falls back to model-default slop.
    expect(md).toMatch(/design.*skill|skills\/design/i);
    expect(md).toMatch(/programmatic mode|design direction|anti-ai-slop|anti-slop/i);
    // The design skill must sit before the HTML is generated.
    const designIdx = md.search(/skills\/design\/SKILL\.md/);
    const generateIdx = md.search(/###\s*4\.\s*Generate HTML/);
    expect(designIdx).toBeGreaterThan(-1);
    expect(generateIdx).toBeGreaterThan(-1);
    expect(designIdx).toBeLessThan(generateIdx);
  });

  it('wires the motion-design standards + apple-design typography before generating HTML (Step 3.6)', () => {
    const md = readFileSync(SKILL_MD, 'utf8');
    // All authored CSS motion is governed by the shared motion standards —
    // if this wiring disappears, entrances/hovers fall back to weak built-in
    // easing and untracked durations (motion slop).
    expect(md).toMatch(/motion-design\/references\/motion-standards\.md/);
    expect(md).toMatch(/@starting-style/);
    expect(md).toMatch(/hover:\s*hover/);
    // Display typography is size-specific (apple-design §15).
    expect(md).toMatch(/apple-design/);
    expect(md).toMatch(/letter-spacing|tracking/i);
    // The motion/typography layer must sit before the HTML is generated.
    const motionIdx = md.search(/motion-design\/references\/motion-standards\.md/);
    const generateIdx = md.search(/###\s*4\.\s*Generate HTML/);
    expect(motionIdx).toBeGreaterThan(-1);
    expect(generateIdx).toBeGreaterThan(-1);
    expect(motionIdx).toBeLessThan(generateIdx);
    // And the skills it points at must actually exist.
    expect(existsSync(resolve(SKILL_ROOT, '..', 'motion-design', 'references', 'motion-standards.md'))).toBe(true);
    expect(existsSync(resolve(SKILL_ROOT, '..', 'apple-design', 'SKILL.md'))).toBe(true);
  });

  it('renderer/render.mjs exists and uses Playwright Chromium', () => {
    expect(existsSync(RENDERER)).toBe(true);
    const src = readFileSync(RENDERER, 'utf8');
    expect(src).toMatch(/playwright/);
    expect(src).toMatch(/chromium/);
  });

  it('templates/index.json exists', () => {
    expect(existsSync(INDEX_JSON)).toBe(true);
  });

  it('templates/index.json has exactly the 8 curated v1 templates', () => {
    const raw = readFileSync(INDEX_JSON, 'utf8');
    const parsed = JSON.parse(raw) as { templates: TemplateIndexEntry[] };
    expect(Array.isArray(parsed.templates)).toBe(true);
    const names = parsed.templates.map((t) => t.name).sort();
    expect(names).toEqual([...REQUIRED_TEMPLATES].sort());
  });

  it.each(REQUIRED_TEMPLATES)('templates/skills/%s/SKILL.md exists', (name) => {
    expect(existsSync(resolve(TEMPLATES_DIR, name, 'SKILL.md'))).toBe(true);
  });

  it('every index entry points to an existing template SKILL.md', () => {
    const parsed = JSON.parse(readFileSync(INDEX_JSON, 'utf8')) as {
      templates: TemplateIndexEntry[];
    };
    for (const entry of parsed.templates) {
      const path = resolve(TEMPLATES_DIR, entry.name, 'SKILL.md');
      expect(existsSync(path), `missing template: ${entry.name} at ${path}`).toBe(true);
    }
  });

  it('templates with non-default geometry declare viewport overrides', () => {
    const parsed = JSON.parse(readFileSync(INDEX_JSON, 'utf8')) as {
      templates: TemplateIndexEntry[];
    };
    const byName = new Map(parsed.templates.map((t) => [t.name, t]));
    // These three are not document-shaped and need explicit canvas sizing.
    // Default 1200×1600 fullPage would produce wrong aspect for decks and cards.
    expect(byName.get('deck-simple')?.viewport).toBeDefined();
    expect(byName.get('social-x-post-card')?.viewport).toBeDefined();
    expect(byName.get('data-report')?.viewport).toBeDefined();
  });

  it('LICENSES/ contains Apache-2.0 attribution for html-anything', () => {
    expect(existsSync(LICENSES_DIR)).toBe(true);
    const files = readdirSync(LICENSES_DIR);
    const hasUpstream = files.some((f) => f.toLowerCase().includes('html-anything'));
    expect(hasUpstream, `expected html-anything attribution under ${LICENSES_DIR}`).toBe(true);
  });
});

/**
 * One page for a person who wants to know what happened has one owner for its order and look. html used to answer the
 * same request with a coloured chart template and no look at the page.
 */
describe('zworkflow:html — a report is laid out by using-human-readable; html checks and publishes', () => {
  const md = readFileSync(SKILL_MD, 'utf8');
  const step0 = md.slice(md.indexOf('### 0. '), md.indexOf('### 1. '));

  it('decides that before it picks a template, and skips the template, the design steps and the motion layer', () => {
    expect(md.indexOf('### 0. ')).toBeGreaterThan(-1);
    expect(md.indexOf('### 0. ')).toBeLessThan(md.indexOf('### 1. '));
    expect(step0).toContain('skills/using-human-readable/SKILL.md');
    expect(step0).toContain('**Skip Steps 1–3.5 and 3.7:**');
    expect(existsSync(resolve(SKILL_ROOT, '..', 'using-human-readable', 'SKILL.md'))).toBe(true);
    const classifier = md.slice(md.indexOf('### 2. '), md.indexOf('### 3. '));
    expect(classifier).not.toMatch(/(?<!-)\breport\b/);
  });

  it('has the page looked at in pictures nobody uploads: one page stays one artifact', () => {
    expect(step0).toContain('LOOK="$(mktemp -d)"');
    expect(step0).toMatch(/1440x900 390x844/);
    expect(md).toContain('are never uploaded');
    const theirs = readFileSync(resolve(SKILL_ROOT, '..', 'using-human-readable', 'SKILL.md'), 'utf8');
    expect(theirs).toMatch(/never upload them, because one page is one artifact/);
  });

  it('the descriptions do not both claim a report', () => {
    const description = parseFrontmatter(md).description ?? '';
    expect(description).toMatch(/Not for the order and look of a report \(using-human-readable\)/);
    expect(description.split('Not for')[0]).not.toMatch(/\breport\b/);
  });
});

describe('zworkflow:html — one source for the look', () => {
  const md = readFileSync(SKILL_MD, 'utf8');

  it('takes the layout from a template and its colours and fonts from the design driver', () => {
    const step3 = md.slice(md.indexOf('### 3. '), md.indexOf('### 3.4. '));
    expect(step3).toMatch(/Take the \*\*layout\*\* from it/);
    expect(step3).toMatch(/\*\*colours and fonts come from the design driver\*\*/);
  });

  it('keeps the 8 px grid to spacing, and lets the design system override it', () => {
    expect(md).toMatch(/\*\*8 px spacing grid\*\* — every margin, padding and gap/);
    expect(md).not.toMatch(/font-size is a\s+multiple of 8/);
    expect(md).toMatch(/The font stack, the spacing grid,/);
  });
});

describe('zworkflow:html — everything it tells the model to run or read works as written', () => {
  const md = readFileSync(SKILL_MD, 'utf8');
  const refs = readdirSync(resolve(SKILL_ROOT, 'references')).map((f) =>
    readFileSync(resolve(SKILL_ROOT, 'references', f), 'utf8'),
  );

  it('each command block that uses the plugin root sets it first (every call is a fresh shell)', () => {
    const blocks = [md, ...refs].flatMap((t) => [...t.matchAll(/^ *```bash\n([\s\S]*?)```/gm)].map((m) => m[1]));
    const users = blocks.filter((b) => /CLAUDE_PLUGIN_ROOT|\$UIUX/.test(b));
    expect(users.length).toBeGreaterThanOrEqual(12);
    for (const b of users) {
      expect(b.trimStart()).toMatch(
        /^export CLAUDE_PLUGIN_ROOT="\$\{CLAUDE_PLUGIN_ROOT:-<base directory>\/\.\.\/\.\.\}"/,
      );
    }
  });

  it('every file it prints whole fits one command result (Claude Code cuts at 30,000 characters)', () => {
    const files = [...md.matchAll(/^ *cat "\$CLAUDE_PLUGIN_ROOT\/skills\/([^"<]+)"$/gm)].map((m) => m[1]);
    expect(files).toEqual(
      expect.arrayContaining(['ui-ux/SKILL.md', 'design/SKILL.md', 'lottie/SKILL.md', 'using-human-readable/SKILL.md']),
    );
    for (const f of files) {
      expect([...readFileSync(resolve(SKILL_ROOT, '..', f), 'utf8')].length, f).toBeLessThan(30_000);
    }
  });

  it('every relative link in the skill and its references resolves', () => {
    for (const [dir, text] of [[SKILL_ROOT, md], ...refs.map((r) => [resolve(SKILL_ROOT, 'references'), r])] as [
      string,
      string,
    ][]) {
      for (const [, link] of text.matchAll(/\]\((\.\.?\/[^)#\s]+)/g)) {
        if (!link.includes('<')) expect(existsSync(resolve(dir, link)), link).toBe(true);
      }
    }
  });
});
