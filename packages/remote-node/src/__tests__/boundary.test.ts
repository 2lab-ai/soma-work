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

/** Every module specifier a source loads: `from '…'`, a bare side-effect `import '…'`, `import('…')`, `require('…')`. */
function specifiers(text: string): string[] {
  return [...text.matchAll(/(?:\bfrom\s+|\bimport\s+|\bimport\(\s*|\brequire\(\s*)['"]([^'"]+)['"]/g)].map((m) => m[1]);
}

describe('@soma/remote-node boundary', () => {
  it('the scanner sees every form of load, the bare side-effect import included', () => {
    expect(
      specifiers(
        [
          "import '@soma/common/env-paths';",
          "import { x } from './frames';",
          "import type { Y } from 'ws';",
          "export * from '../../src/x';",
          "const z = require('dotenv');",
          "void import('node:fs');",
        ].join('\n'),
      ),
    ).toEqual(['@soma/common/env-paths', './frames', 'ws', '../../src/x', 'dotenv', 'node:fs']);
  });

  it('has sources', () => {
    expect(sources(SRC).length).toBeGreaterThan(0);
  });

  it('loads only Node built-ins and its own files', () => {
    const offenders: string[] = [];
    for (const file of sources(SRC)) {
      const text = fs.readFileSync(file, 'utf8');
      for (const specifier of specifiers(text)) {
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
