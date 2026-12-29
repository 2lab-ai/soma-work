/**
 * soma-work's own MCP servers run in the bot's process. What a process of their own used to guarantee, held here on the
 * servers `McpConfigBuilder` really builds, spoken to over MCP as the Agent SDK's CLI speaks to them:
 *
 *   - no server is a command to start: every one is an instance (`type: 'sdk'`), a new one for each turn;
 *   - two turns at once, of two people in two threads, never see each other's identity, thread, files or admin flag;
 *   - a child a server starts (ssh here) gets the agent's reduced environment and the server's own settings — never the
 *     bot's: its Slack tokens, GitHub key and dashboard secret are not there;
 *   - nothing of a server's settings reaches the turn's debug log;
 *   - a server that cannot be made is left out of the turn, and the turn goes on.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { ROOT } = vi.hoisted(() => {
  const fs = require('node:fs') as typeof import('node:fs');
  const os = require('node:os') as typeof import('node:os');
  const path = require('node:path') as typeof import('node:path');
  return { ROOT: fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'internal-mcp-'))) };
});

vi.mock('../env-paths', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../env-paths')>()),
  CONFIG_FILE: `${ROOT}/config.json`,
  DATA_DIR: `${ROOT}/data`,
  SECRETS_DIR: `${ROOT}/secrets`,
}));

import { resetAdminUsersCache } from '../admin-utils';
import { loggableOptions } from '../agent-runtime/claude-code/loggable-options';
import { setQueryEnvAdditional } from '../auth/query-env-builder';
import { addUploadRoots, internalServerSettings } from '../internal-mcp-servers';
import { McpConfigBuilder, type SlackContext } from '../mcp-config-builder';
import type { McpManager } from '../mcp-manager';
import { slackFiles } from '../test-utils/slack-files';

const ADMIN = 'U0ADMIN1';
const ALICE = 'U0ALICE1';
const BOB = 'U0BOB001';
// Assembled, so no scanner takes a fixture for a credential.
const SLACK_TOKEN = ['xoxb', '1111111111', 'internalmcpfixture'].join('-');
const BOT_SECRETS = {
  SLACK_BOT_TOKEN: SLACK_TOKEN,
  SLACK_SIGNING_SECRET: 'slack-signing-secret-fixture',
  SLACK_APP_TOKEN: ['xapp', '1', 'fixture'].join('-'),
  GITHUB_PRIVATE_KEY: 'github-app-private-key-fixture',
  DASHBOARD_JWT_SECRET: 'dashboard-jwt-secret-fixture',
};
const BIN = path.join(ROOT, 'bin');
const SSH_ENV = path.join(ROOT, 'ssh-env');

const ALL = [
  'cron',
  'dev-tools',
  'mcp-tool-permission',
  'model-command',
  'phone',
  'server-tools',
  'slack-mcp',
  'user-action',
  'work-queue',
];

function manager(): McpManager {
  return {
    getServerConfiguration: vi.fn().mockResolvedValue({}),
    getDefaultAllowedTools: vi.fn().mockReturnValue([]),
  } as unknown as McpManager;
}

const turnOf = (user: string, channel: string, threadTs: string): SlackContext => ({ channel, threadTs, user });

async function serversOf(context: SlackContext): Promise<Record<string, any>> {
  const builder = new McpConfigBuilder(manager());
  return (await builder.buildConfig(context)).mcpServers ?? {};
}

/** A client of `instance`, as the CLI is one through the SDK's transport. */
async function connectInProcess(instance: any): Promise<Client> {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '1.0.0' });
  await Promise.all([instance.connect(serverSide), client.connect(clientSide)]);
  return client;
}

const textOf = (result: unknown): string =>
  (result as { content: Array<{ text?: string }> }).content.map((c) => c.text ?? '').join('\n');

const savedEnv = { ...process.env };

