/**
 * The `soma-agent` command (#1528): its grammar, and the agent as a real process — what launchd runs. A revoked node
 * ends its CLIs, deletes its credentials and exits with the revoked code; SIGTERM (launchd's bootout) ends the CLIs
 * and exits cleanly.
 */
import { type ChildProcess, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { type Frame, fromWireData } from '@soma/remote-node/frames';
import { isProcessAlive } from '@soma/remote-node/process-tree';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { writeFakeClaude } from '../__fixtures__/fake-cli';
import { type FakeMain, startFakeMain } from '../__fixtures__/fake-main';
import { type FakeRegistry, packCli, startFakeRegistry } from '../__fixtures__/fake-registry';
import { parseArgs, UsageError } from '../args';
import { readCredentials } from '../credentials';
import { EXIT_NOT_REGISTERED, EXIT_OK, EXIT_REVOKED, EXIT_USAGE } from '../exit-codes';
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
    [['register', '--url', 'https://m.example']],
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

function agentProcess(): ChildProcess & { output(): string; exited: Promise<number | null> } {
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
  const exited = new Promise<number | null>((resolve) => child.once('exit', (code) => resolve(code)));
  return Object.assign(child, { output: () => output, exited });
}

async function treeOn(nodeId: string): Promise<{ pid: number; child: number }> {
  const channel = await main.openChannel(nodeId, { sdkVersion: SDK, cliVersion: CLI });
  const frames: Frame[] = [];
  channel.onFrame((frame) => frames.push(frame));
  const cwd = path.join(userHome, 'work', 's');
  fs.mkdirSync(cwd, { recursive: true });
  channel.send({ type: 'spawn', cwd, args: ['tree'], env: {}, cliVersion: CLI, turnId: 't' });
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
});
