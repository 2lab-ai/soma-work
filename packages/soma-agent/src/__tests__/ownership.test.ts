/**
 * The agent home is the agent's alone (#1528, review round 2). A custom home (`SOMA_AGENT_HOME`) that already holds
 * someone else's files is refused — by register, by run, by install and by uninstall — before anything in it is
 * written or removed; a CLI cache folder the agent did not make is never deleted; and an `owned.json` the agent cannot
 * read stops uninstall from deleting anything.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { startFakeMain } from '../__fixtures__/fake-main';
import { startAgent } from '../agent';
import { CliCacheError, createCliCache } from '../cli-cache';
import type { NodeCredentials } from '../credentials';
import { EXIT_FAILURE } from '../exit-codes';
import { installService, type RunCommand, ServiceError, uninstallService } from '../launchd';
import { AgentHomeError, claimAgentHome, ownedPathProblem, requireAgentHome } from '../ownership';
import { agentPaths } from '../paths';
import { RegistrationError, registerNode } from '../register';

let root: string;
let userHome: string;

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'soma-agent-owned-')));
  userHome = path.join(root, 'home');
  fs.mkdirSync(userHome);
});
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

const launchctl: RunCommand = (_command, args) =>
  args[0] === 'print' ? { status: 113, stdout: '', stderr: '' } : { status: 0, stdout: '', stderr: '' };

/** Every file under `dir` with its content (folders as `/`). */
function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const entry of fs.readdirSync(dir, { recursive: true }).map(String).sort()) {
    const full = path.join(dir, entry);
    out[entry] = fs.statSync(full).isDirectory() ? '/' : fs.readFileSync(full, 'utf8');
  }
  return out;
}

