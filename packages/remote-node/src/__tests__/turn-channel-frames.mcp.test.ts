/**
 * The turn's `mcp` channel and the file bridge's `rpc` call (#1532, .prd/42 §3, C11): a relayed MCP server's JSON-RPC
 * message rides the turn's data connection as an `mcp` request with the relay's id and the turn token, and the main
 * side's answer as a response (no message: the request was a notification); the main side's `file-read` is an `rpc`
 * call whose answer carries one piece of the file as base64. Decoding stays strict.
 */
import { describe, expect, it } from 'vitest';
import {
  decodeFrame,
  encodeFrame,
  type Frame,
  isTurnChannelFrame,
  MAX_FRAME_DATA_BYTES,
  MAX_MCP_MESSAGE,
  MAX_RPC_VALUE,
  toWireData,
} from '../frames';

const TOKEN = 'swtt_0123456789abcdefghijklmnopqrstuvwxyzABCDEF';
const RELAY = 'relay_0123456789';

const valid: Frame[] = [
  {
    ch: 'mcp',
    type: 'request',
    id: 1,
    relayId: RELAY,
    token: TOKEN,
    message: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}',
  },
  { ch: 'mcp', type: 'response', id: 1, message: '{"jsonrpc":"2.0","id":1,"result":{"tools":[]}}' },
  { ch: 'mcp', type: 'response', id: 2 },
  {
    ch: 'rpc',
    type: 'call',
    id: 3,
    method: 'file-read',
    token: TOKEN,
    params: { path: '/Users/o/soma-work/s/a.txt', offset: '0', length: '65536' },
  },
  {
    ch: 'rpc',
    type: 'result',
    id: 3,
    result: { size: String(MAX_FRAME_DATA_BYTES), data: toWireData(Buffer.alloc(MAX_FRAME_DATA_BYTES, 1)), eof: '1' },
  },
];

describe('the mcp channel and the file bridge call (#1532)', () => {
  it.each(
    valid.map((frame) => [`${'ch' in frame ? frame.ch : 'stdio'} ${frame.type}`, frame] as const),
  )('round-trips %s', (_label, frame) => {
    expect(decodeFrame(encodeFrame(frame))).toEqual(frame);
    expect(isTurnChannelFrame(frame)).toBe(true);
  });

  it.each([
    [
      'a relay id off the shape',
      JSON.stringify({ ch: 'mcp', type: 'request', id: 1, relayId: 'a b', token: TOKEN, message: '{}' }),
    ],
    ['a missing token', JSON.stringify({ ch: 'mcp', type: 'request', id: 1, relayId: RELAY, message: '{}' })],
    [
      'an empty message',
      JSON.stringify({ ch: 'mcp', type: 'request', id: 1, relayId: RELAY, token: TOKEN, message: '' }),
    ],
    ['an mcp type off the list', JSON.stringify({ ch: 'mcp', type: 'notify', id: 1, message: '{}' })],
    ['an extra field', JSON.stringify({ ch: 'mcp', type: 'response', id: 1, message: '{}', extra: 1 })],
    [
      'a message over the cap',
      JSON.stringify({ ch: 'mcp', type: 'response', id: 1, message: 'x'.repeat(MAX_MCP_MESSAGE + 1) }),
    ],
    [
      'a data entry that is not base64',
      JSON.stringify({ ch: 'rpc', type: 'result', id: 1, result: { data: 'not base64!' } }),
    ],
    [
      'a data entry over one piece',
      JSON.stringify({
        ch: 'rpc',
        type: 'result',
        id: 1,
        result: { data: toWireData(Buffer.alloc(MAX_FRAME_DATA_BYTES + 3)) },
      }),
    ],
    [
      'another long value',
      JSON.stringify({ ch: 'rpc', type: 'result', id: 1, result: { size: 'x'.repeat(MAX_RPC_VALUE + 1) } }),
    ],
  ])('rejects %s', (_label, text) => {
    expect(() => decodeFrame(text)).toThrow(/frame/);
  });
});
