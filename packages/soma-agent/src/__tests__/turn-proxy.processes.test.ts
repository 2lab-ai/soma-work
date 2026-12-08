/**
 * RN-6 (#1537) — the main side's `rpc` `processes` and `process-control` calls on a turn's connection are answered by
 * that turn's own process host (its CLI's tree, `turn-processes.ts`), with the turn token checked: a call with another
 * turn's token, or on a turn with no process host, fails and touches nothing.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { RpcFrame, TurnChannelFrame } from '@soma/remote-node/frames';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startTurnProxy, type TurnProxy } from '../turn-proxy';

const TOKEN = 'swtt_turn_token_for_tests_0123456789abcdef';
const OTHER = 'swtt_some_other_turn_token_0123456789abcdef';

let root: string;
let proxy: TurnProxy;

beforeEach(async () => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'turn-proxy-procs-')));
  fs.mkdirSync(path.join(root, 'run'), { mode: 0o700 });
  fs.mkdirSync(path.join(root, 'work'), { mode: 0o700 });
  proxy = await startTurnProxy({ runDir: path.join(root, 'run'), log: () => undefined });
});

afterEach(async () => {
  await proxy.close();
  fs.rmSync(root, { recursive: true, force: true });
});

function turnWith(processes?: {
  answer: (method: string, params: Record<string, string>) => Promise<Record<string, string>>;
}) {
  const sent: TurnChannelFrame[] = [];
  const turn = proxy.addTurn(
    TOKEN,
    {
      send(frame) {
        sent.push(frame);
        return true;
      },
      isClosed: false,
    },
    { workDir: path.join(root, 'work'), ...(processes ? { processes } : {}) },
  );
  const answerOf = async (id: number) => {
    for (let i = 0; i < 200; i++) {
      const hit = sent.find((f): f is RpcFrame => f.ch === 'rpc' && f.type !== 'call' && f.id === id);
      if (hit) return hit;
      await new Promise((r) => setTimeout(r, 5));
    }
    throw new Error(`no answer to call ${id}`);
  };
  return { turn, sent, answerOf };
}

describe('the turn proxy answers the main side’s process calls from the turn’s own host (RN-6)', () => {
  it('processes and process-control go to the turn’s host and come back as results', async () => {
    const answer = vi.fn(async (method: string) =>
      method === 'processes' ? { n: '1', p0: '{}' } : { ok: '1', pid: '400', state: 'stopped' },
    );
    const { turn, answerOf } = turnWith({ answer });
    turn.deliver({ ch: 'rpc', type: 'call', id: 1, method: 'processes', token: TOKEN, params: {} });
    expect(await answerOf(1)).toEqual({ ch: 'rpc', type: 'result', id: 1, result: { n: '1', p0: '{}' } });
    const params = { pid: '400', start: 'Mon Dec 1 10:01:00 2026', action: 'pause' };
    turn.deliver({ ch: 'rpc', type: 'call', id: 2, method: 'process-control', token: TOKEN, params });
    expect(await answerOf(2)).toEqual({
      ch: 'rpc',
      type: 'result',
      id: 2,
      result: { ok: '1', pid: '400', state: 'stopped' },
    });
    expect(answer.mock.calls).toEqual([
      ['processes', {}],
      ['process-control', params],
    ]);
  });

  it('another turn’s token, or a turn with no process host: the call fails and nothing is asked', async () => {
    const answer = vi.fn(async () => ({ ok: '1', pid: '400', state: 'stopped' }));
    const { turn, answerOf } = turnWith({ answer });
    const params = { pid: '400', start: 's', action: 'pause' };
    turn.deliver({ ch: 'rpc', type: 'call', id: 3, method: 'process-control', token: OTHER, params });
    expect((await answerOf(3)).type).toBe('fail');
    expect(answer).not.toHaveBeenCalled();

    await proxy.close();
    proxy = await startTurnProxy({ runDir: path.join(root, 'run'), log: () => undefined });
    const bare = turnWith();
    bare.turn.deliver({ ch: 'rpc', type: 'call', id: 4, method: 'processes', token: TOKEN, params: {} });
    expect((await bare.answerOf(4)).type).toBe('fail');
  });

  it('a host that cannot answer (a bad call, ps failing) fails the call — never an empty result', async () => {
    const { turn, answerOf } = turnWith({
      answer: async () => {
        throw new Error('ps failed');
      },
    });
    turn.deliver({ ch: 'rpc', type: 'call', id: 5, method: 'processes', token: TOKEN, params: {} });
    const out = await answerOf(5);
    expect(out).toMatchObject({ type: 'fail', message: expect.stringContaining('ps failed') });
  });
});
