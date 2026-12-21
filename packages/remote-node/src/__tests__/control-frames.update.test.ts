/**
 * RN-10a (#1675) — the node agent updates itself. On the control connection the main side offers the agent bundle it
 * serves (`update {version, sha256, size}`), only to an agent from {@link NODE_UPDATE_AGENT_VERSION} on: an older one
 * would take the frame as a protocol error and end its control connection (how RN-6 broke old agents). The node answers
 * once — `update-deferred {version}` (a turn is live), `updating {version}` (checked and in place: it restarts now) or
 * `update-failed {version, reason}` with one of {@link UPDATE_FAILURE_REASONS} (a fixed code, never free text).
 */
import { describe, expect, it } from 'vitest';
import {
  agentAtLeast,
  decodeControlFrame,
  encodeControlFrame,
  MAX_AGENT_BUNDLE_BYTES,
  NODE_UPDATE_AGENT_VERSION,
  UPDATE_FAILURE_REASONS,
} from '../control-frames';
import { FrameProtocolError } from '../frames';

const SHA = 'a'.repeat(64);

describe('RN-10a — the update frames', () => {
  it('main → node `update {version, sha256, size}`; node → main `update-deferred` · `updating` · `update-failed`', () => {
    const offer = { type: 'update', version: '0.5.1', sha256: SHA, size: 1_234_567 } as const;
    expect(decodeControlFrame(encodeControlFrame(offer), 'main')).toEqual(offer);
    for (const answer of [
      { type: 'update-deferred', version: '0.5.1' },
      { type: 'updating', version: '0.5.1' },
      { type: 'update-failed', version: '0.5.1', reason: 'hash-mismatch' },
    ] as const) {
      expect(decodeControlFrame(encodeControlFrame(answer), 'node')).toEqual(answer);
    }
  });

  it('each side sends only its own: a node never offers, the main side never answers', () => {
    expect(() =>
      decodeControlFrame(JSON.stringify({ type: 'update', version: '0.5.1', sha256: SHA, size: 1 }), 'node'),
    ).toThrow(FrameProtocolError);
    expect(() => decodeControlFrame(JSON.stringify({ type: 'updating', version: '0.5.1' }), 'main')).toThrow(
      FrameProtocolError,
    );
  });

  it('a failure reason is one of the fixed codes', () => {
    expect([...UPDATE_FAILURE_REASONS].sort()).toEqual(
      [
        'boot-failed',
        'check-failed',
        'download-failed',
        'hash-mismatch',
        'not-installed',
        'restart-failed',
        'size-mismatch',
        'too-large',
        'unsafe-folder',
        'write-failed',
      ].sort(),
    );
    for (const reason of UPDATE_FAILURE_REASONS) expect(reason).toMatch(/^[a-z-]{1,32}$/);
  });

  it.each([
    ['a sha256 in capitals', { type: 'update', version: '0.5.1', sha256: SHA.toUpperCase(), size: 1 }],
    ['a short sha256', { type: 'update', version: '0.5.1', sha256: 'abc', size: 1 }],
    ['a zero size', { type: 'update', version: '0.5.1', sha256: SHA, size: 0 }],
    ['a size past the cap', { type: 'update', version: '0.5.1', sha256: SHA, size: MAX_AGENT_BUNDLE_BYTES + 1 }],
    ['a fractional size', { type: 'update', version: '0.5.1', sha256: SHA, size: 1.5 }],
    ['a version that is a path', { type: 'update', version: '../x', sha256: SHA, size: 1 }],
    ['an extra field', { type: 'update', version: '0.5.1', sha256: SHA, size: 1, url: 'https://elsewhere' }],
    ['a missing size', { type: 'update', version: '0.5.1', sha256: SHA }],
    ['free text as a reason', { type: 'update-failed', version: '0.5.1', reason: 'the disk is full' }],
    ['no reason', { type: 'update-failed', version: '0.5.1' }],
    ['a deferral with a reason', { type: 'update-deferred', version: '0.5.1', reason: 'busy' }],
    ['updating without a version', { type: 'updating' }],
  ])('refuses %s', (_what, frame) => {
    expect(() => decodeControlFrame(JSON.stringify(frame))).toThrow(FrameProtocolError);
  });

  it('a bundle is at most 64 MiB', () => {
    expect(MAX_AGENT_BUNDLE_BYTES).toBe(64 * 1024 * 1024);
  });
});

describe('RN-10a — which agents are offered an update (`hello.agentVersion`)', () => {
  it('from 0.5.0 on (RN-9 took 0.4.0): 0.4.0 → 0.5.0 is the last manual install', () => {
    expect(NODE_UPDATE_AGENT_VERSION).toBe('0.5.0');
    for (const v of ['0.5.0', '0.5.1', '0.10.0', '1.0.0', '0.5.0+build.1']) {
      expect(agentAtLeast(v, NODE_UPDATE_AGENT_VERSION)).toBe(true);
    }
    for (const v of ['0.1.1', '0.4.0', '0.4.9', '0.5.0-beta.1', 'x', '']) {
      expect(agentAtLeast(v, NODE_UPDATE_AGENT_VERSION)).toBe(false);
    }
  });
});
