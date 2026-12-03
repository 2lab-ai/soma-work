/**
 * .prd/43 S5 (and S6b) side by side: a non-admin's dev-tools `gh` call with `account` gets, at step 4, the same
 * decision, the same words and the same secret card as the server-tools `gh_pr` call it stands for — the same server,
 * the same grants — with only the tool's name different. The oracle is the old tool's real answer through the real
 * policy hook, never a table written here: each case runs `gh_pr {server, action: 'approve', …}` and then
 * `gh {account, args: <approve form>}` under one grant state and compares everything the hook produces.
 */

import * as fs from 'node:fs';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { CONFIG_FILE, DATA_DIR } from '../../env-paths';
import { DEV_TOOLS_GH_ACCOUNT_ADMIN_ONLY } from '../../env-tool-scope';
import type { McpConfig, SlackContext } from '../../mcp-config-builder';
import { ADMIN_ONLY_SERVER_TOOLS } from '../../server-tools-admin/catalog';
import { addSecretThreadGrant, grantEnvironment, grantSecret } from '../../user-skill-grants-store';
import { type BuildStreamOptionsDeps, buildStreamOptions } from '../claude-code/build-stream-options';

const SHA = '0123456789abcdef0123456789abcdef01234567';
const GH_PR = 'mcp__server-tools__gh_pr';
const GH = 'mcp__dev-tools__gh';

function mcpConfig(): McpConfig {
  return {
    permissionMode: 'bypassPermissions',
    userBypass: true,
    somaPermissionMode: 'bypass',
    allowDangerouslySkipPermissions: true,
    mcpServers: {},
    allowedTools: [],
    disallowedTools: [],
  } as unknown as McpConfig;
}

type HookOutput = { continue?: boolean; hookSpecificOutput?: Record<string, unknown> };

/** One policy hook for `user` in `threadTs`, with what it logs and the secret cards it files. */
async function hookFor(user: string, threadTs: string) {
  const warn = vi.fn();
  const onSecretUseDenied = vi.fn(async (_card: unknown) => undefined);
  const deps: BuildStreamOptionsDeps = {
    logger: { debug: vi.fn(), info: vi.fn(), warn, error: vi.fn() },
    getEffectivePluginPaths: () => [],
    buildModelCommandContext: () => undefined,
    mcpConfigBuilder: { buildConfig: vi.fn(async () => mcpConfig()) },
    compactHookBuilder: undefined,
    promptBuilder: { buildSystemPrompt: vi.fn(() => 'P') },
    sessionRegistry: {
      getSessionKey: vi.fn(() => 'chan:thread'),
      isDangerousRuleDisabled: vi.fn(() => false),
      getSession: vi.fn(() => undefined),
    } as unknown as BuildStreamOptionsDeps['sessionRegistry'],
    // No server-tools grant: the tool grant opens nothing (and admin-only tools never consult it).
    checkMcpToolPermission: vi.fn(() => 'No active write grant for server-tools — use request_permission'),
    onSecretUseDenied,
  };
  const slackContext = { user, channel: 'C777', threadTs, repos: [] } as unknown as SlackContext;
  const { options } = await buildStreamOptions({ queryEnv: {}, slackContext }, deps);
  const entry = (options.hooks?.PreToolUse ?? []).find((e) => (e as { matcher: string }).matcher === '^mcp__') as {
    hooks: Array<(input: unknown) => Promise<HookOutput>>;
  };
  /** Runs one call and returns everything it produced: the hook output, the logged reason, the cards. */
  return async (tool: string, input: Record<string, unknown>) => {
    warn.mockClear();
    onSecretUseDenied.mockClear();
    const output = await entry.hooks[0]({ hook_event_name: 'PreToolUse', tool_name: tool, tool_input: input } as never);
    // The card is filed without awaiting: let it run.
    await new Promise((resolve) => setImmediate(resolve));
    const denied = warn.mock.calls.filter(([message]) => message === 'Tool policy denied call');
    return {
      output,
      logged: denied.map(([, meta]) => meta as { tool: string; user: string; reason: string }),
      cards: onSecretUseDenied.mock.calls.map(([card]) => card as unknown as Record<string, unknown>),
    };
  };
}

