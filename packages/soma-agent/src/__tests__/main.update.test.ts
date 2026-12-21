/**
 * RN-10a (#1675) — `soma-agent run` and a new bundle: the boot guard runs before anything else of the bundle (a start
 * of a bundle on trial past its starts puts the previous one back), and the process comes back from the bundle in
 * place whichever service keeps it running — launchd and systemd start it again after the restart exit code (only when
 * they say they run this very process), the cron/nohup mode starts it itself (detached, its pid where `status` looks)
 * and supervises the start. Services stood in by the command runner; the start by a spawn double.
 */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { processStartTime } from '../cli-processes';
import { EXIT_NOT_REGISTERED, EXIT_OK, EXIT_UPDATE_RESTART } from '../exit-codes';
import { type CliIo, main } from '../main';
import { agentPaths } from '../paths';
import { SUPERVISOR_ENV, type SupervisedChild } from '../restart';
import { readUpdateReport, TRIAL_MAX_BOOTS, updatePaths } from '../self-update';
import type { RunCommand } from '../service';

const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const OLD = Buffer.from('// soma-agent-version: 0.5.0\nold\n');
const NEW = Buffer.from('// soma-agent-version: 0.5.1\nnew\n');
const PID = 424_242;

let userHome: string;
let home: string;
let out: string[];

beforeEach(() => {
  userHome = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'soma-main-update-')));
  home = path.join(userHome, '.soma-agent');
  const update = updatePaths(home);
  fs.mkdirSync(update.bin, { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(home, 'logs'), { recursive: true, mode: 0o700 });
  // A new bundle on trial, out of starts: the next start puts the previous one back.
  fs.writeFileSync(update.bundle, NEW);
  fs.writeFileSync(update.prev, OLD);
  fs.writeFileSync(
    update.trial,
    JSON.stringify({
      version: '0.5.1',
      sha256: sha(NEW),
      prevVersion: '0.5.0',
      prevSha256: sha(OLD),
      startedAt: Date.now(),
      boots: TRIAL_MAX_BOOTS,
    }),
  );
  out = [];
});
afterEach(() => fs.rmSync(userHome, { recursive: true, force: true }));

function io(over: Partial<CliIo>): CliIo {
  return {
    env: { SOMA_AGENT_HOME: home, PATH: '/usr/bin:/bin' },
    userHome,
    uid: 501,
    platform: 'darwin',
    execPath: '/usr/local/bin/node',
    scriptPath: updatePaths(home).bundle,
    stdout: (text) => out.push(text),
    stderr: (text) => out.push(text),
    run: () => ({ status: 1, stdout: '', stderr: '' }),
    pid: PID,
    ppid: 1,
    ...over,
  };
}

const launchdRuns =
  (pid: number): RunCommand =>
  (command, args) =>
    command === 'launchctl' && args[0] === 'print' && String(args[1]).startsWith('gui/')
      ? { status: 0, stdout: `\tpid = ${pid}\n`, stderr: '' }
      : { status: 113, stdout: '', stderr: '' };

const rolledBack = () => {
  expect(fs.readFileSync(updatePaths(home).bundle).equals(OLD)).toBe(true);
  expect(readUpdateReport(updatePaths(home))).toMatchObject({ version: '0.5.1', reason: 'boot-failed' });
};

describe('RN-10a — `run` with a bundle on trial out of starts', () => {
  it('launchd runs this process: the previous bundle goes back and it exits with the restart code (KeepAlive starts it)', async () => {
    expect(await main(['run'], io({ run: launchdRuns(PID) }))).toBe(EXIT_UPDATE_RESTART);
    rolledBack();
  });

  it('systemd runs this process (the unit’s MainPID): the same — Restart=always starts it', async () => {
    const unitDir = path.join(userHome, '.config', 'systemd', 'user');
    fs.mkdirSync(unitDir, { recursive: true });
    fs.writeFileSync(path.join(unitDir, 'soma-agent.service'), '[Service]\n');
    const run: RunCommand = (command, args) => {
      if (command !== 'systemctl') return { status: 1, stdout: '', stderr: '' };
      if (args.includes('--property=MainPID')) return { status: 0, stdout: `${PID}\n`, stderr: '' };
      return { status: 0, stdout: '', stderr: '' };
    };
    expect(await main(['run'], io({ platform: 'linux', run }))).toBe(EXIT_UPDATE_RESTART);
    rolledBack();
  });

  it('cron/nohup (no service runs it): it starts the bundle in place itself, detached, and its pid goes where status looks', async () => {
    const started: Array<{ command: readonly string[]; env: Readonly<Record<string, string | undefined>> }> = [];
    const spawnAgent = (
      command: readonly string[],
      env: Readonly<Record<string, string | undefined>>,
    ): SupervisedChild => {
      started.push({ command, env });
      const pid = 31_337;
      // The started agent comes online (its state.json says so).
      fs.writeFileSync(path.join(home, 'state.json'), JSON.stringify({ version: 1, pid, connection: 'online' }));
      return { pid, exited: new Promise(() => undefined), detach: () => undefined };
    };
    expect(await main(['run'], io({ platform: 'linux', spawnAgent }))).toBe(EXIT_OK);
    rolledBack();
    expect(started).toHaveLength(1);
    expect(started[0].command).toEqual(['/usr/local/bin/node', updatePaths(home).bundle, 'run']);
    expect(started[0].env[SUPERVISOR_ENV]).toBe(String(PID));
    expect(started[0].env.SOMA_AGENT_HOME).toBe(home);
    expect(fs.readFileSync(path.join(home, 'logs', 'service.pid'), 'utf8').trim()).toBe('31337');
  });

  it('a start that does not count: another live agent holds this home (a second copy retrying the lock)', async () => {
    const paths = agentPaths(home);
    fs.mkdirSync(paths.run, { recursive: true, mode: 0o700 });
    // This test process is the live holder; the `run` here is another pid.
    fs.writeFileSync(
      path.join(paths.run, 'agent.lock'),
      JSON.stringify({ pid: process.pid, startedAt: processStartTime(process.pid), token: 'held' }),
    );
    expect(await main(['run'], io({ run: launchdRuns(PID) }))).toBe(EXIT_NOT_REGISTERED);
    expect(fs.readFileSync(updatePaths(home).bundle).equals(NEW)).toBe(true);
    expect(JSON.parse(fs.readFileSync(updatePaths(home).trial, 'utf8')).boots).toBe(TRIAL_MAX_BOOTS);
  });
});

// Review round 1 of #1678 (boot-guard note) — the guard is the first thing a `run` does, before its arguments are even
// read: a new bundle that fails anywhere after that (a usage error, a throw) is counted and, past its starts, rolled back.
describe('RN-10a — the boot guard comes before anything else of `run`', () => {
  it('a new bundle that refuses its own `run` line is still counted and rolled back', async () => {
    expect(await main(['run', '--no-such-flag'], io({ run: launchdRuns(PID) }))).toBe(EXIT_UPDATE_RESTART);
    rolledBack();
  });

  it('a start on trial that then fails (here: not registered) has been counted', async () => {
    const update = updatePaths(home);
    const marker = JSON.parse(fs.readFileSync(update.trial, 'utf8'));
    fs.writeFileSync(update.trial, JSON.stringify({ ...marker, boots: 0 }));
    expect(await main(['run'], io({ run: launchdRuns(PID) }))).toBe(EXIT_NOT_REGISTERED);
    expect(JSON.parse(fs.readFileSync(update.trial, 'utf8')).boots).toBe(1);
  });
});
