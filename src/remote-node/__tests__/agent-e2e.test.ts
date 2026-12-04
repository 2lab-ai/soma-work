/**
 * RN-2b end to end (#1529) — no stand-in main: the real routes on a listening server, the agent bundle the build
 * makes (`scripts/build/agent-bundle.cjs`, the file `GET /agent/bundle/<sha>.mjs` serves), the install script that
 * server renders, and the RN-2a agent that script installs:
 *
 *   `agent install` token → curl … /agent/install.sh | bash -s -- --token … → register (the node belongs to the
 *   token's owner) → install-service (launchctl stood in for) → `soma-agent run` → challenge · auth · hello → online
 *   in the node list → delete from the list (CSRF) → the agent gets `revoked`, deletes its credentials, exits 3 → the
 *   old key cannot come back.
 */
import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { decodeControlFrame, encodeControlFrame } from '@soma/remote-node/control-frames';
import { createNodeAuthFrame } from '@soma/remote-node/node-auth';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { type RoutesServer, startRoutesServer } from '../__fixtures__/routes-server';

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const EXIT_REVOKED = 3;

let root: string;
let home: string;
let fakeBin: string;
let bundlePath: string;
let main: RoutesServer;
let agent: ChildProcess | undefined;

beforeAll(async () => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rn-e2e-')));
  home = path.join(root, 'home');
  fakeBin = path.join(root, 'bin');
  fs.mkdirSync(home);
  fs.mkdirSync(fakeBin);
  bundlePath = path.join(root, 'dist', 'agent', 'soma-agent.mjs');
  const build = spawnSync(process.execPath, [path.join(REPO_ROOT, 'scripts/build/agent-bundle.cjs'), bundlePath], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    timeout: 120_000,
  });
  expect(build.stderr).toBe('');
  expect(build.status).toBe(0);
  fs.writeFileSync(path.join(fakeBin, 'uname'), '#!/bin/sh\ncase "$1" in -m) echo arm64 ;; *) echo Darwin ;; esac\n', {
    mode: 0o755,
  });
  fs.writeFileSync(
    path.join(fakeBin, 'launchctl'),
    `#!/bin/sh\necho "$*" >> "${root}/launchctl.log"\ncase "$1" in print) exit 113 ;; *) exit 0 ;; esac\n`,
    { mode: 0o755 },
  );
  // #1610: the installer's prerequisites are there (no brew, no package manager, no sudo runs), and on Linux the agent
  // installs its systemd user unit through these stand-ins — never the machine's own.
  for (const tool of ['brew', 'gh', 'bwrap', 'socat', 'crontab']) {
    fs.writeFileSync(path.join(fakeBin, tool), `#!/bin/sh\necho "${tool} $*" >> "${root}/tools.log"\nexit 0\n`, {
      mode: 0o755,
    });
  }
  fs.writeFileSync(
    path.join(fakeBin, 'systemctl'),
    `#!/bin/sh\necho "$*" >> "${root}/systemctl.log"\ncase "$2" in is-active) exit 3 ;; esac\nexit 0\n`,
    { mode: 0o755 },
  );
  fs.writeFileSync(path.join(fakeBin, 'loginctl'), '#!/bin/sh\necho yes\n', { mode: 0o755 });
  main = await startRoutesServer({ dataDir: path.join(root, 'data'), bundlePath });
}, 180_000);

afterAll(async () => {
  if (agent && agent.exitCode === null) agent.kill('SIGKILL');
  await main?.close();
  fs.rmSync(root, { recursive: true, force: true });
});

