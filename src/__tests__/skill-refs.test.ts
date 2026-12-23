import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const repoRoot = path.resolve(__dirname, '..', '..');
const srcLocal = path.join(repoRoot, 'src', 'local');
const srcHarness = path.join(repoRoot, 'src', 'local-harness');
const srcPrompt = path.join(repoRoot, 'src', 'prompt');

/**
 * Reference-integrity lint for the bundled plugins.
 *
 * A skill, command or agent is named by the plugin it lives in, the name the
 * Skill and Agent tools use: `zworkflow:<name>` for `src/local`, `local:<name>`
 * for `src/local-harness` (the soma-work harness plugin). This test walks the
 * documented reference surface and asserts that:
 *
 *  1. Every `zworkflow:<name>` and `local:<name>` reference resolves in its own
 *     plugin: a skill directory, command markdown, or agent markdown (or the
 *     frontmatter `name:` of a skill).
 *  2. No `superpowers:<name>` reference: the pipeline does not depend on that
 *     plugin. The singular typo `superpower:` is refused with it.
 *
 * Kept dependency-free (fs/path + regex) to stay in line with existing tests
 * such as `no-duplicate-plugin-assets.test.ts`.
 */

/** Everything a plugin ships by name: its skills, commands and agents. */
function listAssetNames(pluginRoot: string): Set<string> {
  const names = new Set<string>([
    ...listMarkdownBasenames(path.join(pluginRoot, 'commands')),
    ...listMarkdownBasenames(path.join(pluginRoot, 'agents')),
  ]);
  addSkillNames(path.join(pluginRoot, 'skills'), names);
  return names;
}

function addSkillNames(skillsDir: string, names: Set<string>): void {
  if (!fs.existsSync(skillsDir)) return;
  for (const entry of fs.readdirSync(skillsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    names.add(entry.name);
    const skillMd = path.join(skillsDir, entry.name, 'SKILL.md');
    if (fs.existsSync(skillMd)) {
      const head = fs.readFileSync(skillMd, 'utf8').split(/\r?\n/).slice(0, 30);
      for (const line of head) {
        const m = line.match(/^\s*name:\s*['"]?([A-Za-z0-9_-]+)['"]?\s*$/);
        if (m) {
          names.add(m[1]);
          break;
        }
      }
    }
  }
}

function listMarkdownBasenames(dir: string): Set<string> {
  const names = new Set<string>();
  if (!fs.existsSync(dir)) return names;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
    names.add(entry.name.replace(/\.md$/, ''));
  }
  return names;
}

function walkFiles(root: string, predicate: (p: string) => boolean): string[] {
  const out: string[] = [];
  if (!fs.existsSync(root)) return out;
  const stack = [root];
  while (stack.length) {
    const cur = stack.pop()!;
    let stat: fs.Stats;
    try {
      stat = fs.statSync(cur);
    } catch {
      continue;
    }
    if (stat.isDirectory()) {
      for (const entry of fs.readdirSync(cur)) {
        stack.push(path.join(cur, entry));
      }
    } else if (stat.isFile() && predicate(cur)) {
      out.push(cur);
    }
  }
  return out;
}

function collectScanTargets(): string[] {
  const files: string[] = [];
  files.push(...walkFiles(srcPrompt, (p) => p.endsWith('.prompt') || p.endsWith('.md')));
  // Skill texts, their reference files and question templates, commands, agents — the tests next to them are not text
  // a model reads.
  for (const root of [srcLocal, srcHarness])
    files.push(...walkFiles(root, (p) => /\.(md|json)$/.test(p) && !p.split(path.sep).includes('__tests__')));
  return files;
}

describe('skill, command and agent references resolve to real assets', () => {
  const validNames: Record<string, Set<string>> = {
    zworkflow: listAssetNames(srcLocal),
    local: listAssetNames(srcHarness),
  };

  const targets = collectScanTargets();

  it('collects a non-empty asset inventory', () => {
    expect(validNames.zworkflow.has('z')).toBe(true);
    expect(validNames.local.has('auto-es')).toBe(true);
    expect(targets.length).toBeGreaterThan(0);
  });

  it('every `zworkflow:<name>` and `local:<name>` reference resolves in the plugin it names', () => {
    const refRegex = /(?<![\w/-])(zworkflow|local):([A-Za-z0-9_-]+)/g;
    const offenders: { file: string; name: string }[] = [];
    for (const file of targets) {
      const text = fs.readFileSync(file, 'utf8');
      let match: RegExpExecArray | null;
      while ((match = refRegex.exec(text)) !== null) {
        const [name, plugin, asset] = match;
        if (!validNames[plugin].has(asset)) offenders.push({ file: path.relative(repoRoot, file), name });
      }
    }
    expect(offenders, offenders.map((o) => `  ${o.file}: ${o.name}`).join('\n')).toEqual([]);
  });

  it('does not reference known-dead asset names', () => {
    // These assets never existed in src/local; references to them have been a
    // recurring source of broken runtime invocations (see PR #1191/#1192).
    const deadNames = /\b(code-simplifier|code-simplify|subagent-driven-development)\b/g;
    const offenders: { file: string; snippet: string }[] = [];
    for (const file of targets) {
      const text = fs.readFileSync(file, 'utf8');
      let match: RegExpExecArray | null;
      while ((match = deadNames.exec(text)) !== null) {
        offenders.push({ file: path.relative(repoRoot, file), snippet: match[0] });
      }
    }
    expect(offenders, offenders.map((o) => `  ${o.file}: ${o.snippet}`).join('\n')).toEqual([]);
  });

  it('does not depend on the superpowers plugin (nor name it with the singular typo)', () => {
    const pluginRefRegex = /superpowers?:[A-Za-z]/g;
    const offenders: { file: string; snippet: string }[] = [];
    for (const file of targets) {
      const text = fs.readFileSync(file, 'utf8');
      let match: RegExpExecArray | null;
      while ((match = pluginRefRegex.exec(text)) !== null) {
        offenders.push({
          file: path.relative(repoRoot, file),
          snippet: match[0],
        });
      }
    }
    expect(offenders, offenders.map((o) => `  ${o.file}: ${o.snippet}`).join('\n')).toEqual([]);
  });
});
