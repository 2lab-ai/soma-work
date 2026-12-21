/**
 * The main end of a node turn's `api` channel (#1531, .prd/42 §4, R7 — V4a.2): only the Messages API, only with the
 * live turn token of exactly this (node, session, turn), only models on the list; the upstream and its credential —
 * the card owner's tenant — are the main side's, fixed when the turn started, and nothing the node sends changes them.
 */
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { type ApiFrame, fromWireData, toWireData } from '@soma/remote-node/frames';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApiEndpoint, MAX_API_REQUEST_BYTES } from '../llm-proxy';
import { TurnTokens } from '../turn-tokens';

const BINDING = { nodeId: 'node_a', sessionKey: 'work:C1:1.1', turnId: 'turn-1' };
const OWNER_TENANT_KEY = 'llmux-tenant-key-of-the-card-owner';
const MODEL = 'claude-sonnet-4-5';

interface Seen {
  method?: string;
  url?: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

let upstream: http.Server;
let upstreamUrl: string;
const seen: Seen[] = [];

beforeAll(async () => {
  upstream = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString() });
      res.writeHead(200, { 'content-type': 'text/event-stream', 'request-id': 'req_1', 'set-cookie': 'a=b' });
      res.write('event: message_start\ndata: {}\n\n');
      res.end('event: message_stop\ndata: {}\n\n');
    });
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', () => resolve()));
  upstreamUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/llmux`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => upstream.close(() => resolve()));
});

beforeEach(() => {
  seen.length = 0;
});

function endpoint(tokens: TurnTokens) {
  const out: ApiFrame[] = [];
  const api = createApiEndpoint(
    {
      binding: BINDING,
      upstream: { baseUrl: upstreamUrl, headers: { 'x-api-key': OWNER_TENANT_KEY } },
      models: [MODEL],
    },
    (frame) => {
      out.push(frame);
      return true;
    },
    { tokens },
  );
  let next = 0;
  const exchange = async (path: string, headers: Record<string, string>, body: string | Buffer, method = 'POST') => {
    const id = ++next;
    api.onFrame({ ch: 'api', type: 'request', id, method: method as 'POST', path, headers });
    const bytes = Buffer.isBuffer(body) ? body : Buffer.from(body);
    for (let at = 0; at < bytes.length; at += 64 * 1024) {
      api.onFrame({ ch: 'api', type: 'body', id, data: toWireData(bytes.subarray(at, at + 64 * 1024)) });
    }
    api.onFrame({ ch: 'api', type: 'end', id });
    const deadline = Date.now() + 10_000;
    while (!out.some((f) => f.id === id && (f.type === 'end' || f.type === 'abort'))) {
      if (Date.now() > deadline) throw new Error(`no answer for ${path}`);
      await new Promise((r) => setTimeout(r, 5));
    }
    const mine = out.filter((f) => f.id === id);
    const head = mine.find((f) => f.type === 'response');
    return {
      status: head?.type === 'response' ? head.status : undefined,
      headers: head?.type === 'response' ? head.headers : {},
      body: Buffer.concat(mine.flatMap((f) => (f.type === 'body' ? [fromWireData(f.data)] : []))).toString(),
      aborted: mine.some((f) => f.type === 'abort'),
    };
  };
  return { api, exchange, out };
}

const messages = (model = MODEL) =>
  JSON.stringify({ model, max_tokens: 10, messages: [{ role: 'user', content: 'hi' }] });

describe('the LLM proxy (api channel, main end)', () => {
  it('forwards a Messages request to the fixed upstream with the card owner’s credential, never the node’s', async () => {
    const tokens = new TurnTokens();
    const token = tokens.issue(BINDING);
    const { exchange } = endpoint(tokens);
    const res = await exchange(
      '/v1/messages?beta=true',
      {
        'x-api-key': token,
        authorization: 'Bearer node-made-this-up',
        'content-type': 'application/json',
        'anthropic-version': '2023-06-01',
        'anthropic-beta': 'fine-grained-tool-streaming-2025-05-14',
        host: 'evil.example',
        'x-forwarded-host': 'evil.example',
        cookie: 'a=b',
      },
      messages(),
    );
    expect(res.status).toBe(200);
    expect(res.body).toContain('message_stop');
    expect(res.headers['content-type']).toBe('text/event-stream');
    expect(res.headers['set-cookie']).toBeUndefined();
    expect(seen).toHaveLength(1);
    // The upstream is the main side's, path appended to its base; the node's host and auth headers did not cross.
    expect(seen[0].url).toBe('/llmux/v1/messages?beta=true');
    expect(seen[0].headers.host).toBe(new URL(upstreamUrl).host);
    expect(seen[0].headers['x-api-key']).toBe(OWNER_TENANT_KEY);
    expect(seen[0].headers.authorization).toBeUndefined();
    expect(seen[0].headers['x-forwarded-host']).toBeUndefined();
    expect(seen[0].headers.cookie).toBeUndefined();
    expect(seen[0].headers['anthropic-version']).toBe('2023-06-01');
    expect(seen[0].headers['anthropic-beta']).toBe('fine-grained-tool-streaming-2025-05-14');
    expect(JSON.parse(seen[0].body).model).toBe(MODEL);
  });

  it('count_tokens of the Messages API is allowed too', async () => {
    const tokens = new TurnTokens();
    const { exchange } = endpoint(tokens);
    const res = await exchange('/v1/messages/count_tokens', { 'x-api-key': tokens.issue(BINDING) }, messages());
    expect(res.status).toBe(200);
    expect(seen.map((s) => s.url)).toEqual(['/llmux/v1/messages/count_tokens']);
  });

  it.each([
    '/v1/models',
    '/v1/complete',
    '/v1/files',
    '/v1/messages/batches',
    '/v1/messages/../files',
    '/v1/messages%2f..%2ffiles',
    '/v1/messages?beta=true&x=1',
    '/api/oauth/usage',
    '/v1/organizations/me',
  ])('a path off the Messages API (%s) is refused without reaching the upstream', async (path) => {
    const tokens = new TurnTokens();
    const { exchange } = endpoint(tokens);
    const res = await exchange(path, { 'x-api-key': tokens.issue(BINDING) }, messages());
    expect(res.status).toBe(403);
    expect(seen).toEqual([]);
  });

  it('a GET is refused', async () => {
    const tokens = new TurnTokens();
    const { exchange } = endpoint(tokens);
    const res = await exchange('/v1/messages', { 'x-api-key': tokens.issue(BINDING) }, '', 'GET');
    expect(res.status).toBe(403);
    expect(seen).toEqual([]);
  });

  it.each([
    ['no token', () => ({})],
    ['a token of another turn', (t: TurnTokens) => ({ 'x-api-key': t.issue({ ...BINDING, turnId: 'turn-2' }) })],
    ['a token of another session', (t: TurnTokens) => ({ 'x-api-key': t.issue({ ...BINDING, sessionKey: 's2' }) })],
    ['a token of another node', (t: TurnTokens) => ({ 'x-api-key': t.issue({ ...BINDING, nodeId: 'node_b' }) })],
    ['a made-up token', () => ({ 'x-api-key': 'swtt_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' })],
  ])('%s is refused (401)', async (_label, headers) => {
    const tokens = new TurnTokens();
    tokens.issue(BINDING);
    const { exchange } = endpoint(tokens);
    const res = await exchange('/v1/messages', headers(tokens), messages());
    expect(res.status).toBe(401);
    expect(seen).toEqual([]);
  });

  it('after the turn’s end (or the node’s deletion) its token is refused', async () => {
    for (const end of [(t: TurnTokens) => t.revokeTurn(BINDING), (t: TurnTokens) => t.revokeNode(BINDING.nodeId)]) {
      const tokens = new TurnTokens();
      const token = tokens.issue(BINDING);
      const { exchange } = endpoint(tokens);
      expect((await exchange('/v1/messages', { 'x-api-key': token }, messages())).status).toBe(200);
      end(tokens);
      expect((await exchange('/v1/messages', { 'x-api-key': token }, messages())).status).toBe(401);
    }
    expect(seen).toHaveLength(2);
  });

  it('the bearer form of the token works the same', async () => {
    const tokens = new TurnTokens();
    const { exchange } = endpoint(tokens);
    const res = await exchange('/v1/messages', { authorization: `Bearer ${tokens.issue(BINDING)}` }, messages());
    expect(res.status).toBe(200);
    expect(seen[0].headers.authorization).toBeUndefined();
    expect(seen[0].headers['x-api-key']).toBe(OWNER_TENANT_KEY);
  });

  it.each([
    ['a model off the list', messages('claude-opus-4-1-not-allowed')],
    ['no model', JSON.stringify({ messages: [] })],
    ['a body that is not JSON', 'not json'],
  ])('%s is refused (403) without reaching the upstream', async (_label, body) => {
    const tokens = new TurnTokens();
    const { exchange } = endpoint(tokens);
    const res = await exchange('/v1/messages', { 'x-api-key': tokens.issue(BINDING) }, body);
    expect([400, 403]).toContain(res.status);
    expect(seen).toEqual([]);
  });

  it('a body over the cap is refused (413)', async () => {
    const tokens = new TurnTokens();
    const { exchange } = endpoint(tokens);
    const res = await exchange(
      '/v1/messages',
      { 'x-api-key': tokens.issue(BINDING) },
      Buffer.alloc(MAX_API_REQUEST_BYTES + 1, 0x20),
    );
    expect(res.status).toBe(413);
    expect(seen).toEqual([]);
  }, 30_000);

  it('an upstream that cannot be reached fails the request (502), not the turn', async () => {
    const tokens = new TurnTokens();
    const out: ApiFrame[] = [];
    const api = createApiEndpoint(
      {
        binding: BINDING,
        upstream: { baseUrl: 'http://127.0.0.1:9', headers: { 'x-api-key': OWNER_TENANT_KEY } },
        models: [MODEL],
      },
      (frame) => {
        out.push(frame);
        return true;
      },
      { tokens },
    );
    api.onFrame({
      ch: 'api',
      type: 'request',
      id: 1,
      method: 'POST',
      path: '/v1/messages',
      headers: { 'x-api-key': tokens.issue(BINDING) },
    });
    api.onFrame({ ch: 'api', type: 'body', id: 1, data: toWireData(Buffer.from(messages())) });
    api.onFrame({ ch: 'api', type: 'end', id: 1 });
    const deadline = Date.now() + 10_000;
    while (!out.some((f) => f.type === 'end' || f.type === 'abort')) {
      if (Date.now() > deadline) throw new Error('no answer');
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(out.find((f) => f.type === 'response')).toMatchObject({ status: 502 });
  });
});

// RN-8b (#1626) — the empty-text-block repair (`transcript-sanitizer.ts`, field incident 2026-07-07) for node cards: a
// node card's transcript is on its node, and the main host never rewrites it (its mirror's proof is the node's exact
// bytes). Every LLM request of a node turn reaches the model through here instead — so the repair is made to the
// request: the same rule (drop an empty text block when the message keeps others, else mark it), the node's file and
// the mirror untouched, and no wire or node change. A clean request goes on byte for byte.
describe('the LLM proxy repairs empty text blocks of a node turn’s request (RN-8b)', () => {
  it('drops an empty text block the message does not need, marks a sole one, and leaves the rest as it was', async () => {
    const tokens = new TurnTokens();
    const { exchange } = endpoint(tokens);
    const body = {
      model: MODEL,
      max_tokens: 10,
      messages: [
        { role: 'user', content: 'hi' },
        {
          role: 'assistant',
          content: [
            { type: 'text', text: '' },
            { type: 'tool_use', id: 't1', name: 'Bash', input: {} },
          ],
        },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] },
        { role: 'assistant', content: [{ type: 'text', text: '  ' }] },
        { role: 'user', content: 'go on' },
      ],
    };
    const res = await exchange('/v1/messages', { 'x-api-key': tokens.issue(BINDING) }, JSON.stringify(body));
    expect(res.status).toBe(200);
    const sent = JSON.parse(seen[0].body);
    expect(sent.messages[1].content).toEqual([{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }]);
    expect(sent.messages[3].content).toEqual([{ type: 'text', text: '[empty text block repaired]' }]);
    expect(sent.messages[0]).toEqual(body.messages[0]);
    expect(sent.messages[2]).toEqual(body.messages[2]);
    expect(sent.model).toBe(MODEL);
  });

  it('a request with no empty text block goes upstream byte for byte', async () => {
    const tokens = new TurnTokens();
    const { exchange } = endpoint(tokens);
    const raw = `{ "model": "${MODEL}", "max_tokens": 10,\n  "messages": [{"role":"user","content":[{"type":"text","text":"caf\\u00e9"}]}] }`;
    await exchange('/v1/messages', { 'x-api-key': tokens.issue(BINDING) }, raw);
    expect(seen[0].body).toBe(raw);
  });
});
