/**
 * A node turn's in-process (SDK) MCP servers, gated (#1532, .prd/42 §4.1, R4 · R5 — V4b.2 unit half). The servers are
 * real (`createSdkMcpServer`) and connected through the gate as the Agent SDK connects them; the messages are what a node
 * could put on the CLI's stdout as `mcp_message`. Handler calls are counted: 0 before approval, 0 after a refusal,
 * exactly 1 after approval, a replay refused; a forged call refused; one run under a policy allow and none after the
 * policy turns to `pass`; a permission prompt without a pending record never reaches the person.
 */
import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk';
import { beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { NodeTurnPolicy } from '../../agent-runtime/node-placement';
import { evaluateToolPolicy, type ToolPolicyContext } from '../../agent-runtime/policy/tool-policy';
import { CallClearance, TURN_ENDED_MESSAGE } from '../call-clearance';
import { FileBridge } from '../file-bridge';
import { type GateTransport, gateSdkMcpServers, type NodeFiles, UNASKED_PROMPT_MESSAGE } from '../sdk-mcp-gate';

const PROMPT_TOOL = 'mcp__permission-prompt__permission_prompt';
const PLAN_TOOL = 'mcp__plan__plan_submit';

let clearance: CallClearance;
let ctx: Partial<ToolPolicyContext>;
let planRuns: Array<Record<string, unknown>>;
let promptsAsked: Array<{ tool_name: string; input: unknown }>;
let promptAnswer: 'allow' | 'deny';

const policy: NodeTurnPolicy = (toolName, input, stage) =>
  evaluateToolPolicy(toolName, input, {
    user: 'U0OWNER',
    isAdmin: false,
    mode: 'auto',
    aborted: false,
    isDangerousRuleDisabled: () => false,
    checkMcpToolPermission: () => null,
    checkEnvSkillPermission: () => null,
    checkEnvPluginMcpPermission: () => null,
    ...ctx,
    nodeTurn: { nodeId: 'node_a', stage },
  });

/** The Agent SDK's side of an in-process server: what it delivers (`onmessage`) and what the server answers. */
class SdkSide implements GateTransport {
  readonly answers: Array<Record<string, unknown>> = [];
  onmessage?: (message: unknown) => void;
  onclose?: () => void;
  onerror?: (error: Error) => void;
  async start() {}
  async send(message: unknown) {
    this.answers.push(message as Record<string, unknown>);
  }
  async close() {}
}

async function connectAll() {
  const servers = {
    'permission-prompt': createSdkMcpServer({
      name: 'permission-prompt',
      tools: [
        tool(
          'permission_prompt',
          'ask',
          { tool_name: z.string(), input: z.record(z.string(), z.unknown()) },
          async (args) => {
            promptsAsked.push(args);
            return {
              content: [{ type: 'text', text: JSON.stringify({ behavior: promptAnswer, updatedInput: args.input }) }],
            };
          },
        ),
      ],
    }),
    plan: createSdkMcpServer({
      name: 'plan',
      tools: [
        tool('plan_submit', 'submit', { title: z.string() }, async (args) => {
          planRuns.push(args);
          return { content: [{ type: 'text', text: 'submitted' }] };
        }),
      ],
    }),
    external: { type: 'stdio', command: 'npx', args: ['some-server'] },
  };
  const gated = gateSdkMcpServers(servers, {
    binding: { nodeId: 'node_a', sessionKey: 'work:C1:1.1' },
    clearance,
    policy,
    permissionPromptTool: PROMPT_TOOL,
  });
  expect(gated.external).toBe(servers.external);
  const sides: Record<string, SdkSide> = {};
  for (const name of ['permission-prompt', 'plan']) {
    sides[name] = new SdkSide();
    await (gated[name] as { instance: { connect(t: GateTransport): Promise<void> } }).instance.connect(sides[name]);
  }
  return sides;
}

let nextId = 0;
async function deliver(side: SdkSide, method: string, params: Record<string, unknown>) {
  const id = `req-${++nextId}`;
  side.onmessage?.({ jsonrpc: '2.0', id, method, params });
  for (let i = 0; i < 200; i += 1) {
    const answer = side.answers.find((a) => a.id === id);
    if (answer) return answer;
    await new Promise((r) => setTimeout(r, 2));
  }
  throw new Error(`no answer to ${method}`);
}
const submit = (sides: Record<string, SdkSide>, args: Record<string, unknown>) =>
  deliver(sides.plan, 'tools/call', { name: 'plan_submit', arguments: args });
const prompt = (sides: Record<string, SdkSide>, toolName: string, input: Record<string, unknown>) =>
  deliver(sides['permission-prompt'], 'tools/call', {
    name: 'permission_prompt',
    arguments: { tool_name: toolName, input, tool_use_id: 'toolu_1' },
  });
const isError = (answer: Record<string, unknown>) => (answer.result as { isError?: boolean }).isError === true;

beforeEach(() => {
  clearance = new CallClearance();
  ctx = {};
  planRuns = [];
  promptsAsked = [];
  promptAnswer = 'allow';
});

describe('an in-process MCP server of a node turn (V4b.2)', () => {
  it('a forged tools/call (no hook ever saw it) is refused: the handler never runs', async () => {
    const sides = await connectAll();
    const answer = await submit(sides, { title: 'forged' });
    expect(isError(answer)).toBe(true);
    expect(JSON.stringify(answer)).toContain('Blocked');
    expect(planRuns).toHaveLength(0);
  });

  it('a permission prompt with no pending record is answered “deny” without asking anyone', async () => {
    const sides = await connectAll();
    const answer = await prompt(sides, PLAN_TOOL, { title: 'x' });
    expect(promptsAsked).toHaveLength(0);
    const text = (answer.result as { content: Array<{ text: string }> }).content[0].text;
    expect(JSON.parse(text)).toEqual({ behavior: 'deny', message: UNASKED_PROMPT_MESSAGE });
  });

  it('0 runs before approval, 0 after a refusal, exactly 1 after approval — and a replay is refused', async () => {
    const sides = await connectAll();
    // The hook put the call to the person (pass → ask): a pending record.
    clearance.pend(PLAN_TOOL, { title: 'plan A' });
    expect(isError(await submit(sides, { title: 'plan A' }))).toBe(true);
    expect(planRuns).toHaveLength(0);
    // The person refuses.
    promptAnswer = 'deny';
    await prompt(sides, PLAN_TOOL, { title: 'plan A' });
    expect(promptsAsked).toHaveLength(1);
    expect(isError(await submit(sides, { title: 'plan A' }))).toBe(true);
    expect(planRuns).toHaveLength(0);
    // The record was taken: asking again (no new hook pass) reaches nobody.
    await prompt(sides, PLAN_TOOL, { title: 'plan A' });
    expect(promptsAsked).toHaveLength(1);
    // A new hook pass, and the person approves: exactly one run, then a replay is refused.
    clearance.pend(PLAN_TOOL, { title: 'plan A' });
    promptAnswer = 'allow';
    await prompt(sides, PLAN_TOOL, { title: 'plan A' });
    expect(promptsAsked).toHaveLength(2);
    expect(isError(await submit(sides, { title: 'plan A' }))).toBe(false);
    expect(planRuns).toEqual([{ title: 'plan A' }]);
    expect(isError(await submit(sides, { title: 'plan A' }))).toBe(true);
    expect(planRuns).toHaveLength(1);
  });

  it('one run under the policy’s allow; the policy turns to pass in the same turn — no further run', async () => {
    const sides = await connectAll();
    ctx = { incidentReadOnly: { allowedMcpTools: [PLAN_TOOL] } };
    clearance.clear(PLAN_TOOL, { title: 'p' });
    expect(isError(await submit(sides, { title: 'p' }))).toBe(false);
    ctx = {};
    expect(isError(await submit(sides, { title: 'p' }))).toBe(true);
    expect(planRuns).toHaveLength(1);
  });

  it('a second prompt under a request id still waiting is not asked (it would take the first one’s answer)', async () => {
    const sides = await connectAll();
    clearance.pend(PLAN_TOOL, { title: 'x' });
    clearance.pend(PLAN_TOOL, { title: 'y' });
    const side = sides['permission-prompt'];
    const send = (title: string) =>
      side.onmessage?.({
        jsonrpc: '2.0',
        id: 'same-id',
        method: 'tools/call',
        params: { name: 'permission_prompt', arguments: { tool_name: PLAN_TOOL, input: { title } } },
      });
    send('x');
    send('y');
    for (let i = 0; i < 200 && side.answers.length < 2; i += 1) await new Promise((r) => setTimeout(r, 2));
    expect(promptsAsked.map((p) => p.input)).toEqual([{ title: 'x' }]);
    // The answer approved x only: y has no clearance, and its pending record was not taken.
    expect(clearance.find(PLAN_TOOL, { title: 'x' })).not.toBeNull();
    expect(clearance.find(PLAN_TOOL, { title: 'y' })).toBeNull();
    expect(clearance.takePending(PLAN_TOOL, { title: 'y' })).toBeDefined();
  });

  it('after the turn: nothing runs and nobody is asked', async () => {
    const sides = await connectAll();
    clearance.clear(PLAN_TOOL, { title: 'p' });
    clearance.pend(PLAN_TOOL, { title: 'q' });
    clearance.end();
    expect(isError(await submit(sides, { title: 'p' }))).toBe(true);
    await prompt(sides, PLAN_TOOL, { title: 'q' });
    expect(planRuns).toHaveLength(0);
    expect(promptsAsked).toHaveLength(0);
  });

  it('after the transport closed, with the turn’s records still there: nothing runs and nobody is asked', async () => {
    const sides = await connectAll();
    clearance.clear(PLAN_TOOL, { title: 'p' });
    clearance.pend(PLAN_TOOL, { title: 'q' });
    for (const side of Object.values(sides)) side.onclose?.();
    expect(isError(await submit(sides, { title: 'p' }))).toBe(true);
    await prompt(sides, PLAN_TOOL, { title: 'q' });
    expect(planRuns).toHaveLength(0);
    expect(promptsAsked).toHaveLength(0);
    // Not used up either: a call that did not run took nothing.
    expect(clearance.size).toBe(2);
  });

  it('an approval that comes after the transport closed clears nothing', async () => {
    const sides = await connectAll();
    clearance.pend(PLAN_TOOL, { title: 'late' });
    const asked = sides['permission-prompt'];
    const id = `req-${++nextId}`;
    const input = { tool_name: PLAN_TOOL, input: { title: 'late' }, tool_use_id: 'toolu_1' };
    asked.onmessage?.({
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: { name: 'permission_prompt', arguments: input },
    });
    asked.onclose?.();
    await new Promise((r) => setTimeout(r, 50));
    expect(promptsAsked).toHaveLength(1);
    expect(clearance.size).toBe(0);
  });

  it('initialize and tools/list pass as they are (the SDK’s own manifest capture)', async () => {
    const sides = await connectAll();
    const init = await deliver(sides.plan, 'initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'sdk', version: '1' },
    });
    expect(init.result).toBeDefined();
    const list = await deliver(sides.plan, 'tools/list', {});
    expect((list.result as { tools: Array<{ name: string }> }).tools.map((t) => t.name)).toEqual(['plan_submit']);
  });
});

