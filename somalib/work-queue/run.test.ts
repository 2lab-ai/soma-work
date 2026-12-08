/**
 * What a lane entry runs for: the deploy a QA batch covers and how far the run got. The producer (a QA
 * skill) names both in structured fields — the host never parses a free-text note for them.
 */
import { describe, expect, it } from 'vitest';
import { mergeProgress, parseRunDeploy, parseRunProgress, readRunNotify } from './run';

const SHA = '0123456789abcdef0123456789abcdef01234567';

describe('parseRunDeploy', () => {
  it('reads repo, target, before, after and version', () => {
    expect(
      parseRunDeploy({
        repo: 'acme/app',
        target: 'deploy/staging',
        before: '89abcde',
        after: SHA,
        version: '1.4.2',
      }),
    ).toEqual({
      ok: true,
      deploy: {
        repo: 'acme/app',
        target: 'deploy/staging',
        before: '89abcde',
        after: SHA,
        version: '1.4.2',
      },
    });
  });

  it('needs repo, target and after; before and version are optional', () => {
    expect(parseRunDeploy({ repo: 'o/r', target: 'deploy/staging', after: 'abcdef1' })).toEqual({
      ok: true,
      deploy: { repo: 'o/r', target: 'deploy/staging', after: 'abcdef1' },
    });
    expect(parseRunDeploy({ repo: 'o/r', target: 'deploy/staging' })).toMatchObject({ ok: false });
    expect(parseRunDeploy({ target: 'deploy/staging', after: 'abcdef1' })).toMatchObject({ ok: false });
  });

  it('refuses what is not a repo, a branch, a commit or a version — no markup reaches a Slack message', () => {
    expect(parseRunDeploy({ repo: 'not a repo', target: 'deploy/staging', after: SHA })).toMatchObject({ ok: false });
    expect(parseRunDeploy({ repo: 'o/r', target: 'deploy/<!channel>', after: SHA })).toMatchObject({ ok: false });
    expect(parseRunDeploy({ repo: 'o/r', target: 'deploy/staging', after: 'xyz' })).toMatchObject({ ok: false });
    expect(parseRunDeploy({ repo: 'o/r', target: 'deploy/staging', after: SHA, version: '1 <@U1>' })).toMatchObject({
      ok: false,
    });
    expect(parseRunDeploy('deploy/staging')).toMatchObject({ ok: false });
  });

  it('upper-case hex is read as the same commit', () => {
    expect(parseRunDeploy({ repo: 'o/r', target: 'deploy/staging', after: 'ABCDEF1' })).toMatchObject({
      ok: true,
      deploy: { after: 'abcdef1' },
    });
  });
});

describe('parseRunProgress', () => {
  it('reads totals, issue statuses and the report link', () => {
    expect(
      parseRunProgress({
        total: 3,
        cases: 12,
        issues: [
          { key: 'abc-1', status: 'passed' },
          { key: 'ABC-2', status: 'running' },
        ],
        report: 'https://reports.example/staging-20260310-1420.html',
      }),
    ).toEqual({
      ok: true,
      progress: {
        total: 3,
        cases: 12,
        issues: [
          { key: 'ABC-1', status: 'passed' },
          { key: 'ABC-2', status: 'running' },
        ],
        report: 'https://reports.example/staging-20260310-1420.html',
      },
    });
  });

  it('every field is optional, but an empty update says nothing and is refused', () => {
    expect(parseRunProgress({ cases: 4 })).toEqual({ ok: true, progress: { cases: 4 } });
    expect(parseRunProgress({})).toMatchObject({ ok: false });
  });

  it('refuses counts that are not small whole numbers, unknown statuses, bad keys and non-http links', () => {
    expect(parseRunProgress({ total: -1 })).toMatchObject({ ok: false });
    expect(parseRunProgress({ cases: 1.5 })).toMatchObject({ ok: false });
    expect(parseRunProgress({ issues: [{ key: 'ABC-1', status: 'great' }] })).toMatchObject({ ok: false });
    expect(parseRunProgress({ issues: [{ key: 'not a key', status: 'passed' }] })).toMatchObject({ ok: false });
    expect(parseRunProgress({ report: 'javascript:alert(1)' })).toMatchObject({ ok: false });
    expect(parseRunProgress({ report: 'https://x.example/a|<!channel>' })).toMatchObject({ ok: false });
  });
});

