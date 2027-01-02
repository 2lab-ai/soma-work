/**
 * The agent stays up as a launchd *user* agent (#1528): `~/Library/LaunchAgents/ai.2lab.soma-agent.plist`, loaded into
 * the user's own `gui/<uid>` domain — no sudo, nothing under /Library, no system domain. The plist starts it at login,
 * keeps it alive while the node's credentials exist (so a revoked node, whose credentials the agent deleted, is not
 * restarted), and logs to `~/.soma-agent/logs/`. `uninstall` boots it out and removes the plist, the credentials and
 * the cache; the work root stays unless asked for.
 *
 * launchctl itself is not run here (CI): a recording runner stands in, and the commands are asserted. The real
 * install → status → uninstall on a Mac is the PR's receipt.
 */
import { execFileSync, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AgentLockError, acquireAgentLock, createCliProcessLedger, processStartTime } from '../cli-processes';
import { writeCredentials } from '../credentials';
import {
  installService,
  isServiceLoaded,
  launchAgentSpec,
  launchdControl,
  type RunCommand,
  renderLaunchAgentPlist,
  ServiceError,
  servicePid,
  uninstallService,
} from '../launchd';
import { markAgentHome } from '../ownership';
import { agentPaths, launchAgentPlistPath, SERVICE_LABEL } from '../paths';
import { createTurnReportStore } from '../turn-reports';

let root: string;
let userHome: string;

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'soma-agent-launchd-')));
  userHome = path.join(root, 'home');
  fs.mkdirSync(userHome);
});
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

/** A launchctl stand-in: records every command; `loaded` says whether the service is in the domain right now. */
function recorder(initiallyLoaded = false) {
  const calls: string[][] = [];
  let loaded = initiallyLoaded;
  const run: RunCommand = (command, args) => {
    calls.push([command, ...args]);
    if (command !== 'launchctl') return { status: 127, stdout: '', stderr: 'unexpected command' };
    const [verb] = args;
    if (verb === 'print')
      return loaded
        ? { status: 0, stdout: 'state = running', stderr: '' }
        : { status: 113, stdout: '', stderr: 'Could not find service' };
    if (verb === 'bootout') {
      const was = loaded;
      loaded = false;
      return was ? { status: 0, stdout: '', stderr: '' } : { status: 3, stdout: '', stderr: 'No such process' };
    }
    if (verb === 'bootstrap') {
      loaded = true;
      return { status: 0, stdout: '', stderr: '' };
    }
    return { status: 1, stdout: '', stderr: 'unknown verb' };
  };
  return { calls, run, isLoaded: () => loaded };
}

function registered(paths = agentPaths(path.join(userHome, '.soma-agent'))) {
  fs.mkdirSync(path.join(userHome, 'soma-work'), { recursive: true, mode: 0o700 });
  // What register leaves: the home, the agent's marker in it, the credentials.
  fs.mkdirSync(paths.home, { recursive: true, mode: 0o700 });
  markAgentHome(paths, true);
  writeCredentials(paths, {
    version: 1,
    nodeId: 'node_abc',
    url: 'https://soma.example.com',
    name: 'mac',
    workRoot: path.join(userHome, 'soma-work'),
    publicKey: 'pub',
    privateKey: 'priv',
    registeredAt: '2026-11-30T00:00:00.000Z',
  });
  return paths;
}

const PROGRAM = ['/usr/local/bin/node', '/opt/soma-agent/dist/cli.js', 'run'];

/** A process that stands for an agent (launchd's, or one run in the foreground), with its start time. */
async function standIn(): Promise<{ pid: number; startedAt: string; kill: () => void }> {
  const child = spawn('sleep', ['30'], { stdio: 'ignore' });
  let startedAt: string | undefined;
  for (let i = 0; i < 100 && !startedAt; i += 1) {
    startedAt = processStartTime(child.pid as number);
    if (!startedAt) await new Promise((r) => setTimeout(r, 20));
  }
  return { pid: child.pid as number, startedAt: startedAt as string, kill: () => child.kill('SIGKILL') };
}

function credentialsWithWorkRoot(paths: ReturnType<typeof agentPaths>, workRoot: string) {
  writeCredentials(paths, {
    version: 1,
    nodeId: 'node_abc',
    url: 'https://soma.example.com',
    name: 'mac',
    workRoot,
    publicKey: 'pub',
    privateKey: 'priv',
    registeredAt: '2026-11-30T00:00:00.000Z',
  });
}

