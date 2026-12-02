import { describe, expect, it } from 'vitest';
import { decodeFrame, encodeFrame, type Frame, fromWireData, MAX_FRAME_DATA_BYTES, toWireData } from '../frames';

const valid: Frame[] = [
  { type: 'spawn', cwd: '/w', args: ['-p', 'x'], env: { A: '1' }, cliVersion: '2.1.321', turnId: 't1' },
  { type: 'stdin', data: toWireData(Buffer.from('in')) },
  { type: 'stdin-end' },
  { type: 'stdout', data: toWireData(Buffer.from([0, 255, 10])) },
  { type: 'stderr', data: '' },
  { type: 'kill', signal: 'SIGTERM' },
  { type: 'kill', signal: 'SIGKILL' },
  { type: 'exit', code: 0, signal: null },
  { type: 'exit', code: null, signal: 'SIGKILL' },
  { type: 'exit', code: null, signal: null },
  { type: 'exit', code: 0, signal: null, cleared: true },
  { type: 'exit', code: null, signal: 'SIGKILL', cleared: false },
  { type: 'error', message: 'no such folder' },
  { type: 'flow', state: 'pause' },
  { type: 'flow', state: 'resume' },
];

describe('frames', () => {
  it.each(valid.map((frame) => [frame.type, frame] as const))('round-trips %s', (_type, frame) => {
    expect(decodeFrame(encodeFrame(frame))).toEqual(frame);
  });

  it('carries binary data unchanged', () => {
    const bytes = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
    expect(fromWireData(toWireData(bytes))).toEqual(bytes);
  });

  it.each([
    'stdin',
    'stdout',
    'stderr',
  ] as const)('accepts a %s frame of exactly the size limit and refuses one byte more', (type) => {
    const at = toWireData(Buffer.alloc(MAX_FRAME_DATA_BYTES, 7));
    expect(decodeFrame(JSON.stringify({ type, data: at }))).toEqual({ type, data: at });
    const over = toWireData(Buffer.alloc(MAX_FRAME_DATA_BYTES + 1, 7));
    expect(() => decodeFrame(JSON.stringify({ type, data: over }))).toThrow(/frame/i);
  });

  it.each([
    ['not JSON', 'nope'],
    ['not an object', '[1]'],
    ['an unknown type', '{"type":"exec","cmd":"rm -rf /"}'],
    ['spawn without args', '{"type":"spawn","cwd":"/w","env":{},"cliVersion":"1","turnId":"t"}'],
    ['spawn with a non-string arg', '{"type":"spawn","cwd":"/w","args":[1],"env":{},"cliVersion":"1","turnId":"t"}'],
    [
      'spawn with a non-string env value',
      '{"type":"spawn","cwd":"/w","args":[],"env":{"A":1},"cliVersion":"1","turnId":"t"}',
    ],
    [
      'spawn with a command',
      '{"type":"spawn","command":"/bin/sh","cwd":"/w","args":[],"env":{},"cliVersion":"1","turnId":"t"}',
    ],
    ['data that is not base64', '{"type":"stdin","data":"%%%"}'],
    ['a signal off the list', '{"type":"kill","signal":"SIGSTOP"}'],
    ['a fractional exit code', '{"type":"exit","code":1.5,"signal":null}'],
    ['a cleared that is not a boolean', '{"type":"exit","code":0,"signal":null,"cleared":"yes"}'],
    ['a flow state off the list', '{"type":"flow","state":"maybe"}'],
    ['an extra field', '{"type":"stdin-end","x":1}'],
  ])('rejects %s', (_label, text) => {
    expect(() => decodeFrame(text)).toThrow(/frame/i);
  });
});
