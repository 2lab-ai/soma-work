/**
 * Golden: without a remote factory the tracked spawner is the local spawner it was before #1526 — the same
 * `child_process.spawn` call (command, args, cwd, env, signal, stdio, windowsHide), the ChildProcess itself handed to
 * the SDK, stderr drained into the sink, the child tracked under its session, the abort continuing a paused child and
 * telling the monitor. And only a card placed on a node — which no production code places before RN-5 — gets a
 * remote factory: every other session runs locally.
 */

import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { PassThrough } from 'node:stream';
import * as ts from 'typescript';
import { afterEach, describe, expect, it, vi } from 'vitest';

const { spawnMock } = vi.hoisted(() => ({ spawnMock: vi.fn() }));
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawn: spawnMock };
});

import { createTrackedClaudeProcessSpawner, getClaudeChildProcessRegistry } from '../claude-child-process-registry';

const REPO_ROOT = path.join(__dirname, '..', '..', '..');

function fakeChildProcess(pid: number) {
  const child = new EventEmitter() as EventEmitter & {
    pid: number;
    stdin: PassThrough;
    stdout: PassThrough;
    stderr: PassThrough;
    exitCode: number | null;
    signalCode: NodeJS.Signals | null;
    killed: boolean;
    kill: ReturnType<typeof vi.fn>;
  };
  child.pid = pid;
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.exitCode = null;
  child.signalCode = null;
  child.killed = false;
  child.kill = vi.fn(() => true);
  return child;
}

afterEach(() => {
  spawnMock.mockReset();
  getClaudeChildProcessRegistry().resetForTests();
});

describe('createTrackedClaudeProcessSpawner without a remote factory (golden)', () => {
  it('spawns locally exactly as before', () => {
    const child = fakeChildProcess(4242);
    spawnMock.mockReturnValue(child);
    const seen: string[] = [];
    const spawner = createTrackedClaudeProcessSpawner((data) => seen.push(data), { sessionKey: 'work:C1:1.1' });
    const controller = new AbortController();
    const env = { PATH: '/usr/bin', CLAUDE_CODE_OAUTH_TOKEN: 'local-token' };

    const returned = spawner({
      command: '/opt/claude',
      args: ['--output-format', 'stream-json'],
      cwd: '/tmp/U1/s',
      env,
      signal: controller.signal,
    });

    expect(spawnMock).toHaveBeenCalledTimes(1);
    expect(spawnMock.mock.calls[0]).toEqual([
      '/opt/claude',
      ['--output-format', 'stream-json'],
      { cwd: '/tmp/U1/s', env, signal: controller.signal, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true },
    ]);
    // The same object, not a wrapper: the env (with its local credential) is the SDK's own map.
    expect(spawnMock.mock.calls[0][2].env).toBe(env);
    expect(returned).toBe(child);

    child.stderr.emit('data', Buffer.from('noise\n'));
    expect(seen).toEqual(['noise\n']);

    expect(getClaudeChildProcessRegistry().roots()).toEqual([
      { pid: 4242, sessionKey: 'work:C1:1.1', turnId: expect.any(Number) },
    ]);
    expect(getClaudeChildProcessRegistry().hasLiveChildFor('work:C1:1.1')).toBe(true);

    const aborted: unknown[] = [];
    getClaudeChildProcessRegistry().onAbort((root) => aborted.push(root));
    controller.abort();
    if (process.platform !== 'win32') expect(child.kill).toHaveBeenCalledWith('SIGCONT');
    expect(aborted).toEqual([{ pid: 4242, sessionKey: 'work:C1:1.1', turnId: expect.any(Number) }]);

    child.exitCode = 0;
    child.emit('exit', 0, null);
    expect(getClaudeChildProcessRegistry().hasLiveChildFor('work:C1:1.1')).toBe(false);
  });

  it('drains stderr even with no sink', () => {
    const child = fakeChildProcess(4243);
    spawnMock.mockReturnValue(child);
    createTrackedClaudeProcessSpawner()({
      command: 'c',
      args: [],
      cwd: '/',
      env: {},
      signal: new AbortController().signal,
    });
    expect(child.stderr.listenerCount('data')).toBe(1);
  });

  it('a local child that failed to spawn (no pid) is dropped on its error, as before', () => {
    const child = fakeChildProcess(0);
    (child as { pid: number | undefined }).pid = undefined;
    spawnMock.mockReturnValue(child);
    createTrackedClaudeProcessSpawner(undefined, { sessionKey: 'work:C1:9.9' })({
      command: '/missing/claude',
      args: [],
      cwd: '/',
      env: {},
      signal: new AbortController().signal,
    });
    expect(getClaudeChildProcessRegistry().hasLiveChildFor('work:C1:9.9')).toBe(true);
    child.emit('error', Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }));
    expect(getClaudeChildProcessRegistry().hasLiveChildFor('work:C1:9.9')).toBe(false);
  });
});

