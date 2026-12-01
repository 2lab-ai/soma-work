/**
 * A process that runs only the node agent's turn proxy (#1532 review round 3), for tests that must see whether a
 * request can end the process: `node --import tsx turn-proxy-host.ts <runDir>`. It serves five turns —
 * `swtt_quiet_…` (its connection takes every frame and never answers), `swtt_answering_…` (its `mcp` requests are
 * answered at once), `swtt_throwing_…` (its connection throws on every send), `swtt_late_…` (it takes a request's first
 * frame and throws on the rest) and `swtt_malformed_…` (it answers with frames no decoder would pass: an `mcp` message
 * that is not text, an `rpc` result with nothing in it) — and `swtt_file_throwing_…`, a turn with a folder whose
 * connection throws on every send: right after start the host itself delivers it two `file-read` calls (a file that
 * is there, one that is not), so both of their asynchronous answers meet a throwing send; each send it sees is written
 * as `send <type>` on stdout. It prints the proxy's URL as its first line and runs until it is killed.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { startTurnProxy } from '../turn-proxy';

export const QUIET = 'swtt_quiet_turn_token_0123456789abcdef';
export const ANSWERING = 'swtt_answering_turn_token_0123456789abcdef';
export const THROWING = 'swtt_throwing_turn_token_0123456789abcdef';
export const LATE = 'swtt_late_throwing_turn_token_0123456789abcdef';
export const MALFORMED = 'swtt_malformed_answers_turn_token_0123456789abcdef';
export const FILE_THROWING = 'swtt_file_throwing_turn_token_0123456789abcdef';

async function main(): Promise<void> {
  const runDir = process.argv[2];
  if (!runDir) throw new Error('usage: turn-proxy-host.ts <runDir>');
  const proxy = await startTurnProxy({ runDir });
  proxy.addTurn(QUIET, { send: () => true, isClosed: false });
  const answering = proxy.addTurn(ANSWERING, {
    send(frame) {
      if (frame.ch === 'mcp' && frame.type === 'request') {
        const id = (JSON.parse(frame.message) as { id?: unknown }).id ?? null;
        setImmediate(() =>
          answering.deliver({
            ch: 'mcp',
            type: 'response',
            id: frame.id,
            message: JSON.stringify({ jsonrpc: '2.0', id, result: { ok: true } }),
          }),
        );
      }
      return true;
    },
    isClosed: false,
  });
  proxy.addTurn(THROWING, {
    send() {
      throw new Error('this connection throws on every send');
    },
    isClosed: false,
  });
  proxy.addTurn(LATE, {
    send(frame) {
      if (frame.type === 'request' || frame.type === 'call') return true;
      throw new Error('this connection throws after a request’s first frame');
    },
    isClosed: false,
  });
  const malformed = proxy.addTurn(MALFORMED, {
    send(frame) {
      if (frame.ch === 'mcp' && frame.type === 'request') {
        setImmediate(() => malformed.deliver({ ch: 'mcp', type: 'response', id: frame.id, message: 42 } as never));
      }
      if (frame.ch === 'rpc' && frame.type === 'call') {
        setImmediate(() => malformed.deliver({ ch: 'rpc', type: 'result', id: frame.id } as never));
      }
      return true;
    },
    isClosed: false,
  });
  process.stdout.write(`${proxy.url}\n`);
  const folder = path.join(runDir, 'file-turn');
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, 'there.txt'), 'there');
  const fileTurn = proxy.addTurn(
    FILE_THROWING,
    {
      send(frame) {
        process.stdout.write(`send ${frame.type}\n`);
        throw new Error('this connection throws on every send');
      },
      isClosed: false,
    },
    { workDir: folder },
  );
  for (const [id, file] of [
    [1, 'there.txt'],
    [2, 'missing.txt'],
  ] as const) {
    fileTurn.deliver({
      ch: 'rpc',
      type: 'call',
      id,
      method: 'file-read',
      token: FILE_THROWING,
      params: { path: path.join(folder, file), offset: '0', length: '10' },
    });
  }
}

if (process.argv[1]?.endsWith('turn-proxy-host.ts')) {
  void main().catch((error: Error) => {
    process.stderr.write(`${error.message}\n`);
    process.exit(2);
  });
}
