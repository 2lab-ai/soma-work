/**
 * RN-6 (#1537, the V6.1 CI failure): the main side may ask a turn's node (`rpc` `processes`, `file-read`) as soon as the
 * turn's data connection is open — before its spawn reaches the node and the turn proxy serves it. Such a call used to be
 * dropped without an answer, so the main side waited out its whole timeout (60 s) and the card showed no tree for the
 * turn's first minute. Now the node answers it at once (`fail`: the turn has not started here yet), and once the turn is
 * served its calls are answered as before.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Frame } from '@soma/remote-node/frames';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { type AgentHarness, createAgentHarness, startRegistryWithCli, waitFor } from '../__fixtures__/agent-harness';
import type { FakeRegistry } from '../__fixtures__/fake-registry';

let work: string;
let registry: FakeRegistry;
let h: AgentHarness;

beforeAll(async () => {
  work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'soma-agent-early-rpc-')));
  registry = await startRegistryWithCli(work);
});
afterAll(async () => {
  await registry.close();
  fs.rmSync(work, { recursive: true, force: true });
});
beforeEach(async () => {
  h = await createAgentHarness(work, registry);
});
afterEach(async () => {
  await h.close();
});

const answerTo = (frames: readonly Frame[], id: number) =>
  frames.find((f) => 'ch' in f && f.ch === 'rpc' && f.type !== 'call' && f.id === id) as
    | { ch: 'rpc'; type: 'result' | 'fail'; id: number; message?: string }
    | undefined;

describe('a call the main side makes before the turn’s spawn reaches the node (RN-6)', () => {
  it('is answered at once — a failure that says the turn has not started — never left without an answer', async () => {
    h.start();
    await h.main.waitFor('hello');
    const { channel, turn } = await h.turn();
    channel.send({ ch: 'rpc', type: 'call', id: 7, method: 'processes', token: 'swtt_early_call', params: {} });
    channel.send({
      ch: 'rpc',
      type: 'call',
      id: 8,
      method: 'file-read',
      token: 'swtt_early_call',
      params: { path: 'x' },
    });
    const seven = await waitFor(() => answerTo(turn.frames, 7), 5_000, 'an answer to the early processes call');
    expect(seven).toMatchObject({ type: 'fail' });
    expect(seven.message).toMatch(/not started/);
    expect(await waitFor(() => answerTo(turn.frames, 8), 5_000, 'an answer to the early file-read call')).toMatchObject(
      { type: 'fail' },
    );
  }, 20_000);
});
