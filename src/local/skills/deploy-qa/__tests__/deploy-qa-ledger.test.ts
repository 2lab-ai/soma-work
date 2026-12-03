import { spawn, spawnSync } from 'node:child_process';
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * The deploy-qa ledger (scripts/ledger.mjs): one entry per (environment, issue key, merge set), so an issue a run
 * could not finish is never dropped — it stays open until a run passes or fails it, or a person closes it, and every
 * final post lists it (automatic QA queued, or manual QA with what is needed).
 */

const LEDGER = resolve(__dirname, '..', 'scripts', 'ledger.mjs');

interface Entry {
  key: string;
  mergeSet: string[];
  status: string;
  outcome: string | null;
  reason: string;
  needs: string;
  attempts: number;
  deployState: string;
  firstSeen: { run: string; head: string; at: string };
  lastSeen: { run: string; head: string; at: string };
}
interface Ledger {
  version: number;
  envs: Record<string, { lastIngestedHead: string; entries: Entry[] }>;
}
interface Listed {
  key: string;
  mergeSet: string[];
  reason: string;
  needs: string;
  attempts: number;
}
interface Mod {
  emptyLedger: () => Ledger;
  ingest: (
    l: Ledger,
    o: { env: string; run: string; head: string; state: string; keys: { key: string; mergeShas: string[] }[] },
    now: string,
  ) => { ledger: Ledger; result: Record<string, unknown> };
  record: (
    l: Ledger,
    o: { env: string; key: string; mergeSet: string[]; outcome: string; reason: string; needs?: string; run?: string },
    now: string,
  ) => { ledger: Ledger; result: Record<string, unknown> };
  targets: (l: Ledger, env: string, limit?: number) => { run: Listed[]; next: Listed[] };
  manual: (l: Ledger, env: string) => { manual: Listed[] };
  check: (
    l: Ledger,
    env: string,
    source: (string | { key: string; mergeShas: string[] })[],
    post: string[],
  ) => {
    ok: boolean;
    missingFromLedger: string[];
    missingMergeSets: { key: string; mergeSet: string[] }[];
    openNotInPost: string[];
    postNotOpen: string[];
    line: string;
  };
}

