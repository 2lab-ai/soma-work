/**
 * The `soma-agent` command (#1528): its grammar, and the agent as a real process — what launchd runs. A revoked node
 * ends its CLIs, deletes its credentials and exits with the revoked code; SIGTERM (launchd's bootout) ends the CLIs
 * and exits cleanly.
 */
import { type ChildProcess, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { type Frame, fromWireData } from '@soma/remote-node/frames';
import { isProcessAlive } from '@soma/remote-node/process-tree';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { writeFakeClaude } from '../__fixtures__/fake-cli';
import { type FakeMain, startFakeMain } from '../__fixtures__/fake-main';
import { type FakeRegistry, packCli, startFakeRegistry } from '../__fixtures__/fake-registry';
import { parseArgs, UsageError } from '../args';
import { readCredentials } from '../credentials';
import { EXIT_ALREADY_RUNNING, EXIT_NOT_REGISTERED, EXIT_OK, EXIT_REVOKED, EXIT_USAGE } from '../exit-codes';
import { type CliIo, main as runCli } from '../main';
import { agentPaths } from '../paths';

const REPO = path.join(__dirname, '..', '..', '..', '..');
const CLI_ENTRY = path.join(__dirname, '..', 'cli.ts');
const SDK = '9.9.1';
const CLI = '2.9.1';
const PKG = `@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}`;

describe('soma-agent grammar', () => {
  it.each([
    [
      ['register', '--url', 'https://m.example', '--token', 't'],
      { name: 'register', url: 'https://m.example', token: 't' },
    ],
    [
      ['register', '--token', 't', '--url', 'https://m.example', '--name', 'my mac', '--work-root', '~/w'],
      { name: 'register', url: 'https://m.example', token: 't', nodeName: 'my mac', workRoot: '~/w' },
    ],
    // Review R1 of #1616 (I7): the token may come from SOMA_AGENT_TOKEN instead (never seen in ps).
    [['register', '--url', 'https://m.example'], { name: 'register', url: 'https://m.example' }],
    [['run'], { name: 'run' }],
    [['install-service'], { name: 'install-service' }],
    [['uninstall'], { name: 'uninstall', removeWorkRoot: false }],
    [['uninstall', '--remove-work-root'], { name: 'uninstall', removeWorkRoot: true }],
    [['status'], { name: 'status', json: false }],
    [['status', '--json'], { name: 'status', json: true }],
    [[], { name: 'help' }],
    [['help'], { name: 'help' }],
    [['--help'], { name: 'help' }],
    [['version'], { name: 'version' }],
    [['--version'], { name: 'version' }],
  ])('parses %j', (argv, command) => {
    expect(parseArgs(argv)).toEqual(command);
  });

  it.each([
    [['launch']],
    [['register', '--token', 't']],
    [['register', '--url']],
    [['register', '--url', 'https://a', '--url', 'https://b', '--token', 't']],
    [['register', '--url', 'https://a', '--token', 't', '--sudo']],
    [['run', 'now']],
    [['status', '--yaml']],
    [['uninstall', '--remove-work-root', '--remove-work-root']],
  ])('refuses %j', (argv) => {
    expect(() => parseArgs(argv)).toThrow(UsageError);
  });
});

let work: string;
let registry: FakeRegistry;
beforeAll(async () => {
  work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'soma-agent-cli-')));
  registry = await startFakeRegistry();
  registry.publish(PKG, SDK, packCli(work, writeFakeClaude(path.join(work, 'cli-src'), CLI), PKG, SDK));
});
afterAll(async () => {
  await registry.close();
  fs.rmSync(work, { recursive: true, force: true });
});

let main: FakeMain;
let userHome: string;
let agentHome: string;
const children: ChildProcess[] = [];
beforeEach(async () => {
  main = await startFakeMain({ tokens: ['swreg_cli_1'] });
  userHome = fs.mkdtempSync(path.join(work, 'home-'));
  agentHome = path.join(userHome, '.soma-agent');
});
afterEach(async () => {
  for (const child of children.splice(0)) if (child.exitCode === null) child.kill('SIGKILL');
  await main.close();
});

function io(out: string[], err: string[]): CliIo {
  return {
    env: { SOMA_AGENT_HOME: agentHome, PATH: process.env.PATH },
    userHome,
    uid: 501,
    platform: 'darwin',
    execPath: process.execPath,
    scriptPath: CLI_ENTRY,
    stdout: (text) => out.push(text),
    stderr: (text) => err.push(text),
    run: () => ({ status: 113, stdout: '', stderr: 'Could not find service' }),
  };
}

