/**
 * A permission prompt the CLI raises on its own, with the real Claude Code CLI (Z 2026-12-31): the options
 * `buildStreamOptions` really builds (its policy hook, `McpConfigBuilder`'s prompt server), the Agent SDK's `query()`,
 * the pinned CLI, and a stand-in for the model and for the guardian only.
 *
 * The CLI holds its delete checks in `bypassPermissions` too, whatever the PreToolUse hook answered: `rm -f *` is one
 * (measured on 2.1.354). This is the check to re-run on a CLI bump — if the CLI stops asking here, or stops sending
 * `tool_use_id`, it shows.
 */
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const { ROOT } = vi.hoisted(() => {
  const fs = require('node:fs') as typeof import('node:fs');
  const os = require('node:os') as typeof import('node:os');
  const path = require('node:path') as typeof import('node:path');
  return { ROOT: fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'permission-prompt-real-cli-'))) };
});

vi.mock('../env-paths', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../env-paths')>()),
  CONFIG_FILE: `${ROOT}/config.json`,
  DATA_DIR: `${ROOT}/data`,
  SECRETS_DIR: `${ROOT}/secrets`,
}));

const { sharedStore } =
  require('@soma/process-shared/permission/shared-store.js') as typeof import('somalib/permission/shared-store');
const { SlackPermissionMessenger } =
  require('@soma/process-shared/permission/slack-messenger.js') as typeof import('somalib/permission/slack-messenger');

import {
  type BuildStreamOptionsDeps,
  buildStreamOptions,
  STREAM_TURN_ENV,
} from '../agent-runtime/claude-code/build-stream-options';
import type { PermissionMode } from '../agent-runtime/policy/permission-mode';
import type { SafetyVerdict } from '../agent-runtime/policy/safety-classifier';
import {
  lastToolResults,
  type MockMessagesApi,
  startMockMessagesApi,
} from '../agent-runtime/remote/__fixtures__/mock-messages-api';
import { ClaudeHandler } from '../claude-handler';
import type { McpManager } from '../mcp-manager';
import { userSettingsStore } from '../user-settings-store';

const USER = 'U0PROMPT01';
const CHANNEL = 'C0PROMPT';
const THREAD = '1700000000.0031';
const WORK = path.join(ROOT, 'work');
const FILE = path.join(WORK, 'a.txt');
const GREEN: SafetyVerdict = {
  verdict: 'allow',
  reason: 'scoped',
  advice: { recommendation: 'approve', summary: '작업 폴더의 파일을 지웁니다', risk: '작업 폴더 안입니다' },
};
const RED: SafetyVerdict = {
  verdict: 'ask',
  reason: 'broad',
  advice: { recommendation: 'deny', summary: '파일을 모두 지웁니다', risk: '되돌릴 수 없습니다' },
};

let mock: MockMessagesApi;
const savedEnv = { ...process.env };
const classify = vi.fn(async (_req: unknown): Promise<SafetyVerdict> => RED);
const posted = vi.fn(async () => ({}));

/** One turn of `mode` in which the model runs `command`; what the CLI told the model. */
async function turn(mode: PermissionMode, command: string): Promise<string> {
  userSettingsStore.setUserPermissionMode(USER, mode);
  let answer = '';
  mock.setScript(({ body }) => {
    const [result] = lastToolResults(body);
    if (!result) {
      return {
        blocks: [
          {
            type: 'tool_use',
            id: 'toolu_prompt',
            name: 'Bash',
            input: { command, description: 'clean', timeout: 60_000 },
          },
        ],
        stopReason: 'tool_use',
      };
    }
    answer = result.text;
    return { blocks: [{ type: 'text', text: 'done' }], stopReason: 'end_turn' };
  });
  // The daemon's own wiring of the prompt: ClaudeHandler gives its builder what settles one.
  const handler = new ClaudeHandler({
    getPluginManager: () => null,
    getServerConfiguration: async () => ({}),
    getDefaultAllowedTools: () => [],
  } as unknown as McpManager);
  (handler as unknown as { safetyClassifierCache: unknown }).safetyClassifierCache = { classify };
  const deps = {
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    getEffectivePluginPaths: () => [],
    buildModelCommandContext: () => undefined,
    mcpConfigBuilder: (handler as unknown as { mcpConfigBuilder: unknown }).mcpConfigBuilder,
    compactHookBuilder: undefined,
    promptBuilder: { buildSystemPrompt: () => 'PROMPT' },
    sessionRegistry: {
      getSessionKey: () => `work:${CHANNEL}:${THREAD}`,
      isDangerousRuleDisabled: () => false,
      getSession: () => undefined,
      getSessionByKey: () => undefined,
    },
    checkMcpToolPermission: () => null,
    safetyClassifier: { classify },
  } as unknown as BuildStreamOptionsDeps;
  const { options } = await buildStreamOptions(
    { queryEnv: {}, workingDirectory: WORK, slackContext: { user: USER, channel: CHANNEL, threadTs: THREAD } },
    deps,
  );
  // The host's own set-up is not under test: no OS sandbox (a CI container has none) and this test's CLI home.
  options.sandbox = undefined;
  options.model = 'claude-sonnet-4-5';
  options.env = {
    PATH: savedEnv.PATH ?? '/usr/bin:/bin',
    HOME: path.join(ROOT, 'home'),
    CLAUDE_CONFIG_DIR: path.join(ROOT, 'claude-config'),
    CLAUDE_CODE_TMPDIR: path.join(ROOT, 'tmp'),
    ANTHROPIC_BASE_URL: mock.url,
    ANTHROPIC_API_KEY: 'mock-key',
    DISABLE_AUTO_COMPACT: '1',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    DISABLE_TELEMETRY: '1',
    DISABLE_AUTOUPDATER: '1',
    DISABLE_ERROR_REPORTING: '1',
    ...STREAM_TURN_ENV,
  };
  options.spawnClaudeCodeProcess = ({ command: cli, args, cwd, env, signal }) =>
    spawn(cli, args, { cwd, env, signal, stdio: ['pipe', 'pipe', 'ignore'] }) as never;
  for await (const _message of query({ prompt: 'clean up', options }));
  return answer;
}