describe('no production path runs a remote CLI yet (#1526: dev behaviour unchanged)', () => {
  const productionFiles = execFileSync('git', ['ls-files', '-z', 'src', 'packages', 'somalib'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  })
    .split('\0')
    .filter(
      (file) => /\.(ts|tsx)$/.test(file) && !/(^|\/)(__tests__|__fixtures__)\//.test(file) && !/\.test\.ts$/.test(file),
    )
    .filter((file) => fs.existsSync(path.join(REPO_ROOT, file)));

  // #1531: the one call with a remote factory is the options builder's node branch, which takes the factory from the
  // node-turn port in its deps — a port no production code supplies before RN-5 (node-placement.no-dispatch.test.ts).
  it('only the options builder passes a remote factory to the tracked spawner (read from the syntax tree)', () => {
    const offenders: string[] = [];
    for (const file of productionFiles) {
      const source = fs.readFileSync(path.join(REPO_ROOT, file), 'utf8');
      if (!source.includes('createTrackedClaudeProcessSpawner')) continue;
      const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
      const visit = (node: ts.Node) => {
        if (
          ts.isCallExpression(node) &&
          ts.isIdentifier(node.expression) &&
          node.expression.text === 'createTrackedClaudeProcessSpawner' &&
          node.arguments.length > 2
        ) {
          offenders.push(`${file}:${tree.getLineAndCharacterOfPosition(node.getStart()).line + 1}`);
        }
        ts.forEachChild(node, visit);
      };
      visit(tree);
    }
    expect(offenders.map((at) => at.slice(0, at.lastIndexOf(':')))).toEqual([
      'src/agent-runtime/claude-code/build-stream-options.ts',
    ]);
  }, 30_000);

  it('the syntax-tree check sees a third argument however it is written', () => {
    const tree = ts.createSourceFile(
      'x.ts',
      'createTrackedClaudeProcessSpawner(\n  sink, // a comment, with a comma\n  owner,\n  (o) => remote(o, sink),\n);',
      ts.ScriptTarget.Latest,
      true,
    );
    const call = (tree.statements[0] as ts.ExpressionStatement).expression as ts.CallExpression;
    expect(call.arguments.length).toBe(3);
  });

  // RN-7 (#1538) — the git checkout reader both sides run (a main card's checkouts on this host, a node card's on its
  // node) sits in the package beside the wire, not in it: these modules load Node built-ins and each other only (pinned
  // below), so the code changes of a main card load nothing of the wire.
  const CHECKOUT_READER = [
    'checkout-changes',
    'checkout-dirs',
    'checkout-types',
    'git-diff-parse',
    'git-runner',
    'line-diff',
    'path-witness',
  ];
  const READER_SPECIFIER = new RegExp(`['"]@soma/remote-node/(?:${CHECKOUT_READER.join('|')})['"]`, 'g');

  it('no production module outside the remote code loads it', () => {
    const offenders = productionFiles.filter((file) => {
      if (file.startsWith('src/agent-runtime/remote/') || file.startsWith('packages/remote-node/')) return false;
      // The node agent (#1528) is the wire's other end: it runs on the user's machine, and nothing of the main side
      // loads it (packages/soma-agent/src/__tests__/boundary.test.ts).
      if (file.startsWith('packages/soma-agent/')) return false;
      // The main side's node registry, hub and routes (#1529): loaded only when the registration switch is on — the
      // next test pins that nothing loads them any other way.
      if (file.startsWith('src/remote-node/')) return false;
      const source = fs.readFileSync(path.join(REPO_ROOT, file), 'utf8').replace(READER_SPECIFIER, "''");
      return /(?:from|import)\s+['"][^'"]*agent-runtime\/remote\b|(?:from|import)\s+['"]\.{1,2}\/remote\/|@soma\/remote-node|import\(\s*['"][^'"]*\/remote\//.test(
        source,
      );
    });
    expect(offenders).toEqual([]);
  });

  it('RN-7 — the checkout reader the main side loads is closed: Node built-ins and the reader’s own modules only', () => {
    const offenders: string[] = [];
    for (const name of CHECKOUT_READER) {
      const source = fs.readFileSync(path.join(REPO_ROOT, 'packages', 'remote-node', 'src', `${name}.ts`), 'utf8');
      for (const match of source.matchAll(/(?:\bfrom\s+|\bimport\s+|\bimport\(\s*|\brequire\(\s*)['"]([^'"]+)['"]/g)) {
        const specifier = match[1];
        if (specifier.startsWith('node:')) continue;
        if (CHECKOUT_READER.some((own) => specifier === `./${own}`)) continue;
        offenders.push(`${name} → ${specifier}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it('the main side of remote nodes (src/remote-node) is loaded only behind the switches (#1529, #1534)', () => {
    const loaders: string[] = [];
    const staticImports: string[] = [];
    for (const file of productionFiles) {
      if (file.startsWith('src/remote-node/')) continue;
      const source = fs.readFileSync(path.join(REPO_ROOT, file), 'utf8');
      // Relative specifiers only: `@soma/remote-node/…` is the shared wire package, covered by the test above.
      if (/from\s+['"]\.{1,2}\/[^'"]*remote-node\/|require\(\s*['"]\.{1,2}\/[^'"]*remote-node\//.test(source)) {
        staticImports.push(file);
      }
      if (/import\(\s*['"]\.{1,2}\/[^'"]*remote-node\//.test(source)) loaders.push(file);
    }
    expect(staticImports).toEqual([]);
    expect(loaders.sort()).toEqual([
      'src/conversation/web-server.ts',
      // #1535 — the daemon installs the user surfaces' node directory, with dispatch on.
      'src/index.ts',
      'src/remote-node-dispatch.ts',
      'src/remote-node-git-sweep.ts',
      'src/slack/commands/agent-install-handler.ts',
      'src/slack/commands/agent-place-handler.ts',
      // #1546 — `agent release` records in the audit ledger, with dispatch on.
      'src/slack/commands/agent-release-handler.ts',
    ]);
    // Each loader reads a switch before it loads anything (#1534: the dispatch gate and `agent place` read dispatch;
    // #1535: the daemon's boot reads it before it installs the user surfaces)…
    for (const file of loaders.filter((f) => f !== 'src/remote-node-git-sweep.ts')) {
      const source = fs.readFileSync(path.join(REPO_ROOT, file), 'utf8');
      expect(source, file).toMatch(/getRemoteNodesConfig\(\)|isNodeRegistrationOn\(\)|isNodeDispatchOn\(\)/);
    }
    // …but the start's git-token sweep, which must run whatever the switch says (review round 1 of #1549): it loads the
    // ledger's code only once a ledger is on disk — a host that never ran a node turn loads nothing.
    const sweep = fs.readFileSync(path.join(REPO_ROOT, 'src/remote-node-git-sweep.ts'), 'utf8');
    expect(sweep.indexOf('existsSync')).toBeGreaterThan(-1);
    expect(sweep.indexOf('existsSync')).toBeLessThan(sweep.indexOf("import('./remote-node/"));
  });
});
