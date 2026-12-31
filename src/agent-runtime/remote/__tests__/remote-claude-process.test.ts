/**
 * `RemoteClaudeProcess` against a scripted channel (#1526): the SDK's `SpawnedProcess` contract kept over frames —
 * exactly one 'exit', at most one 'error', stderr always consumed, stdout flow control, kill and abort as frames, and
 * a channel that goes away ending the process instead of leaving the turn waiting.
 */
import { getEventListeners } from 'node:events';
import type { SpawnOptions } from '@anthropic-ai/claude-agent-sdk';
import { isNodeConnectionLost, isNodeTurnUndelivered } from '@soma/common/node-connection';
import type { ChannelClose, FrameChannel } from '@soma/remote-node/channel';
import type { Frame } from '@soma/remote-node/frames';
import { describe, expect, it, vi } from 'vitest';
import { createRemoteProcessFactory, RemoteClaudeProcess } from '../remote-claude-process';

interface ScriptedChannel {
  readonly channel: FrameChannel;
  readonly sent: Frame[];
  deliver(frame: Frame): void;
  /** The peer or the network ends the channel. */
  drop(reason?: string): void;
  close(info: ChannelClose): void;
  readonly closedLocally: () => boolean;
}

function scriptedChannel(): ScriptedChannel {
  const sent: Frame[] = [];
  const frameListeners: Array<(frame: Frame) => void> = [];
  const closeListeners: Array<(info: ChannelClose) => void> = [];
  let closed = false;
  let closedLocally = false;
  const end = (info: ChannelClose) => {
    if (closed) return;
    closed = true;
    for (const listener of closeListeners) listener(info);
  };
  return {
    sent,
    channel: {
      send(frame) {
        if (closed) return false;
        sent.push(frame);
        return true;
      },
      onFrame: (listener) => void frameListeners.push(listener),
      onClose: (listener) => void closeListeners.push(listener),
      close(reason) {
        closedLocally = true;
        end({ initiatedLocally: true, reason: reason ?? 'closed' });
      },
      get isClosed() {
        return closed;
      },
    },
    deliver: (frame) => {
      for (const listener of frameListeners) listener(frame);
    },
    drop: (reason = 'connection lost') => end({ initiatedLocally: false, reason }),
    close: (info) => end(info),
    closedLocally: () => closedLocally,
  };
}

const b64 = (value: string | Buffer) => Buffer.from(value).toString('base64');