describe('launchd user agent', { timeout: 30_000 }, () => {
  it('renders a user LaunchAgent: label, program, start at load, kept alive while registered, logs in the agent home', () => {
    const paths = agentPaths(path.join(userHome, '.soma-agent'));
    const spec = launchAgentSpec({ paths, programArguments: PROGRAM, environment: { PATH: '/usr/bin:/bin' } });
    const plist = renderLaunchAgentPlist(spec);
    expect(SERVICE_LABEL).toBe('ai.2lab.soma-agent');
    expect(plist).toContain('<key>Label</key>\n  <string>ai.2lab.soma-agent</string>');
    expect(plist).toContain(
      '<key>ProgramArguments</key>\n  <array>\n    <string>/usr/local/bin/node</string>\n    <string>/opt/soma-agent/dist/cli.js</string>\n    <string>run</string>\n  </array>',
    );
    expect(plist).toContain('<key>RunAtLoad</key>\n  <true/>');
    // Loadable both into a login session (`gui/<uid>`, Aqua) and into the user's own domain over a remote login
    // (`user/<uid>`, Background): without Background, launchd refuses the latter with 5.
    expect(plist).toContain(
      '<key>LimitLoadToSessionType</key>\n  <array>\n    <string>Aqua</string>\n    <string>Background</string>\n  </array>',
    );
    expect(allowsBackgroundSession(plist)).toBe(true);
    expect(plist).toContain(
      `<key>KeepAlive</key>\n  <dict>\n    <key>PathState</key>\n    <dict>\n      <key>${paths.credentials}</key>\n      <true/>\n    </dict>\n  </dict>`,
    );
    expect(plist).toContain(`<key>StandardOutPath</key>\n  <string>${path.join(paths.logs, 'agent.out.log')}</string>`);
    expect(plist).toContain(
      `<key>StandardErrorPath</key>\n  <string>${path.join(paths.logs, 'agent.err.log')}</string>`,
    );
    expect(plist).toContain(`<key>SOMA_AGENT_HOME</key>\n      <string>${paths.home}</string>`);
    expect(plist).toContain('<key>PATH</key>\n      <string>/usr/bin:/bin</string>');
    expect(plist).not.toMatch(/sudo|UserName|GroupName|LaunchDaemons/);
    if (process.platform === 'darwin') {
      const file = path.join(root, 'check.plist');
      fs.writeFileSync(file, plist);
      expect(execFileSync('plutil', ['-lint', file], { encoding: 'utf8' })).toContain('OK');
    }
  });

  it('escapes XML in every value', () => {
    const paths = agentPaths(path.join(userHome, 'a&b <c>'));
    const plist = renderLaunchAgentPlist(
      launchAgentSpec({ paths, programArguments: ['/n', '/x&y.js', 'run'], environment: { PATH: '/a<b' } }),
    );
    expect(plist).toContain('/x&amp;y.js');
    expect(plist).toContain('/a&lt;b');
    expect(plist).toContain('a&amp;b &lt;c&gt;');
    expect(plist).not.toContain('a&b <c>');
  });

  it('installs into the user domain: writes the plist under ~/Library/LaunchAgents and bootstraps gui/<uid>', async () => {
    const paths = registered();
    const launchctl = recorder(false);
    const result = await installService({
      paths,
      userHome,
      uid: 501,
      programArguments: PROGRAM,
      environment: { PATH: '/usr/bin:/bin' },
      run: launchctl.run,
    });
    const plistPath = launchAgentPlistPath(userHome);
    expect(plistPath).toBe(path.join(userHome, 'Library', 'LaunchAgents', 'ai.2lab.soma-agent.plist'));
    expect(result.plistPath).toBe(plistPath);
    expect(fs.readFileSync(plistPath, 'utf8')).toBe(
      renderLaunchAgentPlist(
        launchAgentSpec({ paths, programArguments: PROGRAM, environment: { PATH: '/usr/bin:/bin' } }),
      ),
    );
    expect(fs.statSync(plistPath).mode & 0o777).toBe(0o644);
    expect(fs.statSync(paths.logs).mode & 0o777).toBe(0o700);
    expect(launchctl.calls).toEqual([
      ['launchctl', 'print', 'gui/501/ai.2lab.soma-agent'],
      ['launchctl', 'print', 'user/501/ai.2lab.soma-agent'],
      ['launchctl', 'bootstrap', 'gui/501', plistPath],
    ]);
    expect(launchctl.isLoaded()).toBe(true);
    // No privilege anywhere: no sudo, no system domain, nothing outside the user's home.
    for (const call of launchctl.calls) {
      expect(call[0]).not.toBe('sudo');
      expect(call.join(' ')).not.toMatch(/\bsystem\b|\/Library\/LaunchDaemons/);
    }
  });

  it('replaces a loaded agent: boots it out, waits until it is gone, then bootstraps the new plist', async () => {
    const paths = registered();
    const launchctl = recorder(true);
    await installService({
      paths,
      userHome,
      uid: 501,
      programArguments: PROGRAM,
      environment: {},
      run: launchctl.run,
      sleep: async () => undefined,
    });
    // Every domain booted out (review R1 of #1616), then gone from both before the bootstrap.
    expect(launchctl.calls.map((call) => call[1])).toEqual([
      'print',
      'bootout',
      'bootout',
      'print',
      'print',
      'bootstrap',
    ]);
    expect(launchctl.calls[1]).toEqual(['launchctl', 'bootout', 'gui/501/ai.2lab.soma-agent']);
  });

  it('refuses to install a node that is not registered', async () => {
    const paths = agentPaths(path.join(userHome, '.soma-agent'));
    const launchctl = recorder(false);
    const error = await installService({
      paths,
      userHome,
      uid: 501,
      programArguments: PROGRAM,
      environment: {},
      run: launchctl.run,
    }).catch((e) => e);
    expect(error).toBeInstanceOf(ServiceError);
    expect(launchctl.calls).toEqual([]);
    expect(fs.existsSync(launchAgentPlistPath(userHome))).toBe(false);
  });

  it('reports a bootstrap launchd refuses', async () => {
    const paths = registered();
    const run: RunCommand = (_c, args) =>
      args[0] === 'bootstrap'
        ? { status: 5, stdout: '', stderr: 'Bootstrap failed: 5: Input/output error' }
        : { status: 113, stdout: '', stderr: '' };
    const error = await installService({
      paths,
      userHome,
      uid: 501,
      programArguments: PROGRAM,
      environment: {},
      run,
    }).catch((e) => e);
    expect(error).toBeInstanceOf(ServiceError);
    expect(error.message).toMatch(/Input\/output error/);
  });

  it('uninstalls: boots out, removes the plist, the credentials and the cache, keeps the work root', async () => {
    const paths = registered();
    const launchctl = recorder(false);
    await installService({ paths, userHome, uid: 501, programArguments: PROGRAM, environment: {}, run: launchctl.run });
    for (const dir of [paths.cliCache, paths.run]) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(paths.cliCache, 'marker'), 'x');
    fs.writeFileSync(paths.state, '{}');
    fs.writeFileSync(paths.config, '{}');
    fs.writeFileSync(path.join(paths.logs, 'agent.out.log'), 'log');
    fs.writeFileSync(path.join(userHome, 'soma-work', 'keep.txt'), 'work');
    launchctl.calls.length = 0;

    const result = await uninstallService({
      paths,
      userHome,
      uid: 501,
      run: launchctl.run,
      sleep: async () => undefined,
    });
    expect(launchctl.calls[0]).toEqual(['launchctl', 'bootout', 'gui/501/ai.2lab.soma-agent']);
    expect(launchctl.isLoaded()).toBe(false);
    expect(fs.existsSync(launchAgentPlistPath(userHome))).toBe(false);
    expect(fs.existsSync(paths.home)).toBe(false);
    expect(fs.readFileSync(path.join(userHome, 'soma-work', 'keep.txt'), 'utf8')).toBe('work');
    expect(result.workRootKept).toBe(path.join(userHome, 'soma-work'));
  });

  it('removes the work root only when asked, and never the home or the root folder', async () => {
    const paths = registered();
    const launchctl = recorder(false);
    await uninstallService({
      paths,
      userHome,
      uid: 501,
      run: launchctl.run,
      removeWorkRoot: true,
      sleep: async () => undefined,
    });
    expect(fs.existsSync(path.join(userHome, 'soma-work'))).toBe(false);

    for (const workRoot of [userHome, '/', paths.home]) {
      writeCredentials(paths, {
        version: 1,
        nodeId: 'node_abc',
        url: 'https://soma.example.com',
        name: 'mac',
        workRoot,
        publicKey: 'pub',
        privateKey: 'priv',
        registeredAt: '2026-11-30T00:00:00.000Z',
      });
      const error = await uninstallService({
        paths,
        userHome,
        uid: 501,
        run: launchctl.run,
        removeWorkRoot: true,
        sleep: async () => undefined,
      }).catch((e) => e);
      expect(error).toBeInstanceOf(ServiceError);
      expect(fs.existsSync(paths.credentials)).toBe(true);
    }
    expect(fs.existsSync(userHome)).toBe(true);
  });

  it('uninstalls the agent launchd runs: boots it out, waits until its lock is let go, then removes', async () => {
    const paths = registered();
    // The launchd job: a process holding the agent home's lock.
    const job = spawn('sleep', ['30'], { stdio: 'ignore' });
    let startedAt: string | undefined;
    for (let i = 0; i < 100 && !startedAt; i += 1) {
      startedAt = processStartTime(job.pid as number);
      if (!startedAt) await new Promise((r) => setTimeout(r, 20));
    }
    fs.mkdirSync(paths.run, { recursive: true });
    fs.writeFileSync(path.join(paths.run, 'agent.lock'), JSON.stringify({ pid: job.pid, startedAt, token: 'job' }));
    let loaded = true;
    let credentialsWhileStopping: boolean | undefined;
    const run: RunCommand = (_command, args) => {
      if (args[0] === 'print') {
        return loaded
          ? { status: 0, stdout: `\tstate = running\n\tpid = ${job.pid}\n`, stderr: '' }
          : { status: 113, stdout: '', stderr: '' };
      }
      if (args[0] === 'bootout') {
        loaded = false;
        // launchd's SIGTERM: the agent stops a moment later and lets its lock go — until then nothing is removed.
        setTimeout(() => {
          credentialsWhileStopping = fs.existsSync(paths.credentials);
          job.kill('SIGTERM');
        }, 300);
        return { status: 0, stdout: '', stderr: '' };
      }
      return { status: 0, stdout: '', stderr: '' };
    };
    try {
      await uninstallService({ paths, userHome, uid: 501, run, sleep: (ms) => new Promise((r) => setTimeout(r, ms)) });
    } finally {
      job.kill('SIGKILL');
    }
    expect(credentialsWhileStopping).toBe(true);
    expect(fs.existsSync(paths.home)).toBe(false);
  });

  it('launchd’s agent lets go after the bootout and a foreground run takes the home first: uninstall refuses, the run keeps its files', async () => {
    const paths = registered();
    const job = await standIn();
    const foreground = await standIn();
    fs.mkdirSync(paths.run, { recursive: true });
    fs.writeFileSync(
      path.join(paths.run, 'agent.lock'),
      JSON.stringify({ pid: job.pid, startedAt: job.startedAt, token: 'job' }),
    );
    const runFile = path.join(paths.run, `turn-${'e'.repeat(32)}.json`);
    let loaded = true;
    const run: RunCommand = (_command, args) => {
      if (args[0] === 'print') {
        return loaded
          ? { status: 0, stdout: `\tstate = running\n\tpid = ${job.pid}\n`, stderr: '' }
          : { status: 113, stdout: '', stderr: '' };
      }
      if (args[0] === 'bootout') {
        loaded = false;
        // launchd's agent stops and lets its lock go — and a `soma-agent run` started by hand takes it right then,
        // with a turn of its own on disk.
        job.kill();
        fs.rmSync(path.join(paths.run, 'agent.lock'));
        acquireAgentLock(paths.run, { self: { pid: foreground.pid, startedAt: foreground.startedAt } });
        fs.writeFileSync(runFile, '{"the":"foreground run’s turn"}');
      }
      return { status: 0, stdout: '', stderr: '' };
    };
    try {
      const error = await uninstallService({
        paths,
        userHome,
        uid: 501,
        run,
        sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      }).catch((e: Error) => e);
      expect(error).toBeInstanceOf(ServiceError);
      for (const kept of [paths.credentials, runFile, path.join(paths.home, 'owned.json')]) {
        expect(fs.existsSync(kept), kept).toBe(true);
      }
      expect(JSON.parse(fs.readFileSync(path.join(paths.run, 'agent.lock'), 'utf8')).pid).toBe(foreground.pid);
    } finally {
      job.kill();
      foreground.kill();
    }
  });

  it('no agent holds the home: uninstall takes its lock first and removes under it — a run that starts meanwhile is refused', async () => {
    const paths = registered();
    const contender = await standIn();
    let refusedMeanwhile: unknown;
    let credentialsWhileLocked: boolean | undefined;
    try {
      await uninstallService({
        paths,
        userHome,
        uid: 501,
        run: recorder(false).run,
        sleep: async () => undefined,
        onLocked: () => {
          credentialsWhileLocked = fs.existsSync(paths.credentials);
          try {
            acquireAgentLock(paths.run, { self: { pid: contender.pid, startedAt: contender.startedAt } });
          } catch (error) {
            refusedMeanwhile = error;
          }
        },
      });
    } finally {
      contender.kill();
    }
    expect(credentialsWhileLocked).toBe(true);
    expect(refusedMeanwhile).toBeInstanceOf(AgentLockError);
    expect(fs.existsSync(paths.home)).toBe(false);
  });

  it('removes everything of the agent’s under the lock: when only the lock is left, uninstall still holds it', async () => {
    const paths = registered();
    fs.mkdirSync(paths.run, { recursive: true });
    fs.writeFileSync(path.join(paths.run, 'launch-gate.sh'), '#!/bin/sh\n');
    const contender = await standIn();
    let left: string[] | undefined;
    let refusedAtTheEnd: unknown;
    try {
      await uninstallService({
        paths,
        userHome,
        uid: 501,
        run: recorder(false).run,
        sleep: async () => undefined,
        onRemoved: () => {
          left = fs.readdirSync(paths.home, { recursive: true }).map(String).sort();
          try {
            acquireAgentLock(paths.run, { self: { pid: contender.pid, startedAt: contender.startedAt } });
          } catch (error) {
            refusedAtTheEnd = error;
          }
        },
      });
    } finally {
      contender.kill();
    }
    expect(left).toEqual(['run', path.join('run', 'agent.lock')]);
    expect(refusedAtTheEnd).toBeInstanceOf(AgentLockError);
    expect(fs.existsSync(paths.home)).toBe(false);
  });

  it('a work root reached through a link: what is deleted is the folder it names, the one that was checked', async () => {
    const paths = registered();
    const sessions = path.join(root, 'sessions');
    fs.mkdirSync(sessions);
    fs.writeFileSync(path.join(sessions, 'session.txt'), 'x');
    fs.symlinkSync(sessions, path.join(userHome, 'work-link'));
    credentialsWithWorkRoot(paths, path.join(userHome, 'work-link'));
    await uninstallService({
      paths,
      userHome,
      uid: 501,
      run: recorder(false).run,
      removeWorkRoot: true,
      sleep: async () => undefined,
    });
    expect(fs.existsSync(sessions)).toBe(false);
    expect(fs.existsSync(userHome)).toBe(true);
  });

  it('refuses a work root that is the user home, the agent home or a folder above them under another name — a case-only spelling, a link — and keeps them', async () => {
    const paths = registered();
    fs.writeFileSync(path.join(userHome, 'keep.txt'), 'mine');
    const aliases: string[] = [];
    // The same folder spelled with other case, on a case-insensitive volume (the macOS default).
    if (fs.existsSync(path.join(root, 'HOME'))) aliases.push(path.join(root, 'HOME'));
    // A link to the user home; a path through a link to the folder above it; that folder by a link; the agent home
    // through it.
    fs.symlinkSync(userHome, path.join(root, 'home-link'));
    fs.symlinkSync(root, path.join(root, 'up'));
    aliases.push(
      path.join(root, 'home-link'),
      path.join(root, 'up', 'home'),
      path.join(root, 'up'),
      path.join(root, 'up', 'home', '.soma-agent'),
    );
    if (process.platform === 'darwin') expect(aliases).toContain(path.join(root, 'HOME'));
    for (const workRoot of aliases) {
      credentialsWithWorkRoot(paths, workRoot);
      const error = await uninstallService({
        paths,
        userHome,
        uid: 501,
        run: recorder(false).run,
        removeWorkRoot: true,
        sleep: async () => undefined,
      }).catch((e: Error) => e);
      expect(error, workRoot).toBeInstanceOf(ServiceError);
      expect(fs.readFileSync(path.join(userHome, 'keep.txt'), 'utf8')).toBe('mine');
      expect(fs.existsSync(paths.credentials), workRoot).toBe(true);
    }
  });

  it('a turn an agent left running that uninstall cannot confirm ended: refused — the records, the credentials and the rest kept', async () => {
    const paths = registered();
    const launchctl = recorder(false);
    await installService({ paths, userHome, uid: 501, programArguments: PROGRAM, environment: {}, run: launchctl.run });
    const ledger = createCliProcessLedger(paths.run);
    ledger.record({
      runId: '1'.repeat(32),
      pid: 2 ** 22 + 4600,
      startedAt: 'Mon Nov 30 10:00:00 2026',
      sessionKey: 'sess-left',
      turnId: 'left-1',
      channelId: 'ch_left',
      marker: 'marker-left',
      turnStartedAt: Date.now() - 5_000,
    });
    const before = fs.readdirSync(paths.home, { recursive: true }).map(String).sort();
    const error = await uninstallService({
      paths,
      userHome,
      uid: 501,
      run: launchctl.run,
      sleep: async () => undefined,
      // The marker scan fails: the turn cannot be confirmed ended.
      processes: {
        table: async () => [],
        listSession: async () => [],
        findMarked: async () => {
          throw new Error('injected: the marker scan fails');
        },
      },
    }).catch((e: Error) => e);
    expect(error).toBeInstanceOf(ServiceError);
    expect((error as Error).message).toMatch(/could not be confirmed/);
    expect(fs.readdirSync(paths.home, { recursive: true }).map(String).sort()).toEqual(before);
    expect(ledger.list()).toMatchObject([{ sessionKey: 'sess-left' }]);
    expect(fs.existsSync(launchAgentPlistPath(userHome))).toBe(true);
  });

  it('a turn uninstall confirms ended while another cannot be: refused, and the confirmed one’s result is kept for the next agent to report', async () => {
    const paths = registered();
    const ledger = createCliProcessLedger(paths.run);
    for (const [runId, marker, sessionKey] of [
      ['2'.repeat(32), 'marker-gone', 'sess-gone'],
      ['3'.repeat(32), 'marker-unsure', 'sess-unsure'],
    ]) {
      ledger.record({
        runId,
        pid: 2 ** 22 + 4700 + Number(runId[0]),
        startedAt: 'Mon Nov 30 10:00:00 2026',
        sessionKey,
        turnId: `${sessionKey}-1`,
        channelId: 'ch',
        marker,
        turnStartedAt: Date.now() - 5_000,
      });
    }
    const error = await uninstallService({
      paths,
      userHome,
      uid: 501,
      run: recorder(false).run,
      sleep: async () => undefined,
      processes: {
        table: async () => [],
        listSession: async () => [],
        findMarked: async (_name, value) => {
          if (value === 'marker-unsure') throw new Error('injected: cannot scan for this one');
          return [];
        },
      },
    }).catch((e: Error) => e);
    expect(error).toBeInstanceOf(ServiceError);
    expect(ledger.list().map((r) => r.sessionKey)).toEqual(['sess-unsure']);
    expect(createTurnReportStore(paths.run).list()).toMatchObject([{ sessionKey: 'sess-gone', cleared: true }]);
    expect(fs.existsSync(paths.credentials)).toBe(true);
  });

  it('a turn result the main side has not acknowledged blocks uninstall: the result survives byte for byte, with the credentials to send it', async () => {
    const paths = registered();
    const launchctl = recorder(false);
    await installService({ paths, userHome, uid: 501, programArguments: PROGRAM, environment: {}, run: launchctl.run });
    fs.mkdirSync(paths.run, { recursive: true });
    createTurnReportStore(paths.run).save({ sessionKey: 'sess-unacked', turnId: 'unacked-1', cleared: true });
    const [file] = fs.readdirSync(paths.run).filter((name) => name.startsWith('ended-'));
    const bytes = fs.readFileSync(path.join(paths.run, file));
    const error = await uninstallService({
      paths,
      userHome,
      uid: 501,
      run: launchctl.run,
      sleep: async () => undefined,
    }).catch((e: Error) => e);
    expect(error).toBeInstanceOf(ServiceError);
    expect((error as Error).message).toMatch(/not acknowledged/);
    expect((error as Error).message).toMatch(/soma-agent run|install-service/);
    expect(fs.readFileSync(path.join(paths.run, file)).equals(bytes)).toBe(true);
    expect(fs.existsSync(paths.credentials)).toBe(true);
    expect(fs.existsSync(path.join(paths.home, 'owned.json'))).toBe(true);
    expect(fs.existsSync(launchAgentPlistPath(userHome))).toBe(true);
  });

  it('a turn uninstall itself confirms ended: refused all the same — its result has not reached the main side yet', async () => {
    const paths = registered();
    createCliProcessLedger(paths.run).prepare({
      runId: '5'.repeat(32),
      sessionKey: 'sess-never-ran',
      turnId: 'never-1',
      channelId: 'ch',
    });
    const error = await uninstallService({
      paths,
      userHome,
      uid: 501,
      run: recorder(false).run,
      sleep: async () => undefined,
    }).catch((e: Error) => e);
    expect(error).toBeInstanceOf(ServiceError);
    expect((error as Error).message).toMatch(/not acknowledged/);
    expect(createTurnReportStore(paths.run).list()).toMatchObject([{ sessionKey: 'sess-never-ran', cleared: true }]);
    expect(fs.existsSync(paths.credentials)).toBe(true);
  });

  it('a revoked node (no credentials left) cannot send its results any more: they do not block uninstall', async () => {
    const paths = registered();
    fs.mkdirSync(paths.run, { recursive: true });
    createTurnReportStore(paths.run).save({ sessionKey: 'sess-revoked', turnId: 'revoked-1', cleared: true });
    fs.rmSync(paths.credentials);
    await uninstallService({ paths, userHome, uid: 501, run: recorder(false).run, sleep: async () => undefined });
    expect(fs.existsSync(paths.home)).toBe(false);
  });

  it('a turn record that cannot be parsed is not removable: uninstall refuses and keeps it byte for byte', async () => {
    const paths = registered();
    fs.mkdirSync(paths.run, { recursive: true });
    const file = path.join(paths.run, `turn-${'6'.repeat(32)}.json`);
    fs.writeFileSync(file, '{ half a rec');
    const error = await uninstallService({
      paths,
      userHome,
      uid: 501,
      run: recorder(false).run,
      sleep: async () => undefined,
    }).catch((e: Error) => e);
    expect(error).toBeInstanceOf(ServiceError);
    expect((error as Error).message).toMatch(/could not be confirmed/);
    expect(fs.readFileSync(file, 'utf8')).toBe('{ half a rec');
    expect(fs.existsSync(paths.credentials)).toBe(true);
  });

  it('`run` swapped for a link while uninstall ends the turns: it fails, and nothing where the link points is touched', async () => {
    const paths = registered();
    fs.mkdirSync(paths.run, { recursive: true });
    fs.writeFileSync(path.join(paths.run, 'launch-gate.sh'), '#!/bin/sh\n');
    const outside = path.join(root, 'swapped-outside');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'keep.txt'), 'someone else’s');
    fs.writeFileSync(path.join(outside, 'launch-gate.sh'), 'someone else’s gate');
    fs.mkdirSync(path.join(outside, 'sub'));
    fs.writeFileSync(path.join(outside, 'sub', 'deep.txt'), 'deep');
    const snapshot = () =>
      fs
        .readdirSync(outside, { recursive: true })
        .map(String)
        .sort()
        .map((name) => {
          const full = path.join(outside, name);
          return `${name}=${fs.statSync(full).isDirectory() ? '/' : fs.readFileSync(full, 'utf8')}`;
        });
    const before = snapshot();
    const error = await uninstallService({
      paths,
      userHome,
      uid: 501,
      run: recorder(false).run,
      sleep: async () => undefined,
      // While the turns are being ended, `run` is moved aside and a link to another folder put in its place.
      onRecovered: () => {
        fs.renameSync(paths.run, path.join(paths.home, 'run-moved'));
        fs.symlinkSync(outside, paths.run);
      },
    }).catch((e: Error) => e);
    expect(error).toBeInstanceOf(ServiceError);
    expect(snapshot()).toEqual(before);
    expect(fs.existsSync(paths.credentials)).toBe(true);
  });

  // Bot review of #1768 at 839d1617.
  it('… also while it looks at the first turn: a loose mark of the same name where the link points stays', async () => {
    const paths = registered();
    createCliProcessLedger(paths.run).record({
      runId: '1'.repeat(32),
      pid: 2 ** 22 + 4800,
      startedAt: 'Mon Nov 30 10:00:00 2026',
      sessionKey: 'sess-left',
      turnId: 'left-1',
      channelId: 'ch',
      marker: 'marker-left',
      turnStartedAt: Date.now() - 5_000,
    });
    const loose = `turn-${'2'.repeat(32)}.named`;
    fs.writeFileSync(path.join(paths.run, loose), '');
    const outside = path.join(root, 'swapped-while-it-looks');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, loose), 'someone else’s');
    const error = await uninstallService({
      paths,
      userHome,
      uid: 501,
      run: recorder(false).run,
      sleep: async () => undefined,
      processes: {
        table: async () => {
          if (!fs.lstatSync(paths.run).isSymbolicLink()) {
            fs.renameSync(paths.run, path.join(paths.home, 'run-moved'));
            fs.symlinkSync(outside, paths.run);
          }
          return [];
        },
        listSession: async () => [],
        findMarked: async () => [],
      },
    }).catch((e: Error) => e);
    expect(error).toBeInstanceOf(ServiceError);
    expect(fs.readdirSync(outside)).toEqual([loose]);
  });

  it('a link inside `run` is removed as a link — what it points to is never entered', async () => {
    const paths = registered();
    fs.mkdirSync(paths.run, { recursive: true });
    const outside = path.join(root, 'linked-from-run');
    fs.mkdirSync(path.join(outside, 'sub'), { recursive: true });
    fs.writeFileSync(path.join(outside, 'sub', 'keep.txt'), 'someone else’s');
    fs.symlinkSync(outside, path.join(paths.run, 'elsewhere'));
    fs.mkdirSync(path.join(paths.run, 'real'));
    fs.symlinkSync(path.join(outside, 'sub'), path.join(paths.run, 'real', 'deeper'));
    await uninstallService({ paths, userHome, uid: 501, run: recorder(false).run, sleep: async () => undefined });
    expect(fs.readFileSync(path.join(outside, 'sub', 'keep.txt'), 'utf8')).toBe('someone else’s');
    expect(fs.existsSync(paths.home)).toBe(false);
  });

  /** What a folder holds, name by name (a folder as `/`, a file as its text). */
  function contents(dir: string): string[] {
    return fs
      .readdirSync(dir, { recursive: true })
      .map(String)
      .sort()
      .map((name) => {
        const full = path.join(dir, name);
        return `${name}=${fs.statSync(full).isDirectory() ? '/' : fs.readFileSync(full, 'utf8')}`;
      });
  }

  it('`run` swapped for a link right after its check, before an entry is removed: nothing where the link points is removed, and the removal stops', async () => {
    const paths = registered();
    fs.mkdirSync(paths.run, { recursive: true });
    fs.writeFileSync(path.join(paths.run, 'launch-gate.sh'), '#!/bin/sh\n');
    const outside = path.join(root, 'swapped-at-removal');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'launch-gate.sh'), 'someone else’s gate');
    fs.writeFileSync(path.join(outside, 'keep.txt'), 'someone else’s');
    const before = contents(outside);
    const cwd = process.cwd();
    const error = await uninstallService({
      paths,
      userHome,
      uid: 501,
      run: recorder(false).run,
      sleep: async () => undefined,
      // `run` checked, its entry next: `run` is moved aside and a link to another folder put in its place.
      onRemoving: (full) => {
        if (full !== path.join(paths.run, 'launch-gate.sh')) return;
        fs.renameSync(paths.run, path.join(paths.home, 'run-moved'));
        fs.symlinkSync(outside, paths.run);
      },
    }).catch((e: Error) => e);
    expect(contents(outside)).toEqual(before);
    expect(error).toBeInstanceOf(ServiceError);
    expect(fs.existsSync(path.join(paths.home, 'owned.json'))).toBe(true);
    expect(process.cwd()).toBe(cwd);
  });

  it('the removal stops at the entry after `run` stops naming the folder it locked: the rest of that folder stays', async () => {
    const paths = registered();
    fs.mkdirSync(paths.run, { recursive: true });
    fs.writeFileSync(path.join(paths.run, 'a.txt'), 'a');
    fs.writeFileSync(path.join(paths.run, 'b.txt'), 'b');
    const outside = path.join(root, 'swapped-early');
    fs.mkdirSync(outside);
    const moved = path.join(paths.home, 'run-moved');
    let first: string | undefined;
    let there: string[] = [];
    const error = await uninstallService({
      paths,
      userHome,
      uid: 501,
      run: recorder(false).run,
      sleep: async () => undefined,
      onRemoving: (full) => {
        if (first) return;
        first = path.basename(full);
        there = fs.readdirSync(paths.run);
        fs.renameSync(paths.run, moved);
        fs.symlinkSync(outside, paths.run);
      },
    }).catch((e: Error) => e);
    expect(error).toBeInstanceOf(ServiceError);
    expect(fs.readdirSync(outside)).toEqual([]);
    // Only the entry it was at went (from the folder it locked); everything after it stays.
    expect(there).toEqual(expect.arrayContaining(['a.txt', 'b.txt']));
    expect(fs.readdirSync(moved).sort()).toEqual(there.filter((name) => name !== first).sort());
  });

  it('a folder inside `run` swapped for a link right after its check: nothing where the link points is removed, and the removal stops', async () => {
    const paths = registered();
    fs.mkdirSync(path.join(paths.run, 'sub'), { recursive: true });
    fs.writeFileSync(path.join(paths.run, 'sub', 'deep.txt'), 'the agent’s');
    const outside = path.join(root, 'swapped-sub');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'deep.txt'), 'someone else’s');
    const before = contents(outside);
    const cwd = process.cwd();
    const error = await uninstallService({
      paths,
      userHome,
      uid: 501,
      run: recorder(false).run,
      sleep: async () => undefined,
      onRemoving: (full) => {
        if (full !== path.join(paths.run, 'sub', 'deep.txt')) return;
        fs.renameSync(path.join(paths.run, 'sub'), path.join(paths.home, 'sub-moved'));
        fs.symlinkSync(outside, path.join(paths.run, 'sub'));
      },
    }).catch((e: Error) => e);
    expect(contents(outside)).toEqual(before);
    expect(error).toBeInstanceOf(ServiceError);
    expect(process.cwd()).toBe(cwd);
  });

  it('`run` swapped for a link while a left turn is being swept: no result is written where the link points', async () => {
    const paths = registered();
    createCliProcessLedger(paths.run).record({
      runId: '7'.repeat(32),
      pid: 2 ** 22 + 4800,
      startedAt: 'Mon Nov 30 10:00:00 2026',
      sessionKey: 'sess-swept',
      turnId: 'swept-1',
      channelId: 'ch',
      marker: 'marker-swept',
      turnStartedAt: Date.now() - 5_000,
    });
    const outside = path.join(root, 'swept-outside');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'keep.txt'), 'someone else’s');
    let swapped = false;
    const error = await uninstallService({
      paths,
      userHome,
      uid: 501,
      run: recorder(false).run,
      sleep: async () => undefined,
      processes: {
        table: async () => {
          if (!swapped) {
            swapped = true;
            fs.renameSync(paths.run, path.join(paths.home, 'run-moved'));
            fs.symlinkSync(outside, paths.run);
          }
          return [];
        },
        listSession: async () => [],
        findMarked: async () => [],
      },
    }).catch((e: Error) => e);
    expect(error).toBeInstanceOf(ServiceError);
    expect(fs.readdirSync(outside)).toEqual(['keep.txt']);
    expect(fs.existsSync(paths.credentials)).toBe(true);
  });

  it('`run` is a link out of the agent home: uninstall refuses and touches nothing — not the folder it points to, not the registration', async () => {
    const paths = registered();
    const outside = path.join(root, 'outside');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'keep.txt'), 'someone else’s');
    fs.writeFileSync(path.join(outside, `turn-${'4'.repeat(32)}.json`), '{"not":"the agent’s"}');
    fs.symlinkSync(outside, paths.run);
    const snapshot = (dir: string) =>
      Object.fromEntries(fs.readdirSync(dir).map((name) => [name, fs.readFileSync(path.join(dir, name), 'utf8')]));
    const outsideBefore = snapshot(outside);
    const homeBefore = fs.readdirSync(paths.home).sort();
    const credentials = fs.readFileSync(paths.credentials, 'utf8');
    const launchctl = recorder(true);
    const error = await uninstallService({
      paths,
      userHome,
      uid: 501,
      run: launchctl.run,
      sleep: async () => undefined,
    }).catch((e: Error) => e);
    expect(error).toBeInstanceOf(ServiceError);
    expect((error as Error).message).toMatch(/link/);
    expect(snapshot(outside)).toEqual(outsideBefore);
    expect(fs.readdirSync(paths.home).sort()).toEqual(homeBefore);
    expect(fs.lstatSync(paths.run).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(paths.credentials, 'utf8')).toBe(credentials);
    expect(launchctl.calls.filter(([, verb]) => verb === 'bootout')).toEqual([]);
  });

  it('a link that appears while uninstall boots the agent out — `run` or `cli` — is refused under the lock: nothing locked or removed through it', async () => {
    for (const entry of ['run', 'cli']) {
      const paths = registered(agentPaths(path.join(userHome, `late-${entry}`)));
      const full = path.join(paths.home, entry);
      fs.mkdirSync(full, { recursive: true });
      const outside = path.join(root, `late-outside-${entry}`);
      fs.mkdirSync(outside);
      fs.writeFileSync(path.join(outside, 'keep.txt'), 'someone else’s');
      let locked = false;
      const run: RunCommand = (_command, args) => {
        if (args[0] === 'bootout') {
          fs.rmSync(full, { recursive: true });
          fs.symlinkSync(outside, full);
        }
        return args[0] === 'print' ? { status: 113, stdout: '', stderr: '' } : { status: 0, stdout: '', stderr: '' };
      };
      const error = await uninstallService({
        paths,
        userHome,
        uid: 501,
        run,
        sleep: async () => undefined,
        onLocked: () => {
          locked = true;
        },
      }).catch((e: Error) => e);
      expect(error, entry).toBeInstanceOf(ServiceError);
      expect(fs.readdirSync(outside), entry).toEqual(['keep.txt']);
      expect(fs.existsSync(paths.credentials), entry).toBe(true);
      expect(fs.existsSync(path.join(paths.home, 'owned.json')), entry).toBe(true);
      // `run`: not even the lock was taken through it.
      if (entry === 'run') expect(locked).toBe(false);
    }
  });

  it('any other path of the agent’s that is a link — the CLI cache, the logs, the credentials — is refused the same way', async () => {
    for (const entry of ['cli', 'logs', 'credentials.json']) {
      const paths = registered(agentPaths(path.join(userHome, `home-${entry}`)));
      const outside = path.join(root, `outside-${entry}`);
      const full = path.join(paths.home, entry);
      if (entry.endsWith('.json')) {
        fs.renameSync(full, outside);
      } else {
        fs.mkdirSync(outside);
        fs.writeFileSync(path.join(outside, 'keep.txt'), 'someone else’s');
      }
      fs.symlinkSync(outside, full);
      const error = await uninstallService({
        paths,
        userHome,
        uid: 501,
        run: recorder(false).run,
        sleep: async () => undefined,
      }).catch((e: Error) => e);
      expect(error, entry).toBeInstanceOf(ServiceError);
      expect(fs.existsSync(outside), entry).toBe(true);
      expect(fs.lstatSync(full).isSymbolicLink(), entry).toBe(true);
      expect(fs.existsSync(path.join(paths.home, 'owned.json')), entry).toBe(true);
    }
  });

  it('removes the marker only while it reads as uninstall found it', async () => {
    const paths = registered(agentPaths(path.join(userHome, 'rewritten')));
    const replaced = '{"someone":"else"}';
    const run: RunCommand = (_command, args) => {
      // While uninstall boots the agent out, someone puts their own file where the marker was.
      if (args[0] === 'bootout') fs.writeFileSync(path.join(paths.home, 'owned.json'), replaced);
      return args[0] === 'print' ? { status: 113, stdout: '', stderr: '' } : { status: 0, stdout: '', stderr: '' };
    };
    await uninstallService({ paths, userHome, uid: 501, run, sleep: async () => undefined });
    expect(fs.readFileSync(path.join(paths.home, 'owned.json'), 'utf8')).toBe(replaced);
  });

  it('refuses to uninstall while an agent outside launchd holds the home — nothing is touched', async () => {
    const paths = registered();
    fs.mkdirSync(paths.run, { recursive: true });
    fs.writeFileSync(
      path.join(paths.run, 'agent.lock'),
      JSON.stringify({ pid: process.pid, startedAt: processStartTime(process.pid), token: 'foreground' }),
    );
    const launchctl = recorder(true);
    const error = await uninstallService({
      paths,
      userHome,
      uid: 501,
      run: launchctl.run,
      sleep: async () => undefined,
    }).catch((e: Error) => e);
    expect(error).toBeInstanceOf(ServiceError);
    expect((error as Error).message).toMatch(/is running/);
    expect(launchctl.calls.filter(([, verb]) => verb === 'bootout')).toEqual([]);
    expect(fs.existsSync(paths.credentials)).toBe(true);
    expect(fs.existsSync(path.join(paths.run, 'agent.lock'))).toBe(true);
  });

  it('keeps everything else in a custom agent home it did not make', async () => {
    const paths = registered(agentPaths(path.join(userHome, 'shared')));
    fs.writeFileSync(path.join(paths.home, 'someone-elses.txt'), 'x');
    await uninstallService({ paths, userHome, uid: 501, run: recorder(false).run, sleep: async () => undefined });
    expect(fs.readdirSync(paths.home)).toEqual(['someone-elses.txt']);
  });
});

