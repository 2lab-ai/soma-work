/**
 * rules/permission.md check 1, for the node endpoints (#1532, V4b.5): an allow is made by `evaluateToolPolicy` only.
 * The main side's remote-node modules (the MCP relay, the SDK MCP gate, the clearance records, the file bridge) and the
 * node agent carry decisions out; none of them spells an allow — not a hook's, not a permission prompt's, not the
 * policy's own decision value.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';

const repo = path.resolve(__dirname, '..', '..', '..');
const ALLOW = /permissionDecision\s*[:=]\s*['"]allow|behavior:\s*['"]allow|decision:\s*['"]allow/;

function sources(dir: string): string[] {
  return fs
    .readdirSync(path.join(repo, dir))
    .filter((name) => name.endsWith('.ts') && !name.endsWith('.test.ts'))
    .map((name) => path.join(dir, name));
}

describe('no allow outside the policy (rules/permission.md check 1)', () => {
  it('the node endpoints and the node agent make no allow of their own', () => {
    const files = [...sources('src/remote-node'), ...sources('packages/soma-agent/src')];
    expect(files).toContain('src/remote-node/mcp-relay.ts');
    expect(files).toContain('src/remote-node/sdk-mcp-gate.ts');
    expect(files).toContain('src/remote-node/call-clearance.ts');
    const hits = files.flatMap((file) =>
      fs
        .readFileSync(path.join(repo, file), 'utf8')
        .split('\n')
        .map((line, i) => [file, i + 1, line] as const)
        .filter(([, , line]) => ALLOW.test(line))
        .map(([f, n, line]) => `${f}:${n}: ${line.trim()}`),
    );
    expect(hits).toEqual([]);
  });
});
