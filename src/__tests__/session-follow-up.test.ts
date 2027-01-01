/**
 * #829 T1/T5 — the card's follow-up marker on the session.
 *
 * - `setExecutiveSummary` (UPDATE_SESSION from the model-run es) puts the TL;DR on the card and derives the
 *   follow-up from its ⚠️ line; a TL;DR without one clears it.
 * - The marker survives a restart (the card must not drop to DONE after a deploy) and junk is dropped on load.
 * - `/new` (resetSessionContext) clears it: a fresh conversation is decided by its own next summary.
 */
import fs from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const TEST_DIR = '/tmp/soma-work-session-follow-up-test';

vi.mock(import('../env-paths'), async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, DATA_DIR: '/tmp/soma-work-session-follow-up-test' };
});

import { SessionRegistry } from '../session-registry';

function wipe(): void {
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true, force: true });
}

beforeEach(() => {
  wipe();
  fs.mkdirSync(TEST_DIR, { recursive: true });
});

afterEach(wipe);

const BLOCKED = ['PR #12 opened.', '⚠️ **PR #12 not merged — needs a maintainer approval.**', 'Next: merge #12.'];

describe('setExecutiveSummary — the TL;DR and the follow-up on the card', () => {
  it('writes the TL;DR and derives the follow-up from its ⚠️ line', () => {
    const reg = new SessionRegistry();
    const s = reg.createSession('U1', 'Tester', 'C1', '171.001');
    expect(reg.setExecutiveSummary('C1', '171.001', BLOCKED)).toBe(true);
    expect(s.executiveSummary?.tldr).toEqual(BLOCKED);
    expect(s.followUp?.reason).toBe('PR #12 not merged — needs a maintainer approval.');
    expect(s.followUp?.at).toBe(s.executiveSummary?.at);
    // the model-run es checked with tools: its card (TL;DR + verdict) is marked so the same turn's host summary
    // keeps the pair
    expect(s.executiveSummary?.source).toBe('es');
  });

  it('a list marker before the ⚠️ line still counts', () => {
    const reg = new SessionRegistry();
    const s = reg.createSession('U1', 'Tester', 'C1', '171.001');
    reg.setExecutiveSummary('C1', '171.001', ['done', '- ⚠️ **PR #3 is a draft**', 'next']);
    expect(s.executiveSummary?.tldr[1]).toBe('⚠️ **PR #3 is a draft**');
    expect(s.followUp?.reason).toBe('PR #3 is a draft');
  });

  it('a TL;DR without a ⚠️ line clears a previous follow-up', () => {
    const reg = new SessionRegistry();
    const s = reg.createSession('U1', 'Tester', 'C1', '171.001');
    reg.setExecutiveSummary('C1', '171.001', BLOCKED);
    reg.setExecutiveSummary('C1', '171.001', ['PR #12 merged.', 'CI green.', 'Next: deploy.']);
    expect(s.followUp).toBeUndefined();
    expect(s.executiveSummary?.tldr[0]).toBe('PR #12 merged.');
  });

  it('no session: false, nothing written', () => {
    expect(new SessionRegistry().setExecutiveSummary('C9', '9.9', BLOCKED)).toBe(false);
  });

  it('no usable line: false, the card keeps what it had', () => {
    const reg = new SessionRegistry();
    const s = reg.createSession('U1', 'Tester', 'C1', '171.001');
    reg.setExecutiveSummary('C1', '171.001', BLOCKED);
    expect(reg.setExecutiveSummary('C1', '171.001', ['  ', ''])).toBe(false);
    expect(s.followUp?.reason).toContain('PR #12');
  });
});

