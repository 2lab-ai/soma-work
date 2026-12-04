#!/usr/bin/env node
/**
 * `soma-agent` (#1528) — the only module that touches the real process: its arguments, environment, home, uid,
 * signals and exit code. Everything else gets them passed in (`main.ts`).
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import { main } from './main';

const scriptPath = (() => {
  try {
    return fs.realpathSync(process.argv[1] ?? __filename);
  } catch {
    return __filename;
  }
})();

void main(process.argv.slice(2), {
  env: process.env,
  userHome: os.homedir(),
  uid: process.getuid?.() ?? 0,
  platform: process.platform,
  execPath: process.execPath,
  scriptPath,
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
  stdin: process.stdin,
  run: (command, args) => {
    const result = spawnSync(command, [...args], { encoding: 'utf8' });
    return { status: result.status ?? 1, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
  },
  onAgent: (agent) => {
    // launchd's bootout sends SIGTERM; a terminal sends SIGINT. Either ends every CLI before the agent exits.
    for (const signal of ['SIGTERM', 'SIGINT'] as const) process.once(signal, () => void agent.stop());
  },
}).then((code) => {
  process.exit(code);
});