beforeAll(async () => {
  for (const dir of ['data', 'home', 'claude-config', 'secrets', 'tmp', 'work'])
    fs.mkdirSync(path.join(ROOT, dir), { recursive: true });
  fs.writeFileSync(path.join(ROOT, 'config.json'), '{}');
  process.env.SLACK_BOT_TOKEN = 'xoxb-permission-prompt-fixture';
  mock = await startMockMessagesApi();
});

beforeEach(() => {
  fs.writeFileSync(FILE, 'a\n');
  classify.mockReset();
  posted.mockClear();
  vi.spyOn(SlackPermissionMessenger.prototype, 'sendPermissionRequest').mockImplementation(posted);
  vi.spyOn(sharedStore, 'storePendingApproval').mockResolvedValue();
  vi.spyOn(sharedStore, 'cleanup').mockResolvedValue();
  vi.spyOn(sharedStore, 'waitForPermissionResponse').mockResolvedValue({ behavior: 'deny', message: 'Denied by user' });
});

afterEach(() => vi.restoreAllMocks());

afterAll(async () => {
  await mock?.close();
  if (savedEnv.SLACK_BOT_TOKEN === undefined) delete process.env.SLACK_BOT_TOKEN;
  else process.env.SLACK_BOT_TOKEN = savedEnv.SLACK_BOT_TOKEN;
  fs.rmSync(ROOT, { recursive: true, force: true });
});

describe('a prompt the CLI raises for a Bash call', () => {
  // The control: in legacy mode the same call does reach the person, so a run below is not a CLI that never asks.
  it('legacy: the person is asked, and their no holds', async () => {
    classify.mockResolvedValue(GREEN);
    expect(await turn('legacy', 'rm -f *')).toContain('Denied by user');
    expect(posted).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(FILE)).toBe(true);
  }, 60_000);

  it('bypass: it runs, nobody is asked and no card is posted', async () => {
    classify.mockResolvedValue(RED);
    await turn('bypass', 'rm -f *');
    expect(posted).not.toHaveBeenCalled();
    expect(classify).not.toHaveBeenCalled();
    expect(fs.existsSync(FILE)).toBe(false);
  }, 60_000);

  it('auto: the AI judged it safe — it runs at once, with one judgement', async () => {
    classify.mockResolvedValue(GREEN);
    await turn('auto', 'rm -f *');
    expect(posted).not.toHaveBeenCalled();
    expect(classify).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(FILE)).toBe(false);
  }, 60_000);

  it('auto: the AI advised against it — the person is asked, and their no holds', async () => {
    classify.mockResolvedValue(RED);
    expect(await turn('auto', 'rm -f *')).toContain('Denied by user');
    expect(posted).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(FILE)).toBe(true);
  }, 60_000);

  // `rm *` matches no dangerous rule, so the hook lets it pass unjudged; the CLI stops it all the same.
  it('auto: no rule flagged it, the CLI stopped it — the AI judges it then: green runs, red asks', async () => {
    classify.mockResolvedValue(GREEN);
    await turn('auto', 'rm *');
    expect(classify).toHaveBeenCalledTimes(1);
    expect(classify).toHaveBeenCalledWith(expect.objectContaining({ matchedRuleIds: [], cwd: WORK }));
    expect(posted).not.toHaveBeenCalled();
    expect(fs.existsSync(FILE)).toBe(false);

    fs.writeFileSync(FILE, 'a\n');
    classify.mockReset().mockResolvedValue(RED);
    expect(await turn('auto', 'rm *')).toContain('Denied by user');
    expect(posted).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(FILE)).toBe(true);
  }, 90_000);
});
