/**
 * The folder of a script that fills a dashboard with example data: its own, and never that of a bot that runs.
 *
 * A shell that a bot started carries that bot's `SOMA_CONFIG_DIR`, and everything under `src/` keeps its data in
 * `<SOMA_CONFIG_DIR>/data` (`env-paths`). A script that just takes it writes its example people into the live sessions
 * (2026-12-29: `projects-page-server.ts` did, on a dev bot). Call this before anything of `src/` is loaded.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

/** Left in a folder that this took, so that the script can be run on it again. */
const OURS = '.scratch-folder';

/** Where a path really is, also when its last parts are not made yet. */
function realOf(folder: string): string {
  if (fs.existsSync(folder)) return fs.realpathSync(folder);
  const parent = path.dirname(folder);
  return parent === folder ? folder : path.join(realOf(parent), path.basename(folder));
}

function isTemporary(folder: string): boolean {
  if (!path.isAbsolute(folder)) return false;
  const real = realOf(folder);
  return [os.tmpdir(), '/tmp'].some((root) => fs.existsSync(root) && real.startsWith(fs.realpathSync(root) + path.sep));
}

/** Refuses any folder but a temporary one that no bot has used, and points all that keeps data at it. */
export function useScratchFolder(env: NodeJS.ProcessEnv = process.env): void {
  const config = env.SOMA_CONFIG_DIR ?? '';
  const data = env.SOMA_DATA_DIR?.trim() || path.join(config, 'data');
  if (!isTemporary(config) || !isTemporary(data)) {
    throw new Error(
      `This script writes example data. Set SOMA_CONFIG_DIR to a temporary folder of its own; it is ${config || 'not set'}, and the data would go to ${data}.`,
    );
  }
  const mark = path.join(data, OURS);
  if (fs.existsSync(path.join(data, 'sessions.json')) && !fs.existsSync(mark)) {
    throw new Error(`${data} has a sessions.json that this script did not write. Take an empty folder.`);
  }
  // What reads this one instead is sent to the same place, as `src/index.ts` does; so are the files that are kept in the
  // machine's temporary folder, like the permission prompts.
  env.DATA_DIR = data;
  env.TMPDIR = path.join(data, 'tmp');
  fs.mkdirSync(env.TMPDIR, { recursive: true });
  fs.writeFileSync(mark, '');
}
