/**
 * The control connection's frames (#1528): what a node agent and the main host say to each other on the lasting
 * connection. The main side (RN-2b) decodes with the same function, so a frame either end cannot read closes the
 * connection rather than being guessed at.
 */
import { describe, expect, it } from 'vitest';
import {
  agentAtLeast,
  CONTROL_FRAME_SENDER,
  type ControlFrame,
  decodeControlFrame,
  encodeControlFrame,
  isCliVersion,
  MAX_CONTROL_FRAME_BYTES,
  MAX_LIVE_TURNS,
  NODE_PROCESSES_AGENT_VERSION,
} from '../control-frames';

const NONCE = 'n0nce-0123456789abcdefABCDEF_-';
const valid: ControlFrame[] = [
  { type: 'challenge', nonce: NONCE },
  { type: 'auth', nodeId: 'node_7f3a', nonce: NONCE, ts: 1_796_000_000_000, sig: 'c2lnbmF0dXJl+/==' },
  {
    type: 'hello',
    agentVersion: '0.1.0',
    os: 'darwin',
    arch: 'arm64',
    cores: 12,
    memBytes: 34_359_738_368,
    workRoot: '/Users/someone/soma-work',
    cliVersions: ['2.1.321', '2.1.300'],
    liveTurns: [{ sessionKey: 'C08ABC:1764480000.123456', turnId: 'turn-7' }],
  },
  {
    type: 'hello',
    agentVersion: '0.1.0',
    os: 'linux',
    arch: 'x64',
    cores: 1,
    memBytes: 0,
    workRoot: '/w',
    cliVersions: [],
    liveTurns: [],
  },
  { type: 'ping' },
  { type: 'pong' },
  {
    type: 'open-channel',
    channelId: 'ch_01HZX8',
    token: 'chan-token-0123456789-abcdef',
    sdkVersion: '0.3.321',
    cliVersion: '2.1.321',
    sessionKey: 'C08ABC:1764480000.123456',
    turnId: 'turn-7',
  },
  { type: 'revoked' },
  { type: 'bye', reason: 'auth refused: stale timestamp' },
  { type: 'turn-ended', sessionKey: 'C08ABC:1764480000.123456', turnId: 'turn-7', cleared: true },
  { type: 'turn-ended', sessionKey: 'work:C1:9.9', turnId: 't', cleared: false },
  { type: 'turn-ended-ack', sessionKey: 'C08ABC:1764480000.123456', turnId: 'turn-7', cleared: true },
];

