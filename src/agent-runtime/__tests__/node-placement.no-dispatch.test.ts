/**
 * V4a.5 (#1531, .prd/42 §7, R1 · R2): an ordinary card never spawns on a node, whatever brings its turn — Slack, the
 * dashboard, a cron job, a queue replay. Until RN-5 opens dispatch, a turn reaches a node only when two things meet,
 * and production code makes neither:
 *
 *   1. a placement on the session (`nodePlacement`) — written by the test harness only; the session registry keeps and
 *      restores what is there, nothing else in production writes it;
 *   2. the node-turn port in the options builder's deps (`nodeTurns`) — supplied by the test harness only.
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

describe('V4a.5 — no production path places a card on a node or hands the builder a node-turn port', () => {
  it('only the session registry and its archive write nodePlacement (they keep and restore what the harness set)', () => {
    const writers = writersOf('nodePlacement');
    const files = [...new Set(writers.map((at) => at.slice(0, at.lastIndexOf(':'))))];
    expect(files.sort()).toEqual(['src/session-archive.ts', 'src/session-registry.ts']);
    // The archive (review round 1 of #1549, P1 ② a) only copies what the session holds — it makes no placement.
    const archiveSource = fs.readFileSync(path.join(REPO_ROOT, 'src/session-archive.ts'), 'utf8').split('\n');
    for (const at of writers.filter((w) => w.startsWith('src/session-archive.ts:'))) {
      const line = archiveSource[Number(at.slice(at.lastIndexOf(':') + 1)) - 1];
      expect(line, at).toContain('session.nodePlacement');
    }
  }, 30_000);

  it('no production code hands the node-turn port to anything: only the remote side makes it, nobody passes it on', () => {
    // The services (src/remote-node, loaded behind the registration switch) make the port; no other module writes it…
    expect(writersOf('nodeTurns').filter((at) => !at.startsWith('src/remote-node/'))).toEqual([]);
    // …and only the options builder reads it — from its own deps, which no production caller fills with it.
    const readers = readersOf('nodeTurns', (file) => file.startsWith('src/remote-node/'));
    expect([...new Set(readers.map((at) => at.slice(0, at.lastIndexOf(':'))))]).toEqual([
      'src/agent-runtime/claude-code/build-stream-options.ts',
    ]);
  }, 30_000);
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
