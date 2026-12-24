import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getBgKeepaliveMaxMs, getSandboxWeakerNetworkIsolation, parseBool } from '../config';

// One shared spy for every Logger instance, so a getter's warn can be asserted.
const { loggerWarn } = vi.hoisted(() => ({ loggerWarn: vi.fn() }));

// Silence the warn path; most suites test the fallback value, not the log side-effect.
vi.mock('../logger', () => ({
  Logger: class {
    warn = loggerWarn;
    info = vi.fn();
    debug = vi.fn();
    error = vi.fn();
  },
}));

describe('parseBool (#666)', () => {
  describe('truthy values', () => {
    it.each([
      ['1', true],
      ['true', true],
      ['TRUE', true],
      ['True', true],
      ['yes', true],
      ['YES', true],
      ['on', true],
      ['ON', true],
    ])('parses "%s" → %s', (raw, expected) => {
      expect(parseBool(raw, false)).toBe(expected);
    });
  });

  describe('falsy values', () => {
    it.each([
      ['0', false],
      ['false', false],
      ['FALSE', false],
      ['no', false],
      ['off', false],
    ])('parses "%s" → %s', (raw, expected) => {
      expect(parseBool(raw, true)).toBe(expected);
    });
  });

  describe('fallback', () => {
    it('undefined → fallback', () => {
      expect(parseBool(undefined, false)).toBe(false);
      expect(parseBool(undefined, true)).toBe(true);
    });

    it('empty string → fallback', () => {
      expect(parseBool('', false)).toBe(false);
      expect(parseBool('', true)).toBe(true);
    });

    it('unrecognized value → fallback with warn', () => {
      expect(parseBool('maybe', false)).toBe(false);
      expect(parseBool('2', true)).toBe(true);
    });
  });

  describe('whitespace tolerance', () => {
    it('surrounding whitespace accepted', () => {
      expect(parseBool(' 1 ', false)).toBe(true);
      expect(parseBool(' false ', true)).toBe(false);
    });
  });
});

// #257 — `getBgKeepaliveMaxMs` is the only read of `SOMA_BG_KEEPALIVE_MAX_MS`:
// how long a turn stays open for the background agents it launched. A typo must
// fall back to the 30-minute default with a warn — never read as `0`, which
// disables the keepalive and lets the agents die with the turn.
describe('getBgKeepaliveMaxMs (#257)', () => {
  const ENV_NAME = 'SOMA_BG_KEEPALIVE_MAX_MS';
  let saved: string | undefined;
  beforeEach(() => {
    saved = process.env[ENV_NAME];
    delete process.env[ENV_NAME];
    loggerWarn.mockClear();
  });
  afterEach(() => {
    if (saved === undefined) delete process.env[ENV_NAME];
    else process.env[ENV_NAME] = saved;
  });

  it('unset → 30-minute default, no warn', () => {
    expect(getBgKeepaliveMaxMs()).toBe(1_800_000);
    expect(loggerWarn).not.toHaveBeenCalled();
  });

  it('empty / whitespace-only → default, no warn', () => {
    process.env[ENV_NAME] = '';
    expect(getBgKeepaliveMaxMs()).toBe(1_800_000);
    process.env[ENV_NAME] = '   ';
    expect(getBgKeepaliveMaxMs()).toBe(1_800_000);
    expect(loggerWarn).not.toHaveBeenCalled();
  });

  it('0 → 0 (keepalive disabled), no warn', () => {
    process.env[ENV_NAME] = '0';
    expect(getBgKeepaliveMaxMs()).toBe(0);
    expect(loggerWarn).not.toHaveBeenCalled();
  });

  it('positive → that many ms, no warn', () => {
    process.env[ENV_NAME] = '600000';
    expect(getBgKeepaliveMaxMs()).toBe(600_000);
    expect(loggerWarn).not.toHaveBeenCalled();
  });

  it.each(['30m', 'abc', '-1'])('invalid "%s" → default (warn-and-fallback)', (raw) => {
    process.env[ENV_NAME] = raw;
    expect(getBgKeepaliveMaxMs()).toBe(1_800_000);
    expect(loggerWarn).toHaveBeenCalledTimes(1);
    expect(loggerWarn).toHaveBeenCalledWith(expect.stringContaining(`SOMA_BG_KEEPALIVE_MAX_MS="${raw}" invalid`));
  });

  it('above the largest timer delay → default (warn-and-fallback), never an overflowing timer', () => {
    process.env[ENV_NAME] = '99999999999';
    expect(getBgKeepaliveMaxMs()).toBe(1_800_000);
    expect(loggerWarn).toHaveBeenCalledTimes(1);
    expect(loggerWarn).toHaveBeenCalledWith(expect.stringContaining('SOMA_BG_KEEPALIVE_MAX_MS="99999999999" invalid'));
  });

  it('reads the env on every call (an operator change applies to the next turn)', () => {
    process.env[ENV_NAME] = '60000';
    expect(getBgKeepaliveMaxMs()).toBe(60_000);
    process.env[ENV_NAME] = '0';
    expect(getBgKeepaliveMaxMs()).toBe(0);
  });
});

