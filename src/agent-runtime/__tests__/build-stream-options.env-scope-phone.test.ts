/**
 * .prd/43 S5, the phone rows: a non-admin's `mcp__phone__call` / `mcp__phone__calls` at step 4 of the real policy hook.
 *
 *   - `call` + `line` is judged as server-tools `phone_call` + `server` was on the same server with the same grants:
 *     the same decision, words and secret card, with only the tool's name different. `phone_call` is gone (#1578 D3),
 *     so the expected values below were fixed by running it through this same hook on the commit before its removal
 *     (06598fec1), side by side with `call`; the oracle is that run, not a table written here.
 *   - `calls` is an explicit rule, narrower than the old `phone_calls` (which followed the general server-tools
 *     grants): an environment's line opens on that environment's grant only — it uses no secret, so no secret grant
 *     opens it; any other line, or none, is an admin's.
 */

import * as fs from 'node:fs';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { CONFIG_FILE, DATA_DIR } from '../../env-paths';
import { PHONE_CALL_ADMIN_ONLY, PHONE_CALLS_ADMIN_ONLY } from '../../env-tool-scope';
import type { McpConfig, SlackContext } from '../../mcp-config-builder';
import { ADMIN_ONLY_SERVER_TOOLS } from '../../server-tools-admin/catalog';
import { addSecretThreadGrant, grantEnvironment, grantSecret } from '../../user-skill-grants-store';
import { type BuildStreamOptionsDeps, buildStreamOptions } from '../claude-code/build-stream-options';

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

/** A phone tool as the hook names it: its full MCP name, its own name (the card's), its admin-only words. */
interface Tool {
  full: string;
  short: string;
  adminOnly: string;
}

const CALL: Tool = {
  full: 'mcp__phone__call',
  short: 'call',
  adminOnly: "call dials a real number from an environment's own line and is for admins only.",
};
const CALLS: Tool = {
  full: 'mcp__phone__calls',
  short: 'calls',
  adminOnly: "calls reads an environment line's calls and is for admins only.",
};

/** The servers: one an environment acts as, one no environment owns — each with a phone line and its own key. */
const SERVERS = {
  environment: { name: 'acme-dev2', secret: 'phone-dev2' },
  plain: { name: 'acme-ops', secret: 'phone-ops' },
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
  return { user: `U0PHONESCOPE${caseNo}`, threadTs: `1700000000.${String(2000 + caseNo)}` };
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
        'acme-dev2': { envUser: 'env:acme-dev2', phone: { apiKey: { $secret: 'phone-dev2' } } },
        'acme-ops': { phone: { apiKey: { $secret: 'phone-ops' } } },
        // Two secrets in one phone section: a secret grant opens `call` only when it covers both.
        'acme-two': { phone: { apiKey: { $secret: 'phone-two-key' }, webhookSecret: { $secret: 'phone-two-hook' } } },
      },
    }),
  );
});

type Verdict = 'open' | 'secret card' | 'admin-only' | 'environment gate';

/**
 * The frozen answer of the hook for one call, in its own words. Fixed on 06598fec1 from `phone_call {server, to,
 * purpose}` run through this hook beside `call {line, to, purpose}` for every case below: both equalled this with only
 * `full` · `short` · `adminOnly` set to the tool's own (`mcp__server-tools__phone_call` · `phone_call` · "phone_call
 * dials a real number from an environment's own line and is for admins only."). A secret card names the secret and
 * is filed for the line; an admin-only or environment-gate denial carries no text for the model and files no card.
 */
function expected(
  verdict: Verdict,
  tool: Tool,
  at: { user: string; threadTs: string; line?: string; secret?: string },
): Run {
  if (verdict === 'open') return { output: { continue: true }, logged: [], cards: [] };
  if (verdict === 'secret card') {
    return {
      output: {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason:
            `Blocked: this call uses the secret \`${at.secret}\`, which an admin has not allowed your tools to use yet. ` +
            'An approval request has been sent to the admins; when one approves, this thread receives a message to ' +
            'continue. Do not retry the call or work around it, and report that the step waits for admin approval. ' +
            "No model ever sees a secret value — the bot's tools use it for you.",
        },
      },
      logged: [{ tool: tool.full, user: at.user, reason: `mcp-permission: secret-use: ${at.secret}` }],
      cards: [
        {
          requesterId: at.user,
          names: [at.secret],
          tool: tool.short,
          server: at.line,
          adminOnlyTool: true,
          channel: 'C777',
          threadTs: at.threadTs,
        },
      ],
    };
  }
  const words =
    verdict === 'admin-only'
      ? tool.adminOnly
      : `${at.line} belongs to environment acme-dev2: an admin must allow you this environment or one of its skills.`;
  return {
    output: { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny' } },
    logged: [{ tool: tool.full, user: at.user, reason: `mcp-permission: ${words}` }],
    cards: [],
  };
}

