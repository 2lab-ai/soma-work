/**
 * The node executor with stand-in CLIs (small Node programs run as real processes): what it refuses, the env it
 * builds, that it never stops reading stderr, that it honours flow control, that a kill or a lost channel ends the
 * whole CLI process tree, and that 'exit' goes out once, after the last output.
 *
 * The real Claude Code CLI runs through the same executor in
 * src/agent-runtime/remote/__tests__/remote-claude-process.real-cli.test.ts; these cases cover what the real CLI cannot
 * be made to do on demand (flood stderr, ignore SIGTERM, leave children behind).
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { ChannelClose, FrameChannel } from '../channel';
import { type Frame, fromWireData, toWireData } from '../frames';
import {
  MIN_CONFIRMATION_SCANS,
  type NodeExecutorConfig,
  type NodeExecutorEvent,
  serveProcessChannel,
} from '../node-executor';
import {
  IncompleteScanError,
  isProcessAlive,
  markedProcesses,
  type ProcessRow,
  processTableAsync,
} from '../process-tree';

let dir: string;
const CLIS = {
  envDump: `process.stdout.write(JSON.stringify({ env: process.env, argv: process.argv.slice(2), cwd: process.cwd() }) + '\\n');`,
  echo: `process.stdin.pipe(process.stdout);`,
  noisy: `
    const mb = 'e'.repeat(1024 * 1024);
    let left = 8;
    const step = () => { if (left-- > 0) { process.stderr.write(mb, step); } else { process.stdout.write('o'.repeat(1024 * 1024), () => process.exit(0)); } };
    step();`,
  flood: `
    let i = 0;
    const write = () => {
      while (i < 65536) {
        const line = String(i).padStart(63, '0') + '\\n';
        i += 1;
        if (!process.stdout.write(line)) return process.stdout.once('drain', write);
      }
      process.stdout.end();
    };
    write();`,
  termGraceful: `
    process.on('SIGTERM', () => process.stdout.write('got SIGTERM\\n', () => process.exit(0)));
    process.stdout.write('ready\\n');
    setInterval(() => {}, 1000);`,
  tree: `
    const { spawn } = require('node:child_process');
    if (process.argv.includes('stubborn')) process.on('SIGTERM', () => {});
    const own = spawn('sleep', ['61'], { detached: true, stdio: 'ignore' });
    const grouped = spawn('sleep', ['62'], { stdio: 'ignore' });
    process.stdout.write(JSON.stringify({ pids: [own.pid, grouped.pid] }) + '\\n');
    setInterval(() => {}, 1000);`,
  leaver: `
    const { spawn } = require('node:child_process');
    const left = spawn('sleep', ['63'], { stdio: 'ignore' });
    process.stdout.write(JSON.stringify({ pids: [left.pid] }) + '\\n', () => process.exit(0));`,
  lateDaemon: `
    const { spawn } = require('node:child_process');
    process.stdin.resume();
    process.stdin.on('end', () => {
      // After stdin EOF: a child in a session of its own, then the CLI leaves 1 s later.
      const late = spawn('sleep', ['65'], { detached: true, stdio: 'ignore' });
      process.stdout.write(JSON.stringify({ pids: [late.pid] }) + '\\n');
      setTimeout(() => process.exit(0), 1000);
    });`,
  execingChild: `
    const { spawn } = require('node:child_process');
    // A child in its own session whose command line changes (it execs another program) while the CLI runs.
    const child = spawn('/bin/sh', ['-c', 'sleep 0.3; exec sleep 66'], { detached: true, stdio: 'ignore' });
    process.stdout.write(JSON.stringify({ pids: [child.pid] }) + '\\n');
    process.stdin.resume();
    process.stdin.on('end', () => setTimeout(() => process.exit(0), 800));`,
  groupChildBeforeExit: `
    const { spawn } = require('node:child_process');
    process.stdin.resume();
    process.stdin.on('end', () => {
      // Right before a normal exit: a child moved to a process group of its own (same session), left running.
      const child = spawn('perl', ['-e', 'setpgrp(0, 0); exec "sleep", "67"'], { stdio: 'ignore' });
      setTimeout(() => {
        process.stdout.write(JSON.stringify({ pids: [child.pid] }) + '\\n', () => setTimeout(() => process.exit(0), 30));
      }, 150);
    });`,
  sessionLeaver: `
    // A grandchild in a process group of its own (job control), whose parent shell is gone at once; then the CLI
    // leaves immediately — nothing watching from outside could have seen it under the CLI.
    const pid = require('node:child_process').execFileSync('/bin/sh', ['-c', 'set -m; sleep 68 >/dev/null 2>&1 & echo $!'], { encoding: 'utf8' }).trim();
    process.stdout.write(JSON.stringify({ pids: [Number(pid)] }) + '\\n', () => process.exit(0));`,
  sessionHolder: `
    const pid = require('node:child_process').execFileSync('/bin/sh', ['-c', 'set -m; sleep 69 >/dev/null 2>&1 & echo $!'], { encoding: 'utf8' }).trim();
    process.stdout.write(JSON.stringify({ pids: [Number(pid)] }) + '\\n');
    setInterval(() => {}, 1000);`,
  setsidSleep: `
    // A grandchild that left for a session of its own (detached = setsid); the CLI leaves at stdin EOF.
    const child = require('node:child_process').spawn('sleep', ['70'], { detached: true, stdio: 'ignore' });
    process.stdout.write(JSON.stringify({ pids: [child.pid] }) + '\\n');
    process.stdin.resume();
    process.stdin.on('end', () => process.exit(0));`,
  setsidDaemon: `
    // A daemon (a non-system program, as a dev server would be) that called setsid and keeps the turn's env; the CLI
    // leaves at once, so no watch sees it under the CLI.
    const child = require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 70000)'], { detached: true, stdio: 'ignore' });
    process.stdout.write(JSON.stringify({ pids: [child.pid] }) + '\\n', () => process.exit(0));`,
  termChild: `
    // A child in a session of its own that ends gracefully on SIGTERM (it notes that it got one); the CLI leaves at
    // stdin EOF. argv: <flag file>.
    const { spawn } = require('node:child_process');
    const flag = process.argv[2];
    const body = 'const fs = require("node:fs"); const flag = process.argv[1];'
      + ' process.on("SIGTERM", () => { fs.writeFileSync(flag, "TERM"); process.exit(0); });'
      + ' fs.writeFileSync(flag + ".ready", "1"); setInterval(() => {}, 1000);';
    const child = spawn(process.execPath, ['-e', body, flag], { detached: true, stdio: 'ignore' });
    process.stdout.write(JSON.stringify({ pids: [child.pid] }) + '\\n');
    process.stdin.resume();
    process.stdin.on('end', () => process.exit(0));`,
  groupTermChild: `
    // A child in the CLI's own process group that takes 1.5 s to end after SIGTERM (it notes that it got one); the
    // CLI leaves at stdin EOF. argv: <flag file>.
    const { spawn } = require('node:child_process');
    const flag = process.argv[2];
    const body = 'const fs = require("node:fs"); const flag = process.argv[1];'
      + ' process.on("SIGTERM", () => setTimeout(() => { fs.writeFileSync(flag, "TERM"); process.exit(0); }, 1500));'
      + ' fs.writeFileSync(flag + ".ready", "1"); setInterval(() => {}, 1000);';
    const child = spawn(process.execPath, ['-e', body, flag], { stdio: 'ignore' });
    process.stdout.write(JSON.stringify({ pids: [child.pid] }) + '\\n');
    process.stdin.resume();
    process.stdin.on('end', () => process.exit(0));`,
  pausedChild: `
    // RN-6 (#1537) — a child in the CLI's own process group that notes every SIGCONT and SIGTERM it acts on, in order;
    // the CLI leaves at stdin EOF. argv: <flag file>.
    const { spawn } = require('node:child_process');
    const flag = process.argv[2];
    const body = 'const fs = require("node:fs"); const flag = process.argv[1];'
      + ' process.on("SIGCONT", () => fs.appendFileSync(flag, "CONT\\\\n"));'
      + ' process.on("SIGTERM", () => { fs.appendFileSync(flag, "TERM\\\\n"); process.exit(0); });'
      + ' fs.writeFileSync(flag + ".ready", "1"); setInterval(() => {}, 1000);';
    const child = spawn(process.execPath, ['-e', body, flag], { stdio: 'ignore' });
    process.stdout.write(JSON.stringify({ pids: [child.pid] }) + '\\n');
    process.stdin.resume();
    process.stdin.on('end', () => process.exit(0));`,
  lastWords: `
    // A child in the CLI's session, sharing its stdout and stderr, that answers SIGTERM 2.5 s later with a last stderr
    // line before it ends; the CLI leaves at stdin EOF.
    const { spawn } = require('node:child_process');
    const body = 'process.on("SIGTERM", () => setTimeout(() => process.stderr.write("last words\\\\n", () => process.exit(0)), 2500));'
      + ' process.stdout.write("child ready\\\\n"); setInterval(() => {}, 1000);';
    const child = spawn(process.execPath, ['-e', body], { stdio: ['ignore', 'inherit', 'inherit'] });
    process.stdout.write(JSON.stringify({ pids: [child.pid] }) + '\\n');
    process.stdin.resume();
    process.stdin.on('end', () => process.exit(0));`,
  stderrFlood: `
    const chunk = 'e'.repeat(64 * 1024);
    const write = () => { while (process.stderr.write(chunk)) {} process.stderr.once('drain', write); };
    write();`,
  closesStdin: `
    require('node:fs').closeSync(0);
    process.stdout.write('closed\\n');
    setInterval(() => {}, 1000);`,
} as const;
type CliName = keyof typeof CLIS;
const NO_SYSCALL_BIN = 'no-syscall-bin';
const wrappers = {} as Record<CliName, string>;

beforeAll(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'remote-node-executor-')));
  for (const [name, body] of Object.entries(CLIS)) {
    const script = path.join(dir, `${name}.js`);
    fs.writeFileSync(script, body);
    const wrapper = path.join(dir, name);
    fs.writeFileSync(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, { mode: 0o755 });
    wrappers[name as CliName] = wrapper;
  }
  // A Perl that cannot run `syscall` (as a Homebrew build can be), to put first on PATH or hand to the probe.
  fs.mkdirSync(path.join(dir, NO_SYSCALL_BIN));
  fs.writeFileSync(
    path.join(dir, NO_SYSCALL_BIN, 'perl'),
    '#!/bin/sh\n: >> "$0.ran"\necho "The syscall function is unimplemented at -e line 1." >&2\nexit 255\n',
    { mode: 0o755 },
  );
});

/** Every process a test's CLI reported or spawned — ended after each test even when one failed half way. */
const started = new Set<number>();

afterEach(() => {
  for (const pid of started) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // Already gone (the expected case).
    }
  }
  started.clear();
});

afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

/** Two ends of an in-memory channel; frames cross asynchronously and in order, like over a socket. */
function channelPair(): {
  main: FrameChannel;
  node: FrameChannel & { bufferedAmount: number; countQueued: boolean; maxQueued: number; waiting: boolean };
} {
  const make = () => ({
    frames: [] as Array<(frame: Frame) => void>,
    closes: [] as Array<(info: ChannelClose) => void>,
    closed: false,
  });
  const a = make();
  const b = make();
  const end = (side: typeof a, initiatedLocally: boolean, reason: string) => {
    if (side.closed) return;
    side.closed = true;
    for (const listener of side.closes) listener({ initiatedLocally, reason });
  };
  const channel = (self: typeof a, peer: typeof a): FrameChannel => ({
    send(frame) {
      if (self.closed) return false;
      const copy = JSON.parse(JSON.stringify(frame)) as Frame;
      setImmediate(() => {
        if (!peer.closed) for (const listener of peer.frames) listener(copy);
      });
      return true;
    },
    onFrame: (listener) => void self.frames.push(listener),
    onClose: (listener) => void self.closes.push(listener),
    close(reason = 'closed') {
      end(self, true, reason);
      setImmediate(() => end(peer, false, reason));
    },
    get isClosed() {
      return self.closed;
    },
  });
  const node = channel(b, a) as FrameChannel & {
    bufferedAmount: number;
    countQueued: boolean;
    maxQueued: number;
    waiting: boolean;
  };
  // RN-10b — a resumable turn link waiting for its connection (what is queued is a replay backlog, G9).
  node.waiting = false;
  // The node side's send backlog, as a socket would report it (set by tests that play a slow link) — or, with
  // `countQueued`, a peer that never reads: every byte sent stays queued.
  node.bufferedAmount = 0;
  node.countQueued = false;
  node.maxQueued = 0;
  const send = node.send.bind(node);
  node.send = (frame) => {
    if (!node.countQueued) return send(frame);
    if (b.closed) return false;
    node.bufferedAmount += JSON.stringify(frame).length;
    node.maxQueued = Math.max(node.maxQueued, node.bufferedAmount);
    return true;
  };
  return { main: channel(a, b), node };
}

interface Session {
  readonly main: FrameChannel;
  readonly node: FrameChannel & { bufferedAmount: number; countQueued: boolean; maxQueued: number; waiting: boolean };
  /** For each frame type received: whether `pid` was alive when that frame arrived (set with `watchAlive`). */
  readonly aliveAt: Map<string, boolean>;
  watchAlive(pid: number): void;
  readonly received: Frame[];
  readonly events: NodeExecutorEvent[];
  stdout(): string;
  stderrBytes(): number;
  exit(): Extract<Frame, { type: 'exit' }> | undefined;
  closed(): boolean;
}

