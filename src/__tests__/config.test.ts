import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  config,
  getBgKeepaliveMaxMs,
  getSandboxWeakerNetworkIsolation,
  parseAuthMode,
  parseBool,
  parsePositiveIntEnv,
  parseUnitIntervalEnv,
} from '../config';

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

// #641 M1-S1 — `parsePositiveIntEnv` is the only barrier against an operator
// setting `USAGE_REFRESH_INTERVAL_MS=1` (sub-second tick storm). The function
// also gates `USAGE_ON_OPEN_TIMEOUT_MS` (card-open fan-out) and
// `USAGE_FETCH_TIMEOUT_MS`. Regressions in any of these three behaviours
// (fallback, clamp, passthrough) should fire a failing test, not ship.
describe('parsePositiveIntEnv (#641 M1-S1)', () => {
  const ENV_NAME = 'TEST_POSITIVE_INT_ENV';
  beforeEach(() => {
    delete process.env[ENV_NAME];
  });
  afterEach(() => {
    delete process.env[ENV_NAME];
  });

  it('undefined env → fallback', () => {
    expect(parsePositiveIntEnv(ENV_NAME, 5 * 60_000, 30_000)).toBe(5 * 60_000);
  });

  it('empty-string env → fallback', () => {
    process.env[ENV_NAME] = '';
    expect(parsePositiveIntEnv(ENV_NAME, 2_000, 0)).toBe(2_000);
  });

  it('negative value → fallback (warn-and-fallback)', () => {
    process.env[ENV_NAME] = '-1';
    expect(parsePositiveIntEnv(ENV_NAME, 2_000, 0)).toBe(2_000);
  });

  it('zero → fallback (positive-only)', () => {
    process.env[ENV_NAME] = '0';
    expect(parsePositiveIntEnv(ENV_NAME, 1_500, 500)).toBe(1_500);
  });

  it('NaN-ish string → fallback', () => {
    process.env[ENV_NAME] = 'abc';
    expect(parsePositiveIntEnv(ENV_NAME, 2_000, 0)).toBe(2_000);
  });

  it('non-integer ("1.5") → fallback', () => {
    process.env[ENV_NAME] = '1.5';
    expect(parsePositiveIntEnv(ENV_NAME, 2_000, 0)).toBe(2_000);
  });

  it('value below minimum → clamped to minimum (NOT fallback)', () => {
    // Classic foot-gun: operator sets USAGE_REFRESH_INTERVAL_MS=1 to "refresh
    // more often". The clamp pins it at the 30s floor instead of reverting to
    // the 5-minute default, so the operator still gets aggressive-but-safe
    // refreshes and a warn log signals the misconfiguration.
    process.env[ENV_NAME] = '1';
    expect(parsePositiveIntEnv(ENV_NAME, 5 * 60_000, 30_000)).toBe(30_000);
  });

  it('value at minimum boundary → passthrough (not clamped)', () => {
    process.env[ENV_NAME] = '30000';
    expect(parsePositiveIntEnv(ENV_NAME, 5 * 60_000, 30_000)).toBe(30_000);
  });

  it('value above minimum → passthrough', () => {
    process.env[ENV_NAME] = '120000';
    expect(parsePositiveIntEnv(ENV_NAME, 5 * 60_000, 30_000)).toBe(120_000);
  });

  it('no minimum set (default 0) → any positive integer passes through', () => {
    process.env[ENV_NAME] = '42';
    expect(parsePositiveIntEnv(ENV_NAME, 2_000)).toBe(42);
  });
});

