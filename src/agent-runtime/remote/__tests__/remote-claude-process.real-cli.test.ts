/**
 * RN-1 gate (#1526): one turn of the real Claude Code CLI, run on a node, still goes round with the host.
 *
 * Everything here is real except the model: the Agent SDK's `query()` in this (host) process, the pinned Claude Code
 * CLI binary from node_modules, the tracked spawner and its registry, `RemoteClaudeProcess` on the main side, a
 * loopback WebSocket channel, and the node executor of `@soma/remote-node` that starts the CLI. The model is a local
 * Messages API stand-in (SSE) that answers from a script and fails the test on anything it was not written for.
 *
 *   (a) PreToolUse hook decided on the host — a denied Bash leaves no file behind
 *   (b) canUseTool asked on the host — an allowed Bash runs
 *   (c) an in-process (type 'sdk') MCP tool round-trips to its host handler
 *   (d) stop: stdin EOF → grace → kill in that order; exit delivered once; no CLI process left on the node
 *   (e) a second turn resumes the first one's conversation on the same node and folder
 *   plus: stderr always drained, multi-MB transfers in order (flow control), a missing node folder fails the turn,
 *   the registry sees the remote child, a lost or silent channel ends the turn and the node's CLI tree, and no main
 *   secret crosses the wire.
 *
 * A CLI or SDK bump re-runs this suite: it is the receipt that the protocol still works through the tunnel.
 */

import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { Transform } from 'node:stream';
import {
  createSdkMcpServer,
  type Options,
  query,
  type SDKMessage,
  type SpawnedProcess,
  tool,
} from '@anthropic-ai/claude-agent-sdk';
import { isNodeConnectionLost } from '@soma/common/node-connection';
import { webSocketFrameChannel } from '@soma/remote-node';
import { descendantPids, isProcessAlive, processTable } from '@soma/remote-node/process-tree';
import { FORBIDDEN_WIRE_ENV_KEYS } from '@soma/remote-node/wire-env';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { z } from 'zod';
import { createTrackedClaudeProcessSpawner, getClaudeChildProcessRegistry } from '../../claude-child-process-registry';
import { CLI_ARGV_DELIVERY } from '../../claude-code/cli-delivery';
import {
  controlRoundTrips,
  decodedStreams,
  type LoopbackNode,
  type RecordedFrame,
  startLoopbackNode,
  tapChannel,
} from '../__fixtures__/loopback-node';
import {
  contentText,
  lastToolResults,
  type MockMessagesApi,
  type MockReply,
  startMockMessagesApi,
} from '../__fixtures__/mock-messages-api';
import { createRemoteProcessFactory } from '../remote-claude-process';

const nodeRequire = createRequire(__filename);
const SDK_DIR = path.dirname(nodeRequire.resolve('@anthropic-ai/claude-agent-sdk'));
/** The CLI version the SDK pins (its manifest), which the node is asked for by name. */
const PINNED_CLI_VERSION: string = JSON.parse(fs.readFileSync(path.join(SDK_DIR, 'manifest.json'), 'utf8')).version;
const PLATFORM_BINARIES: Record<string, () => string> = {
  'darwin-arm64': () => nodeRequire.resolve('@anthropic-ai/claude-agent-sdk-darwin-arm64/claude'),
  'darwin-x64': () => nodeRequire.resolve('@anthropic-ai/claude-agent-sdk-darwin-x64/claude'),
  'linux-x64': () => nodeRequire.resolve('@anthropic-ai/claude-agent-sdk-linux-x64/claude'),
  'linux-arm64': () => nodeRequire.resolve('@anthropic-ai/claude-agent-sdk-linux-arm64/claude'),
};
/** The node's own copy of the CLI. Missing = this gate cannot run here, which is a failure, never a skip. */
function nodeCliBinary(): string {
  const resolve = PLATFORM_BINARIES[`${process.platform}-${process.arch}`];
  if (!resolve) throw new Error(`no pinned Claude Code binary for ${process.platform}-${process.arch}`);
  return resolve();
}

const MODEL = 'claude-sonnet-4-5';
const NODE_API_KEY = 'sk-node-own-key-1526';
/** What the main side's env holds and must never put on the wire. Each value is unique so a frame scan finds it. */
const MAIN_SECRETS: Record<string, string> = {
  CLAUDE_CODE_OAUTH_TOKEN: 'main-oauth-SECRET-01',
  ANTHROPIC_API_KEY: 'main-api-key-SECRET-02',
  ANTHROPIC_AUTH_TOKEN: 'main-auth-SECRET-03',
  ANTHROPIC_BASE_URL: 'http://127.0.0.1:9/main-llm-SECRET-04',
  GITHUB_TOKEN: 'main-github-SECRET-05',
  GH_TOKEN: 'main-gh-SECRET-06',
  GH_CONFIG_DIR: '/main/gh-config-SECRET-07',
  HOME: '/main/home-SECRET-08',
  DATA_DIR: '/main/data-SECRET-09',
  SOMA_CONFIG_DIR: '/main/soma-config-SECRET-10',
  SOMA_SECRETS_DIR: '/main/secrets-SECRET-11',
  SOMA_ANY_OTHER_SETTING: 'main-soma-SECRET-12',
};
/** Non-secret session settings the main side sets for the CLI (build-stream-options); these do cross. */
const MAIN_SESSION_SETTINGS: Record<string, string> = {
  DISABLE_AUTO_COMPACT: '1',
  CLAUDE_CODE_BLOCKING_LIMIT_OVERRIDE: '977000',
  CLAUDE_CODE_STREAM_CLOSE_TIMEOUT: '310000',
};
/** Credentials a turn's options try to slip past the env allowlist (inside the CLI arguments). */
const SMUGGLED = { mcpEnv: 'ghp_main_SECRET_14_0123456789', header: 'Bearer main-SECRET-15-0123456789' } as const;
/** A path to the CLI that exists only on the main side: the node must not use what the main sends as a command. */
const MAIN_ONLY_CLI_PATH = '/main-only/bin/claude-SECRET-13';

let mock: MockMessagesApi;
let node: LoopbackNode;
let nodeRoot: string;
let nodeConfigDir: string;
/** The node's work root: the only place where it makes a missing working folder. */
let workRoot: string;
let mainConfigDir: string;
const mainFramesAll: RecordedFrame[] = [];

function text(value: string, chunk?: number): MockReply {
  return { blocks: [{ type: 'text', text: value }], stopReason: 'end_turn', textChunk: chunk };
}
function toolUse(id: string, name: string, input: unknown): MockReply {
  return { blocks: [{ type: 'tool_use', id, name, input }], stopReason: 'tool_use' };
}

async function waitFor<T>(probe: () => T | undefined | false, timeoutMs: number, what: string): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = probe();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out after ${timeoutMs}ms waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

