/**
 * V4a.5 (#1531, .prd/42 §7, R1 · R2) and V5.4 (#1534, RN-5): an ordinary card never spawns on a node, whatever brings
 * its turn — Slack, the dashboard, a cron job, a queue replay. A turn reaches a node only when two things meet:
 *
 *   1. a placement on the session (`nodePlacement`) — in production written only by `agent place` (an admin's own card
 *      on the admin's own node, while `remoteNodes.dispatch` is on) and (#1535, RN-3) the user placement rules
 *      (`src/remote-node-placement.ts` — a person's own card on their own node, with both switches on); the session
 *      registry and its archive keep and restore what is there;
 *   2. the node-turn port in the options builder's deps (`nodeTurns`) — handed over only by the Claude handler, only as
 *      the dispatch gate (`resolveNodeDispatch`, `src/remote-node-dispatch.ts`) decides: the switch on and the
 *      placement an admin's or the card owner's own.
 *
 * Read from the syntax tree of every production file, so a new writer anywhere fails here. And for every kind of
 * ordinary card the builder neither asks the port nor hands the SDK anything but the local spawner.
 */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as ts from 'typescript';
import { afterAll, describe, expect, it, vi } from 'vitest';
import type { McpConfig, SlackContext } from '../../mcp-config-builder';
import type { ConversationSession } from '../../types';
import { type BuildStreamOptionsDeps, buildStreamOptions } from '../claude-code/build-stream-options';

const REPO_ROOT = path.join(__dirname, '..', '..', '..');

const productionFiles = execFileSync('git', ['ls-files', '-z', 'src', 'packages', 'somalib'], {
  cwd: REPO_ROOT,
  encoding: 'utf8',
})
  .split('\0')
  .filter(
    (file) => /\.(ts|tsx)$/.test(file) && !/(^|\/)(__tests__|__fixtures__)\//.test(file) && !/\.test\.ts$/.test(file),
  )
  .filter((file) => fs.existsSync(path.join(REPO_ROOT, file)));

/** Where production code reads property `name` (`x.name`), outside `except`. */
function readersOf(name: string, except: (file: string) => boolean): string[] {
  const out: string[] = [];
  for (const file of productionFiles) {
    if (except(file)) continue;
    const source = fs.readFileSync(path.join(REPO_ROOT, file), 'utf8');
    if (!source.includes(name)) continue;
    const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const visit = (node: ts.Node) => {
      if (ts.isPropertyAccessExpression(node) && node.name.text === name) {
        out.push(`${file}:${tree.getLineAndCharacterOfPosition(node.getStart()).line + 1}`);
      }
      ts.forEachChild(node, visit);
    };
    visit(tree);
  }
  return out;
}

/** Where production code writes property `name`: `x.name = …`, `{ name: … }`, `{ name }`. */
function writersOf(name: string): string[] {
  const out: string[] = [];
  for (const file of productionFiles) {
    const source = fs.readFileSync(path.join(REPO_ROOT, file), 'utf8');
    if (!source.includes(name)) continue;
    const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const at = (node: ts.Node) => `${file}:${tree.getLineAndCharacterOfPosition(node.getStart()).line + 1}`;
    const visit = (node: ts.Node) => {
      if (
        ts.isBinaryExpression(node) &&
        node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        (ts.isPropertyAccessExpression(node.left) ? node.left.name.text === name : false)
      ) {
        out.push(at(node));
      }
      if (
        (ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) &&
        node.name.getText(tree) === name
      ) {
        out.push(at(node));
      }
      ts.forEachChild(node, visit);
    };
    visit(tree);
  }
  return out;
}

