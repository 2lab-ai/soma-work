/**
 * SSOT 2026-11-02 T2 — the escalation hands the guardian's advice to the prompt.
 *
 * A Slack turn's `classify → ask` leaves the advice on the board for the
 * permission prompt of the same session, tool and input. A guardian with no
 * advice leaves that fact (null), so the prompt does not ask the guardian again.
 */
import * as fs from 'node:fs';
import { afterAll, describe, expect, it, vi } from 'vitest';
import type { McpConfig, SlackContext } from '../../mcp-config-builder';
import type { ConversationSession } from '../../types';
import { type BuildStreamOptionsDeps, buildStreamOptions } from '../claude-code/build-stream-options';
import { permissionAdviceBoard } from '../policy/permission-advice';

const USER = 'U0ADVICE01';
const WORK_DIR = `/tmp/${USER}/session_permission_advice_test`;
const SESSION_KEY = 'work:C777:1700000000.0007';
fs.mkdirSync(WORK_DIR, { recursive: true });
afterAll(() => fs.rmSync(WORK_DIR, { recursive: true, force: true }));

const DENY = { recommendation: 'deny' as const, summary: '루트를 지웁니다', risk: '되돌릴 수 없습니다' };

function makeDeps(
  overrides: Partial<BuildStreamOptionsDeps> = {},
  mode: McpConfig['somaPermissionMode'] = 'auto',
): BuildStreamOptionsDeps {
  const mcp: McpConfig = {
    permissionMode: 'bypassPermissions',
    userBypass: true,
    somaPermissionMode: mode,
    allowDangerouslySkipPermissions: true,
    allowedTools: ['Bash'],
  };
  return {
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    getEffectivePluginPaths: () => [],
    buildModelCommandContext: () => undefined,
    mcpConfigBuilder: { buildConfig: vi.fn(async () => mcp) },
    compactHookBuilder: undefined,
    promptBuilder: { buildSystemPrompt: vi.fn(() => 'PROMPT') },
    sessionRegistry: {
      getSessionKey: vi.fn(() => SESSION_KEY),
      isDangerousRuleDisabled: vi.fn(() => false),
      getSession: vi.fn(() => undefined),
      getSessionByKey: vi.fn(() => undefined),
    } as unknown as BuildStreamOptionsDeps['sessionRegistry'],
    checkMcpToolPermission: vi.fn(() => null),
    ...overrides,
  };
}

type Hook = (input: unknown, toolUseId?: string) => Promise<any>;
function hookOf(options: { hooks?: Record<string, unknown> }): Hook {
  return ((options.hooks?.PreToolUse ?? []) as Array<{ hooks: Hook[] }>)[0].hooks[0];
}
const call = (command: string) => ({
  hook_event_name: 'PreToolUse',
  tool_name: 'Bash',
  tool_input: { command },
  cwd: WORK_DIR,
});

describe('the escalation leaves the advice for the prompt', () => {
  it('Slack turn: classify → ask puts the advice on the board under the session, tool and input', async () => {
    const classify = vi.fn(async () => ({ verdict: 'ask' as const, reason: 'broad', advice: DENY }));
    const { options } = await buildStreamOptions(
      {
        queryEnv: {},
        workingDirectory: WORK_DIR,
        slackContext: { user: USER, channel: 'C777', threadTs: '1700000000.0007' } as SlackContext,
      },
      makeDeps({ safetyClassifier: { classify } }),
    );
    const out = await hookOf(options)(call('rm -rf /'));
    expect(out.hookSpecificOutput.permissionDecision).toBe('ask');
    expect(permissionAdviceBoard.take(SESSION_KEY, 'Bash', { command: 'rm -rf /' })).toEqual({ advice: DENY });
  });

  it('Slack turn: a guardian with no advice leaves null, so the prompt does not ask again', async () => {
    const classify = vi.fn(async () => ({ verdict: 'ask' as const, reason: 'unparseable' }));
    const { options } = await buildStreamOptions(
      {
        queryEnv: {},
        workingDirectory: WORK_DIR,
        slackContext: { user: USER, channel: 'C777', threadTs: '1700000000.0007' } as SlackContext,
      },
      makeDeps({ safetyClassifier: { classify } }),
    );
    await hookOf(options)(call('rm -rf /var'));
    expect(permissionAdviceBoard.take(SESSION_KEY, 'Bash', { command: 'rm -rf /var' })).toEqual({ advice: null });
  });

  // Review R2 (fable P3): the SDK's hook signal reaches the guardian call, so a stopped turn stops it.
  it("passes the hook's abort signal to the guardian", async () => {
    const classify = vi.fn(async (_req: { signal?: AbortSignal }) => ({ verdict: 'ask' as const, reason: 'x' }));
    const { options } = await buildStreamOptions(
      {
        queryEnv: {},
        workingDirectory: WORK_DIR,
        slackContext: { user: USER, channel: 'C777', threadTs: '1700000000.0007' } as SlackContext,
      },
      makeDeps({ safetyClassifier: { classify } }),
    );
    const ac = new AbortController();
    const hook = (
      (options.hooks?.PreToolUse ?? []) as Array<{
        hooks: Array<(i: unknown, id?: string, o?: unknown) => Promise<unknown>>;
      }>
    )[0].hooks[0];
    await hook(call('rm -rf /opt'), 'toolu_1', { signal: ac.signal });
    expect(classify.mock.calls[0][0].signal).toBe(ac.signal);
    permissionAdviceBoard.take(SESSION_KEY, 'Bash', { command: 'rm -rf /opt' });
  });
});