let L: Mod;
let dir: string;
beforeAll(async () => {
  L = (await import(pathToFileURL(LEDGER).href)) as Mod;
  dir = mkdtempSync(join(tmpdir(), 'deploy-qa-ledger-'));
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

const A = 'acme/app:aaaaaaa1';
const B = 'acme/app:bbbbbbb2';
const C = 'acme/api:ccccccc3';
const T0 = '2026-01-01T00:00:00.000Z';
const T1 = '2026-01-02T00:00:00.000Z';
const T2 = '2026-01-03T00:00:00.000Z';

const keys = (list: [string, string[]][]) => list.map(([key, mergeShas]) => ({ key, mergeShas }));
const ingestAt = (l: Ledger, list: [string, string[]][], state = 'complete', run = 'r1', now = T0) =>
  L.ingest(l, { env: 'staging', run, head: 'abc1234', state, keys: keys(list) }, now).ledger;
const recordAt = (l: Ledger, key: string, mergeSet: string[], outcome: string, extra: Record<string, string> = {}) =>
  L.record(l, { env: 'staging', key, mergeSet, outcome, reason: `${outcome} reason`, ...extra }, T1).ledger;
const runKeys = (l: Ledger, limit?: number) => L.targets(l, 'staging', limit).run.map((e) => e.key);
const nextKeys = (l: Ledger, limit?: number) => L.targets(l, 'staging', limit).next.map((e) => e.key);
const manualKeys = (l: Ledger) => L.manual(l, 'staging').manual.map((e) => e.key);

function cli(args: string[]) {
  return spawnSync(process.execPath, [LEDGER, ...args], { encoding: 'utf8' });
}
const fresh = () => join(mkdtempSync(join(dir, 'l-')), 'ledger.json');

describe('ledger ingest', () => {
  it('is idempotent for the same key and merge set, and sorts the merge set', () => {
    const once = ingestAt(L.emptyLedger(), [['PROJ-1', [B, A]]]);
    const twice = L.ingest(
      once,
      { env: 'staging', run: 'r1', head: 'abc1234', state: 'complete', keys: keys([['PROJ-1', [A, B, A]]]) },
      T1,
    );
    expect(twice.ledger).toEqual(once);
    expect(twice.result.added).toEqual([]);
    expect(once.envs.staging.entries).toHaveLength(1);
    expect(once.envs.staging.entries[0].mergeSet).toEqual([A, B]);
    expect(once.envs.staging.entries[0]).toMatchObject({ status: 'open', attempts: 0, outcome: null });
  });

  it('records lastIngestedHead per environment', () => {
    const l = L.ingest(
      L.emptyLedger(),
      { env: 'staging', run: 'r1', head: 'def5678', state: 'complete', keys: [] },
      T0,
    );
    expect(l.ledger.envs.staging.lastIngestedHead).toBe('def5678');
    const other = L.ingest(l.ledger, { env: 'qa-two', run: 'r2', head: 'abc1234', state: 'complete', keys: [] }, T1);
    expect(other.ledger.envs.staging.lastIngestedHead).toBe('def5678');
    expect(other.ledger.envs['qa-two'].lastIngestedHead).toBe('abc1234');
  });

  it('a key with a different merge set gets a new entry; the old one keeps its outcome', () => {
    let l = ingestAt(L.emptyLedger(), [['PROJ-1', [A]]]);
    l = recordAt(l, 'PROJ-1', [A], 'pass');
    l = ingestAt(l, [['PROJ-1', [A, B]]], 'complete', 'r2', T2);
    const entries = l.envs.staging.entries;
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({ mergeSet: [A], status: 'closed', outcome: 'pass' });
    expect(entries[1]).toMatchObject({ mergeSet: [A, B], status: 'open', attempts: 0 });
    expect(runKeys(l)).toEqual(['PROJ-1']);
  });

  it('a complete ingest whose merge set contains an older open entry supersedes it, so one key is never listed twice', () => {
    let l = ingestAt(L.emptyLedger(), [['PROJ-1', [A]]]);
    l = recordAt(l, 'PROJ-1', [A], 'partial', { needs: 'a second account' });
    expect(manualKeys(l)).toEqual(['PROJ-1']);
    l = ingestAt(l, [['PROJ-1', [A, B]]], 'complete', 'r2', T2);
    expect(l.envs.staging.entries[0]).toMatchObject({ status: 'superseded', outcome: 'partial' });
    expect(manualKeys(l)).toEqual([]);
    expect(runKeys(l)).toEqual(['PROJ-1']);
  });

  it('a merge set promoted to complete later supersedes the older open entry it contains, and takes its place', () => {
    let l = ingestAt(L.emptyLedger(), [['PROJ-2', [C]]]);
    l = ingestAt(l, [['PROJ-1', [A]]], 'complete', 'r1', T0);
    l = recordAt(l, 'PROJ-1', [A], 'partial', { needs: 'test data' });
    l = ingestAt(l, [['PROJ-1', [A, B]]], 'incomplete', 'r2', T1);
    expect(l.envs.staging.entries.map((e) => e.status)).toEqual(['open', 'open', 'open']);
    l = ingestAt(l, [['PROJ-1', [A, B]]], 'complete', 'r3', T2);
    expect(l.envs.staging.entries.map((e) => e.status)).toEqual(['open', 'superseded', 'open']);
    expect(l.envs.staging.entries[1]).toMatchObject({ outcome: 'partial', supersededBy: [A, B] });
    expect(manualKeys(l)).toEqual([]);
    expect(runKeys(l)).toEqual(['PROJ-2', 'PROJ-1']);
    expect(L.targets(l, 'staging').run[1].mergeSet).toEqual([A, B]);
  });

  it('a merge set that does not contain the older one leaves both open', () => {
    let l = ingestAt(L.emptyLedger(), [['PROJ-1', [A]]]);
    l = recordAt(l, 'PROJ-1', [A], 'blocked');
    l = ingestAt(l, [['PROJ-1', [C]]], 'complete', 'r2', T2);
    expect(l.envs.staging.entries.map((e) => e.status)).toEqual(['open', 'open']);
    expect(manualKeys(l)).toEqual(['PROJ-1']);
    expect(runKeys(l)).toEqual(['PROJ-1']);
  });

  it('an incomplete or rolled-back ingest never supersedes an actionable entry', () => {
    let l = ingestAt(L.emptyLedger(), [['PROJ-1', [A]]]);
    l = recordAt(l, 'PROJ-1', [A], 'partial', { needs: 'test data' });
    for (const state of ['incomplete', 'rolled-back']) {
      const m = ingestAt(l, [['PROJ-1', [A, B]]], state, 'r2', T2);
      expect(m.envs.staging.entries.map((e) => e.status)).toEqual(['open', 'open']);
      expect(L.manual(m, 'staging').manual.map((e) => e.reason)).toEqual([
        'partial reason',
        state === 'incomplete' ? 'deploy not complete' : 'rolled back',
      ]);
    }
  });

  it('incomplete and rolled-back keys are open, never automatic targets, and on the manual list', () => {
    let l = ingestAt(L.emptyLedger(), [['PROJ-1', [A]]], 'incomplete');
    l = ingestAt(l, [['PROJ-2', [B]]], 'rolled-back', 'r2', T1);
    expect(l.envs.staging.entries.map((e) => e.status)).toEqual(['open', 'open']);
    expect(runKeys(l)).toEqual([]);
    expect(nextKeys(l)).toEqual([]);
    expect(L.manual(l, 'staging').manual.map((e) => [e.key, e.reason])).toEqual([
      ['PROJ-1', 'deploy not complete'],
      ['PROJ-2', 'rolled back'],
    ]);
  });

  it('a later complete ingest of the same merge set makes it a target; a rolled-back one takes it back', () => {
    let l = ingestAt(L.emptyLedger(), [['PROJ-1', [A]]], 'incomplete');
    l = ingestAt(l, [['PROJ-1', [A]]], 'complete', 'r2', T1);
    expect(l.envs.staging.entries).toHaveLength(1);
    expect(runKeys(l)).toEqual(['PROJ-1']);
    l = ingestAt(l, [['PROJ-1', [A]]], 'rolled-back', 'r3', T2);
    expect(runKeys(l)).toEqual([]);
    expect(L.manual(l, 'staging').manual[0].reason).toBe('rolled back');
  });

  it('a closed entry stays closed whatever a later ingest of the same merge set says', () => {
    let l = ingestAt(L.emptyLedger(), [['PROJ-1', [A]]]);
    l = recordAt(l, 'PROJ-1', [A], 'pass');
    l = ingestAt(l, [['PROJ-1', [A]]], 'rolled-back', 'r2', T2);
    expect(l.envs.staging.entries[0]).toMatchObject({ status: 'closed', outcome: 'pass' });
    expect(manualKeys(l)).toEqual([]);
  });
});

describe('ledger record', () => {
  it('pass, fail, report-only and human-done close the entry', () => {
    for (const outcome of ['pass', 'fail', 'report-only', 'human-done']) {
      const l = recordAt(ingestAt(L.emptyLedger(), [['PROJ-1', [A]]]), 'PROJ-1', [A], outcome);
      expect(l.envs.staging.entries[0]).toMatchObject({ status: 'closed', outcome, attempts: 0 });
      expect(runKeys(l)).toEqual([]);
      expect(manualKeys(l)).toEqual([]);
    }
  });

  it('partial, blocked and not-run stay open with one more attempt, and move to the manual list', () => {
    for (const outcome of ['partial', 'blocked', 'not-run']) {
      const l = recordAt(ingestAt(L.emptyLedger(), [['PROJ-1', [A]]]), 'PROJ-1', [A], outcome, {
        needs: 'write permission',
        run: 'r1',
      });
      expect(l.envs.staging.entries[0]).toMatchObject({
        status: 'open',
        outcome,
        attempts: 1,
        needs: 'write permission',
      });
      expect(runKeys(l)).toEqual([]);
      expect(L.manual(l, 'staging').manual).toMatchObject([
        { key: 'PROJ-1', reason: `${outcome} reason`, needs: 'write permission', attempts: 1, mergeSet: [A] },
      ]);
    }
  });

  it('the same run recording the same outcome again counts one attempt', () => {
    let l = ingestAt(L.emptyLedger(), [['PROJ-1', [A]]]);
    l = recordAt(l, 'PROJ-1', [A], 'partial', { run: 'r1' });
    l = recordAt(l, 'PROJ-1', [A], 'partial', { run: 'r1' });
    expect(l.envs.staging.entries[0].attempts).toBe(1);
    l = recordAt(l, 'PROJ-1', [A], 'partial', { run: 'r2' });
    expect(l.envs.staging.entries[0].attempts).toBe(2);
  });

  it('refuses to reopen a closed entry and to record an entry the ledger does not have', () => {
    const l = recordAt(ingestAt(L.emptyLedger(), [['PROJ-1', [A]]]), 'PROJ-1', [A], 'pass');
    expect(() => recordAt(l, 'PROJ-1', [A], 'partial')).toThrow(/closed/);
    expect(() => recordAt(l, 'PROJ-1', [B], 'pass')).toThrow(/no ledger entry/);
    expect(() => recordAt(l, 'PROJ-9', [A], 'pass')).toThrow(/no ledger entry/);
  });
});

describe('ledger targets and manual', () => {
  const backlog = () => {
    let l = ingestAt(L.emptyLedger(), [
      ['PROJ-1', [A]],
      ['PROJ-2', [B]],
    ]);
    l = ingestAt(l, [['PROJ-3', [C]]], 'complete', 'r2', T1);
    l = ingestAt(l, [['PROJ-4', ['acme/app:ddddddd4']]], 'incomplete', 'r3', T2);
    return l;
  };

  it('lists never-attempted entries of complete deploys, oldest first, split by the limit', () => {
    const l = backlog();
    expect(runKeys(l)).toEqual(['PROJ-1', 'PROJ-2', 'PROJ-3']);
    expect(runKeys(l, 2)).toEqual(['PROJ-1', 'PROJ-2']);
    expect(nextKeys(l, 2)).toEqual(['PROJ-3']);
    expect(nextKeys(l)).toEqual([]);
  });

  it('an earlier deploy key never auto-attempted is still a target of a later run', () => {
    const l = ingestAt(backlog(), [['PROJ-5', ['acme/app:eeeeeee5']]], 'complete', 'r4', T2);
    expect(runKeys(l, 2)).toEqual(['PROJ-1', 'PROJ-2']);
    expect(nextKeys(l, 2)).toEqual(['PROJ-3', 'PROJ-5']);
  });

  it('a superseding entry keeps the queue place of the entry it replaces', () => {
    let l = backlog();
    l = ingestAt(l, [['PROJ-1', [A, 'acme/app:fffffff6']]], 'complete', 'r4', T2);
    expect(runKeys(l)).toEqual(['PROJ-1', 'PROJ-2', 'PROJ-3']);
  });

  it('manual = every open entry that is not a target, with what a person needs', () => {
    let l = backlog();
    l = recordAt(l, 'PROJ-2', [B], 'blocked', { needs: 'an admin account', run: 'r5' });
    l = recordAt(l, 'PROJ-3', [C], 'pass');
    const m = L.manual(l, 'staging').manual;
    expect(m.map((e) => e.key)).toEqual(['PROJ-2', 'PROJ-4']);
    expect(m[0]).toMatchObject({
      reason: 'blocked reason',
      needs: 'an admin account',
      attempts: 1,
      mergeSet: [B],
      firstSeen: { run: 'r1', at: T0 },
      lastSeen: { run: 'r1', at: T0 },
    });
    expect(m[1]).toMatchObject({ reason: 'deploy not complete', attempts: 0 });
    const t = L.targets(l, 'staging');
    const open = new Set([...t.run, ...t.next, ...m].map((e) => e.key));
    expect([...open].sort()).toEqual(['PROJ-1', 'PROJ-2', 'PROJ-4']);
  });

  it('an unknown environment has no targets and no manual list', () => {
    expect(L.targets(backlog(), 'other')).toEqual({ env: 'other', limit: null, run: [], next: [] });
    expect(L.manual(backlog(), 'other').manual).toEqual([]);
  });
});

describe('ledger check', () => {
  const state = () => {
    let l = ingestAt(L.emptyLedger(), [
      ['PROJ-1', [A]],
      ['PROJ-2', [B]],
    ]);
    l = recordAt(l, 'PROJ-1', [A], 'pass');
    return l;
  };

  it('passes when every source key has an entry and the post lists exactly the open keys', () => {
    const r = L.check(state(), 'staging', ['PROJ-1', 'PROJ-2'], ['PROJ-2']);
    expect(r.ok).toBe(true);
    expect(r.line).toBe('ledger check: source 2 · ledger open 1 · post 1 · differences 0');
  });

  it('fails on a source key the ledger does not have', () => {
    const r = L.check(state(), 'staging', ['PROJ-1', 'PROJ-2', 'PROJ-3'], ['PROJ-2']);
    expect(r.ok).toBe(false);
    expect(r.missingFromLedger).toEqual(['PROJ-3']);
  });

  it('fails on a post that omits an open key, or lists a key that is not open', () => {
    const omits = L.check(state(), 'staging', ['PROJ-1', 'PROJ-2'], []);
    expect(omits.ok).toBe(false);
    expect(omits.openNotInPost).toEqual(['PROJ-2']);
    const extra = L.check(state(), 'staging', ['PROJ-1', 'PROJ-2'], ['PROJ-1', 'PROJ-2']);
    expect(extra.ok).toBe(false);
    expect(extra.postNotOpen).toEqual(['PROJ-1']);
    expect(extra.line).toBe('ledger check: source 2 · ledger open 1 · post 2 · differences 1');
  });
});

describe('ledger CLI', () => {
  const ingestArgs = (f: string, list: [string, string[]][], state = 'complete', run = 'r1') => [
    'ingest',
    '--ledger',
    f,
    '--env',
    'staging',
    '--run',
    run,
    '--head',
    'abc1234',
    '--state',
    state,
    '--keys',
    JSON.stringify(keys(list)),
  ];

  it('ingest, record, targets, manual and check each print one JSON line and exit 0', () => {
    const f = fresh();
    const a = cli(
      ingestArgs(f, [
        ['PROJ-1', [A]],
        ['PROJ-2', [B]],
      ]),
    );
    expect(a.status).toBe(0);
    expect(JSON.parse(a.stdout)).toMatchObject({ env: 'staging', lastIngestedHead: 'abc1234' });
    const r = cli([
      'record',
      '--ledger',
      f,
      '--env',
      'staging',
      '--key',
      'PROJ-1',
      '--merge-set',
      JSON.stringify([A]),
      '--outcome',
      'blocked',
      '--reason',
      'no-transition',
      '--needs',
      'move the issue to QA by hand',
      '--run',
      'r1',
    ]);
    expect(r.status).toBe(0);
    expect(JSON.parse(r.stdout)).toMatchObject({ key: 'PROJ-1', status: 'open', attempts: 1 });
    const t = cli(['targets', '--ledger', f, '--env', 'staging', '--limit', '1']);
    expect(t.status).toBe(0);
    expect(JSON.parse(t.stdout).run.map((e: Listed) => e.key)).toEqual(['PROJ-2']);
    const m = cli(['manual', '--ledger', f, '--env', 'staging']);
    expect(JSON.parse(m.stdout).manual).toMatchObject([{ key: 'PROJ-1', needs: 'move the issue to QA by hand' }]);
    const ok = cli([
      'check',
      '--ledger',
      f,
      '--env',
      'staging',
      '--source',
      '["PROJ-1","PROJ-2"]',
      '--post',
      '["PROJ-1","PROJ-2"]',
    ]);
    expect(ok.status).toBe(0);
    expect(JSON.parse(ok.stdout).ok).toBe(true);
  });

  it('check exits 1 and prints the differences', () => {
    const f = fresh();
    cli(ingestArgs(f, [['PROJ-1', [A]]]));
    const r = cli(['check', '--ledger', f, '--env', 'staging', '--source', '["PROJ-1","PROJ-7"]', '--post', '[]']);
    expect(r.status).toBe(1);
    expect(JSON.parse(r.stdout)).toMatchObject({ ok: false, missingFromLedger: ['PROJ-7'], openNotInPost: ['PROJ-1'] });
  });

  it('check exits 1 on a source key the ledger does not have, the post being right', () => {
    const f = fresh();
    cli(ingestArgs(f, [['PROJ-1', [A]]]));
    const r = cli([
      'check',
      '--ledger',
      f,
      '--env',
      'staging',
      '--source',
      '["PROJ-1","PROJ-7"]',
      '--post',
      '["PROJ-1"]',
    ]);
    expect(r.status).toBe(1);
    expect(JSON.parse(r.stdout)).toMatchObject({ ok: false, missingFromLedger: ['PROJ-7'], openNotInPost: [] });
  });

  it('check exits 1 on a post that omits an open key, the source being right', () => {
    const f = fresh();
    cli(
      ingestArgs(f, [
        ['PROJ-1', [A]],
        ['PROJ-2', [B]],
      ]),
    );
    const r = cli([
      'check',
      '--ledger',
      f,
      '--env',
      'staging',
      '--source',
      '["PROJ-1","PROJ-2"]',
      '--post',
      '["PROJ-1"]',
    ]);
    expect(r.status).toBe(1);
    expect(JSON.parse(r.stdout)).toMatchObject({ ok: false, missingFromLedger: [], openNotInPost: ['PROJ-2'] });
  });

  it('a missing ledger file reads as empty; read commands write nothing', () => {
    const f = fresh();
    const t = cli(['targets', '--ledger', f, '--env', 'staging']);
    expect(t.status).toBe(0);
    expect(JSON.parse(t.stdout)).toEqual({ env: 'staging', limit: null, run: [], next: [] });
    expect(existsSync(f)).toBe(false);
  });

  it('bad input exits 2 with a message and leaves the ledger as it was', () => {
    const f = fresh();
    cli(ingestArgs(f, [['PROJ-1', [A]]]));
    const before = readFileSync(f, 'utf8');
    const bad: string[][] = [
      [],
      ['frobnicate', '--ledger', f],
      ['targets', '--ledger', f],
      ['targets', '--ledger', f, '--env', 'staging', '--limit', '0'],
      ['targets', '--ledger', f, '--env', 'staging', '--bogus', 'x'],
      ingestArgs(f, [['PROJ-1', [A]]], 'deployed'),
      ingestArgs(f, [['PROJ-1', ['not a merge sha']]]),
      ingestArgs(f, [['PROJ-1', []]]),
      ingestArgs(f, [
        ['PROJ-1', [A]],
        ['PROJ-1', [B]],
      ]),
      [
        'ingest',
        '--ledger',
        f,
        '--env',
        'staging',
        '--run',
        'r',
        '--head',
        'abc1234',
        '--state',
        'complete',
        '--keys',
        '{',
      ],
      [
        'record',
        '--ledger',
        f,
        '--env',
        'staging',
        '--key',
        'PROJ-1',
        '--merge-set',
        JSON.stringify([A]),
        '--outcome',
        'great',
        '--reason',
        'x',
      ],
      [
        'record',
        '--ledger',
        f,
        '--env',
        'staging',
        '--key',
        'PROJ-9',
        '--merge-set',
        JSON.stringify([A]),
        '--outcome',
        'pass',
        '--reason',
        'x',
      ],
      ['check', '--ledger', f, '--env', 'staging', '--source', '"PROJ-1"', '--post', '[]'],
    ];
    for (const args of bad) {
      const r = cli(args);
      expect(r.status, args.join(' ')).toBe(2);
      expect(r.stderr, args.join(' ')).toMatch(/^ledger: /);
      expect(r.stdout, args.join(' ')).toBe('');
    }
    expect(readFileSync(f, 'utf8')).toBe(before);
  });

  it('writes atomically: a new file renamed into place, the previous generation kept as .bak, no temp left', () => {
    const f = fresh();
    cli(ingestArgs(f, [['PROJ-1', [A]]]));
    const first = readFileSync(f, 'utf8');
    // A hard link to the old file keeps the old bytes only if the write replaced the file instead of rewriting it.
    const held = `${f}.held`;
    linkSync(f, held);
    const inode = statSync(f).ino;
    expect(cli(ingestArgs(f, [['PROJ-2', [B]]], 'complete', 'r2')).status).toBe(0);
    expect(readFileSync(held, 'utf8')).toBe(first);
    expect(statSync(f).ino).not.toBe(inode);
    expect(readFileSync(`${f}.bak`, 'utf8')).toBe(first);
    expect((JSON.parse(readFileSync(f, 'utf8')) as Ledger).envs.staging.entries.map((e) => e.key)).toEqual([
      'PROJ-1',
      'PROJ-2',
    ]);
    const left = readdirSync(join(f, '..')).filter((n) => n.endsWith('.tmp'));
    expect(left).toEqual([]);
  });

  it('falls back to the .bak generation when the live file is torn, and refuses when both are unreadable', () => {
    const f = fresh();
    cli(ingestArgs(f, [['PROJ-1', [A]]]));
    cli(ingestArgs(f, [['PROJ-2', [B]]], 'complete', 'r2'));
    writeFileSync(f, '{"version": 1, "envs": {');
    const t = cli(['targets', '--ledger', f, '--env', 'staging']);
    expect(t.status).toBe(0);
    expect(JSON.parse(t.stdout).run.map((e: Listed) => e.key)).toEqual(['PROJ-1']);
    expect(t.stderr).toMatch(/\.bak/);
    writeFileSync(`${f}.bak`, 'nope');
    const r = cli(['targets', '--ledger', f, '--env', 'staging']);
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/^ledger: /);
  });
});

/**
 * Review of PR #1601. (1) A `record` that read the ledger before a concurrent `ingest` saved could save its older
 * snapshot over the ingest, erasing a new merge set, and a key-only `check` still passed because an older entry of the
 * same key existed. The CLI now serializes every read-modify-write under a lock next to the ledger, and `check` takes
 * source items with their merge shas. (2) An environment named like an inherited property (`constructor`,
 * `__proto__`) resolved to Object's own members and crashed the script.
 */
describe('ledger: a lost update is caught, and the CLI cannot lose one', () => {
  const K1 = 'acme/app:1111111a';
  const K2 = 'acme/app:2222222b';
  const N1 = 'acme/app:3333333c';

  it('the review scenario: a record saved after a concurrent ingest erases the new merge set — check says so', () => {
    let base = ingestAt(L.emptyLedger(), [
      ['K-1', [K1]],
      ['L-1', [N1]],
    ]);
    base = recordAt(base, 'K-1', [K1], 'pass');
    // Both read the same snapshot; the ingest saves first, the record saves its older snapshot last.
    const ingested = L.ingest(
      base,
      { env: 'staging', run: 'r2', head: 'abc1234', state: 'complete', keys: keys([['K-1', [K1, K2]]]) },
      T2,
    ).ledger;
    const recorded = L.record(
      base,
      { env: 'staging', key: 'L-1', mergeSet: [N1], outcome: 'partial', reason: 'x' },
      T2,
    ).ledger;
    expect(ingested.envs.staging.entries).toHaveLength(3);
    const saved = recorded;
    expect(saved.envs.staging.entries.map((e) => e.mergeSet)).toEqual([[K1], [N1]]);
    // Key-only reconciliation (the old behaviour) cannot see it: the closed K-1 entry has the key.
    expect(L.check(saved, 'staging', ['K-1'], ['L-1']).ok).toBe(true);
    // Merge-set reconciliation does.
    const r = L.check(saved, 'staging', [{ key: 'K-1', mergeShas: [K2, K1] }], ['L-1']);
    expect(r.ok).toBe(false);
    expect(r.missingFromLedger).toEqual(['K-1']);
    expect(r.missingMergeSets).toEqual([{ key: 'K-1', mergeSet: [K1, K2] }]);
    expect(r.line).toBe('ledger check: source 1 · ledger open 1 · post 1 · differences 1');
    // The save that keeps the ingest passes the same check.
    const merged = L.record(
      ingested,
      { env: 'staging', key: 'L-1', mergeSet: [N1], outcome: 'partial', reason: 'x' },
      T2,
    ).ledger;
    expect(L.check(merged, 'staging', [{ key: 'K-1', mergeShas: [K1, K2] }], ['K-1', 'L-1']).ok).toBe(true);
  });

  it('a source merge set is satisfied by an entry of its key whose merge set contains it, in any state', () => {
    let l = ingestAt(L.emptyLedger(), [['K-1', [K1, K2]]]);
    l = recordAt(l, 'K-1', [K1, K2], 'pass');
    expect(L.check(l, 'staging', [{ key: 'K-1', mergeShas: [K1] }], []).ok).toBe(true);
    expect(L.check(l, 'staging', [{ key: 'K-1', mergeShas: [K1, K2] }], []).ok).toBe(true);
    expect(L.check(l, 'staging', [{ key: 'K-1', mergeShas: [N1] }], []).missingMergeSets).toEqual([
      { key: 'K-1', mergeSet: [N1] },
    ]);
    // Plain keys and merge-set items mix; the count is of distinct items.
    expect(L.check(l, 'staging', ['K-1', { key: 'K-1', mergeShas: [K1] }], []).line).toContain('source 2');
  });

  it('refuses a source item that is neither a key nor {key, mergeShas}', () => {
    const l = ingestAt(L.emptyLedger(), [['K-1', [K1]]]);
    for (const bad of [[{ key: 'K-1' }], [{ key: 'K-1', mergeShas: [] }], [{ key: 'K-1', mergeShas: ['x'] }], [7]]) {
      expect(() => L.check(l, 'staging', bad as never, [])).toThrow(/--source/);
    }
  });

  const run = (args: string[], env: Record<string, string> = {}) =>
    new Promise<{ status: number | null; stdout: string; stderr: string }>((done) => {
      const p = spawn(process.execPath, [LEDGER, ...args], { env: { ...process.env, ...env } });
      let stdout = '';
      let stderr = '';
      p.stdout.on('data', (d) => {
        stdout += d;
      });
      p.stderr.on('data', (d) => {
        stderr += d;
      });
      p.on('close', (status) => done({ status, stdout, stderr }));
    });
  const ingestCli = (f: string, key: string, sha: string, run = 'r1') => [
    'ingest',
    '--ledger',
    f,
    '--env',
    'staging',
    '--run',
    run,
    '--head',
    'abc1234',
    '--state',
    'complete',
    '--keys',
    JSON.stringify(keys([[key, [sha]]])),
  ];
  const keysIn = (f: string) =>
    (JSON.parse(readFileSync(f, 'utf8')) as Ledger).envs.staging.entries.map((e) => e.key).sort();
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

  it('a writer waits while the lock is held, then lands', { timeout: 20_000 }, async () => {
    const f = fresh();
    mkdirSync(`${f}.lock`);
    const p = run(ingestCli(f, 'K-1', K1));
    await wait(700);
    expect(existsSync(f)).toBe(false);
    rmSync(`${f}.lock`, { recursive: true });
    const r = await p;
    expect(r.status, r.stderr).toBe(0);
    expect(keysIn(f)).toEqual(['K-1']);
    expect(existsSync(`${f}.lock`)).toBe(false);
  });

  it('two writers at once both land: the second waits for the first to save', { timeout: 20_000 }, async () => {
    const f = fresh();
    // The first holds its read-modify-write open for 1.5 s; the second starts inside that window.
    const first = run(ingestCli(f, 'K-1', K1, 'r1'), { DEPLOY_QA_LEDGER_HOLD_MS: '1500' });
    await wait(400);
    const second = run(ingestCli(f, 'L-1', N1, 'r2'));
    const [a, b] = await Promise.all([first, second]);
    expect(a.status, a.stderr).toBe(0);
    expect(b.status, b.stderr).toBe(0);
    expect(keysIn(f)).toEqual(['K-1', 'L-1']);
    expect(existsSync(`${f}.lock`)).toBe(false);
  });

  // Re-review of PR #1601: taking over a stale lock is not atomic — two writers that both saw it stale can each remove
  // the other's fresh lock and write from the same generation. A lock is therefore never taken over automatically.
  it('an abandoned lock (older than a minute) is never taken over: exit 3 naming it, the ledger unchanged', {
    timeout: 20_000,
  }, async () => {
    const f = fresh();
    cli(ingestCli(f, 'K-1', K1));
    const before = readFileSync(f, 'utf8');
    const lock = `${f}.lock`;
    mkdirSync(lock);
    writeFileSync(join(lock, 'owner'), 'pid 4242 since 2026-01-01T00:00:00.000Z token abcd1234');
    const old = (Date.now() - 120_000) / 1000;
    utimesSync(lock, old, old);
    const r = await run(ingestCli(f, 'L-1', N1, 'r2'), { DEPLOY_QA_LEDGER_LOCK_WAIT_MS: '500' });
    expect(r.status).toBe(3);
    expect(r.stderr).toBe(
      `ledger: ${lock} looks abandoned (pid 4242, since 2026-01-01T00:00:00.000Z); if no ledger command is running, remove that directory and run the same command again\n`,
    );
    expect(r.stdout).toBe('');
    expect(readFileSync(f, 'utf8')).toBe(before);
    expect(existsSync(lock)).toBe(true);
    expect(readFileSync(join(lock, 'owner'), 'utf8')).toContain('pid 4242');
    // Nothing was renamed aside or left behind next to the ledger.
    expect(readdirSync(join(f, '..')).sort()).toEqual(['ledger.json', 'ledger.json.lock']);
  });

  it('an abandoned lock without an owner file is named by its directory time', { timeout: 20_000 }, async () => {
    const f = fresh();
    const lock = `${f}.lock`;
    mkdirSync(lock);
    const old = (Date.now() - 120_000) / 1000;
    utimesSync(lock, old, old);
    const r = await run(ingestCli(f, 'K-1', K1), { DEPLOY_QA_LEDGER_LOCK_WAIT_MS: '500' });
    expect(r.status).toBe(3);
    expect(r.stderr).toMatch(
      new RegExp(
        `^ledger: ${lock.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} looks abandoned \\(pid unknown, since \\d{4}-\\d\\d-\\d\\dT`,
      ),
    );
    expect(existsSync(f)).toBe(false);
    expect(existsSync(lock)).toBe(true);
  });

  it('a lock still held past the wait exits 3 as busy, writing nothing', { timeout: 20_000 }, async () => {
    const f = fresh();
    const lock = `${f}.lock`;
    mkdirSync(lock);
    writeFileSync(join(lock, 'owner'), 'pid 777 since 2026-01-01T00:00:00.000Z token ffff0000');
    const r = await run(ingestCli(f, 'K-1', K1), { DEPLOY_QA_LEDGER_LOCK_WAIT_MS: '500' });
    expect(r.status).toBe(3);
    expect(r.stderr).toBe(
      `ledger: ${lock} is held by another ledger command (pid 777, since 2026-01-01T00:00:00.000Z); run the same command again\n`,
    );
    expect(existsSync(f)).toBe(false);
    expect(existsSync(lock)).toBe(true);
  });

  it('a refused write inside the lock still releases it', () => {
    const f = fresh();
    cli(ingestCli(f, 'K-1', K1));
    const r = cli([
      'record',
      '--ledger',
      f,
      '--env',
      'staging',
      '--key',
      'NOPE-1',
      '--merge-set',
      JSON.stringify([K1]),
      '--outcome',
      'pass',
      '--reason',
      'x',
    ]);
    expect(r.status).toBe(2);
    expect(existsSync(`${f}.lock`)).toBe(false);
  });

  it('check --source takes merge-set items on the command line', () => {
    const f = fresh();
    cli(ingestCli(f, 'K-1', K1));
    const r = cli([
      'check',
      '--ledger',
      f,
      '--env',
      'staging',
      '--source',
      JSON.stringify([{ key: 'K-1', mergeShas: [K1, K2] }]),
      '--post',
      '["K-1"]',
    ]);
    expect(r.status).toBe(1);
    expect(JSON.parse(r.stdout).missingMergeSets).toEqual([{ key: 'K-1', mergeSet: [K1, K2] }]);
  });
});

describe('ledger: names that are inherited properties', () => {
  const RESERVED = ['constructor', '__proto__', 'prototype', 'toString', 'hasOwnProperty'];

  it('every command refuses or safely handles such an environment, exit 2 at most, never a crash', () => {
    for (const env of RESERVED) {
      const f = fresh();
      const commands: string[][] = [
        ['targets', '--ledger', f, '--env', env],
        ['manual', '--ledger', f, '--env', env],
        ['check', '--ledger', f, '--env', env, '--source', '["K-1"]', '--post', '[]'],
        [
          'ingest',
          '--ledger',
          f,
          '--env',
          env,
          '--run',
          'r1',
          '--head',
          'abc1234',
          '--state',
          'complete',
          '--keys',
          JSON.stringify(keys([['K-1', [A]]])),
        ],
        [
          'record',
          '--ledger',
          f,
          '--env',
          env,
          '--key',
          'K-1',
          '--merge-set',
          JSON.stringify([A]),
          '--outcome',
          'pass',
          '--reason',
          'x',
        ],
      ];
      for (const args of commands) {
        const r = cli(args);
        const label = `${args[0]} --env ${env}`;
        expect(r.stderr, label).not.toMatch(/TypeError|at .*ledger\.mjs/);
        if (['constructor', '__proto__', 'prototype'].includes(env)) {
          expect(r.status, label).toBe(2);
          expect(r.stderr, label).toMatch(/^ledger: --env/);
        } else {
          expect([0, 1], label).toContain(r.status);
        }
      }
      if (['constructor', '__proto__', 'prototype'].includes(env)) expect(existsSync(f)).toBe(false);
    }
  });

  it('an environment named like an inherited property is its own scope', () => {
    let l = L.ingest(
      L.emptyLedger(),
      { env: 'toString', run: 'r1', head: 'abc1234', state: 'complete', keys: keys([['K-1', [A]]]) },
      T0,
    ).ledger;
    l = L.ingest(l, { env: 'staging', run: 'r1', head: 'abc1234', state: 'complete', keys: [] }, T0).ledger;
    expect(L.targets(l, 'toString').run.map((e) => e.key)).toEqual(['K-1']);
    expect(L.targets(l, 'hasOwnProperty').run).toEqual([]);
    expect(L.targets(l, 'staging').run).toEqual([]);
    for (const env of ['constructor', '__proto__', 'prototype']) {
      expect(() => L.targets(L.emptyLedger(), env)).toThrow(/--env/);
    }
  });

  it('an unknown command named like an inherited property exits 2', () => {
    const r = cli(['constructor', '--ledger', fresh()]);
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/^ledger: usage/);
  });

  it('a stored ledger with a reserved environment, or an entry the state machine cannot read, falls back to .bak', () => {
    const f = fresh();
    cli([
      'ingest',
      '--ledger',
      f,
      '--env',
      'staging',
      '--run',
      'r1',
      '--head',
      'abc1234',
      '--state',
      'complete',
      '--keys',
      JSON.stringify(keys([['K-1', [A]]])),
    ]);
    cli([
      'ingest',
      '--ledger',
      f,
      '--env',
      'staging',
      '--run',
      'r2',
      '--head',
      'abc1234',
      '--state',
      'complete',
      '--keys',
      JSON.stringify(keys([['K-2', [B]]])),
    ]);
    const good = JSON.parse(readFileSync(f, 'utf8')) as Ledger;
    const broken: unknown[] = [
      { version: 1, envs: JSON.parse('{"__proto__": {"entries": []}}') },
      { version: 1, envs: { constructor: { entries: [] } } },
      { ...good, envs: { staging: { ...good.envs.staging, entries: [{ key: 'K-1' }] } } },
      {
        ...good,
        envs: { staging: { ...good.envs.staging, entries: [{ ...good.envs.staging.entries[0], attempts: 'x' }] } },
      },
      {
        ...good,
        envs: {
          staging: { ...good.envs.staging, entries: [{ ...good.envs.staging.entries[0], deployState: 'constructor' }] },
        },
      },
    ];
    for (const b of broken) {
      writeFileSync(f, JSON.stringify(b));
      const t = cli(['targets', '--ledger', f, '--env', 'staging']);
      expect(t.status, JSON.stringify(b).slice(0, 80)).toBe(0);
      expect(t.stderr).toMatch(/using .*\.bak/);
      expect(JSON.parse(t.stdout).run.map((e: Listed) => e.key)).toEqual(['K-1']);
    }
  });
});
