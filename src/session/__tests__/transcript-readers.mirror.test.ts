/**
 * RN-8a (#1625) — review R1 of #1627 (N6, grok R1): the cost and usage readers of a node card read only what its
 * mirror proved. Each session id they read is proven on its own (an older session of the card that is not proven is
 * not read, however proven the current one is); no byte past a file's proven size is read; and a file the mirror
 * started again from its first byte (a reset on a prefix mismatch, a file made anew — its `start` changed) drops
 * the reader's cursor and what it read of the older bytes, also when the new copy is longer than the old.
 *
 * A main card's readers take no view: they read as before.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type AgentRegistry, applyAgentEvent } from '../agent-registry';
import { createAgentSpendReader, type TranscriptView } from '../agent-spend';
import { createMainCallReader } from '../task-usage-reconcile';

const A = '0f1e2d3c-4b5a-4968-8776-655443322110';
const B = '11111111-2222-4333-8444-555555555555';

let configDir: string;
let project: string;

beforeEach(() => {
  configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rn8-readers-'));
  project = path.join(configDir, 'projects', 'node');
  fs.mkdirSync(project, { recursive: true });
});
afterEach(() => fs.rmSync(configDir, { recursive: true, force: true }));

function call(id: string, output: number, sidechain = false): string {
  return JSON.stringify({
    type: 'assistant',
    ...(sidechain ? { isSidechain: true } : {}),
    message: {
      id,
      model: 'claude-opus-5-5',
      role: 'assistant',
      stop_reason: 'end_turn',
      content: [{ type: 'text', text: 'x' }],
      usage: { input_tokens: 10, output_tokens: output, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    },
  });
}

/** A view of what the mirror proved: each file with its proven size and start. */
function view(files: Record<string, { size: number; start: string }>): TranscriptView {
  return { files: new Map(Object.entries(files)) };
}