type Run = Awaited<ReturnType<Awaited<ReturnType<typeof hookFor>>>>;

/** A `gh` run with the tool named as `gh_pr`'s: what must then be equal to the `gh_pr` run. */
function asGhPr(run: Run): Run {
  return {
    output: run.output,
    logged: run.logged.map((entry) => ({ ...entry, tool: entry.tool === GH ? GH_PR : entry.tool })),
    cards: run.cards.map((card) => ({ ...card, tool: card.tool === 'gh' ? 'gh_pr' : card.tool })),
  };
}

const ghPrApprove = (server: string) => ({ server, action: 'approve', repo: 'acme/app', pr: 12, sha: SHA });
const ghApprove = (account: string) => ({
  account,
  args: ['api', '-X', 'POST', 'repos/acme/app/pulls/12/reviews', '-f', 'event=APPROVE', '-f', `commit_id=${SHA}`],
});

/** The servers: one an environment acts as, one no environment owns, one environment server without github. */
const SERVERS = {
  environment: { name: 'acme-dev2', secret: 'gh-org-admin' },
  plain: { name: 'acme-ops', secret: 'gh-ops' },
} as const;

type GrantState = 'environment grant only' | 'secret grant only (always)' | 'secret grant only (thread)' | 'none';
const STATES: GrantState[] = [
  'environment grant only',
  'secret grant only (always)',
  'secret grant only (thread)',
  'none',
];

let caseNo = 0;
/** A fresh grant store, user and thread per case: always grants live on disk, thread grants in memory. */
function freshCase(): { user: string; threadTs: string } {
  caseNo += 1;
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
  fs.mkdirSync(DATA_DIR, { recursive: true });
  return { user: `U0ENVSCOPE${caseNo}`, threadTs: `1700000000.${String(1000 + caseNo)}` };
}

function grant(state: GrantState, secret: string, user: string, threadTs: string): void {
  if (state === 'environment grant only') grantEnvironment('env:acme-dev2', user);
  if (state === 'secret grant only (always)') grantSecret(secret, user);
  if (state === 'secret grant only (thread)') addSecretThreadGrant(secret, user, { channel: 'C777', threadTs });
}

beforeAll(() => {
  fs.writeFileSync(
    CONFIG_FILE,
    JSON.stringify({
      'server-tools': {
        'acme-dev2': {
          envUser: 'env:acme-dev2',
          ssh: { host: 'dev2' },
          github: { repos: ['acme/app'], token: { $secret: 'gh-org-admin' } },
        },
        'acme-ops': { ssh: { host: 'ops' }, github: { repos: ['acme/app'], token: { $secret: 'gh-ops' } } },
        'acme-stage': { envUser: 'env:acme-stage', ssh: { host: 'stage' } },
      },
    }),
  );
});

/**
 * What the side-by-side comparisons above amount to (the 43 S5 GitHub row): opened by an environment grant on its own
 * server, or by a secret grant (always, or in its thread) on either server; shut, with the secret card, without a grant
 * or with an environment grant on a server no environment owns. Asserted per case after the comparison, so the row is
 * the old tool's answer, not a claim written beside it.
 */
const EXPECTED: Record<keyof typeof SERVERS, Record<GrantState, 'open' | 'secret card'>> = {
  environment: {
    'environment grant only': 'open',
    'secret grant only (always)': 'open',
    'secret grant only (thread)': 'open',
    none: 'secret card',
  },
  plain: {
    'environment grant only': 'secret card',
    'secret grant only (always)': 'open',
    'secret grant only (thread)': 'open',
    none: 'secret card',
  },
};