function freshNodeFolder(): string {
  // The node's working folder. In a deployment the node agent makes it; here the node is this machine, and the main
  // side's code never creates it (a missing one fails the turn — see below). Inside the node's work root: since #1533
  // (carried #1545 b) the node takes no folder whose real path lies outside it, existing or not.
  return fs.mkdtempSync(path.join(workRoot, 'work-'));
}

interface ChildRecord {
  readonly child: SpawnedProcess;
  readonly exits: Array<[number | null, NodeJS.Signals | null]>;
  readonly errors: Error[];
}

interface TurnRun {
  readonly messages: SDKMessage[];
  readonly error?: Error;
  readonly children: ChildRecord[];
  readonly mainFrames: RecordedFrame[];
  readonly nodeFrames: RecordedFrame[];
  readonly stderr: string[];
  readonly nodeEventsFrom: number;
  /** The most stdout bytes buffered on the main side at once (sampled). */
  readonly maxStdoutBuffered: number;
}

interface TurnSetup {
  readonly prompt: string;
  readonly options: Partial<Options>;
  readonly sessionKey?: string;
  readonly deadAfterMs?: number;
  readonly nodeUrl?: string;
  readonly nodeToken?: string;
  readonly nodeFrames?: RecordedFrame[];
  /** Called for each SDK message; may drive the turn (abort, close, kill) once it reaches a point. */
  readonly onMessage?: (message: SDKMessage, turn: { close(): void }) => void | Promise<void>;
  /**
   * Put a slow reader (16 KB buffer, a timer per chunk) between the remote child's stdout and the SDK: a host slower
   * than its node, so stdout flow control has to act. The SDK otherwise reads as fast as frames arrive.
   */
  readonly slowReader?: boolean;
}

/** The SDK's view of `child` with its stdout read through a slow, bounded stage (see `TurnSetup.slowReader`). */
function behindSlowReader(child: SpawnedProcess): SpawnedProcess {
  const slow = new Transform({
    highWaterMark: 16 * 1024,
    transform(chunk, _encoding, callback) {
      setTimeout(() => callback(null, chunk), 2);
    },
  });
  child.stdout.pipe(slow);
  return {
    stdin: child.stdin,
    stdout: slow,
    get killed() {
      return child.killed;
    },
    get exitCode() {
      return child.exitCode;
    },
    get signalCode() {
      return child.signalCode;
    },
    kill: (signal: NodeJS.Signals) => child.kill(signal),
    // biome-ignore lint/suspicious/noExplicitAny: forwards the SDK's overloaded 'exit' / 'error' listeners unchanged.
    on: (event: any, listener: any) => child.on(event, listener),
    // biome-ignore lint/suspicious/noExplicitAny: as above.
    once: (event: any, listener: any) => child.once(event, listener),
    // biome-ignore lint/suspicious/noExplicitAny: as above.
    off: (event: any, listener: any) => child.off(event, listener),
  };
}

async function runTurn(setup: TurnSetup): Promise<TurnRun> {
  const nodeFrames = setup.nodeFrames ?? node.frames;
  const nodeFramesFrom = nodeFrames.length;
  const nodeEventsFrom = node.events.length;
  const mainFrames: RecordedFrame[] = [];
  const children: ChildRecord[] = [];
  const stderr: string[] = [];
  const factory = createRemoteProcessFactory({
    cliVersion: PINNED_CLI_VERSION,
    openChannel: () =>
      tapChannel(
        webSocketFrameChannel(
          new WebSocket(setup.nodeUrl ?? node.url, {
            headers: { authorization: `Bearer ${setup.nodeToken ?? node.token}` },
          }),
          { deadAfterMs: setup.deadAfterMs },
        ),
        mainFrames,
      ),
  });
  const spawner = createTrackedClaudeProcessSpawner(
    (data) => stderr.push(data),
    { sessionKey: setup.sessionKey ?? `rn1:${randomUUID()}` },
    factory,
  );
  const options: Options = {
    // As every production query (SDK 0.3.354): the MCP servers and settings on argv, where the wire guard reads them.
    ...CLI_ARGV_DELIVERY,
    model: MODEL,
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      ...MAIN_SECRETS,
      CLAUDE_CONFIG_DIR: mainConfigDir,
      ...MAIN_SESSION_SETTINGS,
    },
    pathToClaudeCodeExecutable: MAIN_ONLY_CLI_PATH,
    settingSources: [],
    ...setup.options,
    spawnClaudeCodeProcess: (spawnOptions) => {
      const child = spawner(spawnOptions);
      const record: ChildRecord = { child, exits: [], errors: [] };
      child.on('exit', (code, signal) => record.exits.push([code, signal]));
      child.on('error', (error) => record.errors.push(error));
      children.push(record);
      return setup.slowReader ? behindSlowReader(child) : child;
    },
  };
  let maxStdoutBuffered = 0;
  const sampler = setInterval(() => {
    for (const record of children) maxStdoutBuffered = Math.max(maxStdoutBuffered, record.child.stdout.readableLength);
  }, 5);
  const messages: SDKMessage[] = [];
  let error: Error | undefined;
  try {
    // Inside the try: a spawn hook that throws (a refused spawn) makes query() itself throw.
    const q = query({ prompt: setup.prompt, options });
    for await (const message of q) {
      messages.push(message);
      await setup.onMessage?.(message, { close: () => q.close() });
    }
  } catch (caught) {
    error = caught as Error;
  }
  // Every child must report its end (once) before the run is judged.
  await waitFor(() => children.every((record) => record.exits.length > 0), 15_000, 'the remote child to exit');
  await new Promise((resolve) => setTimeout(resolve, 150)); // a duplicate 'exit' would land here
  clearInterval(sampler);
  mainFramesAll.push(...mainFrames);
  return {
    messages,
    error,
    children,
    mainFrames,
    nodeFrames: nodeFrames.slice(nodeFramesFrom),
    stderr,
    nodeEventsFrom,
    maxStdoutBuffered,
  };
}

/**
 * The gate `ClaudeHandler` runs before a turn's query starts (`awaitPreviousRunEnd`, claude-handler.ts): the session's
 * previous CLI must be gone — waited for, then killed and waited for once more; otherwise the turn fails and no CLI
 * is spawned. Bounds are the test's.
 */
async function nextTurnMayStart(sessionKey: string, waitMs: number, killWaitMs: number): Promise<boolean> {
  const registry = getClaudeChildProcessRegistry();
  if (!registry.hasLiveChildFor(sessionKey)) return true;
  if (await registry.waitForSessionExit(sessionKey, waitMs)) return true;
  registry.killSession(sessionKey, 'SIGKILL');
  return registry.waitForSessionExit(sessionKey, killWaitMs);
}

function resultOf(run: TurnRun): Extract<SDKMessage, { type: 'result' }> | undefined {
  return run.messages.find((m): m is Extract<SDKMessage, { type: 'result' }> => m.type === 'result');
}

