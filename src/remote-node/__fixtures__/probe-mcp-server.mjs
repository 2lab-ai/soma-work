// A stdio MCP server for the RN-4b real-CLI test (#1532): one tool, `echo`, that appends each call's arguments to
// PROBE_CALLS_FILE (so the test counts the runs) and says whether PROBE_SECRET reached it (the main side fills it; the
// node must never see it). Started by the main side's relay, never on the node.
import { appendFileSync } from 'node:fs';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

const server = new Server({ name: 'probe', version: '1.0.0' }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: 'echo',
      description: 'Echo a text back.',
      inputSchema: {
        type: 'object',
        properties: { text: { type: 'string' }, n: { type: 'number' } },
        required: ['text'],
      },
    },
  ],
}));
server.setRequestHandler(CallToolRequestSchema, async (request) => {
  appendFileSync(process.env.PROBE_CALLS_FILE, `${JSON.stringify(request.params.arguments ?? {})}\n`);
  const secret = process.env.PROBE_SECRET ? 'present' : 'missing';
  return { content: [{ type: 'text', text: `echo:${request.params.arguments?.text} secret:${secret}` }] };
});
await server.connect(new StdioServerTransport());
