/**
 * The node's side of a turn's MCP relays and file bridge (#1532, .prd/42 §1 · §2 · §3, R6 · R9):
 *
 * - `soma-agent mcp-relay <relayId>` reads the CLI's JSON-RPC lines and posts each to the turn proxy with the turn token
 *   from its env; the main side's answer comes back as one line; a notification gets none; a request the proxy cannot
 *   carry still gets a JSON-RPC error with its id;
 * - the proxy turns each post into an `mcp` frame on the turn's connection (a live turn's token only) and answers with
 *   the main side's response; the turn's end fails what waits;
 * - the main side's `rpc` `file-read` is answered from the turn's folder only (no path out, no link out, no other turn);
 * - the proxy's `soma-agent` on the turn's PATH runs the agent's own program.
 */
import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { PassThrough } from 'node:stream';
import { fromWireData, type RpcFrame, type TurnChannelFrame } from '@soma/remote-node/frames';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parseArgs } from '../args';
import { runMcpRelay } from '../mcp-relay';
import { readTurnFile } from '../turn-files';
import { RELAY_PROGRAM, startTurnProxy, TURN_BIN_DIR, type TurnProxy } from '../turn-proxy';

const TOKEN = 'swtt_turn_token_for_relay_tests_0123456789';
const RELAY = 'relay_abcdefgh1234';

let root: string;
let proxy: TurnProxy;

beforeEach(async () => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-relay-')));
  fs.mkdirSync(path.join(root, 'run'), { mode: 0o700 });
  proxy = await startTurnProxy({ runDir: path.join(root, 'run'), selfCommand: ['/bin/echo', 'agent program'] });
});

afterEach(async () => {
  await proxy.close();
  fs.rmSync(root, { recursive: true, force: true });
});

/** A turn whose main side answers each `mcp` request with `reply(message)` (undefined: a notification's no answer). */
function mainSide(reply: (message: Record<string, unknown>) => Record<string, unknown> | undefined, workDir?: string) {
  const sent: TurnChannelFrame[] = [];
  const handle = proxy.addTurn(
    TOKEN,
    {
      send(frame) {
        sent.push(frame);
        if (frame.ch === 'mcp' && frame.type === 'request') {
          const answer = reply(JSON.parse(frame.message));
          setImmediate(() =>
            handle.deliver(
              answer === undefined
                ? { ch: 'mcp', type: 'response', id: frame.id }
                : { ch: 'mcp', type: 'response', id: frame.id, message: JSON.stringify(answer) },
            ),
          );
        }
        return true;
      },
      isClosed: false,
    },
    workDir ? { workDir } : undefined,
  );
  return { handle, sent };
}

async function relay(lines: string[], env: Record<string, string | undefined>) {
  const stdin = new PassThrough();
  const out: string[] = [];
  const err: string[] = [];
  const done = runMcpRelay(RELAY, { env, stdin, write: (t) => out.push(t), stderr: (t) => err.push(t) });
  for (const line of lines) stdin.write(`${line}\n`);
  stdin.end();
  const code = await done;
  return {
    code,
    out: out
      .join('')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l)),
    err: err.join(''),
  };
}

