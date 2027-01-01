/**
 * RN-10b (#1676, A52) — the control frames that let a node turn survive a short connection drop:
 *
 *   main → node  open-channel {…, resume?}                          the turn's resume secret (agent 0.6.0 on only)
 *   node → main  resume-turn {sessionKey, turnId, resume}           re-attach this turn, on this control connection
 *   main → node  resume-channel {sessionKey, turnId, channelId, token}  a new one-time channel token for it
 *   main → node  resume-refused {sessionKey, turnId, reason}        not resumable — a fixed code
 *
 * Only an agent from {@link NODE_RESUME_AGENT_VERSION} on is sent any of it: an older one would refuse the unknown
 * field (and end its control connection, every turn with it).
 */
import { describe, expect, it } from 'vitest';
import {
  agentAtLeast,
  CONTROL_FRAME_OPTIONAL_FIELDS,
  controlFrameTable,
  decodeControlFrame,
  encodeControlFrame,
  MAX_OPEN_WAIT_MS,
  NODE_CHECKOUT_AGENT_VERSION,
  NODE_RESUME_AGENT_VERSION,
  RESUME_REFUSALS,
} from '../control-frames';
import { FrameProtocolError } from '../frames';

const SECRET = 'r'.repeat(43);
const OPEN = {
  type: 'open-channel',
  channelId: 'ch_1',
  token: 't'.repeat(43),
  sdkVersion: '0.3.321',
  cliVersion: '2.1.321',
  sessionKey: 'work:C1:1.1',
  turnId: 'turn-1',
} as const;

describe('RN-10b — resume on the control connection', () => {
  it('the version gate is 0.6.0, after every earlier one', () => {
    expect(NODE_RESUME_AGENT_VERSION).toBe('0.6.0');
    expect(agentAtLeast(NODE_RESUME_AGENT_VERSION, NODE_CHECKOUT_AGENT_VERSION)).toBe(true);
    expect(agentAtLeast('0.5.9', NODE_RESUME_AGENT_VERSION)).toBe(false);
  });

  it('open-channel carries the turn’s resume secret when given — and decodes as before without it', () => {
    expect(decodeControlFrame(encodeControlFrame(OPEN), 'main')).toEqual(OPEN);
    const resumable = { ...OPEN, resume: SECRET };
    expect(decodeControlFrame(encodeControlFrame(resumable), 'main')).toEqual(resumable);
    expect(() => decodeControlFrame(JSON.stringify({ ...OPEN, resume: 'short' }), 'main')).toThrow(FrameProtocolError);
    expect(() => decodeControlFrame(JSON.stringify({ ...OPEN, resume: 7 }), 'main')).toThrow(FrameProtocolError);
    expect(CONTROL_FRAME_OPTIONAL_FIELDS['open-channel']).toEqual(['resume', 'waitMs']);
  });

  // #1768 — a main side from before the wait does not send it: its token is good for a dial at once only.
  it('… and how long the turn may wait for an earlier one, when the main side lets it', () => {
    for (const more of [{ waitMs: 600_000 }, { waitMs: MAX_OPEN_WAIT_MS, resume: SECRET }]) {
      expect(decodeControlFrame(encodeControlFrame({ ...OPEN, ...more }), 'main')).toEqual({ ...OPEN, ...more });
    }
    expect(decodeControlFrame(encodeControlFrame(OPEN), 'main')).not.toHaveProperty('waitMs');
    for (const waitMs of [-1, 0, 1.5, '600000', null, MAX_OPEN_WAIT_MS + 1]) {
      expect(() => decodeControlFrame(JSON.stringify({ ...OPEN, waitMs }), 'main')).toThrow(FrameProtocolError);
    }
  });

  it('node → main resume-turn; main → node resume-channel or resume-refused', () => {
    const ask = { type: 'resume-turn', sessionKey: 'work:C1:1.1', turnId: 'turn-1', resume: SECRET } as const;
    expect(decodeControlFrame(encodeControlFrame(ask), 'node')).toEqual(ask);
    const grant = {
      type: 'resume-channel',
      sessionKey: 'work:C1:1.1',
      turnId: 'turn-1',
      channelId: 'ch_2',
      token: 'k'.repeat(43),
    } as const;
    expect(decodeControlFrame(encodeControlFrame(grant), 'main')).toEqual(grant);
    for (const reason of RESUME_REFUSALS) {
      const refused = { type: 'resume-refused', sessionKey: 'work:C1:1.1', turnId: 'turn-1', reason } as const;
      expect(decodeControlFrame(encodeControlFrame(refused), 'main')).toEqual(refused);
    }
  });

  it('each side sends only its own, every field is required, a refusal is a fixed code', () => {
    const ask = { type: 'resume-turn', sessionKey: 'work:C1:1.1', turnId: 'turn-1', resume: SECRET };
    expect(() => decodeControlFrame(JSON.stringify(ask), 'main')).toThrow(FrameProtocolError);
    expect(() =>
      decodeControlFrame(
        JSON.stringify({ type: 'resume-channel', sessionKey: 's', turnId: 't', channelId: 'c', token: 'k'.repeat(43) }),
        'node',
      ),
    ).toThrow(FrameProtocolError);
    expect(() => decodeControlFrame(JSON.stringify({ ...ask, resume: undefined }), 'node')).toThrow(FrameProtocolError);
    expect(() => decodeControlFrame(JSON.stringify({ ...ask, extra: 1 }), 'node')).toThrow(FrameProtocolError);
    expect(() =>
      decodeControlFrame(
        JSON.stringify({ type: 'resume-refused', sessionKey: 's', turnId: 't', reason: 'anything the main side says' }),
        'main',
      ),
    ).toThrow(FrameProtocolError);
  });

  it('the generated table marks an optional field', () => {
    expect(controlFrameTable()).toContain(
      '| `open-channel` | 메인 → 노드 | `channelId` · `token` · `sdkVersion` · `cliVersion` · `sessionKey` · `turnId` · `resume`(선택) · `waitMs`(선택) |',
    );
    expect(controlFrameTable()).toContain('| `resume-turn` | 노드 → 메인 | `sessionKey` · `turnId` · `resume` |');
  });
});

// Review round 3 of #1679 (J3) — the main side keeps the node's clock offset fresh: it asks (`time-probe {id}`, only to
// an agent from 0.6.0) and the node answers with its own time (`time {id, ts}`).
describe('RN-10b review R3 — J3: the clock probe', () => {
  it('main → node time-probe {id}; node → main time {id, ts}; each side only its own', () => {
    const probe = { type: 'time-probe', id: 3 } as const;
    expect(decodeControlFrame(encodeControlFrame(probe), 'main')).toEqual(probe);
    const time = { type: 'time', id: 3, ts: 1_797_000_000_000 } as const;
    expect(decodeControlFrame(encodeControlFrame(time), 'node')).toEqual(time);
    expect(() => decodeControlFrame(JSON.stringify(probe), 'node')).toThrow(FrameProtocolError);
    expect(() => decodeControlFrame(JSON.stringify({ ...time, ts: -1 }), 'node')).toThrow(FrameProtocolError);
    expect(() => decodeControlFrame(JSON.stringify({ type: 'time-probe', id: 0 }), 'main')).toThrow(FrameProtocolError);
  });
});
