/** The bot's own grant store, on its data directory. The store itself lives in somalib, shared with the MCP servers. */
import { McpToolGrantStore } from 'somalib/permission/mcp-tool-grant-store';
import { DATA_DIR } from './env-paths';

export * from 'somalib/permission/mcp-tool-grant-store';

export const mcpToolGrantStore = new McpToolGrantStore(DATA_DIR);
