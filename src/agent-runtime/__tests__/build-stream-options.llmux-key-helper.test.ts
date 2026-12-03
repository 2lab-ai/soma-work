/**
 * #1581 — a turn's options carry no llmux key in the agent env: the CLI gets it through `apiKeyHelper` from a file the
 * sandboxed shell cannot read (`src/auth/llmux-key-helper.ts`). The shell, the hooks and the stdio MCP servers inherit
 * `options.env`, so a key there is a key anyone can ask their session to print.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { llmuxKeyHelperDenyRules, llmuxKeyHelperDir, setLlmuxKeyHelperDirForTests } from '../../auth/llmux-key-helper';
import type { McpConfig, SlackContext } from '../../mcp-config-builder';
import { type BuildStreamOptionsDeps, buildStreamOptions } from '../claude-code/build-stream-options';

function deps(): BuildStreamOptionsDeps {
  return {
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    getEffectivePluginPaths: () => [],
    buildModelCommandContext: () => undefined,
    mcpConfigBuilder: {
      buildConfig: vi.fn(
        async () =>
          ({
            permissionMode: 'bypassPermissions',
            userBypass: true,
            somaPermissionMode: 'bypass',
            allowDangerouslySkipPermissions: true,
            mcpServers: {},
            allowedTools: [],
            disallowedTools: [],
          }) as unknown as McpConfig,
      ),
    },
    compactHookBuilder: undefined,
    promptBuilder: { buildSystemPrompt: vi.fn(() => 'P') },
    sessionRegistry: {
      getSessionKey: vi.fn(() => 'chan:thread'),
      isDangerousRuleDisabled: vi.fn(() => false),
      getSession: vi.fn(() => undefined),
    } as unknown as BuildStreamOptionsDeps['sessionRegistry'],
    checkMcpToolPermission: vi.fn(() => 'no grant'),
  };
}

const slackContext = { user: 'U_SOMEONE', channel: 'C777', threadTs: '1.2', repos: [] } as unknown as SlackContext;

describe('buildStreamOptions — the llmux key reaches the CLI through apiKeyHelper, not the agent env', () => {
  let root: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'bso-key-helper-'));
    setLlmuxKeyHelperDirForTests(path.join(root, 'llmux-key-helper'));
  });
  afterEach(() => {
    setLlmuxKeyHelperDirForTests(null);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('a turn in llmux mode: no ANTHROPIC_API_KEY in options.env; apiKeyHelper reads it from the helper folder', async () => {
    const queryEnv: Record<string, string | undefined> = {
      ANTHROPIC_BASE_URL: 'http://localhost:3456',
      ANTHROPIC_API_KEY: 'lmk-person-secret',
    };
    const { options } = await buildStreamOptions({ queryEnv, slackContext }, deps());

    expect(options.env?.ANTHROPIC_API_KEY).toBeUndefined();
    expect(options.env?.ANTHROPIC_BASE_URL).toBe('http://localhost:3456');
    const settings = options.settings as { apiKeyHelper?: string; permissions?: { deny?: string[] } };
    const file = /^\/bin\/cat '([^']+)'$/.exec(settings.apiKeyHelper ?? '')?.[1] as string;
    expect(file.startsWith(`${llmuxKeyHelperDir()}/`)).toBe(true);
    expect(fs.readFileSync(file, 'utf8')).toBe('lmk-person-secret');
    expect(settings.permissions?.deny).toEqual(expect.arrayContaining(llmuxKeyHelperDenyRules()));
    expect(llmuxKeyHelperDenyRules()).toEqual([`Read(/${llmuxKeyHelperDir()})`, `Read(/${llmuxKeyHelperDir()}/**)`]);
    // The key appears nowhere in what the CLI is handed as text.
    expect(JSON.stringify({ env: options.env, settings: options.settings })).not.toContain('lmk-person-secret');
  });

  it('the CCT (OAuth) path is untouched: no key, no helper', async () => {
    const { options } = await buildStreamOptions(
      { queryEnv: { CLAUDE_CODE_OAUTH_TOKEN: 'oauth-token' }, slackContext },
      deps(),
    );
    expect((options.settings as { apiKeyHelper?: string }).apiKeyHelper).toBeUndefined();
    // The folder is denied on this turn too: it may hold earlier llmux turns' keys.
    expect((options.settings as { permissions?: { deny?: string[] } }).permissions?.deny).toEqual(
      expect.arrayContaining(llmuxKeyHelperDenyRules()),
    );
    expect(options.env?.CLAUDE_CODE_OAUTH_TOKEN).toBe('oauth-token');
  });
});