/** Whether a plist's `LimitLoadToSessionType` lets launchd load it into a `Background` session (`user/<uid>`). */
function allowsBackgroundSession(plist: string): boolean {
  const match = /<key>LimitLoadToSessionType<\/key>\s*(<array>[\s\S]*?<\/array>|<string>[^<]*<\/string>)/.exec(plist);
  return match !== null && /<string>Background<\/string>/.test(match[1]);
}

describe('a remote login: no gui/<uid> domain, the user/<uid> one instead (#1610)', { timeout: 30_000 }, () => {
  /**
   * launchd as a remote login sees it: `gui/<uid>` is not there (bootstrap answers 125, print fails); `user/<uid>` is.
   * What is loaded, and where, lives in `loaded`.
   */
  function remoteLaunchd(loadedIn?: 'gui' | 'user', guiAvailable = false) {
    const calls: string[][] = [];
    let loaded = loadedIn;
    const run: RunCommand = (command, args) => {
      calls.push([command, ...args]);
      const [verb, target] = args;
      const domain = target?.startsWith('gui/') ? 'gui' : target?.startsWith('user/') ? 'user' : undefined;
      if (verb === 'print') {
        return loaded === domain
          ? { status: 0, stdout: 'state = running\n\tpid = 4242\n', stderr: '' }
          : { status: 113, stdout: '', stderr: 'Could not find service' };
      }
      if (verb === 'bootout') {
        if (loaded !== domain) return { status: 3, stdout: '', stderr: 'No such process' };
        loaded = undefined;
        return { status: 0, stdout: '', stderr: '' };
      }
      if (verb === 'bootstrap') {
        if (domain === 'gui' && !guiAvailable) {
          return { status: 125, stdout: '', stderr: 'Bootstrap failed: 125: Domain does not support specified action' };
        }
        // launchd puts a job into `user/<uid>` only when its plist allows the Background session type: without it the
        // bootstrap answers 5 (measured on macOS 26.7.1 with a probe job — see `launchd.real-launchd.test.ts`).
        if (domain === 'user' && !allowsBackgroundSession(fs.readFileSync(args[2], 'utf8'))) {
          return { status: 5, stdout: '', stderr: 'Bootstrap failed: 5: Input/output error' };
        }
        loaded = domain;
        return { status: 0, stdout: '', stderr: '' };
      }
      return { status: 1, stdout: '', stderr: 'unknown verb' };
    };
    return { calls, run, loadedIn: () => loaded };
  }

  it('bootstrap into gui/<uid> answers 125: the agent goes into user/<uid>, and says so', async () => {
    const paths = registered();
    const launchd = remoteLaunchd();
    const result = await installService({
      paths,
      userHome,
      uid: 501,
      programArguments: PROGRAM,
      environment: {},
      run: launchd.run,
    });
    expect(result.domain).toBe('user/501');
    expect(launchd.loadedIn()).toBe('user');
    expect(launchd.calls.filter(([, verb]) => verb === 'bootstrap')).toEqual([
      ['launchctl', 'bootstrap', 'gui/501', result.plistPath],
      ['launchctl', 'bootstrap', 'user/501', result.plistPath],
    ]);
  });

  it('with a login session it stays in gui/<uid>', async () => {
    const paths = registered();
    const launchd = remoteLaunchd(undefined, true);
    const result = await installService({
      paths,
      userHome,
      uid: 501,
      programArguments: PROGRAM,
      environment: {},
      run: launchd.run,
    });
    expect(result.domain).toBe('gui/501');
    expect(launchd.calls.filter(([, verb]) => verb === 'bootstrap')).toHaveLength(1);
  });

  it('any other bootstrap failure is reported, not retried in user/<uid>', async () => {
    const paths = registered();
    const calls: string[][] = [];
    const run: RunCommand = (command, args) => {
      calls.push([command, ...args]);
      return args[0] === 'bootstrap'
        ? { status: 5, stdout: '', stderr: 'Bootstrap failed: 5: Input/output error' }
        : { status: 113, stdout: '', stderr: '' };
    };
    const error = await installService({
      paths,
      userHome,
      uid: 501,
      programArguments: PROGRAM,
      environment: {},
      run,
    }).catch((e) => e);
    expect(error).toBeInstanceOf(ServiceError);
    expect(calls.filter(([, verb]) => verb === 'bootstrap')).toEqual([
      ['launchctl', 'bootstrap', 'gui/501', launchAgentPlistPath(userHome)],
    ]);
  });

  it('an agent already loaded in user/<uid> is booted out of that domain before the new plist goes in', async () => {
    const paths = registered();
    const launchd = remoteLaunchd('user');
    await installService({
      paths,
      userHome,
      uid: 501,
      programArguments: PROGRAM,
      environment: {},
      run: launchd.run,
      sleep: async () => undefined,
    });
    expect(launchd.calls).toContainEqual(['launchctl', 'bootout', 'user/501/ai.2lab.soma-agent']);
    expect(launchd.loadedIn()).toBe('user');
  });

  it('status sees the service loaded in user/<uid> with its pid; uninstall boots it out of there', async () => {
    const paths = registered();
    const launchd = remoteLaunchd('user');
    expect(isServiceLoaded(501, launchd.run)).toBe(true);
    expect(servicePid(501, launchd.run)).toBe(4242);
    await installService({
      paths,
      userHome,
      uid: 501,
      programArguments: PROGRAM,
      environment: {},
      run: launchd.run,
      sleep: async () => undefined,
    });
    launchd.calls.length = 0;
    await uninstallService({ paths, userHome, uid: 501, run: launchd.run, sleep: async () => undefined });
    expect(launchd.calls).toContainEqual(['launchctl', 'bootout', 'user/501/ai.2lab.soma-agent']);
    expect(launchd.loadedIn()).toBeUndefined();
    expect(fs.existsSync(launchAgentPlistPath(userHome))).toBe(false);
  });
});

