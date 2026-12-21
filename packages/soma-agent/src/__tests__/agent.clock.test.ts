/**
 * RN-10b (review round 3 of #1679, J3) — the main side keeps each node's clock offset fresh so a side-effecting call's
 * deadline is right in the node's own clock: it asks `time-probe {id}` on its keep-alive rounds, and the agent answers
 * at once with `time {id, ts}` (its clock, epoch ms).
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { type AgentHarness, createAgentHarness, startRegistryWithCli } from '../__fixtures__/agent-harness';
import type { FakeRegistry } from '../__fixtures__/fake-registry';

let work: string;
let registry: FakeRegistry;
let h: AgentHarness;

beforeAll(async () => {
  work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'soma-agent-clock-')));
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

describe('RN-10b — the agent answers the main side’s clock probe', { timeout: 30_000 }, () => {
  it('time-probe {id} → time {id, ts} with this node’s clock', async () => {
    h.start();
    await h.main.waitFor('hello');
    const before = Date.now();
    h.main.sendControl(h.credentials.nodeId, { type: 'time-probe', id: 5 });
    const answer = await h.main.waitFor('time', (e) => e.id === 5);
    expect(answer.ts).toBeGreaterThanOrEqual(before);
    expect(answer.ts).toBeLessThanOrEqual(Date.now());
  });
});
