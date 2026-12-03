/**
 * dev-tools `gh` lists the accounts a session can choose (#1578): the tool description names every server-tools server
 * whose `github` section `account` would accept, with the bases it approves and merges into — names and bases only,
 * never a token, a secret name or a repository. Without such a server the description is exactly the one without
 * accounts. The list is read from `SOMA_CONFIG_FILE` whenever the tool list is produced, without resolving a secret.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GH_TOOL, ghToolFor, listGithubAccounts } from './dev-tools-mcp-server';

// The live-server test starts a real node process; on a loaded host one start can take seconds.
vi.setConfig({ testTimeout: 45_000 });

/** Strings that must never reach a description or a log: none of them occurs in the description without accounts. */
const STORED_TOKEN = 'tok-stored-value-7q4k';
const PLAIN_TOKEN = 'tok-plain-in-config-7q4k';
const SECRET_NAMES = ['gh-secret-zeta-7q4k', 'gh-secret-dev2-7q4k', 'gh-secret-perm-7q4k', 'gh-secret-badname-7q4k'];
const REPOS = ['acme/zeta-repo-7q4k', 'acme/dev2-repo-7q4k'];
const BAD_JSON_MARK = 'mk7q4k';
/** Invalid where the mark stands, so the parse error quotes it: a log of the error itself would carry it. */
const BAD_JSON = `{"server-tools": {"acme-dev2": ${BAD_JSON_MARK}}}`;

const SENTENCE =
  'Accounts on this host: acme-dev2 (approves into develop; no merges), zeta-prod (approves into main, release; ' +
  'merges into main). Use account only for those two forms; everything else is gh as the bot.';

let root: string;
let configFile: string;
let secrets: string;

function github(over: Record<string, unknown>) {
  return {
    token: { $secret: 'gh-secret-default-7q4k' },
    repos: ['acme/app'],
    approveWhen: { authors: ['soma-bot[bot]'], bases: ['develop'] },
    ...over,
  };
}

/** The keys out of order on purpose: valid ones reversed, refused ones in between. */
function twoAccounts() {
  return {
    'server-tools': {
      // approves and merges
      'zeta-prod': {
        envUser: 'env:zeta-prod',
        github: github({
          token: { $secret: 'gh-secret-zeta-7q4k' },
          repos: [REPOS[0]],
          approveWhen: { authors: ['soma-bot[bot]'], bases: ['main', 'release'] },
          mergeWhen: { authors: ['soma-bot[bot]'], bases: ['main'] },
          mergeMethods: ['squash'],
        }),
      },
      // not a server name an account may have
      'bad name': { github: github({ token: { $secret: 'gh-secret-badname-7q4k' } }) },
      // the reserved key is tool permission config, not a server
      permission: { github: github({ token: { $secret: 'gh-secret-perm-7q4k' } }) },
      nogh: { ssh: { host: 'other-host' } },
      // a token written into config.json is never used
      plain: { github: github({ token: PLAIN_TOKEN }) },
      // a string where a list belongs: loadEnvGithub refuses the section
      'string-authors': { github: github({ approveWhen: { authors: 'soma-bot[bot]', bases: ['develop'] } }) },
      // approves only
      'acme-dev2': {
        github: github({ token: { $secret: 'gh-secret-dev2-7q4k' }, repos: [REPOS[1]] }),
      },
    },
  };
}

function writeConfig(config: unknown): void {
  fs.writeFileSync(configFile, typeof config === 'string' ? config : JSON.stringify(config));
}

function env(extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  return { PATH: process.env.PATH, SOMA_CONFIG_FILE: configFile, SOMA_SECRETS_DIR: secrets, ...extra };
}

function expectNothingSecret(text: string): void {
  for (const s of [STORED_TOKEN, PLAIN_TOKEN, BAD_JSON_MARK, '$secret', ...SECRET_NAMES, ...REPOS]) {
    expect(text).not.toContain(s);
  }
}

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dev-tools-gh-account-list-')));
  configFile = path.join(root, 'config.json');
  secrets = path.join(root, 'secrets');
  fs.mkdirSync(secrets, { mode: 0o700 });
  // Every secret is in the store: listing must still never resolve one.
  for (const name of [...SECRET_NAMES, 'gh-secret-default-7q4k']) {
    fs.writeFileSync(path.join(secrets, name), `${STORED_TOKEN}\n`, { mode: 0o600 });
  }
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe('listGithubAccounts', () => {
  it('lists exactly the servers account would accept, sorted, with their bases', () => {
    writeConfig(twoAccounts());
    const accounts = listGithubAccounts(env());
    expect(accounts).toEqual([
      { name: 'acme-dev2', approveBases: ['develop'], mergeBases: [] },
      { name: 'zeta-prod', approveBases: ['main', 'release'], mergeBases: ['main'], mergeMethods: ['squash'] },
    ]);
    expectNothingSecret(JSON.stringify(accounts));
  });

  it('a condition without bases approves or merges into nothing', () => {
    writeConfig({
      'server-tools': {
        'merge-only': {
          github: github({ approveWhen: undefined, mergeWhen: { authors: ['soma-bot[bot]'], bases: ['main'] } }),
        },
        'no-bases': { github: github({ approveWhen: { authors: ['soma-bot[bot]'] } }) },
      },
    });
    expect(listGithubAccounts(env())).toEqual([
      { name: 'merge-only', approveBases: [], mergeBases: ['main'] },
      { name: 'no-bases', approveBases: [], mergeBases: [] },
    ]);
    expect(ghToolFor(env()).description).toBe(
      `${GH_TOOL.description} Accounts on this host: merge-only (no approvals; merges into main), no-bases (no ` +
        'approvals; no merges). Use account only for those two forms; everything else is gh as the bot.',
    );
  });
});