/**
 * No process carries the turn's marker. For a test about another way a process is found (the session, the watch): the
 * real marker scan reads every process of this machine, and a program of someone else that starts meanwhile and hides
 * its environment (a browser's crash helper, an updater) leaves it incomplete — the exit is then rightly unconfirmed.
 */
const noneMarked = async (): Promise<number[]> => [];

/** The real process list, and whether one so far has shown `pid` under `parent`: a test waits until the watch has seen a child of the CLI. */
function listing(): {
  readonly shown: (pid: number, parent: number) => boolean;
  readonly listProcesses: () => Promise<ProcessRow[]>;
} {
  const seen = new Set<string>();
  return {
    shown: (pid, parent) => seen.has(`${pid} ${parent}`),
    listProcesses: async () => {
      const rows = await processTableAsync();
      for (const row of rows) seen.add(`${row.pid} ${row.ppid}`);
      return rows;
    },
  };
}

function serve(
  cli: CliName | undefined,
  overrides: {
    baseEnv?: Record<string, string>;
    spawnEnv?: NodeExecutorConfig['spawnEnv'];
    materialize?: NodeExecutorConfig['materialize'];
    mayStart?: NodeExecutorConfig['mayStart'];
    checkCheckout?: NodeExecutorConfig['checkCheckout'];
    killGraceMs?: number;
    executable?: string;
    workRoot?: string;
    watchMs?: number;
    listSession?: (sid: number) => Promise<number[]>;
    listProcesses?: () => Promise<ProcessRow[]>;
    findMarked?: (name: string, value: string) => Promise<number[]>;
    perl?: string;
    cleanupDeadlineMs?: number;
    backlogHighBytes?: number;
    backlogTimeoutMs?: number;
    backlogHardBytes?: number;
    onEvent?: (event: NodeExecutorEvent) => void;
    /** The exit, and the close after it, wait for this: what the mirror of a turn does with them. */
    sealed?: Promise<void>;
  } = {},
): Session {
  const { main, node } = channelPair();
  const received: Frame[] = [];
  const events: NodeExecutorEvent[] = [];
  const aliveAt = new Map<string, boolean>();
  let watched: number | undefined;
  let closed = false;
  let stdoutTail = '';
  main.onFrame((frame) => {
    received.push(frame);
    if (frame.type === 'stdout') {
      // Every pid a CLI reports is registered as it arrives (a record may span frames), so it is ended after the test
      // even when the test never reads stdout.
      const text = stdoutTail + fromWireData(frame.data).toString();
      for (const match of text.matchAll(/"pids":\[([\d,]+)\]/g)) {
        for (const pid of match[1].split(',')) started.add(Number(pid));
      }
      stdoutTail = text.slice(-256);
    }
    if (watched !== undefined && !aliveAt.has(frame.type)) aliveAt.set(frame.type, isProcessAlive(watched));
  });
  main.onClose(() => {
    closed = true;
  });
  const { sealed } = overrides;
  const served: FrameChannel = sealed
    ? {
        send: (frame) => (frame.type === 'exit' ? !!sealed.then(() => node.send(frame)) : node.send(frame)),
        onFrame: (listener) => node.onFrame(listener),
        onClose: (listener) => node.onClose(listener),
        close: (reason) => void sealed.then(() => node.close(reason)),
        get isClosed() {
          return node.isClosed;
        },
      }
    : node;
  serveProcessChannel(served, {
    baseEnv: overrides.baseEnv ?? { PATH: process.env.PATH ?? '/usr/bin:/bin' },
    ...(overrides.spawnEnv ? { spawnEnv: overrides.spawnEnv } : {}),
    ...(overrides.materialize ? { materialize: overrides.materialize } : {}),
    ...(overrides.mayStart ? { mayStart: overrides.mayStart } : {}),
    ...(overrides.checkCheckout ? { checkCheckout: overrides.checkCheckout } : {}),
    resolveCli: (version) =>
      version === '1.0.0' ? (overrides.executable ?? (cli ? wrappers[cli] : undefined)) : undefined,
    killGraceMs: overrides.killGraceMs ?? 300,
    watchMs: overrides.watchMs ?? 100,
    workRoot: overrides.workRoot,
    listSession: overrides.listSession,
    listProcesses: overrides.listProcesses,
    findMarked: overrides.findMarked,
    perl: overrides.perl,
    cleanupDeadlineMs: overrides.cleanupDeadlineMs,
    backlogHighBytes: overrides.backlogHighBytes,
    backlogTimeoutMs: overrides.backlogTimeoutMs,
    backlogHardBytes: overrides.backlogHardBytes,
    onEvent: (event) => {
      events.push(event);
      if (event.type === 'spawned') started.add(event.pid);
      overrides.onEvent?.(event);
    },
  });
  return {
    main,
    node,
    aliveAt,
    watchAlive: (pid) => {
      watched = pid;
    },
    received,
    events,
    stdout: () => {
      const text = Buffer.concat(
        received.filter((f) => f.type === 'stdout').map((f) => fromWireData((f as { data: string }).data)),
      ).toString();
      return text;
    },
    stderrBytes: () =>
      received
        .filter((f) => f.type === 'stderr')
        .reduce((n, f) => n + fromWireData((f as { data: string }).data).length, 0),
    exit: () => received.find((f): f is Extract<Frame, { type: 'exit' }> => f.type === 'exit'),
    closed: () => closed,
  };
}

function spawnFrame(cwd: string, overrides: Partial<Extract<Frame, { type: 'spawn' }>> = {}): Frame {
  return { type: 'spawn', cwd, args: [], env: {}, cliVersion: '1.0.0', turnId: 'turn-1', ...overrides };
}