describe('V4a.5 · V5.4 — only `agent place` places a card, only the dispatch gate hands the builder a port', () => {
  it('only `agent place`, the user placement rules (RN-3), the session registry and its archive write nodePlacement', () => {
    const writers = writersOf('nodePlacement');
    const files = [...new Set(writers.map((at) => at.slice(0, at.lastIndexOf(':'))))];
    expect(files.sort()).toEqual([
      'packages/slack/src/pipeline/session-initializer.ts',
      'src/remote-node-placement.ts',
      'src/session-archive.ts',
      'src/session-registry.ts',
      'src/slack/commands/agent-place-handler.ts',
    ]);
    // #1535 — the bot-thread migration only carries the placement of the session it moves (the card's work goes on in
    // the bot's own thread): it makes none.
    const initializerSource = fs
      .readFileSync(path.join(REPO_ROOT, 'packages/slack/src/pipeline/session-initializer.ts'), 'utf8')
      .split('\n');
    for (const at of writers.filter((w) => w.startsWith('packages/slack/src/pipeline/session-initializer.ts:'))) {
      const line = initializerSource[Number(at.slice(at.lastIndexOf(':') + 1)) - 1];
      expect(line, at).toContain('= session.nodePlacement');
    }
    // #1535 — the user placement module writes a placement only from its own-card-own-node rule, a pin of the one there,
    // or none (the node offline before the first turn): every write names one of those. RN-9 (#1540) — or the card's
    // chosen checkout on the placement it has (`withCheckout`: the same node, the same maker — only the folder changes).
    // #1646 — or the repository of the placement already there, bound once (`withRepo`, review round 1 of #1648, M4) —
    // or that placement put back as it was (still pending) when the binding's save failed (`= placement;`, review round
    // 2, X3).
    const placementSource = fs.readFileSync(path.join(REPO_ROOT, 'src/remote-node-placement.ts'), 'utf8').split('\n');
    for (const at of writers.filter((w) => w.startsWith('src/remote-node-placement.ts:'))) {
      const line = placementSource[Number(at.slice(at.lastIndexOf(':') + 1)) - 1];
      expect(line, at).toMatch(
        /own\.placement|pinnedAt|= undefined|withCheckout\(session\.nodePlacement|= withRepo\(bound,|= placement;$/,
      );
    }
    // The archive (review round 1 of #1549, P1 ② a) only copies what the session holds — it makes no placement.
    const archiveSource = fs.readFileSync(path.join(REPO_ROOT, 'src/session-archive.ts'), 'utf8').split('\n');
    for (const at of writers.filter((w) => w.startsWith('src/session-archive.ts:'))) {
      const line = archiveSource[Number(at.slice(at.lastIndexOf(':') + 1)) - 1];
      expect(line, at).toContain('session.nodePlacement');
    }
  }, 30_000);

  it('the node-turn port reaches the builder only from the dispatch gate, through the Claude handler', () => {
    // The services (src/remote-node, loaded behind the switches) make the port; outside them only the Claude handler
    // writes it — once, from the dispatch gate's decision…
    const writers = writersOf('nodeTurns').filter((at) => !at.startsWith('src/remote-node/'));
    expect(writers.map((at) => at.slice(0, at.lastIndexOf(':')))).toEqual(['src/claude-handler.ts']);
    const handler = fs.readFileSync(path.join(REPO_ROOT, 'src/claude-handler.ts'), 'utf8').split('\n');
    const line = handler[Number(writers[0].slice(writers[0].lastIndexOf(':') + 1)) - 1];
    expect(line).toContain('dispatch.port');
    expect(fs.readFileSync(path.join(REPO_ROOT, 'src/claude-handler.ts'), 'utf8')).toContain('resolveNodeDispatch(');
    // …and only the builder (its own deps) and the gate (the services' port) read it.
    const readers = readersOf('nodeTurns', (file) => file.startsWith('src/remote-node/'));
    expect([...new Set(readers.map((at) => at.slice(0, at.lastIndexOf(':'))))].sort()).toEqual([
      'src/agent-runtime/claude-code/build-stream-options.ts',
      'src/remote-node-dispatch.ts',
    ]);
  }, 30_000);

  it('the dispatch gate loads the remote code only lazily (no static import of src/remote-node)', () => {
    const gate = fs.readFileSync(path.join(REPO_ROOT, 'src/remote-node-dispatch.ts'), 'utf8');
    expect(gate).not.toMatch(/^import [^;]*from '\.\/remote-node\//m);
    expect(gate).toContain("import('./remote-node/services')");
  });
});

describe('V4a.5 — every kind of ordinary card runs locally', () => {
  const USER = 'U0ORDINARY1';
  const WORK_DIR = `/tmp/${USER}/no_dispatch_test`;
  fs.mkdirSync(WORK_DIR, { recursive: true });
  afterAll(() => fs.rmSync(WORK_DIR, { recursive: true, force: true }));
  const prepare = vi.fn();
  const deps = (): BuildStreamOptionsDeps => ({
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    getEffectivePluginPaths: () => [],
    buildModelCommandContext: () => undefined,
    mcpConfigBuilder: {
      buildConfig: vi.fn(
        async () => ({ permissionMode: 'default', userBypass: false, somaPermissionMode: 'legacy' }) as McpConfig,
      ),
    },
    promptBuilder: { buildSystemPrompt: () => 'PROMPT' },
    sessionRegistry: {
      getSessionKey: () => 'work:C1:1.1',
      isDangerousRuleDisabled: () => false,
      getSession: () => undefined,
      getSessionByKey: () => undefined,
    } as unknown as BuildStreamOptionsDeps['sessionRegistry'],
    checkMcpToolPermission: () => null,
    // Even a host that had the port: an ordinary card never reaches it.
    nodeTurns: { prepare },
  });
  const base = {
    ownerId: USER,
    userId: USER,
    channelId: 'C1',
    threadTs: '1.1',
    isActive: true,
    lastActivity: new Date(),
  };

  it.each([
    ['a Slack thread', {}],
    ['a dashboard task', { dashboardTask: true, title: 'from the dashboard' }],
    ['a cron job', { cronJob: { id: 'cron-1', name: 'nightly' } }],
    ['a queue replay', { currentInitiatorId: USER, userTaskEntryId: 'q-1' }],
    ['an epic child', { parentTaskId: 'epic-1', planNodeId: 'n1' }],
  ])('%s', async (_label, extra) => {
    const { options } = await buildStreamOptions(
      {
        queryEnv: {},
        session: { ...base, ...extra } as unknown as ConversationSession,
        workingDirectory: WORK_DIR,
        slackContext: { user: USER, channel: 'C1', threadTs: '1.1' } as SlackContext,
        processOwner: { sessionKey: 'work:C1:1.1' },
      },
      deps(),
    );
    expect(prepare).not.toHaveBeenCalled();
    expect(options.cwd).toBe(WORK_DIR);
    expect(typeof options.spawnClaudeCodeProcess).toBe('function');
  });
});