describe('S5: gh with account is judged as gh_pr on the same server with the same grants', () => {
  for (const kind of ['environment', 'plain'] as const) {
    for (const state of STATES) {
      it(`${kind} server, ${state}: ${EXPECTED[kind][state]}`, async () => {
        const { name, secret } = SERVERS[kind];
        const { user, threadTs } = freshCase();
        grant(state, secret, user, threadTs);
        const run = await hookFor(user, threadTs);
        const old = await run(GH_PR, ghPrApprove(name));
        const now = await run(GH, ghApprove(name));
        // The oracle: everything but the tool's name is the same.
        expect(asGhPr(now)).toEqual(old);
        if (EXPECTED[kind][state] === 'open') {
          expect(now).toEqual({ output: { continue: true }, logged: [], cards: [] });
          return;
        }
        expect(now.output.hookSpecificOutput).toMatchObject({ permissionDecision: 'deny' });
        expect(String(now.output.hookSpecificOutput?.permissionDecisionReason)).toContain(`\`${secret}\``);
        expect(now.logged).toEqual([{ tool: GH, user, reason: `mcp-permission: secret-use: ${secret}` }]);
        expect(now.cards).toEqual([
          {
            requesterId: user,
            names: [secret],
            tool: 'gh',
            server: name,
            adminOnlyTool: true,
            channel: 'C777',
            threadTs,
          },
        ]);
      });
    }
  }

  it('a thread grant opens the call only in its thread, for both tools', async () => {
    const { user, threadTs } = freshCase();
    addSecretThreadGrant('gh-org-admin', user, { channel: 'C777', threadTs });
    const elsewhere = await hookFor(user, `${threadTs}9`);
    const old = await elsewhere(GH_PR, ghPrApprove('acme-dev2'));
    const now = await elsewhere(GH, ghApprove('acme-dev2'));
    expect(old.output.hookSpecificOutput?.permissionDecision).toBe('deny');
    expect(asGhPr(now)).toEqual(old);
  });
});

describe('S6b: a well-formed account the configuration does not have as a GitHub account', () => {
  it('ⓐ no such server: a non-admin is denied as gh_pr is, with the admin-only words of each tool, no card', async () => {
    const { user, threadTs } = freshCase();
    grantEnvironment('env:acme-dev2', user);
    const run = await hookFor(user, threadTs);
    const old = await run(GH_PR, ghPrApprove('acme-nosuch'));
    const now = await run(GH, ghApprove('acme-nosuch'));
    expect(now.output).toEqual(old.output);
    expect(now.output).toEqual({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny' } });
    expect(old.logged.map((e) => e.reason)).toEqual([`mcp-permission: ${ADMIN_ONLY_SERVER_TOOLS.get(GH_PR)}`]);
    expect(now.logged.map((e) => e.reason)).toEqual([`mcp-permission: ${DEV_TOOLS_GH_ACCOUNT_ADMIN_ONLY}`]);
    expect([old.cards, now.cards]).toEqual([[], []]);
  });

  it('ⓑ an environment server without github: its environment grant lets the call through (the server refuses it)', async () => {
    const { user, threadTs } = freshCase();
    const bare = await hookFor(user, threadTs);
    const deniedOld = await bare(GH_PR, ghPrApprove('acme-stage'));
    const deniedNow = await bare(GH, ghApprove('acme-stage'));
    expect(deniedNow.output.hookSpecificOutput?.permissionDecision).toBe('deny');
    expect(asGhPr(deniedNow)).toEqual(deniedOld);
    expect(deniedNow.logged[0]?.reason).toMatch(/^mcp-permission: acme-stage belongs to environment acme-stage/);
    grantEnvironment('env:acme-stage', user);
    const granted = await hookFor(user, threadTs);
    const old = await granted(GH_PR, ghPrApprove('acme-stage'));
    const now = await granted(GH, ghApprove('acme-stage'));
    expect(now.output).toEqual({ continue: true });
    expect(asGhPr(now)).toEqual(old);
  });
});

describe('without account, gh is not an environment call', () => {
  it('the bot path keeps following the general MCP rules: no environment gate, no secret card', async () => {
    const { user, threadTs } = freshCase();
    const run = await hookFor(user, threadTs);
    const now = await run(GH, { args: ['pr', 'view', '12', '-R', 'acme/app'] });
    expect(now.output).toEqual({ continue: true });
    expect(now.cards).toEqual([]);
  });
});
