import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BaseMcpServer, type McpServerEnv, type ToolCallContext, type ToolResult } from './base-mcp-server.js';

/**
 * A server in the bot's process: the host hands it to the Agent SDK, which only calls `connect(transport)` and closes
 * that transport when the turn's query ends. The real MCP protocol here, over an in-memory pair.
 */

const text = (value: string): ToolResult => ({ content: [{ type: 'text', text: value }] });

class ProbeServer extends BaseMcpServer {
  closed = 0;
  signals: AbortSignal[] = [];

  constructor(env: McpServerEnv = {}) {
    super('probe', env);
  }

  defineTools() {
    return ['who', 'fail', 'hang'].map((name) => ({ name, description: name, inputSchema: { type: 'object' } }));
  }

  async handleTool(name: string, _args: Record<string, unknown>, context: ToolCallContext): Promise<ToolResult> {
    this.signals.push(context.signal);
    if (name === 'who') {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return text(this.env.WHO ?? 'nobody');
    }
    if (name === 'hang') {
      await new Promise((_resolve, reject) =>
        context.signal.addEventListener('abort', () => reject(new Error('stopped')), { once: true }),
      );
    }
    throw new Error('it broke');
  }

  protected override onClosed(): void {
    this.closed += 1;
  }
}

async function connected(server: BaseMcpServer): Promise<{ client: Client; close: () => Promise<void> }> {
  const [ours, theirs] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '1' });
  await Promise.all([server.connect(theirs), client.connect(ours)]);
  return { client, close: () => theirs.close() };
}

const unhandled: unknown[] = [];
const onUnhandled = (reason: unknown) => unhandled.push(reason);
process.on('unhandledRejection', onUnhandled);
afterEach(() => {
  expect(unhandled.splice(0)).toEqual([]);
});

describe('BaseMcpServer in the host process', () => {
  it('answers initialize, tools/list and tools/call on the transport it is connected to', async () => {
    const { client } = await connected(new ProbeServer({ WHO: 'a' }));
    expect(client.getServerVersion()).toEqual({ name: 'probe', version: '1.0.0' });
    expect((await client.listTools()).tools.map((t) => t.name)).toEqual(['who', 'fail', 'hang']);
    expect(await client.callTool({ name: 'who' })).toEqual(text('a'));
    expect(await client.callTool({ name: 'fail' })).toEqual({ ...text('Error: it broke'), isError: true });
  });

  it('two instances keep their own settings, whatever the order of their calls', async () => {
    const env: McpServerEnv = { WHO: 'a' };
    const a = await connected(new ProbeServer(env));
    env.WHO = 'changed after construction';
    const b = await connected(new ProbeServer({ WHO: 'b' }));
    const answers = await Promise.all(
      Array.from({ length: 20 }, (_, i) => (i % 2 ? a : b).client.callTool({ name: 'who' })),
    );
    answers.forEach((answer, i) => {
      expect(answer).toEqual(text(i % 2 ? 'a' : 'b'));
    });
  });

  it('never reads the bot’s own environment', async () => {
    process.env.WHO = 'the bot';
    try {
      const { client } = await connected(new ProbeServer({}));
      expect(await client.callTool({ name: 'who' })).toEqual(text('nobody'));
    } finally {
      delete process.env.WHO;
    }
  });

  it('a cancelled call is told so', async () => {
    const server = new ProbeServer();
    const { client } = await connected(server);
    const abort = new AbortController();
    const call = client.callTool({ name: 'hang' }, undefined, { signal: abort.signal });
    await vi.waitFor(() => expect(server.signals).toHaveLength(1));
    abort.abort();
    await expect(call).rejects.toThrow();
    await vi.waitFor(() => expect(server.signals[0].aborted).toBe(true));
    expect(server.closed).toBe(0);
  });

  it('the end of the query — its transport closed — stops every call in flight and releases what the server holds', async () => {
    const server = new ProbeServer();
    const { client, close } = await connected(server);
    const calls = [client.callTool({ name: 'hang' }), client.callTool({ name: 'hang' })];
    const settled = Promise.allSettled(calls);
    await vi.waitFor(() => expect(server.signals).toHaveLength(2));
    await close();
    expect(server.signals.every((signal) => signal.aborted)).toBe(true);
    expect(server.closed).toBe(1);
    expect((await settled).map((s) => s.status)).toEqual(['rejected', 'rejected']);
  });

  it('close() from the host does the same, once', async () => {
    const server = new ProbeServer();
    const { client } = await connected(server);
    const call = client.callTool({ name: 'hang' }).catch(() => undefined);
    await vi.waitFor(() => expect(server.signals).toHaveLength(1));
    await server.close();
    await server.close();
    await call;
    expect(server.signals[0].aborted).toBe(true);
    expect(server.closed).toBe(1);
  });

  it('does not log a call’s arguments', async () => {
    const lines: string[] = [];
    const write = vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      lines.push(String(chunk));
      return true;
    });
    process.env.DEBUG = '1';
    try {
      const { client } = await connected(new ProbeServer());
      await client.callTool({ name: 'fail', arguments: { password: 'hunter2-in-args' } });
    } finally {
      delete process.env.DEBUG;
      write.mockRestore();
    }
    expect(lines.join('')).toContain('fail');
    expect(lines.join('')).not.toContain('hunter2-in-args');
  });
});
