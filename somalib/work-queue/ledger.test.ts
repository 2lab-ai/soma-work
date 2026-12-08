/**
 * The lane ledger's transitions (.prd/36 v2 §6, .prd/37 §2.2): pure — every rule is a unit test here.
 */
import { describe, expect, it } from 'vitest';
import {
  emptyLedger,
  endEntry,
  enterQueue,
  entriesOfHolder,
  forgetQueue,
  markNotified,
  parseWorkQueueLedger,
  publicRecord,
  putFirst,
  queuePosition,
  queueViews,
  releaseByHost,
  setHolderError,
  setProgress,
  type WorkQueueHolder,
  type WorkQueueLedger,
} from './ledger';
import { LINE_RECORDS_KEEP } from './line';

const A: WorkQueueHolder = { user: 'U1', channel: 'C1', threadTs: '1.1' };
const B: WorkQueueHolder = { user: 'U2', channel: 'C1', threadTs: '2.2' };
const C: WorkQueueHolder = { user: 'U3', channel: 'C2', threadTs: '3.3' };
/** A model error a session stopped on, as it keeps it. */
const ERROR = 'API Error: Request rejected (429) · example';

function enter(
  ledger: WorkQueueLedger,
  holder: WorkQueueHolder,
  keys: unknown,
  queue = 'qa-dev2',
  now = 1_000,
  mode: 'wait' | 'try' = 'wait',
) {
  return enterQueue(ledger, { queue, keys, holder, mode }, now);
}

describe('enterQueue — a lane needs no configuration', () => {
  it('a lane exists from its first entry; the answer says it is new (a misspelt name would make a second lane)', () => {
    const { ledger, result } = enter(emptyLedger(), A, ['ABC-1'], 'qa-dev2');
    expect(result).toMatchObject({ ok: true, status: 'running', created: true, entry: { queue: 'qa-dev2' } });
    expect(enter(ledger, B, ['ABC-2'], 'qa-dev2').result).toMatchObject({ ok: true, created: false });
  });

  it('reads the v1 `<lane>:<env>` name as the lane — `qa:dev2` and `qa-dev2` are one queue', () => {
    const l = enter(emptyLedger(), A, ['ABC-1'], 'qa:dev2').ledger;
    expect(l.entries[0].queue).toBe('qa-dev2');
    expect(enter(l, B, ['ABC-2'], 'QA-DEV2').result).toMatchObject({ ok: true, status: 'waiting', position: 1 });
  });

  it('refuses a name that is not a short lower-case name', () => {
    expect(enter(emptyLedger(), A, ['ABC-1'], 'qa dev2').result).toMatchObject({ ok: false, code: 'INVALID_QUEUE' });
    expect(enter(emptyLedger(), A, ['ABC-1'], '').result).toMatchObject({ ok: false, code: 'INVALID_QUEUE' });
  });
});

describe('enterQueue — keys (SSOT_2, SSOT_5)', () => {
  it('A1 — refuses keys that are not Jira or GitHub keys, and changes nothing', () => {
    const before = emptyLedger();
    const { ledger, result } = enter(before, A, ['abc', 'ABC-1']);
    expect(result).toMatchObject({ ok: false, code: 'INVALID_KEYS', invalid: ['abc'] });
    expect(ledger).toBe(before);
  });

  it('refuses an empty key list and more than the cap', () => {
    expect(enter(emptyLedger(), A, []).result).toMatchObject({ ok: false, code: 'NO_KEYS' });
    const keys = Array.from({ length: 51 }, (_, i) => `ABC-${i + 1}`);
    expect(enter(emptyLedger(), A, keys).result).toMatchObject({ ok: false, code: 'TOO_MANY_KEYS' });
  });

  it('A4 — a key running or waiting in the same lane refuses the whole entry and names who has it', () => {
    let l = enter(emptyLedger(), A, ['ABC-1']).ledger;
    l = enter(l, B, ['ABC-2']).ledger;
    const { ledger, result } = enter(l, C, ['ABC-1', 'abc-2', 'ABC-3']);
    expect(ledger).toBe(l);
    expect(result).toMatchObject({
      ok: false,
      code: 'CONFLICT',
      free: ['ABC-3'],
      conflicts: [
        { key: 'ABC-1', entry: 'wq-1', state: 'running', holder: A },
        { key: 'ABC-2', entry: 'wq-2', state: 'waiting', holder: B },
      ],
    });
    // Drop the claimed keys and enter again with the rest.
    expect(enter(l, C, ['ABC-3']).result).toMatchObject({ ok: true, status: 'waiting', position: 2 });
  });

  it('every key claimed → nothing is left to do (free is empty)', () => {
    const l = enter(emptyLedger(), A, ['ABC-1', 'ABC-2']).ledger;
    expect(enter(l, B, ['ABC-2', 'ABC-1']).result).toMatchObject({ ok: false, code: 'CONFLICT', free: [] });
  });

  it('the same key in another lane is not a conflict', () => {
    const l = enter(emptyLedger(), A, ['2lab-ai/soma-work#5'], 'deploy-dev2').ledger;
    expect(enter(l, B, ['2lab-ai/soma-work#5'], 'qa-dev2').result).toMatchObject({ ok: true, status: 'running' });
  });

  it('a key that ended is free again', () => {
    let l = enter(emptyLedger(), A, ['ABC-1']).ledger;
    l = endEntry(l, { id: 'wq-1', end: 'done', actor: A }, 2_000).ledger;
    expect(enter(l, B, ['ABC-1']).result).toMatchObject({ ok: true, status: 'running' });
  });
});