// `getSandboxWeakerNetworkIsolation` is the only read of `SOMA_SANDBOX_WEAKER_NETWORK_ISOLATION`: whether every
// sandboxed session, not only an admin's, can check TLS certificates through macOS trustd (gh and other Go tools).
// Off unless the host's operator sets it; `1` and `true` both turn it on.
describe('getSandboxWeakerNetworkIsolation', () => {
  const ENV_NAME = 'SOMA_SANDBOX_WEAKER_NETWORK_ISOLATION';
  let saved: string | undefined;
  beforeEach(() => {
    saved = process.env[ENV_NAME];
    delete process.env[ENV_NAME];
  });
  afterEach(() => {
    if (saved === undefined) delete process.env[ENV_NAME];
    else process.env[ENV_NAME] = saved;
  });

  it('unset → off', () => {
    expect(getSandboxWeakerNetworkIsolation()).toBe(false);
  });

  it.each(['1', 'true'])('%s → on', (raw) => {
    process.env[ENV_NAME] = raw;
    expect(getSandboxWeakerNetworkIsolation()).toBe(true);
  });

  it.each(['0', 'false'])('%s → off', (raw) => {
    process.env[ENV_NAME] = raw;
    expect(getSandboxWeakerNetworkIsolation()).toBe(false);
  });

  it('reads the env on every call (an operator change applies to the next turn)', () => {
    process.env[ENV_NAME] = '1';
    expect(getSandboxWeakerNetworkIsolation()).toBe(true);
    process.env[ENV_NAME] = '0';
    expect(getSandboxWeakerNetworkIsolation()).toBe(false);
  });
});

// Auto fallback compact (prompt-too-long emergency recovery) — the compact
// model used when a non-1M model overflows its window before the threshold
// checker can fire. The DEFAULT must be the `opus[1m]` alias (resolved to the
// current latest 1M opus at the use site); operators override via the
// AUTO_FALLBACK_COMPACT_MODEL env var.
describe('claude.autoFallbackCompactModel (auto fallback compact)', () => {
  it('defaults to opus[1m] when AUTO_FALLBACK_COMPACT_MODEL is unset', async () => {
    // `config` is computed at module load; this suite runs without the env
    // var set, so the loaded value IS the default.
    const { config } = await import('../config');
    if (process.env.AUTO_FALLBACK_COMPACT_MODEL) {
      // Operator env leaked into the test run — assert the override wins instead.
      expect(config.claude.autoFallbackCompactModel).toBe(process.env.AUTO_FALLBACK_COMPACT_MODEL);
    } else {
      expect(config.claude.autoFallbackCompactModel).toBe('opus[1m]');
    }
  });

  it('opus[1m] alias resolves to a 1M-window model id (claude-opus-5-6[1m])', async () => {
    // The floating alias rolled forward to Opus 5.6 on 2026-12-22. What this
    // test actually guards is unchanged: whatever `opus[1m]` points at must
    // have a 1M window, because the auto-fallback-compact path assumes it.
    const { MODEL_ALIASES } = await import('../user-settings-store');
    const resolved = MODEL_ALIASES['opus[1m]'];
    expect(resolved).toBe('claude-opus-5-6[1m]');
    const { resolveContextWindow } = await import('../metrics/model-registry');
    expect(resolveContextWindow(resolved)).toBe(1_000_000);
  });
});

describe('getLinkLeakReportConfig (#835)', () => {
  const keys = [
    'SOMA_LINK_LEAK_REPORT_CHANNEL',
    'SOMA_LINK_LEAK_REPORT_HOUR',
    'SOMA_LINK_LEAK_BOT_LOGIN',
    'REPORT_TIMEZONE',
  ];
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => {
    for (const k of keys) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
  });
  afterEach(() => {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  it('is off without a valid channel; reads the hour, timezone and bot login', async () => {
    const { getLinkLeakReportConfig } = await import('../config');
    expect(getLinkLeakReportConfig()).toEqual({ hour: 9, timezone: 'Asia/Seoul' });
    process.env.SOMA_LINK_LEAK_REPORT_CHANNEL = 'not-a-channel';
    expect(getLinkLeakReportConfig().channelId).toBeUndefined();
    process.env.SOMA_LINK_LEAK_REPORT_CHANNEL = 'C0AKY7W2UGZ';
    process.env.SOMA_LINK_LEAK_REPORT_HOUR = '18';
    process.env.SOMA_LINK_LEAK_BOT_LOGIN = 'zhuge-liang-bot[bot]';
    process.env.REPORT_TIMEZONE = 'UTC';
    expect(getLinkLeakReportConfig()).toEqual({
      channelId: 'C0AKY7W2UGZ',
      hour: 18,
      timezone: 'UTC',
      botLogin: 'zhuge-liang-bot',
    });
    process.env.SOMA_LINK_LEAK_REPORT_HOUR = '25';
    expect(getLinkLeakReportConfig().hour).toBe(9);
  });
});
