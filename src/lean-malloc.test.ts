import { execFileSync, spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { dropLeanMallocEnv, leanMallocEnv } from './lean-malloc';

const TSX = path.join(__dirname, '..', 'node_modules', '.bin', 'tsx');
const SUPERVISOR = path.join(__dirname, 'run-with-rotating-logs.ts');

describe('leanMallocEnv', () => {
  it('adds the setting on macOS and leaves the given map alone', () => {
    const env = { PATH: '/bin' };
    expect(leanMallocEnv(env, 'darwin')).toEqual({ PATH: '/bin', MallocSpaceEfficient: '1' });
    expect(env).toEqual({ PATH: '/bin' });
  });

  it("keeps the operator's own value, so the restart happens once", () => {
    for (const value of ['1', '0']) {
      const env = { MallocSpaceEfficient: value };
      expect(leanMallocEnv(env, 'darwin')).toBe(env);
    }
  });

  it('does nothing on another system', () => {
    const env = { PATH: '/bin' };
    expect(leanMallocEnv(env, 'linux')).toBe(env);
  });
});

describe('dropLeanMallocEnv', () => {
  it('takes only the setting away', () => {
    const env: NodeJS.ProcessEnv = { PATH: '/bin', MallocSpaceEfficient: '1' };
    dropLeanMallocEnv(env);
    expect(env).toEqual({ PATH: '/bin' });
  });

  it('runs before the daemon starts any program: ahead of every import that could', () => {
    const source = fs.readFileSync(path.join(__dirname, 'index.ts'), 'utf-8');
    const drop = source.indexOf('\ndropLeanMallocEnv();\n');
    expect(drop).toBeGreaterThan(-1);
    expect(source.slice(0, drop).match(/^import .*$/gm)).toEqual([
      "import { capAskOf } from '@soma/slack/goal/read';",
      "import { dropLeanMallocEnv } from './lean-malloc';",
      "import { installConsoleRedaction } from './logger';",
    ]);
  });
});

describe.runIf(process.platform === 'darwin')('the supervisor on macOS', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'soma-lean-malloc-'));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('runs itself and the daemon under the setting, in the process launchd started, and still ends the daemon', async () => {
    const out = path.join(dir, 'daemon.json');
    const daemon = path.join(dir, 'daemon.js');
    fs.writeFileSync(
      daemon,
      `process.on('SIGTERM', () => process.exit(5));
       require('fs').writeFileSync(${JSON.stringify(`${out}.part`)}, JSON.stringify({
         setting: process.env.MallocSpaceEfficient, supervisor: process.ppid, args: process.argv.slice(2) }));
       require('fs').renameSync(${JSON.stringify(`${out}.part`)}, ${JSON.stringify(out)});
       setInterval(() => {}, 1000);`,
    );
    const { MallocSpaceEfficient: _unset, ...env } = process.env;
    // tsx's own loader flags, not its launcher: the launcher is one more process in front of the supervisor.
    const loader = path.join(path.dirname(fs.realpathSync(TSX)), 'loader.mjs');
    const child = spawn(process.execPath, ['--import', `file://${loader}`, SUPERVISOR, daemon, 'two words'], {
      cwd: dir,
      env: { ...env, SOMA_LOG_DIR: path.join(dir, 'logs') },
      stdio: 'ignore',
    });
    const ended = new Promise<number | null>((resolve) => child.on('exit', resolve));
    const deadline = Date.now() + 30_000;
    while (!fs.existsSync(out) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));

    expect(JSON.parse(fs.readFileSync(out, 'utf-8'))).toEqual({
      setting: '1',
      supervisor: child.pid,
      args: ['two words'],
    });
    const shown = execFileSync('ps', ['-Eww', '-o', 'command=', '-p', String(child.pid)], { encoding: 'utf-8' });
    expect(shown.includes(' MallocSpaceEfficient=1')).toBe(true);

    child.kill('SIGTERM');
    expect(await ended).toBe(5);
  }, 60_000);
});