describe('parseRunProgress — notify: the people an issue names', () => {
  const issue = (notify: unknown) => ({ issues: [{ key: 'abc-1', status: 'failed', notify }] });

  it('reads Slack user (U…, W…) and user-group (S…) IDs, in the order sent', () => {
    expect(parseRunProgress(issue(['U0000000001', 'W0000000001', 'S0000000001']))).toEqual({
      ok: true,
      progress: {
        issues: [{ key: 'ABC-1', status: 'failed', notify: ['U0000000001', 'W0000000001', 'S0000000001'] }],
      },
    });
    // An issue that names nobody has no `notify` at all.
    expect(parseRunProgress({ issues: [{ key: 'ABC-1', status: 'failed' }] })).toEqual({
      ok: true,
      progress: { issues: [{ key: 'ABC-1', status: 'failed' }] },
    });
  });

  it('refuses what is not a Slack ID, naming the issue — no markup reaches a Slack message', () => {
    for (const bad of ['<!channel>', '<@U0000000001>', 'u0000000001', 'C0000000001', 'U1', 'someone', 7, null]) {
      const r = parseRunProgress(issue(['U0000000001', bad]));
      expect(r).toMatchObject({ ok: false });
      expect(r.ok ? '' : r.message).toMatch(/notify/);
      expect(r.ok ? '' : r.message).toMatch(/ABC-1/);
    }
    // Not a list at all.
    const one = parseRunProgress(issue('U0000000001'));
    expect(one.ok ? '' : one.message).toMatch(/notify.*ABC-1/);
  });

  it('refuses more than 10 for one issue, naming the issue; 10 are kept', () => {
    const ids = (n: number) => Array.from({ length: n }, (_, i) => `U00000000${String(i).padStart(2, '0')}`);
    const eleven = parseRunProgress(issue(ids(11)));
    expect(eleven).toMatchObject({ ok: false });
    expect(eleven.ok ? '' : eleven.message).toMatch(/at most 10/);
    expect(eleven.ok ? '' : eleven.message).toMatch(/ABC-1/);
    expect(parseRunProgress(issue(ids(10)))).toMatchObject({
      ok: true,
      progress: { issues: [{ key: 'ABC-1', notify: ids(10) }] },
    });
  });

  it('keeps each ID once, in the order first named', () => {
    expect(parseRunProgress(issue(['U0000000002', 'S0000000001', 'U0000000002', 'U0000000001']))).toMatchObject({
      ok: true,
      progress: { issues: [{ notify: ['U0000000002', 'S0000000001', 'U0000000001'] }] },
    });
  });

  it('an empty list is kept as said — the merge reads it as "nobody any more"', () => {
    expect(parseRunProgress(issue([]))).toEqual({
      ok: true,
      progress: { issues: [{ key: 'ABC-1', status: 'failed', notify: [] }] },
    });
  });

  it('a key named twice in one report: the later status, and the people named unless the later one names its own', () => {
    expect(
      parseRunProgress({
        issues: [
          { key: 'ABC-1', status: 'running', notify: ['U0000000001'] },
          { key: 'ABC-1', status: 'passed' },
          { key: 'ABC-2', status: 'running', notify: ['U0000000001'] },
          { key: 'ABC-2', status: 'failed', notify: ['S0000000001'] },
        ],
      }),
    ).toEqual({
      ok: true,
      progress: {
        issues: [
          { key: 'ABC-1', status: 'passed', notify: ['U0000000001'] },
          { key: 'ABC-2', status: 'failed', notify: ['S0000000001'] },
        ],
      },
    });
  });
});

describe('readRunNotify — a stored list read by type', () => {
  it('keeps the IDs (each once, in order, at most 10) and leaves out anything else; never throws', () => {
    expect(readRunNotify(['U0000000001', '<!channel>', 7, null, 'S0000000001', 'U0000000001'])).toEqual([
      'U0000000001',
      'S0000000001',
    ]);
    expect(readRunNotify(Array.from({ length: 12 }, (_, i) => `U00000000${String(i).padStart(2, '0')}`))).toHaveLength(
      10,
    );
    for (const odd of [undefined, null, 'U0000000001', 7, {}, { 0: 'U0000000001', length: 1 }]) {
      expect(readRunNotify(odd)).toEqual([]);
    }
  });
});