beforeEach(() => {
  for (const dir of [BIN, SSH_ENV, path.join(ROOT, 'data'), path.join(ROOT, 'secrets')]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.writeFileSync(
    path.join(ROOT, 'config.json'),
    JSON.stringify({
      'server-tools': {
        dev: { ssh: { host: 'dev.example.test' }, github: { token: 'x' }, phone: { number: '+15550100' } },
      },
    }),
  );
  // An `ssh` that writes down the environment it was given, under the host it was asked for.
  fs.writeFileSync(
    path.join(BIN, 'ssh'),
    `#!/bin/sh\n/usr/bin/env > "${SSH_ENV}/$$"\necho "ran for $SOMA_REQUESTER"\n`,
    { mode: 0o755 },
  );
  Object.assign(process.env, BOT_SECRETS, { ADMIN_USERS: ADMIN, PATH: `${BIN}:${savedEnv.PATH}` });
  setQueryEnvAdditional({ OPERATOR_TOOL_HOME: '/opt/operator' });
  resetAdminUsersCache();
});

afterEach(() => {
  for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
  Object.assign(process.env, savedEnv);
  setQueryEnvAdditional({});
  resetAdminUsersCache();
  fs.rmSync(SSH_ENV, { recursive: true, force: true });
});

afterAll(() => fs.rmSync(ROOT, { recursive: true, force: true }));

describe('every internal server is an instance in this process', () => {
  it('none is a command to start, and each turn gets instances of its own', async () => {
    const first = await serversOf(turnOf(ALICE, 'C0ALICE', '1.1'));
    const second = await serversOf(turnOf(ALICE, 'C0ALICE', '1.1'));
    expect(Object.keys(first).filter((name) => name !== 'permission-prompt')).toEqual(expect.arrayContaining(ALL));
    for (const name of ALL) {
      expect(first[name], name).toMatchObject({ type: 'sdk', name });
      expect(first[name], name).not.toHaveProperty('command');
      expect(first[name], name).not.toHaveProperty('env');
      expect(typeof first[name].instance.connect, name).toBe('function');
      expect(first[name].instance, name).not.toBe(second[name].instance);
    }
  });

  it('a server that cannot be made is left out, and the turn has the others', async () => {
    delete process.env.SLACK_BOT_TOKEN;
    const servers = await serversOf(turnOf(ALICE, 'C0ALICE', '1.1'));
    expect(servers).not.toHaveProperty('slack-mcp');
    expect(Object.keys(servers)).toEqual(expect.arrayContaining(ALL.filter((name) => name !== 'slack-mcp')));
  });
});

describe('what the model says in a thread (.prd/49 §3)', () => {
  it('goes out through the host, and only the work thread is the conversation it speaks in', async () => {
    const builder = new McpConfigBuilder(manager());
    const send = vi.fn(async () => ({ ts: '7.0', overflowTs: [] }));
    builder.setThreadOutput({ send, place: async (_channel, _thread, work) => work(() => {}) });
    const turn = { ...turnOf(ALICE, 'C0ALICE', '1.1'), conversationId: 'conv-1', sourceThreadTs: '9.9' };
    const { mcpServers } = await builder.buildConfig(turn);
    const client = await connectInProcess((mcpServers as Record<string, any>)['slack-mcp'].instance);
    const say = (args: Record<string, unknown>) => client.callTool({ name: 'send_thread_message', arguments: args });
    expect(JSON.parse(textOf(await say({ text: 'half way' })))).toMatchObject({ sent: true, message_ts: '7.0' });
    await say({ text: 'elsewhere', thread: 'source' });
    await client.close();
    const [work, source] = send.mock.calls.map((c) => (c as unknown[])[0]);
    expect(work).toMatchObject({ threadTs: '1.1', markdown: 'half way', conversationId: 'conv-1' });
    expect(source).toMatchObject({ threadTs: '9.9', markdown: 'elsewhere' });
    expect(source).not.toHaveProperty('conversationId');
  });

  it('a link stands in the same line of the thread it is sent to', async () => {
    const builder = new McpConfigBuilder(manager());
    // Nothing reaches Slack here: the line's turn never comes.
    const place = vi.fn(async (_channel: string, _thread: string) => Promise.reject(new Error('not now')));
    builder.setThreadOutput({ send: vi.fn(), place });
    const { mcpServers } = await builder.buildConfig({ ...turnOf(ALICE, 'C0ALICE', '1.1'), sourceThreadTs: '9.9' });
    const client = await connectInProcess((mcpServers as Record<string, any>)['slack-mcp'].instance);
    const link = (more: object) =>
      client.callTool({ name: 'send_link', arguments: { url: 'https://example.com/', ...more } });
    expect(textOf(await link({}))).toContain('not now');
    await link({ thread: 'source' });
    await client.close();
    expect(place.mock.calls.map(([channel, thread]) => [channel, thread])).toEqual([
      ['C0ALICE', '1.1'],
      ['C0ALICE', '9.9'],
    ]);
  });
});

describe('two turns at once', () => {
  it('each server keeps the identity, thread and files of the turn it was made for', async () => {
    const [alice, admin] = await Promise.all([
      serversOf(turnOf(ALICE, 'C0ALICE', '1.1')),
      serversOf(turnOf(ADMIN, 'C0ADMIN', '2.2')),
    ]);
    const context = (servers: Record<string, any>, name: string, key: string) =>
      JSON.parse(internalServerSettings(servers[name])?.[key] ?? 'null');
    expect(context(alice, 'cron', 'SOMA_CRON_CONTEXT')).toMatchObject({ user: ALICE, isAdmin: false });
    expect(context(admin, 'cron', 'SOMA_CRON_CONTEXT')).toMatchObject({ user: ADMIN, isAdmin: true });
    expect(internalServerSettings(alice['server-tools'])?.SOMA_REQUESTER).toBe(ALICE);
    expect(internalServerSettings(admin['server-tools'])?.SOMA_REQUESTER).toBe(ADMIN);

    // And in what the tools do: cron names, interleaved.
    const [a, b] = await Promise.all([connectInProcess(alice.cron.instance), connectInProcess(admin.cron.instance)]);
    const create = (client: typeof a, name: string) =>
      client.callTool({ name: 'cron_create', arguments: { name, expression: '0 9 * * *', prompt: 'hello' } });
    await Promise.all([create(a, 'alice-one'), create(b, 'admin-one'), create(a, 'alice-two'), create(b, 'admin-two')]);
    const jobs = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'cron-jobs.json'), 'utf8')).jobs as Array<{
      name: string;
      owner: string;
      channel: string;
    }>;
    const byName = Object.fromEntries(jobs.map((job) => [job.name, [job.owner, job.channel]]));
    expect(byName).toEqual({
      'alice-one': [ALICE, 'C0ALICE'],
      'alice-two': [ALICE, 'C0ALICE'],
      'admin-one': [ADMIN, 'C0ADMIN'],
      'admin-two': [ADMIN, 'C0ADMIN'],
    });
    // And in what their children are told, four at the same moment.
    const [c, d] = await Promise.all([
      connectInProcess(alice['server-tools'].instance),
      connectInProcess(admin['server-tools'].instance),
    ]);
    const exec = (client: typeof c) =>
      client.callTool({ name: 'ssh_exec', arguments: { server: 'dev', command: 'uptime' } });
    const answers = (await Promise.all([exec(c), exec(d), exec(c), exec(d)])).map(textOf);
    expect(answers.map((text) => /ran for (\S+)/.exec(text)?.[1])).toEqual([ALICE, ADMIN, ALICE, ADMIN]);
    await Promise.all([a, b, c, d].map((client) => client.close()));
  });

  it('a grant is asked about, and revoked, as the person of the turn — an admin’s turn beside it lends nothing', async () => {
    fs.writeFileSync(
      path.join(ROOT, 'data', 'mcp-tool-grants.json'),
      JSON.stringify({
        [BOB]: {
          'server-tools': {
            read: { grantedBy: ADMIN, grantedAt: new Date().toISOString(), expiresAt: '2999-01-01T00:00:00.000Z' },
          },
        },
      }),
    );
    const turns = await Promise.all(
      [ALICE, BOB, ADMIN].map(async (user) => {
        const servers = await serversOf(turnOf(user, `C-${user}`, '1.1'));
        return connectInProcess(servers['mcp-tool-permission'].instance);
      }),
    );
    const [alice, bob, admin] = turns;
    const check = (client: Client) => client.callTool({ name: 'check_permission', arguments: {} });
    const revoke = (client: Client) =>
      client.callTool({ name: 'revoke_permission', arguments: { user: BOB, server: 'server-tools' } });
    // At the same moment: each about its own person, and only the admin's turn may take a grant away.
    const [ofAlice, ofBob, ofAdmin, byAlice, byBob] = await Promise.all([
      check(alice),
      check(bob),
      check(admin),
      revoke(alice),
      revoke(bob),
    ]);
    expect(textOf(ofAlice)).toContain(ALICE);
    expect(textOf(ofAlice)).not.toContain('2999');
    expect(textOf(ofBob)).toContain(BOB);
    expect(textOf(ofBob)).toContain('2999');
    expect(textOf(ofAdmin)).not.toContain('2999');
    for (const refused of [byAlice, byBob]) expect(refused).toMatchObject({ isError: true });
    expect(textOf(await check(bob))).toContain('2999');
    expect(await revoke(admin)).not.toMatchObject({ isError: true });
    expect(textOf(await check(bob))).not.toContain('2999');
    await Promise.all(turns.map((client) => client.close()));
  });

  it('a file goes to the thread of the turn, and only from the folders that turn may upload from', async () => {
    const work = (user: string) => path.join(ROOT, `work-${user}`);
    const turns = await Promise.all(
      [ALICE, BOB].map(async (user) => {
        fs.mkdirSync(work(user), { recursive: true });
        fs.writeFileSync(path.join(work(user), 'note.txt'), `by ${user}`);
        const server = (await serversOf(turnOf(user, `C-${user}`, `${user}.1`)))['slack-mcp'];
        addUploadRoots(server, [work(user)]);
        const { files, taken: sent } = await slackFiles();
        server.instance.slack.files = files;
        return { user, sent, client: await connectInProcess(server.instance) };
      }),
    );
    const send = (client: Client, of: string) =>
      client.callTool({ name: 'send_file', arguments: { file_path: path.join(work(of), 'note.txt') } });
    const [a, b] = turns;
    const [own, ownToo, others, othersToo] = await Promise.all([
      send(a.client, ALICE),
      send(b.client, BOB),
      send(a.client, BOB),
      send(b.client, ALICE),
    ]);
    for (const ok of [own, ownToo]) expect(ok, textOf(ok)).not.toMatchObject({ isError: true });
    for (const refused of [others, othersToo]) expect(refused).toMatchObject({ isError: true });
    for (const { user, sent } of turns) {
      expect(sent.map((u) => [u.channel_id, u.thread_ts, String(u.file)])).toEqual([
        [`C-${user}`, `${user}.1`, `by ${user}`],
      ]);
    }
    await Promise.all(turns.map(({ client }) => client.close()));
  });

  it('an upload root given to one turn is not the other’s', async () => {
    const alice = await serversOf(turnOf(ALICE, 'C0ALICE', '1.1'));
    const bob = await serversOf(turnOf(BOB, 'C0BOB', '3.3'));
    const mine = path.join(ROOT, 'alice-work');
    addUploadRoots(alice['slack-mcp'], [mine]);
    expect(alice['slack-mcp'].instance.env.SOMA_UPLOAD_ROOTS).toContain(mine);
    expect(bob['slack-mcp'].instance.env.SOMA_UPLOAD_ROOTS).not.toContain(mine);
    expect(bob['slack-mcp'].instance.env.SOMA_UPLOAD_ROOTS).toContain(BOB);
    expect(alice['slack-mcp'].instance.env.SOMA_UPLOAD_ROOTS).not.toContain(BOB);
  });
});

