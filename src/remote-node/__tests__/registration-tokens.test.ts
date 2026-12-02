/**
 * Registration tokens (#1529, .prd/42 §6): one per `agent install`, bound to the Slack user who asked, good for one
 * hour and one registration. Only a hash is kept. A user may ask a few times an hour, no more.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  REGISTRATION_TOKEN_PREFIX,
  REGISTRATION_TOKEN_TTL_MS,
  REGISTRATION_TOKENS_FILE,
  REGISTRATION_TOKENS_PER_HOUR,
  RegistrationTokens,
} from '../registration-tokens';

let dataDir: string;
let now: number;
let tokens: RegistrationTokens;

beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reg-tokens-'));
  now = 1_800_000_000_000;
  tokens = new RegistrationTokens({ dataDir, now: () => now });
});
afterEach(() => fs.rmSync(dataDir, { recursive: true, force: true }));

function issued(owner: string): string {
  const result = tokens.issue(owner);
  if (!result.ok) throw new Error('rate limited');
  return result.token;
}

describe('registration tokens', () => {
  it('a token is long, random, prefixed, and lasts an hour', () => {
    const result = tokens.issue('U_ALICE');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.token.startsWith(REGISTRATION_TOKEN_PREFIX)).toBe(true);
    expect(result.token.length).toBeGreaterThanOrEqual(REGISTRATION_TOKEN_PREFIX.length + 40);
    expect(result.token).toMatch(/^[\x21-\x7e]+$/);
    expect(result.expiresAt).toBe(now + REGISTRATION_TOKEN_TTL_MS);
    expect(REGISTRATION_TOKEN_TTL_MS).toBe(60 * 60 * 1000);
    expect(issued('U_ALICE')).not.toBe(result.token);
  });

  it('consuming answers the owner once; a second use is refused', () => {
    const token = issued('U_ALICE');
    expect(tokens.consume(token)).toEqual({ ok: true, owner: 'U_ALICE' });
    expect(tokens.consume(token)).toEqual({ ok: false, reason: 'used' });
  });

  it('the use survives a restart (a new store on the same file)', () => {
    const token = issued('U_ALICE');
    expect(tokens.consume(token).ok).toBe(true);
    const again = new RegistrationTokens({ dataDir, now: () => now });
    expect(again.consume(token)).toEqual({ ok: false, reason: 'used' });
  });

  it('an expired token is refused, a token one ms before expiry is not', () => {
    const late = issued('U_ALICE');
    const onTime = issued('U_BOB');
    now += REGISTRATION_TOKEN_TTL_MS - 1;
    expect(tokens.consume(onTime)).toEqual({ ok: true, owner: 'U_BOB' });
    now += 1;
    expect(tokens.consume(late)).toEqual({ ok: false, reason: 'expired' });
  });

  it('unknown and malformed tokens are refused', () => {
    issued('U_ALICE');
    for (const bad of ['swreg_nope', '', 'x'.repeat(5000), undefined, null, 42, {}]) {
      expect(tokens.consume(bad as unknown as string)).toEqual({ ok: false, reason: 'unknown' });
    }
  });

  it('two registrations racing with one token: exactly one wins', async () => {
    const token = issued('U_ALICE');
    const results = await Promise.all(Array.from({ length: 8 }, async () => tokens.consume(token)));
    expect(results.filter((r) => r.ok)).toHaveLength(1);
  });

  it('two stores on one file (two requests) still let only one use through', () => {
    const token = issued('U_ALICE');
    const a = new RegistrationTokens({ dataDir, now: () => now });
    const b = new RegistrationTokens({ dataDir, now: () => now });
    expect([a.consume(token).ok, b.consume(token).ok].filter(Boolean)).toHaveLength(1);
  });

  it(`a user gets ${REGISTRATION_TOKENS_PER_HOUR} an hour; others are not held back; the window rolls`, () => {
    for (let i = 0; i < REGISTRATION_TOKENS_PER_HOUR; i += 1) expect(tokens.issue('U_ALICE').ok).toBe(true);
    const refused = tokens.issue('U_ALICE');
    expect(refused).toMatchObject({ ok: false, reason: 'rate-limited' });
    if (!refused.ok) expect(refused.retryAfterMs).toBeGreaterThan(0);
    expect(tokens.issue('U_BOB').ok).toBe(true);
    now += 60 * 60 * 1000;
    expect(tokens.issue('U_ALICE').ok).toBe(true);
  });

  it('the limit holds across a restart', () => {
    for (let i = 0; i < REGISTRATION_TOKENS_PER_HOUR; i += 1) tokens.issue('U_ALICE');
    const again = new RegistrationTokens({ dataDir, now: () => now });
    expect(again.issue('U_ALICE').ok).toBe(false);
  });

  it('the file holds hashes only, never a token, and is owner-only', () => {
    const token = issued('U_ALICE');
    const file = path.join(dataDir, REGISTRATION_TOKENS_FILE);
    const text = fs.readFileSync(file, 'utf8');
    expect(text).not.toContain(token);
    expect(text).not.toContain(token.slice(REGISTRATION_TOKEN_PREFIX.length));
    expect(text).toContain('U_ALICE');
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });

  it('a spent token stays spent after falling back to the .bak (review R1)', () => {
    const token = issued('U_ALICE');
    issued('U_BOB');
    expect(tokens.consume(token).ok).toBe(true);
    fs.writeFileSync(path.join(dataDir, REGISTRATION_TOKENS_FILE), '{ not json');
    expect(new RegistrationTokens({ dataDir, now: () => now }).consume(token)).toEqual({ ok: false, reason: 'used' });
  });

  it('spending is one write: when the .bak refresh after it fails, the token is spent and its owner returned (review round 1, #1547)', () => {
    const token = issued('U_ALICE');
    const target = tokens as unknown as { save(state: unknown): void };
    const real = target.save.bind(target);
    let calls = 0;
    const spy = vi.spyOn(target, 'save').mockImplementation((state: unknown) => {
      calls += 1;
      if (calls === 2) throw new Error('atomic-json: failed to write: ENOSPC');
      real(state);
    });
    expect(tokens.consume(token)).toEqual({ ok: true, owner: 'U_ALICE' });
    spy.mockRestore();
    expect(tokens.consume(token)).toEqual({ ok: false, reason: 'used' });
  });

  /** Make the `n`-th token-file write from now fail before it touches the disk; `also` runs first (review round 2). */
  function failWrite(n: number, also: () => void = () => undefined) {
    const target = tokens as unknown as { save(state: unknown): void };
    const real = target.save.bind(target);
    let calls = 0;
    return vi.spyOn(target, 'save').mockImplementation((state: unknown) => {
      calls += 1;
      if (calls === n) {
        also();
        throw new Error('atomic-json: failed to write: ENOSPC');
      }
      real(state);
    });
  }

  it('the .bak refresh after spending fails: the stale .bak goes, so a damaged live file never makes the token good again (review round 2, #1547)', () => {
    const token = issued('U_ALICE');
    issued('U_BOB'); // the token is in the .bak, unspent
    const spy = failWrite(2);
    expect(tokens.consume(token)).toEqual({ ok: true, owner: 'U_ALICE' });
    spy.mockRestore();
    fs.writeFileSync(path.join(dataDir, REGISTRATION_TOKENS_FILE), '{ not json');
    let again: unknown;
    try {
      again = new RegistrationTokens({ dataDir, now: () => now }).consume(token);
    } catch {
      again = 'refused';
    }
    expect(again === 'refused' || (again as { ok?: boolean }).ok === false).toBe(true);
  });

  it('…and when the stale .bak cannot be removed either, spending fails — the token is spent in the live file', () => {
    const token = issued('U_ALICE');
    issued('U_BOB');
    const spy = failWrite(2, () => fs.chmodSync(dataDir, 0o500));
    try {
      expect(() => tokens.consume(token)).toThrow();
    } finally {
      fs.chmodSync(dataDir, 0o700);
      spy.mockRestore();
    }
    expect(new RegistrationTokens({ dataDir, now: () => now }).consume(token)).toEqual({ ok: false, reason: 'used' });
  });

  it('a damaged live file falls back to the .bak; both damaged refuses instead of starting empty', () => {
    const token = issued('U_ALICE');
    issued('U_BOB'); // second write: the first state is now the .bak
    const file = path.join(dataDir, REGISTRATION_TOKENS_FILE);
    fs.writeFileSync(file, '{ not json');
    const fromBak = new RegistrationTokens({ dataDir, now: () => now });
    expect(fromBak.consume(token)).toEqual({ ok: true, owner: 'U_ALICE' });
    fs.writeFileSync(file, '{ not json');
    fs.writeFileSync(`${file}.bak`, '{ not json');
    const broken = new RegistrationTokens({ dataDir, now: () => now });
    expect(() => broken.consume(token)).toThrow();
    expect(() => broken.issue('U_CAROL')).toThrow();
  });
});