describe('mergeProgress', () => {
  it('a later update overrides the fields it names and the statuses of the keys it names, keeping the rest', () => {
    const first = {
      total: 2,
      cases: 5,
      issues: [
        { key: 'ABC-1', status: 'waiting' as const },
        { key: 'ABC-2', status: 'waiting' as const },
      ],
    };
    const next = mergeProgress(
      first,
      { issues: [{ key: 'ABC-2', status: 'passed' }], report: 'https://r.example/x' },
      9,
      true,
    );
    expect(next).toEqual({
      total: 2,
      cases: 5,
      issues: [
        { key: 'ABC-1', status: 'waiting' },
        { key: 'ABC-2', status: 'passed' },
      ],
      report: 'https://r.example/x',
      updatedAt: 9,
    });
  });

  it("never drops a key: the cap is the ledger's to refuse, not the merge's to cut", () => {
    const fifty = Array.from({ length: 50 }, (_, i) => ({ key: `ABC-${i + 1}`, status: 'passed' as const }));
    const next = mergeProgress({ issues: fifty }, { issues: [{ key: 'ABC-51', status: 'failed' }] }, 1, true);
    expect(next.issues).toHaveLength(51);
    expect(next.issues?.[50]).toEqual({ key: 'ABC-51', status: 'failed' });
  });

  it('a key named for the first time is added at the end', () => {
    expect(mergeProgress(undefined, { issues: [{ key: 'ABC-3', status: 'running' }] }, 1, true).issues).toEqual([
      { key: 'ABC-3', status: 'running' },
    ]);
  });

  it('an issue named again without `notify` keeps the people it had — a status report does not forget them', () => {
    const first = mergeProgress(
      undefined,
      {
        issues: [
          { key: 'ABC-1', status: 'running', notify: ['U0000000001', 'S0000000001'] },
          { key: 'ABC-2', status: 'waiting', notify: ['U0000000002'] },
        ],
      },
      1,
      true,
    );
    const next = mergeProgress(first, { issues: [{ key: 'ABC-1', status: 'failed' }] }, 2, true);
    expect(next.issues).toEqual([
      { key: 'ABC-1', status: 'failed', notify: ['U0000000001', 'S0000000001'] },
      { key: 'ABC-2', status: 'waiting', notify: ['U0000000002'] },
    ]);
  });

  it('a new list replaces the people; an empty one clears them — the field goes, it is never kept empty', () => {
    const first = mergeProgress(
      undefined,
      {
        issues: [
          { key: 'ABC-1', status: 'running', notify: ['U0000000001'] },
          { key: 'ABC-2', status: 'running', notify: ['U0000000002'] },
        ],
      },
      1,
      true,
    );
    const next = mergeProgress(
      first,
      {
        issues: [
          { key: 'ABC-1', status: 'failed', notify: [] },
          { key: 'ABC-2', status: 'failed', notify: ['S0000000001'] },
          { key: 'ABC-3', status: 'passed', notify: [] },
        ],
      },
      2,
      true,
    );
    expect(next.issues).toEqual([
      { key: 'ABC-1', status: 'failed' },
      { key: 'ABC-2', status: 'failed', notify: ['S0000000001'] },
      { key: 'ABC-3', status: 'passed' },
    ]);
    expect('notify' in (next.issues?.[0] ?? {})).toBe(false);
    // The earlier progress is not changed by the merge.
    expect(first.issues?.[0]).toEqual({ key: 'ABC-1', status: 'running', notify: ['U0000000001'] });
  });
});

describe('readLaneThreadRef', () => {
  it('names the channel thread the host keeps for this very run, and nothing when there is none', async () => {
    const fs = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');
    const { laneRunKey, readLaneThreadRef } = await import('./lane-thread-file');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lane-thread-ref-'));
    const file = path.join(dir, 'work-queue-threads.json');
    const run = laneRunKey({ enteredAt: 1_000, holder: { channel: 'C1', threadTs: '1.1' } });
    expect(readLaneThreadRef(file, 'wq-1', run)).toBeUndefined();
    fs.writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        since: 0,
        threads: { 'wq-1': { channel: 'C0QATHRD01', ts: '1.2', text: 'x', run } },
      }),
    );
    expect(readLaneThreadRef(file, 'wq-1', run)).toEqual({ channel: 'C0QATHRD01', ts: '1.2' });
    expect(readLaneThreadRef(file, 'wq-2', run)).toBeUndefined();
    // The same id in a ledger made anew is another run: the earlier batch's thread is never named for it.
    const other = laneRunKey({ enteredAt: 1_000, holder: { channel: 'C1', threadTs: '9.9' } });
    expect(other).not.toBe(run);
    expect(readLaneThreadRef(file, 'wq-1', other)).toBeUndefined();
    fs.writeFileSync(file, '{broken');
    expect(readLaneThreadRef(file, 'wq-1', run)).toBeUndefined();
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('started', () => {
  it('`started: true` (or a first issue `running`) stamps when the QA work began, once', () => {
    expect(parseRunProgress({ started: false })).toMatchObject({ ok: false });
    const a = mergeProgress(undefined, { started: true }, 5, true);
    expect(a.startedAt).toBe(5);
    expect(mergeProgress(a, { issues: [{ key: 'ABC-1', status: 'running' }] }, 9, true).startedAt).toBe(5);
    expect(mergeProgress(undefined, { issues: [{ key: 'ABC-1', status: 'running' }] }, 9, true).startedAt).toBe(9);
    expect(mergeProgress(undefined, { total: 3 }, 7, true).startedAt).toBeUndefined();
  });

  it('an outcome alone is no start — a resumed run reports what an earlier run found', () => {
    for (const status of ['passed', 'failed', 'blocked', 'skipped'] as const) {
      expect(mergeProgress(undefined, { issues: [{ key: 'ABC-1', status }] }, 5, true).startedAt).toBeUndefined();
    }
  });

  it('an entry still waiting for its turn never starts, whatever it says', () => {
    const waiting = mergeProgress(
      undefined,
      { started: true, issues: [{ key: 'ABC-1', status: 'running' }] },
      5,
      false,
    );
    expect(waiting.startedAt).toBeUndefined();
    expect(waiting.issues).toEqual([{ key: 'ABC-1', status: 'running' }]);
    expect(mergeProgress(waiting, { started: true }, 8, true).startedAt).toBe(8);
  });
});
