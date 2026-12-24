import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const READY = `send({ type: 'ready', model: 'large-v3-turbo', device: 'mps', backend: 'mlx' });`;

/**
 * A program to run in place of python3 that speaks the worker's line protocol (services/a2t/worker.py) — no model.
 * The bodies are JavaScript with `send(message)`; onRequest also has the request as `r`.
 */
export function fakePython(bodies: { onRequest?: string; onStart?: string; onCheck?: string } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'a2t-fake-'));
  const path = join(dir, 'python');
  const runs = join(dir, 'runs');
  writeFileSync(
    path,
    `#!/usr/bin/env node
const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
const check = process.argv.includes('--check');
require('fs').appendFileSync(${JSON.stringify(runs)}, (check ? 'check ' : 'worker ') + process.pid + '\\n');
if (check) {
  ${bodies.onCheck ?? `send({ type: 'ok' });`}
} else {
  require('readline').createInterface({ input: process.stdin }).on('line', (line) => {
    const r = JSON.parse(line);
    ${bodies.onRequest ?? `send({ type: 'result', text: 'ok' });`}
  });
  ${bodies.onStart ?? READY}
}
`,
  );
  chmodSync(path, 0o755);
  const of = (kind: string) =>
    (existsSync(runs) ? readFileSync(runs, 'utf8') : '')
      .split('\n')
      .filter((l) => l.startsWith(`${kind} `))
      .map((l) => Number(l.split(' ')[1]));
  return {
    path,
    /** Process ids, in the order they started. */
    workers: () => of('worker'),
    checks: () => of('check'),
  };
}

export function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