describe('RN-8a — a node card’s readers read only what the mirror proved (N6)', () => {
  it('task usage: a session not proven is not read; a proven one only up to its proven size', async () => {
    const proven = `${call('msg_1', 5)}\n`;
    const beyond = `${call('msg_2', 7)}\n`;
    fs.writeFileSync(path.join(project, `${B}.jsonl`), proven + beyond);
    fs.writeFileSync(path.join(project, `${A}.jsonl`), `${call('msg_a', 3)}\n`);
    const views = new Map<string, TranscriptView | null>([
      [A, null],
      [B, view({ [`${B}.jsonl`]: { size: proven.length, start: 's1' } })],
    ]);
    const reader = createMainCallReader({ configDir, view: async (sid) => views.get(sid) ?? null });
    expect([...(await reader.read(A, { force: true })).keys()]).toEqual([]);
    expect([...(await reader.read(B, { force: true })).keys()]).toEqual(['msg_1']);
  });

  it('task usage: a reset that reseals longer (a new start) drops the cursor — only the new bytes’ calls', async () => {
    const file = path.join(project, `${B}.jsonl`);
    const first = `${call('msg_old_1', 5)}\n${call('msg_old_2', 6)}\n`;
    fs.writeFileSync(file, first);
    let current = view({ [`${B}.jsonl`]: { size: first.length, start: 's1' } });
    const reader = createMainCallReader({ configDir, view: async () => current });
    expect([...(await reader.read(B, { force: true })).keys()]).toEqual(['msg_old_1', 'msg_old_2']);
    // The next turn's node found a different prefix: reset, the whole file again, longer than before.
    const second = `${call('msg_new_1', 50)}\n${call('msg_new_2', 60)}\n${call('msg_new_3', 70)}\n`;
    expect(second.length).toBeGreaterThan(first.length);
    fs.writeFileSync(file, second);
    current = view({ [`${B}.jsonl`]: { size: second.length, start: 's2' } });
    const calls = await reader.read(B, { force: true });
    expect([...calls.keys()]).toEqual(['msg_new_1', 'msg_new_2', 'msg_new_3']);
    expect(calls.get('msg_new_1')?.outputTokens).toBe(50);
  });

  it('subagent spend: an agent of an older session that is not proven is not read; the proven one is', async () => {
    for (const sid of [A, B]) {
      fs.mkdirSync(path.join(project, sid, 'subagents'), { recursive: true });
      fs.writeFileSync(path.join(project, `${sid}.jsonl`), '');
    }
    fs.writeFileSync(path.join(project, A, 'subagents', 'agent-aaaa1111.jsonl'), `${call('msg_a', 9, true)}\n`);
    const bLine = `${call('msg_b', 4, true)}\n`;
    fs.writeFileSync(path.join(project, B, 'subagents', 'agent-bbbb2222.jsonl'), bLine);
    const h: { sessionId: string; agents?: AgentRegistry } = { sessionId: B };
    for (const [agentId, taskId, sid] of [
      ['toolu_a', 'aaaa1111', A],
      ['toolu_b', 'bbbb2222', B],
    ] as const) {
      applyAgentEvent(h, { kind: 'spawn', agentId, agentType: 'Explore', background: true, ts: 1 });
      applyAgentEvent(h, {
        kind: 'lifecycle',
        agentId,
        taskId,
        phase: 'started',
        taskType: 'local_agent',
        ts: 2,
      } as never);
      const agent = h.agents?.agents.find((x) => x.id === agentId);
      if (agent) agent.sdkSessionId = sid;
    }
    const views = new Map<string, TranscriptView | null>([
      [A, null],
      [B, view({ [`${B}/subagents/agent-bbbb2222.jsonl`]: { size: bLine.length, start: 's1' } })],
    ]);
    const reader = createAgentSpendReader({
      price: () => 1,
      configDir,
      view: async (sid) => views.get(sid) ?? null,
    });
    await reader.refresh(h, { force: true });
    expect(h.agents?.agents.find((x) => x.id === 'toolu_a')?.spend).toBeUndefined();
    expect(h.agents?.agents.find((x) => x.id === 'toolu_b')?.spend).toMatchObject({ calls: 1 });
  });

  it('subagent spend: a new start drops what was read of the older bytes', async () => {
    fs.mkdirSync(path.join(project, B, 'subagents'), { recursive: true });
    fs.writeFileSync(path.join(project, `${B}.jsonl`), '');
    const file = path.join(project, B, 'subagents', 'agent-bbbb2222.jsonl');
    const first = `${call('msg_1', 4, true)}\n`;
    fs.writeFileSync(file, first);
    const h: { sessionId: string; agents?: AgentRegistry } = { sessionId: B };
    applyAgentEvent(h, { kind: 'spawn', agentId: 'toolu_b', agentType: 'Explore', background: true, ts: 1 });
    applyAgentEvent(h, {
      kind: 'lifecycle',
      agentId: 'toolu_b',
      taskId: 'bbbb2222',
      phase: 'started',
      taskType: 'local_agent',
      ts: 2,
    } as never);
    let current = view({ [`${B}/subagents/agent-bbbb2222.jsonl`]: { size: first.length, start: 's1' } });
    const reader = createAgentSpendReader({ price: () => 1, configDir, minIntervalMs: 0, view: async () => current });
    await reader.refresh(h, {});
    expect(h.agents?.agents[0].spend).toMatchObject({ calls: 1 });
    const second = `${call('msg_x', 40, true)}\n${call('msg_y', 41, true)}\n`;
    fs.writeFileSync(file, second);
    current = view({ [`${B}/subagents/agent-bbbb2222.jsonl`]: { size: second.length, start: 's2' } });
    await reader.refresh(h, {});
    // Only the new bytes' calls (40 + 41 output tokens) — nothing of the older start, nothing read mid-line.
    expect(h.agents?.agents[0].spend).toMatchObject({ calls: 2, outputTokens: 81 });
  });
});