describe('enterQueue — wait (enter) and try', () => {
  it('A2 — an empty lane starts the entry at once, keys normalized', () => {
    const { ledger, result } = enter(emptyLedger(), A, ['abc-1', '2lab-ai/Soma-Work#12']);
    expect(result).toMatchObject({ ok: true, status: 'running', position: 0, ahead: [] });
    if (!result.ok || result.status === 'busy') throw new Error('unreachable');
    expect(result.entry).toMatchObject({
      id: 'wq-1',
      queue: 'qa-dev2',
      keys: ['ABC-1', '2lab-ai/soma-work#12'],
      holder: A,
      state: 'running',
      enteredAt: 1_000,
      grantedAt: 1_000,
      notifiedAt: 1_000,
    });
    expect(ledger.seq).toBe(1);
  });

  it('A3 — a busy lane lines the entry up behind what runs and waits', () => {
    let l = enter(emptyLedger(), A, ['ABC-1']).ledger;
    l = enter(l, B, ['ABC-2'], 'qa-dev2', 2_000).ledger;
    const { result } = enter(l, C, ['ABC-3'], 'qa-dev2', 3_000);
    expect(result).toMatchObject({ ok: true, status: 'waiting', position: 2 });
    if (!result.ok || result.status === 'busy') throw new Error('unreachable');
    expect(result.entry.grantedAt).toBeUndefined();
    expect(result.ahead.map((e) => [e.id, e.state])).toEqual([
      ['wq-1', 'running'],
      ['wq-2', 'waiting'],
    ]);
  });

  it('try on a free lane takes it, exactly like enter', () => {
    const { result } = enter(emptyLedger(), A, ['ABC-1'], 'qa-dev2', 1_000, 'try');
    expect(result).toMatchObject({ ok: true, status: 'running', entry: { id: 'wq-1', state: 'running' } });
  });

  it('try on a busy lane adds nothing and says what is ahead — the caller decides whether to wait', () => {
    let l = enter(emptyLedger(), A, ['ABC-1']).ledger;
    l = enter(l, B, ['ABC-2']).ledger;
    const { ledger, result } = enter(l, C, ['ABC-3'], 'qa-dev2', 3_000, 'try');
    expect(ledger).toBe(l);
    expect(result).toMatchObject({ ok: true, status: 'busy', queue: 'qa-dev2', position: 2 });
    if (!result.ok || result.status !== 'busy') throw new Error('unreachable');
    expect(result.ahead.map((e) => e.id)).toEqual(['wq-1', 'wq-2']);
  });

  it('try still refuses claimed keys (the conflict is the answer, not a wait)', () => {
    const l = enter(emptyLedger(), A, ['ABC-1']).ledger;
    expect(enter(l, B, ['ABC-1'], 'qa-dev2', 2_000, 'try').result).toMatchObject({ ok: false, code: 'CONFLICT' });
  });

  it('one thread holds one entry per lane', () => {
    const l = enter(emptyLedger(), A, ['ABC-1']).ledger;
    expect(enter(l, A, ['ABC-9']).result).toMatchObject({ ok: false, code: 'ALREADY_IN_QUEUE', entry: { id: 'wq-1' } });
    expect(enter(l, A, ['ABC-9'], 'deploy-dev2').result).toMatchObject({ ok: true });
  });
});

describe('endEntry', () => {
  it('A5 — done hands the lane to the oldest waiting entry, not yet notified, and leaves a record', () => {
    let l = enter(emptyLedger(), A, ['ABC-1'], 'qa-dev2', 1_000).ledger;
    l = enter(l, B, ['ABC-2'], 'qa-dev2', 2_000).ledger;
    l = enter(l, C, ['ABC-3'], 'qa-dev2', 3_000).ledger;
    const { ledger, result } = endEntry(l, { id: 'wq-1', end: 'done', actor: A }, 5_000);
    expect(result).toMatchObject({ ok: true, ended: { id: 'wq-1', end: 'done', endedAt: 5_000, startedAt: 1_000 } });
    if (!result.ok) throw new Error('unreachable');
    expect(result.granted).toMatchObject({ id: 'wq-2', state: 'running', grantedAt: 5_000 });
    expect(result.granted?.notifiedAt).toBeUndefined();
    expect(ledger.entries.map((e) => [e.id, e.state])).toEqual([
      ['wq-2', 'running'],
      ['wq-3', 'waiting'],
    ]);
    expect(ledger.records).toEqual([
      expect.objectContaining({ id: 'wq-1', queue: 'qa-dev2', keys: ['ABC-1'], enteredAt: 1_000, end: 'done' }),
    ]);
  });

  it('cancelling a waiting entry leaves the running one alone', () => {
    let l = enter(emptyLedger(), A, ['ABC-1']).ledger;
    l = enter(l, B, ['ABC-2']).ledger;
    const { ledger, result } = endEntry(l, { id: 'wq-2', end: 'cancelled', actor: B, reason: 'not needed' }, 2_000);
    expect(result).toMatchObject({ ok: true, ended: { id: 'wq-2', end: 'cancelled', reason: 'not needed' } });
    if (!result.ok) throw new Error('unreachable');
    expect(result.granted).toBeUndefined();
    expect(result.ended.startedAt).toBeUndefined();
    expect(ledger.entries.map((e) => e.id)).toEqual(['wq-1']);
  });

  it('only the holder thread ends its entry; the host and an admin may end any', () => {
    const l = enter(emptyLedger(), A, ['ABC-1']).ledger;
    expect(endEntry(l, { id: 'wq-1', end: 'done', actor: B }, 2_000).result).toMatchObject({
      ok: false,
      code: 'NOT_HOLDER',
    });
    expect(
      endEntry(l, { id: 'wq-1', end: 'released', actor: 'host', reason: 'holder-idle' }, 2_000).result,
    ).toMatchObject({ ok: true });
    expect(
      endEntry(l, { id: 'wq-1', end: 'released', actor: 'admin', reason: 'admin:U9' }, 2_000).result,
    ).toMatchObject({ ok: true, ended: { end: 'released', reason: 'admin:U9' } });
  });

  it('an entry that already ended says how; an unknown one says so', () => {
    let l = enter(emptyLedger(), A, ['ABC-1']).ledger;
    l = endEntry(l, { id: 'wq-1', end: 'released', actor: 'host', reason: 'holder-idle' }, 2_000).ledger;
    expect(endEntry(l, { id: 'wq-1', end: 'done', actor: A }, 3_000).result).toMatchObject({
      ok: false,
      code: 'ALREADY_ENDED',
      ended: { end: 'released', reason: 'holder-idle' },
    });
    expect(endEntry(l, { id: 'wq-9', end: 'done', actor: A }, 3_000).result).toMatchObject({
      ok: false,
      code: 'UNKNOWN_ENTRY',
    });
  });

  it('keeps only the most recent records', () => {
    let l = emptyLedger();
    for (let i = 0; i < LINE_RECORDS_KEEP + 5; i++) {
      l = enter(l, A, [`ABC-${i + 1}`], 'qa-dev2', i).ledger;
      l = endEntry(l, { id: `wq-${i + 1}`, end: 'done', actor: A }, i).ledger;
    }
    expect(l.records).toHaveLength(LINE_RECORDS_KEEP);
    expect(l.records[LINE_RECORDS_KEEP - 1].id).toBe(`wq-${LINE_RECORDS_KEEP + 5}`);
  });
});

