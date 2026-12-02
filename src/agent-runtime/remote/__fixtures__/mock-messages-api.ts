/**
 * A local stand-in for the Anthropic Messages API, for the remote-node contract tests (#1526).
 *
 * It answers `POST /v1/messages` only, streaming (SSE) or not, from a script the test sets: the script reads the
 * conversation in the request (the messages the CLI sends) and returns the assistant turn to play. Anything else is
 * unexpected and fails the test: another path, a request the script has no answer for. `unexpected` lists them so the
 * suite can assert it stays empty — a mock that quietly answers what it was not written for proves nothing.
 */
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';

export interface MockRequest {
  readonly path: string;
  readonly headers: http.IncomingHttpHeaders;
  // biome-ignore lint/suspicious/noExplicitAny: the request body is the CLI's JSON, read structurally by scripts.
  readonly body: any;
}

export type MockBlock =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'tool_use'; readonly id: string; readonly name: string; readonly input: unknown };

export interface MockReply {
  readonly blocks: readonly MockBlock[];
  readonly stopReason: 'end_turn' | 'tool_use';
  /** Split a text block's deltas into pieces of this many characters (a large answer streams in many events). */
  readonly textChunk?: number;
}

export type MockScript = (request: MockRequest) => MockReply | undefined;

export interface MockMessagesApi {
  readonly url: string;
  readonly requests: MockRequest[];
  readonly unexpected: string[];
  setScript(script: MockScript): void;
  close(): Promise<void>;
}

/** Text of every block of a message content (string or block list), tool results included. */
// biome-ignore lint/suspicious/noExplicitAny: structural read of the CLI's request JSON.
export function contentText(content: any): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((block) => {
      if (block?.type === 'text') return String(block.text ?? '');
      if (block?.type === 'tool_result') return contentText(block.content);
      return '';
    })
    .join('\n');
}

/** The tool results in the last message of a request (the CLI reports a tool's outcome in its next request). */
// biome-ignore lint/suspicious/noExplicitAny: structural read of the CLI's request JSON.
export function lastToolResults(body: any): Array<{ toolUseId: string; isError: boolean; text: string }> {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  const last = messages[messages.length - 1];
  if (!last || !Array.isArray(last.content)) return [];
  return last.content
    .filter((block: { type?: string }) => block?.type === 'tool_result')
    .map((block: { tool_use_id: string; is_error?: boolean; content: unknown }) => ({
      toolUseId: block.tool_use_id,
      isError: block.is_error === true,
      text: contentText(block.content),
    }));
}

function sseEvents(model: string, reply: MockReply): Array<[string, unknown]> {
  const events: Array<[string, unknown]> = [
    [
      'message_start',
      {
        type: 'message_start',
        message: {
          id: `msg_mock_${Math.random().toString(36).slice(2)}`,
          type: 'message',
          role: 'assistant',
          model,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 10, output_tokens: 1 },
        },
      },
    ],
  ];
  reply.blocks.forEach((block, index) => {
    if (block.type === 'text') {
      events.push([
        'content_block_start',
        { type: 'content_block_start', index, content_block: { type: 'text', text: '' } },
      ]);
      const size = reply.textChunk ?? (block.text.length || 1);
      for (let at = 0; at < block.text.length; at += size) {
        events.push([
          'content_block_delta',
          { type: 'content_block_delta', index, delta: { type: 'text_delta', text: block.text.slice(at, at + size) } },
        ]);
      }
    } else {
      events.push([
        'content_block_start',
        {
          type: 'content_block_start',
          index,
          content_block: { type: 'tool_use', id: block.id, name: block.name, input: {} },
        },
      ]);
      events.push([
        'content_block_delta',
        {
          type: 'content_block_delta',
          index,
          delta: { type: 'input_json_delta', partial_json: JSON.stringify(block.input) },
        },
      ]);
    }
    events.push(['content_block_stop', { type: 'content_block_stop', index }]);
  });
  events.push([
    'message_delta',
    {
      type: 'message_delta',
      delta: { stop_reason: reply.stopReason, stop_sequence: null },
      usage: { output_tokens: 5 },
    },
  ]);
  events.push(['message_stop', { type: 'message_stop' }]);
  return events;
}

function jsonMessage(model: string, reply: MockReply): unknown {
  return {
    id: `msg_mock_${Math.random().toString(36).slice(2)}`,
    type: 'message',
    role: 'assistant',
    model,
    content: reply.blocks.map((block) =>
      block.type === 'text'
        ? { type: 'text', text: block.text }
        : { type: 'tool_use', id: block.id, name: block.name, input: block.input },
    ),
    stop_reason: reply.stopReason,
    stop_sequence: null,
    usage: { input_tokens: 10, output_tokens: 5 },
  };
}

export async function startMockMessagesApi(): Promise<MockMessagesApi> {
  const requests: MockRequest[] = [];
  const unexpected: string[] = [];
  let script: MockScript = () => undefined;

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const path = req.url ?? '';
      const raw = Buffer.concat(chunks).toString('utf8');
      // biome-ignore lint/suspicious/noExplicitAny: the CLI's JSON body.
      let body: any;
      try {
        body = raw ? JSON.parse(raw) : undefined;
      } catch {
        body = raw;
      }
      const request: MockRequest = { path, headers: req.headers, body };
      requests.push(request);
      const fail = (status: number, why: string) => {
        unexpected.push(`${req.method} ${path}: ${why}`);
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: `mock: ${why}` } }));
      };
      if (req.method !== 'POST' || !/^\/v1\/messages(\?|$)/.test(path)) {
        fail(404, 'unexpected path');
        return;
      }
      let reply: MockReply | undefined;
      try {
        reply = script(request);
      } catch (error) {
        fail(500, `script threw: ${(error as Error).message}`);
        return;
      }
      if (!reply) {
        fail(400, 'no scripted answer for this conversation');
        return;
      }
      const model = typeof body?.model === 'string' ? body.model : 'claude-mock';
      if (body?.stream === true) {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
        for (const [event, data] of sseEvents(model, reply))
          res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        res.end();
      } else {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(jsonMessage(model, reply)));
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    unexpected,
    setScript(next) {
      script = next;
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}
