import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { McpServerLogger } from './server-logger.js';

/**
 * Tool definition for MCP servers
 */
export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: object;
}

/**
 * Standard MCP tool result
 */
export interface ToolResult {
  [key: string]: unknown;
  content: Array<{ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }>;
  isError?: boolean;
}

/**
 * Everything one instance is told: whom it runs for, where its files are, what its children may see. It has the shape
 * of a process environment because it was one — but it is a value of this instance. Several turns' instances run at
 * once in one process, so a server never reads `process.env`: that is the bot's, and the same for everyone.
 */
export type McpServerEnv = Readonly<Record<string, string | undefined>>;

/** What a tool call gets beside its arguments. */
export interface ToolCallContext {
  /**
   * Aborted when the call is cancelled and when the turn's query ends. Whatever a call starts — a child process, a
   * wait — stops with it: nothing else will stop it now that the server has no process of its own to end.
   */
  readonly signal: AbortSignal;
}

/**
 * Base class for soma-work's MCP servers, which run inside the bot: one instance per turn, handed to the Agent SDK as
 * an in-process server. The SDK connects its own transport (`connect`) and closes it when the turn's query ends.
 *
 * Handles: Server creation, ListTools/CallTool dispatch, error formatting, the end of the instance.
 *
 * Subclasses implement only:
 *   - defineTools(): tool definitions
 *   - handleTool(name, args, context): tool execution logic
 *   - onClosed(), when the instance holds something of its own (a database handle)
 */
export abstract class BaseMcpServer {
  protected server: Server;
  protected logger: McpServerLogger;
  /**
   * This instance's settings — a copy: what the caller does to its record later changes nothing here. The host reads
   * it, and adds to it what it learns while it assembles the turn (an upload root). It may hold a credential: never
   * logged, never written to the CLI's command line.
   */
  readonly env: Record<string, string | undefined>;
  private serving = false;

  constructor(name: string, env: McpServerEnv = {}, version: string = '1.0.0') {
    this.env = { ...env };
    this.logger = new McpServerLogger(name);
    this.server = new Server({ name, version }, { capabilities: { tools: {} } });
    this.server.onclose = () => {
      if (!this.serving) return; // a transport may report its end more than once
      this.serving = false;
      this.onClosed();
    };
    this.setupHandlers();
  }

  /**
   * Return tool definitions for this server.
   */
  abstract defineTools(): ToolDefinition[];

  /**
   * Handle a tool call. Throw to produce an error response.
   */
  abstract handleTool(name: string, args: Record<string, unknown>, context: ToolCallContext): Promise<ToolResult>;

  /**
   * Format an error into a standard MCP error response.
   * Override in subclasses for enriched error formats (e.g. slack-mcp).
   */
  protected formatError(toolName: string, error: unknown): ToolResult {
    const message = error instanceof Error ? error.message : String(error);
    this.logger.failure(toolName, error);
    return { content: [{ type: 'text', text: `Error: ${message}` }], isError: true };
  }

  /** Serve on `transport` — called by the Agent SDK with its own when the turn's query starts. */
  async connect(transport: Transport): Promise<void> {
    await this.server.connect(transport);
    this.serving = true;
  }

  /** End the instance: its calls are aborted and {@link onClosed} runs. The SDK closing its transport does the same. */
  async close(): Promise<void> {
    await this.server.close();
  }

  /** The instance is over (its query ended): release what it holds beyond its calls. */
  protected onClosed(): void {}

  private setupHandlers(): void {
    this.server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: this.defineTools(),
    }));

    this.server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
      const { name, arguments: args } = request.params;
      // The names of what was passed, never the values: this is the bot's log.
      this.logger.debug(`Tool call: ${name}`, Object.keys(args ?? {}));
      try {
        return await this.handleTool(name, args as Record<string, unknown>, { signal: extra.signal });
      } catch (error) {
        // A cancelled call answers nobody (the protocol drops its reply) and did not fail.
        if (extra.signal.aborted) return { content: [], isError: true };
        return this.formatError(name, error);
      }
    });
  }
}
