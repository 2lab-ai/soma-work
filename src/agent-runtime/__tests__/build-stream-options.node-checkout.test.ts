/**
 * RN-9 (#1540, D6-c) — a node card working in its owner's chosen checkout: the checkout replaces the card's folder in
 * the main side's judgment of the turn's writes (RN-5's write boundary — the write root is the checkout) and of its
 * relative paths (resolved from the checkout when the hook names no folder). The card's folder under the work root (its
 * uploads) is no write root of the turn. The folders here are this host's temp folders standing in for node paths, the
 * facts read from them (`localPathFacts`) as the node would answer.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import type { McpConfig, SlackContext } from '../../mcp-config-builder';
import type { ConversationSession } from '../../types';
import { type BuildStreamOptionsDeps, buildStreamOptions } from '../claude-code/build-stream-options';
import type { NodeTurnRequest, NodeTurnsPort, PreparedNodeTurn } from '../node-placement';
import { localPathFacts, type PathFactsHost } from '../policy/path-facts';

const USER = 'U0CHECKOUT1';
const BASE = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rn9-node-checkout-')));
afterAll(() => fs.rmSync(BASE, { recursive: true, force: true }));
const WORK_ROOT = path.join(BASE, 'soma-work');
const CARD = path.join(WORK_ROOT, 's1');
const ROOT = path.join(BASE, 'src');
const CHECKOUT = path.join(ROOT, 'repo');
fs.mkdirSync(CARD, { recursive: true });
fs.mkdirSync(path.join(CHECKOUT, 'sub'), { recursive: true });
fs.mkdirSync(path.join(CHECKOUT, '.git', 'hooks'), { recursive: true });
fs.writeFileSync(path.join(CHECKOUT, '.git', 'config'), '[core]\n');
fs.mkdirSync(path.join(BASE, 'outside'));
fs.symlinkSync(path.join(BASE, 'outside'), path.join(CARD, 'sub'));

const PLACEMENT = {
  nodeId: 'node_0123456789abcdef',
  workDir: CARD,
  placedBy: USER,
  checkout: { root: ROOT, path: CHECKOUT },
};
const MAIN_ENV = { PATH: '/usr/bin', ANTHROPIC_API_KEY: 'tenant-key-of-owner', DATA_DIR: '/main/data' };

type Hook = (input: Record<string, unknown>) => Promise<{
  hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string };
}>;

function port(): NodeTurnsPort & { prepare: ReturnType<typeof vi.fn> } {
  return {
    prepare: vi.fn(
      (_request: NodeTurnRequest): PreparedNodeTurn => ({
        ownerTurn: true,
        env: { DISABLE_AUTO_COMPACT: '1' },
        factory: (() => {
          throw new Error('no spawn here');
        }) as never,
        mcpServers: {},
        clearances: { clear: vi.fn(), pend: vi.fn() },
        cwd: 's1',
        workRoot: WORK_ROOT,
        sandbox: 'on',
        workspace: { judge: async <T>(judge: (facts: PathFactsHost) => T) => judge(localPathFacts) },
      }),
    ),
  };
}

function deps(p: NodeTurnsPort): BuildStreamOptionsDeps {
  return {
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    getEffectivePluginPaths: () => [],
    buildModelCommandContext: () => undefined,
    mcpConfigBuilder: {
      buildConfig: vi.fn(
        async () => ({ permissionMode: 'default', userBypass: false, somaPermissionMode: 'legacy' }) as McpConfig,
      ),
    },
    promptBuilder: { buildSystemPrompt: vi.fn(() => 'SYSTEM PROMPT') },
    sessionRegistry: {
      getSessionKey: vi.fn(() => 'work:C123:1700000000.0009'),
      isDangerousRuleDisabled: vi.fn(() => false),
      getSession: vi.fn(() => undefined),
      getSessionByKey: vi.fn(() => undefined),
    } as unknown as BuildStreamOptionsDeps['sessionRegistry'],
    checkMcpToolPermission: vi.fn(() => null),
    claudeTmpRoot: path.join(BASE, 'claude-tmp'),
    nodeTurns: p,
  };
}

const slackContext = { user: USER, channel: 'C123', threadTs: '1700000000.0009' } as SlackContext;
const session = (placement: unknown = PLACEMENT) =>
  ({
    ownerId: USER,
    channelId: 'C123',
    threadTs: '1700000000.0009',
    isActive: true,
    lastActivity: new Date(),
    userId: USER,
    model: 'claude-sonnet-4-5',
    nodePlacement: placement,
  }) as unknown as ConversationSession;

async function hookFor(placement: unknown = PLACEMENT): Promise<Hook> {
  const { options } = await buildStreamOptions(
    {
      queryEnv: { ...MAIN_ENV },
      session: session(placement),
      slackContext,
      processOwner: { sessionKey: 'work:C123:1700000000.0009' },
    },
    deps(port()),
  );
  return ((options.hooks?.PreToolUse ?? []) as Array<{ hooks: Hook[] }>)[0].hooks[0];
}

const write = (hook: Hook, file: string, cwd?: string) =>
  hook({
    hook_event_name: 'PreToolUse',
    tool_name: 'Write',
    tool_input: { file_path: file, content: 'x' },
    ...(cwd ? { cwd } : {}),
  });

describe('RN-9 — the checkout is the card’s folder on the main side', () => {
  it('the write root is the checkout: a write there is not refused by the boundary; one into the card folder is', async () => {
    const hook = await hookFor();
    const inside = await write(hook, path.join(CHECKOUT, 'a.txt'), CHECKOUT);
    expect(inside.hookSpecificOutput?.permissionDecisionReason ?? '').not.toMatch(/writable directories/);
    const cardFolder = await write(hook, path.join(CARD, 'a.txt'), CHECKOUT);
    expect(cardFolder.hookSpecificOutput?.permissionDecision).toBe('deny');
    expect(cardFolder.hookSpecificOutput?.permissionDecisionReason).toMatch(/writable directories/);
  });

  it('a relative path, the hook naming no folder, lands in the checkout', async () => {
    const hook = await hookFor();
    const relative = await write(hook, 'b.txt');
    expect(relative.hookSpecificOutput?.permissionDecisionReason ?? '').not.toMatch(/writable directories/);
    // `sub` is a folder of the checkout, and a link out in the card's folder: inside only when read from the checkout.
    const sub = await write(hook, 'sub/c.txt');
    expect(sub.hookSpecificOutput?.permissionDecisionReason ?? '').not.toMatch(/writable directories/);
    const climbing = await write(hook, '../outside.txt');
    expect(climbing.hookSpecificOutput?.permissionDecision).toBe('deny');
  });

  it('review K8: the checkout’s git hooks and git config are not written; its files are', async () => {
    const hook = await hookFor();
    const hookFile = await write(hook, path.join(CHECKOUT, '.git', 'hooks', 'pre-commit'), CHECKOUT);
    expect(hookFile.hookSpecificOutput?.permissionDecision).toBe('deny');
    expect(hookFile.hookSpecificOutput?.permissionDecisionReason).toMatch(/git/);
    const config = await write(hook, '.git/config', CHECKOUT);
    expect(config.hookSpecificOutput?.permissionDecision).toBe('deny');
    const source = await write(hook, path.join(CHECKOUT, 'src.ts'), CHECKOUT);
    expect(source.hookSpecificOutput?.permissionDecisionReason ?? '').not.toMatch(/writable directories|git folder/);
  });

  it.each([
    ['a commondir pointer', '.git/commondir'],
    ['an alternate git folder in .git', '.git/alt/config'],
    ['info/attributes', '.git/info/attributes'],
    ['a ref (git writes its own content)', '.git/refs/heads/x'],
    ['.git itself (a .git file in its place)', '.git'],
  ])("review K8': the file tools write nothing in the checkout's git folder — %s", async (_what, file) => {
    const hook = await hookFor();
    const out = await write(hook, file, CHECKOUT);
    expect(out.hookSpecificOutput?.permissionDecision).toBe('deny');
    expect(out.hookSpecificOutput?.permissionDecisionReason).toMatch(/git folder/);
  });

  it('without a checkout the card’s folder is the write root, as before', async () => {
    const { checkout: _none, ...plain } = PLACEMENT;
    const hook = await hookFor(plain);
    const cardFolder = await write(hook, path.join(CARD, 'a.txt'), CARD);
    expect(cardFolder.hookSpecificOutput?.permissionDecisionReason ?? '').not.toMatch(/writable directories/);
    const checkout = await write(hook, path.join(CHECKOUT, 'a.txt'), CARD);
    expect(checkout.hookSpecificOutput?.permissionDecision).toBe('deny');
  });
});
