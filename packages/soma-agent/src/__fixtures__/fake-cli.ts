/**
 * A stand-in Claude Code CLI for the node agent's tests (#1528): a shell script that answers `--version` like the real
 * binary (`<version> (Claude Code)`) and otherwise runs a small Node program in one of three modes:
 *
 *   echo      — copies stdin to stdout (a turn whose bytes can be checked end to end)
 *   env       — prints its env, cwd and the rest of its arguments as one JSON line
 *   tree      — starts a `sleep` child, prints `{pid, child}` and runs until killed (a CLI with a tree to end)
 *   stubborn  — ignores SIGTERM; starts a `sleep` child that ignores it too, in a process group of its own (same
 *               session), prints `{pid, child}` and runs until killed (what only a session-wide SIGKILL ends)
 *   mark <file> <runDir> — writes `<file>` at start (proof the binary ran), noting whether the agent had recorded
 *               this process (a `<runDir>/turn-<runId>.json` naming its pid as spawned) by then; then copies stdin to
 *               stdout
 *   flood <MB> — writes that many MiB to stdout, then exits
 *   helper [stubborn | busy] — starts a `sleep` child in a session of its own with an empty env (no turn marker), prints
 *               `{pid, child}` and runs until killed; `stubborn`: the child ignores SIGTERM; `busy`: runs a command of
 *               a quarter of a second every two seconds besides
 *   marker    — prints `{pid, marker}` (its `SOMA_NODE_TURN`), then runs until its stdin ends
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
} else if (mode === 'helper') {
  const { spawn } = require('node:child_process');
  const [command, args] = process.argv[3] === 'stubborn'
    ? ['/usr/bin/perl', ['-e', '$SIG{TERM} = "IGNORE"; exec "/bin/sleep", "63"']]
    : ['/bin/sleep', ['63']];
  const child = spawn(command, args, { stdio: 'ignore', detached: true, env: {} });
  process.stdout.write(JSON.stringify({ pid: process.pid, child: child.pid }) + '\\n');
  setInterval(() => process.argv[3] === 'busy' && spawn('/bin/sleep', ['0.3'], { stdio: 'ignore' }), 2000);
} else if (mode === 'stubborn') {
  const { spawn } = require('node:child_process');
  process.on('SIGTERM', () => {});
  // perl setpgrp: a group of its own, still in this session — a group kill misses it, a session sweep does not. It
  // ignores SIGTERM too (an ignored signal stays ignored across exec): only SIGKILL ends it.
  const child = spawn('perl', ['-e', '$SIG{TERM} = "IGNORE"; setpgrp(0, 0); exec "sleep", "62"'], { stdio: 'ignore' });
  process.stdout.write(JSON.stringify({ pid: process.pid, child: child.pid }) + '\\n');
  setInterval(() => {}, 1000);
} else if (mode === 'mark') {
  const fs = require('node:fs');
  const dir = process.argv[4];
  const recorded = fs.readdirSync(dir).some((name) => {
    if (!/^turn-[0-9a-f]{32}\\.json$/.test(name)) return false;
    try {
      const record = JSON.parse(fs.readFileSync(require('node:path').join(dir, name), 'utf8'));
      return record.state === 'spawned' && record.pid === process.pid;
    } catch {
      return false;
    }
  });
  fs.writeFileSync(process.argv[3], recorded ? 'recorded' : 'not recorded');
  process.stdin.pipe(process.stdout);
} else if (mode === 'marker') {
  process.stdout.write(JSON.stringify({ pid: process.pid, marker: process.env.SOMA_NODE_TURN || null }) + '\\n');
  process.stdin.on('end', () => process.exit(0));
  process.stdin.resume();
} else if (mode === 'flood') {
  const chunk = Buffer.alloc(1024 * 1024, 'x');
  let left = Number(process.argv[3]);
  const write = () => {
    while (left > 0) {
      left -= 1;
      if (!process.stdout.write(chunk)) return process.stdout.once('drain', write);
    }
    process.stdout.end();
  };
  write();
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
