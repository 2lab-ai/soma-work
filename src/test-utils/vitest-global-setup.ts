/**
 * vitest `globalSetup` — one scratch root per run, removed at teardown, so the
 * per-file scratch dirs created by `vitest-setup.ts` do not pile up in tmpdir.
 *
 * It also fails a run that ends before it is over. A test worker that dies of
 * heap exhaustion can leave vitest's main process with nothing left to wait
 * on (seen on Node 20, CI's): its event loop drains and it exits 0 with no
 * summary, the files after it never run, and CI read that as a pass (#1546).
 * The teardown runs only once the run is over, so an exit before it, with
 * code 0, becomes a failure.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { SCRATCH_ROOT_ENV } from './hermetic-test-env';

/** The process as this rule needs it: its exit, and the code it exits with. */
export interface ExitingProcess {
  on(event: 'exit', listener: (code: number) => void): unknown;
  exitCode?: number | string | null;
}

/**
 * Make an exit with code 0 of `proc` before the returned function is called (the run is over) an exit with code 1,
 * and say why through `warn` (synchronous by default: an exit handler gets no later turn to flush a stream).
 */
export function failExitBeforeRunIsOver(
  proc: ExitingProcess,
  warn: (text: string) => void = (text) => fs.writeSync(2, text),
): () => void {
  let over = false;
  proc.on('exit', (code) => {
    if (over || code !== 0) return;
    warn('\nvitest exited before its run was over (a test worker crashed?): failing the run\n');
    proc.exitCode = 1;
  });
  return () => {
    over = true;
  };
}

/**
 * Run `remove` until it goes through, for up to two seconds. A program of the last test file may still write into the
 * scratch root (a save in the background), and a folder that gets a file while it is emptied cannot be removed;
 * `rmSync`'s own `maxRetries` does not empty it again.
 */
export async function removeOnceQuiet(remove: () => void): Promise<void> {
  for (let triesLeft = 40; ; triesLeft--) {
    try {
      return remove();
    } catch (err) {
      if (triesLeft === 0) throw err;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

export default function setup(): () => Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soma-work-test-run-'));
  process.env[SCRATCH_ROOT_ENV] = root;
  const runIsOver = failExitBeforeRunIsOver(process);
  return () => {
    runIsOver();
    return removeOnceQuiet(() => fs.rmSync(root, { recursive: true, force: true }));
  };
}
