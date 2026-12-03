/**
 * `soma-agent mcp-relay <relayId>` (#1532, .prd/42 §1 · §2, R6): the stdio MCP server a node CLI starts in place of a
 * server the main side keeps. It holds nothing and decides nothing: each JSON-RPC message the CLI writes (one per line)
 * goes to the agent's loopback turn proxy with the turn's token (from the CLI's env — the relay inherits it), which
 * sends it over the turn's data connection as an `mcp` frame; the main side's answer comes back as the HTTP body and
 * is written to the CLI as one line. A message the main side does not answer (a notification) gets no line.
 *
 * When the proxy cannot be reached or refuses, a request still gets an answer — a JSON-RPC error with its id — so the
 * CLI never waits on a call that went nowhere.
 */
import * as http from 'node:http';

/** The proxy route a relay posts to: `/mcp-relay/<relayId>`. */
export const MCP_RELAY_ROUTE = '/mcp-relay/';
/** The longest line the relay reads (one JSON-RPC message; the wire carries at most this). */
export const MAX_RELAY_LINE = 4 * 1024 * 1024;

export interface McpRelayIo {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly stdin: NodeJS.ReadableStream;
  readonly write: (text: string) => void;
  readonly stderr: (text: string) => void;
}

function idOf(line: string): string | number | null | undefined {
  try {
    const message = JSON.parse(line) as { id?: unknown; method?: unknown };
    if (typeof message.method !== 'string') return undefined;
    return typeof message.id === 'string' || typeof message.id === 'number' ? message.id : undefined;
  } catch {
    return null;
  }
}

function post(url: URL, token: string, body: string): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const request = http.request(
      url,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body),
          'x-api-key': token,
        },
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('end', () =>
          resolve({ status: response.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }),
        );
        response.on('error', reject);
      },
    );
    request.on('error', reject);
    request.end(body);
  });
}

/** Run the relay until the CLI closes its stdin and every message it sent was answered; resolves with an exit code. */
export async function runMcpRelay(relayId: string, io: McpRelayIo): Promise<number> {
  const base = io.env.SOMA_AGENT_TURN_URL;
  const token = io.env.SOMA_AGENT_TURN_TOKEN;
  if (!base || !token) {
    io.stderr('soma-agent mcp-relay: no turn proxy in this environment (SOMA_AGENT_TURN_URL, SOMA_AGENT_TURN_TOKEN)\n');
    return 1;
  }
  const url = new URL(`${MCP_RELAY_ROUTE}${encodeURIComponent(relayId)}`, base);
  const inFlight = new Set<Promise<void>>();

  const relay = (line: string) => {
    const id = idOf(line);
    const failed = (why: string) => {
      if (id === undefined) return;
      io.write(
        `${JSON.stringify({ jsonrpc: '2.0', id: id ?? null, error: { code: -32603, message: `relay: ${why}` } })}\n`,
      );
    };
    const done = post(url, token, line).then(
      ({ status, text }) => {
        if (status === 200 && text.length > 0) io.write(`${text}\n`);
        else if (status !== 200 && status !== 204)
          failed(`the turn proxy answered ${status}${text ? `: ${text.trim()}` : ''}`);
      },
      (error: Error) => failed(`the turn proxy could not be reached: ${error.message}`),
    );
    inFlight.add(done);
    void done.finally(() => inFlight.delete(done));
  };

  await new Promise<void>((resolve) => {
    let buffer = '';
    io.stdin.setEncoding?.('utf8');
    io.stdin.on('data', (chunk: string | Buffer) => {
      buffer += chunk.toString();
      for (let at = buffer.indexOf('\n'); at !== -1; at = buffer.indexOf('\n')) {
        const line = buffer.slice(0, at).replace(/\r$/, '');
        buffer = buffer.slice(at + 1);
        if (line.trim().length > 0) relay(line);
      }
      if (buffer.length > MAX_RELAY_LINE) {
        io.stderr('soma-agent mcp-relay: a message longer than the relay carries was dropped\n');
        buffer = '';
      }
    });
    io.stdin.on('end', () => {
      if (buffer.trim().length > 0) relay(buffer);
      resolve();
    });
    io.stdin.on('error', () => resolve());
  });
  while (inFlight.size > 0) await Promise.allSettled([...inFlight]);
  return 0;
}