const until = async <T>(probe: () => T, ms = 10_000, what = 'condition'): Promise<NonNullable<T>> => {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = probe();
    if (value) return value as NonNullable<T>;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

function expectExitLast(session: Session) {
  const exits = session.received.filter((f) => f.type === 'exit');
  expect(exits).toHaveLength(1);
  expect(session.received[session.received.length - 1].type).toBe('exit');
}

describe('serveProcessChannel', { timeout: 20_000 }, () => {
  it.each([
    ['a relative folder', () => 'relative/folder'],
    ['a missing folder', () => path.join(dir, 'missing')],
    ['a file, not a folder', () => wrappers.echo],
    ['no folder at all', () => ''],
  ])('refuses %s as the working directory: error, then exit, then close', async (_label, cwd) => {
    const session = serve('echo');
    session.main.send(spawnFrame(cwd()));
    await until(session.closed, 5_000, 'close');
    expect(session.received.map((f) => f.type)).toEqual(['error', 'exit']);
    expect((session.received[0] as { message: string }).message).toMatch(/working directory/i);
    expect(session.exit()).toMatchObject({ type: 'exit', code: null, signal: null });
    expect(session.events.map((e) => e.type)).toEqual(['refused']);
  });

  it('refuses a spawn frame that carries a credential in its arguments (an MCP server env), and starts nothing', async () => {
    const session = serve('envDump');
    const mcp = JSON.stringify({
      mcpServers: { github: { type: 'stdio', command: 'x', env: { GITHUB_PERSONAL_ACCESS_TOKEN: 'v' } } },
    });
    session.main.send(spawnFrame(dir, { args: ['--mcp-config', mcp] }));
    await until(session.closed, 5_000, 'close');
    expect(session.received.map((f) => f.type)).toEqual(['error', 'exit']);
    expect((session.received[0] as { message: string }).message).toContain(
      '--mcp-config mcpServers.github.env.GITHUB_PERSONAL_ACCESS_TOKEN',
    );
    expect(session.events.map((e) => e.type)).toEqual(['refused']);
  });

  it('makes a missing working folder inside its work root, then runs the CLI there', async () => {
    const root = fs.mkdtempSync(path.join(dir, 'root-'));
    const cwd = path.join(root, 'user', 'session-1');
    const session = serve('envDump', { workRoot: root, findMarked: noneMarked });
    session.main.send(spawnFrame(cwd));
    session.main.send({ type: 'stdin-end' });
    await until(() => session.exit(), 10_000, 'exit');
    expect(fs.realpathSync(JSON.parse(session.stdout()).cwd)).toBe(fs.realpathSync(cwd));
    expect(session.events.map((e) => e.type)).toEqual(['created-cwd', 'spawned', 'cleanup-starting', 'exited']);
  });

  it.each([
    ['outside the work root', (root: string) => path.join(path.dirname(root), `outside-${path.basename(root)}`, 's')],
    ['climbing out with ..', (root: string) => `${root}/../escaped-${path.basename(root)}`],
    [
      'through a link that leads out of it',
      (root: string) => {
        fs.symlinkSync(path.dirname(root), path.join(root, 'out'));
        return path.join(root, 'out', `via-link-${path.basename(root)}`);
      },
    ],
    [
      'where it may not write',
      (root: string) => {
        fs.mkdirSync(path.join(root, 'locked'), { mode: 0o500 });
        return path.join(root, 'locked', 'session');
      },
    ],
  ])('refuses to make a working folder %s, and makes nothing', async (_label, target) => {
    const root = fs.mkdtempSync(path.join(dir, 'root-'));
    const cwd = target(root);
    const session = serve('envDump', { workRoot: root });
    session.main.send(spawnFrame(cwd));
    await until(session.closed, 5_000, 'close');
    expect(session.received.map((f) => f.type)).toEqual(['error', 'exit']);
    expect((session.received[0] as { message: string }).message).toMatch(/working directory/i);
    expect(fs.existsSync(cwd)).toBe(false);
    expect(session.events.map((e) => e.type)).toEqual(['refused']);
  });

  // #1533 (RN-4c, carried from #1545 a): the main side sends the folder relative to the node's work root — a node path
  // never crosses, so a main side whose HOME is spelled like the node's has nothing to refuse — and the node joins it.
  it('takes a folder relative to its work root and runs the CLI there (made when missing)', async () => {
    const root = fs.mkdtempSync(path.join(dir, 'root-'));
    const session = serve('envDump', { workRoot: root });
    session.main.send(spawnFrame('cards/session-rel'));
    session.main.send({ type: 'stdin-end' });
    await until(() => session.exit(), 10_000, 'exit');
    expect(JSON.parse(session.stdout()).cwd).toBe(fs.realpathSync(path.join(root, 'cards/session-rel')));
    expect(session.events.find((e) => e.type === 'spawned')).toMatchObject({
      cwd: fs.realpathSync(path.join(root, 'cards/session-rel')),
    });
  });

  it('refuses a relative folder without a work root, and one that climbs out of it', async () => {
    const without = serve('envDump');
    without.main.send(spawnFrame('session-rel'));
    await until(without.closed, 5_000, 'close');
    expect((without.received[0] as { message: string }).message).toMatch(/working directory/i);
    const root = fs.mkdtempSync(path.join(dir, 'root-'));
    const climbing = serve('envDump', { workRoot: root });
    climbing.main.send(spawnFrame('../climbed'));
    await until(climbing.closed, 5_000, 'close');
    expect(climbing.received.map((f) => f.type)).toEqual(['error', 'exit']);
    expect(fs.existsSync(path.join(path.dirname(root), 'climbed'))).toBe(false);
  });

  // #1533 (carried from #1545 b): an EXISTING folder outside the work root was accepted; now its real path must lie in
  // the root — a link inside the root that leads out of it is refused too.
  it.each([
    ['an existing folder outside the work root', (root: string) => fs.mkdtempSync(path.join(dir, 'elsewhere-'))],
    [
      'an existing link in the work root that leads out of it',
      (root: string) => {
        const outside = fs.mkdtempSync(path.join(dir, 'outside-'));
        fs.symlinkSync(outside, path.join(root, 'link-out'));
        return path.join(root, 'link-out');
      },
    ],
    ['the work root itself', (root: string) => root],
  ])('refuses %s, and starts nothing', async (_label, target) => {
    const root = fs.mkdtempSync(path.join(dir, 'root-'));
    const cwd = target(root);
    for (const sent of [cwd, path.relative(root, cwd) || '.']) {
      const session = serve('envDump', { workRoot: root });
      session.main.send(spawnFrame(sent));
      await until(session.closed, 5_000, 'close');
      expect(
        session.received.map((f) => f.type),
        sent,
      ).toEqual(['error', 'exit']);
      expect((session.received[0] as { message: string }).message).toMatch(/working directory/i);
      expect(session.events.map((e) => e.type)).toEqual(['refused']);
    }
  });

  // #1533 — the node profile: what the node adds to the CLI's arguments before it starts (its own plugin copies, its
  // project config root), after its own asynchronous preparation; stdin sent meanwhile is held, in order.
  it('appends what its profile hook returns to the arguments, holding stdin until the CLI starts', async () => {
    const root = fs.mkdtempSync(path.join(dir, 'root-'));
    let release: (args: readonly string[]) => void = () => {};
    const seen: Array<[string, string]> = [];
    const session = serve('envDump', {
      workRoot: root,
      materialize: (frame, cwd) => {
        seen.push([frame.cwd, cwd]);
        return new Promise((resolve) => {
          release = resolve;
        });
      },
    });
    session.main.send(spawnFrame('s-prof', { args: ['--model', 'm'] }));
    session.main.send({ type: 'stdin-end' });
    await until(() => seen.length > 0, 5_000, 'the profile hook');
    expect(seen[0]).toEqual(['s-prof', fs.realpathSync(path.join(root, 's-prof'))]);
    expect(session.events.some((e) => e.type === 'spawned')).toBe(false);
    release(['--plugin-dir', '/node/plugins/x']);
    await until(() => session.exit(), 10_000, 'exit');
    expect(JSON.parse(session.stdout()).argv).toEqual(['--model', 'm', '--plugin-dir', '/node/plugins/x']);
  });

  it('a profile hook that fails refuses the spawn: error, exit, nothing started', async () => {
    const root = fs.mkdtempSync(path.join(dir, 'root-'));
    const session = serve('envDump', {
      workRoot: root,
      materialize: async () => {
        throw new Error('the plugin bundle did not match its hash');
      },
    });
    session.main.send(spawnFrame('s-fail'));
    await until(session.closed, 5_000, 'close');
    expect(session.received.map((f) => f.type)).toEqual(['error', 'exit']);
    expect((session.received[0] as { message: string }).message).toMatch(/did not match its hash/);
    expect(session.exit()).toMatchObject({ code: null, signal: null, cleared: true });
    expect(session.events.map((e) => e.type)).toEqual(['created-cwd', 'refused']);
  });

  // Bot review of #1768 at 066d8caf (P1): the exit of a mirrored turn waits for its seal, so its connection is still
  // open when the profile is ready.
  it.each([
    ['the profile is made', 'profile', false],
    ['the profile of a checkout turn is made', 'profile', true],
    ['the checkout is checked', 'check', true],
  ] as const)('a stop while %s: refused once, and nothing starts, though the connection is still open', async (_what, at, chosen) => {
    const workRoot = fs.mkdtempSync(path.join(dir, 'root-'));
    const root = fs.realpathSync(fs.mkdtempSync(path.join(dir, 'allowed-')));
    const repo = path.join(root, 'repo');
    fs.mkdirSync(repo);
    let ready: () => void = () => {};
    let seal: () => void = () => {};
    const reached: string[] = [];
    const step = (name: string) => {
      reached.push(name);
      return name === at ? new Promise<void>((resolve) => (ready = resolve)) : Promise.resolve();
    };
    const session = serve('envDump', {
      workRoot,
      sealed: new Promise((resolve) => (seal = resolve)),
      checkCheckout: () => step('check').then(() => ({ path: repo })),
      materialize: () => step('profile').then(() => []),
    });
    session.main.send(
      spawnFrame(chosen ? repo : 's-stop', {
        ...(chosen ? { checkout: { root, cardFolder: 's-stop' } } : {}),
        profile: { plugins: [], uploads: [] },
      }),
    );
    await until(() => reached.includes(at), 5_000, 'the preparation');
    session.main.send({ type: 'kill', signal: 'SIGTERM' });
    session.main.send({ type: 'kill', signal: 'SIGKILL' });
    await until(() => session.events.some((e) => e.type === 'refused'), 5_000, 'the refusal');
    ready();
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(session.main.isClosed).toBe(false);
    seal();
    await until(session.closed, 5_000, 'close');
    expect(session.received.map((f) => f.type)).toEqual(['error', 'exit']);
    expect(session.exit()).toMatchObject({ cleared: true });
    expect(session.events.some((e) => e.type === 'spawned')).toBe(false);
    expect(reached.at(-1)).toBe(at);
  });

  // Bot review of #1768 at 839d1617 (P1): nothing waits between what was checked of a spawn and its CLI.
  describe.each([
    ['a card folder', false],
    ['a checkout', true],
  ] as const)('a spawn in %s that is ready and may not start yet', (_where, chosen) => {
    const OTHER_CARD = 's-other';
    async function notYet(
      more: { second?: () => { path: string } | { problem: string }; fails?: boolean; linked?: boolean } = {},
    ) {
      const workRoot = fs.mkdtempSync(path.join(dir, 'root-'));
      const root = fs.realpathSync(fs.mkdtempSync(path.join(dir, 'allowed-')));
      const repo = path.join(root, 'repo');
      fs.mkdirSync(repo);
      if (more.linked) {
        fs.mkdirSync(path.join(workRoot, 's-real'));
        fs.symlinkSync('s-real', path.join(workRoot, 's-again'));
      }
      const may = { start: false };
      const made: string[] = [];
      let checks = 0;
      const session = serve('envDump', {
        workRoot,
        checkCheckout: async () => (++checks > 1 && more.second ? more.second() : { path: repo }),
        materialize: async () => {
          made.push(`--made-${made.length + 1}`);
          if (more.fails && made.length === 1) throw new Error('the main host did not answer');
          return [made.at(-1) as string];
        },
        mayStart: () => may.start,
      });
      session.main.send(
        spawnFrame(chosen ? repo : 's-again', {
          ...(chosen ? { checkout: { root, cardFolder: 's-again' } } : {}),
          profile: { plugins: [], uploads: [] },
        }),
      );
      session.main.send({ type: 'stdin-end' });
      await until(() => made.length === 1, 5_000, 'the preparation');
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect([made.length, session.events.some((e) => e.type === 'spawned')]).toEqual([1, false]);
      return { session, may, made, checks: () => checks, folder: path.join(workRoot, 's-again') };
    }

    it.each([
      ['', false],
      [', also when it could not be made ready without its connection', true],
    ])('is made ready again from the start once it may, and starts once, with what it was sent%s', async (_when, fails) => {
      const { session, may, made, checks } = await notYet({ fails });
      may.start = true;
      await until(() => session.exit() !== undefined, 10_000, 'exit');
      expect(session.exit()).toMatchObject({ code: 0 });
      expect([made.length, checks()]).toEqual([2, chosen ? 2 : 0]);
      expect(session.events.filter((e) => e.type === 'spawned')).toHaveLength(1);
      expect((JSON.parse(session.stdout()) as { argv: string[] }).argv).toContain('--made-2');
    });

    // Bot review of #1768 at fec7b536 (P1): an upload would go there, and the turn's mirror stay with the folder before.
    it.each([
      ['a link to another card’s', (folder: string) => fs.symlinkSync(OTHER_CARD, folder)],
      ['a new one', (folder: string) => fs.mkdirSync(folder)],
      ['none', () => undefined],
      ['a link that leads elsewhere now', (folder: string) => fs.symlinkSync(OTHER_CARD, folder), true],
    ])('is refused when the card’s folder is another one by then (%s): nothing more is made in it', async (_what, put, linked = false) => {
      const { session, may, made, folder } = await notYet({ linked });
      fs.mkdirSync(path.join(path.dirname(folder), OTHER_CARD));
      fs.renameSync(folder, `${folder}-before`);
      put(folder);
      may.start = true;
      await until(session.closed, 5_000, 'close');
      expect(session.received.find((f) => f.type === 'error')).toMatchObject({
        message: 'the folder of this turn changed while it was made ready',
      });
      expect([made.length, session.events.some((e) => e.type === 'spawned')]).toEqual([1, false]);
    });

    it('ends when it is stopped meanwhile: nothing starts, and nothing is made ready any more', async () => {
      const { session, may, made } = await notYet();
      session.main.send({ type: 'kill', signal: 'SIGTERM' });
      await until(session.closed, 5_000, 'close');
      may.start = true;
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(session.exit()).toMatchObject({ cleared: true });
      expect([made.length, session.events.some((e) => e.type === 'spawned')]).toEqual([1, false]);
    });

    it.runIf(chosen)('is refused when the checkout does not pass any more', async () => {
      const { session, may, made } = await notYet({ second: () => ({ problem: 'its hooks are in the tree' }) });
      may.start = true;
      await until(session.closed, 5_000, 'close');
      expect([made.length, session.events.some((e) => e.type === 'spawned')]).toEqual([1, false]);
    });
  });

  // Bot review of #1553 at 96549cbd (P1): the folder checked before the profile is made must still be that folder when
  // the CLI starts — the profile is made asynchronously, and the folder can be swapped meanwhile.
  it.each([
    ['a link out of the work root', 'link'],
    ['another folder', 'folder'],
  ])('the card folder replaced by %s while the profile is made: the spawn is refused, nothing started', async (_what, how) => {
    const root = fs.mkdtempSync(path.join(dir, 'root-'));
    const outside = fs.mkdtempSync(path.join(dir, 'outside-'));
    const session = serve('envDump', {
      workRoot: root,
      materialize: async (_frame, cwd) => {
        fs.renameSync(cwd, `${cwd}.moved`);
        if (how === 'link') fs.symlinkSync(outside, cwd);
        else fs.mkdirSync(cwd);
        return [];
      },
    });
    session.main.send(spawnFrame('s-swap', { profile: { plugins: [], uploads: [] } }));
    await until(session.closed, 5_000, 'close');
    expect(session.received.map((f) => f.type)).toEqual(['error', 'exit']);
    expect((session.received[0] as { message: string }).message).toMatch(/working directory/i);
    expect(session.events.some((e) => e.type === 'spawned')).toBe(false);
  });

  // Bot review of #1553 at 789802b3 (P1): without a work root the folder is taken by its real path too — a link to an
  // existing folder, or a trailing slash, is not a folder that "changed" while the profile was made.
  it.each([
    ['a link to it', 'link'],
    ['a trailing slash', 'slash'],
  ])('no work root, an existing folder named through %s: the profile is made on its real path and the CLI starts', async (_what, how) => {
    const real = fs.mkdtempSync(path.join(dir, 'rootless-'));
    const named = how === 'link' ? `${real}-link` : `${real}${path.sep}`;
    if (how === 'link') fs.symlinkSync(real, named);
    const seen: string[] = [];
    const session = serve('envDump', {
      materialize: async (_frame, cwd) => {
        seen.push(cwd);
        return [];
      },
    });
    session.main.send(spawnFrame(named));
    session.main.send({ type: 'stdin-end' });
    await until(() => session.exit(), 10_000, 'exit');
    expect(seen).toEqual([fs.realpathSync(real)]);
    expect(session.received.some((f) => f.type === 'error')).toBe(false);
    expect(session.events.some((e) => e.type === 'spawned')).toBe(true);
  });

  // RN-9 (#1540, D6) — a card's chosen checkout: the node checks it on its own disk (`checkCheckout`) before the CLI
  // starts, the card's folder still made in the work root (its uploads land there); the CLI then works in the checkout.
  describe('RN-9 — a spawn that names a chosen checkout', () => {
    const checkoutOf = (name: string) => {
      const root = fs.realpathSync(fs.mkdtempSync(path.join(dir, 'allowed-')));
      const repo = path.join(root, name);
      fs.mkdirSync(repo);
      return { root, path: repo };
    };

    it('checks it on the node, makes the card folder for the profile, then runs the CLI in the checkout', async () => {
      const workRoot = fs.mkdtempSync(path.join(dir, 'root-'));
      const checkout = checkoutOf('repo');
      const asked: unknown[] = [];
      const profiles: Array<[string, string | undefined]> = [];
      const folders: string[] = [];
      let release: (answer: { path: string }) => void = () => {};
      const session = serve('envDump', {
        workRoot,
        checkCheckout: (c) => {
          asked.push(c);
          return new Promise((resolve) => {
            release = resolve;
          });
        },
        materialize: async (_frame, cwd, chosen) => {
          profiles.push([cwd, chosen]);
          return ['--plugin-dir', '/node/plugins/x'];
        },
        spawnEnv: (frame) => {
          folders.push(frame.cwd);
          return {};
        },
      });
      session.main.send(
        spawnFrame(checkout.path, {
          checkout: { root: checkout.root, cardFolder: 's-co' },
          profile: { plugins: [], uploads: [] },
        }),
      );
      session.main.send({ type: 'stdin-end' });
      await until(() => asked.length > 0, 5_000, 'the checkout check');
      expect(asked).toEqual([{ root: checkout.root, path: checkout.path }]);
      // Nothing starts (and what came meanwhile waits) while the node checks the checkout.
      expect(session.events.some((e) => e.type === 'spawned')).toBe(false);
      release({ path: checkout.path });
      await until(() => session.exit(), 10_000, 'exit');
      expect(profiles).toEqual([[fs.realpathSync(path.join(workRoot, 's-co')), checkout.path]]);
      const out = JSON.parse(session.stdout()) as { cwd: string; argv: string[] };
      expect(out.cwd).toBe(checkout.path);
      expect(out.argv).toEqual(['--plugin-dir', '/node/plugins/x']);
      // The turn's folder for the file bridge is where the CLI works.
      expect(folders).toEqual([checkout.path]);
      expect(session.received.some((f) => f.type === 'error')).toBe(false);
    });

    it('a node that cannot check a checkout (no `checkCheckout`) refuses it: nothing started', async () => {
      const workRoot = fs.mkdtempSync(path.join(dir, 'root-'));
      const session = serve('envDump', { workRoot, materialize: async () => [] });
      const nock = checkoutOf('repo');
      session.main.send(
        spawnFrame(nock.path, {
          checkout: { root: nock.root, cardFolder: 's-nock' },
          profile: { plugins: [], uploads: [] },
        }),
      );
      await until(session.closed, 5_000, 'close');
      expect(session.received.map((f) => f.type)).toEqual(['error', 'exit']);
      expect((session.received[0] as { message: string }).message).toMatch(/checkout/);
      expect(session.events.some((e) => e.type === 'spawned')).toBe(false);
    });

    // Review R3 R1 — the profile is where a checkout turn's git and program-folder rules go: a checkout spawn without
    // one, or on a node that makes none, is refused before its check — nothing checked, nothing started.
    it('review R3 R1: a checkout spawn with no profile is refused before its check — nothing checked or started', async () => {
      const workRoot = fs.mkdtempSync(path.join(dir, 'root-'));
      const asked: unknown[] = [];
      const session = serve('envDump', {
        workRoot,
        checkCheckout: async (c) => {
          asked.push(c);
          return { path: c.path };
        },
        materialize: async () => [],
      });
      const bare = checkoutOf('repo');
      session.main.send(spawnFrame(bare.path, { checkout: { root: bare.root, cardFolder: 's-bare' } }));
      await until(session.closed, 5_000, 'close');
      expect(session.received.map((f) => f.type)).toEqual(['error', 'exit']);
      expect((session.received[0] as { message: string }).message).toMatch(/profile/);
      expect(asked).toEqual([]);
      expect(session.events.some((e) => e.type === 'spawned')).toBe(false);
    });

    it('review R3 R1: a node that makes no profile (no `materialize`) refuses a checkout spawn — nothing started', async () => {
      const workRoot = fs.mkdtempSync(path.join(dir, 'root-'));
      const asked: unknown[] = [];
      const session = serve('envDump', {
        workRoot,
        checkCheckout: async (c) => {
          asked.push(c);
          return { path: c.path };
        },
      });
      const bare = checkoutOf('repo');
      session.main.send(
        spawnFrame(bare.path, {
          checkout: { root: bare.root, cardFolder: 's-nomat' },
          profile: { plugins: [], uploads: [] },
        }),
      );
      await until(session.closed, 5_000, 'close');
      expect(session.received.map((f) => f.type)).toEqual(['error', 'exit']);
      expect((session.received[0] as { message: string }).message).toMatch(/profile/);
      expect(asked).toEqual([]);
      expect(session.events.some((e) => e.type === 'spawned')).toBe(false);
    });

    it('the node refusing the checkout refuses the spawn with a fixed reason (review C3b — its own in the node log): nothing started, no profile made', async () => {
      const workRoot = fs.mkdtempSync(path.join(dir, 'root-'));
      const made: string[] = [];
      const problem =
        'git’s credential.https://someone:s3cr3t-token@example.com.helper runs a program from /tmp/x, where a turn writes';
      const session = serve('envDump', {
        workRoot,
        checkCheckout: async () => ({ problem }),
        materialize: async (_frame, cwd) => {
          made.push(cwd);
          return [];
        },
      });
      const out = checkoutOf('repo');
      session.main.send(
        spawnFrame(out.path, {
          checkout: { root: out.root, cardFolder: 's-out' },
          profile: { plugins: [], uploads: [] },
        }),
      );
      await until(session.closed, 5_000, 'close');
      expect(session.received.map((f) => f.type)).toEqual(['error', 'exit']);
      expect((session.received[0] as { message: string }).message).toBe('checkout refused by the node’s check');
      expect(JSON.stringify(session.received)).not.toMatch(/s3cr3t|someone|credential|example\.com/);
      // The node's own event (its log) keeps the reason.
      expect(session.events).toContainEqual(
        expect.objectContaining({ type: 'refused', reason: expect.stringContaining(problem) }),
      );
      expect(made).toEqual([]);
      expect(session.events.some((e) => e.type === 'spawned')).toBe(false);
    });

    it('a check that throws refuses the spawn (fail closed) — the fixed reason sent, the error in the node log', async () => {
      const workRoot = fs.mkdtempSync(path.join(dir, 'root-'));
      const session = serve('envDump', {
        workRoot,
        checkCheckout: async () => {
          throw new Error('git did not answer');
        },
        materialize: async () => [],
      });
      const thrown = checkoutOf('repo');
      session.main.send(
        spawnFrame(thrown.path, {
          checkout: { root: thrown.root, cardFolder: 's-throw' },
          profile: { plugins: [], uploads: [] },
        }),
      );
      await until(session.closed, 5_000, 'close');
      expect(session.received.map((f) => f.type)).toEqual(['error', 'exit']);
      expect((session.received[0] as { message: string }).message).toBe('checkout refused by the node’s check');
      expect(session.events).toContainEqual(
        expect.objectContaining({ type: 'refused', reason: expect.stringContaining('git did not answer') }),
      );
    });

    it.each([
      ['a link out of its root', 'link'],
      ['another folder', 'folder'],
    ])('the checkout replaced by %s while the profile is made: the spawn is refused, nothing started', async (_what, how) => {
      const workRoot = fs.mkdtempSync(path.join(dir, 'root-'));
      const checkout = checkoutOf('repo');
      const outside = fs.mkdtempSync(path.join(dir, 'outside-'));
      const session = serve('envDump', {
        workRoot,
        checkCheckout: async (c) => ({ path: c.path }),
        materialize: async () => {
          fs.renameSync(checkout.path, `${checkout.path}.moved`);
          if (how === 'link') fs.symlinkSync(outside, checkout.path);
          else fs.mkdirSync(checkout.path);
          return [];
        },
      });
      session.main.send(
        spawnFrame(checkout.path, {
          checkout: { root: checkout.root, cardFolder: 's-coswap' },
          profile: { plugins: [], uploads: [] },
        }),
      );
      await until(session.closed, 5_000, 'close');
      expect(session.received.map((f) => f.type)).toEqual(['error', 'exit']);
      expect((session.received[0] as { message: string }).message).toMatch(/checkout/i);
      expect(session.events.some((e) => e.type === 'spawned')).toBe(false);
    });

    it('review P3-1: the check’s witness is not the folder there now (replaced during the check): refused', async () => {
      const workRoot = fs.mkdtempSync(path.join(dir, 'root-'));
      const checkout = checkoutOf('repo');
      const other = fs.statSync(fs.mkdtempSync(path.join(dir, 'other-')));
      const made: string[] = [];
      const session = serve('envDump', {
        workRoot,
        checkCheckout: async (c) => ({ path: c.path, dev: other.dev, ino: other.ino }),
        materialize: async (_frame, cwd) => {
          made.push(cwd);
          return [];
        },
      });
      session.main.send(
        spawnFrame(checkout.path, {
          checkout: { root: checkout.root, cardFolder: 's-witness' },
          profile: { plugins: [], uploads: [] },
        }),
      );
      await until(session.closed, 5_000, 'close');
      expect(session.received.map((f) => f.type)).toEqual(['error', 'exit']);
      expect(made).toEqual([]);
      expect(session.events.some((e) => e.type === 'spawned')).toBe(false);
    });

    // Review R3 R6 — the check answers the checkout's .git by what it is too: one put in its place before the CLI
    // starts (another folder, the same content) refuses the spawn.
    it('review R3 R6: the checkout’s .git replaced while the profile is made — refused, nothing started', async () => {
      const workRoot = fs.mkdtempSync(path.join(dir, 'root-'));
      const checkout = checkoutOf('repo');
      const dotGit = path.join(checkout.path, '.git');
      fs.mkdirSync(path.join(dotGit, 'objects'), { recursive: true });
      const session = serve('envDump', {
        workRoot,
        checkCheckout: async (c) => {
          const folder = fs.lstatSync(c.path);
          const git = fs.lstatSync(path.join(c.path, '.git'));
          return { path: c.path, dev: folder.dev, ino: folder.ino, gitDev: git.dev, gitIno: git.ino };
        },
        materialize: async () => {
          fs.renameSync(dotGit, `${dotGit}.moved`);
          fs.cpSync(`${dotGit}.moved`, dotGit, { recursive: true });
          return [];
        },
      });
      session.main.send(
        spawnFrame(checkout.path, {
          checkout: { root: checkout.root, cardFolder: 's-gitswap' },
          profile: { plugins: [], uploads: [] },
        }),
      );
      await until(session.closed, 10_000, 'close');
      expect(session.received.map((f) => f.type)).toEqual(['error', 'exit']);
      expect((session.received[0] as { message: string }).message).toMatch(/\.git/);
      expect(session.events.some((e) => e.type === 'spawned')).toBe(false);
    });

    it('review K2: the card folder swapped while the checkout is checked — refused, no profile (no upload) made', async () => {
      const workRoot = fs.mkdtempSync(path.join(dir, 'root-'));
      const checkout = checkoutOf('repo');
      const made: string[] = [];
      const session = serve('envDump', {
        workRoot,
        checkCheckout: async (c) => {
          const card = path.join(fs.realpathSync(workRoot), 's-k2');
          fs.renameSync(card, `${card}.moved`);
          fs.mkdirSync(card);
          const stat = fs.statSync(c.path);
          return { path: c.path, dev: stat.dev, ino: stat.ino };
        },
        materialize: async (_frame, cwd) => {
          made.push(cwd);
          return [];
        },
      });
      session.main.send(
        spawnFrame(checkout.path, {
          checkout: { root: checkout.root, cardFolder: 's-k2' },
          profile: { plugins: [], uploads: [] },
        }),
      );
      await until(session.closed, 5_000, 'close');
      expect(session.received.map((f) => f.type)).toEqual(['error', 'exit']);
      expect(made).toEqual([]);
    });

    it('review K2: the profile gets the card folder held open since before the probe (its uploads go through it)', async () => {
      const workRoot = fs.mkdtempSync(path.join(dir, 'root-'));
      const checkout = checkoutOf('repo');
      const held: Array<{ ino: number; card: number }> = [];
      const session = serve('envDump', {
        workRoot,
        checkCheckout: async (c) => ({ path: c.path }),
        materialize: async (_frame, cwd, _checkout, cardFd) => {
          held.push({ ino: cardFd === undefined ? -1 : fs.fstatSync(cardFd).ino, card: fs.statSync(cwd).ino });
          return [];
        },
      });
      session.main.send(
        spawnFrame(checkout.path, {
          checkout: { root: checkout.root, cardFolder: 's-k2fd' },
          profile: { plugins: [], uploads: [] },
        }),
      );
      session.main.send({ type: 'stdin-end' });
      await until(() => session.exit(), 10_000, 'exit');
      expect(held).toHaveLength(1);
      expect(held[0].ino).toBe(held[0].card);
    });

    it('review K3: the CLI starts in the checkout that passed the check — even when its path is swapped right before', async () => {
      const workRoot = fs.mkdtempSync(path.join(dir, 'root-'));
      const checkout = checkoutOf('repo');
      const checked = fs.statSync(checkout.path).ino;
      const bridged: number[] = [];
      const session = serve('envDump', {
        workRoot,
        checkCheckout: async (c) => {
          const stat = fs.statSync(c.path);
          return { path: c.path, dev: stat.dev, ino: stat.ino };
        },
        materialize: async () => [],
        // Right before the CLI is started (the turn's env is made): the path is swapped for another folder.
        spawnEnv: (_frame, _env, folderFd) => {
          if (folderFd !== undefined) bridged.push(fs.fstatSync(folderFd).ino);
          fs.renameSync(checkout.path, `${checkout.path}.moved`);
          fs.mkdirSync(checkout.path);
          return {};
        },
      });
      session.main.send(
        spawnFrame(checkout.path, {
          checkout: { root: checkout.root, cardFolder: 's-k3' },
          profile: { plugins: [], uploads: [] },
        }),
      );
      session.main.send({ type: 'stdin-end' });
      await until(() => session.exit(), 10_000, 'exit');
      const out = JSON.parse(session.stdout()) as { cwd: string };
      // The CLI's folder is the one checked (now at its new name), not the folder put at the path.
      expect(fs.statSync(out.cwd).ino).toBe(checked);
      expect(out.cwd).toBe(fs.realpathSync(`${checkout.path}.moved`));
      // The file bridge is handed that same folder.
      expect(bridged).toEqual([checked]);
    });

    it('the checkout replaced while the node checked it: refused before the profile is made', async () => {
      const workRoot = fs.mkdtempSync(path.join(dir, 'root-'));
      const checkout = checkoutOf('repo');
      const made: string[] = [];
      const session = serve('envDump', {
        workRoot,
        // The check answers a path that is no longer the folder it saw: a link now.
        checkCheckout: async (c) => {
          fs.renameSync(c.path, `${c.path}.moved`);
          fs.symlinkSync(`${c.path}.moved`, c.path);
          return { path: c.path };
        },
        materialize: async (_frame, cwd) => {
          made.push(cwd);
          return [];
        },
      });
      session.main.send(
        spawnFrame(checkout.path, {
          checkout: { root: checkout.root, cardFolder: 's-cochk' },
          profile: { plugins: [], uploads: [] },
        }),
      );
      await until(session.closed, 5_000, 'close');
      expect(session.received.map((f) => f.type)).toEqual(['error', 'exit']);
      expect(made).toEqual([]);
      expect(session.events.some((e) => e.type === 'spawned')).toBe(false);
    });
  });

  it('a spawn frame with a profile is refused by a node that cannot make one', async () => {
    const root = fs.mkdtempSync(path.join(dir, 'root-'));
    const session = serve('envDump', { workRoot: root });
    session.main.send(spawnFrame('s-noprof', { profile: { plugins: [], uploads: [] } }));
    await until(session.closed, 5_000, 'close');
    expect(session.received.map((f) => f.type)).toEqual(['error', 'exit']);
    expect((session.received[0] as { message: string }).message).toMatch(/profile/);
  });

  it('a child the CLI moved to its own process group right before a normal exit is ended too', async () => {
    const session = serve('groupChildBeforeExit');
    session.main.send(spawnFrame(dir));
    session.main.send({ type: 'stdin-end' });
    await until(() => session.stdout().includes('pids'), 10_000, 'pids');
    const { pids } = JSON.parse(session.stdout()) as { pids: number[] };
    await until(() => session.exit(), 10_000, 'exit');
    expect(session.exit()).toMatchObject({ type: 'exit', code: 0, signal: null });
    await until(() => pids.every((pid) => !isProcessAlive(pid)), 5_000, 'the group child to end');
  });

  it('refuses a CLI version it does not have', async () => {
    const session = serve(undefined);
    session.main.send(spawnFrame(dir, { cliVersion: '0.0.1' }));
    await until(session.closed, 5_000, 'close');
    expect((session.received[0] as { message: string }).message).toMatch(/CLI version 0\.0\.1/);
    expect(session.events.map((e) => e.type)).toEqual(['refused']);
  });

  it('refuses a session whose first frame is not spawn', async () => {
    const session = serve('echo');
    session.main.send({ type: 'stdin', data: toWireData(Buffer.from('x')) });
    await until(session.closed, 5_000, 'close');
    expect(session.received[0]?.type).toBe('error');
  });

  it('runs its own CLI with its own env plus the session settings, dropping forbidden keys', async () => {
    const session = serve('envDump', {
      baseEnv: {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        HOME: '/node/home',
        ANTHROPIC_API_KEY: 'node-key',
        NODE_ONLY: 'n',
      },
    });
    session.main.send(
      spawnFrame(dir, {
        args: ['--output-format', 'stream-json'],
        env: {
          HOME: '/main/home',
          ANTHROPIC_API_KEY: 'main-key',
          SOMA_CONFIG_DIR: '/main',
          GH_TOKEN: 'g',
          DISABLE_AUTO_COMPACT: '1',
        },
      }),
    );
    session.main.send({ type: 'stdin-end' });
    await until(() => session.exit(), 10_000, 'exit');
    const out = JSON.parse(session.stdout());
    expect(out.argv).toEqual(['--output-format', 'stream-json']);
    expect(fs.realpathSync(out.cwd)).toBe(dir);
    expect(out.env).toMatchObject({
      HOME: '/node/home',
      ANTHROPIC_API_KEY: 'node-key',
      NODE_ONLY: 'n',
      DISABLE_AUTO_COMPACT: '1',
    });
    expect(out.env).not.toHaveProperty('SOMA_CONFIG_DIR');
    expect(out.env).not.toHaveProperty('GH_TOKEN');
    expect(session.exit()).toMatchObject({ type: 'exit', code: 0, signal: null });
    expectExitLast(session);
    const spawned = session.events.find((e) => e.type === 'spawned') as { pid: number; turnId: string };
    expect(spawned.turnId).toBe('turn-1');
  });

  // #1531 (review of a229ec29): the node's turn env is merged last, and it can take away what the node's own base env
  // set — a provider selector (Bedrock, Vertex …) left in place would route the turn's LLM around its proxy.
  it('the turn env the node adds is merged last, and a key it leaves undefined is taken out of the CLI’s env', async () => {
    const session = serve('envDump', {
      baseEnv: {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        CLAUDE_CODE_USE_BEDROCK: '1',
        ANTHROPIC_AUTH_TOKEN: 'node-own-auth',
        NODE_ONLY: 'n',
      },
      spawnEnv: () => ({
        CLAUDE_CODE_USE_BEDROCK: undefined,
        ANTHROPIC_AUTH_TOKEN: undefined,
        ANTHROPIC_BASE_URL: 'http://127.0.0.1:9',
      }),
    });
    session.main.send(spawnFrame(dir, { env: { DISABLE_AUTO_COMPACT: '1' } }));
    session.main.send({ type: 'stdin-end' });
    await until(() => session.exit(), 10_000, 'exit');
    const out = JSON.parse(session.stdout());
    expect(out.env).toMatchObject({
      ANTHROPIC_BASE_URL: 'http://127.0.0.1:9',
      NODE_ONLY: 'n',
      DISABLE_AUTO_COMPACT: '1',
    });
    expect(out.env).not.toHaveProperty('CLAUDE_CODE_USE_BEDROCK');
    expect(out.env).not.toHaveProperty('ANTHROPIC_AUTH_TOKEN');
  });

  it('relays stdin to the CLI and its stdout back, in order, and EOF ends it', async () => {
    const session = serve('echo');
    session.main.send(spawnFrame(dir));
    const lines = Array.from({ length: 200 }, (_, i) => `line ${i}\n`);
    for (const line of lines) session.main.send({ type: 'stdin', data: toWireData(Buffer.from(line)) });
    session.main.send({ type: 'stdin-end' });
    await until(() => session.exit(), 10_000, 'exit');
    expect(session.stdout()).toBe(lines.join(''));
    expect(session.exit()).toMatchObject({ type: 'exit', code: 0, signal: null });
    expectExitLast(session);
  });

  it('keeps reading stderr: a CLI that writes 8 MB to it still finishes', async () => {
    const session = serve('noisy');
    session.main.send(spawnFrame(dir));
    await until(() => session.exit(), 20_000, 'exit');
    expect(session.stderrBytes()).toBe(8 * 1024 * 1024);
    expect(session.stdout().length).toBe(1024 * 1024);
    expect(session.exit()).toMatchObject({ type: 'exit', code: 0, signal: null });
    expectExitLast(session);
  });

  it('stops sending stdout while paused and sends the rest, in order, once resumed', async () => {
    const session = serve('flood');
    session.main.send(spawnFrame(dir));
    await until(() => session.received.some((f) => f.type === 'stdout'), 10_000, 'first stdout');
    session.main.send({ type: 'flow', state: 'pause' });
    await new Promise((resolve) => setTimeout(resolve, 300));
    const held = session.stdout().length;
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(session.stdout().length).toBe(held);
    expect(held).toBeLessThan(4 * 1024 * 1024);
    expect(session.exit()).toBeUndefined();
    session.main.send({ type: 'flow', state: 'resume' });
    await until(() => session.exit(), 20_000, 'exit');
    const expected = Array.from({ length: 65536 }, (_, i) => `${String(i).padStart(63, '0')}\n`).join('');
    expect(session.stdout()).toBe(expected);
    expectExitLast(session);
  });

  it('forwards SIGTERM to the CLI itself, which may end gracefully', async () => {
    const session = serve('termGraceful');
    session.main.send(spawnFrame(dir));
    await until(() => session.stdout().includes('ready'), 10_000, 'ready');
    session.main.send({ type: 'kill', signal: 'SIGTERM' });
    await until(() => session.exit(), 10_000, 'exit');
    expect(session.stdout()).toContain('got SIGTERM');
    expect(session.exit()).toMatchObject({ type: 'exit', code: 0, signal: null });
  });

  it('a spawn the OS call itself rejects (a NUL in an argument) fails that channel only — the executor keeps serving', async () => {
    const bad = serve('envDump');
    bad.main.send(spawnFrame(dir, { args: ['--append-system-prompt', 'a\u0000b'] }));
    await until(bad.closed, 5_000, 'close');
    expect(bad.received.map((f) => f.type)).toEqual(['error', 'exit']);
    expect((bad.received[0] as { message: string }).message).toMatch(/could not start the CLI/);
    expect(bad.events.map((e) => e.type)).toEqual(['refused']);
    const good = serve('echo');
    good.main.send(spawnFrame(dir));
    good.main.send({ type: 'stdin', data: toWireData(Buffer.from('still here\n')) });
    good.main.send({ type: 'stdin-end' });
    await until(() => good.exit(), 10_000, 'exit');
    expect(good.stdout()).toBe('still here\n');
  });

  it('a forwarded SIGTERM ends the CLI, and nothing it started outlives it — not even a child in its own session', async () => {
    const session = serve('tree');
    session.main.send(spawnFrame(dir));
    await until(() => session.stdout().includes('pids'), 10_000, 'pids');
    const { pids } = JSON.parse(session.stdout()) as { pids: number[] };
    session.main.send({ type: 'kill', signal: 'SIGTERM' });
    await until(() => session.exit(), 10_000, 'exit');
    expect(session.exit()).toMatchObject({ type: 'exit', code: null, signal: 'SIGTERM' });
    await until(() => pids.every((pid) => !isProcessAlive(pid)), 5_000, 'the children to end');
  });

  it('a child the CLI starts in a session of its own after stdin EOF is ended once the CLI exits', async () => {
    const session = serve('lateDaemon');
    session.main.send(spawnFrame(dir));
    session.main.send({ type: 'stdin-end' });
    await until(() => session.stdout().includes('pids'), 10_000, 'pids');
    const { pids } = JSON.parse(session.stdout()) as { pids: number[] };
    await until(() => session.exit(), 10_000, 'exit');
    expect(session.exit()).toMatchObject({ type: 'exit', code: 0, signal: null });
    await until(() => pids.every((pid) => !isProcessAlive(pid)), 5_000, 'the late child to end');
  });

  it('a descendant that execs another program is still ended (identity by start time, not by command line)', async () => {
    const session = serve('execingChild');
    session.main.send(spawnFrame(dir));
    await until(() => session.stdout().includes('pids'), 10_000, 'pids');
    const { pids } = JSON.parse(session.stdout()) as { pids: number[] };
    session.main.send({ type: 'stdin-end' });
    await until(() => session.exit(), 10_000, 'exit');
    await until(() => pids.every((pid) => !isProcessAlive(pid)), 5_000, 'the exec-ed child to end');
  });

  it('an executable that cannot start (ENOENT) fails that channel: error, exit, close — and the next channel works', async () => {
    const bad = serve(undefined, { executable: path.join(dir, 'no-such-cli') });
    bad.main.send(spawnFrame(dir));
    await until(bad.closed, 5_000, 'close');
    expect(bad.received.map((f) => f.type)).toEqual(['error', 'exit']);
    expect((bad.received[0] as { message: string }).message).toMatch(/could not start the CLI/);
    expect(bad.events.map((e) => e.type)).toEqual(['refused']);
    const good = serve('echo');
    good.main.send(spawnFrame(dir));
    good.main.send({ type: 'stdin', data: toWireData(Buffer.from('ok\n')) });
    good.main.send({ type: 'stdin-end' });
    await until(() => good.exit(), 10_000, 'exit');
    expect(good.stdout()).toBe('ok\n');
  });

  it('refuses work when it cannot list its processes (cleanup would be blind)', async () => {
    const saved = process.env.PATH;
    process.env.PATH = path.join(dir, 'no-bin-here');
    try {
      const session = serve('echo', { baseEnv: { PATH: saved ?? '/usr/bin:/bin' } });
      session.main.send(spawnFrame(dir));
      await until(session.closed, 5_000, 'close');
      expect(session.received.map((f) => f.type)).toEqual(['error', 'exit']);
      expect((session.received[0] as { message: string }).message).toMatch(
        /cannot list its processes.*: ps is not on PATH/,
      );
    } finally {
      process.env.PATH = saved;
    }
  });

  it('refuses work when the ps on PATH cannot give the listing the cleanup takes (#1545 b)', async () => {
    const saved = process.env.PATH;
    const bin = path.join(dir, 'broken-ps-bin');
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(path.join(bin, 'ps'), '#!/bin/sh\necho "ps: illegal option" >&2\nexit 1\n', { mode: 0o755 });
    process.env.PATH = `${bin}${path.delimiter}${saved ?? '/usr/bin:/bin'}`;
    try {
      const session = serve('echo', { baseEnv: { PATH: saved ?? '/usr/bin:/bin' } });
      session.main.send(spawnFrame(dir));
      await until(session.closed, 5_000, 'close');
      expect(session.received.map((f) => f.type)).toEqual(['error', 'exit']);
      expect((session.received[0] as { message: string }).message).toMatch(/cannot list its processes.*ps .*failed/);
    } finally {
      process.env.PATH = saved;
    }
  });

  it.runIf(process.platform === 'darwin')(
    'refuses work when its Perl cannot run syscall, and the refusal says why',
    async () => {
      const perl = path.join(dir, NO_SYSCALL_BIN, 'perl');
      const session = serve('echo', { perl });
      session.main.send(spawnFrame(dir));
      await until(session.closed, 5_000, 'close');
      expect(session.received.map((f) => f.type)).toEqual(['error', 'exit']);
      const { message } = session.received[0] as { message: string };
      expect(message).toMatch(/cannot list its processes/);
      expect(message).toContain(perl);
      expect(message).toMatch(/The syscall function is unimplemented/);
      expect(session.events.map((e) => e.type)).toEqual(['refused']);
    },
  );

  it.runIf(process.platform === 'darwin')(
    "uses Apple's Perl when one without syscall comes first on PATH: the session is still ended and cleared",
    async () => {
      const saved = process.env.PATH;
      process.env.PATH = `${path.join(dir, NO_SYSCALL_BIN)}${path.delimiter}${saved ?? ''}`;
      try {
        const session = serve('sessionLeaver', {
          watchMs: 60_000,
          baseEnv: { PATH: saved ?? '/usr/bin:/bin' },
          findMarked: noneMarked,
        });
        session.main.send(spawnFrame(dir));
        await until(() => session.stdout().includes('pids'), 10_000, 'pids');
        const { pids } = JSON.parse(session.stdout()) as { pids: number[] };
        session.watchAlive(pids[0]);
        await until(() => session.exit(), 15_000, 'exit');
        expect(session.exit()).toMatchObject({ type: 'exit', code: 0, signal: null, cleared: true });
        expect(session.aliveAt.get('exit')).toBe(false);
        expect(session.events.map((e) => e.type)).not.toContain('cleanup-blind');
      } finally {
        process.env.PATH = saved;
      }
    },
  );

  it.runIf(process.platform === 'darwin')(
    'no lookup of a turn runs the Perl that comes first on PATH — the marker scan included',
    async () => {
      const saved = process.env.PATH;
      const ran = path.join(dir, NO_SYSCALL_BIN, 'perl.ran');
      fs.rmSync(ran, { force: true });
      process.env.PATH = `${path.join(dir, NO_SYSCALL_BIN)}${path.delimiter}${saved ?? ''}`;
      try {
        // Every lookup is the real one. Not asked here: `cleared`, which another program of this machine can withhold.
        const session = serve('echo', { baseEnv: { PATH: saved ?? '/usr/bin:/bin' } });
        session.main.send(spawnFrame(dir));
        session.main.send({ type: 'stdin-end' });
        await until(() => session.exit(), 15_000, 'exit');
        expect(session.exit()).toMatchObject({ type: 'exit', code: 0 });
        expect(fs.existsSync(ran)).toBe(false);
      } finally {
        process.env.PATH = saved;
      }
    },
  );

  it('a CLI that closes its stdin while it keeps running: the channel fails instead of hanging', async () => {
    const session = serve('closesStdin');
    session.main.send(spawnFrame(dir));
    await until(() => session.stdout().includes('closed'), 10_000, 'closed');
    for (let i = 0; i < 20; i += 1) session.main.send({ type: 'stdin', data: toWireData(Buffer.alloc(64 * 1024, 1)) });
    await until(() => session.exit(), 10_000, 'exit');
    expect(session.received.some((f) => f.type === 'error' && /stdin/.test(f.message))).toBe(true);
    const cli = (session.events.find((e) => e.type === 'spawned') as { pid: number }).pid;
    await until(() => !isProcessAlive(cli), 5_000, 'the CLI to end');
  });

  it('ends the whole session after a normal exit — a grandchild in its own group that no watch saw — before it reports the exit', async () => {
    const session = serve('sessionLeaver', { watchMs: 60_000, findMarked: noneMarked });
    session.main.send(spawnFrame(dir));
    await until(() => session.stdout().includes('pids'), 10_000, 'pids');
    const { pids } = JSON.parse(session.stdout()) as { pids: number[] };
    session.watchAlive(pids[0]);
    await until(() => session.exit(), 15_000, 'exit');
    expect(session.exit()).toMatchObject({ type: 'exit', code: 0, signal: null, cleared: true });
    expect(session.aliveAt.get('exit')).toBe(false);
  });

  it.each([
    'kill',
    'lost channel',
  ] as const)('the %s path ends the whole session too, before any exit is reported', async (how) => {
    const session = serve('sessionHolder', { watchMs: 60_000, killGraceMs: 300, findMarked: noneMarked });
    session.main.send(spawnFrame(dir));
    await until(() => session.stdout().includes('pids'), 10_000, 'pids');
    const { pids } = JSON.parse(session.stdout()) as { pids: number[] };
    session.watchAlive(pids[0]);
    if (how === 'kill') {
      session.main.send({ type: 'kill', signal: 'SIGKILL' });
      await until(() => session.exit(), 15_000, 'exit');
      expect(session.exit()).toMatchObject({ type: 'exit', signal: 'SIGKILL', cleared: true });
      expect(session.aliveAt.get('exit')).toBe(false);
    } else {
      session.main.close('network gone');
      await until(() => !isProcessAlive(pids[0]), 10_000, 'the grandchild to end');
    }
  });

  it('when it cannot confirm the session is empty, the exit says so (the main side then keeps the session held)', async () => {
    const session = serve('echo', {
      listSession: async () => {
        throw new Error('cannot read session ids');
      },
    });
    session.main.send(spawnFrame(dir));
    session.main.send({ type: 'stdin-end' });
    await until(() => session.exit(), 15_000, 'exit');
    expect(session.exit()).toMatchObject({ type: 'exit', code: 0, signal: null, cleared: false });
  });

  it('a setsid grandchild the watch saw is ended before the exit says cleared', async () => {
    const { shown, listProcesses } = listing();
    const session = serve('setsidSleep', { watchMs: 100, findMarked: noneMarked, listProcesses });
    session.main.send(spawnFrame(dir));
    await until(() => session.stdout().includes('pids'), 10_000, 'pids');
    const { pids } = JSON.parse(session.stdout()) as { pids: number[] };
    session.watchAlive(pids[0]);
    const cli = (session.events.find((e) => e.type === 'spawned') as { pid: number }).pid;
    await until(() => shown(pids[0], cli), 10_000, 'the watch to see the grandchild under the CLI');
    session.main.send({ type: 'stdin-end' });
    await until(() => session.exit(), 15_000, 'exit');
    expect(session.exit()).toMatchObject({ cleared: true });
    expect(session.aliveAt.get('exit')).toBe(false);
  });

  it('a setsid daemon no watch saw, carrying the turn marker: found and ended before cleared — or, when its runtime hides its environment, cleared:false', async () => {
    // Whether this node's own runtime shows its environment (a hardened-runtime node — the official build — does not).
    const { spawn } = await import('node:child_process');
    const probe = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], {
      stdio: 'ignore',
      env: { ...process.env, SOMA_NODE_TURN: 'visibility-probe' },
    });
    started.add(probe.pid as number);
    await new Promise((resolve) => setTimeout(resolve, 300));
    const visible = (
      await markedProcesses('SOMA_NODE_TURN', 'visibility-probe', { since: Date.now() - 60_000 }).catch(() => [])
    ).includes(probe.pid as number);
    probe.kill('SIGKILL');
    const session = serve('setsidDaemon', { watchMs: 60_000 });
    session.main.send(spawnFrame(dir));
    await until(() => session.stdout().includes('pids'), 10_000, 'pids');
    const { pids } = JSON.parse(session.stdout()) as { pids: number[] };
    session.watchAlive(pids[0]);
    await until(() => session.exit(), 30_000, 'exit');
    if (visible) {
      expect(session.exit()).toMatchObject({ cleared: true });
      expect(session.aliveAt.get('exit')).toBe(false);
    } else {
      // An orphan from this turn whose environment is hidden: never a false "cleared".
      expect(session.exit()).toMatchObject({ cleared: false });
    }
  }, 60_000);

  it('a noted descendant that will not go away (or cannot be looked up) makes the exit cleared:false', async () => {
    let cli = 0;
    const ghost = (rows: ProcessRow[]): ProcessRow[] => [
      ...rows,
      { pid: 2_000_000_001, ppid: cli, state: 'S', started: 'never', command: 'ghost' },
    ];
    const stuck = serve('lateDaemon', { watchMs: 100, listProcesses: async () => ghost(await processTableAsync()) });
    stuck.main.send(spawnFrame(dir));
    cli = await until(
      () => (stuck.events.find((e) => e.type === 'spawned') as { pid: number } | undefined)?.pid,
      5_000,
      'spawned',
    );
    stuck.main.send({ type: 'stdin-end' });
    await until(() => stuck.exit(), 90_000, 'exit');
    expect(stuck.exit()).toMatchObject({ cleared: false });

    let calls = 0;
    const blind = serve('lateDaemon', {
      watchMs: 100,
      listProcesses: async () => {
        calls += 1;
        if (calls > 2) throw new Error('ps unavailable');
        return processTableAsync();
      },
    });
    blind.main.send(spawnFrame(dir));
    blind.main.send({ type: 'stdin-end' });
    await until(() => blind.exit(), 90_000, 'exit');
    expect(blind.exit()).toMatchObject({ cleared: false });
  }, 120_000);

  it('a noted pid that now belongs to another program (start time differs) is not signalled', async () => {
    const { spawn } = await import('node:child_process');
    const bystander = spawn('sleep', ['71'], { stdio: 'ignore' });
    started.add(bystander.pid as number);
    let cli = 0;
    let first = true;
    let shown = false;
    const session = serve('echo', {
      watchMs: 50,
      findMarked: noneMarked,
      listProcesses: async () => {
        const rows = await processTableAsync();
        if (cli !== 0) shown = true;
        // While the CLI runs the bystander's pid shows up under it; afterwards it is "another" process (new start).
        const fake = first
          ? { pid: bystander.pid as number, ppid: cli, state: 'S', started: 'earlier', command: 'sleep 71' }
          : { pid: bystander.pid as number, ppid: 1, state: 'S', started: 'later', command: 'sleep 71' };
        return [...rows.filter((r) => r.pid !== bystander.pid), fake];
      },
    });
    session.main.send(spawnFrame(dir));
    cli = await until(
      () => (session.events.find((e) => e.type === 'spawned') as { pid: number } | undefined)?.pid,
      5_000,
      'spawned',
    );
    await until(() => shown, 10_000, 'the watch to see the bystander under the CLI');
    first = false;
    session.main.send({ type: 'stdin-end' });
    await until(() => session.exit(), 15_000, 'exit');
    expect(session.exit()).toMatchObject({ cleared: true });
    expect(isProcessAlive(bystander.pid as number)).toBe(true);
  });

  it('the confirmation window covers at least the minimum number of full scans, however slow a scan is', async () => {
    expect(MIN_CONFIRMATION_SCANS).toBeGreaterThanOrEqual(3);
    let scans = 0;
    const session = serve('sessionHolder', {
      watchMs: 60_000,
      killGraceMs: 100,
      // Every scan takes 400 ms; the grandchild only goes away on the third scan after the kill.
      listSession: async (sid) => {
        scans += 1;
        await new Promise((resolve) => setTimeout(resolve, 400));
        return scans >= 6 ? [] : [sid + 1_000_000];
      },
      findMarked: noneMarked,
    });
    session.main.send(spawnFrame(dir));
    await until(() => session.stdout().includes('pids'), 10_000, 'pids');
    session.main.send({ type: 'kill', signal: 'SIGKILL' });
    await until(() => session.exit(), 30_000, 'exit');
    expect(session.exit()).toMatchObject({ cleared: true });
  });

  it('a noted descendant that is now an unreaped zombie does not hold the session', async () => {
    let cli = 0;
    let shown = false;
    const session = serve('echo', {
      watchMs: 100,
      findMarked: noneMarked,
      listProcesses: async () => {
        const rows = await processTableAsync();
        if (cli !== 0) shown = true;
        return [...rows, { pid: 2_000_000_002, ppid: cli, state: 'Z', started: 'once', command: '(zombie)' }];
      },
    });
    session.main.send(spawnFrame(dir));
    cli = await until(
      () => (session.events.find((e) => e.type === 'spawned') as { pid: number } | undefined)?.pid,
      5_000,
      'spawned',
    );
    await until(() => shown, 10_000, 'the watch to see the zombie under the CLI');
    session.main.send({ type: 'stdin-end' });
    await until(() => session.exit(), 20_000, 'exit');
    expect(session.exit()).toMatchObject({ cleared: true });
  });

  it('a marker scan that fails makes the exit cleared:false; an unrelated system binary elsewhere does not', async () => {
    const failing = serve('echo', {
      findMarked: async () => {
        throw new Error('environment of pid 4242 unreadable: scan incomplete');
      },
    });
    failing.main.send(spawnFrame(dir));
    failing.main.send({ type: 'stdin-end' });
    await until(() => failing.exit(), 15_000, 'exit');
    expect(failing.exit()).toMatchObject({ cleared: false });

    const { spawn } = await import('node:child_process');
    const unrelated = spawn('/bin/sleep', ['72'], { detached: true, stdio: 'ignore' });
    started.add(unrelated.pid as number);
    const normal = serve('echo');
    normal.main.send(spawnFrame(dir));
    normal.main.send({ type: 'stdin-end' });
    await until(() => normal.exit(), 15_000, 'exit');
    expect(normal.exit()).toMatchObject({ cleared: true });
    expect(isProcessAlive(unrelated.pid as number)).toBe(true);
  });

  it('a marker scan that fails still ends what the other scans know — a noted setsid grandchild — and says cleared:false', async () => {
    const { shown, listProcesses } = listing();
    const session = serve('setsidSleep', {
      watchMs: 100,
      listProcesses,
      findMarked: async () => {
        throw new Error('environment of pid 4242 unreadable: scan incomplete');
      },
    });
    session.main.send(spawnFrame(dir));
    await until(() => session.stdout().includes('pids'), 10_000, 'pids');
    const { pids } = JSON.parse(session.stdout()) as { pids: number[] };
    session.watchAlive(pids[0]);
    const cli = (session.events.find((e) => e.type === 'spawned') as { pid: number }).pid;
    await until(() => shown(pids[0], cli), 10_000, 'the watch to see the grandchild under the CLI');
    session.main.send({ type: 'stdin-end' });
    await until(() => session.exit(), 15_000, 'exit');
    expect(session.exit()).toMatchObject({ cleared: false });
    expect(session.aliveAt.get('exit')).toBe(false);
    expect(session.events.some((e) => e.type === 'cleanup-blind')).toBe(true);
    // Whoever ends the turn beside or after it knows whom to look for: nothing else finds a helper without the marker.
    const spawned = session.events.find((e) => e.type === 'spawned') as { noted: ReadonlyMap<number, string> };
    expect(spawned.noted.get(pids[0])).toMatch(/\d{4}/);
  });

  it('with the session unreadable, the CLI’s process group still gets SIGTERM and the whole grace before SIGKILL', async () => {
    const flag = path.join(dir, `group-term-${Date.now()}`);
    const session = serve('groupTermChild', {
      killGraceMs: 4_000,
      listSession: async () => {
        throw new Error('cannot read session ids');
      },
      // Neither the noted descendants nor the marker scan see the child: only its process group reaches it.
      listProcesses: async () => (await processTableAsync()).filter((r) => !r.command.includes(flag)),
      findMarked: async () => [],
    });
    session.main.send(spawnFrame(dir, { args: [flag] }));
    await until(() => session.stdout().includes('pids'), 10_000, 'pids');
    const { pids } = JSON.parse(session.stdout()) as { pids: number[] };
    session.watchAlive(pids[0]);
    await until(() => fs.existsSync(`${flag}.ready`), 10_000, 'the child to be ready');
    session.main.send({ type: 'stdin-end' });
    await until(() => session.exit(), 15_000, 'exit');
    expect(session.exit()).toMatchObject({ cleared: false });
    expect(session.aliveAt.get('exit')).toBe(false);
    expect(fs.readFileSync(flag, 'utf8')).toBe('TERM');
  });

  it('a descendant a slow snapshot finds only after the CLI exited gets the same SIGTERM and grace, and is waited for', async () => {
    const flag = path.join(dir, `term-${Date.now()}`);
    let armed = false;
    let blocked = false;
    let open: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const session = serve('termChild', {
      watchMs: 50,
      killGraceMs: 2_000,
      // Only the noted descendants can find the child (its own session; no marker scan): what a snapshot sees is all.
      findMarked: async () => [],
      listProcesses: async () => {
        const rows = await processTableAsync();
        // The child's own row (its command line carries the flag and its `.ready` file; the CLI's carries the flag only).
        const isChild = (r: ProcessRow) => r.command.includes(flag) && r.command.includes('.ready');
        if (!armed) return rows.filter((r) => !isChild(r));
        if (!blocked && rows.some(isChild)) {
          // Taken while the CLI runs, answered only after it exited.
          blocked = true;
          await gate;
        }
        return rows;
      },
    });
    session.main.send(spawnFrame(dir, { args: [flag] }));
    await until(() => session.stdout().includes('pids'), 10_000, 'pids');
    const { pids } = JSON.parse(session.stdout()) as { pids: number[] };
    session.watchAlive(pids[0]);
    await until(() => fs.existsSync(`${flag}.ready`), 10_000, 'the child to be ready');
    armed = true;
    await until(() => blocked, 10_000, 'a snapshot in flight');
    const cli = (session.events.find((e) => e.type === 'spawned') as { pid: number }).pid;
    session.main.send({ type: 'stdin-end' });
    await until(() => !isProcessAlive(cli), 10_000, 'the CLI to exit');
    // Longer than the confirmation scans take: only waiting for the snapshot can find the child.
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    open();
    await until(() => session.exit(), 15_000, 'exit');
    expect(session.exit()).toMatchObject({ code: 0, cleared: true });
    expect(session.aliveAt.get('exit')).toBe(false);
    expect(fs.readFileSync(flag, 'utf8')).toBe('TERM');
  });

  it('RN-6 — on the CLI’s own exit the cleanup is announced before its first signal: a paused child continued then gets SIGCONT before SIGTERM', async () => {
    const flag = path.join(dir, `paused-${Date.now()}`);
    let child = 0;
    const order: string[] = [];
    const session = serve('pausedChild', {
      killGraceMs: 1_500,
      onEvent: (event) => {
        order.push(event.type);
        // What the node agent does for the turn's paused processes (`turn-processes.ts` release): continue them.
        if (event.type === 'cleanup-starting' && child) process.kill(child, 'SIGCONT');
      },
    });
    session.main.send(spawnFrame(dir, { args: [flag] }));
    await until(() => session.stdout().includes('pids'), 10_000, 'pids');
    child = (JSON.parse(session.stdout()) as { pids: number[] }).pids[0];
    await until(() => fs.existsSync(`${flag}.ready`), 10_000, 'the child to be ready');
    // A person paused it on the dashboard.
    process.kill(child, 'SIGSTOP');
    await new Promise((resolve) => setTimeout(resolve, 100));
    session.main.send({ type: 'stdin-end' });
    await until(() => session.exit(), 15_000, 'exit');
    expect(order).toContain('cleanup-starting');
    expect(order.indexOf('cleanup-starting')).toBeLessThan(order.indexOf('exited'));
    // Continued first, so it heard the SIGTERM and ended on it (a stopped process would only meet the SIGKILL).
    expect(fs.existsSync(flag) ? fs.readFileSync(flag, 'utf8') : '').toBe('CONT\nTERM\n');
    // (Whether the cleanup could confirm the session empty is the other tests' — on a loaded host it may time out.)
    expect(session.exit()).toMatchObject({ code: 0 });
  });

  it('one empty scan is not a confirmation: a process the first scan missed is still found and ended before cleared', async () => {
    const { spawn } = await import('node:child_process');
    const missed = spawn('sleep', ['73'], { detached: true, stdio: 'ignore' });
    started.add(missed.pid as number);
    let scans = 0;
    const session = serve('echo', {
      // The first read misses it (a handoff between enumeration and inspection); later reads see it while it runs.
      findMarked: async () => {
        scans += 1;
        return scans >= 2 && isProcessAlive(missed.pid as number) ? [missed.pid as number] : [];
      },
    });
    session.main.send(spawnFrame(dir));
    session.watchAlive(missed.pid as number);
    session.main.send({ type: 'stdin-end' });
    await until(() => session.exit(), 15_000, 'exit');
    expect(session.exit()).toMatchObject({ code: 0, cleared: true });
    expect(session.aliveAt.get('exit')).toBe(false);
  });

  it('after a signal too: an empty read between two that find a survivor is not a confirmation', async () => {
    const { spawn } = await import('node:child_process');
    // Ignores SIGTERM: only the SIGKILL after the grace ends it.
    const stubborn = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], {
      detached: true,
      stdio: 'ignore',
    });
    started.add(stubborn.pid as number);
    await new Promise((resolve) => setTimeout(resolve, 300));
    let scans = 0;
    const session = serve('echo', {
      killGraceMs: 500,
      findMarked: async () => {
        scans += 1;
        // The read right after SIGTERM misses it once.
        return scans !== 2 && isProcessAlive(stubborn.pid as number) ? [stubborn.pid as number] : [];
      },
    });
    session.main.send(spawnFrame(dir));
    session.watchAlive(stubborn.pid as number);
    session.main.send({ type: 'stdin-end' });
    await until(() => session.exit(), 20_000, 'exit');
    expect(session.exit()).toMatchObject({ code: 0, cleared: true });
    expect(session.aliveAt.get('exit')).toBe(false);
  });

  it('cleared:true takes MIN_CONFIRMATION_SCANS complete empty scans in a row', async () => {
    let scans = 0;
    const session = serve('echo', {
      findMarked: async () => {
        scans += 1;
        return [];
      },
    });
    session.main.send(spawnFrame(dir));
    session.main.send({ type: 'stdin-end' });
    await until(() => session.exit(), 15_000, 'exit');
    expect(session.exit()).toMatchObject({ code: 0, cleared: true });
    expect(scans).toBeGreaterThanOrEqual(MIN_CONFIRMATION_SCANS);
  });

  it('once the cleanup after a lost channel is confirmed, the pending session kill is cancelled (a reused pid is never signalled)', async () => {
    const sessionReads: number[] = [];
    let exitedAt = 0;
    const session = serve('termGraceful', {
      killGraceMs: 3_000,
      listSession: async (sid) => {
        sessionReads.push(Date.now());
        const { sessionMembers } = await import('../process-tree');
        return sessionMembers(sid);
      },
    });
    session.main.send(spawnFrame(dir));
    await until(() => session.stdout().includes('ready'), 10_000, 'ready');
    session.main.close('network gone');
    await until(() => session.events.some((e) => e.type === 'exited'), 10_000, 'the CLI to exit');
    exitedAt = Date.now();
    await new Promise((resolve) => setTimeout(resolve, 3_500));
    expect(sessionReads.filter((at) => at > exitedAt)).toEqual([]);
  });

  it('a marker scan that is incomplete still hands over what it found: those processes are ended, cleared:false', async () => {
    const { spawn } = await import('node:child_process');
    const daemon = spawn('sleep', ['74'], { detached: true, stdio: 'ignore' });
    started.add(daemon.pid as number);
    const session = serve('echo', {
      findMarked: async () => {
        throw new IncompleteScanError('scan incomplete: the environment of pid 4242 is unreadable', [
          daemon.pid as number,
        ]);
      },
    });
    session.main.send(spawnFrame(dir));
    session.watchAlive(daemon.pid as number);
    session.main.send({ type: 'stdin-end' });
    await until(() => session.exit(), 15_000, 'exit');
    expect(session.exit()).toMatchObject({ cleared: false });
    expect(session.aliveAt.get('exit')).toBe(false);
  });

  it('a protocol violation after the CLI started fails the channel and ends the CLI tree, detached children included', async () => {
    const session = serve('tree', { killGraceMs: 300 });
    session.main.send(spawnFrame(dir));
    await until(() => session.stdout().includes('pids'), 10_000, 'pids');
    const { pids } = JSON.parse(session.stdout()) as { pids: number[] };
    const cli = (session.events.find((e) => e.type === 'spawned') as { pid: number }).pid;
    session.main.send({ type: 'stdout', data: '' });
    await until(session.closed, 5_000, 'close');
    expect(session.received.some((f) => f.type === 'error' && /protocol/.test(f.message))).toBe(true);
    await until(() => [cli, ...pids].every((p) => !isProcessAlive(p)), 10_000, 'the CLI tree to end');
  });

  it('a process that replaces the last one right after the SIGKILL is still ended, and cleared:true follows', async () => {
    const { spawn } = await import('node:child_process');
    // Ignores SIGTERM: only SIGKILL ends it. When it is gone, its replacement shows up (as a fork that outlives it).
    const first = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], {
      detached: true,
      stdio: 'ignore',
    });
    started.add(first.pid as number);
    await new Promise((resolve) => setTimeout(resolve, 300));
    let replacement: number | undefined;
    const session = serve('echo', {
      killGraceMs: 300,
      cleanupDeadlineMs: 20_000,
      findMarked: async () => {
        if (isProcessAlive(first.pid as number)) return [first.pid as number];
        if (replacement === undefined) {
          const next = spawn('sleep', ['75'], { detached: true, stdio: 'ignore' });
          replacement = next.pid as number;
          started.add(replacement);
        }
        return isProcessAlive(replacement) ? [replacement] : [];
      },
    });
    session.main.send(spawnFrame(dir));
    session.main.send({ type: 'stdin-end' });
    await until(() => replacement !== undefined, 15_000, 'the replacement');
    session.watchAlive(replacement as number);
    await until(() => session.exit(), 20_000, 'exit');
    expect(session.exit()).toMatchObject({ code: 0, cleared: true });
    expect(session.aliveAt.get('exit')).toBe(false);
  }, 40_000);

  it('a process seen once and then hidden from every lookup is still ended before cleared', async () => {
    const { spawn } = await import('node:child_process');
    const stubborn = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], {
      detached: true,
      stdio: 'ignore',
    });
    started.add(stubborn.pid as number);
    await new Promise((resolve) => setTimeout(resolve, 300));
    let calls = 0;
    const session = serve('echo', {
      killGraceMs: 300,
      findMarked: async () => {
        calls += 1;
        return calls === 1 ? [stubborn.pid as number] : [];
      },
    });
    session.main.send(spawnFrame(dir));
    session.watchAlive(stubborn.pid as number);
    session.main.send({ type: 'stdin-end' });
    await until(() => session.exit(), 20_000, 'exit');
    expect(session.exit()).toMatchObject({ code: 0, cleared: true });
    expect(session.aliveAt.get('exit')).toBe(false);
  }, 30_000);

  it('the same, when the list of the scan that found it missed it: its start time is read before its SIGTERM', async () => {
    const { spawn } = await import('node:child_process');
    const stubborn = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], {
      detached: true,
      stdio: 'ignore',
    });
    started.add(stubborn.pid as number);
    await new Promise((resolve) => setTimeout(resolve, 300));
    let calls = 0;
    const session = serve('echo', {
      killGraceMs: 300,
      cleanupDeadlineMs: 6_000,
      // Lists taken before the marker scan has found it leave it out (it started after `ps` read the table).
      listProcesses: async () => {
        const hide = calls === 0;
        const rows = await processTableAsync();
        return hide ? rows.filter((r) => r.pid !== stubborn.pid) : rows;
      },
      findMarked: async () => {
        calls += 1;
        return calls === 1 ? [stubborn.pid as number] : [];
      },
    });
    session.main.send(spawnFrame(dir));
    session.watchAlive(stubborn.pid as number);
    session.main.send({ type: 'stdin-end' });
    await until(() => session.exit(), 20_000, 'exit');
    expect(session.exit()).toMatchObject({ code: 0, cleared: true });
    expect(session.aliveAt.get('exit')).toBe(false);
  }, 30_000);

  it('a target that is another program by the time of its signal (start time changed) is not signalled', async () => {
    const { spawn } = await import('node:child_process');
    const bystander = spawn('sleep', ['77'], { detached: true, stdio: 'ignore' });
    started.add(bystander.pid as number);
    let phase = 0;
    const session = serve('echo', {
      watchMs: 60_000,
      // First read: the bystander as the turn's process; every read after the marker scan: a later start time.
      listProcesses: async () => {
        const started = phase >= 1 ? 'Mon Nov 30 23:59:59 2026' : 'Mon Nov 30 00:00:01 2026';
        const rows = await processTableAsync();
        return rows.map((r) => (r.pid === bystander.pid ? { ...r, started } : r));
      },
      findMarked: async () => {
        phase += 1;
        return phase === 1 ? [bystander.pid as number] : [];
      },
    });
    session.main.send(spawnFrame(dir));
    session.main.send({ type: 'stdin-end' });
    await until(() => session.exit(), 15_000, 'exit');
    expect(session.exit()).toMatchObject({ code: 0, cleared: true });
    expect(isProcessAlive(bystander.pid as number)).toBe(true);
  });

  it.each([
    ['every process list fails from then on (the scan’s and the re-read before a signal)', 'after'],
    ['its start time was never read (the lists failed while it was found) and no lookup finds it now', 'before'],
  ] as const)(
    'a past target nothing vouches for any more gets no signal of its own, cleared:false — %s',
    async (_label, listsFail) => {
      const { spawn } = await import('node:child_process');
      const flag = path.join(dir, `reused-${listsFail}-${Date.now()}`);
      // The turn's process until its SIGTERM (which it ignores and notes); from then on its pid stands for an unrelated
      // program the OS gave the same pid: no session or marker lookup finds it.
      const body = `const fs = require('node:fs'); process.on('SIGTERM', () => fs.writeFileSync(${JSON.stringify(flag)}, 'TERM')); fs.writeFileSync(${JSON.stringify(`${flag}.ready`)}, ''); setInterval(() => {}, 1000);`;
      const bystander = spawn(process.execPath, ['-e', body], { detached: true, stdio: 'ignore' });
      started.add(bystander.pid as number);
      await until(() => fs.existsSync(`${flag}.ready`), 10_000, 'the bystander to be ready');
      const session = serve('echo', {
        killGraceMs: 300,
        listProcesses: async () => {
          if (fs.existsSync(flag) === (listsFail === 'after')) throw new Error('ps unavailable');
          return processTableAsync();
        },
        findMarked: async () => (fs.existsSync(flag) ? [] : [bystander.pid as number]),
      });
      session.main.send(spawnFrame(dir));
      session.main.send({ type: 'stdin-end' });
      await until(() => session.exit(), 20_000, 'exit');
      expect(fs.readFileSync(flag, 'utf8')).toBe('TERM');
      expect(session.exit()).toMatchObject({ code: 0, cleared: false });
      expect(isProcessAlive(bystander.pid as number)).toBe(true);
    },
    30_000,
  );

  /** A detached process that ignores SIGTERM and writes when it got it (ms since epoch) to `flag`; ready once `flag.ready` exists. */
  const termNoter = async (flag: string) => {
    const { spawn } = await import('node:child_process');
    const body = `const fs = require('node:fs'); process.on('SIGTERM', () => fs.writeFileSync(${JSON.stringify(flag)}, String(Date.now()))); fs.writeFileSync(${JSON.stringify(`${flag}.ready`)}, ''); setInterval(() => {}, 1000);`;
    const child = spawn(process.execPath, ['-e', body], { detached: true, stdio: 'ignore' });
    started.add(child.pid as number);
    let diedAt = 0;
    child.on('exit', () => {
      diedAt = Date.now();
    });
    await until(() => fs.existsSync(`${flag}.ready`), 10_000, 'the SIGTERM noter to be ready');
    return { pid: child.pid as number, diedAt: () => diedAt };
  };

  it('a slow identity read right before a SIGTERM does not shorten the grace: SIGKILL comes the whole grace after the signal', async () => {
    const flag = path.join(dir, `slow-reread-${Date.now()}`);
    const stubborn = await termNoter(flag);
    let reported = false;
    let slowNext = false;
    const session = serve('echo', {
      killGraceMs: 3_000,
      // The read right before its SIGTERM (the first after the marker scan found it) takes 2.5 s; every other is quick.
      listProcesses: async () => {
        if (slowNext) {
          slowNext = false;
          await new Promise((resolve) => setTimeout(resolve, 2_500));
        }
        return processTableAsync();
      },
      findMarked: async () => {
        if (stubborn.diedAt()) return [];
        if (!reported) {
          reported = true;
          slowNext = true;
        }
        return [stubborn.pid];
      },
    });
    session.main.send(spawnFrame(dir));
    session.main.send({ type: 'stdin-end' });
    await until(() => session.exit(), 25_000, 'exit');
    expect(session.exit()).toMatchObject({ code: 0, cleared: true });
    expect(stubborn.diedAt()).toBeGreaterThan(0);
    expect(stubborn.diedAt() - Number(fs.readFileSync(flag, 'utf8'))).toBeGreaterThanOrEqual(2_700);
  }, 40_000);

  it('the same for the process group (a lookup failed): its SIGTERM grace starts when that SIGTERM goes out', async () => {
    const flag = path.join(dir, `group-slow-${Date.now()}`);
    const stubborn = await termNoter(path.join(dir, `group-slow-stubborn-${Date.now()}`));
    let reported = false;
    let slowNext = false;
    const session = serve('groupTermChild', {
      killGraceMs: 3_000,
      listSession: async () => {
        throw new Error('cannot read session ids');
      },
      // The group child (1.5 s from SIGTERM to its end) is seen by no lookup: only its process group reaches it. The
      // read before the SIGTERMs — the first after the marker scan found a target — takes 2.5 s.
      listProcesses: async () => {
        if (slowNext) {
          slowNext = false;
          await new Promise((resolve) => setTimeout(resolve, 2_500));
        }
        return (await processTableAsync()).filter((r) => !r.command.includes(flag));
      },
      findMarked: async () => {
        if (stubborn.diedAt()) return [];
        if (!reported) {
          reported = true;
          slowNext = true;
        }
        return [stubborn.pid];
      },
    });
    session.main.send(spawnFrame(dir, { args: [flag] }));
    await until(() => session.stdout().includes('pids'), 10_000, 'pids');
    await until(() => fs.existsSync(`${flag}.ready`), 10_000, 'the group child to be ready');
    session.main.send({ type: 'stdin-end' });
    await until(() => session.exit(), 25_000, 'exit');
    expect(session.exit()).toMatchObject({ cleared: false });
    expect(fs.existsSync(flag) && fs.readFileSync(flag, 'utf8')).toBe('TERM');
  }, 40_000);

  it('a turn that keeps producing new processes past the cleanup deadline exits cleared:false, in time', async () => {
    const { spawn } = await import('node:child_process');
    const respawned: number[] = [];
    let exitedAt = 0;
    const session = serve('echo', {
      killGraceMs: 200,
      cleanupDeadlineMs: 2_000,
      findMarked: async () => {
        const next = spawn('sleep', ['76'], { detached: true, stdio: 'ignore' });
        respawned.push(next.pid as number);
        started.add(next.pid as number);
        return respawned.filter(isProcessAlive);
      },
    });
    session.main.send(spawnFrame(dir));
    session.main.send({ type: 'stdin-end' });
    const cli = await until(
      () => (session.events.find((e) => e.type === 'spawned') as { pid: number } | undefined)?.pid,
      5_000,
      'spawned',
    );
    await until(() => !isProcessAlive(cli), 10_000, 'the CLI to exit');
    exitedAt = Date.now();
    await until(() => session.exit(), 15_000, 'exit');
    expect(session.exit()).toMatchObject({ code: 0, cleared: false });
    expect(Date.now() - exitedAt).toBeLessThan(2_000 + 6_000);
  }, 40_000);

  it('what a descendant writes late in the cleanup grace still reaches the main side, before the exit', async () => {
    const session = serve('lastWords', { killGraceMs: 3_000, findMarked: noneMarked });
    session.main.send(spawnFrame(dir));
    await until(() => session.stdout().includes('child ready'), 10_000, 'the child to be ready');
    session.main.send({ type: 'stdin-end' });
    await until(() => session.exit(), 20_000, 'exit');
    const stderrText = Buffer.concat(
      session.received.filter((f) => f.type === 'stderr').map((f) => fromWireData((f as { data: string }).data)),
    ).toString();
    expect(stderrText).toContain('last words');
    const lastStderr = session.received.map((f) => f.type).lastIndexOf('stderr');
    expect(lastStderr).toBeLessThan(session.received.findIndex((f) => f.type === 'exit'));
    expect(session.exit()).toMatchObject({ code: 0, cleared: true });
  }, 30_000);

  it('a peer that stops reading: the queue never grows past the hard cap, and the turn fails', async () => {
    const session = serve('stderrFlood', { backlogHighBytes: 512 * 1024, backlogTimeoutMs: 60_000 });
    session.node.countQueued = true;
    session.main.send(spawnFrame(dir));
    await until(() => session.events.some((e) => e.type === 'spawned'), 10_000, 'spawned');
    const cli = (session.events.find((e) => e.type === 'spawned') as { pid: number }).pid;
    await until(() => !isProcessAlive(cli), 15_000, 'the CLI to end');
    expect(session.node.isClosed).toBe(true);
    expect(session.node.maxQueued).toBeLessThanOrEqual(2 * 512 * 1024 + 128 * 1024);
  });

  it('a stderr-only flood over the send backlog bound fails the turn too', async () => {
    const session = serve('stderrFlood', {
      backlogHighBytes: 1024 * 1024,
      backlogTimeoutMs: 300,
      backlogHardBytes: 64 * 1024 * 1024,
    });
    session.main.send(spawnFrame(dir));
    await until(() => session.received.some((f) => f.type === 'stderr'), 10_000, 'first stderr');
    session.node.bufferedAmount = 8 * 1024 * 1024;
    await until(() => session.exit(), 10_000, 'exit');
    expect(session.received.some((f) => f.type === 'error' && /backlog/.test(f.message))).toBe(true);
  });

  it('holds the CLI’s stdout while its own send backlog is over the bound, resumes below it', async () => {
    const session = serve('flood', {
      backlogHighBytes: 1024 * 1024,
      backlogTimeoutMs: 60_000,
      backlogHardBytes: 64 * 1024 * 1024,
    });
    session.main.send(spawnFrame(dir));
    await until(() => session.received.some((f) => f.type === 'stdout'), 10_000, 'first stdout');
    session.node.bufferedAmount = 8 * 1024 * 1024;
    await new Promise((resolve) => setTimeout(resolve, 300));
    const held = session.stdout().length;
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(session.stdout().length).toBe(held);
    expect(session.exit()).toBeUndefined();
    session.node.bufferedAmount = 0;
    await until(() => session.exit(), 20_000, 'exit');
    expect(session.stdout().length).toBe(65536 * 64);
  });

  // RN-10b (review round 1 of #1679, G9) — while the turn link waits for its connection, what it holds is a replay
  // backlog for the window, not a slow peer: stdout is held, the turn is not ended for it.
  it('a replay backlog while the link waits (past the backlog time and the hard cap) holds stdout, never ends the turn', async () => {
    const session = serve('flood', {
      backlogHighBytes: 1024 * 1024,
      backlogTimeoutMs: 300,
      backlogHardBytes: 2 * 1024 * 1024,
    });
    session.main.send(spawnFrame(dir));
    await until(() => session.received.some((f) => f.type === 'stdout'), 10_000, 'first stdout');
    session.node.waiting = true;
    session.node.bufferedAmount = 8 * 1024 * 1024;
    await new Promise((resolve) => setTimeout(resolve, 900));
    expect(session.exit()).toBeUndefined();
    expect(session.received.some((f) => f.type === 'error')).toBe(false);
    // The connection is back: the backlog drains and the turn goes on to its end.
    session.node.waiting = false;
    session.node.bufferedAmount = 0;
    await until(() => session.exit(), 20_000, 'exit');
    expect(session.exit()).toMatchObject({ code: 0 });
    expect(session.stdout().length).toBe(65536 * 64);
  });

  it('a send backlog that stays over the bound too long fails the turn', async () => {
    const session = serve('flood', {
      backlogHighBytes: 1024 * 1024,
      backlogTimeoutMs: 300,
      backlogHardBytes: 64 * 1024 * 1024,
    });
    session.main.send(spawnFrame(dir));
    await until(() => session.received.some((f) => f.type === 'stdout'), 10_000, 'first stdout');
    session.node.bufferedAmount = 8 * 1024 * 1024;
    await until(() => session.exit(), 10_000, 'exit');
    expect(session.received.some((f) => f.type === 'error' && /backlog/.test(f.message))).toBe(true);
  });

  it('SIGKILL ends the whole CLI tree, children in other process groups included', async () => {
    const session = serve('tree');
    session.main.send(spawnFrame(dir));
    await until(() => session.stdout().includes('pids'), 10_000, 'pids');
    const { pids } = JSON.parse(session.stdout()) as { pids: number[] };
    expect(pids.every(isProcessAlive)).toBe(true);
    session.main.send({ type: 'kill', signal: 'SIGKILL' });
    await until(() => session.exit(), 10_000, 'exit');
    expect(session.exit()).toMatchObject({ type: 'exit', code: null, signal: 'SIGKILL' });
    await until(() => pids.every((pid) => !isProcessAlive(pid)), 5_000, 'the children to end');
    const spawned = session.events.find((e) => e.type === 'spawned') as { pid: number };
    expect(isProcessAlive(spawned.pid)).toBe(false);
  });

  it('a lost channel ends the CLI tree: SIGTERM, then SIGKILL after the grace for what ignores it', async () => {
    const session = serve('tree', { killGraceMs: 300 });
    session.main.send(spawnFrame(dir, { args: ['stubborn'] }));
    await until(() => session.stdout().includes('pids'), 10_000, 'pids');
    const { pids } = JSON.parse(session.stdout()) as { pids: number[] };
    const cli = (session.events.find((e) => e.type === 'spawned') as { pid: number }).pid;
    const lostAt = Date.now();
    session.main.close('network gone');
    await until(() => !isProcessAlive(cli) && pids.every((pid) => !isProcessAlive(pid)), 5_000, 'the tree to end');
    expect(Date.now() - lostAt).toBeGreaterThanOrEqual(250);
    expect(session.events.map((e) => e.type)).toContain('channel-lost');
  });

  it('a lost channel asks the CLI to stop first (SIGTERM): one that honours it ends well before the grace runs out', async () => {
    const session = serve('termGraceful', { killGraceMs: 3_000 });
    session.main.send(spawnFrame(dir));
    await until(() => session.stdout().includes('ready'), 10_000, 'ready');
    const cli = (session.events.find((e) => e.type === 'spawned') as { pid: number }).pid;
    const lostAt = Date.now();
    session.main.close('network gone');
    await until(() => !isProcessAlive(cli), 5_000, 'the CLI to end');
    expect(Date.now() - lostAt).toBeLessThan(2_000);
  });

  it('after the CLI exits, what it left in its process group is ended too', async () => {
    const session = serve('leaver');
    session.main.send(spawnFrame(dir));
    await until(() => session.exit(), 10_000, 'exit');
    const { pids } = JSON.parse(session.stdout()) as { pids: number[] };
    await until(() => pids.every((pid) => !isProcessAlive(pid)), 5_000, 'the leftover to end');
    expect(session.exit()).toMatchObject({ type: 'exit', code: 0, signal: null });
  });
});
