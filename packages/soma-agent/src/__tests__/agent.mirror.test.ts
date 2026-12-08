/**
 * RN-8 (#1539) — the agent mirrors a turn's conversation when its spawn asks (`spawn.mirror`): from the CLI's config
 * folder under the HOME the agent gives its CLIs, the session its CLI announced, on the turn's data connection — pieces,
 * then the seal, then the exit. A spawn without it (a main side before RN-8) gets no mirror frame. The agent says it
 * mirrors by its version (the main side asks only from {@link NODE_MIRROR_AGENT_VERSION} on).
 */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { agentAtLeast, NODE_MIRROR_AGENT_VERSION } from '@soma/remote-node/control-frames';
import { type Frame, fromWireData, toWireData } from '@soma/remote-node/frames';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  type AgentHarness,
  CLI,
  createAgentHarness,
  startRegistryWithCli,
  waitFor,
} from '../__fixtures__/agent-harness';
import type { FakeRegistry } from '../__fixtures__/fake-registry';
import { AGENT_VERSION } from '../version';

const SID = '0f1e2d3c-4b5a-4968-8776-655443322110';

let work: string;
let registry: FakeRegistry;
let h: AgentHarness;

beforeAll(async () => {
  work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'soma-agent-mirror-')));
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

/**
 * A session transcript where the agent's CLIs keep theirs: `~/.claude/projects/<project>/<id>.jsonl`, `<project>` the
 * CLI's name for the card's folder.
 */
function transcript(text: string): string {
  const folder = path.join(h.credentials.workRoot, 'card-1');
  fs.mkdirSync(folder, { recursive: true });
  const dir = path.join(h.userHome, '.claude', 'projects', fs.realpathSync(folder).replace(/[^a-zA-Z0-9]/g, '-'));
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${SID}.jsonl`);
  fs.writeFileSync(file, text);
  return file;
}

async function runEcho(mirror: boolean): Promise<Frame[]> {
  h.start();
  await h.main.waitFor('hello');
  const { channel, turn } = await h.turn();
  const folder = path.join(h.credentials.workRoot, 'card-1');
  fs.mkdirSync(folder, { recursive: true });
  channel.send({
    type: 'spawn',
    cwd: folder,
    args: ['echo'],
    env: {},
    cliVersion: CLI,
    turnId: channel.turnId,
    ...(mirror ? { mirror: { held: [] } } : {}),
  });
  // The echo CLI says back its stdin: a stream-json init line that names the session.
  channel.send({
    type: 'stdin',
    data: toWireData(Buffer.from(`{"type":"system","subtype":"init","session_id":"${SID}"}\n`)),
  });
  channel.send({ type: 'stdin-end' });
  await waitFor(() => turn.exit(), 20_000, 'the turn to end');
  return turn.frames;
}

describe('RN-8 — the agent mirrors a turn’s conversation when asked', { timeout: 60_000 }, () => {
  it('this agent is one the main side asks (its version)', () => {
    expect(agentAtLeast(AGENT_VERSION, NODE_MIRROR_AGENT_VERSION)).toBe(true);
  });

  it('asked: the session’s file goes byte for byte, sealed before the exit', async () => {
    const text = '{"type":"user","uuid":"u1"}\n{"type":"assistant","uuid":"a1"}\n';
    transcript(text);
    const frames = await runEcho(true);
    const mirror = frames.filter((f) => 'ch' in f && f.ch === 'mirror');
    const bytes = Buffer.concat(mirror.flatMap((f) => (f.type === 'piece' ? [fromWireData(f.data)] : [])));
    expect(bytes.toString()).toBe(text);
    const seal = mirror.find((f) => f.type === 'seal');
    expect(seal).toEqual({
      ch: 'mirror',
      type: 'seal',
      files: [
        {
          file: `${SID}.jsonl`,
          size: Buffer.byteLength(text),
          sha256: createHash('sha256').update(text).digest('hex'),
        },
      ],
    });
    const order = frames.map((f) => ('ch' in f ? `${f.ch}.${f.type}` : f.type));
    expect(order.indexOf('mirror.seal')).toBeLessThan(order.indexOf('exit'));
    expect(frames.find((f) => f.type === 'exit')).toMatchObject({ code: 0, cleared: true });
  });

  it('not asked (a main side before RN-8): no mirror frame on the connection', async () => {
    transcript('{"type":"user"}\n');
    const frames = await runEcho(false);
    expect(frames.some((f) => 'ch' in f && f.ch === 'mirror')).toBe(false);
    expect(frames.find((f) => f.type === 'exit')).toMatchObject({ code: 0, cleared: true });
  });
});