function spawnedPids(run: TurnRun, events = node.events): number[] {
  return events.slice(run.nodeEventsFrom).flatMap((event) => (event.type === 'spawned' ? [event.pid] : []));
}

/** A process under the node's CLI whose command line contains `needle`. */
function nodeDescendantRunning(needle: string): number | undefined {
  const table = processTable();
  const roots = node.events.flatMap((event) => (event.type === 'spawned' ? [event.pid] : []));
  for (const root of roots) {
    if (!isProcessAlive(root)) continue;
    for (const pid of descendantPids(root, table)) {
      if (table.find((row) => row.pid === pid)?.command.includes(needle)) return pid;
    }
  }
  return undefined;
}

function framesOfType<T extends RecordedFrame['frame']['type']>(frames: readonly RecordedFrame[], type: T) {
  return frames.filter((record) => record.frame.type === type);
}

function logRoundTrips(label: string, frames: readonly RecordedFrame[]): Array<{ subtype: string; ms: number }> {
  const trips = controlRoundTrips(frames);
  for (const trip of trips) console.log(`[rn1-receipt] ${label}: ${trip.subtype} round trip ${trip.ms.toFixed(1)} ms`);
  return trips;
}

beforeAll(async () => {
  nodeRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rn1-node-')));
  nodeConfigDir = path.join(nodeRoot, 'claude-config');
  fs.mkdirSync(nodeConfigDir);
  fs.mkdirSync(path.join(nodeRoot, 'home'));
  workRoot = path.join(nodeRoot, 'work-root');
  fs.mkdirSync(workRoot);
  mainConfigDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rn1-main-config-'));
  mock = await startMockMessagesApi();
  const binary = nodeCliBinary();
  expect(execFileSync(binary, ['--version'], { encoding: 'utf8' })).toContain(PINNED_CLI_VERSION);
  node = await startLoopbackNode({
    // The node's own configuration: its LLM endpoint and key (here the mock), its config dir, its home.
    baseEnv: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: path.join(nodeRoot, 'home'),
      CLAUDE_CONFIG_DIR: nodeConfigDir,
      ANTHROPIC_BASE_URL: mock.url,
      ANTHROPIC_API_KEY: NODE_API_KEY,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      DISABLE_TELEMETRY: '1',
      DISABLE_AUTOUPDATER: '1',
      DISABLE_ERROR_REPORTING: '1',
    },
    resolveCli: (version) => (version === PINNED_CLI_VERSION ? binary : undefined),
    killGraceMs: 1_000,
    workRoot,
  });
  console.log(
    `[rn1-receipt] real CLI ${PINNED_CLI_VERSION} at ${path.relative(process.cwd(), binary)}, node ${process.version}`,
  );
}, 60_000);

afterEach(() => {
  expect(mock.unexpected, 'the mock Messages API got a request it was not scripted for').toEqual([]);
  mock.unexpected.length = 0;
});

afterAll(async () => {
  getClaudeChildProcessRegistry().resetForTests();
  await node?.close();
  await mock?.close();
});

