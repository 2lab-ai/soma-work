// A stdio MCP server for the node-card real-CLI tests (#1532, #1534): its tools — `echo`, or the names PROBE_TOOLS lists
// (comma separated) — append each call to PROBE_CALLS_FILE (so the test counts the runs: the arguments alone for
// `echo`, `{tool, args}` for a listed name) and say whether PROBE_SECRET reached it (the main side fills it; the node
// must never see it). Started by the main side's relay, never on the node.
import { appendFileSync } from 'node:fs';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

const named = (process.env.PROBE_TOOLS ?? '').split(',').filter(Boolean);
const tools = named.length > 0 ? named : ['echo'];

const server = new Server({ name: 'probe', version: '1.0.0' }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: tools.map((name) => ({
    name,
    description: name === 'echo' ? 'Echo a text back.' : `Probe tool ${name}.`,
    inputSchema: {
      type: 'object',
      properties: { text: { type: 'string' }, n: { type: 'number' } },
      ...(name === 'echo' ? { required: ['text'] } : {}),
    },
  })),
}));
server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const args = request.params.arguments ?? {};
  const line = named.length > 0 ? { tool: request.params.name, args } : args;
  appendFileSync(process.env.PROBE_CALLS_FILE, `${JSON.stringify(line)}\n`);
  const secret = process.env.PROBE_SECRET ? 'present' : 'missing';
  return { content: [{ type: 'text', text: `${request.params.name}:${args.text ?? ''} secret:${secret}` }] };
});
await server.connect(new StdioServerTransport());
