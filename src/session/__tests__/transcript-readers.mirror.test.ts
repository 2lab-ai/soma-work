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

  it('R2 P4 — task usage: a reset and a rewrite of the same length during the read drops that read and its cursor', async () => {
    const file = path.join(project, `${B}.jsonl`);
    const before = `${call('msg_a', 11)}\n`;
    const after = `${call('msg_b', 22)}\n`;
    expect(after.length).toBe(before.length);
    fs.writeFileSync(file, before);
    let calls = 0;
    // The first look (before the read) sees start s1; the next (after it) the copy was reset and rewritten: s2.
    const reader = createMainCallReader({
      configDir,
      view: async () => {
        calls += 1;
        if (calls === 2) fs.writeFileSync(file, after);
        return view({ [`${B}.jsonl`]: { size: before.length, start: calls === 1 ? 's1' : 's2' } });
      },
    });
    expect([...(await reader.read(B, { force: true })).keys()]).toEqual([]);
    // The next read starts again under the new start: only the new bytes' call.
    const next = await reader.read(B, { force: true });
    expect([...next.keys()]).toEqual(['msg_b']);
    expect(next.get('msg_b')?.outputTokens).toBe(22);
  });

  it('R2 P4 — subagent spend: a start that changed during the read drops it; metadata is read again under a new start', async () => {
    fs.mkdirSync(path.join(project, B, 'subagents'), { recursive: true });
    fs.writeFileSync(path.join(project, `${B}.jsonl`), '');
    const sub = path.join(project, B, 'subagents');
    // Two registered agents (p1, p2) and a record-less child (c1) whose metadata names its parent.
    const lineP = `${call('msg_p', 1, true)}\n`;
    const lineC = `${call('msg_c', 100, true)}\n`;
    fs.writeFileSync(path.join(sub, 'agent-p1aaaaaa.jsonl'), lineP);
    fs.writeFileSync(path.join(sub, 'agent-p2bbbbbb.jsonl'), lineP);
    fs.writeFileSync(path.join(sub, 'agent-c1cccccc.jsonl'), lineC);
    const meta = (parent: string) => JSON.stringify({ agentType: 'x', parentAgentId: parent });
    fs.writeFileSync(path.join(sub, 'agent-c1cccccc.meta.json'), meta('p1aaaaaa'));
    const h: { sessionId: string; agents?: AgentRegistry } = { sessionId: B };
    for (const [agentId, taskId] of [
      ['toolu_1', 'p1aaaaaa'],
      ['toolu_2', 'p2bbbbbb'],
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
    }
    const files = (start: string, metaSize: number) =>
      view({
        [`${B}/subagents/agent-p1aaaaaa.jsonl`]: { size: lineP.length, start: 's1' },
        [`${B}/subagents/agent-p2bbbbbb.jsonl`]: { size: lineP.length, start: 's1' },
        [`${B}/subagents/agent-c1cccccc.jsonl`]: { size: lineC.length, start: 's1' },
        [`${B}/subagents/agent-c1cccccc.meta.json`]: { size: metaSize, start },
      });
    let current = files('s1', meta('p1aaaaaa').length);
    const reader = createAgentSpendReader({ price: () => 1, configDir, minIntervalMs: 0, view: async () => current });
    await reader.refresh(h, { force: true });
    const spendOf = (id: string) => h.agents?.agents.find((a) => a.id === id)?.spend;
    expect(spendOf('toolu_1')).toMatchObject({ nestedAgents: 1 });
    // The child's metadata is rewritten under a new start (the same length): it now names p2.
    fs.writeFileSync(path.join(sub, 'agent-c1cccccc.meta.json'), meta('p2bbbbbb'));
    current = files('s2', meta('p2bbbbbb').length);
    for (const a of h.agents?.agents ?? []) a.spendFinal = undefined;
    await reader.refresh(h, { force: true });
    expect(spendOf('toolu_2')).toMatchObject({ nestedAgents: 1 });
    expect(spendOf('toolu_1')?.nestedAgents ?? 0).toBe(0);

    // A start that changes between the look before a read and the look after it: that read is dropped.
    const fileP = path.join(sub, 'agent-p1aaaaaa.jsonl');
    let looks = 0;
    const h2: { sessionId: string; agents?: AgentRegistry } = { sessionId: B };
    applyAgentEvent(h2, { kind: 'spawn', agentId: 'toolu_x', agentType: 'Explore', background: true, ts: 1 });
    applyAgentEvent(h2, {
      kind: 'lifecycle',
      agentId: 'toolu_x',
      taskId: 'p1aaaaaa',
      phase: 'started',
      taskType: 'local_agent',
      ts: 2,
    } as never);
    const racing = createAgentSpendReader({
      price: () => 1,
      configDir,
      minIntervalMs: 0,
      view: async () => {
        looks += 1;
        return view({
          [`${B}/subagents/agent-p1aaaaaa.jsonl`]: { size: lineP.length, start: looks <= 1 ? 's1' : 's2' },
        });
      },
    });
    await racing.refresh(h2, {});
    expect(fs.existsSync(fileP)).toBe(true);
    expect(h2.agents?.agents[0].spend).toBeUndefined();
  });
});

