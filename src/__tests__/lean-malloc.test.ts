import { type ChildProcess, execFileSync, spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { dropLeanMallocEnv, leanMallocEnv } from '../lean-malloc';

const TSX = path.join(__dirname, '../../node_modules/.bin/tsx');
const SUPERVISOR = path.join(__dirname, '../run-with-rotating-logs.ts');
/** What the supervisor starts every daemon with. */
const FLAGS = ['--max-semi-space-size=8'];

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
    const source = fs.readFileSync(path.join(__dirname, '../index.ts'), 'utf-8');
    const drop = source.indexOf('\ndropLeanMallocEnv();\n');
    expect(drop).toBeGreaterThan(-1);
    expect(source.slice(0, drop).match(/^import .*$/gm)).toEqual([
      "import { capAskOf } from '@soma/slack/goal/read';",
      "import { dropLeanMallocEnv } from './lean-malloc';",
      "import { installConsoleRedaction } from './logger';",
    ]);
  });
});

describe.skipIf(process.platform === 'win32')('the supervisor', () => {
  const onMac = process.platform === 'darwin';
  let dir: string;
  let supervisor: ChildProcess;
  let ended: Promise<number | null>;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'soma-lean-malloc-'));
  });
  afterEach(async () => {
    supervisor.kill('SIGTERM');
    await ended;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /** Starts the real supervisor over a daemon that writes down what it was given; resolves with that. */
  async function start(operatorEnv: NodeJS.ProcessEnv = {}): Promise<unknown> {
    const out = path.join(dir, 'daemon.json');
    const daemon = path.join(dir, 'daemon.js');
    fs.writeFileSync(
      daemon,
      `process.on('SIGTERM', () => process.exit(5));
       require('fs').writeFileSync(${JSON.stringify(`${out}.part`)}, JSON.stringify({
         setting: process.env.MallocSpaceEfficient, supervisor: process.ppid, flags: process.execArgv,
         args: process.argv.slice(2) }));
       require('fs').renameSync(${JSON.stringify(`${out}.part`)}, ${JSON.stringify(out)});
       setInterval(() => {}, 1000);`,
    );
    const { MallocSpaceEfficient: _unset, ...env } = process.env;
    // tsx's own loader, not its launcher: the launcher is one more process in front of the supervisor.
    const loader = path.join(path.dirname(fs.realpathSync(TSX)), 'loader.mjs');
    supervisor = spawn(process.execPath, ['--import', `file://${loader}`, SUPERVISOR, daemon, 'two words'], {
      cwd: dir,
      env: {
        ...env,
        SOMA_LOG_DIR: path.join(dir, 'logs'),
        ...operatorEnv,
      },
      stdio: 'ignore',
    });
    ended = new Promise((resolve) => supervisor.on('exit', resolve));
    const deadline = Date.now() + 30_000;
    while (!fs.existsSync(out) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    return JSON.parse(fs.readFileSync(out, 'utf-8'));
  }

  it('starts the daemon under both settings, stays the process launchd started, and still ends the daemon', async () => {
    const setting = onMac ? '1' : undefined;
    expect(await start()).toEqual({ setting, supervisor: supervisor.pid, flags: FLAGS, args: ['two words'] });
    supervisor.kill('SIGTERM');
    expect(await ended).toBe(5);
  }, 60_000);

  it.runIf(onMac && typeof process.execve === 'function')(
    'runs under the setting itself',
    async () => {
      await start();
      const shown = execFileSync('ps', ['-Eww', '-o', 'command=', '-p', String(supervisor.pid)], { encoding: 'utf-8' });
      expect(shown.includes(' MallocSpaceEfficient=1')).toBe(true);
    },
    60_000,
  );

  it("keeps the operator's own values", async () => {
    const operatorEnv = { MallocSpaceEfficient: '0', NODE_OPTIONS: '--conditions=own "--max_semi_space_size=32"' };
    expect(await start(operatorEnv)).toEqual({
      setting: '0',
      supervisor: supervisor.pid,
      flags: [],
      args: ['two words'],
    });
  }, 60_000);

  it("takes no text inside another of the operator's options for a size", async () => {
    const operatorEnv = {
      NODE_OPTIONS: '--conditions=own--max-semi-space-size=1 --conditions="own --max-semi-space-size=1"',
    };
    expect(await start(operatorEnv)).toMatchObject({ flags: FLAGS });
  }, 60_000);
});
