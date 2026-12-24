import { StderrLogger } from '../stderr-logger.js';

/**
 * The log of an MCP server that runs inside the bot. As processes of their own the servers wrote to a stderr the CLI
 * kept; here the same lines would land in the bot's log, with the files, queries and hosts of every session's calls.
 * So ordinary work is said only with `DEBUG` set, and a warning or an error by its message — which names what failed,
 * never what it was given — and by its error's class and code. With `DEBUG` they carry the rest too.
 */
export class McpServerLogger extends StderrLogger {
  override info(message: string, data?: unknown): void {
    super.debug(message, data);
  }

  override warn(message: string, data?: unknown): void {
    super.warn(message, process.env.DEBUG ? data : undefined);
  }

  override error(message: string, error?: unknown): void {
    if (process.env.DEBUG) super.error(message, error);
    else super.error(error instanceof Error ? `${message} (${errorKind(error)})` : message);
  }

  /** A tool call that failed: its caller was told why, so the bot only notes it (a warning, not an error of the bot). */
  failure(tool: string, error: unknown): void {
    const message = `Tool ${tool} failed`;
    super.warn(error instanceof Error ? `${message} (${errorKind(error)})` : message);
    if (process.env.DEBUG) super.debug(message, error instanceof Error ? { message: error.message } : error);
  }
}

function errorKind(error: Error): string {
  const code = (error as NodeJS.ErrnoException).code;
  return typeof code === 'string' || typeof code === 'number' ? `${error.name} ${code}` : error.name;
}