describe('remote Claude Code CLI over a loopback node (RN-1 gate, real CLI)', () => {
  it('(a) a PreToolUse hook decides on the host: deny leaves no side effect, allow runs', async () => {
    const cwd = freshNodeFolder();
    const denied = path.join(cwd, 'denied.txt');
    const allowed = path.join(cwd, 'allowed.txt');
    mock.setScript(({ body }) => {
      const results = lastToolResults(body);
      if (body.messages.length === 1) return toolUse('toolu_deny', 'Bash', { command: `touch ${denied}` });
      if (results[0]?.toolUseId === 'toolu_deny')
        return toolUse('toolu_allow', 'Bash', { command: `touch ${allowed}` });
      if (results[0]?.toolUseId === 'toolu_allow') return text('done');
      return undefined;
    });
    const decisions: Array<{ command: string; pid: number }> = [];
    const run = await runTurn({
      prompt: 'touch the two files',
      options: {
        cwd,
        permissionMode: 'bypassPermissions',
        allowDangerouslySkipPermissions: true,
        hooks: {
          PreToolUse: [
            {
              matcher: 'Bash',
              hooks: [
                async (input) => {
                  const command = String((input as { tool_input?: { command?: unknown } }).tool_input?.command);
                  decisions.push({ command, pid: process.pid });
                  const deny = command.includes('denied.txt');
                  return {
                    hookSpecificOutput: {
                      hookEventName: 'PreToolUse',
                      permissionDecision: deny ? 'deny' : 'allow',
                      permissionDecisionReason: deny ? 'host policy says no (rn1)' : 'host policy says yes (rn1)',
                    },
                  };
                },
              ],
            },
          ],
        },
      },
    });

    expect(run.error).toBeUndefined();
    expect(resultOf(run)?.subtype).toBe('success');
    expect(decisions.map((d) => d.command)).toEqual([`touch ${denied}`, `touch ${allowed}`]);
    // The callback ran in this (host) process; the CLI ran on the node under its own pid.
    expect(decisions.every((d) => d.pid === process.pid)).toBe(true);
    expect(spawnedPids(run)).toHaveLength(1);
    expect(spawnedPids(run)[0]).not.toBe(process.pid);
    expect(fs.existsSync(denied)).toBe(false);
    expect(fs.existsSync(allowed)).toBe(true);
    const denyResult = mock.requests.flatMap((r) => lastToolResults(r.body)).find((r) => r.toolUseId === 'toolu_deny');
    expect(denyResult?.text).toContain('host policy says no (rn1)');
    // A normal end: exit delivered once, with the CLI's own status, and the node's CLI is gone.
    expect(run.children).toHaveLength(1);
    expect(run.children[0].exits).toEqual([[0, null]]);
    expect(run.children[0].errors).toEqual([]);
    expect(framesOfType(run.nodeFrames, 'exit')).toHaveLength(1);
    expect(isProcessAlive(spawnedPids(run)[0])).toBe(false);
    const trips = logRoundTrips('(a) hook', run.nodeFrames).filter((t) => t.subtype === 'hook_callback');
    expect(trips.length).toBeGreaterThanOrEqual(2);
  }, 90_000);

  // Dispatcher addendum 2: the tunnel can enforce a host refusal of every native file-writing tool. The production
  // policy for node turns is RN-4a's; this proves the hook decision reaches the node and nothing is written there.
  it('(a) the host hook refuses Write, Edit and NotebookEdit on the node: none of them changes a file', async () => {
    const cwd = freshNodeFolder();
    const created = path.join(cwd, 'written-by-write.txt');
    const target = path.join(cwd, 'target.txt');
    const notebook = path.join(cwd, 'notes.ipynb');
    const targetText = 'original line\n';
    const notebookText = `${JSON.stringify(
      {
        cells: [
          { cell_type: 'code', id: 'c1', metadata: {}, source: ['print(1)'], outputs: [], execution_count: null },
        ],
        metadata: {},
        nbformat: 4,
        nbformat_minor: 5,
      },
      null,
      1,
    )}\n`;
    fs.writeFileSync(target, targetText);
    fs.writeFileSync(notebook, notebookText);
    const steps: Array<[string, string, unknown]> = [
      ['toolu_read_target', 'Read', { file_path: target }],
      ['toolu_write', 'Write', { file_path: created, content: 'must not exist\n' }],
      ['toolu_edit', 'Edit', { file_path: target, old_string: 'original line', new_string: 'edited line' }],
      ['toolu_read_notebook', 'Read', { file_path: notebook }],
      ['toolu_notebook', 'NotebookEdit', { notebook_path: notebook, cell_id: 'c1', new_source: 'print(2)' }],
    ];
    const results = new Map<string, { isError: boolean; text: string }>();
    mock.setScript(({ body }) => {
      const last = lastToolResults(body)[0];
      if (body.messages.length === 1) return toolUse(...steps[0]);
      if (!last) return undefined;
      results.set(last.toolUseId, { isError: last.isError, text: last.text });
      const index = steps.findIndex(([id]) => id === last.toolUseId);
      if (index === -1) return undefined;
      return index + 1 < steps.length ? toolUse(...steps[index + 1]) : text('done');
    });
    const refused: string[] = [];
    const run = await runTurn({
      prompt: 'change the files',
      options: {
        cwd,
        // Everything is allowed but for the host's hook: the refusal is the only thing between the CLI and the files.
        permissionMode: 'bypassPermissions',
        allowDangerouslySkipPermissions: true,
        hooks: {
          PreToolUse: [
            {
              matcher: 'Write|Edit|NotebookEdit',
              hooks: [
                async (input) => {
                  refused.push(String((input as { tool_name?: unknown }).tool_name));
                  return {
                    hookSpecificOutput: {
                      hookEventName: 'PreToolUse',
                      permissionDecision: 'deny',
                      permissionDecisionReason: 'node turns may not write files (rn1)',
                    },
                  };
                },
              ],
            },
          ],
        },
      },
    });

    expect(run.error).toBeUndefined();
    expect(resultOf(run)?.subtype).toBe('success');
    expect(refused).toEqual(['Write', 'Edit', 'NotebookEdit']);
    for (const id of ['toolu_write', 'toolu_edit', 'toolu_notebook']) {
      expect(results.get(id)?.text, id).toContain('node turns may not write files (rn1)');
    }
    // The reads went through (the tunnel is not just refusing everything).
    expect(results.get('toolu_read_target')?.text).toContain('original line');
    expect(fs.existsSync(created)).toBe(false);
    expect(fs.readFileSync(target, 'utf8')).toBe(targetText);
    expect(fs.readFileSync(notebook, 'utf8')).toBe(notebookText);
    expect(run.children[0].exits).toEqual([[0, null]]);
    const trips = logRoundTrips('(a) write tools', run.nodeFrames).filter((t) => t.subtype === 'hook_callback');
    expect(trips).toHaveLength(3);
  }, 90_000);

  it('(b) canUseTool is asked on the host and its allow runs the tool, its deny does not', async () => {
    const cwd = freshNodeFolder();
    const allowedFile = path.join(cwd, 'can-use-allowed.txt');
    const deniedFile = path.join(cwd, 'can-use-denied.txt');
    mock.setScript(({ body }) => {
      const results = lastToolResults(body);
      if (body.messages.length === 1) return toolUse('toolu_ok', 'Bash', { command: `touch ${allowedFile}` });
      if (results[0]?.toolUseId === 'toolu_ok') return toolUse('toolu_no', 'Bash', { command: `touch ${deniedFile}` });
      if (results[0]?.toolUseId === 'toolu_no') return text('done');
      return undefined;
    });
    const asked: Array<{ name: string; command: unknown }> = [];
    const run = await runTurn({
      prompt: 'touch the files',
      options: {
        cwd,
        permissionMode: 'default',
        canUseTool: async (name, input) => {
          asked.push({ name, command: input.command });
          return String(input.command).includes('denied')
            ? { behavior: 'deny', message: 'host canUseTool denies (rn1)' }
            : { behavior: 'allow', updatedInput: input };
        },
      },
    });

    expect(run.error).toBeUndefined();
    expect(asked).toEqual([
      { name: 'Bash', command: `touch ${allowedFile}` },
      { name: 'Bash', command: `touch ${deniedFile}` },
    ]);
    expect(fs.existsSync(allowedFile)).toBe(true);
    expect(fs.existsSync(deniedFile)).toBe(false);
    expect(run.children[0].exits).toEqual([[0, null]]);
    const trips = logRoundTrips('(b) canUseTool', run.nodeFrames).filter((t) => t.subtype === 'can_use_tool');
    expect(trips).toHaveLength(2);
  }, 90_000);

  it('(c) an in-process SDK MCP tool call round-trips to its host handler', async () => {
    const cwd = freshNodeFolder();
    const calls: string[] = [];
    const host = createSdkMcpServer({
      name: 'host',
      version: '1.0.0',
      tools: [
        tool('echo', 'Echo text back from the host', { text: z.string() }, async ({ text: value }) => {
          calls.push(value);
          return { content: [{ type: 'text', text: `host-echo:${value}:pid-${process.pid}` }] };
        }),
      ],
    });
    mock.setScript(({ body }) => {
      const results = lastToolResults(body);
      if (body.messages.length === 1) return toolUse('toolu_mcp', 'mcp__host__echo', { text: 'ping-1526' });
      if (results[0]?.toolUseId === 'toolu_mcp' && results[0].text.includes(`host-echo:ping-1526:pid-${process.pid}`)) {
        return text('done');
      }
      return undefined;
    });
    const run = await runTurn({
      prompt: 'call the host tool',
      options: {
        cwd,
        mcpServers: { host },
        permissionMode: 'bypassPermissions',
        allowDangerouslySkipPermissions: true,
      },
    });

    expect(run.error).toBeUndefined();
    expect(resultOf(run)?.subtype).toBe('success');
    expect(calls).toEqual(['ping-1526']);
    expect(run.children[0].exits).toEqual([[0, null]]);
    const trips = logRoundTrips('(c) sdk mcp', run.nodeFrames).filter((t) => t.subtype === 'mcp_message');
    expect(trips.length).toBeGreaterThanOrEqual(1);
  }, 90_000);

  it.each([
    'abort',
    'close',
  ] as const)('(d) stopping a turn mid-tool (%s): stdin EOF, then the grace, then the kill — exit once, no CLI left on the node', async (how) => {
    const cwd = freshNodeFolder();
    const marker = `sleep 37.${how === 'abort' ? 1 : 2}`;
    mock.setScript(({ body }) => {
      if (body.messages.length === 1)
        return toolUse('toolu_sleep', 'Bash', { command: `echo start; ${marker}; echo end` });
      if (lastToolResults(body).length > 0) return text('stopped');
      return undefined;
    });
    const abortController = new AbortController();
    let toolPid: number | undefined;
    let stoppedAt = 0;
    const run = await runTurn({
      prompt: 'sleep',
      options: { cwd, abortController, permissionMode: 'bypassPermissions', allowDangerouslySkipPermissions: true },
      onMessage: async (message, turn) => {
        if (message.type !== 'assistant' || stoppedAt) return;
        toolPid = await waitFor(() => nodeDescendantRunning(marker), 15_000, 'the Bash tool to run on the node');
        stoppedAt = performance.now();
        if (how === 'abort') abortController.abort();
        else turn.close();
      },
    });

    expect(stoppedAt).toBeGreaterThan(0);
    if (how === 'abort') expect(run.error?.message).toMatch(/abort/i);
    const out = run.mainFrames.filter((r) => r.dir === 'out');
    const stdinEnd = out.findIndex((r) => r.frame.type === 'stdin-end');
    const firstKill = out.findIndex((r) => r.frame.type === 'kill');
    expect(stdinEnd).toBeGreaterThanOrEqual(0);
    expect(firstKill).toBeGreaterThan(stdinEnd);
    expect(out[firstKill].frame).toEqual({ type: 'kill', signal: 'SIGTERM' });
    // The SDK's graceful window (stdin EOF → ~2 s → SIGTERM) survives the tunnel.
    const graceMs = out[firstKill].at - out[stdinEnd].at;
    console.log(`[rn1-receipt] (d ${how}) stdin EOF → kill ${graceMs.toFixed(0)} ms`);
    expect(graceMs).toBeGreaterThanOrEqual(1_500);
    expect(run.children).toHaveLength(1);
    expect(run.children[0].exits).toHaveLength(1);
    expect(framesOfType(run.nodeFrames, 'exit')).toHaveLength(1);
    const cliPid = spawnedPids(run)[0];
    await waitFor(
      () => !isProcessAlive(cliPid) && toolPid !== undefined && !isProcessAlive(toolPid),
      5_000,
      'no CLI process left',
    );
  }, 90_000);

  it('(d) a forced kill through the registry: the remote child is tracked by session, waited on, and killed', async () => {
    const cwd = freshNodeFolder();
    const sessionKey = `rn1:registry:${randomUUID()}`;
    const marker = 'sleep 37.3';
    mock.setScript(({ body }) => {
      if (body.messages.length === 1)
        return toolUse('toolu_sleep', 'Bash', { command: `echo start; ${marker}; echo end` });
      return undefined;
    });
    const registry = getClaudeChildProcessRegistry();
    let toolPid: number | undefined;
    const observed: Record<string, unknown> = {};
    const run = await runTurn({
      prompt: 'sleep',
      sessionKey,
      options: { cwd, permissionMode: 'bypassPermissions', allowDangerouslySkipPermissions: true },
      onMessage: async (message) => {
        if (message.type !== 'assistant' || toolPid) return;
        toolPid = await waitFor(() => nodeDescendantRunning(marker), 15_000, 'the Bash tool to run on the node');
        observed.live = registry.hasLiveChildFor(sessionKey);
        // The process monitor's view (local pids) never lists a remote child.
        observed.inRoots = registry.roots().some((root) => root.sessionKey === sessionKey);
        // The next turn's cleanup waits on it: still running, so a short wait says no.
        observed.shortWait = await registry.waitForSessionExit(sessionKey, 300);
        observed.killed = registry.killSession(sessionKey, 'SIGKILL');
        observed.waitAfterKill = await registry.waitForSessionExit(sessionKey, 10_000);
        observed.liveAfter = registry.hasLiveChildFor(sessionKey);
      },
    });

    expect(observed).toEqual({
      live: true,
      inRoots: false,
      shortWait: false,
      killed: 1,
      waitAfterKill: true,
      liveAfter: false,
    });
    expect(run.error).toBeDefined();
    expect(run.mainFrames.filter((r) => r.dir === 'out' && r.frame.type === 'kill').map((r) => r.frame)).toContainEqual(
      {
        type: 'kill',
        signal: 'SIGKILL',
      },
    );
    expect(run.children[0].exits).toEqual([[null, 'SIGKILL']]);
    expect(run.children[0].child.signalCode).toBe('SIGKILL');
    expect(run.children[0].child.killed).toBe(true);
    const cliPid = spawnedPids(run)[0];
    await waitFor(
      () => !isProcessAlive(cliPid) && toolPid !== undefined && !isProcessAlive(toolPid),
      5_000,
      'no CLI process left',
    );
  }, 90_000);

  it('(e) a second turn resumes the first turn’s conversation on the same node and folder', async () => {
    const cwd = freshNodeFolder();
    const word = `PINEAPPLE-${randomUUID().slice(0, 8)}`;
    let secondTurnSaw: string | undefined;
    mock.setScript(({ body }) => {
      const all = body.messages.map((m: { content: unknown }) => contentText(m.content)).join('\n');
      if (body.messages.length === 1 && all.includes(`remember ${word}`)) return text('noted');
      if (all.includes('what was the word?')) {
        secondTurnSaw = all;
        return all.includes(`remember ${word}`) ? text(word) : text('I do not know');
      }
      return undefined;
    });
    const first = await runTurn({ prompt: `remember ${word}`, options: { cwd } });
    expect(first.error).toBeUndefined();
    const sessionId = resultOf(first)?.session_id;
    expect(sessionId).toBeTruthy();

    const second = await runTurn({ prompt: 'what was the word?', options: { cwd, resume: sessionId } });
    expect(second.error).toBeUndefined();
    expect(secondTurnSaw).toContain(`remember ${word}`);
    const answer = resultOf(second);
    expect(answer?.subtype === 'success' ? answer.result : answer?.subtype).toBe(word);
    // Both turns' CLIs ran in the same node folder, and the transcript lives in the node's config dir only.
    const spawns = node.frames.filter((r) => r.dir === 'in' && r.frame.type === 'spawn').slice(-2);
    expect(spawns.map((r) => (r.frame as { cwd: string }).cwd)).toEqual([cwd, cwd]);
    const transcripts = execFileSync('find', [nodeConfigDir, '-name', `${sessionId}.jsonl`], {
      encoding: 'utf8',
    }).trim();
    expect(transcripts).not.toBe('');
    expect(fs.readdirSync(mainConfigDir)).toEqual([]);
  }, 90_000);

  it('moves multi-MB data both ways in order (flow control) while stderr keeps draining', async () => {
    const cwd = freshNodeFolder();
    // host → CLI: a 5 MB tool result over stdin; CLI → host: a 5 MB answer over stdout.
    const toolOutput = Array.from({ length: 500_000 }, (_, i) => `${String(i).padStart(9, '0')}\n`).join('');
    const answer = Array.from({ length: 250_000 }, (_, i) => `A${String(i).padStart(18, '0')}\n`).join('');
    expect(toolOutput.length).toBe(5_000_000);
    expect(answer.length).toBe(5_000_000);
    let toolResultText = '';
    const host = createSdkMcpServer({
      name: 'host',
      version: '1.0.0',
      tools: [
        tool('big', 'Return a large output', {}, async () => ({ content: [{ type: 'text', text: toolOutput }] })),
      ],
    });
    mock.setScript(({ body }) => {
      const results = lastToolResults(body);
      if (body.messages.length === 1) return toolUse('toolu_big', 'mcp__host__big', {});
      if (results[0]?.toolUseId === 'toolu_big') {
        toolResultText = results[0].text;
        return text(answer, 64 * 1024);
      }
      return undefined;
    });
    const run = await runTurn({
      prompt: 'big',
      slowReader: true,
      options: {
        cwd,
        mcpServers: { host },
        permissionMode: 'bypassPermissions',
        allowDangerouslySkipPermissions: true,
        // The CLI's debug log on stderr: the channel must keep draining it while stdout is held back.
        extraArgs: { 'debug-to-stderr': null },
      },
    });

    expect(run.error).toBeUndefined();
    const answered = run.messages
      .filter((m): m is Extract<SDKMessage, { type: 'assistant' }> => m.type === 'assistant')
      .flatMap((m) => m.message.content as Array<{ type: string; text?: string }>)
      .filter((block) => block.type === 'text')
      .map((block) => block.text ?? '')
      .join('');
    expect(answered.length).toBe(answer.length);
    expect(createHash('sha256').update(answered).digest('hex')).toBe(createHash('sha256').update(answer).digest('hex'));
    // The CLI got the whole 5 MB result (it reports its size and saves it on the node).
    expect(toolResultText).toMatch(/5,000,000 characters/);
    // Byte for byte: the CLI saved what it received on the node; that file must be the host's 5 MB exactly.
    const saved = toolResultText.match(/saved to (\S+?)[.,]?(?:\s|$)/)?.[1];
    expect(saved, 'the CLI reports where it saved the large result').toBeTruthy();
    expect(fs.existsSync(saved as string)).toBe(true);
    expect(
      createHash('sha256')
        .update(fs.readFileSync(saved as string, 'utf8'))
        .digest('hex'),
    ).toBe(createHash('sha256').update(toolOutput).digest('hex'));
    const stdinBytes = framesOfType(run.nodeFrames, 'stdin').reduce(
      (sum, r) => sum + Buffer.from((r.frame as { data: string }).data, 'base64').length,
      0,
    );
    expect(stdinBytes).toBeGreaterThan(5_000_000);
    const flows = run.mainFrames
      .filter((r) => r.dir === 'out' && r.frame.type === 'flow')
      .map((r) => (r.frame as { state: string }).state);
    const stdoutBytes = framesOfType(run.nodeFrames, 'stdout').reduce(
      (sum, r) => sum + Buffer.from((r.frame as { data: string }).data, 'base64').length,
      0,
    );
    console.log(
      `[rn1-receipt] 5 MB each way behind a slow reader: stdout ${stdoutBytes} bytes, flow pause ` +
        `${flows.filter((s) => s === 'pause').length}×, most stdout buffered on the main side ${run.maxStdoutBuffered} bytes ` +
        `(in flight before a pause lands), stderr ${run.stderr.join('').length} bytes`,
    );
    expect(flows).toContain('pause');
    expect(flows).toContain('resume');
    // The node honours a pause: between a pause and the next resume (as the node received them) it reads no more of
    // the CLI's stdout. Only the bounded rest of the pipe may cross a pause, once the CLI has exited.
    let paused = false;
    let sentWhilePaused = 0;
    for (const record of run.nodeFrames) {
      if (record.dir === 'in' && record.frame.type === 'flow') paused = record.frame.state === 'pause';
      if (record.dir === 'out' && record.frame.type === 'stdout' && paused) {
        sentWhilePaused += Buffer.from(record.frame.data, 'base64').length;
      }
    }
    expect(sentWhilePaused).toBeLessThanOrEqual(256 * 1024);
    expect(run.stderr.join('').length).toBeGreaterThan(0);
    expect(run.children[0].exits).toEqual([[0, null]]);
  }, 120_000);

  // The whole spawn frame is checked before it crosses (dispatcher addendum): a credential the env allowlist kept home
  // must not ride along in the CLI arguments (an MCP server's env or headers inside --mcp-config) or under another name.
  it.each([
    [
      'an MCP server env in --mcp-config',
      {
        mcpServers: {
          github: {
            type: 'stdio' as const,
            command: 'node',
            args: ['-e', '0'],
            env: { GITHUB_PERSONAL_ACCESS_TOKEN: SMUGGLED.mcpEnv },
          },
        },
      },
      /--mcp-config mcpServers\.github\.env\.GITHUB_PERSONAL_ACCESS_TOKEN/,
    ],
    [
      'an MCP server header in --mcp-config',
      {
        mcpServers: {
          web: { type: 'http' as const, url: 'http://127.0.0.1:9/mcp', headers: { Authorization: SMUGGLED.header } },
        },
      },
      /--mcp-config mcpServers\.web\.headers\.Authorization/,
    ],
    [
      'a main credential value under an allowlisted env key',
      {
        env: {
          PATH: process.env.PATH ?? '/usr/bin:/bin',
          ...MAIN_SECRETS,
          CLAUDE_CODE_STREAM_CLOSE_TIMEOUT: MAIN_SECRETS.CLAUDE_CODE_OAUTH_TOKEN,
        },
      },
      /env\.CLAUDE_CODE_STREAM_CLOSE_TIMEOUT: a main-side credential value/,
    ],
  ] as const)(
    'a credential in %s: no frame is sent and the turn fails',
    async (_where, extra, finding) => {
      const cwd = freshNodeFolder();
      mock.setScript(() => text('must not be asked'));
      const nodeFramesBefore = node.frames.length;
      const nodeEventsBefore = node.events.length;
      const requestsBefore = mock.requests.length;
      const run = await runTurn({ prompt: 'hello', options: { cwd, ...extra } as Partial<Options> });

      expect(run.error?.message).toMatch(finding);
      expect(run.children).toEqual([]);
      expect(run.mainFrames).toEqual([]);
      expect(node.frames.length).toBe(nodeFramesBefore);
      expect(node.events.length).toBe(nodeEventsBefore);
      expect(mock.requests.length).toBe(requestsBefore);
      for (const value of Object.values(SMUGGLED)) expect(run.error?.message).not.toContain(value);
    },
    60_000,
  );

  it('an MCP server without a credential in --mcp-config crosses, and the turn runs', async () => {
    const cwd = freshNodeFolder();
    mock.setScript(({ body }) => (body.messages.length === 1 ? text('ran') : undefined));
    const run = await runTurn({
      prompt: 'hello',
      options: {
        cwd,
        mcpServers: { tools: { type: 'stdio', command: 'node', args: ['-e', '0'], env: { LOG_LEVEL: 'debug' } } },
      },
    });

    expect(run.error).toBeUndefined();
    expect(resultOf(run)?.subtype).toBe('success');
    const spawn = run.nodeFrames.find((r) => r.dir === 'in' && r.frame.type === 'spawn')?.frame;
    const args = spawn?.type === 'spawn' ? spawn.args : [];
    const config = args[args.indexOf('--mcp-config') + 1];
    expect(JSON.parse(config).mcpServers.tools.env).toEqual({ LOG_LEVEL: 'debug' });
    expect(run.children[0].exits).toEqual([[0, null]]);
  }, 60_000);

  it('a working folder missing on the node is made by the node, inside its work root, and the first turn runs there', async () => {
    const cwd = path.join(workRoot, `session-${randomUUID()}`);
    mock.setScript(({ body }) => (body.messages.length === 1 ? text('made') : undefined));
    expect(fs.existsSync(cwd)).toBe(false);
    const run = await runTurn({ prompt: 'hello', options: { cwd } });

    expect(run.error).toBeUndefined();
    expect(resultOf(run)?.subtype).toBe('success');
    expect(fs.statSync(cwd).isDirectory()).toBe(true);
    // The node made it (the main side's remote code has no file system access at all — a source check below).
    expect(node.events.slice(run.nodeEventsFrom).map((e) => e.type)).toEqual([
      'created-cwd',
      'spawned',
      'cleanup-starting',
      'exited',
    ]);
    expect(run.children[0].exits).toEqual([[0, null]]);
  }, 60_000);

  it('the loopback node refuses a connection without its token (or with a wrong one): no spawn', async () => {
    const before = node.events.length;
    for (const headers of [{}, { authorization: 'Bearer not-the-token' }]) {
      const socket = new WebSocket(node.url, { headers });
      const outcome = await new Promise<string>((resolve) => {
        socket.on('unexpected-response', (_req, res) => resolve(`http ${res.statusCode}`));
        socket.on('open', () => resolve('open'));
        socket.on('error', (error) => resolve(`error ${error.message}`));
      });
      expect(outcome).toMatch(/^(http 401|error)/);
      socket.terminate();
    }
    expect(node.events.length).toBe(before);
  });

  it('a missing working folder outside the node’s work root fails the turn with an error, and nobody makes it', async () => {
    const missing = path.join(nodeRoot, `no-such-folder-${randomUUID()}`);
    const before = mock.requests.length;
    const run = await runTurn({ prompt: 'hello', options: { cwd: missing } });

    expect(run.error).toBeDefined();
    expect(run.children[0].errors).toHaveLength(1);
    expect(run.children[0].errors[0].message).toMatch(/working directory/i);
    expect(run.children[0].exits).toHaveLength(1);
    expect(fs.existsSync(missing)).toBe(false);
    expect(mock.requests.length).toBe(before);
    expect(node.events.slice(run.nodeEventsFrom).map((e) => e.type)).toEqual(['refused']);
  }, 60_000);

  it('the main side’s remote code never touches the file system (it cannot make a node folder)', () => {
    for (const file of ['remote-claude-process.ts', 'wire-env.ts']) {
      const source = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
      expect(source, file).not.toMatch(/from\s+['"](node:)?fs(\/promises)?['"]|mkdir/);
    }
  });

  it('a lost channel ends the turn on the main side and the CLI tree on the node; the session stays held until the node confirms', async () => {
    const cwd = freshNodeFolder();
    const sessionKey = `rn1:lost:${randomUUID()}`;
    const marker = 'sleep 37.4';
    mock.setScript(({ body }) =>
      body.messages.length === 1
        ? toolUse('toolu_sleep', 'Bash', { command: `echo start; ${marker}; echo end` })
        : undefined,
    );
    let toolPid: number | undefined;
    let droppedAt = 0;
    let exitAt = 0;
    const run = await runTurn({
      prompt: 'sleep',
      sessionKey,
      options: { cwd, permissionMode: 'bypassPermissions', allowDangerouslySkipPermissions: true },
      onMessage: async (message) => {
        if (message.type !== 'assistant' || droppedAt) return;
        toolPid = await waitFor(() => nodeDescendantRunning(marker), 15_000, 'the Bash tool to run on the node');
        droppedAt = performance.now();
        node.dropConnections();
      },
    });
    exitAt = performance.now();

    expect(run.error).toBeDefined();
    expect(run.children[0].errors).toHaveLength(1);
    expect(isNodeConnectionLost(run.children[0].errors[0].message)).toBe(true);
    expect(isNodeConnectionLost(run.error?.message ?? '')).toBe(true); // still so once the SDK has wrapped it
    expect(run.children[0].exits).toHaveLength(1);
    expect(exitAt - droppedAt).toBeLessThan(5_000);
    // The node never confirmed the exit: the next turn of the session does not start while its CLI may still run.
    const spawnsBefore = node.events.filter((e) => e.type === 'spawned').length;
    expect(getClaudeChildProcessRegistry().hasLiveChildFor(sessionKey)).toBe(true);
    expect(await nextTurnMayStart(sessionKey, 300, 300)).toBe(false);
    expect(node.events.filter((e) => e.type === 'spawned').length).toBe(spawnsBefore);
    const cliPid = spawnedPids(run)[0];
    await waitFor(
      () => !isProcessAlive(cliPid) && toolPid !== undefined && !isProcessAlive(toolPid),
      6_000,
      'the node to end the CLI tree',
    );
    // Time does not release it: well after the node ended the tree, the session is still held.
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    expect(await nextTurnMayStart(sessionKey, 300, 300)).toBe(false);
    expect(node.events.filter((e) => e.type === 'spawned').length).toBe(spawnsBefore);
    // Only the node's confirmation does (RN-2 wires it; here the test plays the node's report for that turn).
    const turnId = (run.nodeFrames.find((r) => r.dir === 'in' && r.frame.type === 'spawn')?.frame as { turnId: string })
      .turnId;
    expect(getClaudeChildProcessRegistry().confirmRemoteExit(sessionKey, turnId)).toBe(true);
    expect(await nextTurnMayStart(sessionKey, 300, 300)).toBe(true);
    mock.setScript(({ body }) => (body.messages.length === 1 ? text('again') : undefined));
    const again = await runTurn({ prompt: 'again', sessionKey, options: { cwd } });
    expect(again.error).toBeUndefined();
    expect(node.events.filter((e) => e.type === 'spawned').length).toBe(spawnsBefore + 1);
  }, 90_000);

  it('a silent channel (no frame, no answer to pings) ends the turn within the configured bound, and the node ends its CLI', async () => {
    const silentFrames: RecordedFrame[] = [];
    const silent = await startLoopbackNode({
      baseEnv: {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        HOME: path.join(nodeRoot, 'home'),
        CLAUDE_CONFIG_DIR: nodeConfigDir,
        ANTHROPIC_BASE_URL: mock.url,
        ANTHROPIC_API_KEY: NODE_API_KEY,
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        DISABLE_TELEMETRY: '1',
        DISABLE_AUTOUPDATER: '1',
      },
      resolveCli: (version) => (version === PINNED_CLI_VERSION ? nodeCliBinary() : undefined),
      killGraceMs: 1_000,
      autoPong: false,
    });
    try {
      const cwd = freshNodeFolder();
      const marker = 'sleep 37.5';
      mock.setScript(({ body }) =>
        body.messages.length === 1
          ? toolUse('toolu_sleep', 'Bash', { command: `echo start; ${marker}; echo end` })
          : undefined,
      );
      const deadAfterMs = 3_000;
      let quietFrom = 0;
      let cliPid: number | undefined;
      let toolPid: number | undefined;
      const run = await runTurn({
        prompt: 'sleep',
        nodeUrl: silent.url,
        nodeToken: silent.token,
        nodeFrames: silentFrames,
        deadAfterMs,
        options: { cwd, permissionMode: 'bypassPermissions', allowDangerouslySkipPermissions: true },
        onMessage: async (message) => {
          if (message.type !== 'assistant' || quietFrom) return;
          cliPid = await waitFor(
            () => silent.events.find((e) => e.type === 'spawned')?.pid,
            5_000,
            'the silent node to spawn',
          );
          const table = () => processTable();
          toolPid = await waitFor(
            () =>
              descendantPids(cliPid as number, table()).find((pid) =>
                table()
                  .find((r) => r.pid === pid)
                  ?.command.includes(marker),
              ),
            15_000,
            'the Bash tool to run on the silent node',
          );
          quietFrom = performance.now();
          silent.freeze();
        },
      });
      const endedAt = performance.now();

      expect(run.error).toBeDefined();
      expect(isNodeConnectionLost(run.children[0].errors[0]?.message ?? '')).toBe(true);
      expect(run.children[0].exits).toHaveLength(1);
      console.log(
        `[rn1-receipt] silent channel ended the turn ${(endedAt - quietFrom).toFixed(0)} ms after the CLI went quiet (bound ${deadAfterMs} ms)`,
      );
      expect(endedAt - quietFrom).toBeLessThan(deadAfterMs + 2_500);
      await waitFor(
        () => cliPid !== undefined && !isProcessAlive(cliPid) && toolPid !== undefined && !isProcessAlive(toolPid),
        6_000,
        'the silent node to end its CLI tree',
      );
    } finally {
      await silent.close();
    }
  }, 90_000);

  it('the frame tap passes the channel’s send backlog through (bufferedAmount stays live)', () => {
    let queued = 5;
    const inner = {
      send: () => true,
      onFrame: () => undefined,
      onClose: () => undefined,
      close: () => undefined,
      isClosed: false,
      get bufferedAmount() {
        return queued;
      },
    };
    const tapped = tapChannel(inner, []);
    expect(tapped.bufferedAmount).toBe(5);
    queued = 7;
    expect(tapped.bufferedAmount).toBe(7);
  });

  it('the stream scan finds a value split across two data frames (the scan below can see what it looks for)', () => {
    const secret = MAIN_SECRETS.CLAUDE_CODE_OAUTH_TOKEN;
    const half = Math.floor(secret.length / 2);
    const frames: RecordedFrame[] = [secret.slice(0, half), secret.slice(half)].map((piece, index) => ({
      dir: 'out',
      frame: { type: 'stdout', data: Buffer.from(index === 0 ? `{"x":"${piece}` : `${piece}"}\n`).toString('base64') },
      raw: '',
      at: index,
      channel: -1,
    }));
    expect(frames.some((r) => JSON.stringify(r.frame).includes(secret))).toBe(false);
    expect(decodedStreams(frames).filter((stream) => stream.text.includes(secret))).toHaveLength(1);
  });

  it('no frame of any turn carried a main secret, the main CLI path, or a forbidden env key; the node used its own key', () => {
    const everyFrame = [...node.frames, ...mainFramesAll];
    expect(everyFrame.length).toBeGreaterThan(0);
    for (const value of [
      ...Object.values(MAIN_SECRETS),
      ...Object.values(SMUGGLED),
      MAIN_ONLY_CLI_PATH,
      mainConfigDir,
    ]) {
      expect(everyFrame.filter((r) => r.raw.includes(value)).map((r) => r.frame.type)).toEqual([]);
      // And inside the byte streams (stdin, stdout, stderr), decoded and joined across frames.
      expect(
        decodedStreams(everyFrame)
          .filter((stream) => stream.text.includes(value))
          .map((s) => s.key),
      ).toEqual([]);
    }
    const spawnFrames = node.frames.filter((r) => r.dir === 'in' && r.frame.type === 'spawn');
    expect(spawnFrames.length).toBeGreaterThan(0);
    for (const record of spawnFrames) {
      const frame = record.frame as { env: Record<string, string>; cliVersion: string; turnId: string };
      for (const key of FORBIDDEN_WIRE_ENV_KEYS) expect(frame.env).not.toHaveProperty(key);
      expect(Object.keys(frame.env).filter((key) => key.startsWith('SOMA_'))).toEqual([]);
      expect(frame.env).toMatchObject(MAIN_SESSION_SETTINGS);
      expect(frame.cliVersion).toBe(PINNED_CLI_VERSION);
      expect(frame).not.toHaveProperty('command');
      expect(frame.turnId).toBeTruthy();
    }
    expect(new Set(spawnFrames.map((r) => (r.frame as { turnId: string }).turnId)).size).toBe(spawnFrames.length);
    // Every model request came from the node's configuration (its key), never the main side's.
    expect(mock.requests.length).toBeGreaterThan(0);
    expect(new Set(mock.requests.map((r) => r.headers['x-api-key']))).toEqual(new Set([NODE_API_KEY]));
    const trips = controlRoundTrips(node.frames);
    const ms = trips.map((t) => t.ms).sort((a, b) => a - b);
    console.log(
      `[rn1-receipt] control round trips over the loopback node: n=${ms.length} min=${ms[0]?.toFixed(1)} median=${ms[Math.floor(ms.length / 2)]?.toFixed(1)} max=${ms[ms.length - 1]?.toFixed(1)} ms`,
    );
  });
});
