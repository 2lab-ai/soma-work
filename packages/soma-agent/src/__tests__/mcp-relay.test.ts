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
import fsModule, * as fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { PassThrough } from 'node:stream';
import { fromWireData, type RpcFrame, type TurnChannelFrame } from '@soma/remote-node/frames';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseArgs } from '../args';
import { runMcpRelay } from '../mcp-relay';
import { pinTurnFolder, readTurnFile, TurnFileRefusedError } from '../turn-files';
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

  it('a swap between the look and the open is caught: the file opened must be the regular file at that place now', async () => {
    const work = path.join(root, 'race');
    fs.mkdirSync(path.join(work, 'out'), { recursive: true });
    fs.writeFileSync(path.join(work, 'out', 'a.txt'), 'mine');
    const elsewhere = path.join(root, 'race-elsewhere');
    fs.mkdirSync(path.join(elsewhere, 'out'), { recursive: true });
    fs.writeFileSync(path.join(elsewhere, 'out', 'a.txt'), 'not yours');
    const folder = pinTurnFolder(work);
    const asked = { path: path.join(work, 'out', 'a.txt'), offset: '0', length: '100' };
    const outToLink = () => {
      fs.renameSync(path.join(work, 'out'), path.join(work, 'out.real'));
      fs.symlinkSync(path.join(elsewhere, 'out'), path.join(work, 'out'));
    };
    const linkToOut = () => {
      fs.unlinkSync(path.join(work, 'out'));
      fs.renameSync(path.join(work, 'out.real'), path.join(work, 'out'));
    };
    /** `readTurnFile` with `race` run right before its open (and `after` right after it). */
    const raced = (race: () => void, after: () => void = () => undefined) => {
      const open = fs.openSync;
      const spy = vi.spyOn(fsModule, 'openSync').mockImplementation(((...args: Parameters<typeof fs.openSync>) => {
        race();
        try {
          return open(...args);
        } finally {
          after();
        }
      }) as typeof fs.openSync);
      syncBuiltinESMExports();
      try {
        return readTurnFile(folder, asked);
      } finally {
        spy.mockRestore();
        syncBuiltinESMExports();
      }
    };
    expect(fromWireData((await readTurnFile(folder, asked)).data).toString()).toBe('mine');
    // A folder on the way became a link out just before the open.
    await expect(raced(outToLink)).rejects.toThrow(TurnFileRefusedError);
    linkToOut();
    // … and was put back right after it: the file opened lies outside, by the OS's account of the open descriptor.
    await expect(raced(outToLink, linkToOut)).rejects.toThrow(/not inside the task folder/);
    // The file became a FIFO with no writer just before the open: refused at once, nothing waits.
    const file = path.join(work, 'out', 'a.txt');
    const rescue = spawn('sh', ['-c', 'sleep 2; : > "$1"', 'sh', file], { stdio: 'ignore' });
    try {
      const started = Date.now();
      await expect(
        raced(() => {
          fs.renameSync(file, `${file}.real`);
          expect(spawnSync('mkfifo', [file]).status).toBe(0);
        }),
      ).rejects.toThrow(TurnFileRefusedError);
      expect(Date.now() - started).toBeLessThan(1_000);
    } finally {
      rescue.kill('SIGKILL');
    }
    // The file became a link to a FIFO a writer waits on, just before the open: the link is not followed, so the
    // writer is never let in.
    fs.rmSync(file);
    fs.renameSync(`${file}.real`, file);
    const pipe = path.join(root, 'race-pipe');
    expect(spawnSync('mkfifo', [pipe]).status).toBe(0);
    const marker = path.join(root, 'race-writer-got-in');
    const writer = spawn('sh', ['-c', ': > "$1" && echo in > "$2"', 'sh', pipe, marker], { stdio: 'ignore' });
    try {
      await new Promise((r) => setTimeout(r, 400));
      await expect(
        raced(() => {
          fs.renameSync(file, `${file}.real`);
          fs.symlinkSync(pipe, file);
        }),
      ).rejects.toThrow(TurnFileRefusedError);
      await new Promise((r) => setTimeout(r, 400));
      expect(fs.existsSync(marker)).toBe(false);
    } finally {
      writer.kill('SIGKILL');
    }
  }, 20_000);

  it('the file opened must lie under the pinned folder by the OS’s own account: a parent swapped between the steps of the last check is refused; a nested file is read (review round 2, P1)', async () => {
    const work = path.join(root, 'walk');
    fs.mkdirSync(path.join(work, 'a', 'b', 'c'), { recursive: true });
    fs.writeFileSync(path.join(work, 'a', 'b', 'c', 'deep.txt'), 'nested');
    fs.mkdirSync(path.join(work, 'out'));
    fs.writeFileSync(path.join(work, 'out', 'a.txt'), 'mine');
    const elsewhere = path.join(root, 'walk-elsewhere');
    fs.mkdirSync(path.join(elsewhere, 'out'), { recursive: true });
    fs.writeFileSync(path.join(elsewhere, 'out', 'a.txt'), 'not yours');
    const folder = pinTurnFolder(work);
    const read = (file: string) =>
      Promise.resolve().then(() => readTurnFile(folder, { path: file, offset: '0', length: '100' }));
    // A normal nested file.
    expect(fromWireData((await read(path.join(work, 'a', 'b', 'c', 'deep.txt'))).data).toString()).toBe('nested');

    const out = path.join(work, 'out');
    const toLink = () => {
      fs.renameSync(out, `${out}.real`);
      fs.symlinkSync(path.join(elsewhere, 'out'), out);
    };
    const back = () => {
      fs.unlinkSync(out);
      fs.renameSync(`${out}.real`, out);
    };
    // The open goes through `out` swapped for a link out (and put back at once); then, while the steps are looked at
    // one by one, `out` is swapped again right after its own step — so a step-by-step look ends on the file outside.
    const open = fs.openSync;
    const lstat = fs.lstatSync;
    let opened = false;
    let swappedAgain = false;
    const openSpy = vi.spyOn(fsModule, 'openSync').mockImplementation(((...args: Parameters<typeof fs.openSync>) => {
      toLink();
      try {
        return open(...args);
      } finally {
        back();
        opened = true;
      }
    }) as typeof fs.openSync);
    const lstatSpy = vi.spyOn(fsModule, 'lstatSync').mockImplementation(((...args: Parameters<typeof fs.lstatSync>) => {
      const stat = lstat(...args);
      if (opened && !swappedAgain && String(args[0]) === out) {
        swappedAgain = true;
        toLink();
      }
      return stat;
    }) as typeof fs.lstatSync);
    syncBuiltinESMExports();
    let answer: unknown;
    let refused: unknown;
    try {
      answer = await read(path.join(out, 'a.txt'));
    } catch (error) {
      refused = error;
    } finally {
      openSpy.mockRestore();
      lstatSpy.mockRestore();
      syncBuiltinESMExports();
      if (swappedAgain) back();
    }
    expect(answer).toBeUndefined();
    expect(refused).toBeInstanceOf(TurnFileRefusedError);
    // Put right, the same file is read.
    expect(fromWireData((await read(path.join(out, 'a.txt'))).data).toString()).toBe('mine');
  });

  it('the place the OS names must hold the very file opened: replaced right after it is named, the read is refused', async () => {
    const work = path.join(root, 'named');
    fs.mkdirSync(work);
    const file = path.join(work, 'a.txt');
    fs.writeFileSync(file, 'first');
    const folder = pinTurnFolder(work);
    const stat = fs.statSync;
    let swapped = false;
    const spy = vi.spyOn(fsModule, 'statSync').mockImplementation(((...args: Parameters<typeof fs.statSync>) => {
      if (!swapped && String(args[0]).endsWith(`${path.sep}named${path.sep}a.txt`)) {
        swapped = true;
        fs.renameSync(file, `${file}.old`);
        fs.writeFileSync(file, 'second');
      }
      return stat(...args);
    }) as typeof fs.statSync);
    syncBuiltinESMExports();
    try {
      await expect(readTurnFile(folder, { path: file, offset: '0', length: '100' })).rejects.toThrow(
        /changed while it was opened/,
      );
    } finally {
      spy.mockRestore();
      syncBuiltinESMExports();
    }
    expect(swapped).toBe(true);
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