describe('the agent home', { timeout: 30_000 }, () => {
  it('someone else’s folder as a custom home: register, run, a CLI cache lookup and uninstall leave every file as it was', async () => {
    const home = path.join(userHome, 'shared');
    fs.mkdirSync(path.join(home, 'cli', '9.9.1'), { recursive: true });
    // Files of the user's own, named like the agent's.
    fs.writeFileSync(path.join(home, 'owned.json'), 'my list of owned things, not JSON');
    fs.writeFileSync(path.join(home, 'state.json'), '{"mine":true}');
    fs.writeFileSync(path.join(home, 'cli', '9.9.1', 'claude'), '#!/bin/sh\necho mine\n');
    fs.writeFileSync(path.join(home, 'notes.txt'), 'keep me');
    const before = snapshot(home);
    const paths = agentPaths(home);
    const main = await startFakeMain({ tokens: ['swreg_shared'] });
    try {
      const registered = await registerNode({ url: main.url, token: 'swreg_shared', paths, userHome }).catch(
        (e: Error) => e,
      );
      expect(registered).toBeInstanceOf(Error);
      expect(String((registered as Error).message)).toMatch(/not the agent's|someone else/);
      expect(snapshot(home)).toEqual(before);

      const credentials: NodeCredentials = {
        version: 1,
        nodeId: 'node_shared',
        url: main.url,
        name: 'mac',
        workRoot: path.join(userHome, 'soma-work'),
        publicKey: 'pub',
        privateKey: 'priv',
        registeredAt: '2026-11-30T00:00:00.000Z',
      };
      const agent = startAgent({
        paths,
        credentials,
        cliCache: createCliCache({ dir: paths.cliCache, registry: 'http://127.0.0.1:9' }),
        cliEnv: {},
        log: () => undefined,
      });
      const code = await Promise.race([
        agent.done,
        new Promise<number>((resolve) => setTimeout(() => resolve(agent.stop()), 3_000)),
      ]);
      expect(code).toBe(EXIT_FAILURE);
      expect(snapshot(home)).toEqual(before);

      const lookup = await createCliCache({ dir: paths.cliCache, registry: 'http://127.0.0.1:9' })
        .resolve('9.9.1', '2.9.1')
        .catch((e: Error) => e);
      expect(lookup).toBeInstanceOf(CliCacheError);
      expect(snapshot(home)).toEqual(before);

      const installed = await installService({
        paths,
        userHome,
        uid: 501,
        programArguments: ['/node', '/agent.js', 'run'],
        environment: {},
        run: launchctl,
      }).catch((e: Error) => e);
      expect(installed).toBeInstanceOf(Error);
      const removed = await uninstallService({
        paths,
        userHome,
        uid: 501,
        run: launchctl,
        sleep: async () => undefined,
      })
        .then(() => 'removed')
        .catch((e: Error) => e);
      expect(removed).toBeInstanceOf(ServiceError);
    } finally {
      await main.close();
    }
    expect(snapshot(home)).toEqual(before);
  });

  it('an agent home whose owned.json cannot be read: uninstall deletes nothing and says why', async () => {
    const home = path.join(userHome, 'agent-home');
    const paths = agentPaths(home);
    const main = await startFakeMain({ tokens: ['swreg_damaged'] });
    try {
      await registerNode({ url: main.url, token: 'swreg_damaged', paths, userHome });
    } finally {
      await main.close();
    }
    fs.writeFileSync(path.join(home, 'owned.json'), '{ damaged');
    const before = snapshot(home);
    const installed = await installService({
      paths,
      userHome,
      uid: 501,
      programArguments: ['/node', '/agent.js', 'run'],
      environment: {},
      run: launchctl,
    }).catch((e: Error) => e);
    expect(installed).toBeInstanceOf(ServiceError);
    expect(snapshot(home)).toEqual(before);
    const removed = await uninstallService({ paths, userHome, uid: 501, run: launchctl, sleep: async () => undefined })
      .then(() => 'removed')
      .catch((e: Error) => e);
    expect(removed).toBeInstanceOf(ServiceError);
    expect(String((removed as Error).message)).toMatch(/owned\.json/);
    expect(snapshot(home)).toEqual(before);
  });

  it('a missing custom home becomes the agent’s: register makes it, uninstall removes all of it', async () => {
    const home = path.join(userHome, 'fresh');
    const paths = agentPaths(home);
    const main = await startFakeMain({ tokens: ['swreg_fresh'] });
    try {
      await registerNode({ url: main.url, token: 'swreg_fresh', paths, userHome });
    } finally {
      await main.close();
    }
    await installService({
      paths,
      userHome,
      uid: 501,
      programArguments: ['/node', '/agent.js', 'run'],
      environment: {},
      run: launchctl,
    });
    await uninstallService({ paths, userHome, uid: 501, run: launchctl, sleep: async () => undefined });
    expect(fs.existsSync(home)).toBe(false);
  });

  it.each([
    ['a file of its own', 'notes.txt', 'mine, written while the registration was in flight'],
    ['an owned.json of its own', 'owned.json', '{"version":1,"kind":"soma-agent-home","made":false,"nonce":"theirs"}'],
    ['a credentials.json of its own', 'credentials.json', '{"theirs":true}'],
  ])('someone writes %s into the home while the registration is in flight: it keeps its exact content, and register refuses', async (_what, name, content) => {
    const home = path.join(userHome, `racing-${name}`);
    const paths = agentPaths(home);
    const main = await startFakeMain({
      registerAnswer: () => {
        // The home was claimed before the request; this lands while it is pending.
        fs.writeFileSync(path.join(home, name), content);
        return { status: 200, body: { nodeId: 'node_racing' } };
      },
    });
    try {
      const error = await registerNode({ url: main.url, token: 'swreg_racing', paths, userHome }).catch(
        (e: Error) => e,
      );
      expect(error).toBeInstanceOf(RegistrationError);
      expect((error as Error).message).toMatch(/changed|not the agent's/);
    } finally {
      await main.close();
    }
    expect(fs.readFileSync(path.join(home, name), 'utf8')).toBe(content);
    // Only what register made is gone: its own marker (and credentials, which it never wrote).
    expect(fs.readdirSync(home)).toEqual([name]);
  });

  it('register claims the home before it asks the main host: a home whose marker another register holds is refused without a request', async () => {
    const home = path.join(userHome, 'claimed');
    const paths = agentPaths(home);
    fs.mkdirSync(home);
    let requests = 0;
    let second: unknown;
    const main = await startFakeMain({
      registerAnswer: () => {
        requests += 1;
        return { status: 200, body: { nodeId: 'node_first' } };
      },
    });
    try {
      const firstRegistration = registerNode({ url: main.url, token: 'swreg_a', paths, userHome });
      // While the first is in flight (its claim already on disk), a second one on the same home.
      second = await registerNode({ url: main.url, token: 'swreg_b', paths, userHome }).catch((e: Error) => e);
      await firstRegistration;
    } finally {
      await main.close();
    }
    expect(second).toBeInstanceOf(RegistrationError);
    expect(requests).toBe(1);
  });

  it('an agent path not of its kind — `run` a file, `credentials.json` a folder — is refused, and a home of its own passes', () => {
    const paths = agentPaths(path.join(root, 'kinds'));
    fs.mkdirSync(paths.home, { mode: 0o700 });
    claimAgentHome(paths, true);
    fs.mkdirSync(paths.run);
    expect(ownedPathProblem(paths)).toBeUndefined();
    fs.rmdirSync(paths.run);
    fs.writeFileSync(paths.run, 'not a folder');
    expect(ownedPathProblem(paths)).toMatch(/is not a folder/);
    expect(() => requireAgentHome(paths)).toThrow(AgentHomeError);
    fs.rmSync(paths.run);
    fs.mkdirSync(paths.credentials);
    expect(ownedPathProblem(paths)).toMatch(/is not a file/);
  });

  it('a claim is exclusive: a second claim on the same home is refused, and the first stays its own', () => {
    const paths = agentPaths(path.join(userHome, 'two-claims'));
    fs.mkdirSync(paths.home);
    const first = claimAgentHome(paths, true);
    expect(() => claimAgentHome(paths, false)).toThrow(AgentHomeError);
    expect(first.isOurs()).toBe(true);
  });

  it('a CLI cache folder without the agent’s manifest is never deleted — the lookup is refused instead', async () => {
    const dir = path.join(root, 'cache');
    fs.mkdirSync(path.join(dir, '9.9.1'), { recursive: true });
    fs.writeFileSync(path.join(dir, '9.9.1', 'claude'), 'not the agent’s');
    const error = await createCliCache({ dir, registry: 'http://127.0.0.1:9' })
      .resolve('9.9.1', '2.9.1')
      .catch((e: Error) => e);
    expect(error).toBeInstanceOf(CliCacheError);
    expect(fs.readFileSync(path.join(dir, '9.9.1', 'claude'), 'utf8')).toBe('not the agent’s');
  });
});