describe('RN-8a — review R3 of #1627: no proof, no calls; a sealed spend follows its generation', () => {
  it('R3 — task usage: once the proof is gone, a read hands out no calls (not the ones cached from before)', async () => {
    const line = `${call('msg_1', 5)}\n`;
    fs.writeFileSync(path.join(project, `${B}.jsonl`), line);
    let current: TranscriptView | null = view({ [`${B}.jsonl`]: { size: line.length, start: 's1' } });
    const reader = createMainCallReader({ configDir, view: async () => current });
    expect([...(await reader.read(B, { force: true })).keys()]).toEqual(['msg_1']);
    // The next turn began: the copy is not proven any more.
    current = null;
    expect((await reader.read(B, { force: true })).size).toBe(0);
  });

  it('R3 — subagent spend: an agent sealed on one start is read again when its transcript is sealed under a new start', async () => {
    const sub = path.join(project, B, 'subagents');
    fs.mkdirSync(sub, { recursive: true });
    fs.writeFileSync(path.join(project, `${B}.jsonl`), '');
    const first = `${call('msg_old', 4, true)}\n`;
    const file = path.join(sub, 'agent-dddd4444.jsonl');
    fs.writeFileSync(file, first);
    const h: { sessionId: string; agents?: AgentRegistry } = { sessionId: B };
    applyAgentEvent(h, { kind: 'spawn', agentId: 'toolu_d', agentType: 'Explore', background: true, ts: 1 });
    applyAgentEvent(h, {
      kind: 'lifecycle',
      agentId: 'toolu_d',
      taskId: 'dddd4444',
      phase: 'started',
      taskType: 'local_agent',
      ts: 2,
    } as never);
    const agent = () => h.agents?.agents.find((a) => a.id === 'toolu_d');
    const a0 = agent();
    if (a0) a0.status = 'completed';
    let current = view({ [`${B}/subagents/agent-dddd4444.jsonl`]: { size: first.length, start: 's1' } });
    const reader = createAgentSpendReader({ price: () => 1, configDir, minIntervalMs: 0, view: async () => current });
    await reader.refresh(h, { force: true });
    expect(agent()?.spendFinal).toBe(true);
    expect(agent()?.spend).toMatchObject({ calls: 1 });
    // The mirror started the file again and sealed it under a new start: two calls now.
    const second = `${call('msg_new1', 4, true)}\n${call('msg_new2', 4, true)}\n`;
    fs.writeFileSync(file, second);
    current = view({ [`${B}/subagents/agent-dddd4444.jsonl`]: { size: second.length, start: 's2' } });
    await reader.refresh(h, { force: true });
    expect(agent()?.spend).toMatchObject({ calls: 2 });
    expect(agent()?.spendFinal).toBe(true);
  });

  it('R4 — subagent spend: sealed parents follow a child moved to another parent by its metadata alone', async () => {
    const sub = path.join(project, B, 'subagents');
    fs.mkdirSync(sub, { recursive: true });
    fs.writeFileSync(path.join(project, `${B}.jsonl`), '');
    const lineP = `${call('msg_p', 4, true)}\n`;
    const lineC = `${call('msg_c', 4, true)}\n`;
    fs.writeFileSync(path.join(sub, 'agent-p1aaaaaa.jsonl'), lineP);
    fs.writeFileSync(path.join(sub, 'agent-p2bbbbbb.jsonl'), lineP.replace('msg_p', 'msg_q'));
    fs.writeFileSync(path.join(sub, 'agent-c1cccccc.jsonl'), lineC);
    const meta = (parent: string) => JSON.stringify({ agentType: 'x', parentAgentId: parent });
    fs.writeFileSync(path.join(sub, 'agent-c1cccccc.meta.json'), meta('p1aaaaaa'));
    const h: { sessionId: string; agents?: AgentRegistry } = { sessionId: B };
    for (const [agentId, taskId] of [
      ['toolu_1', 'p1aaaaaa'],
      ['toolu_2', 'p2bbbbbb'],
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
      const a = h.agents?.agents.find((x) => x.id === agentId);
      if (a) a.status = 'completed';
    }
    const files = (metaStart: string, metaSize: number) =>
      view({
        [`${B}/subagents/agent-p1aaaaaa.jsonl`]: { size: lineP.length, start: 's1' },
        [`${B}/subagents/agent-p2bbbbbb.jsonl`]: { size: lineP.length, start: 's1' },
        [`${B}/subagents/agent-c1cccccc.jsonl`]: { size: lineC.length, start: 's1' },
        [`${B}/subagents/agent-c1cccccc.meta.json`]: { size: metaSize, start: metaStart },
      });
    let current = files('m1', meta('p1aaaaaa').length);
    const reader = createAgentSpendReader({ price: () => 1, configDir, minIntervalMs: 0, view: async () => current });
    await reader.refresh(h, { force: true });
    const agentOf = (id: string) => h.agents?.agents.find((a) => a.id === id);
    expect(agentOf('toolu_1')?.spendFinal).toBe(true);
    expect(agentOf('toolu_1')?.spend).toMatchObject({ nestedAgents: 1 });
    // Only the child's metadata is sealed again: it now names p2. No spendFinal is cleared by hand.
    fs.writeFileSync(path.join(sub, 'agent-c1cccccc.meta.json'), meta('p2bbbbbb'));
    current = files('m2', meta('p2bbbbbb').length);
    await reader.refresh(h, { force: true });
    expect(agentOf('toolu_2')?.spend).toMatchObject({ nestedAgents: 1 });
    expect(agentOf('toolu_1')?.spend?.nestedAgents ?? 0).toBe(0);
  });

  it('R5 — subagent spend: a child first counted on a sealed parent in a later seal makes that parent read again', async () => {
    const sub = path.join(project, B, 'subagents');
    fs.mkdirSync(sub, { recursive: true });
    fs.writeFileSync(path.join(project, `${B}.jsonl`), '');
    const lineP = `${call('msg_p', 4, true)}\n`;
    const lineC = `${call('msg_c', 4, true)}\n`;
    fs.writeFileSync(path.join(sub, 'agent-p1aaaaaa.jsonl'), lineP);
    const h: { sessionId: string; agents?: AgentRegistry } = { sessionId: B };
    applyAgentEvent(h, { kind: 'spawn', agentId: 'toolu_1', agentType: 'Explore', background: true, ts: 1 });
    applyAgentEvent(h, {
      kind: 'lifecycle',
      agentId: 'toolu_1',
      taskId: 'p1aaaaaa',
      phase: 'started',
      taskType: 'local_agent',
      ts: 2,
    } as never);
    const agentOf = () => h.agents?.agents.find((a) => a.id === 'toolu_1');
    const a0 = agentOf();
    if (a0) a0.status = 'completed';
    let current = view({ [`${B}/subagents/agent-p1aaaaaa.jsonl`]: { size: lineP.length, start: 's1' } });
    const reader = createAgentSpendReader({ price: () => 1, configDir, minIntervalMs: 0, view: async () => current });
    await reader.refresh(h, { force: true });
    expect(agentOf()?.spendFinal).toBe(true);
    expect(agentOf()?.spend?.nestedAgents ?? 0).toBe(0);
    // A later seal brings a child whose metadata counts it on p1 (nothing that was sealed changed).
    const meta = JSON.stringify({ agentType: 'x', parentAgentId: 'p1aaaaaa' });
    fs.writeFileSync(path.join(sub, 'agent-c1cccccc.jsonl'), lineC);
    fs.writeFileSync(path.join(sub, 'agent-c1cccccc.meta.json'), meta);
    current = view({
      [`${B}/subagents/agent-p1aaaaaa.jsonl`]: { size: lineP.length, start: 's1' },
      [`${B}/subagents/agent-c1cccccc.jsonl`]: { size: lineC.length, start: 's1' },
      [`${B}/subagents/agent-c1cccccc.meta.json`]: { size: meta.length, start: 'm1' },
    });
    await reader.refresh(h, { force: true });
    expect(agentOf()?.spend).toMatchObject({ nestedAgents: 1 });
    expect(agentOf()?.spendFinal).toBe(true);
  });
});