describe('the follow-up survives a restart', () => {
  /** `clean`: the bot stopped gracefully (`notifyShutdown` stamps every session). */
  function restoreWith(
    followUp: unknown,
    autoContinue?: unknown,
    clean = true,
    onDisk: (rows: unknown[]) => unknown[] = (rows) => rows,
  ) {
    const writer = new SessionRegistry();
    const session = writer.createSession('U1', 'Tester', 'C1', '171.001');
    session.sessionId = 'sess-1';
    Object.assign(session, { followUp, autoContinue, ...(clean ? { shutdownNotificationSent: true } : {}) });
    writer.saveSessions();
    const file = `${TEST_DIR}/sessions.json`;
    fs.writeFileSync(file, JSON.stringify(onDisk(JSON.parse(fs.readFileSync(file, 'utf8')))));
    const reader = new SessionRegistry();
    reader.loadSessions();
    return reader.getSession('C1', '171.001');
  }

  it('the es mark rides on the card TL;DR across a restart; the follow-up itself carries only reason and time', () => {
    const writer = new SessionRegistry();
    const session = writer.createSession('U1', 'Tester', 'C1', '171.002');
    session.sessionId = 'sess-2';
    session.shutdownNotificationSent = true;
    writer.setExecutiveSummary('C1', '171.002', BLOCKED);
    const reader = new SessionRegistry();
    reader.loadSessions();
    const back = reader.getSession('C1', '171.002');
    expect(back?.executiveSummary?.source).toBe('es');
    expect(back?.followUp).toEqual({
      reason: 'PR #12 not merged — needs a maintainer approval.',
      at: back?.executiveSummary?.at,
    });
    expect(restoreWith({ reason: 'r', at: 5, source: 'es' })?.followUp).toEqual({ reason: 'r', at: 5 });
  });

  it('round-trips the reason and its time', () => {
    expect(restoreWith({ reason: 'PR #12 not merged', at: 1_793_600_000_000 })?.followUp).toEqual({
      reason: 'PR #12 not merged',
      at: 1_793_600_000_000,
    });
  });

  it('a verdict stays handled across a restart — also one an older version asked about', () => {
    expect(restoreWith({ reason: 'r', at: 5, handledAt: 9 })?.followUp).toEqual({ reason: 'r', at: 5, handledAt: 9 });
    expect(restoreWith({ reason: 'r', at: 5, askedAt: 7, questionTurnId: 'host:k:1' })?.followUp).toEqual({
      reason: 'r',
      at: 5,
      handledAt: 7,
    });
  });

  it('an open one stays open, for whoever’s turn left it', () => {
    const open = { reason: 'r', at: 5, by: 'U2' };
    expect(restoreWith(open)?.followUp).toEqual(open);
    expect(restoreWith({ reason: 'r', at: 5, by: 7, cut: 'x' })?.followUp).toEqual({ reason: 'r', at: 5 });
  });

  it('that whoever waits is still to hear its end is kept apart from it: a new conversation has no warning, but owes it', () => {
    const writer = new SessionRegistry();
    const session = writer.createSession('U1', 'Tester', 'C1', '171.003');
    session.sessionId = 'sess-3';
    session.shutdownNotificationSent = true;
    writer.setExecutiveSummary('C1', '171.003', BLOCKED);
    session.endOwed = true;
    writer.resetSessionContext('C1', '171.003');
    session.sessionId = 'sess-4';
    writer.saveSessions();
    const reader = new SessionRegistry();
    reader.loadSessions();
    const back = reader.getSession('C1', '171.003');
    expect([back?.endOwed, back?.followUp]).toEqual([true, undefined]);
  });

  it('… after a clean stop only: any other end may have cut the turn that left it. It is marked to be told, and saved so', () => {
    const open = { reason: 'r', at: 5, by: 'U2' };
    const cut = { ...open, handledAt: expect.any(Number), cut: true };
    expect(restoreWith(open, undefined, false)?.followUp).toEqual(cut);
    // A boot that dies before the thread is told leaves it to the next, which finds a clean stop or none.
    for (const clean of [true, false]) {
      expect(restoreWith({ ...open, handledAt: 9, cut: true }, undefined, clean)?.followUp).toEqual(cut);
    }
    // … nor from a file that lost a record: what it says of the others may be old.
    expect(restoreWith(open, undefined, true, (rows) => [...rows, 'junk'])?.followUp).toEqual(cut);
    // One that was handled already is nobody's news.
    expect(restoreWith({ ...open, handledAt: 9 }, undefined, false)?.followUp).toEqual({ ...open, handledAt: 9 });
  });

  it('names the turn’s user its writer gives, never the session’s current one', () => {
    const reg = new SessionRegistry();
    const s = reg.createSession('U1', 'Tester', 'C1', '171.001');
    s.currentInitiatorId = 'U1';
    reg.setExecutiveSummary('C1', '171.001', BLOCKED, undefined, 'U_GUEST');
    expect(s.followUp?.by).toBe('U_GUEST');
    reg.setExecutiveSummary('C1', '171.001', BLOCKED);
    expect(s.followUp?.by).toBeUndefined();
  });

  it('the automatic runs keep their count, so a blocked task does not start over with every deploy', () => {
    const runs = { since: 3, runs: 2, reasons: ['r', 'r'], by: 'U2', goal: 'g1' };
    expect(restoreWith(undefined, runs)?.autoContinue).toEqual(runs);
    expect(restoreWith(undefined, { ...runs, told: ['r'] })?.autoContinue).toEqual({ ...runs, told: ['r'] });
    for (const junk of [undefined, 'x', {}, { since: 1 }, { since: 'a', runs: 1 }, { since: 1, runs: -1 }]) {
      expect(restoreWith(undefined, junk)?.autoContinue).toBeUndefined();
    }
    expect(restoreWith(undefined, { since: 1, runs: 1, reasons: 'x', by: 7, goal: 7, told: 7 })?.autoContinue).toEqual({
      since: 1,
      runs: 1,
    });
  });

  it('none stored, or junk: none restored', () => {
    expect(restoreWith(undefined)?.followUp).toBeUndefined();
    expect(restoreWith({ reason: '  ', at: 1 })?.followUp).toBeUndefined();
    expect(restoreWith({ reason: 'x' })?.followUp).toBeUndefined();
    expect(restoreWith('x')?.followUp).toBeUndefined();
  });
});

describe('/new clears it', () => {
  it('resetSessionContext drops the follow-up', () => {
    const reg = new SessionRegistry();
    const s = reg.createSession('U1', 'Tester', 'C1', '171.001');
    s.sessionId = 'sess-1';
    reg.setExecutiveSummary('C1', '171.001', BLOCKED);
    expect(reg.resetSessionContext('C1', '171.001')).toBe(true);
    expect(s.followUp).toBeUndefined();
    expect(s.executiveSummary).toBeUndefined();
  });

  it('but not the count of automatic runs: the model resets its context too, and that is no person’s word', () => {
    const reg = new SessionRegistry();
    const s = reg.createSession('U1', 'Tester', 'C1', '171.001');
    s.autoContinue = { since: 1, runs: 4 };
    reg.resetSessionContext('C1', '171.001');
    expect(s.autoContinue).toEqual({ since: 1, runs: 4 });
  });
});