describe('soma-agent mcp-relay', () => {
  it('relays each message with the turn token and writes the main side’s answers; a notification gets none', async () => {
    const { sent } = mainSide((m) =>
      m.id === undefined ? undefined : { jsonrpc: '2.0', id: m.id, result: { echo: m.method } },
    );
    const { code, out } = await relay(
      [
        JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
        JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
        JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
      ],
      { SOMA_AGENT_TURN_URL: proxy.url, SOMA_AGENT_TURN_TOKEN: TOKEN },
    );
    expect(code).toBe(0);
    expect(out.sort((a, b) => a.id - b.id)).toEqual([
      { jsonrpc: '2.0', id: 1, result: { echo: 'initialize' } },
      { jsonrpc: '2.0', id: 2, result: { echo: 'tools/list' } },
    ]);
    const requests = sent.filter((f) => f.ch === 'mcp');
    expect(requests).toHaveLength(3);
    for (const frame of requests)
      expect(frame).toMatchObject({ ch: 'mcp', type: 'request', relayId: RELAY, token: TOKEN });
  });

  it('a request the proxy refuses still gets an answer with its id (an unknown token: nothing is sent)', async () => {
    const { sent } = mainSide(() => ({ jsonrpc: '2.0', id: 0, result: {} }));
    const { out } = await relay([JSON.stringify({ jsonrpc: '2.0', id: 'a', method: 'tools/call', params: {} })], {
      SOMA_AGENT_TURN_URL: proxy.url,
      SOMA_AGENT_TURN_TOKEN: 'swtt_not_a_live_turn_0123456789abcdef',
    });
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ id: 'a', error: { code: -32603 } });
    expect(out[0].error.message).toMatch(/401/);
    expect(sent).toEqual([]);
  });

  it('without the turn proxy in its env it does not start', async () => {
    const { code, err } = await relay([], {});
    expect(code).toBe(1);
    expect(err).toMatch(/no turn proxy/);
  });

  it('the turn’s end fails a message that waits for the main side', async () => {
    const sent: TurnChannelFrame[] = [];
    const handle = proxy.addTurn(TOKEN, { send: (f) => Boolean(sent.push(f)), isClosed: false });
    const pending = relay([JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: {} })], {
      SOMA_AGENT_TURN_URL: proxy.url,
      SOMA_AGENT_TURN_TOKEN: TOKEN,
    });
    for (let i = 0; i < 400 && sent.length === 0; i += 1) await new Promise((r) => setTimeout(r, 5));
    handle.end();
    const { out } = await pending;
    expect(out[0]).toMatchObject({ id: 9, error: { code: -32603 } });
  });

  it('parses `mcp-relay <relayId>` and nothing else', () => {
    expect(parseArgs(['mcp-relay', RELAY])).toEqual({ name: 'mcp-relay', relayId: RELAY });
    expect(() => parseArgs(['mcp-relay'])).toThrow(/one relay id/);
    expect(() => parseArgs(['mcp-relay', 'bad id!'])).toThrow(/one relay id/);
    expect(() => parseArgs(['mcp-relay', RELAY, 'extra'])).toThrow(/one relay id/);
  });

  it('the proxy puts a soma-agent that runs the agent’s own program on the turn’s PATH', () => {
    const wrapper = path.join(root, 'run', TURN_BIN_DIR, RELAY_PROGRAM);
    const result = spawnSync(wrapper, ['mcp-relay', RELAY], { encoding: 'utf8' });
    expect(result.stdout.trim()).toBe(`agent program mcp-relay ${RELAY}`);
    const env = proxy.addTurn('swtt_another_turn_token_0123456789', { send: () => true, isClosed: false }).env({
      PATH: '/usr/bin',
    });
    expect((env.PATH ?? '').split(path.delimiter)[0]).toBe(path.join(root, 'run', TURN_BIN_DIR));
  });
});