describe('forgetQueue — an admin forgets an idle lane', () => {
  it("drops the lane's history and leaves every other lane alone; an unpinned lane leaves the views", () => {
    let l = enter(emptyLedger(), A, ['ABC-1'], 'qa-test').ledger;
    l = endEntry(l, { id: 'wq-1', end: 'done', actor: A }, 2).ledger;
    l = enter(l, B, ['ABC-2'], 'qa-dev2').ledger;
    l = endEntry(l, { id: 'wq-2', end: 'done', actor: B }, 3).ledger;
    const { ledger, result } = forgetQueue(l, 'qa-test');
    expect(result).toEqual({ ok: true, removed: 1 });
    expect(ledger.records.map((r) => r.queue)).toEqual(['qa-dev2']);
    expect(queueViews(ledger, []).map((q) => q.id)).toEqual(['qa-dev2']);
    // A pinned lane stays listed, with no history.
    const pinned = forgetQueue(ledger, 'qa-dev2').ledger;
    expect(queueViews(pinned, ['qa-dev2'])).toEqual([expect.objectContaining({ id: 'qa-dev2', recent: [] })]);
  });

  it('refuses a lane with a running or waiting entry (BUSY) or a bad name, and changes nothing', () => {
    const l = enter(emptyLedger(), A, ['ABC-1'], 'qa-test').ledger;
    expect(forgetQueue(l, 'qa-test')).toEqual({ ledger: l, result: { ok: false, code: 'BUSY' } });
    expect(forgetQueue(l, 'qa:test')).toEqual({ ledger: l, result: { ok: false, code: 'BUSY' } });
    expect(forgetQueue(l, '')).toEqual({ ledger: l, result: { ok: false, code: 'INVALID_QUEUE' } });
  });
});

describe('putFirst — an admin lets a waiting entry go first', () => {
  it('moves it ahead of every other waiting entry of its lane; what runs keeps running', () => {
    let l = enter(emptyLedger(), A, ['ABC-1']).ledger;
    l = enter(l, B, ['ABC-2']).ledger;
    l = enter(l, C, ['ABC-3']).ledger;
    const { ledger, result } = putFirst(l, 'wq-3');
    expect(result).toEqual({ ok: true });
    expect(ledger.entries.map((e) => [e.id, e.state])).toEqual([
      ['wq-1', 'running'],
      ['wq-3', 'waiting'],
      ['wq-2', 'waiting'],
    ]);
    expect(queuePosition(ledger, ledger.entries[1])).toBe(1);
  });

  it('refuses a running or unknown entry and changes nothing', () => {
    const l = enter(emptyLedger(), A, ['ABC-1']).ledger;
    expect(putFirst(l, 'wq-1')).toEqual({ ledger: l, result: { ok: false, code: 'NOT_WAITING' } });
    expect(putFirst(l, 'wq-7')).toEqual({ ledger: l, result: { ok: false, code: 'UNKNOWN_ENTRY' } });
  });
});

describe('releaseByHost', () => {
  it('ends every named entry and promotes each lane once', () => {
    let l = enter(emptyLedger(), A, ['ABC-1']).ledger;
    l = enter(l, B, ['ABC-2']).ledger;
    l = enter(l, C, ['ABC-3']).ledger;
    const { ledger, ended, granted } = releaseByHost(
      l,
      [
        { id: 'wq-1', reason: 'holder-idle' },
        { id: 'wq-2', reason: 'holder-gone' },
      ],
      9_000,
    );
    expect(ended.map((e) => [e.id, e.end, e.reason])).toEqual([
      ['wq-1', 'released', 'holder-idle'],
      ['wq-2', 'released', 'holder-gone'],
    ]);
    expect(granted.map((e) => e.id)).toEqual(['wq-3']);
    expect(ledger.entries).toEqual([expect.objectContaining({ id: 'wq-3', state: 'running', grantedAt: 9_000 })]);
  });

  it('nothing to release keeps the same ledger', () => {
    const l = enter(emptyLedger(), A, ['ABC-1']).ledger;
    expect(releaseByHost(l, [{ id: 'wq-7', reason: 'x' }], 1).ledger).toBe(l);
  });
});

