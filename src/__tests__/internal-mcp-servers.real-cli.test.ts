/**
 * soma-work's own MCP servers, in the bot's process, with the real Claude Code CLI: a turn on the config
 * `McpConfigBuilder` really builds, the Agent SDK's `query()`, the pinned CLI, and a stand-in for the model only.
 *
 *   - the model's call reaches the server here and its answer reaches the model;
 *   - the CLI has no process for any of them. The one external server of the config is there, so the look is not blind;
 *   - a turn stopped while a tool's child process runs takes that child with it.
 */
import { execFileSync, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { type Options, query, type SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

const { ROOT } = vi.hoisted(() => {
  const fs = require('node:fs') as typeof import('node:fs');
  const os = require('node:os') as typeof import('node:os');
  const path = require('node:path') as typeof import('node:path');
  return { ROOT: fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'internal-mcp-real-cli-'))) };
});

vi.mock('../env-paths', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../env-paths')>()),
  CONFIG_FILE: `${ROOT}/config.json`,
  DATA_DIR: `${ROOT}/data`,
  SECRETS_DIR: `${ROOT}/secrets`,
}));

import {
  lastToolResults,
  type MockMessagesApi,
  type MockReply,
  startMockMessagesApi,
} from '../agent-runtime/remote/__fixtures__/mock-messages-api';
import { McpConfigBuilder } from '../mcp-config-builder';
import type { McpManager } from '../mcp-manager';

const MODEL = 'claude-sonnet-4-5';
const USER = 'U0REALCLI';
const PROBE_SERVER = path.join(__dirname, '..', 'remote-node', '__fixtures__', 'probe-mcp-server.mjs');
const SSH_PID = path.join(ROOT, 'ssh-pid');

let mock: MockMessagesApi;
const savedEnv = { ...process.env };

const text = (value: string): MockReply => ({ blocks: [{ type: 'text', text: value }], stopReason: 'end_turn' });
const toolUse = (id: string, name: string, input: unknown): MockReply => ({
  blocks: [{ type: 'tool_use', id, name, input }],
  stopReason: 'tool_use',
});

async function waitFor<T>(probe: () => T | undefined | false, what: string, ms = 60_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = probe();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

/** The command lines of every process below `pid`. */
function descendantsOf(pid: number): string[] {
  const rows = execFileSync('ps', ['-axo', 'pid=,ppid=,command='], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
    .split('\n')
    .map((line) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line))
    .filter((m): m is RegExpExecArray => m !== null)
    .map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), command: m[3] }));
  const below = new Set([pid]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const row of rows) {
      if (below.has(row.ppid) && !below.has(row.pid)) {
        below.add(row.pid);
        grew = true;
      }
    }
  }
  return rows.filter((row) => row.pid !== pid && below.has(row.pid)).map((row) => row.command);
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** A turn's options on the builder's real config: the CLI's own pid is told to `onSpawn`. */
async function turnOptions(user: string, onSpawn: (pid: number) => void): Promise<Options> {
  const manager = {
    getServerConfiguration: vi.fn().mockResolvedValue({
      probe: {
        command: process.execPath,
        args: [PROBE_SERVER],
        env: { PROBE_CALLS_FILE: path.join(ROOT, 'probe-calls') },
      },
    }),
    getDefaultAllowedTools: vi.fn().mockReturnValue([]),
  } as unknown as McpManager;
  const config = await new McpConfigBuilder(manager).buildConfig({ channel: 'C0REAL', threadTs: '1.1', user });
  const cwd = path.join(ROOT, 'work');
  fs.mkdirSync(cwd, { recursive: true });
  return {
    model: MODEL,
    cwd,
    settingSources: [],
    mcpServers: config.mcpServers as Options['mcpServers'],
    allowedTools: config.allowedTools,
    permissionMode: 'bypassPermissions',
    allowDangerouslySkipPermissions: true,
    env: {
      PATH: savedEnv.PATH ?? '/usr/bin:/bin',
      HOME: path.join(ROOT, 'home'),
      CLAUDE_CONFIG_DIR: path.join(ROOT, 'claude-config'),
      ANTHROPIC_BASE_URL: mock.url,
      ANTHROPIC_API_KEY: 'mock-key',
      DISABLE_AUTO_COMPACT: '1',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      DISABLE_TELEMETRY: '1',
      DISABLE_AUTOUPDATER: '1',
      DISABLE_ERROR_REPORTING: '1',
    },
    spawnClaudeCodeProcess: ({ command, args, cwd: dir, env, signal }) => {
      const child = spawn(command, args, { cwd: dir, env, signal, stdio: ['pipe', 'pipe', 'ignore'] });
      onSpawn(child.pid as number);
      return child as never;
    },
  };
}

