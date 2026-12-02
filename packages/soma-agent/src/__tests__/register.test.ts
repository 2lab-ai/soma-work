/**
 * `soma-agent register` (#1528): make a key pair here, send only the public half with the one-time token, keep the
 * node id and the private key in `~/.soma-agent/credentials.json` (0600, folder 0700), and make the work root (0700) if
 * it is missing. A registration that fails leaves nothing behind that it made.
 */
import { createPublicKey } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createNodeAuthFrame, newChallengeNonce, verifyNodeAuth } from '@soma/remote-node/node-auth';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type FakeMain, startFakeMain } from '../__fixtures__/fake-main';
import { readCredentials } from '../credentials';
import { agentPaths } from '../paths';
import { mainOrigin, RegistrationError, registerNode } from '../register';

const MACHINE = { os: 'darwin', arch: 'arm64', cores: 12, memBytes: 34_359_738_368, hostname: 'test-machine' };
let root: string;
let userHome: string;
let main: FakeMain;

beforeEach(async () => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'soma-agent-register-')));
  userHome = path.join(root, 'home');
  fs.mkdirSync(userHome);
  main = await startFakeMain({ tokens: ['swreg_ok_1', 'swreg_ok_2'] });
});

afterEach(async () => {
  await main.close();
  fs.rmSync(root, { recursive: true, force: true });
});

function mode(file: string): number {
  return fs.statSync(file).mode & 0o777;
}