describe('reading the ledger', () => {
  it('markNotified stamps a granted entry once', () => {
    let l = enter(emptyLedger(), A, ['ABC-1']).ledger;
    l = enter(l, B, ['ABC-2']).ledger;
    l = endEntry(l, { id: 'wq-1', end: 'done', actor: A }, 5_000).ledger;
    const marked = markNotified(l, 'wq-2', 6_000);
    expect(marked.entries[0].notifiedAt).toBe(6_000);
    expect(markNotified(marked, 'wq-2', 7_000)).toBe(marked);
  });

  it('positions and holder entries', () => {
    let l = enter(emptyLedger(), A, ['ABC-1']).ledger;
    l = enter(l, B, ['ABC-2']).ledger;
    l = enter(l, B, ['2lab-ai/soma-work#4'], 'deploy-dev2').ledger;
    l = enter(l, C, ['ABC-3']).ledger;
    expect(queuePosition(l, l.entries[0])).toBe(0);
    expect(queuePosition(l, l.entries[3])).toBe(2);
    expect(entriesOfHolder(l, B).map((e) => e.id)).toEqual(['wq-2', 'wq-3']);
  });

  it('views: pinned lanes first (even empty), then every lane in use or with records, by name — one at a time', () => {
    let l = enter(emptyLedger(), A, ['ABC-1'], 'qa-dev2', 1_000).ledger;
    l = enter(l, B, ['ABC-2'], 'qa-dev2', 2_000).ledger;
    l = enter(l, C, ['ABC-3'], 'build-x', 3_000).ledger;
    l = endEntry(l, { id: 'wq-3', end: 'done', actor: C }, 4_000).ledger;
    const views = queueViews(l, ['deploy-dev2', 'qa-dev2']);
    expect(views.map((v) => [v.id, v.kind, v.capacity])).toEqual([
      ['deploy-dev2', 'lane', 1],
      ['qa-dev2', 'lane', 1],
      ['build-x', 'lane', 1],
    ]);
    const qa = views[1];
    expect(qa.running.map((e) => [e.id, e.position])).toEqual([['wq-1', 0]]);
    expect(qa.waiting.map((e) => [e.id, e.position])).toEqual([['wq-2', 1]]);
    expect(views[2].recent.map((r) => [r.id, r.end])).toEqual([['wq-3', 'done']]);
  });
});

describe('parseWorkQueueLedger — the stored ledger', () => {
  it('reads the v1 ledger a host already has: `<lane>:<env>` names, `queued`, `ended`', () => {
    const v1 = {
      version: 1,
      seq: 3,
      entries: [
        {
          id: 'wq-2',
          queue: 'qa:dev2',
          keys: ['ABC-2'],
          holder: A,
          state: 'running',
          enteredAt: 10,
          grantedAt: 20,
          notifiedAt: 20,
        },
        { id: 'wq-3', queue: 'qa:dev2', keys: ['ABC-3'], holder: B, state: 'queued', enteredAt: 15, note: 'n' },
      ],
      ended: [
        {
          id: 'wq-1',
          queue: 'deploy:dev2',
          keys: ['a/b#1'],
          holder: C,
          state: 'running',
          enteredAt: 1,
          grantedAt: 2,
          endedAt: 20,
          end: 'done',
          note: 'deploy',
        },
      ],
    };
    const l = parseWorkQueueLedger(v1);
    expect(l.version).toBe(2);
    expect(l.seq).toBe(3);
    expect(l.entries.map((e) => [e.id, e.queue, e.state])).toEqual([
      ['wq-2', 'qa-dev2', 'running'],
      ['wq-3', 'qa-dev2', 'waiting'],
    ]);
    expect(l.records).toEqual([
      {
        id: 'wq-1',
        queue: 'deploy-dev2',
        keys: ['a/b#1'],
        holder: C,
        label: 'deploy',
        enteredAt: 1,
        startedAt: 2,
        endedAt: 20,
        end: 'done',
      },
    ]);
    // And the next entry continues the line it had.
    expect(enter(l, C, ['ABC-4'], 'qa:dev2').result).toMatchObject({ ok: true, status: 'waiting', position: 2 });
  });

  it('reads a v2 ledger as it is, and throws on anything else (never an empty ledger)', () => {
    const l = enter(emptyLedger(), A, ['ABC-1']).ledger;
    expect(parseWorkQueueLedger(JSON.parse(JSON.stringify(l)))).toEqual(l);
    expect(() => parseWorkQueueLedger({ version: 2, seq: 0, entries: [{ id: 1 }], records: [] })).toThrow();
    expect(() => parseWorkQueueLedger({ version: 9 })).toThrow();
    expect(() => parseWorkQueueLedger(null)).toThrow();
  });
});