/** What `phone_call` answered on 06598fec1 (43 S5 phone.call row), and so what `call` must answer. */
const CALL_EXPECTED: Record<keyof typeof SERVERS, Record<GrantState, Verdict>> = {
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

/**
 * The explicit `calls` rule (43 S5 phone.calls rows): no secret grant opens it; off an environment, an admin's. On
 * 06598fec1 the old `phone_calls` was open in every one of these cases (no server-tools grant map: the general grants
 * let it through) — the new tool is narrower on purpose (43 decision 7; the old one had no calls).
 */
const CALLS_EXPECTED: Record<keyof typeof SERVERS, Record<GrantState, Verdict>> = {
  environment: {
    'environment grant only': 'open',
    'secret grant only (always)': 'environment gate',
    'secret grant only (thread)': 'environment gate',
    none: 'environment gate',
  },
  plain: {
    'environment grant only': 'admin-only',
    'secret grant only (always)': 'admin-only',
    'secret grant only (thread)': 'admin-only',
    none: 'admin-only',
  },
};

/** No `line`, or one that is not a string: no server to judge on, so an admin's whatever the grants. */
const NO_LINE: Array<[string, Record<string, unknown>]> = [
  ['no line', {}],
  ['a line that is not a string', { line: 7 }],
];

const TO = { to: '010-0000-0000', purpose: 'p' };

describe('S5 phone.call: call + line is judged as phone_call + server was, with the same grants', () => {
  it('the admin-only words are the scope constant, and server-tools has no phone tool left to judge', () => {
    expect(CALL.adminOnly).toBe(PHONE_CALL_ADMIN_ONLY);
    expect([...ADMIN_ONLY_SERVER_TOOLS.keys()].filter((name) => name.includes('phone'))).toEqual([]);
  });

  for (const kind of ['environment', 'plain'] as const) {
    for (const state of STATES) {
      it(`${kind} line, ${state}: ${CALL_EXPECTED[kind][state]}`, async () => {
        const { name, secret } = SERVERS[kind];
        const { user, threadTs } = freshCase();
        grant(state, secret, user, threadTs);
        const run = await hookFor(user, threadTs);
        const now = await run(CALL.full, { line: name, ...TO });
        expect(now).toEqual(expected(CALL_EXPECTED[kind][state], CALL, { user, threadTs, line: name, secret }));
      });
    }
  }

  for (const [label, line] of NO_LINE) {
    for (const state of ['environment grant only', 'secret grant only (always)', 'none'] as const) {
      it(`${label}, ${state}: admin-only`, async () => {
        const { user, threadTs } = freshCase();
        grant(state, 'phone-dev2', user, threadTs);
        const run = await hookFor(user, threadTs);
        expect(await run(CALL.full, { ...line, ...TO })).toEqual(expected('admin-only', CALL, { user, threadTs }));
      });
    }
  }

  it('a line whose section holds two secrets opens only when both are granted; the card names the one missing', async () => {
    const one = freshCase();
    grantSecret('phone-two-key', one.user);
    const runOne = await hookFor(one.user, one.threadTs);
    const denied = await runOne(CALL.full, { line: 'acme-two', ...TO });
    expect(
      (denied.output as { hookSpecificOutput?: { permissionDecision?: string } }).hookSpecificOutput,
    ).toMatchObject({
      permissionDecision: 'deny',
    });
    expect(denied.cards).toEqual([
      expect.objectContaining({ names: ['phone-two-hook'], tool: 'call', server: 'acme-two' }),
    ]);

    const both = freshCase();
    grantSecret('phone-two-key', both.user);
    grantSecret('phone-two-hook', both.user);
    const runBoth = await hookFor(both.user, both.threadTs);
    expect(await runBoth(CALL.full, { line: 'acme-two', ...TO })).toEqual(
      expected('open', CALL, { user: both.user, threadTs: both.threadTs }),
    );
  });
});

describe('S5 phone.calls: an explicit rule, narrower than the old phone_calls', () => {
  it('the admin-only words are the scope constant', () => {
    expect(CALLS.adminOnly).toBe(PHONE_CALLS_ADMIN_ONLY);
  });

  for (const kind of ['environment', 'plain'] as const) {
    for (const state of STATES) {
      it(`${kind} line, ${state}: ${CALLS_EXPECTED[kind][state]}`, async () => {
        const { name, secret } = SERVERS[kind];
        const { user, threadTs } = freshCase();
        grant(state, secret, user, threadTs);
        const run = await hookFor(user, threadTs);
        const now = await run(CALLS.full, { line: name });
        expect(now).toEqual(expected(CALLS_EXPECTED[kind][state], CALLS, { user, threadTs, line: name, secret }));
      });
    }
  }

  for (const [label, line] of NO_LINE) {
    for (const state of ['environment grant only', 'secret grant only (always)', 'none'] as const) {
      it(`${label}, ${state}: admin-only`, async () => {
        const { user, threadTs } = freshCase();
        grant(state, 'phone-dev2', user, threadTs);
        const run = await hookFor(user, threadTs);
        expect(await run(CALLS.full, line)).toEqual(expected('admin-only', CALLS, { user, threadTs }));
      });
    }
  }
});