describe('register', { timeout: 30_000 }, () => {
  it('registers: public key to the main, private key and node id in an owner-only credentials file', async () => {
    const paths = agentPaths(path.join(userHome, '.soma-agent'));
    const credentials = await registerNode({
      url: main.url,
      token: 'swreg_ok_1',
      name: 'my mac',
      workRoot: '~/soma-work',
      paths,
      userHome,
      machine: MACHINE,
    });

    const node = main.nodes.get(credentials.nodeId);
    if (!node) throw new Error('the main side did not keep the node');
    expect(node.body).toEqual({
      token: 'swreg_ok_1',
      publicKey: credentials.publicKey,
      name: 'my mac',
      os: 'darwin',
      arch: 'arm64',
      cores: 12,
      memBytes: 34_359_738_368,
      workRoot: path.join(userHome, 'soma-work'),
    });
    // Only the public half crossed: nothing in the request reads as a private key.
    expect(JSON.stringify(node.body)).not.toContain(credentials.privateKey);
    expect(
      createPublicKey({ key: Buffer.from(node.publicKey, 'base64'), format: 'der', type: 'spki' }).asymmetricKeyType,
    ).toBe('ed25519');

    expect(mode(paths.home)).toBe(0o700);
    expect(mode(paths.credentials)).toBe(0o600);
    expect(readCredentials(paths)).toEqual(credentials);
    expect(credentials).toMatchObject({
      version: 1,
      url: main.url,
      name: 'my mac',
      workRoot: path.join(userHome, 'soma-work'),
    });
    expect(mode(path.join(userHome, 'soma-work'))).toBe(0o700);
    // Only the credentials file was written in the agent home, and the marker that makes the home the agent's.
    expect(fs.readdirSync(paths.home).sort()).toEqual(['credentials.json', 'owned.json']);
    expect(JSON.parse(fs.readFileSync(path.join(paths.home, 'owned.json'), 'utf8'))).toEqual({
      version: 1,
      kind: 'soma-agent-home',
      made: true,
      nonce: expect.stringMatching(/^[0-9a-f]{32}$/),
    });
    expect(mode(path.join(paths.home, 'owned.json'))).toBe(0o600);

    // The stored private key answers a challenge the main side accepts with the key it was sent.
    const nonce = newChallengeNonce();
    const frame = createNodeAuthFrame({ privateKey: credentials.privateKey, nodeId: credentials.nodeId, nonce });
    expect(verifyNodeAuth(frame, { nodeId: credentials.nodeId, nonce, publicKey: node.publicKey })).toEqual({
      ok: true,
    });
  });

  it('defaults the name to the machine name and the work root to ~/soma-work, and keeps an existing work root as it is', async () => {
    const paths = agentPaths(path.join(userHome, '.soma-agent'));
    fs.mkdirSync(path.join(userHome, 'soma-work'), { mode: 0o755 });
    fs.chmodSync(path.join(userHome, 'soma-work'), 0o755);
    const credentials = await registerNode({ url: main.url, token: 'swreg_ok_1', paths, userHome, machine: MACHINE });
    expect(credentials.name).toBe('test-machine');
    expect(credentials.workRoot).toBe(path.join(userHome, 'soma-work'));
    expect(mode(path.join(userHome, 'soma-work'))).toBe(0o755);
  });

  it('leaves nothing behind when the main refuses the token', async () => {
    const paths = agentPaths(path.join(userHome, '.soma-agent'));
    const error = await registerNode({
      url: main.url,
      token: 'swreg_wrong',
      workRoot: '~/work/deep/root',
      paths,
      userHome,
      machine: MACHINE,
    }).catch((e) => e);
    expect(error).toBeInstanceOf(RegistrationError);
    expect(error.message).toMatch(/401/);
    expect(error.message).not.toContain('swreg_wrong');
    expect(fs.readdirSync(userHome)).toEqual([]);
  });

  it('leaves nothing behind when the main cannot be reached', async () => {
    const paths = agentPaths(path.join(userHome, '.soma-agent'));
    const url = main.url;
    await main.close();
    main = await startFakeMain();
    const error = await registerNode({ url, token: 'swreg_ok_1', paths, userHome, machine: MACHINE }).catch((e) => e);
    expect(error).toBeInstanceOf(RegistrationError);
    expect(fs.readdirSync(userHome)).toEqual([]);
  });

  it('leaves nothing behind when the main answers without a usable node id', async () => {
    await main.close();
    main = await startFakeMain({ registerAnswer: () => ({ status: 200, body: { nodeId: '../../etc' } }) });
    const paths = agentPaths(path.join(userHome, '.soma-agent'));
    const error = await registerNode({ url: main.url, token: 't', paths, userHome, machine: MACHINE }).catch((e) => e);
    expect(error).toBeInstanceOf(RegistrationError);
    expect(fs.readdirSync(userHome)).toEqual([]);
  });

  it('keeps an existing agent home and work root on failure, removing only what it made', async () => {
    const paths = agentPaths(path.join(userHome, '.soma-agent'));
    fs.mkdirSync(paths.home, { mode: 0o700 });
    fs.writeFileSync(path.join(paths.home, 'config.json'), '{}');
    fs.mkdirSync(path.join(userHome, 'soma-work'));
    await registerNode({ url: main.url, token: 'nope', paths, userHome, machine: MACHINE }).catch(() => undefined);
    expect(fs.readdirSync(paths.home)).toEqual(['config.json']);
    expect(fs.existsSync(path.join(userHome, 'soma-work'))).toBe(true);
  });

  it('on failure removes only the folders it made that are still empty — a file put there meanwhile survives', async () => {
    const workRoot = path.join(userHome, 'work', 'deep', 'root');
    await main.close();
    main = await startFakeMain({
      registerAnswer: () => {
        // While the registration is in flight, something else writes into the folder it just made.
        fs.writeFileSync(path.join(userHome, 'work', 'notes.txt'), 'mine');
        return { status: 401, body: { error: 'invalid token' } };
      },
    });
    const paths = agentPaths(path.join(userHome, '.soma-agent'));
    const error = await registerNode({ url: main.url, token: 't', workRoot, paths, userHome, machine: MACHINE }).catch(
      (e) => e,
    );
    expect(error).toBeInstanceOf(RegistrationError);
    expect(fs.readFileSync(path.join(userHome, 'work', 'notes.txt'), 'utf8')).toBe('mine');
    // The empty folders it made are gone; the one holding someone's file stays.
    expect(fs.existsSync(path.join(userHome, 'work', 'deep'))).toBe(false);
    expect(fs.existsSync(paths.home)).toBe(false);
  });

  it('refuses to register twice without asking the main', async () => {
    const paths = agentPaths(path.join(userHome, '.soma-agent'));
    await registerNode({ url: main.url, token: 'swreg_ok_1', paths, userHome, machine: MACHINE });
    const registrations = main.count('register');
    const error = await registerNode({ url: main.url, token: 'swreg_ok_2', paths, userHome, machine: MACHINE }).catch(
      (e) => e,
    );
    expect(error).toBeInstanceOf(RegistrationError);
    expect(error.message).toMatch(/already registered/);
    expect(main.count('register')).toBe(registrations);
  });

  it('takes the main origin over https, or plain http on this machine only', () => {
    expect(mainOrigin('https://soma.example.com')).toBe('https://soma.example.com');
    expect(mainOrigin('https://soma.example.com/')).toBe('https://soma.example.com');
    expect(mainOrigin('http://127.0.0.1:8080')).toBe('http://127.0.0.1:8080');
    expect(mainOrigin('http://localhost:3000')).toBe('http://localhost:3000');
    for (const bad of [
      'http://soma.example.com',
      'ftp://soma.example.com',
      'https://soma.example.com/api',
      'soma',
      '',
    ]) {
      expect(() => mainOrigin(bad)).toThrow(RegistrationError);
    }
  });
});