describe('Lane threads — what an entry runs for: the deploy it covers and its progress', () => {
  const SHA = '0123456789abcdef0123456789abcdef01234567';
  const DEPLOY = {
    repo: 'acme/app',
    target: 'deploy/staging',
    before: '89abcde',
    after: SHA,
    version: '1.4.2',
  };

  it('enter keeps the deploy the producer named on the entry', () => {
    const { result } = enterQueue(
      emptyLedger(),
      { queue: 'qa-staging', keys: ['ABC-1'], holder: A, deploy: DEPLOY },
      1_000,
    );
    expect(result).toMatchObject({ ok: true, entry: { deploy: DEPLOY } });
  });

  it('a deploy that is not one refuses the whole entry and changes nothing', () => {
    const before = emptyLedger();
    const { ledger, result } = enterQueue(
      before,
      { queue: 'qa-staging', keys: ['ABC-1'], holder: A, deploy: { repo: 'o/r', target: 'deploy/staging' } },
      1_000,
    );
    expect(result).toMatchObject({ ok: false, code: 'INVALID_DEPLOY' });
    expect(ledger).toBe(before);
  });

  it('an entry without a deploy stays as it was (no deploy field)', () => {
    const { result } = enter(emptyLedger(), A, ['ABC-1']);
    expect(result.ok && 'entry' in result && result.entry.deploy).toBeFalsy();
  });

  it('only the holder sets progress; updates merge; the record keeps the deploy and the last progress', () => {
    let l = enterQueue(
      emptyLedger(),
      { queue: 'qa-staging', keys: ['ABC-1', 'ABC-2'], holder: A, deploy: DEPLOY },
      1_000,
    ).ledger;
    const id = l.entries[0].id;
    expect(setProgress(l, { id, actor: B, progress: { total: 2 } }, 2_000).result).toMatchObject({
      ok: false,
      code: 'NOT_HOLDER',
    });
    l = setProgress(l, { id, actor: A, progress: { total: 2, cases: 7 } }, 2_000).ledger;
    const r = setProgress(
      l,
      { id, actor: A, progress: { started: true, issues: [{ key: 'ABC-1', status: 'passed' }] } },
      3_000,
    );
    expect(r.result).toMatchObject({ ok: true });
    l = r.ledger;
    expect(l.entries[0].progress).toEqual({
      total: 2,
      cases: 7,
      issues: [{ key: 'ABC-1', status: 'passed' }],
      startedAt: 3_000,
      updatedAt: 3_000,
    });
    const ended = endEntry(l, { id, end: 'done', actor: A }, 4_000);
    expect(ended.result).toMatchObject({ ok: true, ended: { deploy: DEPLOY, progress: { total: 2, cases: 7 } } });
    expect(ended.ledger.records[ended.ledger.records.length - 1]).toMatchObject({
      deploy: DEPLOY,
      progress: { cases: 7 },
    });
  });

  it('progress on an entry that ended, an unknown entry, or a bad update is refused', () => {
    const l = enter(emptyLedger(), A, ['ABC-1']).ledger;
    const id = l.entries[0].id;
    expect(setProgress(l, { id, actor: A, progress: { total: -1 } }, 2_000).result).toMatchObject({
      ok: false,
      code: 'INVALID_PROGRESS',
    });
    expect(setProgress(l, { id: 'wq-99', actor: A, progress: { total: 1 } }, 2_000).result).toMatchObject({
      ok: false,
      code: 'UNKNOWN_ENTRY',
    });
    const ended = endEntry(l, { id, end: 'done', actor: A }, 3_000).ledger;
    expect(setProgress(ended, { id, actor: A, progress: { total: 1 } }, 4_000).result).toMatchObject({
      ok: false,
      code: 'ALREADY_ENDED',
    });
  });

  it('an entry still waiting in line keeps what it reports but cannot start; once it holds the lane it can', () => {
    let l = enterQueue(emptyLedger(), { queue: 'qa-staging', keys: ['ABC-9'], holder: B }, 1_000).ledger;
    l = enterQueue(l, { queue: 'qa-staging', keys: ['ABC-1'], holder: A, deploy: DEPLOY }, 1_000).ledger;
    const id = l.entries[1].id;
    expect(l.entries[1].state).toBe('waiting');
    l = setProgress(
      l,
      { id, actor: A, progress: { started: true, issues: [{ key: 'ABC-1', status: 'passed' }] } },
      2_000,
    ).ledger;
    expect(l.entries[1].progress).toMatchObject({ issues: [{ key: 'ABC-1', status: 'passed' }] });
    expect(l.entries[1].progress?.startedAt).toBeUndefined();
    l = endEntry(l, { id: l.entries[0].id, end: 'done', actor: B }, 3_000).ledger;
    expect(l.entries[0]).toMatchObject({ id, state: 'running' });
    l = setProgress(l, { id, actor: A, progress: { started: true } }, 4_000).ledger;
    expect(l.entries[0].progress?.startedAt).toBe(4_000);
  });

  it('a report that would list more than 50 issues for the run is refused whole — no key is ever dropped', () => {
    let l = enterQueue(
      emptyLedger(),
      { queue: 'qa-staging', keys: ['ABC-1'], holder: A, deploy: DEPLOY },
      1_000,
    ).ledger;
    const id = l.entries[0].id;
    const fifty = Array.from({ length: 50 }, (_, i) => ({ key: `ABC-${i + 1}`, status: 'passed' as const }));
    l = setProgress(l, { id, actor: A, progress: { total: 51, issues: fifty } }, 2_000).ledger;
    expect(l.entries[0].progress?.issues).toHaveLength(50);
    const over = setProgress(l, { id, actor: A, progress: { issues: [{ key: 'ABC-51', status: 'failed' }] } }, 3_000);
    expect(over.result).toMatchObject({ ok: false, code: 'TOO_MANY_ISSUES' });
    expect(over.ledger).toBe(l);
    // At the cap, a key the run already lists still takes its new status.
    const again = setProgress(l, { id, actor: A, progress: { issues: [{ key: 'ABC-50', status: 'failed' }] } }, 3_000);
    expect(again.result).toMatchObject({ ok: true });
    expect(again.ledger.entries[0].progress?.issues).toHaveLength(50);
    expect(again.ledger.entries[0].progress?.issues?.find((i) => i.key === 'ABC-50')?.status).toBe('failed');
  });

  it('a stored ledger with deploy and progress reads back as it was — on a live entry and on an ended record', () => {
    let l = enterQueue(
      emptyLedger(),
      { queue: 'qa-staging', keys: ['ABC-1'], holder: A, deploy: DEPLOY },
      1_000,
    ).ledger;
    l = setProgress(
      l,
      {
        id: 'wq-1',
        actor: A,
        progress: {
          started: true,
          total: 1,
          cases: 3,
          issues: [{ key: 'ABC-1', status: 'failed' }],
          report: 'https://reports.example/r.html',
        },
      },
      2_000,
    ).ledger;
    l = endEntry(l, { id: 'wq-1', end: 'done', actor: A }, 3_000).ledger;
    l = enterQueue(l, { queue: 'qa-staging', keys: ['ABC-2'], holder: B, deploy: DEPLOY }, 4_000).ledger;
    l = setProgress(
      l,
      { id: 'wq-2', actor: B, progress: { total: 1, issues: [{ key: 'ABC-2', status: 'running' }] } },
      5_000,
    ).ledger;
    const again = parseWorkQueueLedger(JSON.parse(JSON.stringify(l)));
    const record = again.records.find((r) => r.id === 'wq-1');
    expect(record?.deploy).toEqual(DEPLOY);
    expect(record?.progress).toEqual({
      total: 1,
      cases: 3,
      issues: [{ key: 'ABC-1', status: 'failed' }],
      report: 'https://reports.example/r.html',
      startedAt: 2_000,
      updatedAt: 2_000,
    });
    expect(again.entries).toHaveLength(1);
    expect(again.entries[0].deploy).toEqual(DEPLOY);
    expect(again.entries[0].progress).toEqual({
      total: 1,
      issues: [{ key: 'ABC-2', status: 'running' }],
      startedAt: 5_000,
      updatedAt: 5_000,
    });
    expect(again).toEqual(l);
  });

  it('an issue names its people (`notify`): kept report by report, cleared by an empty list, and on the record at the end', () => {
    let l = enterQueue(
      emptyLedger(),
      { queue: 'qa-staging', keys: ['ABC-1', 'ABC-2'], holder: A, deploy: DEPLOY },
      1_000,
    ).ledger;
    const report = (issues: unknown, now: number) =>
      setProgress(l, { id: 'wq-1', actor: A, progress: { issues } }, now);
    l = report(
      [
        { key: 'ABC-1', status: 'running', notify: ['U0000000001', 'S0000000001', 'U0000000001'] },
        { key: 'ABC-2', status: 'waiting', notify: ['W0000000001'] },
      ],
      2_000,
    ).ledger;
    // A status alone keeps who was named; `[]` leaves nobody.
    l = report(
      [
        { key: 'ABC-1', status: 'failed' },
        { key: 'ABC-2', status: 'passed', notify: [] },
      ],
      3_000,
    ).ledger;
    expect(l.entries[0].progress?.issues).toEqual([
      { key: 'ABC-1', status: 'failed', notify: ['U0000000001', 'S0000000001'] },
      { key: 'ABC-2', status: 'passed' },
    ]);
    // A list that is not one refuses the whole report, naming the issue: nothing of it is kept.
    const bad = report([{ key: 'ABC-2', status: 'failed', notify: ['<!channel>'] }], 4_000);
    expect(bad.result).toMatchObject({ ok: false, code: 'INVALID_PROGRESS' });
    expect(bad.result.ok ? '' : bad.result.message).toMatch(/notify.*ABC-2/);
    expect(bad.ledger).toBe(l);
    const ended = endEntry(l, { id: 'wq-1', end: 'done', actor: A }, 5_000).ledger;
    expect(ended.records[0].progress?.issues?.[0]).toEqual({
      key: 'ABC-1',
      status: 'failed',
      notify: ['U0000000001', 'S0000000001'],
    });
    // Stored and read back, it is the same ledger.
    expect(parseWorkQueueLedger(JSON.parse(JSON.stringify(ended)))).toEqual(ended);
    // No public view carries the people (they are in the progress).
    expect(JSON.stringify(queueViews(ended))).not.toMatch(/notify|U0000000001/);
  });

  it('a stored ledger without `notify` (written before it existed) reads as it is — the very same object', () => {
    let l = enterQueue(
      emptyLedger(),
      { queue: 'qa-staging', keys: ['ABC-1'], holder: A, deploy: DEPLOY },
      1_000,
    ).ledger;
    l = setProgress(
      l,
      { id: 'wq-1', actor: A, progress: { started: true, issues: [{ key: 'ABC-1', status: 'failed' }] } },
      2_000,
    ).ledger;
    l = endEntry(l, { id: 'wq-1', end: 'done', actor: A }, 3_000).ledger;
    l = enterQueue(l, { queue: 'qa-staging', keys: ['ABC-2'], holder: B, deploy: DEPLOY }, 4_000).ledger;
    l = setProgress(
      l,
      { id: 'wq-2', actor: B, progress: { issues: [{ key: 'ABC-2', status: 'running' }] } },
      5_000,
    ).ledger;
    const old = JSON.parse(JSON.stringify(l));
    expect(JSON.stringify(old)).not.toMatch(/notify/);
    const read = parseWorkQueueLedger(old);
    expect(read).toBe(old);
    expect(read).toEqual(l);
    // And valid lists are left alone too: nothing to drop, nothing rebuilt.
    const named = JSON.parse(JSON.stringify(l));
    named.entries[0].progress.issues[0].notify = ['U0000000001', 'S0000000001'];
    named.records[0].progress.issues[0].notify = ['W0000000001'];
    expect(parseWorkQueueLedger(named)).toBe(named);
  });

  it('a bad stored `notify` never makes the ledger unreadable: the IDs in it stay, anything else is dropped silently', () => {
    let l = enterQueue(
      emptyLedger(),
      { queue: 'qa-staging', keys: ['ABC-1', 'ABC-2', 'ABC-3'], holder: A, deploy: DEPLOY },
      1_000,
    ).ledger;
    const issues = [
      { key: 'ABC-1', status: 'failed' as const },
      { key: 'ABC-2', status: 'passed' as const },
      { key: 'ABC-3', status: 'blocked' as const },
    ];
    l = setProgress(l, { id: 'wq-1', actor: A, progress: { started: true, issues } }, 2_000).ledger;
    l = endEntry(l, { id: 'wq-1', end: 'done', actor: A }, 3_000).ledger;
    l = enterQueue(l, { queue: 'qa-staging', keys: ['ABC-4', 'ABC-5'], holder: B, deploy: DEPLOY }, 4_000).ledger;
    l = setProgress(
      l,
      {
        id: 'wq-2',
        actor: B,
        progress: {
          issues: [
            { key: 'ABC-4', status: 'running' },
            { key: 'ABC-5', status: 'waiting' },
          ],
        },
      },
      5_000,
    ).ledger;
    const odd = JSON.parse(JSON.stringify(l));
    // On an ended record (what the result reply is made from) …
    odd.records[0].progress.issues[0].notify = ['U0000000001', '<!channel>', 7, null, 'S0000000001', 'U0000000001'];
    odd.records[0].progress.issues[1].notify = '<!everyone>';
    odd.records[0].progress.issues[2].notify = Array.from({ length: 12 }, (_, i) => `U00000000${10 + i}`);
    // … and on a live entry.
    odd.entries[0].progress.issues[0].notify = { not: 'a list' };
    odd.entries[0].progress.issues[1].notify = ['<@U0000000001>', 'W0000000001'];
    const read = parseWorkQueueLedger(odd);
    expect(read.records[0].progress?.issues).toEqual([
      { key: 'ABC-1', status: 'failed', notify: ['U0000000001', 'S0000000001'] },
      { key: 'ABC-2', status: 'passed' },
      {
        key: 'ABC-3',
        status: 'blocked',
        notify: Array.from({ length: 10 }, (_, i) => `U00000000${10 + i}`),
      },
    ]);
    expect(read.entries[0].progress?.issues).toEqual([
      { key: 'ABC-4', status: 'running' },
      { key: 'ABC-5', status: 'waiting', notify: ['W0000000001'] },
    ]);
    // Everything else reads as it was.
    expect({ ...read.records[0], progress: undefined }).toEqual({ ...l.records[0], progress: undefined });
    expect(read.entries[0].keys).toEqual(['ABC-4', 'ABC-5']);
    // The next report on the entry is merged into what was read: the dropped values never come back.
    const next = setProgress(
      read,
      { id: 'wq-2', actor: B, progress: { issues: [{ key: 'ABC-4', status: 'passed' }] } },
      6_000,
    );
    expect(next.ledger.entries[0].progress?.issues).toEqual([
      { key: 'ABC-4', status: 'passed' },
      { key: 'ABC-5', status: 'waiting', notify: ['W0000000001'] },
    ]);
  });

  it('a progress of an odd shape (an optional extra, never checked) still reads — with or without a `notify` in it', () => {
    let l = enterQueue(
      emptyLedger(),
      { queue: 'qa-staging', keys: ['ABC-1'], holder: A, deploy: DEPLOY },
      1_000,
    ).ledger;
    l = endEntry(l, { id: 'wq-1', end: 'done', actor: A }, 2_000).ledger;
    l = enterQueue(l, { queue: 'qa-staging', keys: ['ABC-2'], holder: B, deploy: DEPLOY }, 3_000).ledger;
    for (const progress of ['text', 7, null, [], { issues: 'none' }, { issues: [null, 'x', 7, { notify: ['x'] }] }]) {
      const odd = JSON.parse(JSON.stringify(l));
      odd.records[0].progress = progress;
      odd.entries[0].progress = progress;
      expect(() => parseWorkQueueLedger(odd)).not.toThrow();
      expect(parseWorkQueueLedger(odd).entries[0].id).toBe('wq-2');
    }
  });
});

