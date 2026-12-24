import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** The model's files are on disk: in a folder of its own, next to the program. */
const FOUND = `const folder = __filename + '.model';
  require('fs').mkdirSync(folder, { recursive: true });
  send({ type: 'ok', backend: 'mlx', path: folder });`;
const READY = `send({ type: 'ready', model: 'large-v3-turbo', device: 'mps', backend: 'mlx' });`;

/**
 * A program to run in place of python3 that speaks the worker's line protocol (services/a2t/worker.py) — no model.
 * The bodies are JavaScript with `send(message)` and `when(name, fn)` (once the test calls `go(name)`); onRequest also
 * has the request as `r`. onCheck may run `found()`: the default answer of a check.
 */
export function fakePython(bodies: { onRequest?: string; onStart?: string; onCheck?: string } = {}) {
  // As the program itself sees it: the temp folder is behind a link on macOS.
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'a2t-fake-')));
  const path = join(dir, 'python');
  const runs = join(dir, 'runs');
  writeFileSync(
    path,
    `#!/usr/bin/env node
const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
const when = (name, fn) => {
  const t = setInterval(() => { if (require('fs').existsSync(__filename + '.' + name)) { clearInterval(t); fn(); } }, 5);
};
const found = () => { ${FOUND} };
const check = process.argv.includes('--check');
require('fs').appendFileSync(${JSON.stringify(runs)}, (check ? 'check ' : 'worker ') + process.pid + '\\n');
if (check) {
  ${bodies.onCheck ?? 'found();'}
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
    /** Where a check finds the model. */
    model: `${path}.model`,
    go: (name: string) => writeFileSync(`${path}.${name}`, ''),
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
