/**
 * The main end of a node turn's `api` channel (#1531, .prd/42 §3 · §4, R7): the LLM calls of a CLI on a node, which its
 * node's loopback proxy sent over the turn's data connection, reach the model only through here.
 *
 * Every request must:
 *   - carry the live turn token of exactly this turn — (node, session, turn) of the connection it came on (401);
 *   - be a `POST` to the Messages API: `/v1/messages` or `/v1/messages/count_tokens`, query `?beta=true` at most (403);
 *   - name a model on the turn's list (403), in a JSON body of at most {@link MAX_API_REQUEST_BYTES} (413).
 * Then it goes to the turn's upstream — the main side's, chosen when the turn started (`LlmUpstream`: the card owner's
 * tenant, its base URL and credential) — with only the request headers the Messages API reads (version, betas, content
 * type, the client's description); the node's own auth headers, host and anything else stay behind, and the main
 * side's credential is attached here, last. The answer streams back as `api` frames (`response`, `body` pieces, `end`).
 * RN-8b (#1626): a request carrying empty text blocks is repaired on its way (`repairRequestEmptyTextBlocks` — the
 * transcript sanitizer's rule; a node card's transcript is on its node and never rewritten here); a clean one is sent
 * byte for byte.
 *
 * A refused or failed request fails that request only — the turn goes on, and the CLI sees an API error.
 */
import type { ApiFrame } from '@soma/remote-node/frames';
import { fromWireData, MAX_FRAME_DATA_BYTES, toWireData } from '@soma/remote-node/frames';
import { repairRequestEmptyTextBlocks } from '@soma/slack/pipeline/transcript-sanitizer';
import type { LlmUpstream } from '../auth/query-env-builder';
import { Logger } from '../logger';
import type { TurnBinding, TurnTokens } from './turn-tokens';

/** The most a request body may hold (bytes). */
export const MAX_API_REQUEST_BYTES = 32 * 1024 * 1024;
/** Requests of one turn in flight at once. */
export const MAX_API_EXCHANGES_PER_TURN = 16;
/** The Messages API: the only paths a node turn may call. */
export const LLM_PROXY_PATHS: readonly string[] = ['/v1/messages', '/v1/messages/count_tokens'];
const ALLOWED_QUERIES = new Set(['', '?beta=true']);

/** Request headers the Messages API reads, passed on as the client sent them. */
const REQUEST_HEADERS = new Set([
  'content-type',
  'accept',
  'anthropic-version',
  'anthropic-beta',
  'user-agent',
  'x-app',
  'x-claude-code-session-id',
]);
const REQUEST_HEADER_PREFIXES = ['x-stainless-'];
/** Response headers the CLI reads, passed back. */
const RESPONSE_HEADERS = new Set(['content-type', 'request-id', 'retry-after', 'x-should-retry']);
const RESPONSE_HEADER_PREFIXES = ['anthropic-ratelimit-'];

const logger = new Logger('RemoteNodeLlmProxy');

export interface ApiTurn {
  readonly binding: TurnBinding;
  /** The main side's upstream for this turn, fixed when it started. */
  readonly upstream: LlmUpstream;
  /** The models this turn may call. */
  readonly models: readonly string[];
}

export interface ApiEndpointOptions {
  readonly tokens: TurnTokens;
  readonly fetch?: typeof fetch;
}

export interface ApiEndpoint {
  onFrame(frame: ApiFrame): void;
  /** The turn is over: every request in flight is cut, and the node told (`abort`) while its connection is open. */
  close(): void;
}

interface Exchange {
  readonly method: string;
  readonly path: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly chunks: Buffer[];
  bytes: number;
  tooLarge: boolean;
  controller?: AbortController;
}

/** The bare model id (the SDK sends a `[1m]` model without its suffix). */
function bareModel(model: string): string {
  return model.replace(/\[1m\]$/i, '').trim();
}

function tokenOf(headers: Readonly<Record<string, string>>): string | undefined {
  const key = headers['x-api-key'];
  if (key) return key;
  const auth = headers.authorization;
  return auth?.startsWith('Bearer ') ? auth.slice('Bearer '.length) : undefined;
}