// Review R1 of #1616 (I1): a remote-login install loads the service into user/<uid>; a desktop login then loads the
// same plist into gui/<uid> — both loaded at once, the gui copy exiting on the lock and waiting (no pid) between retries.
describe('the service loaded in both domains at once (review R1 of #1616)', { timeout: 30_000 }, () => {
  /** launchd with one state per domain: loaded or not, and the pid of the job when it runs one. */
  function twoDomains(initial: { gui?: number | 'idle'; user?: number | 'idle' }, guiSession = true) {
    const calls: string[][] = [];
    const loaded = new Map<string, number | 'idle'>();
    if (initial.gui !== undefined) loaded.set('gui', initial.gui);
    if (initial.user !== undefined) loaded.set('user', initial.user);
    const run: RunCommand = (command, args) => {
      calls.push([command, ...args]);
      const [verb, target] = args;
      const domain = target?.split('/')[0] ?? '';
      if (verb === 'print') {
        const job = loaded.get(domain);
        if (job === undefined) return { status: 113, stdout: '', stderr: 'Could not find service' };
        return {
          status: 0,
          stdout: job === 'idle' ? '\tstate = waiting\n' : `\tstate = running\n\tpid = ${job}\n`,
          stderr: '',
        };
      }
      if (verb === 'bootout') {
        if (!loaded.has(domain)) return { status: 3, stdout: '', stderr: 'No such process' };
        loaded.delete(domain);
        return { status: 0, stdout: '', stderr: '' };
      }
      if (verb === 'bootstrap') {
        if (domain === 'gui' && !guiSession) {
          return { status: 125, stdout: '', stderr: 'Bootstrap failed: 125: Domain does not support specified action' };
        }
        loaded.set(domain, 'idle');
        return { status: 0, stdout: '', stderr: '' };
      }
      return { status: 1, stdout: '', stderr: 'unknown verb' };
    };
    return { calls, run, loaded };
  }

  it('install-service boots out every loaded domain, then loads gui/<uid> only — never two copies', async () => {
    const paths = registered();
    const launchd = twoDomains({ gui: 'idle', user: 4242 });
    const result = await installService({
      paths,
      userHome,
      uid: 501,
      programArguments: PROGRAM,
      environment: {},
      run: launchd.run,
      sleep: async () => undefined,
    });
    expect(result.domain).toBe('gui/501');
    expect([...launchd.loaded.keys()]).toEqual(['gui']);
    expect(launchd.calls).toContainEqual(['launchctl', 'bootout', 'gui/501/ai.2lab.soma-agent']);
    expect(launchd.calls).toContainEqual(['launchctl', 'bootout', 'user/501/ai.2lab.soma-agent']);
    expect(launchd.calls.filter(([, verb]) => verb === 'bootstrap')).toHaveLength(1);
  });

  it('…and over a remote login (no gui session now): both booted out, user/<uid> only', async () => {
    const paths = registered();
    const launchd = twoDomains({ gui: 'idle', user: 4242 }, false);
    const result = await installService({
      paths,
      userHome,
      uid: 501,
      programArguments: PROGRAM,
      environment: {},
      run: launchd.run,
      sleep: async () => undefined,
    });
    expect(result.domain).toBe('user/501');
    expect([...launchd.loaded.keys()]).toEqual(['user']);
  });

  it('servicePid looks past a loaded job with no process (the gui copy between retries) to the one that runs', () => {
    expect(servicePid(501, twoDomains({ gui: 'idle', user: 4242 }).run)).toBe(4242);
    expect(servicePid(501, twoDomains({ gui: 4243, user: 'idle' }).run)).toBe(4243);
    expect(servicePid(501, twoDomains({ gui: 'idle' }).run)).toBeUndefined();
  });

  it('uninstall: the user-domain agent that holds the lock is the service’s own — both domains booted out, the home removed', async () => {
    const paths = registered();
    const job = spawn('sleep', ['30'], { stdio: 'ignore' });
    let startedAt: string | undefined;
    for (let i = 0; i < 100 && !startedAt; i += 1) {
      startedAt = processStartTime(job.pid as number);
      if (!startedAt) await new Promise((r) => setTimeout(r, 20));
    }
    fs.mkdirSync(paths.run, { recursive: true });
    fs.writeFileSync(path.join(paths.run, 'agent.lock'), JSON.stringify({ pid: job.pid, startedAt, token: 'job' }));
    const launchd = twoDomains({ gui: 'idle', user: job.pid as number });
    const run: RunCommand = (command, args) => {
      const answer = launchd.run(command, args);
      // launchd's SIGTERM to the job it runs.
      if (args[0] === 'bootout' && args[1].startsWith('user/') && answer.status === 0)
        setTimeout(() => job.kill('SIGTERM'), 100);
      return answer;
    };
    try {
      await uninstallService({ paths, userHome, uid: 501, run, sleep: (ms) => new Promise((r) => setTimeout(r, ms)) });
    } finally {
      job.kill('SIGKILL');
    }
    expect(launchd.loaded.size).toBe(0);
    expect(fs.existsSync(paths.home)).toBe(false);
  });
});