const env = () => ({
  HOME: home,
  TMPDIR: `${root}/`,
  PATH: [fakeBin, path.dirname(process.execPath), '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(':'),
  // Never the machine's own Homebrew, and never a password prompt on the terminal the tests run in (#1610).
  SOMA_INSTALL_BREW_PATHS: '',
  SOMA_INSTALL_TTY: '',
});

async function waitFor(check: () => boolean, timeoutMs: number, what: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

describe('install → online → delete → revoked, with the real routes and the built agent', () => {
  let nodeId: string;
  let credentials: { nodeId: string; privateKey: string };
  const agentHome = () => path.join(home, '.soma-agent');

  it('the pasted line installs, registers under the token owner and installs the service', async () => {
    const issued = main.services.tokens.issue('U_OWNER');
    if (!issued.ok) throw new Error('rate limited');
    // Asynchronous: the main host answering curl and the agent's registration runs in this process.
    const run = await new Promise<{ status: number | null; stderr: string }>((resolve) => {
      const child = spawn(
        '/bin/bash',
        ['-c', `curl -fsSL '${main.url}/agent/install.sh' | bash -s -- --token '${issued.token}' --name e2e-mac`],
        { env: env(), stdio: ['ignore', 'pipe', 'pipe'] },
      );
      let stderr = '';
      child.stderr.on('data', (d) => {
        stderr += d;
      });
      child.stdout.resume();
      const timer = setTimeout(() => child.kill('SIGKILL'), 120_000);
      child.on('close', (status) => {
        clearTimeout(timer);
        resolve({ status, stderr });
      });
    });
    expect(run.stderr).toBe('');
    expect(run.status).toBe(0);

    const nodes = main.services.registry.list();
    expect(nodes).toHaveLength(1);
    expect(nodes[0]).toMatchObject({ owner: 'U_OWNER', name: 'e2e-mac', kind: 'personal' });
    nodeId = nodes[0].id;

    const credFile = path.join(agentHome(), 'credentials.json');
    expect(fs.statSync(credFile).mode & 0o777).toBe(0o600);
    credentials = JSON.parse(fs.readFileSync(credFile, 'utf8'));
    expect(credentials.nodeId).toBe(nodeId);
    expect(nodes[0].publicKey).toBe((credentials as unknown as { publicKey: string }).publicKey);

    // The agent installs the service of the platform it runs on (#1610): launchd here on macOS, systemd on Linux.
    if (process.platform === 'darwin') {
      const plist = fs.readFileSync(path.join(home, 'Library', 'LaunchAgents', 'ai.2lab.soma-agent.plist'), 'utf8');
      expect(plist).toContain(path.join(agentHome(), 'bin', 'soma-agent.mjs'));
      const calls = fs.readFileSync(path.join(root, 'launchctl.log'), 'utf8');
      expect(calls).toMatch(/^bootstrap gui\/\d+ .*ai\.2lab\.soma-agent\.plist$/m);
    } else {
      const unit = fs.readFileSync(path.join(home, '.config', 'systemd', 'user', 'soma-agent.service'), 'utf8');
      expect(unit).toContain(path.join(agentHome(), 'bin', 'soma-agent.mjs'));
      expect(fs.readFileSync(path.join(root, 'systemctl.log'), 'utf8')).toMatch(
        /^--user restart soma-agent\.service$/m,
      );
    }
    // The token was spent.
    expect(main.services.tokens.consume(issued.token)).toEqual({ ok: false, reason: 'used' });
  }, 180_000);

  it('the agent dials out, authenticates and shows online in the owner’s list', async () => {
    agent = spawn(process.execPath, [path.join(agentHome(), 'bin', 'soma-agent.mjs'), 'run'], {
      env: env(),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    agent.stdout?.on('data', (d) => {
      output += d;
    });
    agent.stderr?.on('data', (d) => {
      output += d;
    });
    await waitFor(() => main.services.hub.isOnline(nodeId), 30_000, `the node online (agent said: ${output})`);
    const res = await fetch(`${main.url}/api/remote-nodes`, { headers: { 'x-test-user': 'U_OWNER' } });
    const body = (await res.json()) as { nodes: Array<{ lastSeen: unknown }> };
    expect(body.nodes).toEqual([expect.objectContaining({ id: nodeId, online: true, name: 'e2e-mac' })]);
    expect(body.nodes[0].lastSeen).toEqual(expect.any(String));
    const state = JSON.parse(fs.readFileSync(path.join(agentHome(), 'state.json'), 'utf8'));
    await waitFor(
      () => JSON.parse(fs.readFileSync(path.join(agentHome(), 'state.json'), 'utf8')).connection === 'online',
      10_000,
      `the agent to report online (was ${state.connection})`,
    );
  }, 60_000);

  it('delete: the agent receives revoked, deletes its credentials and exits 3; the old key is refused', async () => {
    const exited = new Promise<number | null>((resolve) => agent?.once('exit', (code) => resolve(code)));
    const res = await fetch(`${main.url}/api/remote-nodes/${nodeId}`, {
      method: 'DELETE',
      headers: { 'x-test-user': 'U_OWNER', 'x-csrf-token': 'good' },
    });
    expect(res.status).toBe(200);
    expect(await exited).toBe(EXIT_REVOKED);
    expect(fs.existsSync(path.join(agentHome(), 'credentials.json'))).toBe(false);
    expect(main.services.hub.isOnline(nodeId)).toBe(false);

    // Someone kept a copy of the key: the main side answers `revoked` and closes.
    const socket = new WebSocket(`${main.url.replace(/^http/, 'ws')}/agent/connect`);
    const frames: string[] = [];
    const closed = new Promise<void>((resolve) => socket.on('close', () => resolve()));
    socket.on('message', (raw) => {
      const frame = decodeControlFrame(raw.toString(), 'main');
      frames.push(frame.type);
      if (frame.type === 'challenge') {
        socket.send(
          encodeControlFrame(createNodeAuthFrame({ privateKey: credentials.privateKey, nodeId, nonce: frame.nonce })),
        );
      }
    });
    await closed;
    expect(frames).toEqual(['challenge', 'revoked']);
  }, 60_000);
  it('a custom SOMA_AGENT_HOME that does not exist yet: the pasted line registers and installs there (review round 1, #1547)', async () => {
    const issued = main.services.tokens.issue('U_OWNER');
    if (!issued.ok) throw new Error('rate limited');
    const custom = path.join(root, 'custom-agent-home');
    const run = await new Promise<{ status: number | null; stderr: string }>((resolve) => {
      const child = spawn(
        '/bin/bash',
        ['-c', `curl -fsSL '${main.url}/agent/install.sh' | bash -s -- --token '${issued.token}' --name e2e-custom`],
        { env: { ...env(), SOMA_AGENT_HOME: custom }, stdio: ['ignore', 'pipe', 'pipe'] },
      );
      let stderr = '';
      child.stderr.on('data', (d) => {
        stderr += d;
      });
      child.stdout.resume();
      const timer = setTimeout(() => child.kill('SIGKILL'), 120_000);
      child.on('close', (status) => {
        clearTimeout(timer);
        resolve({ status, stderr });
      });
    });
    expect(run.stderr).toBe('');
    expect(run.status).toBe(0);
    expect(fs.existsSync(path.join(custom, 'credentials.json'))).toBe(true);
    expect(fs.existsSync(path.join(custom, 'bin', 'soma-agent.mjs'))).toBe(true);
    expect(main.services.registry.active().map((n) => n.name)).toEqual(['e2e-custom']);
  }, 180_000);
  it('an agent home whose run/ is a link to a folder outside it: the service step fails and leaves that folder and the link as they were; the registration stays (RN-2a round 5, #1547 R5, #1610)', async () => {
    const issued = main.services.tokens.issue('U_OWNER');
    if (!issued.ok) throw new Error('rate limited');
    const linkHome = path.join(root, 'home-with-link');
    const agentHome = path.join(linkHome, '.soma-agent');
    const outside = path.join(root, 'outside');
    fs.mkdirSync(agentHome, { recursive: true, mode: 0o700 });
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'agent.lock'), 'not the agent’s\n');
    fs.writeFileSync(path.join(outside, 'keep.txt'), 'someone else’s\n');
    fs.symlinkSync(outside, path.join(agentHome, 'run'));
    const run = await new Promise<{ status: number | null; stderr: string }>((resolve) => {
      const child = spawn(
        '/bin/bash',
        ['-c', `curl -fsSL '${main.url}/agent/install.sh' | bash -s -- --token '${issued.token}' --name e2e-link`],
        { env: { ...env(), HOME: linkHome }, stdio: ['ignore', 'pipe', 'pipe'] },
      );
      let stderr = '';
      child.stderr.on('data', (d) => {
        stderr += d;
      });
      child.stdout.resume();
      const timer = setTimeout(() => child.kill('SIGKILL'), 120_000);
      child.on('close', (status) => {
        clearTimeout(timer);
        resolve({ status, stderr });
      });
    });
    expect(run.status).not.toBe(0);
    expect(run.stderr).toMatch(/link/);
    expect(fs.readlinkSync(path.join(agentHome, 'run'))).toBe(outside);
    expect(fs.readdirSync(outside).sort()).toEqual(['agent.lock', 'keep.txt']);
    expect(fs.readFileSync(path.join(outside, 'agent.lock'), 'utf8')).toBe('not the agent’s\n');
    expect(fs.readFileSync(path.join(outside, 'keep.txt'), 'utf8')).toBe('someone else’s\n');
    // #1610: a registration that worked is kept (the same line again needs no new token); the failed service step is not.
    expect(fs.existsSync(path.join(agentHome, 'credentials.json'))).toBe(true);
    expect(run.stderr).toMatch(/stays registered/);
    expect(fs.existsSync(path.join(linkHome, 'Library', 'LaunchAgents', 'ai.2lab.soma-agent.plist'))).toBe(false);
    expect(fs.existsSync(path.join(linkHome, '.config', 'systemd', 'user', 'soma-agent.service'))).toBe(false);
  }, 180_000);
});