function allowedPath(path: string): boolean {
  const at = path.indexOf('?');
  const pathname = at === -1 ? path : path.slice(0, at);
  const query = at === -1 ? '' : path.slice(at);
  return LLM_PROXY_PATHS.includes(pathname) && ALLOWED_QUERIES.has(query);
}

function passRequestHeader(name: string): boolean {
  return REQUEST_HEADERS.has(name) || REQUEST_HEADER_PREFIXES.some((prefix) => name.startsWith(prefix));
}

function passResponseHeader(name: string): boolean {
  return RESPONSE_HEADERS.has(name) || RESPONSE_HEADER_PREFIXES.some((prefix) => name.startsWith(prefix));
}

export function createApiEndpoint(
  turn: ApiTurn,
  send: (frame: ApiFrame) => boolean,
  options: ApiEndpointOptions,
): ApiEndpoint {
  const doFetch = options.fetch ?? fetch;
  const models = new Set(turn.models.map(bareModel));
  const exchanges = new Map<number, Exchange>();
  let closed = false;
  /** RN-8b — the repair is logged once a turn (the history keeps the block: every later request carries it again). */
  let repairTold = false;

  const answer = (id: number, status: number, message: string) => {
    exchanges.delete(id);
    const type = status === 401 ? 'authentication_error' : status === 413 ? 'request_too_large' : 'permission_error';
    send({ ch: 'api', type: 'response', id, status, headers: { 'content-type': 'application/json' } });
    send({
      ch: 'api',
      type: 'body',
      id,
      data: toWireData(Buffer.from(JSON.stringify({ type: 'error', error: { type, message } }))),
    });
    send({ ch: 'api', type: 'end', id });
  };

  const forward = async (id: number, exchange: Exchange, body: Buffer) => {
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(exchange.headers)) {
      if (passRequestHeader(name.toLowerCase())) headers[name.toLowerCase()] = value;
    }
    const betas = [
      ...(headers['anthropic-beta'] ?? '').split(',').map((b) => b.trim()),
      ...(turn.upstream.betas ?? []),
    ].filter(Boolean);
    if (betas.length > 0) headers['anthropic-beta'] = [...new Set(betas)].join(',');
    // The main side's credential last: nothing the node sent can replace it.
    for (const [name, value] of Object.entries(turn.upstream.headers)) headers[name.toLowerCase()] = value;
    const controller = new AbortController();
    exchange.controller = controller;
    let response: Response;
    try {
      response = await doFetch(`${turn.upstream.baseUrl.replace(/\/+$/, '')}${exchange.path}`, {
        method: 'POST',
        headers,
        body,
        signal: controller.signal,
        redirect: 'manual',
      });
    } catch (error) {
      if (!exchanges.has(id)) return;
      logger.warn('A node turn’s LLM request could not reach the upstream', {
        nodeId: turn.binding.nodeId,
        sessionKey: turn.binding.sessionKey,
        error: (error as Error)?.message,
      });
      exchanges.delete(id);
      send({ ch: 'api', type: 'response', id, status: 502, headers: { 'content-type': 'application/json' } });
      send({
        ch: 'api',
        type: 'body',
        id,
        data: toWireData(
          Buffer.from(JSON.stringify({ type: 'error', error: { type: 'api_error', message: 'upstream unreachable' } })),
        ),
      });
      send({ ch: 'api', type: 'end', id });
      return;
    }
    if (!exchanges.has(id)) {
      controller.abort('exchange-gone');
      return;
    }
    const out: Record<string, string> = {};
    response.headers.forEach((value, name) => {
      if (passResponseHeader(name.toLowerCase())) out[name.toLowerCase()] = value;
    });
    if (!send({ ch: 'api', type: 'response', id, status: response.status, headers: out })) {
      controller.abort('send-failed');
      exchanges.delete(id);
      return;
    }
    try {
      if (response.body) {
        for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
          if (!exchanges.has(id)) {
            controller.abort('exchange-gone');
            return;
          }
          const bytes = Buffer.from(chunk);
          for (let at = 0; at < bytes.length; at += MAX_FRAME_DATA_BYTES) {
            if (
              !send({ ch: 'api', type: 'body', id, data: toWireData(bytes.subarray(at, at + MAX_FRAME_DATA_BYTES)) })
            ) {
              controller.abort('send-failed');
              exchanges.delete(id);
              return;
            }
          }
        }
      }
      if (exchanges.delete(id)) send({ ch: 'api', type: 'end', id });
    } catch (error) {
      if (exchanges.delete(id)) send({ ch: 'api', type: 'abort', id, message: 'the upstream answer broke off' });
      logger.warn('A node turn’s LLM answer broke off', {
        sessionKey: turn.binding.sessionKey,
        error: (error as Error)?.message,
      });
    }
  };

  const complete = (id: number, exchange: Exchange) => {
    const token = tokenOf(exchange.headers);
    const check = options.tokens.check(token, turn.binding);
    if (!check.ok) return answer(id, 401, 'this turn token does not open this turn (ended, revoked, or another turn)');
    if (exchange.method !== 'POST' || !allowedPath(exchange.path)) {
      return answer(id, 403, 'a node turn may call the Messages API only');
    }
    if (exchange.tooLarge) return answer(id, 413, `request body over ${MAX_API_REQUEST_BYTES} bytes`);
    let body = Buffer.concat(exchange.chunks);
    let parsed: unknown;
    try {
      parsed = JSON.parse(body.toString('utf8'));
    } catch {
      return answer(id, 400, 'the request body is not JSON');
    }
    const model = (parsed as { model?: unknown } | null)?.model;
    if (typeof model !== 'string' || !models.has(bareModel(model))) {
      return answer(id, 403, `model ${typeof model === 'string' ? model : '(none)'} is not on this turn’s list`);
    }
    // RN-8b (#1626) — the empty-text-block repair for node cards: their transcript is on the node, and the main side
    // never rewrites it (the mirror's proof is the node's exact bytes); the request is repaired on its way instead, by
    // the same rule. A clean request goes on byte for byte.
    const repaired = repairRequestEmptyTextBlocks(parsed);
    if (repaired > 0) {
      body = Buffer.from(JSON.stringify(parsed));
      if (!repairTold) {
        repairTold = true;
        logger.warn('A node turn’s request carried empty text blocks — repaired before it went upstream', {
          nodeId: turn.binding.nodeId,
          sessionKey: turn.binding.sessionKey,
          repairedBlocks: repaired,
        });
      }
    }
    void forward(id, exchange, body);
  };

  return {
    onFrame(frame) {
      if (closed) return;
      switch (frame.type) {
        case 'request': {
          if (exchanges.has(frame.id)) return;
          if (exchanges.size >= MAX_API_EXCHANGES_PER_TURN) {
            answer(frame.id, 429, 'too many LLM requests of this turn at once');
            return;
          }
          exchanges.set(frame.id, {
            method: frame.method,
            path: frame.path,
            headers: Object.fromEntries(Object.entries(frame.headers).map(([k, v]) => [k.toLowerCase(), v])),
            chunks: [],
            bytes: 0,
            tooLarge: false,
          });
          return;
        }
        case 'body': {
          const exchange = exchanges.get(frame.id);
          if (!exchange || exchange.controller) return;
          const bytes = fromWireData(frame.data);
          exchange.bytes += bytes.length;
          if (exchange.bytes > MAX_API_REQUEST_BYTES) {
            exchange.tooLarge = true;
            exchange.chunks.length = 0;
          } else if (!exchange.tooLarge) {
            exchange.chunks.push(bytes);
          }
          return;
        }
        case 'end': {
          const exchange = exchanges.get(frame.id);
          if (!exchange || exchange.controller) return;
          complete(frame.id, exchange);
          return;
        }
        case 'abort': {
          const exchange = exchanges.get(frame.id);
          exchanges.delete(frame.id);
          exchange?.controller?.abort('node-abort');
          return;
        }
        default:
          // `response` only flows main → node.
          return;
      }
    },
    close() {
      // The node's waiting client hears of it (its connection may still be open — the turn ended by control).
      for (const id of exchanges.keys()) send({ ch: 'api', type: 'abort', id, message: 'the turn ended' });
      closed = true;
      for (const exchange of exchanges.values()) exchange.controller?.abort('turn-ended');
      exchanges.clear();
    },
  };
}
