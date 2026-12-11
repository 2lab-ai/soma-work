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
import { pinTurnFolder, readTurnFile, releaseTurnFolder, TurnFileRefusedError } from '../turn-files';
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
function mainSide(
  reply: (message: Record<string, unknown>) => Record<string, unknown> | undefined,
  workDir?: string,
  folderFd?: number,
) {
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
    workDir ? { workDir, ...(folderFd !== undefined ? { folderFd } : {}) } : undefined,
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

/** The `rpc` answer with `id` among `sent`, once it is there (the node answers a file-read asynchronously). */
async function answerOf(sent: readonly TurnChannelFrame[], id: number): Promise<RpcFrame> {
  for (let i = 0; i < 2000; i += 1) {
    const frame = sent.find((f): f is RpcFrame => f.ch === 'rpc' && f.id === id);
    if (frame) return frame;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`no answer to rpc ${id}`);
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
      return answerOf(sent, id);
    };
    const ok = await ask(1, { path: path.join(work, 'out', 'a.txt'), offset: '0', length: '65536' });
    expect(ok).toMatchObject({ type: 'result', result: { size: '10', eof: '1' } });
    expect(fromWireData((ok as { result: { data: string } }).result.data).toString()).toBe('hello node');
    const part = await ask(2, { path: path.join(work, 'out', 'a.txt'), offset: '6', length: '2' });
    expect(fromWireData((part as { result: { data: string } }).result.data).toString()).toBe('no');
    expect((await ask(3, { path: path.join(root, 'outside.txt'), offset: '0', length: '10' })).type).toBe('fail');
    expect((await ask(4, { path: path.join(work, 'link.txt'), offset: '0', length: '10' })).type).toBe('fail');
    expect((await ask(5, { path: `${work}/out/../../outside.txt`, offset: '0', length: '10' })).type).toBe('fail');
    expect((await ask(6, { path: path.join(work, 'out'), offset: '0', length: '10' })).type).toBe('fail');
    expect((await ask(7, { path: path.join(work, 'out', 'a.txt'), offset: '0', length: '9999999' })).type).toBe('fail');
    expect(
      (
        await ask(
          8,
          { path: path.join(work, 'out', 'a.txt'), offset: '0', length: '10' },
          'swtt_other_0123456789abcdef',
        )
      ).type,
    ).toBe('fail');
  });

  it('reads only from the folder the turn started in, wherever it is now: its path taken by a link or another folder reads nothing of theirs (review rounds 1–3, P1)', async () => {
    const work = path.join(root, 'session');
    fs.mkdirSync(path.join(work, 'out'), { recursive: true });
    fs.writeFileSync(path.join(work, 'out', 'a.txt'), 'mine');
    const elsewhere = path.join(root, 'elsewhere');
    fs.mkdirSync(path.join(elsewhere, 'out'), { recursive: true });
    fs.writeFileSync(path.join(elsewhere, 'out', 'a.txt'), 'not yours');
    fs.writeFileSync(path.join(elsewhere, 'secret.txt'), 'not yours');
    const { handle, sent } = mainSide(() => undefined, work);
    let id = 0;
    const ask = async (file: string) => {
      id += 1;
      handle.deliver({
        ch: 'rpc',
        type: 'call',
        id,
        method: 'file-read',
        token: TOKEN,
        params: { path: file, offset: '0', length: '100' },
      });
      const frame = await answerOf(sent, id);
      return frame.type === 'result' ? fromWireData(frame.result.data).toString() : 'refused';
    };
    expect(await ask(path.join(work, 'out', 'a.txt'))).toBe('mine');
    // The session folder moves away and a link to a folder outside takes its path: what is read is still the turn's own
    // folder (by its identity, wherever it is), never the outside one.
    fs.renameSync(work, path.join(root, 'session.moved'));
    fs.symlinkSync(elsewhere, work);
    expect(await ask(path.join(work, 'out', 'a.txt'))).toBe('mine');
    expect(await ask(path.join(work, 'secret.txt'))).toBe('refused');
    // … or another real folder takes its path (and is put back between any two looks): the same.
    fs.unlinkSync(work);
    fs.cpSync(elsewhere, work, { recursive: true });
    expect(await ask(path.join(work, 'out', 'a.txt'))).toBe('mine');
    expect(await ask(path.join(work, 'secret.txt'))).toBe('refused');
    // A folder inside it that becomes a link out: no link is followed on the way down.
    fs.rmSync(work, { recursive: true });
    fs.renameSync(path.join(root, 'session.moved'), work);
    fs.renameSync(path.join(work, 'out'), path.join(work, 'out.moved'));
    fs.symlinkSync(path.join(elsewhere, 'out'), path.join(work, 'out'));
    expect(await ask(path.join(work, 'out', 'a.txt'))).toBe('refused');
  });

  it('review K3: a turn handed its checkout held open reads that folder — not what its path names by the time the turn is served', async () => {
    const work = path.join(root, 'checkout');
    fs.mkdirSync(path.join(work, 'out'), { recursive: true });
    fs.writeFileSync(path.join(work, 'out', 'a.txt'), 'checked');
    const held = fs.openSync(work, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
    // Between the node's check and the turn's start, the path is given to another folder.
    fs.renameSync(work, path.join(root, 'checkout.moved'));
    fs.mkdirSync(path.join(work, 'out'), { recursive: true });
    fs.writeFileSync(path.join(work, 'out', 'a.txt'), 'not checked');
    const { handle, sent } = mainSide(() => undefined, work, held);
    // The proxy holds its own copy: the caller's descriptor may go.
    fs.closeSync(held);
    let id = 0;
    const ask = async (file: string) => {
      id += 1;
      handle.deliver({
        ch: 'rpc',
        type: 'call',
        id,
        method: 'file-read',
        token: TOKEN,
        params: { path: file, offset: '0', length: '100' },
      });
      const frame = await answerOf(sent, id);
      return frame.type === 'result' ? fromWireData(frame.result.data).toString() : 'refused';
    };
    expect(await ask(path.join(work, 'out', 'a.txt'))).toBe('checked');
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
      const answer = await answerOf(sent, 1);
      const took = Date.now() - started;
      expect(answer.type).toBe('fail');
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
      expect((await answerOf(otherSent, 2)).type).toBe('result');
      await new Promise((r) => setTimeout(r, 100));
      clearInterval(beat);
      expect(beats).toBeGreaterThan(3);
      expect(Date.now() - started).toBeLessThan(1_500);
    } finally {
      rescue.kill('SIGKILL');
    }
  });

  it('goes down from the open folder one step at a time: a nested file is read; a link on the way — a folder step, the file, a link to a FIFO a writer waits on — is refused and lets nobody in (review rounds 2–3, P1)', async () => {
    const work = path.join(root, 'steps');
    fs.mkdirSync(path.join(work, 'a', 'b', 'c'), { recursive: true });
    fs.writeFileSync(path.join(work, 'a', 'b', 'c', 'deep.txt'), 'nested');
    const elsewhere = path.join(root, 'steps-elsewhere');
    fs.mkdirSync(path.join(elsewhere, 'c'), { recursive: true });
    fs.writeFileSync(path.join(elsewhere, 'c', 'deep.txt'), 'not yours');
    const folder = pinTurnFolder(work);
    try {
      const read = (file: string) => readTurnFile(folder, { path: file, offset: '0', length: '100' });
      expect(fromWireData((await read(path.join(work, 'a', 'b', 'c', 'deep.txt'))).data).toString()).toBe('nested');
      // A piece in the middle, and the last one.
      const piece = await readTurnFile(folder, {
        path: path.join(work, 'a', 'b', 'c', 'deep.txt'),
        offset: '2',
        length: '3',
      });
      expect(piece).toMatchObject({ size: '6', eof: '0' });
      expect(fromWireData(piece.data).toString()).toBe('ste');
      // A folder step that is a link out.
      fs.renameSync(path.join(work, 'a', 'b'), path.join(work, 'a', 'b.real'));
      fs.symlinkSync(elsewhere, path.join(work, 'a', 'b'));
      await expect(read(path.join(work, 'a', 'b', 'c', 'deep.txt'))).rejects.toThrow(/leaves the task folder/);
      fs.unlinkSync(path.join(work, 'a', 'b'));
      fs.renameSync(path.join(work, 'a', 'b.real'), path.join(work, 'a', 'b'));
      // The file itself a link — to a file outside, or to a FIFO a writer waits on (which must keep waiting).
      fs.symlinkSync(path.join(elsewhere, 'c', 'deep.txt'), path.join(work, 'link.txt'));
      await expect(read(path.join(work, 'link.txt'))).rejects.toThrow(/not a regular file/);
      const pipe = path.join(root, 'steps-pipe');
      expect(spawnSync('mkfifo', [pipe]).status).toBe(0);
      fs.symlinkSync(pipe, path.join(work, 'pipe-link'));
      const marker = path.join(root, 'steps-writer-got-in');
      const writer = spawn('sh', ['-c', ': > "$1" && echo in > "$2"', 'sh', pipe, marker], { stdio: 'ignore' });
      try {
        await new Promise((r) => setTimeout(r, 400));
        await expect(read(path.join(work, 'pipe-link'))).rejects.toThrow(TurnFileRefusedError);
        await new Promise((r) => setTimeout(r, 400));
        expect(fs.existsSync(marker)).toBe(false);
      } finally {
        writer.kill('SIGKILL');
      }
    } finally {
      releaseTurnFolder(folder);
    }
  }, 20_000);

  it('the turn’s folder is held open for the turn and let go at its end; a file is asked by the folder’s given path or its real one', async () => {
    const work = path.join(root, 'held');
    fs.mkdirSync(work);
    fs.writeFileSync(path.join(work, 'f.txt'), 'held');
    // The turn is given the folder by a path through a link: both that path and the real one name its files.
    fs.symlinkSync(work, path.join(root, 'alias'));
    const folder = pinTurnFolder(path.join(root, 'alias'));
    expect(fs.fstatSync(folder.fd).isDirectory()).toBe(true);
    for (const asked of [path.join(root, 'alias', 'f.txt'), path.join(work, 'f.txt')]) {
      expect(
        fromWireData((await readTurnFile(folder, { path: asked, offset: '0', length: '10' })).data).toString(),
      ).toBe('held');
    }
    releaseTurnFolder(folder);
    expect(() => fs.fstatSync(folder.fd)).toThrow(/EBADF/);
    // Through the proxy: the turn holds one descriptor, and its end lets it go.
    const openCount = () => fs.readdirSync('/dev/fd').length;
    const before = openCount();
    const handle = proxy.addTurn(
      'swtt_held_turn_token_0123456789abcdef',
      { send: () => true, isClosed: false },
      {
        workDir: work,
      },
    );
    expect(openCount()).toBe(before + 1);
    handle.end();
    expect(openCount()).toBe(before);
  });

  it('a FIFO is never opened: a writer waiting on it keeps waiting', async () => {
    const work = path.join(root, 'fifo-writer');
    fs.mkdirSync(work);
    const fifo = path.join(work, 'pipe');
    expect(spawnSync('mkfifo', [fifo]).status).toBe(0);
    const marker = path.join(root, 'writer-got-in');
    // The writer waits in its open until a reader opens the FIFO.
    const writer = spawn('sh', ['-c', ': > "$1" && echo in > "$2"', 'sh', fifo, marker], { stdio: 'ignore' });
    try {
      await new Promise((r) => setTimeout(r, 400));
      await expect(readTurnFile(pinTurnFolder(work), { path: fifo, offset: '0', length: '1' })).rejects.toThrow(
        /not a regular file/,
      );
      await new Promise((r) => setTimeout(r, 400));
      expect(fs.existsSync(marker)).toBe(false);
    } finally {
      writer.kill('SIGKILL');
    }
  });

  it('a turn whose folder cannot be fixed at its start gets no file at all', () => {
    const { handle, sent } = mainSide(() => undefined, path.join(root, 'never-made'));
    handle.deliver({
      ch: 'rpc',
      type: 'call',
      id: 1,
      method: 'file-read',
      token: TOKEN,
      params: { path: path.join(root, 'never-made', 'f'), offset: '0', length: '1' },
    });
    expect(sent.find((f): f is RpcFrame => f.ch === 'rpc' && f.id === 1)).toMatchObject({
      type: 'fail',
      message: expect.stringMatching(/no folder/),
    });
  });

  it('readTurnFile refuses what is not a regular file inside the folder', async () => {
    const work = path.join(root, 'w2');
    fs.mkdirSync(work);
    fs.writeFileSync(path.join(work, 'f'), 'x');
    const folder = pinTurnFolder(work);
    expect((await readTurnFile(folder, { path: path.join(work, 'f'), offset: '0', length: '1' })).data).toBe('eA==');
    await expect(readTurnFile(folder, { path: 'f', offset: '0', length: '1' })).rejects.toThrow(/absolute/);
    await expect(readTurnFile(folder, { path: work, offset: '0', length: '1' })).rejects.toThrow(/not inside/);
    await expect(readTurnFile(folder, { path: path.join(work, 'missing'), offset: '0', length: '1' })).rejects.toThrow(
      /no such/,
    );
    await expect(readTurnFile(folder, { path: path.join(work, 'f'), offset: '-1', length: '1' })).rejects.toThrow(
      /offset/,
    );
    // A FIFO is refused before it is opened (an open would wait for a writer).
    expect(spawnSync('mkfifo', [path.join(work, 'pipe')]).status).toBe(0);
    await expect(readTurnFile(folder, { path: path.join(work, 'pipe'), offset: '0', length: '1' })).rejects.toThrow(
      /not a regular file/,
    );
    // A folder that is not one cannot be the turn's.
    expect(() => pinTurnFolder(path.join(work, 'f'))).toThrow(/not a folder/);
  });
});
