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

/** Refuses any folder but an empty temporary one, or one it took before, and points all that keeps data at it. */
export function useScratchFolder(env: NodeJS.ProcessEnv = process.env): void {
  const config = env.SOMA_CONFIG_DIR ?? '';
  const data = env.SOMA_DATA_DIR?.trim() || path.join(config, 'data');
  // Also what is kept in the machine's temporary folder goes there, like the permission prompts.
  const tmp = path.join(data, 'tmp');
  if (![config, data, tmp].every(isTemporary)) {
    throw new Error(
      `This script writes example data. Set SOMA_CONFIG_DIR to a temporary folder of its own; it is ${config || 'not set'}, and the data would go to ${data}.`,
    );
  }
  const there = fs.existsSync(data) ? fs.readdirSync(data) : [];
  if (there.length && !there.includes(OURS)) {
    throw new Error(`${data} holds what this script did not write. Take an empty folder.`);
  }
  fs.mkdirSync(tmp, { recursive: true });
  if (!there.length) fs.writeFileSync(path.join(data, OURS), '', { flag: 'wx' });
  // Some code reads this one: it is sent to the same place, as `src/index.ts` does.
  env.DATA_DIR = data;
  env.TMPDIR = tmp;
}