describe("a public view never carries a run's progress (its report link)", () => {
  it('queueViews recent and ALREADY_ENDED drop progress; the ledger keeps it for the host', () => {
    let l = enterQueue(emptyLedger(), { queue: 'qa-staging', keys: ['ABC-1'], holder: A }, 1_000).ledger;
    l = setProgress(l, { id: 'wq-1', actor: A, progress: { report: 'https://r.example/secret' } }, 2_000).ledger;
    l = endEntry(l, { id: 'wq-1', end: 'done', actor: A }, 3_000).ledger;
    expect(l.records[0].progress?.report).toBe('https://r.example/secret');
    expect(JSON.stringify(queueViews(l))).not.toContain('secret');
    expect(JSON.stringify(endEntry(l, { id: 'wq-1', end: 'done', actor: A }, 4_000).result)).not.toContain('secret');
  });

  it('nor the model error a run is stopped on, live or after its release — also for a record with no progress', () => {
    let l = enter(emptyLedger(), A, ['ABC-1']).ledger;
    l = setHolderError(l, 'wq-1', { text: ERROR, retryAt: 9_000, at: 1_500 });
    expect(l.entries[0].holderError?.text).toBe(ERROR);
    expect(JSON.stringify(queueViews(l))).not.toContain('Request rejected');
    l = releaseByHost(l, [{ id: 'wq-1', reason: 'holder-idle', detail: ERROR }], 2_000).ledger;
    expect(l.records[0].progress).toBeUndefined();
    expect(l.records[0].detail).toBe(ERROR);
    expect(JSON.stringify(queueViews(l))).not.toContain('Request rejected');
    expect(JSON.stringify(endEntry(l, { id: 'wq-1', end: 'done', actor: A }, 3_000).result)).not.toContain(
      'Request rejected',
    );
  });
});