async function registerThroughCli(): Promise<string> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(
    ['register', '--url', main.url, '--token', 'swreg_cli_1', '--work-root', path.join(userHome, 'work')],
    io(out, err),
  );
  expect(err).toEqual([]);
  expect(code).toBe(EXIT_OK);
  const credentials = readCredentials(agentPaths(agentHome));
  expect(out.join('')).toContain(credentials?.nodeId as string);
  fs.writeFileSync(path.join(agentHome, 'config.json'), JSON.stringify({ registry: registry.url }));
  return credentials?.nodeId as string;
}

function agentProcess(): ChildProcess & { output(): string; exited: Promise<number | null>; alive(): boolean } {
  const child = spawn(process.execPath, ['--import', 'tsx', CLI_ENTRY, 'run'], {
    cwd: REPO,
    env: { SOMA_AGENT_HOME: agentHome, HOME: userHome, PATH: process.env.PATH ?? '/usr/bin:/bin' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push(child);
  let output = '';
  child.stdout?.on('data', (chunk) => {
    output += chunk;
  });
  child.stderr?.on('data', (chunk) => {
    output += chunk;
  });
  let running = true;
  const exited = new Promise<number | null>((resolve) =>
    child.once('exit', (code, signal) => {
      running = false;
      resolve(code ?? (signal ? -1 : null));
    }),
  );
  return Object.assign(child, { output: () => output, exited, alive: () => running });
}

async function treeOn(
  nodeId: string,
  mode: 'tree' | 'stubborn' = 'tree',
  ids: { sessionKey?: string; turnId?: string } = {},
): Promise<{ pid: number; child: number }> {
  const channel = await main.openChannel(nodeId, { sdkVersion: SDK, cliVersion: CLI, ...ids });
  const frames: Frame[] = [];
  channel.onFrame((frame) => frames.push(frame));
  const cwd = path.join(userHome, 'work', 's');
  fs.mkdirSync(cwd, { recursive: true });
  channel.send({ type: 'spawn', cwd, args: [mode], env: {}, cliVersion: CLI, turnId: channel.turnId });
  const deadline = Date.now() + 15_000;
  for (;;) {
    const text = Buffer.concat(frames.flatMap((f) => (f.type === 'stdout' ? [fromWireData(f.data)] : []))).toString();
    if (text.includes('\n')) return JSON.parse(text.split('\n')[0]);
    if (Date.now() > deadline) throw new Error(`no tree report; frames ${JSON.stringify(frames)}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

describe('soma-agent as a process', { timeout: 60_000 }, () => {
  it('registers and reports its status through the command', async () => {
    const nodeId = await registerThroughCli();
    const out: string[] = [];
    expect(await runCli(['status', '--json'], io(out, []))).toBe(EXIT_OK);
    const status = JSON.parse(out.join(''));
    expect(status).toMatchObject({ registered: true, nodeId, url: main.url, service: { loaded: false } });
  });

  it('review R1 of #1616 (I7): registers with the token from SOMA_AGENT_TOKEN — none on the command line', async () => {
    const out: string[] = [];
    const err: string[] = [];
    const base = io(out, err);
    const code = await runCli(['register', '--url', main.url, '--work-root', path.join(userHome, 'work')], {
      ...base,
      env: { ...base.env, SOMA_AGENT_TOKEN: 'swreg_cli_1' },
    });
    expect(err).toEqual([]);
    expect(code).toBe(EXIT_OK);
    expect(readCredentials(agentPaths(agentHome))?.nodeId).toEqual(expect.any(String));
  });

  it('…and without either: a usage error that names both', async () => {
    const err: string[] = [];
    expect(await runCli(['register', '--url', main.url], io([], err))).toBe(EXIT_USAGE);
    expect(err.join('')).toMatch(/--token <registration token> or SOMA_AGENT_TOKEN/);
  });

  it('refuses to run, or to install, a node that is not registered', async () => {
    const err: string[] = [];
    expect(await runCli(['run'], io([], err))).toBe(EXIT_NOT_REGISTERED);
    expect(await runCli(['install-service'], io([], err))).toBe(EXIT_NOT_REGISTERED);
    expect(err.join('')).toMatch(/not registered/);
    expect(await runCli(['register'], io([], err))).toBe(EXIT_USAGE);
  });

  it('revoked: the process ends its CLIs, deletes its credentials and exits with the revoked code', async () => {
    const nodeId = await registerThroughCli();
    const agent = agentProcess();
    await main.waitFor('hello', undefined, 20_000);
    const { pid, child } = await treeOn(nodeId);
    main.revoke(nodeId);
    expect(await agent.exited).toBe(EXIT_REVOKED);
    expect(isProcessAlive(pid)).toBe(false);
    expect(isProcessAlive(child)).toBe(false);
    expect(fs.existsSync(path.join(agentHome, 'credentials.json'))).toBe(false);
    expect(agent.output()).toMatch(/revoked/);
  });

  it('SIGTERM (launchd bootout): the process ends its CLIs and exits cleanly, keeping its credentials', async () => {
    const nodeId = await registerThroughCli();
    const agent = agentProcess();
    await main.waitFor('hello', undefined, 20_000);
    const { pid, child } = await treeOn(nodeId);
    agent.kill('SIGTERM');
    expect(await agent.exited).toBe(EXIT_OK);
    expect(isProcessAlive(pid)).toBe(false);
    expect(isProcessAlive(child)).toBe(false);
    expect(fs.existsSync(path.join(agentHome, 'credentials.json'))).toBe(true);
  });

  it('killed between SIGTERM and SIGKILL: the next agent ends the CLI that outlived it, and tells the main side', async () => {
    const nodeId = await registerThroughCli();
    const first = agentProcess();
    await main.waitFor('hello', undefined, 20_000);
    const { pid, child } = await treeOn(nodeId, 'stubborn', { sessionKey: 'sess-survivor', turnId: 'survivor-1' });
    // launchd's bootout: the agent starts ending its CLIs (SIGTERM, which this one ignores) …
    first.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 700));
    // … and is killed before its SIGKILL comes (the kill grace is 3 s).
    first.kill('SIGKILL');
    await first.exited;
    expect(isProcessAlive(pid)).toBe(true);
    expect(isProcessAlive(child)).toBe(true);
    expect(
      fs
        .readdirSync(path.join(agentHome, 'run'))
        .filter((name) => /^turn-.*\.json$/.test(name))
        .some((name) => JSON.parse(fs.readFileSync(path.join(agentHome, 'run', name), 'utf8')).pid === pid),
    ).toBe(true);

    const authsBefore = main.count('auth');
    const second = agentProcess();
    const report = await main.waitFor('turn-ended', (e) => e.sessionKey === 'sess-survivor', 30_000);
    expect(report.turnId).toBe('survivor-1');
    expect(main.count('auth')).toBeGreaterThan(authsBefore);
    // Ended at startup either way: what the next agent can see of the turn gets SIGKILL even when it cannot confirm.
    expect(isProcessAlive(pid)).toBe(false);
    expect(isProcessAlive(child)).toBe(false);
    if (!report.cleared) {
      // The turn-end judgment could not confirm it (RN-1's marker scan saw an unreadable orphan on this machine): the
      // record stays, and a later sweep confirms it.
      await main.waitFor('turn-ended', (e) => e.sessionKey === 'sess-survivor' && e.cleared, 75_000);
    }
    // Its record goes right after that is said.
    const records = () => fs.readdirSync(path.join(agentHome, 'run')).filter((name) => name.startsWith('turn-'));
    await vi.waitFor(() => expect(records()).toEqual([]), 5_000);
    second.kill('SIGTERM');
    await second.exited;
  }, 150_000);

  it('uninstall after the agent died with its CLI tree still running: ends the tree under the lock, refuses while the turn’s result is unacknowledged, and succeeds once the agent ran and the main side acked it', async () => {
    const nodeId = await registerThroughCli();
    const first = agentProcess();
    await main.waitFor('hello', undefined, 20_000);
    const { pid, child } = await treeOn(nodeId, 'stubborn', { sessionKey: 'sess-orphan', turnId: 'orphan-1' });
    // Killed between its SIGTERM and its SIGKILL: the CLI (which ignores SIGTERM) and its child outlive the agent.
    first.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 700));
    first.kill('SIGKILL');
    await first.exited;
    expect(isProcessAlive(pid)).toBe(true);
    expect(isProcessAlive(child)).toBe(true);
    const run = path.join(agentHome, 'run');
    const left = (prefix: string) => fs.readdirSync(run).filter((name) => name.startsWith(prefix));
    expect(left('turn-').map((name) => path.extname(name))).toEqual(['.json', '.named']); // whole: nothing is missing

    const err: string[] = [];
    const refused = await runCli(['uninstall'], io([], err));
    expect(refused).not.toBe(EXIT_OK);
    // Either the tree was ended under the lock and its result now waits for the main side, or (a busy machine can
    // leave the marker scan incomplete) the turn is not confirmed: refused either way, with what is needed kept.
    expect(err.join('')).toMatch(/not acknowledged|could not be confirmed/);
    expect(left('turn-').length + left('ended-').length).toBeGreaterThan(0);
    expect(fs.existsSync(path.join(agentHome, 'credentials.json'))).toBe(true);
    if (/not acknowledged/.test(err.join(''))) {
      expect(isProcessAlive(pid)).toBe(false);
      expect(isProcessAlive(child)).toBe(false);
      expect(left('ended-').length).toBe(1);
    }

    // The agent, started once, reports the turn; the main side acks it; then uninstall goes through.
    const second = agentProcess();
    await main.waitFor('turn-ended', (e) => e.sessionKey === 'sess-orphan' && e.cleared, 75_000);
    const until = Date.now() + 15_000;
    while (left('ended-').length + left('turn-').length > 0 && Date.now() < until) {
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(left('ended-').length + left('turn-').length).toBe(0);
    second.kill('SIGTERM');
    await second.exited;
    expect(await runCli(['uninstall'], io([], []))).toBe(EXIT_OK);
    expect(fs.existsSync(agentHome)).toBe(false);
    for (const leftover of [pid, child]) {
      try {
        process.kill(leftover, 'SIGKILL');
      } catch {
        // Gone already.
      }
    }
  }, 180_000);

  it('killed while it fetched a turn’s CLI: the next agent starts no CLI and releases that session', async () => {
    // A registry that never answers: the agent is still getting the CLI (its data connection already open) when it is
    // killed.
    const asked: string[] = [];
    const silent = http.createServer((req) => {
      asked.push(req.url ?? '');
    });
    await new Promise<void>((resolve) => silent.listen(0, '127.0.0.1', () => resolve()));
    try {
      const nodeId = await registerThroughCli();
      fs.writeFileSync(
        path.join(agentHome, 'config.json'),
        JSON.stringify({ registry: `http://127.0.0.1:${(silent.address() as AddressInfo).port}` }),
      );
      const first = agentProcess();
      await main.waitFor('hello', undefined, 20_000);
      const channel = await main.openChannel(nodeId, {
        sdkVersion: SDK,
        cliVersion: CLI,
        sessionKey: 'sess-fetching',
        turnId: 'fetching-1',
      });
      // The turn's spawn waits for the CLI: if the binary ever ran, `ran` would exist.
      const ran = path.join(userHome, 'cli-ran');
      const cwd = path.join(userHome, 'work', 'fetching');
      fs.mkdirSync(cwd, { recursive: true });
      channel.send({
        type: 'spawn',
        cwd,
        args: ['mark', ran, path.join(agentHome, 'run')],
        env: {},
        cliVersion: CLI,
        turnId: channel.turnId,
      });
      const deadline = Date.now() + 20_000;
      while (asked.length === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
      expect(asked.length).toBeGreaterThan(0);
      first.kill('SIGKILL');
      await first.exited;
      // RN-1's hold on the main side: the data connection ended with no cleared exit, so the session is held.
      await main.waitFor('held', (e) => e.sessionKey === 'sess-fetching', 10_000);

      const second = agentProcess();
      const report = await main.waitFor('turn-ended', (e) => e.sessionKey === 'sess-fetching', 30_000);
      expect(report).toMatchObject({ turnId: 'fetching-1', cleared: true });
      await main.waitFor('released', (e) => e.sessionKey === 'sess-fetching', 5_000);
      expect(main.isHeld('sess-fetching')).toBe(false);
      // Nothing of the turn ran — not under the first agent, not under the next.
      await new Promise((r) => setTimeout(r, 500));
      expect(fs.existsSync(ran)).toBe(false);
      expect(`${first.output()}${second.output()}`).not.toMatch(/started \(pid/);
      // Acknowledged: neither the turn's record nor its result is left.
      const left = () => fs.readdirSync(path.join(agentHome, 'run')).filter((name) => /^(turn|cli|ended)-/.test(name));
      const until = Date.now() + 5_000;
      while (left().length > 0 && Date.now() < until) await new Promise((r) => setTimeout(r, 25));
      expect(left()).toEqual([]);
      second.kill('SIGTERM');
      await second.exited;
    } finally {
      silent.closeAllConnections();
      await new Promise((resolve) => silent.close(resolve));
    }
  }, 120_000);

  it('a stale lock and two agents started at once on one home: exactly one runs', async () => {
    await registerThroughCli();
    fs.mkdirSync(path.join(agentHome, 'run'), { recursive: true, mode: 0o700 });
    // Left by an agent that died: its pid no longer runs.
    fs.writeFileSync(
      path.join(agentHome, 'run', 'agent.lock'),
      JSON.stringify({ pid: 2 ** 22 + 99, startedAt: 'Thu Jan  1 09:00:00 1970' }),
    );
    const a = agentProcess();
    const b = agentProcess();
    const loser = await Promise.race([
      a.exited.then((code) => ({ code, winner: b })),
      b.exited.then((code) => ({ code, winner: a })),
    ]);
    expect(loser.code).toBe(EXIT_ALREADY_RUNNING);
    await main.waitFor('hello', undefined, 20_000);
    await new Promise((r) => setTimeout(r, 1_000));
    expect(main.count('hello')).toBe(1);
    expect(loser.winner.alive()).toBe(true);
    loser.winner.kill('SIGTERM');
    expect(await loser.winner.exited).toBe(EXIT_OK);
  });
});
