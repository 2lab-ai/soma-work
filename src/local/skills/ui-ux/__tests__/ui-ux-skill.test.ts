import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = resolve(__dirname, '..');
const read = (...p: string[]) => readFileSync(resolve(ROOT, ...p), 'utf8');
const md = read('SKILL.md');

describe('ui-ux: the search domains it names are the ones the engine takes', () => {
  const config = read('scripts', 'core.py');
  const real = [
    ...config
      .slice(config.indexOf('CSV_CONFIG = {'), config.indexOf('STACK_CONFIG'))
      .matchAll(/^ {4}"([a-z-]+)": \{$/gm),
  ].map((m) => m[1]);

  it('the Available Domains table lists exactly those', () => {
    const table = md.slice(md.indexOf('### Available Domains'), md.indexOf('### Available Stacks'));
    const named = [...table.matchAll(/^\| `([a-z-]+)` \|/gm)].map((m) => m[1]);
    expect(real).toContain('icons');
    expect(named.sort()).toEqual([...real].sort());
  });

  it('no example asks for a domain that does not exist', () => {
    const asked = [...md.matchAll(/--domain ([a-z-]+)/g)].map((m) => m[1]);
    for (const d of asked) expect(real, d).toContain(d);
  });
});

describe('ui-ux: which design applies', () => {
  const order = md.slice(md.indexOf('### Which design applies'), md.indexOf('### Adding a new reference'));

  it('the user first, then what the product already uses, the default reference last', () => {
    const at = ['**What the user said**', '**What the product already uses.**', '**The default reference**'].map((s) =>
      order.indexOf(s),
    );
    for (const i of at) expect(i).toBeGreaterThan(-1);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
  });

  it('nothing else in the file applies the default to every request without a named reference', () => {
    expect(md).not.toMatch(/apply it whenever the user does not name another reference/);
    expect(md).not.toMatch(/Always start with `--design-system`/);
  });
});

describe('ui-ux: secondary text is held to the same contrast as body text', () => {
  it('no rule accepts 3:1 for secondary text', () => {
    const all = [md, read('guides', 'app-ui.md')].join('\n');
    expect(all).not.toMatch(/secondary text (contrast )?>=3:1/i);
    expect(all).toMatch(/primary and secondary alike/);
  });
});

/**
 * `cat` is how the html skill reads this file, and Claude Code cuts a Bash result at 30,000 characters to a short
 * preview. The rules that hold on every page (§1–§3) must be in what comes through.
 */
describe('ui-ux: the whole SKILL.md fits one Bash result', () => {
  it.each([['SKILL.md'], ['guides/quick-reference.md'], ['guides/app-ui.md']])('%s is under 30,000 characters', (f) => {
    expect([...read(f)].length).toBeLessThan(30_000);
  });

  it('keeps accessibility, touch and performance in the body and says when to read the rest', () => {
    for (const h of ['### 1. Accessibility', '### 2. Touch & Interaction', '### 3. Performance']) {
      expect(md).toContain(h);
    }
    const guide = read('guides', 'quick-reference.md');
    for (let n = 4; n <= 10; n++) expect(guide).toMatch(new RegExp(`^## ${n}\\. `, 'm'));
    expect(md).toMatch(/guides\/quick-reference\.md/);
    expect(md).toMatch(/guides\/app-ui\.md/);
  });

  it('every command block sets the skill folder on its first line (each call is a fresh shell)', () => {
    const blocks = [...md.matchAll(/^ *```bash\n([\s\S]*?)```/gm)].map((m) => m[1]);
    const users = blocks.filter((b) => b.includes('$UIUX'));
    expect(users.length).toBeGreaterThanOrEqual(6);
    for (const b of users) expect(b.trimStart()).toMatch(/^UIUX="<base directory>"\n/);
    expect(md).not.toMatch(/python3 scripts\//);
  });
});