describe('the gh tool description', () => {
  it('names the two accounts and their bases, and nothing secret', () => {
    writeConfig(twoAccounts());
    const tool = ghToolFor(env());
    expect(tool.description).toBe(`${GH_TOOL.description} ${SENTENCE}`);
    expectNothingSecret(tool.description);
    // Only the description changes.
    expect({ ...tool, description: '' }).toEqual({ ...GH_TOOL, description: '' });
  });

  it.each([
    ['no SOMA_CONFIG_FILE', () => env({ SOMA_CONFIG_FILE: undefined })],
    ['an empty SOMA_CONFIG_FILE', () => env({ SOMA_CONFIG_FILE: '' })],
    ['a missing config', () => env({ SOMA_CONFIG_FILE: path.join(root, 'nope.json') })],
    ['a directory for a config', () => env({ SOMA_CONFIG_FILE: root })],
    [
      'invalid JSON',
      () => {
        writeConfig(BAD_JSON);
        return env();
      },
    ],
    [
      'JSON null',
      () => {
        writeConfig('null');
        return env();
      },
    ],
    [
      'server-tools a list',
      () => {
        writeConfig({ 'server-tools': [twoAccounts()['server-tools']['acme-dev2']] });
        return env();
      },
    ],
    [
      'no account among the servers',
      () => {
        const servers = twoAccounts()['server-tools'];
        writeConfig({
          'server-tools': {
            permission: servers.permission,
            nogh: servers.nogh,
            plain: servers.plain,
            'bad name': servers['bad name'],
            'string-authors': servers['string-authors'],
          },
        });
        return env();
      },
    ],
  ] as const)('%s: the description is exactly the one without accounts', (_label, makeEnv) => {
    const serverEnv = makeEnv();
    expect(listGithubAccounts(serverEnv)).toEqual([]);
    expect(ghToolFor(serverEnv)).toBe(GH_TOOL);
    expect(ghToolFor(serverEnv).description).toBe(GH_TOOL.description);
  });
});

describe('dev-tools gh account list: the server process', () => {
  const wrapper = path.resolve(__dirname, '../fixtures/mcp-server-wrapper.cjs');
  const transports: StdioClientTransport[] = [];
  afterEach(async () => {
    await Promise.allSettled(transports.splice(0).map((transport) => transport.close()));
  });

  /** A fake gh that only answers the startup version probe. */
  function fakeGh(): string {
    const bin = path.join(root, 'gh');
    fs.writeFileSync(
      bin,
      `#!${process.execPath}\nif (process.argv[2] === '--version') process.stdout.write('gh version 2.104.0\\n');\n`,
      { mode: 0o755 },
    );
    return bin;
  }

  it('answers tools/list with the accounts the config holds at that moment', async () => {
    writeConfig(twoAccounts());
    let stderr = '';
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ['--import', 'tsx', wrapper],
      cwd: path.resolve(__dirname, '../../..'),
      env: { ...env({ SOMA_GH_BIN: fakeGh(), HOME: root }), MCP_ENTRYPOINT_TARGET: 'dev-tools' } as Record<
        string,
        string
      >,
      stderr: 'pipe',
    });
    transport.stderr?.on('data', (chunk) => {
      stderr += chunk.toString();
    });
    transports.push(transport);
    const client = new Client({ name: 'dev-tools-account-list-test', version: '1.0.0' });
    await client.connect(transport, { timeout: 30_000 });
    const description = async () => {
      const listed = await client.listTools(undefined, { timeout: 30_000 });
      expect(listed.tools.map((t) => t.name)).toEqual(['gh']);
      return listed.tools[0].description;
    };

    expect(await description()).toBe(`${GH_TOOL.description} ${SENTENCE}`);
    // Read again on every list: a config that no longer names an account gives the description without accounts.
    expect(() => JSON.parse(BAD_JSON)).toThrow(BAD_JSON_MARK);
    writeConfig(BAD_JSON);
    expect(await description()).toBe(GH_TOOL.description);
    // The unreadable config is logged — by the error's name, never its message (which quotes the file).
    await vi.waitFor(() => expect(stderr).toContain('the config could not be read'), { timeout: 30_000 });
    expect(stderr).toContain('SyntaxError');
    writeConfig({ 'server-tools': { nogh: { ssh: { host: 'other-host' } } } });
    expect(await description()).toBe(GH_TOOL.description);
    writeConfig(twoAccounts());
    expect(await description()).toBe(`${GH_TOOL.description} ${SENTENCE}`);
    expectNothingSecret(stderr);
  });
});
