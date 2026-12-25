/**
 * The SDK queries that are no main turn hand their MCP servers and inline settings to the CLI on argv (Agent SDK
 * 0.3.354); a main turn sends its servers over stdin.
 *
 * SDK 0.3.333 made `mcpServersDelivery: 'initialize'` the default (the configs go over stdin, not `--mcp-config`), and
 * 0.3.345 deprecated an unset `settingsDelivery` ahead of the same move for `--settings`. The remote-node wire guard
 * (#1532) only reads a spawn frame's args, env and cwd, so they pin both to `'argv'` explicitly
 * (`CLI_ARGV_DELIVERY`). This file covers the builders outside `buildStreamOptions` (one-shots, the voice dialog, an
 * incident attempt); `build-stream-options.argv-delivery.test.ts` covers main and node turns, and
 * `remote-node/__tests__/node-turns.argv-delivery.test.ts` the node turn's spawn frame.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const sdkQuery = vi.hoisted(() => vi.fn());
vi.mock('@anthropic-ai/claude-agent-sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@anthropic-ai/claude-agent-sdk')>();
  return { ...actual, query: sdkQuery };
});

import { buildIncidentSdkOptions } from '../../incident/sdk-options';
import { CLI_ARGV_DELIVERY } from '../claude-code/cli-delivery';
import { toSdkOptions } from '../claude-code-runner';
import { buildOneShotOptions } from '../one-shot-options';
import { openVoiceDialog } from '../voice-dialog';

const ARGV = { mcpServersDelivery: 'argv', settingsDelivery: 'argv' };

beforeEach(() => {
  sdkQuery.mockReset();
});

describe('CLI_ARGV_DELIVERY', () => {
  it('pins both deliveries to argv and cannot be changed', () => {
    expect(CLI_ARGV_DELIVERY).toEqual(ARGV);
    expect(Object.isFrozen(CLI_ARGV_DELIVERY)).toBe(true);
  });
});

describe('every query builder hands MCP servers and settings to the CLI on argv', () => {
  it('one-shot calls (toSdkOptions)', () => {
    const options = toSdkOptions(
      buildOneShotOptions({
        model: 'claude-haiku-5-5[1m]',
        systemPrompt: 's',
        env: {},
        logger: { warn: vi.fn() },
        stderrLabel: 'T',
      }),
    );
    expect(options).toMatchObject(ARGV);
  });

  it('the voice dialog', () => {
    sdkQuery.mockReturnValue({ interrupt: vi.fn(async () => {}), close: vi.fn() });
    const dialog = openVoiceDialog({ model: 'claude-opus-5-6[1m]', systemPrompt: 's', env: {}, tools: [] });
    dialog.close();
    expect(sdkQuery.mock.calls[0][0].options).toMatchObject(ARGV);
  });

  it('an incident attempt', () => {
    const options = buildIncidentSdkOptions(
      {
        request: {
          version: 1,
          incident_id: 'host:devbox-a-dev',
          lifecycle_id: 'lc-0001',
          attempt_id: 'att-0001',
          channel_id: 'C0EAGLEINC',
          parent_ts: '1757600000.000100',
          env: 'dev2',
          summary: 's',
        },
        queryEnv: {},
      },
      {
        logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        getIncidentEvidenceConfig: () => ({ baseUrl: 'https://eagle.internal' }),
        collectEvidence: vi.fn(),
      },
    );
    expect(options).toMatchObject(ARGV);
  });
});