// Review R2 of #1616: both domains can have a pid at once (the gui copy mid-retry); the installer is told how many copies
// are loaded; the plist is read as launchd reads it (an & in a path is &amp; in the file).
describe('review R2 of #1616: both copies seen, and the plist read as launchd reads it', { timeout: 30_000 }, () => {
  function bothRunning(guiPid: number, userPid: number) {
    const loaded = new Map<string, number>([
      ['gui', guiPid],
      ['user', userPid],
    ]);
    const calls: string[][] = [];
    const run: RunCommand = (command, args) => {
      calls.push([command, ...args]);
      const domain = (args[1] ?? '').split('/')[0];
      if (args[0] === 'print') {
        const pid = loaded.get(domain);
        return pid === undefined
          ? { status: 113, stdout: '', stderr: '' }
          : { status: 0, stdout: `\tstate = running\n\tpid = ${pid}\n`, stderr: '' };
      }
      if (args[0] === 'bootout') {
        loaded.delete(domain);
        return { status: 0, stdout: '', stderr: '' };
      }
      return { status: 0, stdout: '', stderr: '' };
    };
    return { run, loaded, calls };
  }

  it('pids() names the agents of both domains, copies() counts them', () => {
    const control = launchdControl({ uid: 501, userHome, run: bothRunning(4243, 4242).run });
    expect(control.pids()).toEqual([4243, 4242]);
    expect(control.copies()).toBe(2);
  });

  it('uninstall: the lock holder is the user-domain agent while the gui copy has a pid of its own — still the service’s', async () => {
    const paths = registered();
    const job = spawn('sleep', ['30'], { stdio: 'ignore' });
    let startedAt: string | undefined;
    for (let i = 0; i < 100 && !startedAt; i += 1) {
      startedAt = processStartTime(job.pid as number);
      if (!startedAt) await new Promise((r) => setTimeout(r, 20));
    }
    fs.mkdirSync(paths.run, { recursive: true });
    fs.writeFileSync(path.join(paths.run, 'agent.lock'), JSON.stringify({ pid: job.pid, startedAt, token: 'job' }));
    const launchd = bothRunning(999_999, job.pid as number);
    const run: RunCommand = (command, args) => {
      const answer = launchd.run(command, args);
      if (args[0] === 'bootout' && args[1].startsWith('user/')) setTimeout(() => job.kill('SIGTERM'), 100);
      return answer;
    };
    try {
      await uninstallService({ paths, userHome, uid: 501, run, sleep: (ms) => new Promise((r) => setTimeout(r, ms)) });
    } finally {
      job.kill('SIGKILL');
    }
    expect(fs.existsSync(paths.home)).toBe(false);
  });

  it('runs(): the plist’s program arguments decoded — a home with & in its path is found, another file is not', async () => {
    const odd = agentPaths(path.join(root, 'R&D <home>'));
    registered(odd);
    const agentJs = path.join(odd.home, 'bin', 'soma-agent.mjs');
    await installService({
      paths: odd,
      userHome,
      uid: 501,
      programArguments: ['/usr/bin/node', agentJs, 'run'],
      environment: {},
      run: recorder(false).run,
    });
    expect(fs.readFileSync(launchAgentPlistPath(userHome), 'utf8')).toContain('R&amp;D &lt;home&gt;');
    const control = launchdControl({ uid: 501, userHome, run: recorder(true).run });
    expect(control.runs(agentJs)).toBe(true);
    expect(control.runs(path.join(root, 'elsewhere.mjs'))).toBe(false);
    expect(control.enabled()).toBe(true);
  });
});