describe('the file bridge, on the node (V4b.4)', () => {
  it('answers the main side’s file-read from the turn’s folder only', async () => {
    const work = path.join(root, 'work');
    fs.mkdirSync(path.join(work, 'out'), { recursive: true });
    fs.writeFileSync(path.join(work, 'out', 'a.txt'), 'hello node');
    fs.writeFileSync(path.join(root, 'outside.txt'), 'not yours');
    fs.symlinkSync(path.join(root, 'outside.txt'), path.join(work, 'link.txt'));
    const { handle, sent } = mainSide(() => undefined, work);
    const ask = (id: number, params: Record<string, string>, token = TOKEN) => {
      handle.deliver({ ch: 'rpc', type: 'call', id, method: 'file-read', token, params });
      return sent.find((f): f is RpcFrame => f.ch === 'rpc' && f.id === id) as RpcFrame;
    };
    const ok = ask(1, { path: path.join(work, 'out', 'a.txt'), offset: '0', length: '65536' });
    expect(ok).toMatchObject({ type: 'result', result: { size: '10', eof: '1' } });
    expect(fromWireData((ok as { result: { data: string } }).result.data).toString()).toBe('hello node');
    const part = ask(2, { path: path.join(work, 'out', 'a.txt'), offset: '6', length: '2' });
    expect(fromWireData((part as { result: { data: string } }).result.data).toString()).toBe('no');
    expect(ask(3, { path: path.join(root, 'outside.txt'), offset: '0', length: '10' }).type).toBe('fail');
    expect(ask(4, { path: path.join(work, 'link.txt'), offset: '0', length: '10' }).type).toBe('fail');
    expect(ask(5, { path: `${work}/out/../../outside.txt`, offset: '0', length: '10' }).type).toBe('fail');
    expect(ask(6, { path: path.join(work, 'out'), offset: '0', length: '10' }).type).toBe('fail');
    expect(ask(7, { path: path.join(work, 'out', 'a.txt'), offset: '0', length: '9999999' }).type).toBe('fail');
    expect(
      ask(8, { path: path.join(work, 'out', 'a.txt'), offset: '0', length: '10' }, 'swtt_other_0123456789abcdef').type,
    ).toBe('fail');
  });

  it('the folder is the one the turn started in: swapped for a link (or another folder) mid-turn, it is refused (review round 1, P1)', () => {
    const work = path.join(root, 'session');
    fs.mkdirSync(path.join(work, 'out'), { recursive: true });
    fs.writeFileSync(path.join(work, 'out', 'a.txt'), 'mine');
    const elsewhere = path.join(root, 'elsewhere');
    fs.mkdirSync(path.join(elsewhere, 'out'), { recursive: true });
    fs.writeFileSync(path.join(elsewhere, 'out', 'a.txt'), 'not yours');
    fs.writeFileSync(path.join(elsewhere, 'secret.txt'), 'not yours');
    const { handle, sent } = mainSide(() => undefined, work);
    let id = 0;
    const ask = (file: string) => {
      id += 1;
      handle.deliver({
        ch: 'rpc',
        type: 'call',
        id,
        method: 'file-read',
        token: TOKEN,
        params: { path: file, offset: '0', length: '100' },
      });
      return sent.find((f): f is RpcFrame => f.ch === 'rpc' && f.id === id) as RpcFrame;
    };
    expect(ask(path.join(work, 'out', 'a.txt')).type).toBe('result');
    // The session folder becomes a link to a folder outside it.
    fs.renameSync(work, path.join(root, 'session.moved'));
    fs.symlinkSync(elsewhere, work);
    expect(ask(path.join(work, 'out', 'a.txt')).type).toBe('fail');
    expect(ask(path.join(work, 'secret.txt')).type).toBe('fail');
    // … or another real folder at the same path.
    fs.unlinkSync(work);
    fs.cpSync(elsewhere, work, { recursive: true });
    expect(ask(path.join(work, 'out', 'a.txt')).type).toBe('fail');
    // A folder inside it that becomes a link out.
    fs.rmSync(work, { recursive: true });
    fs.renameSync(path.join(root, 'session.moved'), work);
    expect(ask(path.join(work, 'out', 'a.txt')).type).toBe('result');
    fs.renameSync(path.join(work, 'out'), path.join(work, 'out.moved'));
    fs.symlinkSync(path.join(elsewhere, 'out'), path.join(work, 'out'));
    expect(ask(path.join(work, 'out', 'a.txt')).type).toBe('fail');
  });

  it('a FIFO with no writer is refused at once — the agent never waits on it (review round 1, P1)', {
    timeout: 20_000,
  }, async () => {
    const work = path.join(root, 'fifo-session');
    fs.mkdirSync(work);
    const fifo = path.join(work, 'pipe');
    expect(spawnSync('mkfifo', [fifo]).status).toBe(0);
    fs.writeFileSync(path.join(work, 'f.txt'), 'other turn');
    // Should the read block on the FIFO, a writer comes after 2 s so the test ends instead of hanging the worker.
    const rescue = spawn('sh', ['-c', 'sleep 2; : > "$1"', 'sh', fifo], { stdio: 'ignore' });
    try {
      const { handle, sent } = mainSide(() => undefined, work);
      const otherSent: TurnChannelFrame[] = [];
      const other = proxy.addTurn(
        'swtt_other_turn_token_0123456789abcdef',
        { send: (f) => Boolean(otherSent.push(f)), isClosed: false },
        { workDir: work },
      );
      let beats = 0;
      const beat = setInterval(() => {
        beats += 1;
      }, 5);
      const started = Date.now();
      handle.deliver({
        ch: 'rpc',
        type: 'call',
        id: 1,
        method: 'file-read',
        token: TOKEN,
        params: { path: fifo, offset: '0', length: '100' },
      });
      const took = Date.now() - started;
      const answer = sent.find((f): f is RpcFrame => f.ch === 'rpc' && f.id === 1);
      expect(answer?.type).toBe('fail');
      expect(took).toBeLessThan(500);
      // The other turn is answered, and the agent's loop kept running.
      other.deliver({
        ch: 'rpc',
        type: 'call',
        id: 2,
        method: 'file-read',
        token: 'swtt_other_turn_token_0123456789abcdef',
        params: { path: path.join(work, 'f.txt'), offset: '0', length: '100' },
      });
      expect(otherSent.find((f): f is RpcFrame => f.ch === 'rpc' && f.id === 2)?.type).toBe('result');
      await new Promise((r) => setTimeout(r, 100));
      clearInterval(beat);
      expect(beats).toBeGreaterThan(3);
      expect(Date.now() - started).toBeLessThan(1_500);
    } finally {
      rescue.kill('SIGKILL');
    }
  });

  it('readTurnFile refuses what is not a regular file inside the folder', () => {
    const work = path.join(root, 'w2');
    fs.mkdirSync(work);
    fs.writeFileSync(path.join(work, 'f'), 'x');
    expect(readTurnFile(work, { path: path.join(work, 'f'), offset: '0', length: '1' }).data).toBe('eA==');
    expect(() => readTurnFile(work, { path: 'f', offset: '0', length: '1' })).toThrow(/absolute/);
    expect(() => readTurnFile(work, { path: work, offset: '0', length: '1' })).toThrow(/not inside/);
    expect(() => readTurnFile(work, { path: path.join(work, 'missing'), offset: '0', length: '1' })).toThrow(/no such/);
    expect(() => readTurnFile(work, { path: path.join(work, 'f'), offset: '-1', length: '1' })).toThrow(/offset/);
  });
});