describe('control frames', () => {
  it.each(valid.map((frame) => [frame.type, frame] as const))('round-trips %s', (_type, frame) => {
    expect(decodeControlFrame(encodeControlFrame(frame))).toEqual(frame);
  });

  it('names who may send each frame', () => {
    expect(CONTROL_FRAME_SENDER).toEqual({
      challenge: 'main',
      auth: 'node',
      hello: 'node',
      ping: 'either',
      pong: 'either',
      'open-channel': 'main',
      revoked: 'main',
      bye: 'either',
      'turn-ended': 'node',
      'turn-ended-ack': 'main',
      // RN-7 (#1538) — the reads of a node card's folder, turn or no turn (`node-reads.ts`).
      read: 'main',
      'read-next': 'main',
      'read-piece': 'node',
      'read-failed': 'node',
      // RN-9 (#1540) — path facts with no turn running.
      'path-facts': 'main',
      'path-facts-answer': 'node',
      'path-facts-failed': 'node',
      // RN-10a (#1675) — the agent updates itself.
      update: 'main',
      'update-deferred': 'node',
      updating: 'node',
      'update-failed': 'node',
      // RN-10b (#1676) — re-attaching a turn after a short drop.
      'resume-turn': 'node',
      'resume-channel': 'main',
      'resume-refused': 'main',
      // #1768 — a turn that waits on its node was stopped.
      'channel-unwanted': 'main',
      // RN-10b review R3 (J3) — the main side's clock probe of a node.
      'time-probe': 'main',
      time: 'node',
    });
  });

  it.each([
    ['main', 'auth', valid[1]],
    ['main', 'hello', valid[2]],
    ['node', 'challenge', valid[0]],
    ['node', 'open-channel', valid[6]],
    ['node', 'revoked', valid[7]],
    ['main', 'turn-ended', valid[9]],
    ['node', 'turn-ended-ack', valid[11]],
  ] as const)('refuses, from the %s side, a %s frame only the other side sends', (sender, _type, frame) => {
    expect(() => decodeControlFrame(encodeControlFrame(frame), sender)).toThrow(/frame/i);
    const other = sender === 'main' ? 'node' : 'main';
    expect(decodeControlFrame(encodeControlFrame(frame), other)).toEqual(frame);
  });

  it('accepts ping, pong and bye from either end', () => {
    for (const sender of ['main', 'node'] as const) {
      expect(decodeControlFrame('{"type":"ping"}', sender)).toEqual({ type: 'ping' });
      expect(decodeControlFrame('{"type":"pong"}', sender)).toEqual({ type: 'pong' });
      expect(decodeControlFrame('{"type":"bye","reason":"x"}', sender)).toEqual({ type: 'bye', reason: 'x' });
    }
  });

  it('refuses a frame longer than the limit before parsing it', () => {
    const reason = 'r'.repeat(MAX_CONTROL_FRAME_BYTES);
    expect(() => decodeControlFrame(JSON.stringify({ type: 'bye', reason }))).toThrow(/frame/i);
  });

  it.each([
    ['not JSON', 'nope'],
    ['not an object', '[1]'],
    ['an unknown type', '{"type":"spawn"}'],
    ['a process frame on the control connection', '{"type":"stdin","data":""}'],
    ['an extra field', '{"type":"ping","x":1}'],
    ['a short nonce', '{"type":"challenge","nonce":"abc"}'],
    ['a nonce with a separator', `{"type":"challenge","nonce":"${NONCE}|x"}`],
    ['auth with a fractional ts', `{"type":"auth","nodeId":"n1","nonce":"${NONCE}","ts":1.5,"sig":"AA=="}`],
    [
      'auth with a node id holding a separator',
      `{"type":"auth","nodeId":"a|b","nonce":"${NONCE}","ts":1,"sig":"AA=="}`,
    ],
    ['auth with a signature that is not base64', `{"type":"auth","nodeId":"n1","nonce":"${NONCE}","ts":1,"sig":"%%"}`],
    [
      'hello with negative cores',
      '{"type":"hello","agentVersion":"0.1.0","os":"darwin","arch":"arm64","cores":-1,"memBytes":1,"workRoot":"/w","cliVersions":[]}',
    ],
    [
      'hello with a version that is a path',
      '{"type":"hello","agentVersion":"0.1.0","os":"darwin","arch":"arm64","cores":1,"memBytes":1,"workRoot":"/w","cliVersions":["../../etc"]}',
    ],
    [
      'open-channel with a channel id that is a path',
      '{"type":"open-channel","channelId":"../connect","token":"chan-token-0123456789","sdkVersion":"0.3.321","cliVersion":"2.1.321"}',
    ],
    [
      'open-channel with a token holding a space',
      '{"type":"open-channel","channelId":"c1","token":"chan token 0123456789","sdkVersion":"0.3.321","cliVersion":"2.1.321"}',
    ],
    [
      'open-channel with an sdk version that climbs out of the cache',
      '{"type":"open-channel","channelId":"c1","token":"chan-token-0123456789","sdkVersion":"../../bin","cliVersion":"2.1.321"}',
    ],
    ['revoked with a field', '{"type":"revoked","nodeId":"n1"}'],
    [
      'open-channel without the session and turn it is for',
      '{"type":"open-channel","channelId":"c1","token":"chan-token-0123456789","sdkVersion":"0.3.321","cliVersion":"2.1.321"}',
    ],
    [
      'open-channel with a session key holding a space',
      '{"type":"open-channel","channelId":"c1","token":"chan-token-0123456789","sdkVersion":"0.3.321","cliVersion":"2.1.321","sessionKey":"a b","turnId":"t"}',
    ],
    [
      'hello without liveTurns',
      '{"type":"hello","agentVersion":"0.1.0","os":"darwin","arch":"arm64","cores":1,"memBytes":1,"workRoot":"/w","cliVersions":[]}',
    ],
    [
      'hello with a live turn missing its turn id',
      '{"type":"hello","agentVersion":"0.1.0","os":"darwin","arch":"arm64","cores":1,"memBytes":1,"workRoot":"/w","cliVersions":[],"liveTurns":[{"sessionKey":"s"}]}',
    ],
    [
      'hello with a live turn carrying more',
      '{"type":"hello","agentVersion":"0.1.0","os":"darwin","arch":"arm64","cores":1,"memBytes":1,"workRoot":"/w","cliVersions":[],"liveTurns":[{"sessionKey":"s","turnId":"t","pid":1}]}',
    ],
    [
      'turn-ended with cleared that is not a boolean',
      '{"type":"turn-ended","sessionKey":"s","turnId":"t","cleared":"yes"}',
    ],
    ['turn-ended without cleared', '{"type":"turn-ended","sessionKey":"s","turnId":"t"}'],
    ['turn-ended-ack without cleared', '{"type":"turn-ended-ack","sessionKey":"s","turnId":"t"}'],
    [
      'turn-ended-ack with a turn id holding a space',
      '{"type":"turn-ended-ack","sessionKey":"s","turnId":"a b","cleared":true}',
    ],
    ['bye without a reason', '{"type":"bye"}'],
  ])('rejects %s', (_label, text) => {
    expect(() => decodeControlFrame(text)).toThrow(/frame/i);
  });

  it('caps the live turns a hello may list', () => {
    const turns = Array.from({ length: MAX_LIVE_TURNS + 1 }, (_, i) => ({ sessionKey: `s${i}`, turnId: `t${i}` }));
    const hello = { ...(valid[3] as object), liveTurns: turns };
    expect(() => decodeControlFrame(JSON.stringify(hello))).toThrow(/frame/i);
    expect(decodeControlFrame(JSON.stringify({ ...hello, liveTurns: turns.slice(1) }))).toMatchObject({
      type: 'hello',
    });
  });

  it('knows a Claude Code version from anything else', () => {
    for (const ok of ['2.1.321', '0.3.321', '1.0.0-beta.1', '10.20.30+build.5']) expect(isCliVersion(ok)).toBe(true);
    for (const bad of ['', '2.1', 'v2.1.321', '../2.1.321', '2.1.321/claude', '2.1.321 ', '..', '2.1.321\n']) {
      expect(isCliVersion(bad)).toBe(false);
    }
  });
});

describe('agent versions (RN-6: who answers `processes`)', () => {
  it('compares release numbers part by part; a prerelease of a version is below it; anything else is never enough', () => {
    expect(agentAtLeast('0.1.1', NODE_PROCESSES_AGENT_VERSION)).toBe(true);
    expect(agentAtLeast('0.1.10', '0.1.2')).toBe(true);
    expect(agentAtLeast('0.2.0', '0.1.1')).toBe(true);
    expect(agentAtLeast('1.0.0', '0.9.9')).toBe(true);
    expect(agentAtLeast('0.1.0', '0.1.1')).toBe(false);
    expect(agentAtLeast('0.1.1-beta.1', '0.1.1')).toBe(false);
    expect(agentAtLeast('0.1.1+build.5', '0.1.1')).toBe(true);
    for (const bad of ['', 'x', '0.1', '../0.1.1', '0.1.1.1']) expect(agentAtLeast(bad, '0.1.1')).toBe(false);
  });
});
