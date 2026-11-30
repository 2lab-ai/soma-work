/**
 * The main side's end of a node turn's MCP relays (#1532, .prd/42 §4.1, R4 · R6 — V4b.1 unit half). The relayed
 * server's calls are counted: before approval 0, after a refusal 0, after approval exactly 1, a replay refused; one
 * run under a policy allow, then the policy turns to `pass` in the same turn — no further run; `pass` without a record
 * refused, the policy's allow runs without one; `tools/list` holds what the session may use; a call presented with
 * another turn's token or relay, or after the turn, reaches nothing. The decisions are the real `evaluateToolPolicy`'s.
 */
import {
  decodeFrame,
  encodeFrame,
  MAX_MCP_MESSAGE,
  type McpRequestFrame,
  type McpResponseFrame,
} from '@soma/remote-node/frames';
import { beforeEach, describe, expect, it } from 'vitest';
import type { NodeTurnPolicy } from '../../agent-runtime/node-placement';
import { evaluateToolPolicy, type ToolPolicyContext } from '../../agent-runtime/policy/tool-policy';
import type { NodeMcpRelay } from '../../mcp-config-builder';
import { CallClearance } from '../call-clearance';
import { createMcpRelayEndpoint, type RelayedServerClient } from '../mcp-relay';
import { TurnTokens } from '../turn-tokens';

const BINDING = { nodeId: 'node_a', sessionKey: 'work:C1:1.1', turnId: 'turn-1' };
const RELAY: NodeMcpRelay = {
  relayId: 'relay_model_command_1',
  server: 'model-command',
  config: { command: 'node', args: ['model-command.js'], env: { SLACK_BOT_TOKEN: 'xoxb-main-secret-value' } },
};
const TOOL = 'mcp__model-command__run';

let tokens: TurnTokens;
let token: string;
let clearance: CallClearance;
let ctx: Partial<ToolPolicyContext>;
let calls: Array<{ name: string; args: Record<string, unknown> }>;
let sent: McpResponseFrame[];
let connects: number;
let closes: number;

function policy(): NodeTurnPolicy {
  return (tool, input, stage) =>
    evaluateToolPolicy(tool, input, {
      user: 'U0OWNER',
      isAdmin: false,
      mode: 'bypass',
      aborted: false,
      isDangerousRuleDisabled: () => false,
      checkMcpToolPermission: () => null,
      checkEnvSkillPermission: () => null,
      checkEnvPluginMcpPermission: () => null,
      ...ctx,
      nodeTurn: { nodeId: BINDING.nodeId, stage },
    });
}

const fakeServer: RelayedServerClient = {
  listTools: async () => [
    { name: 'run', inputSchema: { type: 'object' } },
    { name: 'secret_admin_thing', inputSchema: { type: 'object' } },
  ],
  callTool: async (name, args) => {
    calls.push({ name, args });
    return { content: [{ type: 'text', text: `ran ${name}` }] };
  },
  close: async () => {
    closes += 1;
  },
};

function endpoint(relays: NodeMcpRelay[] = [RELAY], binding = BINDING) {
  return createMcpRelayEndpoint({
    binding,
    relays: new Map(relays.map((r) => [r.relayId, r])),
    clearance,
    policy: policy(),
    tokens,
    send: (frame) => {
      sent.push(frame);
      return true;
    },
    connect: async () => {
      connects += 1;
      return fakeServer;
    },
  });
}

let nextId = 0;
async function request(
  ep: ReturnType<typeof endpoint>,
  message: Record<string, unknown>,
  over: Partial<McpRequestFrame> = {},
): Promise<Record<string, unknown> | undefined> {
  const id = ++nextId;
  ep.onRequest({
    ch: 'mcp',
    type: 'request',
    id,
    relayId: RELAY.relayId,
    token,
    message: JSON.stringify({ jsonrpc: '2.0', ...message }),
    ...over,
  });
  for (let i = 0; i < 200; i += 1) {
    const answer = sent.find((f) => f.id === id);
    if (answer) return answer.message === undefined ? undefined : JSON.parse(answer.message);
    await new Promise((r) => setTimeout(r, 2));
  }
  throw new Error('no answer');
}

