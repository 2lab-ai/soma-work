/**
 * The turn's other channels on its data connection (#1531, .prd/42 §3, C11): `api` and `rpc` frames carry `ch` and
 * ride the same connection as the CLI's stdio; the spawn frame carries the turn token. Decoding stays strict.
 */
import { describe, expect, it } from 'vitest';
import {
  decodeFrame,
  encodeFrame,
  type Frame,
  isTurnChannelFrame,
  MAX_API_HEADERS,
  MAX_FRAME_DATA_BYTES,
  toWireData,
} from '../frames';

const TOKEN = 'swtt_0123456789abcdefghijklmnopqrstuvwxyzABCDEF';

const valid: Frame[] = [
  { type: 'spawn', cwd: '/w', args: [], env: {}, cliVersion: '2.1.321', turnId: 't1', turnToken: TOKEN },
  {
    ch: 'api',
    type: 'request',
    id: 1,
    method: 'POST',
    path: '/v1/messages?beta=true',
    headers: { 'content-type': 'application/json', 'x-api-key': TOKEN },
  },
  { ch: 'api', type: 'body', id: 1, data: toWireData(Buffer.from('{"model":"m"}')) },
  { ch: 'api', type: 'end', id: 1 },
  { ch: 'api', type: 'response', id: 1, status: 200, headers: { 'content-type': 'text/event-stream' } },
  { ch: 'api', type: 'abort', id: 1, message: 'upstream failed' },
  {
    ch: 'rpc',
    type: 'call',
    id: 7,
    method: 'git-credential',
    token: TOKEN,
    params: { protocol: 'https', host: 'github.com', path: 'o/r.git' },
  },
  { ch: 'rpc', type: 'result', id: 7, result: { username: 'x-access-token', password: 'ghs_x' } },
  { ch: 'rpc', type: 'fail', id: 7, message: 'not the session repository' },
];

describe('turn channel frames (api · rpc on the data connection)', () => {
  it.each(
    valid.map((frame) => [`${'ch' in frame ? frame.ch : 'stdio'} ${frame.type}`, frame] as const),
  )('round-trips %s', (_label, frame) => {
    expect(decodeFrame(encodeFrame(frame))).toEqual(frame);
  });

  it('tells a channel frame from a stdio frame by its ch', () => {
    expect(valid.map((frame) => isTurnChannelFrame(frame))).toEqual([
      false,
      true,
      true,
      true,
      true,
      true,
      true,
      true,
      true,
    ]);
  });

  it('caps an api body piece like a stdio piece', () => {
    const over = toWireData(Buffer.alloc(MAX_FRAME_DATA_BYTES + 1));
    expect(() => decodeFrame(JSON.stringify({ ch: 'api', type: 'body', id: 1, data: over }))).toThrow(/frame/);
  });

  it.each([
    ['an unknown channel', '{"ch":"mcp2","type":"call","id":1}'],
    ['an api type off the list', '{"ch":"api","type":"upgrade","id":1}'],
    ['an id that is not a positive integer', '{"ch":"api","type":"end","id":0}'],
    ['a fractional id', '{"ch":"api","type":"end","id":1.5}'],
    ['a method off the list', '{"ch":"api","type":"request","id":1,"method":"CONNECT","path":"/","headers":{}}'],
    [
      'a path with a scheme and host',
      '{"ch":"api","type":"request","id":1,"method":"POST","path":"https://evil.example/v1/messages","headers":{}}',
    ],
    [
      'a protocol-relative path',
      '{"ch":"api","type":"request","id":1,"method":"POST","path":"//evil.example/v1/messages","headers":{}}',
    ],
    [
      'a header value with a line break',
      '{"ch":"api","type":"request","id":1,"method":"POST","path":"/v1/messages","headers":{"x":"a\\r\\nhost: evil"}}',
    ],
    [
      'a header name that is not a token',
      '{"ch":"api","type":"request","id":1,"method":"POST","path":"/v1/messages","headers":{"bad name":"x"}}',
    ],
    ['a status off the HTTP range', '{"ch":"api","type":"response","id":1,"status":99,"headers":{}}'],
    ['an rpc method that is not known', '{"ch":"rpc","type":"call","id":1,"method":"exec","token":"t","params":{}}'],
    [
      'an rpc param that is not a string',
      '{"ch":"rpc","type":"call","id":1,"method":"git-credential","token":"t","params":{"a":1}}',
    ],
    ['an extra field', '{"ch":"api","type":"end","id":1,"x":1}'],
    [
      'a turn token with a space',
      '{"type":"spawn","cwd":"/w","args":[],"env":{},"cliVersion":"1","turnId":"t","turnToken":"has a space in it ......"}',
    ],
    [
      'a turn token too short',
      '{"type":"spawn","cwd":"/w","args":[],"env":{},"cliVersion":"1","turnId":"t","turnToken":"short"}',
    ],
  ])('rejects %s', (_label, text) => {
    expect(() => decodeFrame(text)).toThrow(/frame/);
  });

  it('rejects more headers than the cap', () => {
    const headers = Object.fromEntries(Array.from({ length: MAX_API_HEADERS + 1 }, (_, i) => [`h${i}`, 'v']));
    expect(() =>
      decodeFrame(JSON.stringify({ ch: 'api', type: 'request', id: 1, method: 'POST', path: '/', headers })),
    ).toThrow(/frame/);
  });
});
