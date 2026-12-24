/**
 * What ended with the process when server-tools had one of its own, now that it runs in the bot: a cancelled call and
 * the end of the turn stop the ssh a call started — a command's and a database tunnel's — and what one turn proved
 * about a commit is no other turn's proof.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { connectInProcess } from '../__fixtures__/in-process-client.js';
import { ServerToolsMcpServer } from './server-tools-mcp-server.js';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'server-tools-lifecycle-'));
const PID = path.join(ROOT, 'ssh-pid');
const ENV = {
  PATH: `${path.join(ROOT, 'bin')}:/usr/bin:/bin`,
  SOMA_CONFIG_FILE: path.join(ROOT, 'config.json'),
  SOMA_SECRETS_DIR: path.join(ROOT, 'secrets'),
};

beforeAll(() => {
  fs.mkdirSync(path.join(ROOT, 'bin'));
  fs.mkdirSync(ENV.SOMA_SECRETS_DIR, { mode: 0o700 });
  fs.writeFileSync(path.join(ENV.SOMA_SECRETS_DIR, 'gh-env'), 'tok-lifecycle\n', { mode: 0o600 });
  fs.writeFileSync(path.join(ROOT, 'bin', 'ssh'), `#!/bin/sh\necho $$ > "${PID}"\nexec sleep 120\n`, { mode: 0o755 });
  fs.writeFileSync(
    ENV.SOMA_CONFIG_FILE,
    JSON.stringify({
      'server-tools': {
        dev: {
          ssh: { host: 'dev.example.test' },
          databases: { app: { type: 'mysql', host: 'db', port: 3306, user: 'u', password: 'p' } },
          github: { repos: ['acme/app'], token: { $secret: 'gh-env' } },
        },
      },
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  fs.rmSync(PID, { force: true });
});
afterAll(() => fs.rmSync(ROOT, { recursive: true, force: true }));

const until = async (probe: () => boolean, what: string) => {
  const deadline = Date.now() + 20_000;
  while (!probe()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
};

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** The pid of the ssh the running call started. */
async function sshPid(): Promise<number> {
  await until(() => fs.existsSync(PID) && fs.readFileSync(PID, 'utf8').trim() !== '', 'ssh');
  return Number(fs.readFileSync(PID, 'utf8'));
}

const CALLS = [
  ['a command', 'ssh_exec', { server: 'dev', command: 'uptime' }],
  ['a database tunnel', 'db_query', { server: 'dev', database: 'app', query: 'SELECT 1' }],
] as const;

describe('the ssh of a call', () => {
  it.each(CALLS)('%s: a cancelled call stops it', async (_what, name, args) => {
    const client = await connectInProcess(new ServerToolsMcpServer(ENV));
    const cancel = new AbortController();
    const call = client
      .callTool({ name, arguments: args }, undefined, { signal: cancel.signal })
      .catch(() => undefined);
    const pid = await sshPid();
    expect(alive(pid)).toBe(true);
    cancel.abort();
    await until(() => !alive(pid), 'the ssh to be stopped');
    await call;
    await client.close();
  });

  it.each(CALLS)('%s: the end of the turn stops it', async (_what, name, args) => {
    const client = await connectInProcess(new ServerToolsMcpServer(ENV));
    const call = client.callTool({ name, arguments: args }).catch(() => undefined);
    const pid = await sshPid();
    expect(alive(pid)).toBe(true);
    await client.close();
    await until(() => !alive(pid), 'the ssh to be stopped');
    await call;
  });
});

describe('two turns reading GitHub', () => {
  it('a commit one turn proved is asked about again by the other', async () => {
    const asked: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      const p = String(url).replace('https://api.github.com', '');
      asked.push(p);
      const body = p === '/repos/acme/app' ? { default_branch: 'main' } : { status: 'ahead', files: [] };
      return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) };
    });
    const read = async (client: Client) => {
      const from = asked.length;
      const answer = await client.callTool({
        name: 'gh_read',
        arguments: { server: 'dev', path: `repos/acme/app/commits/${'a'.repeat(40)}` },
      });
      expect(answer, JSON.stringify(answer)).not.toMatchObject({ isError: true });
      return asked.slice(from);
    };
    const [one, two] = await Promise.all([
      connectInProcess(new ServerToolsMcpServer(ENV)),
      connectInProcess(new ServerToolsMcpServer(ENV)),
    ]);
    const first = await read(one);
    expect(first.length).toBeGreaterThan(1);
    // The same turn does not ask again; another turn, which may read with another account, does.
    expect((await read(one)).length).toBeLessThan(first.length);
    expect(await read(two)).toEqual(first);
    await Promise.all([one.close(), two.close()]);
  });
});
