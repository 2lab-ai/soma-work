/**
 * `@soma/remote-node` runs on the main side and on a node agent (RN-2a), so it loads nothing of the main side: no
 * other `@soma/*` package (env-paths would run git and print a banner on the node), no `src/`, no npm dependency —
 * Node built-ins and its own files only.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = path.join(__dirname, '..');

function sources(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === '__tests__') return [];
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sources(full);
    return entry.name.endsWith('.ts') ? [full] : [];
  });
}

describe('@soma/remote-node boundary', () => {
  it('has sources', () => {
    expect(sources(SRC).length).toBeGreaterThan(0);
  });

  it('loads only Node built-ins and its own files', () => {
    const offenders: string[] = [];
    for (const file of sources(SRC)) {
      const text = fs.readFileSync(file, 'utf8');
      for (const match of text.matchAll(/(?:from\s+|import\(\s*|require\(\s*)['"]([^'"]+)['"]/g)) {
        const specifier = match[1];
        if (specifier.startsWith('node:')) continue;
        if (specifier.startsWith('./') && !specifier.includes('..')) continue;
        offenders.push(`${path.relative(SRC, file)} → ${specifier}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it('declares no runtime dependency', () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(SRC, '..', 'package.json'), 'utf8'));
    expect(manifest.name).toBe('@soma/remote-node');
    expect(manifest.dependencies ?? {}).toEqual({});
  });
});