describe('the model error a run stopped on — kept by the ledger for the lane thread', () => {
  it('endEntry with a detail on a live entry: ok, the record keeps it, and no public view of it shows it', () => {
    let l = enter(emptyLedger(), A, ['ABC-1']).ledger;
    expect(l.entries[0].state).toBe('running');
    const ended = endEntry(
      l,
      { id: 'wq-1', end: 'released', actor: 'admin', reason: 'admin:UADMIN', detail: ERROR },
      2_000,
    );
    expect(ended.result.ok).toBe(true);
    l = ended.ledger;
    // The internal record (the host's ⏹ line and the lane thread read it).
    expect(l.records.slice(-1)[0]).toMatchObject({ id: 'wq-1', end: 'released', detail: ERROR });
    if (ended.result.ok) expect(ended.result.ended.detail).toBe(ERROR);
    // Public: the lane views, and the record an ALREADY_ENDED answer hands back.
    if (ended.result.ok) expect(publicRecord(ended.result.ended).detail).toBeUndefined();
    expect(JSON.stringify(queueViews(l))).not.toContain('Request rejected');
    const again = endEntry(l, { id: 'wq-1', end: 'done', actor: A }, 3_000).result;
    expect(again.ok).toBe(false);
    expect(JSON.stringify(again)).not.toContain('Request rejected');
  });

  it('a host release keeps the error on the record (trimmed, cut to 500); without one the record is as before', () => {
    let l = enter(emptyLedger(), A, ['ABC-1']).ledger;
    l = enter(l, B, ['ABC-2']).ledger;
    l = enter(l, C, ['ABC-3'], 'qa-other').ledger;
    const { ledger } = releaseByHost(
      l,
      [
        { id: 'wq-1', reason: 'holder-idle', detail: `  ${ERROR}\n` },
        { id: 'wq-2', reason: 'holder-idle' },
        { id: 'wq-3', reason: 'holder-stuck', detail: 'x'.repeat(600) },
      ],
      9_000,
    );
    expect(ledger.records.map((r) => r.detail)).toEqual([ERROR, undefined, 'x'.repeat(500)]);
    // No error: the very record the release always wrote — no `detail` key at all.
    expect(ledger.records[1]).toEqual({
      id: 'wq-2',
      queue: 'qa-dev2',
      keys: ['ABC-2'],
      holder: B,
      enteredAt: 1_000,
      startedAt: 9_000,
      endedAt: 9_000,
      end: 'released',
      reason: 'holder-idle',
    });
  });

  it('an empty or non-string detail is not written', () => {
    const l = enter(emptyLedger(), A, ['ABC-1']).ledger;
    for (const detail of ['', '   ', 42, null, { text: ERROR }]) {
      const { result } = endEntry(
        l,
        { id: 'wq-1', end: 'released', actor: 'host', reason: 'holder-idle', detail: detail as string },
        2_000,
      );
      if (!result.ok) throw new Error(result.code);
      expect('detail' in result.ended).toBe(false);
    }
  });

  it('setHolderError stamps a running entry; the same error again (only `at` differs) is the identical ledger', () => {
    const l = enter(emptyLedger(), A, ['ABC-1']).ledger;
    const stamped = setHolderError(l, 'wq-1', { text: ERROR, retryAt: 50_000, attempt: 2, maxAttempts: 3, at: 2_000 });
    expect(stamped).not.toBe(l);
    expect(stamped.entries[0].holderError).toEqual({
      text: ERROR,
      retryAt: 50_000,
      attempt: 2,
      maxAttempts: 3,
      at: 2_000,
    });
    expect(
      setHolderError(stamped, 'wq-1', { text: ERROR, retryAt: 50_000, attempt: 2, maxAttempts: 3, at: 9_000 }),
    ).toBe(stamped);
    const next = setHolderError(stamped, 'wq-1', {
      text: ERROR,
      retryAt: 90_000,
      attempt: 3,
      maxAttempts: 3,
      at: 9_000,
    });
    expect(next).not.toBe(stamped);
    expect(next.entries[0].holderError).toMatchObject({ retryAt: 90_000, attempt: 3, at: 9_000 });
  });

  it('setHolderError clears the stamp (the key goes); nothing to clear, a waiting or an unknown entry is the same ledger', () => {
    let l = enter(emptyLedger(), A, ['ABC-1']).ledger;
    l = enter(l, B, ['ABC-2']).ledger;
    expect(setHolderError(l, 'wq-1', undefined)).toBe(l);
    expect(setHolderError(l, 'wq-2', { text: ERROR, at: 1 })).toBe(l);
    expect(setHolderError(l, 'wq-9', { text: ERROR, at: 1 })).toBe(l);
    const stamped = setHolderError(l, 'wq-1', { text: ERROR, at: 1 });
    const cleared = setHolderError(stamped, 'wq-1', undefined);
    expect('holderError' in cleared.entries[0]).toBe(false);
    expect(cleared.entries[0]).toEqual(l.entries[0]);
    expect(setHolderError(stamped, 'wq-1', { text: '  ', at: 2 }).entries[0].holderError).toBeUndefined();
  });

  it('setHolderError keeps only finite numbers and a text cut to 500', () => {
    const l = enter(emptyLedger(), A, ['ABC-1']).ledger;
    const stamped = setHolderError(l, 'wq-1', {
      text: 'y'.repeat(700),
      retryAt: Number.NaN,
      attempt: Number.POSITIVE_INFINITY,
      at: 5,
    });
    expect(stamped.entries[0].holderError).toEqual({ text: 'y'.repeat(500), at: 5 });
  });

  it('a stored ledger without detail or holderError (written before they existed) reads; odd ones never make it unreadable', () => {
    let l = enter(emptyLedger(), A, ['ABC-1']).ledger;
    l = endEntry(l, { id: 'wq-1', end: 'done', actor: A }, 2_000).ledger;
    l = enter(l, B, ['ABC-2']).ledger;
    const old = JSON.parse(JSON.stringify(l));
    expect(JSON.stringify(old)).not.toMatch(/detail|holderError/);
    expect(parseWorkQueueLedger(old)).toEqual(l);
    const odd = JSON.parse(JSON.stringify(l));
    odd.records[0].detail = { not: 'text' };
    odd.entries[0].holderError = 'not an object';
    expect(() => parseWorkQueueLedger(odd)).not.toThrow();
    // A running entry with an odd stamp gets a proper one (or none) on the next sweep.
    const fixed = setHolderError(parseWorkQueueLedger(odd), 'wq-2', undefined);
    expect('holderError' in fixed.entries[0]).toBe(false);
  });
});
