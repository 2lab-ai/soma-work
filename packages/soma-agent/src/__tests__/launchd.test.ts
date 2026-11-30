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
import { processStartTime } from '../cli-processes';
import { writeCredentials } from '../credentials';
import {
  installService,
  launchAgentSpec,
  type RunCommand,
  renderLaunchAgentPlist,
  ServiceError,
  uninstallService,
} from '../launchd';
import { markAgentHome } from '../ownership';
import { agentPaths, launchAgentPlistPath, SERVICE_LABEL } from '../paths';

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
  fs.mkdirSync(path.join(userHome, 'soma-work'), { mode: 0o700 });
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
    expect(launchctl.calls.map((call) => call[1])).toEqual(['print', 'bootout', 'print', 'bootstrap']);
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