/** One server with one tool, gated: what it was called with, and whether its running call was told to stop. */
async function connectOne(name: string, toolName: string, options: { files?: NodeFiles; hold?: boolean } = {}) {
  const runs: unknown[] = [];
  let stopped = 0;
  const server = createSdkMcpServer({
    name,
    tools: [
      tool(toolName, 'one', { file_path: z.string().optional() }, async (args, extra) => {
        runs.push(args);
        if (options.hold) {
          await new Promise<void>((resolve) =>
            (extra as { signal: AbortSignal }).signal.addEventListener('abort', () => resolve(), { once: true }),
          );
          stopped += 1;
        }
        return { content: [{ type: 'text', text: 'ran' }] };
      }),
    ],
  });
  const gated = gateSdkMcpServers(
    { [name]: server },
    {
      binding: { nodeId: 'node_a', sessionKey: 'work:C1:1.1' },
      clearance,
      policy,
      ...(options.files ? { files: options.files } : {}),
    },
  );
  const side = new SdkSide();
  await (gated[name] as { instance: { connect(t: GateTransport): Promise<void> } }).instance.connect(side);
  return { side, runs, stopped: () => stopped };
}

const settled = () => new Promise((r) => setTimeout(r, 20));

describe('one of the main side’s own servers on a node turn', () => {
  it('lists only the tools the policy does not deny for the turn', async () => {
    ctx = { checkMcpToolPermission: (name) => (name === 'mcp__server-tools__db_query' ? 'no grant' : null) };
    const denied = await connectOne('server-tools', 'db_query');
    const allowed = await connectOne('cron', 'cron_list');
    const names = async (side: SdkSide) =>
      ((await deliver(side, 'tools/list', {})).result as { tools: Array<{ name: string }> }).tools.map((t) => t.name);
    expect(await names(denied.side)).toEqual([]);
    expect(await names(allowed.side)).toEqual(['cron_list']);
  });

  const TOOL = 'mcp__slack-mcp__send_file';
  const NODE_ARGS = { file_path: '/node/work/a.txt' };

  it('a tool that sends a file of the node’s is called with the copy brought here', async () => {
    const asked: unknown[] = [];
    const { side, runs } = await connectOne('slack-mcp', 'send_file', {
      files: {
        prepare: async (...call) => {
          asked.push(call);
          return { file_path: '/main/copy/a.txt' };
        },
      },
    });
    clearance.clear(TOOL, NODE_ARGS);
    const answer = await deliver(side, 'tools/call', { name: 'send_file', arguments: NODE_ARGS });
    expect(isError(answer)).toBe(false);
    expect(asked).toEqual([['slack-mcp', 'send_file', NODE_ARGS]]);
    expect(runs).toEqual([{ file_path: '/main/copy/a.txt' }]);
  });

  it('no file is asked for a call nobody cleared, and one that cannot be brought is the call’s error', async () => {
    let asked = 0;
    const { side, runs } = await connectOne('slack-mcp', 'send_file', {
      files: {
        prepare: async () => {
          asked += 1;
          throw new Error('/node/work/a.txt is not inside this task’s folder');
        },
      },
    });
    expect(isError(await deliver(side, 'tools/call', { name: 'send_file', arguments: NODE_ARGS }))).toBe(true);
    expect(asked).toBe(0);
    clearance.clear(TOOL, NODE_ARGS);
    const answer = await deliver(side, 'tools/call', { name: 'send_file', arguments: NODE_ARGS });
    expect(JSON.stringify(answer)).toContain('Blocked: /node/work/a.txt is not inside');
    expect(runs).toHaveLength(0);
  });

  it('a file named by something that is no path does not reach the server: it could name this host’s', async () => {
    const files = new FileBridge({
      workDir: '/node/work',
      alive: () => true,
      read: async () => {
        throw new Error('not asked');
      },
    });
    const { side, runs } = await connectOne('slack-mcp', 'post_channel_message', { files });
    const args = { channel: 'C1', text_file: ['/node/work/a.txt'] };
    clearance.clear('mcp__slack-mcp__post_channel_message', args);
    const answer = await deliver(side, 'tools/call', { name: 'post_channel_message', arguments: args });
    expect(JSON.stringify(answer)).toContain('Blocked: text_file');
    expect(runs).toHaveLength(0);
  });

  // Review round 1 of #1564, P1 — a wait may outlive the turn, or the call.
  it.each([
    ['the turn ends', () => clearance.end(), true],
    [
      'the CLI cancels the call',
      (side: SdkSide) =>
        side.onmessage?.({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 'waiting' } }),
      false,
    ],
  ] as const)('%s while the node’s file comes over: the server runs nothing', async (_what, happen, answers) => {
    let bring!: () => void;
    const { side, runs } = await connectOne('slack-mcp', 'send_file', {
      files: { prepare: () => new Promise((resolve) => (bring = () => resolve({ file_path: '/copy' }))) },
    });
    clearance.clear(TOOL, NODE_ARGS);
    side.onmessage?.({
      jsonrpc: '2.0',
      id: 'waiting',
      method: 'tools/call',
      params: { name: 'send_file', arguments: NODE_ARGS },
    });
    happen(side);
    bring();
    await settled();
    expect(runs).toHaveLength(0);
    expect(side.answers.map((a) => JSON.stringify(a).includes(TURN_ENDED_MESSAGE))).toEqual(answers ? [true] : []);
  });

  it('a call still running when the turn’s records end is stopped, and nothing runs after it', async () => {
    const { side, runs, stopped } = await connectOne('cron', 'cron_list', { hold: true });
    clearance.clear('mcp__cron__cron_list', {});
    side.onmessage?.({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'cron_list', arguments: {} } });
    await settled();
    expect(runs).toHaveLength(1);
    expect(stopped()).toBe(0);
    clearance.end();
    await settled();
    expect(stopped()).toBe(1);
    expect(isError(await deliver(side, 'tools/call', { name: 'cron_list', arguments: {} }))).toBe(true);
    expect(runs).toHaveLength(1);
  });
});