const callTool = (
  ep: ReturnType<typeof endpoint>,
  args: Record<string, unknown>,
  over: Partial<McpRequestFrame> = {},
) => request(ep, { id: nextId + 1, method: 'tools/call', params: { name: 'run', arguments: args } }, over);
const ran = (answer: Record<string, unknown> | undefined) =>
  (answer?.result as { isError?: boolean } | undefined)?.isError !== true && answer?.result !== undefined;

beforeEach(() => {
  tokens = new TurnTokens();
  token = tokens.issue(BINDING);
  clearance = new CallClearance();
  ctx = {};
  calls = [];
  sent = [];
  connects = 0;
  closes = 0;
});

describe('a relayed tools/call (V4b.1)', () => {
  it('runs 0 times before approval, 0 after a refusal, exactly once after approval — and a replay is refused', async () => {
    const ep = endpoint();
    const args = { command: 'GET_SESSION', params: { b: 2, a: 1 } };
    // The hook asked the person (pass → ask): a pending record — no clearance yet.
    clearance.pend(TOOL, args);
    const before = await callTool(ep, args);
    expect(ran(before)).toBe(false);
    expect(calls).toHaveLength(0);
    // The person refused: the prompt took the record and left nothing.
    expect(clearance.takePending(TOOL, args)).toBeDefined();
    expect(ran(await callTool(ep, args))).toBe(false);
    expect(calls).toHaveLength(0);
    // Asked again and approved: one clearance — the same call in another key order matches it.
    clearance.pend(TOOL, args);
    clearance.approve(clearance.takePending(TOOL, args) as { tool: string }, args);
    const approved = await callTool(ep, { params: { a: 1, b: 2 }, command: 'GET_SESSION' });
    expect(ran(approved)).toBe(true);
    expect(calls).toHaveLength(1);
    const replay = await callTool(ep, args);
    expect(ran(replay)).toBe(false);
    expect(JSON.stringify(replay)).toContain('Blocked');
    expect(calls).toHaveLength(1);
  });

  it('two concurrent replays of one clearance: exactly one runs', async () => {
    const ep = endpoint();
    clearance.clear(TOOL, { n: 1 });
    const [a, b] = await Promise.all([callTool(ep, { n: 1 }), callTool(ep, { n: 1 })]);
    expect([ran(a), ran(b)].filter(Boolean)).toHaveLength(1);
    expect(calls).toHaveLength(1);
  });

  it('one run under the policy’s allow; the policy turns to pass in the same turn — no further run', async () => {
    const ep = endpoint();
    ctx = { incidentReadOnly: { allowedMcpTools: [TOOL] } };
    // The hook saw the policy allow it and cleared it.
    clearance.clear(TOOL, { n: 1 });
    expect(ran(await callTool(ep, { n: 1 }))).toBe(true);
    expect(calls).toHaveLength(1);
    expect(clearance.size).toBe(0);
    ctx = {};
    expect(ran(await callTool(ep, { n: 1 }))).toBe(false);
    expect(calls).toHaveLength(1);
  });

  it('a pass without a record is refused; the policy’s allow runs without one', async () => {
    const ep = endpoint();
    for (const mode of ['legacy', 'auto', 'bypass'] as const) {
      ctx = { mode };
      expect(ran(await callTool(ep, { forged: mode })), mode).toBe(false);
    }
    expect(calls).toHaveLength(0);
    ctx = { incidentReadOnly: { allowedMcpTools: [TOOL] } };
    expect(ran(await callTool(ep, { n: 2 }))).toBe(true);
    expect(calls).toEqual([{ name: 'run', args: { n: 2 } }]);
  });

  it('a policy deny wins over a clearance', async () => {
    const ep = endpoint();
    clearance.clear(TOOL, { n: 1 });
    ctx = { checkMcpToolPermission: () => 'grant revoked' };
    expect(ran(await callTool(ep, { n: 1 }))).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it('another turn’s token, an unknown relay, or a call after the turn reaches nothing', async () => {
    const ep = endpoint();
    clearance.clear(TOOL, { n: 1 });
    const other = tokens.issue({ ...BINDING, turnId: 'turn-2' });
    const wrongToken = await callTool(ep, { n: 1 }, { token: other });
    expect((wrongToken?.error as { message: string }).message).toMatch(/does not open this turn/);
    const wrongRelay = await callTool(ep, { n: 1 }, { relayId: 'relay_of_another_turn' });
    expect((wrongRelay?.error as { message: string }).message).toMatch(/no such relay/);
    expect(calls).toHaveLength(0);
    clearance.end();
    expect(ran(await callTool(ep, { n: 1 }))).toBe(false);
    const list = await request(ep, { id: 900, method: 'tools/list' });
    expect((list?.error as { message: string }).message).toMatch(/turn has ended/);
    expect(calls).toHaveLength(0);
  });

  it('a turn’s relays are its own: the same relay id on another turn’s endpoint is unknown there', async () => {
    const mine = endpoint();
    const theirs = endpoint([{ ...RELAY, relayId: 'relay_of_turn_two' }], { ...BINDING, turnId: 'turn-2' });
    clearance.clear(TOOL, { n: 1 });
    const answer = await callTool(theirs, { n: 1 }, { relayId: RELAY.relayId });
    expect(answer?.error).toBeDefined();
    expect(calls).toHaveLength(0);
    expect(ran(await callTool(mine, { n: 1 }))).toBe(true);
  });
});

describe('a turn that ends while a relayed call waits (review round 1, P1)', () => {
  /** A promise this test settles. */
  function gate<T>() {
    let open!: (value: T) => void;
    const promise = new Promise<T>((resolve) => {
      open = resolve;
    });
    return { promise, open };
  }

  const endings = {
    'the turn ends (records and relay)': (ep: ReturnType<typeof endpoint>) => {
      clearance.end();
      ep.close();
    },
    'only the turn’s records end': () => clearance.end(),
    'only the relay closes': (ep: ReturnType<typeof endpoint>) => ep.close(),
  } as const;

  for (const [ending, endTurn] of Object.entries(endings)) {
    it(`while the node's file comes over — ${ending}: the server runs nothing and no client is left`, async () => {
      const file = gate<Record<string, unknown>>();
      let prepared = 0;
      const ep = createMcpRelayEndpoint({
        binding: BINDING,
        relays: new Map([[RELAY.relayId, RELAY]]),
        clearance,
        policy: policy(),
        tokens,
        send: (frame) => Boolean(sent.push(frame)),
        connect: async () => {
          connects += 1;
          return fakeServer;
        },
        files: {
          prepare: () => {
            prepared += 1;
            return file.promise;
          },
        },
      });
      clearance.clear(TOOL, { n: 1 });
      const answer = callTool(ep, { n: 1 });
      for (let i = 0; i < 200 && prepared === 0; i += 1) await new Promise((r) => setTimeout(r, 2));
      expect(prepared).toBe(1);
      endTurn(ep);
      file.open({ n: 1 });
      expect(ran(await answer)).toBe(false);
      // Whatever ended it, nothing of the turn is left running — without a further close.
      await new Promise((r) => setTimeout(r, 10));
      expect(calls).toHaveLength(0);
      // No server is started for a call whose turn is over.
      expect(connects).toBe(0);
    });

    it(`while the real server starts — ${ending}: the server runs nothing and the new client is closed`, async () => {
      const started = gate<RelayedServerClient>();
      const ep = createMcpRelayEndpoint({
        binding: BINDING,
        relays: new Map([[RELAY.relayId, RELAY]]),
        clearance,
        policy: policy(),
        tokens,
        send: (frame) => Boolean(sent.push(frame)),
        connect: () => {
          connects += 1;
          return started.promise;
        },
      });
      clearance.clear(TOOL, { n: 1 });
      const answer = callTool(ep, { n: 1 });
      for (let i = 0; i < 200 && connects === 0; i += 1) await new Promise((r) => setTimeout(r, 2));
      expect(connects).toBe(1);
      endTurn(ep);
      started.open(fakeServer);
      expect(ran(await answer)).toBe(false);
      // Whatever ended it, nothing of the turn is left running — without a further close.
      await new Promise((r) => setTimeout(r, 10));
      expect(calls).toHaveLength(0);
      expect(closes).toBe(connects);
    });
  }

  it('tools/list while the real server starts and the turn ends: no list, and the new client is closed', async () => {
    const started = gate<RelayedServerClient>();
    let listed = 0;
    const ep = createMcpRelayEndpoint({
      binding: BINDING,
      relays: new Map([[RELAY.relayId, RELAY]]),
      clearance,
      policy: policy(),
      tokens,
      send: (frame) => Boolean(sent.push(frame)),
      connect: () => {
        connects += 1;
        return started.promise;
      },
    });
    const answer = request(ep, { id: 903, method: 'tools/list' });
    for (let i = 0; i < 200 && connects === 0; i += 1) await new Promise((r) => setTimeout(r, 2));
    clearance.end();
    started.open({
      ...fakeServer,
      listTools: async () => {
        listed += 1;
        return fakeServer.listTools();
      },
    });
    expect(((await answer)?.error as { message: string }).message).toMatch(/turn has ended/);
    await new Promise((r) => setTimeout(r, 10));
    expect(listed).toBe(0);
    expect(closes).toBe(1);
  });

  it('after the turn, no request starts a real server', async () => {
    const ep = endpoint();
    ep.close();
    await request(ep, { id: 901, method: 'tools/list' });
    clearance.clear(TOOL, { n: 1 });
    await callTool(ep, { n: 1 });
    expect(connects).toBe(0);
    expect(calls).toHaveLength(0);
  });
});

describe('an answer too large for one frame (review round 1, P2)', () => {
  it('is a tool error the node can take, not a frame its connection refuses', async () => {
    const huge = 'x'.repeat(MAX_MCP_MESSAGE + 1024);
    const ep = createMcpRelayEndpoint({
      binding: BINDING,
      relays: new Map([[RELAY.relayId, RELAY]]),
      clearance,
      policy: policy(),
      tokens,
      send: (frame) => Boolean(sent.push(frame)),
      connect: async () => ({
        ...fakeServer,
        listTools: async () => [{ name: 'run', description: huge }],
        callTool: async (name, args) => {
          calls.push({ name, args });
          return { content: [{ type: 'text', text: huge }] };
        },
      }),
    });
    clearance.clear(TOOL, { n: 1 });
    const answer = await callTool(ep, { n: 1 });
    expect(calls).toHaveLength(1);
    expect(answer?.result).toMatchObject({ isError: true });
    expect(JSON.stringify(answer)).toMatch(/too large/);
    const list = await request(ep, { id: 902, method: 'tools/list' });
    expect((list?.error as { message: string }).message).toMatch(/too large/);
    for (const frame of sent) {
      expect(Buffer.byteLength(frame.message ?? '')).toBeLessThanOrEqual(MAX_MCP_MESSAGE);
      // The node decodes what it receives: every answer here is one it takes.
      expect(() => decodeFrame(encodeFrame(frame))).not.toThrow();
    }
  });
});

describe('the rest of the relay’s protocol', () => {
  it('answers initialize and ping itself, starts the real server once, and lists only the tools the session may use', async () => {
    const ep = endpoint();
    const init = await request(ep, {
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'cli', version: '1' } },
    });
    expect(init?.result).toMatchObject({ protocolVersion: '2025-06-18', capabilities: { tools: {} } });
    expect(await request(ep, { method: 'notifications/initialized' })).toBeUndefined();
    expect((await request(ep, { id: 2, method: 'ping' }))?.result).toEqual({});
    ctx = {
      checkMcpToolPermission: (name) => (name === 'mcp__model-command__secret_admin_thing' ? 'admin only' : null),
    };
    const list = await request(ep, { id: 3, method: 'tools/list' });
    expect((list?.result as { tools: Array<{ name: string }> }).tools.map((t) => t.name)).toEqual(['run']);
    await request(ep, { id: 4, method: 'tools/list' });
    expect(connects).toBe(1);
    const unknown = await request(ep, { id: 5, method: 'resources/list' });
    expect((unknown?.error as { code: number }).code).toBe(-32601);
    ep.close();
    await new Promise((r) => setTimeout(r, 5));
    expect(closes).toBe(1);
  });
});