describe('the bot’s environment', () => {
  it('no instance holds a secret of the bot it was not given, and a child it starts sees none', async () => {
    const servers = await serversOf(turnOf(ADMIN, 'C0ADMIN', '2.2'));
    const given: Record<string, string[]> = { 'slack-mcp': [SLACK_TOKEN], 'mcp-tool-permission': [SLACK_TOKEN] };
    for (const name of ALL) {
      const held = JSON.stringify(servers[name].instance.env);
      for (const secret of Object.values(BOT_SECRETS)) {
        if (given[name]?.includes(secret)) continue;
        expect(held.includes(secret), `${name} holds a bot secret`).toBe(false);
      }
    }
    const client = await connectInProcess(servers['server-tools'].instance);
    const answer = await client.callTool({ name: 'list_service', arguments: { server: 'dev' } });
    await client.close();
    expect(answer).toBeDefined();
    const seen = fs.readdirSync(SSH_ENV).map((file) => fs.readFileSync(path.join(SSH_ENV, file), 'utf8'));
    expect(seen).toHaveLength(1);
    for (const secret of Object.values(BOT_SECRETS)) expect(seen[0].includes(secret)).toBe(false);
    expect(seen[0]).not.toMatch(/^(SLACK_|GITHUB_|DASHBOARD_|CLAUDE_CODE_OAUTH_TOKEN|ANTHROPIC_)/m);
    // What the agent's own tools get is there: the PATH, the operator's claude.env.
    expect(seen[0]).toContain('OPERATOR_TOOL_HOME=/opt/operator');
    expect(seen[0]).toMatch(/^PATH=/m);
  });

  it('the turn’s debug log names the servers and holds nothing of their settings', async () => {
    const mcpServers = await serversOf(turnOf(ALICE, 'C0ALICE', '1.1'));
    const logged = loggableOptions({ mcpServers } as never);
    const text = JSON.stringify(logged);
    expect(Object.keys(logged.mcpServers as object)).toEqual(Object.keys(mcpServers));
    expect(text).not.toContain(SLACK_TOKEN);
    expect(text).not.toContain('SOMA_REQUESTER');
    expect((logged.mcpServers as Record<string, unknown>)['slack-mcp']).toEqual({
      type: 'sdk',
      name: 'slack-mcp',
      instance: 'in-process',
    });
  });
});