// Z 2026-12-31 — the CLI may still raise a prompt of its own for a call the hook let pass (its delete checks hold in
// bypassPermissions too). The hook leaves a record of exactly that call, so the prompt knows the policy's answer.
describe('the hook records the calls it let pass', () => {
  const optionsFor = async (mode: McpConfig['somaPermissionMode'], over: Partial<BuildStreamOptionsDeps> = {}) =>
    (
      await buildStreamOptions(
        {
          queryEnv: {},
          workingDirectory: WORK_DIR,
          slackContext: { user: USER, channel: 'C777', threadTs: '1700000000.0007' } as SlackContext,
        },
        makeDeps(over, mode),
      )
    ).options;
  const recorded = (id: string, input: Record<string, unknown>, tool = 'Bash') =>
    permissionAdviceBoard.takePass(SESSION_KEY, id, tool, input);

  it('bypass: every Bash call, by the policy', async () => {
    const out = await hookOf(await optionsFor('bypass'))(call('rm -f *'), 'toolu_b1');
    expect(out.hookSpecificOutput.permissionDecision).toBe('allow');
    expect(recorded('toolu_b1', { command: 'rm -f *' })).toMatchObject({ by: 'policy' });
  });

  it('auto: a call the guardian cleared, by the guardian; one no rule flagged, by the policy', async () => {
    const classify = vi.fn(async () => ({ verdict: 'allow' as const, reason: 'scoped' }));
    const hook = hookOf(await optionsFor('auto', { safetyClassifier: { classify } }));
    await hook(call('rm -rf ./build'), 'toolu_a1');
    await hook(call('ls'), 'toolu_a2');
    expect(recorded('toolu_a1', { command: 'rm -rf ./build' })).toMatchObject({ by: 'guardian' });
    expect(recorded('toolu_a2', { command: 'ls' })).toMatchObject({ by: 'policy' });
  });

  it('a call the hook denied or escalated leaves no record', async () => {
    const classify = vi.fn(async () => ({ verdict: 'ask' as const, reason: 'broad', advice: DENY }));
    const hook = hookOf(await optionsFor('auto', { safetyClassifier: { classify } }));
    expect((await hook(call('rm -rf /'), 'toolu_d1')).hookSpecificOutput.permissionDecision).toBe('ask');
    const outside = { ...call(''), tool_name: 'Write', tool_input: { file_path: '/etc/outside.txt', content: 'x' } };
    expect((await hook(outside, 'toolu_d2')).hookSpecificOutput.permissionDecision).toBe('deny');
    expect(recorded('toolu_d1', { command: 'rm -rf /' })).toBeUndefined();
    expect(recorded('toolu_d2', outside.tool_input, 'Write')).toBeUndefined();
    permissionAdviceBoard.take(SESSION_KEY, 'Bash', { command: 'rm -rf /' });
  });

  it('a later judgement of the same id takes the earlier record away', async () => {
    const verdicts = ['allow', 'ask'] as const;
    let n = 0;
    const classify = vi.fn(async () => ({ verdict: verdicts[n++], reason: 'x' }));
    const hook = hookOf(await optionsFor('auto', { safetyClassifier: { classify } }));
    await hook(call('rm -rf ./build'), 'toolu_r1');
    await hook(call('rm -rf ./build'), 'toolu_r1');
    expect(recorded('toolu_r1', { command: 'rm -rf ./build' })).toBeUndefined();
    permissionAdviceBoard.take(SESSION_KEY, 'Bash', { command: 'rm -rf ./build' });
  });

  // The request was about Bash. A prompt the CLI raises for another tool still goes to the person.
  it('only Bash: another tool the hook let pass, or had no opinion on, leaves no record', async () => {
    const hook = hookOf(await optionsFor('bypass'));
    const write = { file_path: `${WORK_DIR}/a.txt`, content: 'x' };
    const other = { q: 1 };
    await hook({ ...call(''), tool_name: 'Write', tool_input: write }, 'toolu_w1');
    await hook({ ...call(''), tool_name: 'mcp__any__tool', tool_input: other }, 'toolu_w2');
    expect(recorded('toolu_w1', write, 'Write')).toBeUndefined();
    expect(recorded('toolu_w2', other, 'mcp__any__tool')).toBeUndefined();
  });

  it('the guardian is told the directory the command runs in, and that it is sandboxed', async () => {
    const classify = vi.fn(async (_req: unknown) => ({ verdict: 'allow' as const, reason: 'scoped' }));
    const hook = hookOf(await optionsFor('auto', { safetyClassifier: { classify } }));
    await hook({ ...call('rm -f *.log'), cwd: `${WORK_DIR}/repo` }, 'toolu_c1');
    const seen = { cwd: `${WORK_DIR}/repo`, sandboxed: true };
    expect(classify).toHaveBeenCalledWith(expect.objectContaining(seen));
    expect(recorded('toolu_c1', { command: 'rm -f *.log' })).toMatchObject(seen);
  });
});
