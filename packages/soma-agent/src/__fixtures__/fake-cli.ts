/**
 * A stand-in Claude Code CLI for the node agent's tests (#1528): a shell script that answers `--version` like the real
 * binary (`<version> (Claude Code)`) and otherwise runs a small Node program in one of three modes:
 *
 *   echo  — copies stdin to stdout (a turn whose bytes can be checked end to end)
 *   env   — prints its env, cwd and the rest of its arguments as one JSON line
 *   tree  — starts a `sleep` child, prints `{pid, child}` and runs until killed (a CLI with a tree to end)
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

const BODY = `
const mode = process.argv[2];
if (mode === 'echo') {
  process.stdin.pipe(process.stdout);
} else if (mode === 'env') {
  process.stdout.write(JSON.stringify({ env: process.env, cwd: process.cwd(), argv: process.argv.slice(3) }) + '\\n');
} else if (mode === 'tree') {
  const { spawn } = require('node:child_process');
  const child = spawn('sleep', ['61'], { stdio: 'ignore' });
  process.stdout.write(JSON.stringify({ pid: process.pid, child: child.pid }) + '\\n');
  setInterval(() => {}, 1000);
} else {
  process.stderr.write('fake claude: unknown mode ' + mode + '\\n');
  process.exit(2);
}
`;

/** Write a fake `claude` reporting `version` into `dir`; returns its path. */
export function writeFakeClaude(dir: string, version: string): string {
  fs.mkdirSync(dir, { recursive: true });
  const script = path.join(dir, 'fake-claude.js');
  fs.writeFileSync(script, BODY);
  const bin = path.join(dir, 'claude');
  fs.writeFileSync(
    bin,
    [
      '#!/bin/sh',
      `if [ "$1" = "--version" ]; then echo "${version} (Claude Code)"; exit 0; fi`,
      `exec "${process.execPath}" "${script}" "$@"`,
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
  return bin;
}
