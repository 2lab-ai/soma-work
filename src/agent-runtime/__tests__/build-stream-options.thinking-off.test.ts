/**
 * `buildStreamOptions` × a session whose thinking is turned off (2026-12-22).
 *
 * Opus 5.6 and Sonnet 5.6 reject `thinking: {type: 'disabled'}` with a 400
 * ("Thinking can't be disabled"); Anthropic's migration advice is adaptive
 * thinking at `low` effort. A session on either whose thinking is off therefore
 * runs adaptive thinking with nothing shown, at effort `low` unless the session
 * chose an effort. Every other model keeps `disabled` and its own effort.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { McpConfig } from '../../mcp-config-builder';
import { modelCatalog } from '../../model-catalog';
import type { ConversationSession } from '../../types';
import { type BuildStreamOptionsDeps, buildStreamOptions } from '../claude-code/build-stream-options';

function makeMcpConfig(): McpConfig {
  return {
    permissionMode: 'bypassPermissions',
    userBypass: true,
    somaPermissionMode: 'bypass',
    allowDangerouslySkipPermissions: true,
    mcpServers: {},
    allowedTools: [],
    disallowedTools: [],
    permissionPromptToolName: 'mcp__permission-prompt__permission_prompt',
  } as unknown as McpConfig;
}

function makeDeps(): BuildStreamOptionsDeps {
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  return {
    logger,
    getEffectivePluginPaths: () => [],
    buildModelCommandContext: () => undefined,
    mcpConfigBuilder: { buildConfig: vi.fn(async () => makeMcpConfig()) },
    compactHookBuilder: undefined,
    promptBuilder: { buildSystemPrompt: vi.fn(() => 'PROMPT') },
    sessionRegistry: {
      getSessionKey: vi.fn(() => 'chan:thread'),
      isDangerousRuleDisabled: vi.fn(() => false),
      getSession: vi.fn(() => undefined),
    },
    checkMcpToolPermission: vi.fn(() => null),
  } as unknown as BuildStreamOptionsDeps;
}

async function optionsFor(session: Partial<ConversationSession>, deps: BuildStreamOptionsDeps = makeDeps()) {
  const full = { systemPrompt: 'x', sessionId: `s-${session.model}`, ...session } as ConversationSession;
  return (await buildStreamOptions({ queryEnv: {}, session: full }, deps)).options;
}

afterEach(() => {
  modelCatalog.__testReset();
});

describe('buildStreamOptions — thinking off', () => {
  it('Sonnet 5.6: adaptive thinking with nothing shown, effort low', async () => {
    const options = await optionsFor({ model: 'claude-sonnet-5-6[1m]', thinkingEnabled: false });
    expect(options.thinking).toEqual({ type: 'adaptive', display: 'omitted' });
    expect(options.effort).toBe('low');
  });

  it('Sonnet 5.6 with a session effort keeps that effort', async () => {
    const options = await optionsFor({ model: 'claude-sonnet-5-6[1m]', thinkingEnabled: false, effort: 'high' });
    expect(options.thinking).toEqual({ type: 'adaptive', display: 'omitted' });
    expect(options.effort).toBe('high');
  });

  it('Opus 5.6 — the default model — too: adaptive with nothing shown, effort low', async () => {
    const options = await optionsFor({ model: 'claude-opus-5-6[1m]', thinkingEnabled: false });
    expect(options.thinking).toEqual({ type: 'adaptive', display: 'omitted' });
    expect(options.effort).toBe('low');
  });

  it('Opus 5.5 and Sonnet 5.5 keep disabled and add no effort', async () => {
    for (const model of ['claude-opus-5-5[1m]', 'claude-sonnet-5-5[1m]']) {
      const options = await optionsFor({ model, thinkingEnabled: false });
      expect(options.thinking).toEqual({ type: 'disabled' });
      expect(options.effort).toBeUndefined();
    }
  });

  it('the log says thinking was asked off and which mode the model actually got (#1689 review round 4)', async () => {
    const deps = makeDeps();
    await optionsFor({ model: 'claude-opus-5-6[1m]', thinkingEnabled: false }, deps);
    expect(deps.logger.debug).toHaveBeenCalledWith('Thinking off requested for session', {
      model: 'claude-opus-5-6[1m]',
      mode: 'adaptive',
      effort: 'low',
    });
    const older = makeDeps();
    await optionsFor({ model: 'claude-opus-5-5[1m]', thinkingEnabled: false }, older);
    expect(older.logger.debug).toHaveBeenCalledWith('Thinking off requested for session', {
      model: 'claude-opus-5-5[1m]',
      mode: 'disabled',
      effort: undefined,
    });
  });

  it('thinking on is unchanged on Sonnet 5.6', async () => {
    const options = await optionsFor({ model: 'claude-sonnet-5-6[1m]', thinkingEnabled: true, showThinking: true });
    expect(options.thinking).toEqual({ type: 'adaptive', display: 'summarized' });
    expect(options.effort).toBeUndefined();
  });
});