beforeAll(async () => {
  for (const dir of ['bin', 'data', 'home', 'claude-config', 'secrets'])
    fs.mkdirSync(path.join(ROOT, dir), { recursive: true });
  // An ssh that says it runs, and then only waits.
  fs.writeFileSync(path.join(ROOT, 'bin', 'ssh'), `#!/bin/sh\necho $$ > "${SSH_PID}"\nexec sleep 300\n`, {
    mode: 0o755,
  });
  fs.writeFileSync(
    path.join(ROOT, 'config.json'),
    JSON.stringify({ 'server-tools': { dev: { ssh: { host: 'dev.example.test' } } } }),
  );
  mock = await startMockMessagesApi();
});

afterEach(() => {
  for (const name of ['PATH', 'SLACK_BOT_TOKEN', 'ADMIN_USERS']) {
    if (savedEnv[name] === undefined) delete process.env[name];
    else process.env[name] = savedEnv[name];
  }
});

afterAll(async () => {
  await mock?.close();
  fs.rmSync(ROOT, { recursive: true, force: true });
});

describe('the bot’s own MCP servers on a real turn', () => {
  it('a call of the model runs here and answers it, and the CLI has no process for any of them', async () => {
    process.env.SLACK_BOT_TOKEN = 'xoxb-real-cli-fixture';
    let cli = 0;
    let below: string[] = [];
    let answer: { isError: boolean; text: string } | undefined;
    let tools: string[] = [];
    mock.setScript(({ body }) => {
      const [result] = lastToolResults(body);
      if (!result) {
        return toolUse('toolu_cron', 'mcp__cron__cron_create', {
          name: 'real-cli-job',
          expression: '0 9 * * *',
          prompt: 'hello',
        });
      }
      answer = result;
      // The turn is running, and every server of its config is up.
      below = descendantsOf(cli);
      return text('done');
    });
    const options = await turnOptions(USER, (pid) => {
      cli = pid;
    });
    const internal = Object.entries(options.mcpServers ?? {})
      .filter(([, server]) => (server as { type?: string }).type === 'sdk')
      .map(([name]) => name);
    expect(internal.length).toBeGreaterThanOrEqual(7);

    const messages: SDKMessage[] = [];
    for await (const message of query({ prompt: 'make a job', options })) {
      messages.push(message);
      if (message.type === 'system' && message.subtype === 'init') {
        tools = message.tools;
        // Every one of them connected, as the external one did.
        const state = Object.fromEntries(message.mcp_servers.map((server) => [server.name, server.status]));
        for (const name of internal) expect(state[name], name).toBe('connected');
      }
    }
    expect(mock.unexpected).toEqual([]);
    expect(messages.find((m) => m.type === 'result')?.subtype).toBe('success');
    expect(tools).toEqual(expect.arrayContaining(['mcp__cron__cron_create', 'mcp__slack-mcp__send_file']));

    // The call ran in this process, for this turn's person and thread, and the model got its answer.
    expect(answer?.isError, answer?.text).toBe(false);
    expect(answer?.text).toContain('real-cli-job');
    const { jobs } = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'cron-jobs.json'), 'utf8'));
    expect(jobs).toEqual([expect.objectContaining({ name: 'real-cli-job', owner: USER, channel: 'C0REAL' })]);

    // One MCP server process: the external one.
    const servers = below.filter((command) => /mcp/i.test(command));
    expect(servers, below.join('\n')).toEqual([expect.stringContaining('probe-mcp-server.mjs')]);
    console.log(`[in-process-mcp receipt] ${internal.length} own servers connected; CLI children: ${below.length}`);
  }, 180_000);

  it('a turn stopped while a tool’s child process runs takes the child with it', async () => {
    process.env.SLACK_BOT_TOKEN = 'xoxb-real-cli-fixture';
    process.env.PATH = `${path.join(ROOT, 'bin')}:${savedEnv.PATH}`;
    mock.setScript(({ body }) =>
      lastToolResults(body).length > 0
        ? text('done')
        : toolUse('toolu_ssh', 'mcp__server-tools__list_service', { server: 'dev' }),
    );
    const abortController = new AbortController();
    const options = { ...(await turnOptions(USER, () => {})), abortController };
    const drained = (async () => {
      for await (const _message of query({ prompt: 'look at dev', options })) {
        // Read to its end.
      }
    })().catch(() => undefined);
    const pid = Number(
      await waitFor(() => fs.existsSync(SSH_PID) && fs.readFileSync(SSH_PID, 'utf8').trim(), 'the ssh to run', 120_000),
    );
    expect(alive(pid)).toBe(true);
    abortController.abort();
    await drained;
    await waitFor(() => !alive(pid), 'the ssh to be stopped', 20_000);
  }, 180_000);
});