function newProcess(
  overrides: {
    onStderr?: (data: string) => void;
    signal?: AbortSignal;
    killExitDeadlineMs?: number;
    maxBufferedStdout?: number;
  } = {},
) {
  const scripted = scriptedChannel();
  const process = new RemoteClaudeProcess({
    killExitDeadlineMs: overrides.killExitDeadlineMs,
    maxBufferedStdout: overrides.maxBufferedStdout,
    channel: scripted.channel,
    spawn: {
      cwd: '/node/work',
      args: ['--print'],
      env: { DISABLE_AUTO_COMPACT: '1' },
      cliVersion: '9.9.9',
      turnId: 't-1',
    },
    onStderr: overrides.onStderr,
    signal: overrides.signal,
  });
  const exits: Array<[number | null, NodeJS.Signals | null]> = [];
  const errors: Error[] = [];
  process.on('exit', (code, signal) => exits.push([code, signal]));
  process.on('error', (error) => errors.push(error));
  return { process, ...scripted, exits, errors };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

describe('RemoteClaudeProcess', () => {
  it('starts with the spawn frame, synchronously, and carries no command', () => {
    const { sent, process } = newProcess();
    expect(sent[0]).toEqual({
      type: 'spawn',
      cwd: '/node/work',
      args: ['--print'],
      env: { DISABLE_AUTO_COMPACT: '1' },
      cliVersion: '9.9.9',
      turnId: 't-1',
    });
    expect(process.remote).toBe(true);
    expect(process.pid).toBeUndefined();
    expect(process.exitCode).toBeNull();
    expect(process.killed).toBe(false);
  });

  it('sends stdin as ordered frames of bounded size, then stdin EOF', async () => {
    const { sent, process } = newProcess();
    const big = Buffer.alloc(150 * 1024, 7);
    process.stdin.write('hello\n');
    process.stdin.write(big);
    process.stdin.end();
    await flush();
    const stdin = sent.filter((f) => f.type === 'stdin') as Array<{ data: string }>;
    for (const frame of stdin) expect(Buffer.from(frame.data, 'base64').length).toBeLessThanOrEqual(64 * 1024);
    expect(Buffer.concat(stdin.map((f) => Buffer.from(f.data, 'base64')))).toEqual(
      Buffer.concat([Buffer.from('hello\n'), big]),
    );
    expect(sent[sent.length - 1]).toEqual({ type: 'stdin-end' });
  });

  it('delivers stdout frames in order and ends stdout on exit', async () => {
    const { process, deliver } = newProcess();
    const chunks: string[] = [];
    process.stdout.on('data', (chunk: Buffer) => chunks.push(chunk.toString()));
    const ended = new Promise((resolve) => process.stdout.once('end', resolve));
    deliver({ type: 'stdout', data: b64('{"a":1}\n') });
    deliver({ type: 'stdout', data: b64('{"b":2}\n') });
    deliver({ type: 'exit', code: 0, signal: null });
    await ended;
    expect(chunks.join('')).toBe('{"a":1}\n{"b":2}\n');
  });

  it('asks the node to pause stdout once its buffer is full, and to resume when it is read', async () => {
    const { process, deliver, sent } = newProcess();
    const chunk = b64(Buffer.alloc(40 * 1024, 1));
    for (let i = 0; i < 6; i += 1) deliver({ type: 'stdout', data: chunk });
    const flows = () => sent.filter((f) => f.type === 'flow');
    expect(flows()).toEqual([{ type: 'flow', state: 'pause' }]);
    let read = 0;
    process.stdout.on('data', (buffer: Buffer) => {
      read += buffer.length;
    });
    await flush();
    expect(read).toBe(6 * 40 * 1024);
    expect(flows()).toEqual([
      { type: 'flow', state: 'pause' },
      { type: 'flow', state: 'resume' },
    ]);
  });

  it('always consumes stderr, even while stdout is held back, and decodes UTF-8 split across frames', () => {
    const seen: string[] = [];
    const { deliver } = newProcess({ onStderr: (data) => seen.push(data) });
    for (let i = 0; i < 8; i += 1) deliver({ type: 'stdout', data: b64(Buffer.alloc(64 * 1024, 2)) });
    const megabyte = 'x'.repeat(1024 * 1024);
    for (let i = 0; i < 10; i += 1) deliver({ type: 'stderr', data: b64(megabyte) });
    const word = Buffer.from('한글');
    deliver({ type: 'stderr', data: b64(word.subarray(0, 2)) });
    deliver({ type: 'stderr', data: b64(word.subarray(2)) });
    expect(seen.join('').length).toBe(10 * 1024 * 1024 + 2);
    expect(seen.join('').endsWith('한글')).toBe(true);
  });

  it('reports exit exactly once, with the status the node gave, and closes its channel', async () => {
    const { process, deliver, exits, closedLocally } = newProcess();
    process.stdout.resume();
    deliver({ type: 'exit', code: 0, signal: null });
    deliver({ type: 'exit', code: 1, signal: null });
    await flush();
    expect(exits).toEqual([[0, null]]);
    expect(process.exitCode).toBe(0);
    expect(process.signalCode).toBeNull();
    expect(closedLocally()).toBe(true);
  });

  it('reports a signal exit through signalCode', () => {
    const { process, deliver, exits } = newProcess();
    process.stdout.resume();
    deliver({ type: 'exit', code: null, signal: 'SIGKILL' });
    expect(exits).toEqual([[null, 'SIGKILL']]);
    expect(process.exitCode).toBeNull();
    expect(process.signalCode).toBe('SIGKILL');
  });

  it('reports a node error once, then the exit', () => {
    const { deliver, errors, exits } = newProcess();
    deliver({ type: 'error', message: 'working directory /x does not exist on this node' });
    deliver({ type: 'error', message: 'second' });
    deliver({ type: 'exit', code: null, signal: null });
    expect(errors.map((e) => e.message)).toEqual(['working directory /x does not exist on this node']);
    expect(exits).toHaveLength(1);
  });

  it('kill sends a kill frame and marks the process killed; after exit it is a no-op', () => {
    const { process, deliver, sent } = newProcess();
    expect(process.kill('SIGTERM')).toBe(true);
    expect(process.killed).toBe(true);
    expect(sent[sent.length - 1]).toEqual({ type: 'kill', signal: 'SIGTERM' });
    process.stdout.resume();
    deliver({ type: 'exit', code: 143, signal: null });
    const count = sent.length;
    expect(process.kill('SIGKILL')).toBe(false);
    expect(sent.length).toBe(count);
  });

  it('the SDK’s forwarded abort kills the remote CLI with SIGTERM, like a local spawn({ signal })', () => {
    const controller = new AbortController();
    const { sent } = newProcess({ signal: controller.signal });
    controller.abort();
    expect(sent[sent.length - 1]).toEqual({ type: 'kill', signal: 'SIGTERM' });
  });

  it('lets go of the abort signal when it exits (a signal shared by many spawns keeps no listener per finished process)', () => {
    const controller = new AbortController();
    for (let i = 0; i < 20; i += 1) {
      const { process, deliver } = newProcess({ signal: controller.signal });
      process.stdout.resume();
      deliver({ type: 'exit', code: 0, signal: null });
    }
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
  });

  it('an abort after the exit sends nothing', () => {
    const controller = new AbortController();
    const { sent, deliver, process } = newProcess({ signal: controller.signal });
    process.stdout.resume();
    deliver({ type: 'exit', code: 0, signal: null });
    const count = sent.length;
    controller.abort();
    expect(sent.length).toBe(count);
  });

  it('a channel lost before the exit ends the process: one error naming the channel, then one exit', () => {
    const { process, drop, errors, exits } = newProcess();
    drop('connection reset');
    drop('again');
    expect(errors).toHaveLength(1);
    expect(errors[0].message).toMatch(/channel/i);
    expect(errors[0].message).toContain('connection reset');
    expect(exits).toEqual([[null, null]]);
    expect(process.kill('SIGTERM')).toBe(false);
  });

  // 2026-12-27 — the turn's error is all the retry sees of the close (the SDK wraps its message): a lost connection says
  // so in the words the retry reads, any other close does not.
  it('a lost connection names itself as one in the error; a close on purpose does not', () => {
    const lost = newProcess();
    lost.close({ initiatedLocally: true, reason: 'liveness: no answer from the peer for 6000 ms', lost: true });
    expect(isNodeConnectionLost(lost.errors[0].message)).toBe(true);
    expect(lost.errors[0].message).toContain('liveness: no answer from the peer for 6000 ms');

    const words = lost.errors[0].message;
    // The close reason can be the node's own text: one that repeats the words makes no loss of an end it chose.
    for (const reason of ['node revoked', 'main host stopping', 'protocol: a frame out of order', words]) {
      const ended = newProcess();
      ended.close({ initiatedLocally: false, reason });
      expect(isNodeConnectionLost(ended.errors[0].message)).toBe(false);
    }
    // 2026-12-29 — lost while the channel was opening: nothing of the turn reached the node, so it is run again, too.
    const unreached = newProcess();
    unreached.close({ initiatedLocally: false, reason: 'channel token expired unused', lost: true, neverOpened: true });
    expect(isNodeConnectionLost(unreached.errors[0].message)).toBe(true);
    // … and brings its request itself. After the open it may have been delivered; a reason that says so proves nothing.
    expect(isNodeTurnUndelivered(unreached.errors[0].message)).toBe(true);
    expect(isNodeTurnUndelivered(words)).toBe(false);
    const claimed = newProcess();
    claimed.close({ initiatedLocally: true, reason: unreached.errors[0].message, lost: true });
    expect(isNodeTurnUndelivered(claimed.errors[0].message)).toBe(false);
    // Refused on purpose before it opened (a cap, a revoked node): not run again by itself.
    const refused = newProcess();
    refused.close({ initiatedLocally: false, reason: 'node revoked', neverOpened: true });
    expect(isNodeConnectionLost(refused.errors[0].message)).toBe(false);
  });

  it('a channel that closes after the exit is not an error', () => {
    const { process, deliver, drop, errors, exits } = newProcess();
    process.stdout.resume();
    deliver({ type: 'exit', code: 0, signal: null });
    drop();
    expect(errors).toEqual([]);
    expect(exits).toEqual([[0, null]]);
  });

  it('a frame that only the main side may send is a protocol error: the process fails closed', () => {
    const { deliver, errors, exits, closedLocally } = newProcess();
    deliver({ type: 'kill', signal: 'SIGKILL' });
    expect(errors).toHaveLength(1);
    expect(errors[0].message).toMatch(/protocol/i);
    expect(exits).toHaveLength(1);
    expect(closedLocally()).toBe(true);
  });

  it('stdin written after the exit fails on the stream and sends nothing', async () => {
    const { process, deliver, sent } = newProcess();
    process.stdout.resume();
    deliver({ type: 'exit', code: 0, signal: null });
    const count = sent.length;
    const failed = new Promise<Error>((resolve) => process.stdin.once('error', resolve));
    process.stdin.write('late\n');
    expect((await failed).message).toMatch(/exited/i);
    expect(sent.length).toBe(count);
  });
});

describe('RemoteClaudeProcess — what the node confirmed', () => {
  it('an exit the node reports with its session cleared is confirmed; a lost channel is not, and names its turn', () => {
    const confirmed = newProcess();
    confirmed.process.stdout.resume();
    confirmed.deliver({ type: 'exit', code: 0, signal: null, cleared: true });
    expect(confirmed.process.exitConfirmed).toBe(true);

    const lost = newProcess();
    lost.drop('reset');
    expect(lost.process.exitConfirmed).toBe(false);
    expect(lost.process.turnId).toBe('t-1');
  });

  it('an exit whose session the node could not confirm cleared (or did not say) stays unconfirmed', () => {
    for (const cleared of [false, undefined]) {
      const { process, deliver, exits } = newProcess();
      process.stdout.resume();
      deliver({ type: 'exit', code: 0, signal: null, ...(cleared === undefined ? {} : { cleared }) });
      expect(exits).toEqual([[0, null]]);
      expect(process.exitConfirmed).toBe(false);
    }
  });

  it('a SIGKILL the node does not answer with an exit in time: the channel is closed and the exit is unconfirmed', async () => {
    const { process, errors, exits, closedLocally } = newProcess({ killExitDeadlineMs: 50 });
    expect(process.kill('SIGKILL')).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(closedLocally()).toBe(true);
    expect(errors.map((e) => e.message)).toEqual([expect.stringMatching(/did not confirm/)]);
    expect(exits).toEqual([[null, null]]);
    expect(process.exitConfirmed).toBe(false);
  });

  it('a node that ignores the pause past the stdout limit fails the turn and loses its channel', () => {
    const { deliver, errors, exits, closedLocally } = newProcess({ maxBufferedStdout: 256 * 1024 });
    for (let i = 0; i < 6; i += 1) deliver({ type: 'stdout', data: b64(Buffer.alloc(64 * 1024, 3)) });
    expect(errors.map((e) => e.message)).toEqual([expect.stringMatching(/stdout/)]);
    expect(exits).toHaveLength(1);
    expect(closedLocally()).toBe(true);
  });
});

describe('RemoteClaudeProcess — the whole spawn frame is checked before it is sent', () => {
  it('a forbidden key in the spawn env: nothing is sent, the process fails (error, then exit) and the channel closes', async () => {
    const scripted = scriptedChannel();
    const child = new RemoteClaudeProcess({
      channel: scripted.channel,
      spawn: {
        cwd: '/node/work',
        args: [],
        env: { GH_TOKEN: 'ghs_should_not_cross' },
        cliVersion: '9.9.9',
        turnId: 't',
      },
    });
    const errors: Error[] = [];
    const exits: unknown[] = [];
    child.on('error', (error) => errors.push(error));
    child.on('exit', (...args) => exits.push(args));
    await flush();
    expect(scripted.sent).toEqual([]);
    expect(errors.map((e) => e.message)).toEqual([expect.stringContaining('env.GH_TOKEN')]);
    expect(errors[0].message).not.toContain('ghs_should_not_cross');
    expect(exits).toEqual([[null, null]]);
    expect(scripted.closedLocally()).toBe(true);
    const failed = new Promise<Error>((resolve) => child.stdin.once('error', resolve));
    child.stdin.write('x');
    expect((await failed).message).toMatch(/exited/i);
    expect(scripted.sent).toEqual([]);
  });
});

describe('createRemoteProcessFactory', () => {
  const signal = new AbortController().signal;

  it('refuses, before opening any channel, a spawn whose --mcp-config gives a server a credential', () => {
    const openChannel = vi.fn(() => scriptedChannel().channel);
    const spawn = createRemoteProcessFactory({ openChannel, cliVersion: '2.1.321' });
    const mcp = JSON.stringify({
      mcpServers: { github: { type: 'stdio', command: 'x', env: { GITHUB_TOKEN: 'ghs_1' } } },
    });
    expect(() => spawn({ command: 'claude', args: ['--mcp-config', mcp], cwd: '/w', env: {}, signal })).toThrow(
      /--mcp-config mcpServers\.github\.env\.GITHUB_TOKEN/,
    );
    expect(openChannel).not.toHaveBeenCalled();
  });

  it('refuses a main-side credential value smuggled under an allowlisted key, without printing it', () => {
    const openChannel = vi.fn(() => scriptedChannel().channel);
    const spawn = createRemoteProcessFactory({ openChannel, cliVersion: '2.1.321' });
    const secret = 'oauth-main-0123456789';
    let thrown: Error | undefined;
    try {
      spawn({
        command: 'claude',
        args: [],
        cwd: '/w',
        env: { CLAUDE_CODE_OAUTH_TOKEN: secret, CLAUDE_CODE_STREAM_CLOSE_TIMEOUT: secret },
        signal,
      });
    } catch (error) {
      thrown = error as Error;
    }
    expect(thrown?.message).toContain('env.CLAUDE_CODE_STREAM_CLOSE_TIMEOUT: a main-side credential value');
    expect(thrown?.message).not.toContain(secret);
    expect(openChannel).not.toHaveBeenCalled();
  });

  it.each([
    ['cwd under the main HOME', { cwd: '/main/home-0001/work', args: [] as string[] }],
    ['cwd under the main DATA_DIR (grok repro)', { cwd: '/main/data-0002/session', args: [] as string[] }],
    ['--add-dir under the main HOME (grok repro)', { cwd: '/node/w', args: ['--add-dir', '/main/home-0001/work'] }],
    [
      'a path under the main SOMA_CONFIG_DIR inside --mcp-config',
      {
        cwd: '/node/w',
        args: [
          '--mcp-config',
          JSON.stringify({ mcpServers: { s: { command: 'node', args: ['/main/config-0003/srv.js'] } } }),
        ],
      },
    ],
    [
      'the main CLAUDE_CONFIG_DIR in an argument',
      { cwd: '/node/w', args: ['--debug-file', '/main/claude-0004/debug.log'] },
    ],
    ['a file:// URL into the main HOME', { cwd: '/node/w', args: ['--add-dir', 'file:///main/home-0001/config'] }],
    ['a file:// URL into the main HOME as the cwd', { cwd: 'file:///main/home-0001/config', args: [] as string[] }],
    [
      'the main ANTHROPIC_BASE_URL in an argument',
      { cwd: '/node/w', args: ['--settings', '{"apiUrl":"http://main-llm.invalid:8080/v1"}'] },
    ],
  ])('refuses, before opening a channel, %s', (_label, where) => {
    const openChannel = vi.fn(() => scriptedChannel().channel);
    const spawn = createRemoteProcessFactory({ openChannel, cliVersion: '2.1.321' });
    let thrown: Error | undefined;
    try {
      spawn({
        command: 'claude',
        ...where,
        env: {
          HOME: '/main/home-0001',
          DATA_DIR: '/main/data-0002',
          SOMA_CONFIG_DIR: '/main/config-0003',
          CLAUDE_CONFIG_DIR: '/main/claude-0004',
          GH_CONFIG_DIR: '/main/gh-0005',
          ANTHROPIC_BASE_URL: 'http://main-llm.invalid:8080',
        },
        signal,
      });
    } catch (error) {
      thrown = error as Error;
    }
    expect(thrown?.message).toMatch(/a main-side path|a file URI/);
    expect(thrown?.message).not.toMatch(/main\/(home|data|config|claude|gh)-|main-llm/);
    expect(openChannel).not.toHaveBeenCalled();
  });

  it('lets node paths through, even ones that merely start with the same letters as a main path', () => {
    const scripted = scriptedChannel();
    const spawn = createRemoteProcessFactory({ openChannel: () => scripted.channel, cliVersion: '2.1.321' });
    spawn({
      command: 'claude',
      args: ['--add-dir', '/main/home-0001x/elsewhere'],
      cwd: '/Users/owner/soma-work/session-1',
      env: { HOME: '/main/home-0001', DATA_DIR: '/main/data-0002' },
      signal,
    });
    expect(scripted.sent[0]).toMatchObject({ type: 'spawn', cwd: '/Users/owner/soma-work/session-1' });
  });

  it('lets a spawn through whose MCP servers carry no credential', () => {
    const scripted = scriptedChannel();
    const spawn = createRemoteProcessFactory({ openChannel: () => scripted.channel, cliVersion: '2.1.321' });
    const mcp = JSON.stringify({
      mcpServers: { tools: { type: 'stdio', command: 'node', env: { LOG_LEVEL: 'debug' } } },
    });
    spawn({
      command: 'claude',
      args: ['--mcp-config', mcp],
      cwd: '/w',
      env: { CLAUDE_CODE_OAUTH_TOKEN: 'oauth-0123456789' },
      signal,
    });
    expect(scripted.sent[0]).toMatchObject({ type: 'spawn', args: ['--mcp-config', mcp], env: {} });
  });

  it('opens one channel per spawn and sends only the wire env, the args, the cwd and the pinned CLI version', () => {
    const scripted = scriptedChannel();
    const openChannel = vi.fn(() => scripted.channel);
    const spawn = createRemoteProcessFactory({ openChannel, cliVersion: '2.1.321' });
    const options: SpawnOptions = {
      command: '/main/only/claude',
      args: ['--output-format', 'stream-json'],
      cwd: '/node/work',
      env: {
        PATH: '/usr/bin',
        HOME: '/main/home',
        CLAUDE_CODE_OAUTH_TOKEN: 'secret',
        SOMA_CONFIG_DIR: '/main/config',
        DISABLE_AUTO_COMPACT: '1',
        CLAUDE_CODE_ENTRYPOINT: 'sdk-ts',
        UNSET: undefined,
      },
      signal: new AbortController().signal,
    };
    const child = spawn(options);
    expect(openChannel).toHaveBeenCalledTimes(1);
    expect(child.remote).toBe(true);
    const frame = scripted.sent[0] as Extract<Frame, { type: 'spawn' }>;
    expect(frame.type).toBe('spawn');
    expect(frame.cwd).toBe('/node/work');
    expect(frame.args).toEqual(['--output-format', 'stream-json']);
    expect(frame.cliVersion).toBe('2.1.321');
    expect(frame.env).toEqual({ DISABLE_AUTO_COMPACT: '1', CLAUDE_CODE_ENTRYPOINT: 'sdk-ts' });
    expect(JSON.stringify(scripted.sent)).not.toContain('/main/only/claude');
    expect(frame.turnId).toMatch(/\S/);
    const second = scriptedChannel();
    openChannel.mockReturnValueOnce(second.channel);
    spawn(options);
    expect((second.sent[0] as { turnId: string }).turnId).not.toBe(frame.turnId);
  });

  it('hands stderr to the given sink', () => {
    const scripted = scriptedChannel();
    const spawn = createRemoteProcessFactory({ openChannel: () => scripted.channel, cliVersion: '2.1.321' });
    const seen: string[] = [];
    spawn({ command: 'claude', args: [], cwd: '/w', env: {}, signal: new AbortController().signal }, (data) =>
      seen.push(data),
    );
    scripted.deliver({ type: 'stderr', data: b64('boom\n') });
    expect(seen).toEqual(['boom\n']);
  });
});
