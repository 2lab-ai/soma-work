#!/usr/bin/env node
/**
 * `soma-agent` (#1528) — the only module that touches the real process: its arguments, environment, home, uid,
 * signals and exit code. Everything else gets them passed in (`main.ts`).
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { main } from './main';

const scriptPath = (() => {
  try {
    return fs.realpathSync(process.argv[1] ?? __filename);
  } catch {
    return __filename;
  }
})();

/**
 * The Node.js the service runs (#1610): the one this process was started with as named — a stable link such as Homebrew's
 * `/opt/homebrew/bin/node`, which still runs after `brew upgrade node` removed the version folder it resolves to — when
 * it was named by an absolute path; else the resolved one.
 */
const execPath = path.isAbsolute(process.argv0) && fs.existsSync(process.argv0) ? process.argv0 : process.execPath;

void main(process.argv.slice(2), {
  env: process.env,
  userHome: os.homedir(),
  uid: process.getuid?.() ?? 0,
  platform: process.platform,
  execPath,
  scriptPath,
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
  stdin: process.stdin,
  pid: process.pid,
  ppid: process.ppid,
  run: (command, args) => {
    const result = spawnSync(command, [...args], { encoding: 'utf8' });
    // A program that is not there answers as a shell would (127): "no crontab program" is not "crontab failed".
    if ((result.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
      return { status: 127, stdout: '', stderr: `${command}: not found` };
    }
    return { status: result.status ?? 1, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
  },
  onAgent: (agent) => {
    // launchd's bootout sends SIGTERM; a terminal sends SIGINT. Either ends every CLI before the agent exits.
    for (const signal of ['SIGTERM', 'SIGINT'] as const) process.once(signal, () => void agent.stop());
  },
}).then((code) => {
  process.exit(code);
});
