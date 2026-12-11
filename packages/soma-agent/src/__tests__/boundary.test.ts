/**
 * The node agent runs on a user's machine, not on the main host (#1528, ADR 0004): it loads none of the main side —
 * no `src/`, no other `@soma/*` package but the shared wire (`@soma/remote-node`) and (RN-6, #1537) the process sampler
 * the main host's monitor uses too (`@soma/common/process-sampler/*` — that folder only, never the rest of
 * `@soma/common`), and never `env-paths` (which runs git and prints a banner when loaded). Its only npm dependency is
 * `ws`. And the main side never loads it.
 */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { AGENT_VERSION } from '../version';

const SRC = path.join(__dirname, '..');
const PACKAGE = path.join(SRC, '..');
const REPO = path.join(PACKAGE, '..', '..');

function sources(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === '__tests__' || entry.name === '__fixtures__') return [];
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sources(full);
    return entry.name.endsWith('.ts') ? [full] : [];
  });
}

const SPECIFIER = /(?:from\s+|import\(\s*|require\(\s*)['"]([^'"]+)['"]/g;

describe('@soma/soma-agent boundary', () => {
  it('has sources', () => {
    expect(sources(SRC).length).toBeGreaterThan(0);
  });

  it('loads only Node built-ins, ws, @soma/remote-node, the process sampler and its own files', () => {
    const offenders: string[] = [];
    for (const file of sources(SRC)) {
      const text = fs.readFileSync(file, 'utf8');
      for (const match of text.matchAll(SPECIFIER)) {
        const specifier = match[1];
        if (specifier.startsWith('node:')) continue;
        if (specifier === 'ws') continue;
        if (specifier === '@soma/remote-node' || specifier.startsWith('@soma/remote-node/')) continue;
        // RN-6 — the sampler the main host's monitor uses: its own folder of @soma/common, nothing else of it.
        if (/^@soma\/common\/process-sampler\/[a-z-]+$/.test(specifier)) continue;
        if (specifier.startsWith('./') && !specifier.includes('..')) continue;
        offenders.push(`${path.relative(SRC, file)} → ${specifier}`);
      }
      // No path into the main side either, however spelled.
      if (/env-paths|from ['"](?:\.\.\/)+src\//.test(text)) offenders.push(`${path.relative(SRC, file)} → main side`);
    }
    expect(offenders).toEqual([]);
  });

  it('declares exactly @soma/common (its process sampler), @soma/remote-node and ws as runtime dependencies, and the soma-agent bin', () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(PACKAGE, 'package.json'), 'utf8'));
    expect(manifest.name).toBe('@soma/soma-agent');
    expect(Object.keys(manifest.dependencies ?? {}).sort()).toEqual(['@soma/common', '@soma/remote-node', 'ws']);
    expect(manifest.bin).toEqual({ 'soma-agent': './dist/cli.js' });
    expect(manifest.version).toBe(AGENT_VERSION);
  });

  it('the process sampler it loads is closed: Node built-ins and its own folder, and the one redactor of @soma/common', () => {
    const dir = path.join(REPO, 'packages', 'common', 'src', 'process-sampler');
    const offenders: string[] = [];
    for (const file of sources(dir)) {
      const text = fs.readFileSync(file, 'utf8');
      for (const match of text.matchAll(SPECIFIER)) {
        const specifier = match[1];
        if (specifier.startsWith('node:')) continue;
        if (specifier.startsWith('./') && !specifier.includes('..')) continue;
        // `redactSecrets` — the repo's one set of credential shapes, in a file that loads nothing at all.
        if (specifier === '../logger') continue;
        offenders.push(`${path.relative(dir, file)} → ${specifier}`);
      }
    }
    expect(sources(dir).length).toBeGreaterThan(0);
    expect(offenders).toEqual([]);
    const logger = fs.readFileSync(path.join(REPO, 'packages', 'common', 'src', 'logger.ts'), 'utf8');
    expect([...logger.matchAll(SPECIFIER)].map((m) => m[1])).toEqual([]);
  });

  it('is loaded by no production file outside the package (the main side never runs the agent)', () => {
    const tracked = execFileSync('git', ['ls-files', '-z', '--', 'src', 'packages', 'somalib', 'scripts'], {
      cwd: REPO,
      encoding: 'utf8',
    })
      .split('\0')
      .filter(
        (file) =>
          /\.(ts|tsx|mts|cts|js|cjs|mjs)$/.test(file) &&
          !file.startsWith('packages/soma-agent/') &&
          !/(^|\/)(__tests__|__fixtures__)\//.test(file) &&
          !/\.(test|spec)\./.test(file),
      );
    const loaders = tracked.filter((file) =>
      /['"]@soma\/soma-agent(?:\/[^'"]*)?['"]/.test(fs.readFileSync(path.join(REPO, file), 'utf8')),
    );
    expect(loaders).toEqual([]);
  });
});
