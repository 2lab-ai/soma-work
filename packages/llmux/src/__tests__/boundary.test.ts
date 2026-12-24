/**
 * `@soma/llmux` serves any bot: it loads Node built-ins, its own files and `@soma/common`'s atomic writes — nothing of
 * this bot (`src/`), of Slack or of the Agent SDK, and never `@soma/common/env-paths`, which runs git and prints when it
 * loads. Paths, defaults and the logger are passed in.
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
  return [
    ...text.matchAll(/(?:\bfrom\s+|\bimport\s+|\bimport\(\s*|\brequire(?:\.resolve)?\(\s*)['"]([^'"]+)['"]/g),
  ].map((m) => m[1]);
}

describe('@soma/llmux boundary', () => {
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
          "require.resolve('left-pad');",
          "module.require('pad-left');",
        ].join('\n'),
      ),
    ).toEqual(['@soma/common/env-paths', './frames', 'ws', '../../src/x', 'dotenv', 'node:fs', 'left-pad', 'pad-left']);
  });

  it('has sources', () => {
    expect(sources(SRC).length).toBeGreaterThan(0);
  });

  it('loads only Node built-ins, its own files and the atomic writes of @soma/common', () => {
    const offenders: string[] = [];
    for (const file of sources(SRC)) {
      // Without the comment lines: prose says `from "…"` too.
      const text = fs.readFileSync(file, 'utf8').replace(/^\s*(?:\/\/|\/?\*).*$/gm, '');
      for (const specifier of specifiers(text)) {
        if (specifier.startsWith('node:') || specifier === '@soma/common/atomic-write') continue;
        if (specifier.startsWith('./') && !specifier.includes('..')) continue;
        offenders.push(`${path.relative(SRC, file)} → ${specifier}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it('declares no other runtime dependency', () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(SRC, '..', 'package.json'), 'utf8'));
    expect(manifest.name).toBe('@soma/llmux');
    expect(manifest.dependencies).toEqual({ '@soma/common': '*' });
  });
});