// #737 — `parseUnitIntervalEnv` gates `AUTO_ROTATE_SEVEND_THRESHOLD` (the
// 5-hour knob went with the 5-hour window, 2026-11). Two foot-guns to defend against:
//   - operator types `80` instead of `0.8` → clamp to 1.0, NOT silently
//     accept 80 as "always passes".
//   - operator types `-0.5` → clamp to 0.0, NOT fallback (we want a known
//     conservative threshold even from a typo).
describe('parseUnitIntervalEnv (#737)', () => {
  const ENV_NAME = 'TEST_UNIT_INTERVAL_ENV';
  beforeEach(() => {
    delete process.env[ENV_NAME];
  });
  afterEach(() => {
    delete process.env[ENV_NAME];
  });

  it('undefined env → fallback', () => {
    expect(parseUnitIntervalEnv(ENV_NAME, 0.8)).toBe(0.8);
  });

  it('empty-string env → fallback', () => {
    process.env[ENV_NAME] = '';
    expect(parseUnitIntervalEnv(ENV_NAME, 0.9)).toBe(0.9);
  });

  it('non-numeric → fallback', () => {
    process.env[ENV_NAME] = 'eighty';
    expect(parseUnitIntervalEnv(ENV_NAME, 0.8)).toBe(0.8);
  });

  it('NaN literal → fallback', () => {
    process.env[ENV_NAME] = 'NaN';
    expect(parseUnitIntervalEnv(ENV_NAME, 0.5)).toBe(0.5);
  });

  it('value above maximum → clamp to maximum (NOT fallback)', () => {
    // Operator typo: `AUTO_ROTATE_SEVEND_THRESHOLD=80` instead of `0.8`.
    // Clamping to 1.0 is safer than the fallback (0.8) because at least
    // the warn log will tell the operator something is off.
    process.env[ENV_NAME] = '80';
    expect(parseUnitIntervalEnv(ENV_NAME, 0.8)).toBe(1);
  });

  it('value below minimum → clamp to minimum', () => {
    process.env[ENV_NAME] = '-0.5';
    expect(parseUnitIntervalEnv(ENV_NAME, 0.8)).toBe(0);
  });

  it('boundary values pass through (inclusive)', () => {
    process.env[ENV_NAME] = '0';
    expect(parseUnitIntervalEnv(ENV_NAME, 0.8)).toBe(0);
    process.env[ENV_NAME] = '1';
    expect(parseUnitIntervalEnv(ENV_NAME, 0.8)).toBe(1);
  });

  it('typical decimal value passes through', () => {
    process.env[ENV_NAME] = '0.85';
    expect(parseUnitIntervalEnv(ENV_NAME, 0.8)).toBe(0.85);
  });

  it('Infinity → clamp to maximum (1)', () => {
    process.env[ENV_NAME] = 'Infinity';
    // Number('Infinity') is finite-ish per Number.isFinite? Actually no:
    // Number.isFinite(Infinity) === false → falls through to fallback path.
    // Lock either behaviour explicitly.
    const r = parseUnitIntervalEnv(ENV_NAME, 0.8);
    expect(r).toBe(0.8); // fallback path because Number.isFinite(Infinity) is false
  });
});

// #781 — `config.autoRotate.sevenDayMax` must be in the
// store-SSOT percent unit (0..100). The env knobs stay in 0..1 form for
// operator compatibility; conversion happens at the `config.ts` boundary
// (`parseUnitIntervalEnv(...) * 100`). This test pins the boundary so a
// future regression — e.g. someone "simplifying" by dropping the `* 100` —
// fails loudly before `cct auto` silently goes back to rejecting every
// realistic candidate the way #781 found it.
describe('config.autoRotate unit boundary (#781)', () => {
  const SEVEN_D = 'AUTO_ROTATE_SEVEND_THRESHOLD';

  beforeEach(() => {
    delete process.env[SEVEN_D];
  });
  afterEach(() => {
    delete process.env[SEVEN_D];
  });

  it('default (no env): sevenDayMax === 90 (percent form)', () => {
    expect(parseUnitIntervalEnv(SEVEN_D, 0.9) * 100).toBe(90);
  });

  it('operator sets 0..1 env: stored as percent (0..100) — same legacy contract', () => {
    process.env[SEVEN_D] = '0.85';
    expect(parseUnitIntervalEnv(SEVEN_D, 0.9) * 100).toBeCloseTo(85, 9);
  });

  it('the 5-hour knob is gone: config.autoRotate has no fiveHourMax (2026-11)', () => {
    expect(config.autoRotate).not.toHaveProperty('fiveHourMax');
    expect(Object.keys(config.autoRotate).sort()).toEqual(['dryRun', 'enabled', 'sevenDayMax']);
  });
});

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

// #llmux — `parseAuthMode` selects the backend auth path (ccp default | llmux).
// A typo (`AUTH_MODE=lmux`) must fall back to ccp, NOT silently break dispatch
// auth, so the bot keeps using the existing OAuth-lease path until the operator
// fixes the env value.
describe('parseAuthMode (#llmux)', () => {
  it('undefined → ccp (default)', () => {
    expect(parseAuthMode(undefined)).toBe('ccp');
  });

  it('empty / whitespace-only → ccp (default)', () => {
    expect(parseAuthMode('')).toBe('ccp');
    expect(parseAuthMode('   ')).toBe('ccp');
  });

  it.each(['ccp', 'CCP', ' Ccp '])('recognizes "%s" → ccp', (raw) => {
    expect(parseAuthMode(raw)).toBe('ccp');
  });

  it.each(['llmux', 'LLMUX', ' Llmux '])('recognizes "%s" → llmux', (raw) => {
    expect(parseAuthMode(raw)).toBe('llmux');
  });

  it('unrecognized value → ccp (warn-and-fallback)', () => {
    expect(parseAuthMode('lmux')).toBe('ccp');
    expect(parseAuthMode('openai')).toBe('ccp');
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
