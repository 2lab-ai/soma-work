/**
 * Lane threads — every QA batch of a configured lane gets one channel thread, owned by the host: opened when the entry
 * lines up ("QA 대기"), turned to "진행 중" with one mention of the QA group when it really starts, kept current from
 * the producer's progress (N issues / M cases, each issue's status, the report link), and closed on every way an entry
 * ends — done, cancelled (before it ran: 미실행), given back. The thread ts is stored, so a restart keeps updating it.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  type EndRequest,
  emptyLedger,
  endEntry,
  enterQueue,
  markNotified,
  releaseByHost,
  setHolderError,
  setProgress,
  type WorkQueueHolder,
  type WorkQueueLedger,
} from 'somalib/work-queue/ledger';
import { MemoryWorkQueueStore } from 'somalib/work-queue/memory-store';
import { describe, expect, it } from 'vitest';
import { retryReasonLine } from '../../retry-reason';
import { holderErrorOf, type RetryMarkers, WORK_QUEUE_IDLE_GRACE_MS, WorkQueueHost } from '../host';
import {
  type LaneThreadSlack,
  type LaneThreadState,
  LaneThreads,
  laneThreadFileStore,
  laneThreadPostClient,
  slackFindOwn,
  slackLanePost,
} from '../lane-threads';

const A: WorkQueueHolder = { user: 'U1', channel: 'CWORK1', threadTs: '1796040000.000100' };
const B: WorkQueueHolder = { user: 'U2', channel: 'CWORK1', threadTs: '1796040000.000200' };
const SHA = '0123456789abcdef0123456789abcdef01234567';
const DEPLOY = {
  repo: 'acme/app',
  target: 'deploy/staging',
  before: '89abcde',
  after: SHA,
  version: '1.4.2',
};
/** 2026-03-10 14:20 KST. */
const T0 = Date.UTC(2026, 2, 10, 5, 20, 0);
const CONFIG = {
  'qa-staging': {
    channel: 'C0QATHRD01',
    mention: '<!subteam^S0QAGROUP1|qa-team>',
    browse: 'https://tracker.example/browse',
  },
};

/** The start reply's and the result reply's marks (`[wq-1 a1b2c3 start]`). */
const START_MARK = /\[wq-\d+ [0-9a-f]{6} start\]/;
const RESULT_MARK = /\[wq-\d+ [0-9a-f]{6} result\]/;

function lastOf<T>(xs: T[]): T {
  return xs[xs.length - 1];
}

/** A refused call as the lane post client rejects a 429 (`rejectRateLimitedCalls`): Slack asks for `seconds`. */
function rateLimited(seconds: number): Error {
  return Object.assign(new Error(`A rate-limit has been reached, you may retry this request in ${seconds} seconds`), {
    code: 'slack_webapi_rate_limited_error',
    retryAfter: seconds,
  });
}

type Call =
  | { op: 'post'; channel: string; text: string; threadTs?: string }
  | { op: 'update'; channel: string; ts: string; text: string };

function harness(
  opts: {
    config?: Record<string, { channel: string; mention?: string; browse?: string; allow?: string[] }>;
    mayAnnounce?: (user: string) => boolean;
  } = {},
) {
  const calls: Call[] = [];
  let seq = 0;
  const fail: {
    post: number;
    update: number;
    find: number;
    lostAnswer: number;
    /** Edits Slack makes but whose answer is lost. */
    updateLostAnswer: number;
    updateError?: string;
    /** An error the next call of that op throws (then cleared) — a 429, say. */
    next: Partial<Record<'post' | 'update', unknown>>;
  } = {
    post: 0,
    update: 0,
    find: 0,
    lostAnswer: 0,
    updateLostAnswer: 0,
    next: {},
  };
  /** Every call made, counted before any failure — what Slack was asked, not what it took. */
  const attempts = { post: 0, update: 0, permalink: 0, findOwn: 0 };
  const thrownOnce = (op: 'post' | 'update') => {
    const error = fail.next[op];
    if (error === undefined) return;
    delete fail.next[op];
    throw error;
  };
  /** Every message Slack took, even one whose answer was lost. */
  const posted: Array<{ channel: string; text: string; threadTs?: string; ts: string }> = [];
  const slack: LaneThreadSlack = {
    post: async (channel, text, threadTs) => {
      attempts.post++;
      thrownOnce('post');
      if (fail.post > 0) {
        fail.post--;
        throw new Error('slack down');
      }
      calls.push({ op: 'post', channel, text, ...(threadTs ? { threadTs } : {}) });
      seq++;
      const ts = `1796050000.00000${seq}`;
      posted.push({ channel, text, ...(threadTs ? { threadTs } : {}), ts });
      if (fail.lostAnswer > 0) {
        fail.lostAnswer--;
        throw new Error('timeout');
      }
      return { ts };
    },
    update: async (channel, ts, text) => {
      attempts.update++;
      thrownOnce('update');
      if (fail.updateError) {
        throw Object.assign(new Error(`An API error occurred: ${fail.updateError}`), {
          data: { error: fail.updateError },
        });
      }
      if (fail.update > 0) {
        fail.update--;
        throw new Error('slack down');
      }
      calls.push({ op: 'update', channel, ts, text });
      // Slack keeps the edit: the message reads the new text from now on.
      const message = posted.find((p) => p.channel === channel && p.ts === ts);
      if (message) message.text = text;
      if (fail.updateLostAnswer > 0) {
        fail.updateLostAnswer--;
        throw new Error('timeout');
      }
    },
    permalink: async (channel, ts) => {
      attempts.permalink++;
      return `https://example.slack.com/archives/${channel}/p${ts.replace('.', '')}`;
    },
    findOwn: async (channel, marker, opts) => {
      attempts.findOwn++;
      if (fail.find > 0) {
        fail.find--;
        throw new Error('slack down');
      }
      const at = posted.findIndex(
        (p) =>
          p.channel === channel &&
          p.text.includes(marker) &&
          (opts.threadTs ? p.threadTs === opts.threadTs : !p.threadTs),
      );
      return at >= 0 ? posted[at].ts : undefined;
    },
  };
  let saved: LaneThreadState | undefined;
  const storeFail = { load: false, save: 0 };
  const store = {
    load: () => {
      if (storeFail.load) throw new Error('unreadable');
      return saved ? JSON.parse(JSON.stringify(saved)) : undefined;
    },
    save: (s: LaneThreadState) => {
      if (storeFail.save > 0) {
        storeFail.save--;
        throw new Error('disk full');
      }
      saved = JSON.parse(JSON.stringify(s));
    },
  };
  const clock = { now: T0 };
  const cfg = { current: opts.config ?? CONFIG };
  const make = () =>
    new LaneThreads({
      config: () => cfg.current,
      slack,
      store,
      now: () => clock.now,
      mayAnnounce: opts.mayAnnounce ?? (() => true),
    });
  return { calls, attempts, fail, storeFail, clock, cfg, posted, slack, make, threads: make(), saved: () => saved };
}

function enter(l: WorkQueueLedger, holder: WorkQueueHolder, keys: string[], now: number, deploy: unknown = DEPLOY) {
  const r = enterQueue(l, { queue: 'qa-staging', keys, holder, ...(deploy ? { deploy } : {}) }, now);
  if (!r.result.ok) throw new Error(JSON.stringify(r.result));
  return r.ledger;
}

describe('LaneThreads — which entries get a thread', () => {
  it('a lane with no thread configured posts nothing', async () => {
    const h = harness({ config: {} });
    await h.threads.sync(enter(emptyLedger(), A, ['ABC-1'], T0));
    expect(h.calls).toEqual([]);
  });

  it('an entry without a structured deploy posts nothing — the note is never parsed', async () => {
    const h = harness();
    await h.threads.sync(enter(emptyLedger(), A, ['ABC-1'], T0, null));
    expect(h.calls).toEqual([]);
  });
});

describe('LaneThreads — one thread per QA batch, from line-up to the end', () => {
  it('a waiting entry opens the root at once: header, QA 대기 with its place, N issues, each issue, the run thread', async () => {
    const h = harness();
    // B runs (it is not a deploy batch: no thread); A waits behind it.
    let l = enter(emptyLedger(), B, ['ABC-9'], T0, null);
    l = enter(l, A, ['ABC-1', 'ABC-2'], T0);
    await h.threads.sync(l);
    const roots = h.calls.filter((c) => c.op === 'post' && !('threadTs' in c && c.threadTs));
    expect(roots).toHaveLength(1);
    const root = roots[0] as Extract<Call, { op: 'post' }>;
    expect(root.channel).toBe('C0QATHRD01');
    expect(root.text).toContain('2026-03-10 14:20 KST - deploy/staging QA 1.4.2 (0123456)');
    expect(root.text).toContain('QA 대기');
    expect(root.text).toContain('대기열 1번째');
    expect(root.text).toContain('총 2 건');
    expect(root.text).toContain('<https://tracker.example/browse/ABC-1|ABC-1> — 대기');
    expect(root.text).toContain('<https://example.slack.com/archives/CWORK1/p1796040000000100|실행 스레드>');
    // The mention waits for the real start.
    expect(h.calls.some((c) => c.text.includes('subteam'))).toBe(false);
  });

  it('when it really starts: the root says 진행 중 and the QA group is mentioned once in the thread', async () => {
    const h = harness();
    let l = enter(emptyLedger(), B, ['ABC-9'], T0, null);
    l = enter(l, A, ['ABC-1', 'ABC-2'], T0);
    await h.threads.sync(l);
    const rootTs = '1796050000.000001';
    l = endEntry(l, { id: l.entries[0].id, end: 'done', actor: B }, T0 + 60_000).ledger;
    // The lane granted the turn, but its thread has not taken it up: no announcement yet.
    await h.threads.sync(l);
    expect(lastOf(h.calls.filter((c) => c.op === 'update')).text).toContain('QA 준비 중');
    expect(h.calls.some((c) => c.text.includes('subteam'))).toBe(false);
    // Its thread taking the turn is not a start either.
    l = markNotified(l, l.entries[0].id, T0 + 61_000);
    await h.threads.sync(l);
    expect(h.calls.some((c) => c.text.includes('subteam'))).toBe(false);
    l = setProgress(l, { id: l.entries[0].id, actor: A, progress: { started: true } }, T0 + 62_000).ledger;
    await h.threads.sync(l);
    await h.threads.sync(l);
    const update = lastOf(h.calls.filter((c) => c.op === 'update')) as Extract<Call, { op: 'update' }>;
    expect(update).toMatchObject({ channel: 'C0QATHRD01', ts: rootTs });
    expect(update.text).toContain('QA 진행 중');
    expect(update.text).toContain('총 2 건 / 케이스 집계 중');
    const mentions = h.calls.filter((c) => c.text.includes('<!subteam^S0QAGROUP1|qa-team>'));
    expect(mentions).toHaveLength(1);
    expect(mentions[0]).toMatchObject({ op: 'post', threadTs: rootTs });
    expect(mentions[0].text).toContain('QA 시작');
  });

  it('progress keeps the root current: N issues / M cases in progress, each status, the report link', async () => {
    const h = harness();
    let l = enter(emptyLedger(), A, ['ABC-1', 'ABC-2'], T0);
    await h.threads.sync(l);
    const id = l.entries[0].id;
    l = setProgress(
      l,
      { id, actor: A, progress: { started: true, total: 2, cases: 9, issues: [{ key: 'ABC-1', status: 'passed' }] } },
      T0 + 1,
    ).ledger;
    l = setProgress(
      l,
      { id, actor: A, progress: { report: 'https://reports.example/staging-20260310-1420.html' } },
      T0 + 2,
    ).ledger;
    await h.threads.sync(l);
    const last = lastOf(h.calls.filter((c) => c.op === 'update')) as Extract<Call, { op: 'update' }>;
    expect(last.text).toContain('총 2 건 / 총 9 케이스 진행중');
    expect(last.text).toContain('ABC-1> — 통과');
    expect(last.text).toContain('ABC-2> — 대기');
    expect(last.text).toContain('<https://reports.example/staging-20260310-1420.html|QA 리포트 (진행 중)>');
    // A sync with nothing new changes nothing.
    const n = h.calls.length;
    await h.threads.sync(l);
    expect(h.calls.length).toBe(n);
  });

  it('done: the root says QA 완료 with the time it took, one result reply, then the thread is closed', async () => {
    const h = harness();
    let l = enter(emptyLedger(), A, ['ABC-1', 'ABC-2'], T0);
    const id = l.entries[0].id;
    l = setProgress(
      l,
      {
        id,
        actor: A,
        progress: {
          started: true,
          total: 2,
          cases: 9,
          issues: [
            { key: 'ABC-1', status: 'passed' },
            { key: 'ABC-2', status: 'failed' },
          ],
        },
      },
      T0 + 1,
    ).ledger;
    await h.threads.sync(l);
    l = endEntry(l, { id, end: 'done', actor: A }, T0 + 25 * 60_000).ledger;
    await h.threads.sync(l);
    const last = lastOf(h.calls.filter((c) => c.op === 'update')) as Extract<Call, { op: 'update' }>;
    expect(last.text).toContain('QA 완료');
    expect(last.text).toContain('25분');
    const result = h.calls.filter((c) => c.op === 'post' && c.text.startsWith('*결과*'));
    expect(result).toHaveLength(1);
    expect(result[0].text).toContain('통과 1');
    expect(result[0].text).toContain('실패 1');
    const n = h.calls.length;
    await h.threads.sync(l);
    expect(h.calls.length).toBe(n);
    expect(h.saved()?.threads[id]).toMatchObject({ phase: 'closed' });
  });

  it('cancelled before it ran (its deploy rolled back): QA 미실행 — the result reply lists what is left but calls nobody', async () => {
    const h = harness();
    let l = enter(emptyLedger(), B, ['ABC-9'], T0, null);
    l = enter(l, A, ['ABC-1'], T0);
    await h.threads.sync(l);
    l = endEntry(l, { id: l.entries[1].id, end: 'cancelled', actor: A, reason: '배포 롤백' }, T0 + 1).ledger;
    await h.threads.sync(l);
    const last = lastOf(h.calls.filter((c) => c.op === 'update')) as Extract<Call, { op: 'update' }>;
    expect(last.text).toContain('QA 미실행');
    expect(h.posted.some((p) => START_MARK.test(p.text))).toBe(false);
    expect(h.posted.some((p) => p.text.includes('subteam'))).toBe(false);
    const results = h.posted.filter((p) => RESULT_MARK.test(p.text));
    expect(results).toHaveLength(1);
    expect(results[0].text).toContain('배포 롤백');
    expect(results[0].text.split('\n').slice(1)).toEqual([
      '수동 확인 필요 1건 — 자동 QA 가 끝내지 못한 이슈',
      '• <https://tracker.example/browse/ABC-1|ABC-1> — 대기',
    ]);
  });

  it('given back while running: QA 중단 with the reason', async () => {
    const h = harness();
    let l = enter(emptyLedger(), A, ['ABC-1'], T0);
    await h.threads.sync(l);
    l = endEntry(l, { id: l.entries[0].id, end: 'released', actor: 'host', reason: 'holder-idle' }, T0 + 1).ledger;
    await h.threads.sync(l);
    const last = lastOf(h.calls.filter((c) => c.op === 'update')) as Extract<Call, { op: 'update' }>;
    expect(last.text).toContain('QA 중단');
    expect(h.calls.some((c) => c.op === 'post' && c.text.includes('세션이 일을 하지 않음'))).toBe(true);
  });

  it('an entry that entered and ended between two looks still gets its (closed) thread — every batch shows', async () => {
    const h = harness();
    await h.threads.sync(emptyLedger());
    // A waits behind B (not a deploy batch) and is taken out of line before it ever ran.
    let l = enter(emptyLedger(), B, ['ABC-9'], T0 + 1, null);
    l = enter(l, A, ['ABC-1'], T0 + 1);
    l = endEntry(l, { id: l.entries[1].id, end: 'cancelled', actor: A }, T0 + 2).ledger;
    await h.threads.sync(l);
    const roots = h.calls.filter((c) => c.op === 'post' && !(c as { threadTs?: string }).threadTs);
    expect(roots).toHaveLength(1);
    expect(roots[0].text).toContain('QA 미실행');
    await h.threads.sync(l);
    expect(h.calls.filter((c) => c.op === 'post' && !(c as { threadTs?: string }).threadTs)).toHaveLength(1);
  });

  it('records that ended before the threads were first switched on are left alone (no backlog spam)', async () => {
    const h = harness();
    let l = enter(emptyLedger(), A, ['ABC-1'], T0 - 10_000);
    l = endEntry(l, { id: l.entries[0].id, end: 'done', actor: A }, T0 - 5_000).ledger;
    await h.threads.sync(l);
    expect(h.calls).toEqual([]);
  });
});

describe('LaneThreads — restarts and failures', () => {
  it('a restart keeps updating the same root (the ts is stored), never a second root', async () => {
    const h = harness();
    let l = enter(emptyLedger(), A, ['ABC-1'], T0);
    await h.threads.sync(l);
    const again = h.make();
    l = endEntry(l, { id: l.entries[0].id, end: 'done', actor: A }, T0 + 60_000).ledger;
    await again.sync(l);
    expect(h.calls.filter((c) => c.op === 'post' && !(c as { threadTs?: string }).threadTs)).toHaveLength(1);
    expect(h.calls[h.calls.length - 2]).toMatchObject({ op: 'update', ts: '1796050000.000001' });
  });

  it('a post Slack refused is tried again on the next look, and posted once', async () => {
    const h = harness();
    h.fail.post = 1;
    const l = enter(emptyLedger(), A, ['ABC-1'], T0);
    await h.threads.sync(l);
    expect(h.calls).toEqual([]);
    await h.threads.sync(l);
    expect(h.calls.filter((c) => c.op === 'post' && !(c as { threadTs?: string }).threadTs)).toHaveLength(1);
  });

  it('an update Slack refused is tried again (the stored text is only what Slack accepted)', async () => {
    const h = harness();
    let l = enter(emptyLedger(), A, ['ABC-1'], T0);
    await h.threads.sync(l);
    l = setProgress(l, { id: l.entries[0].id, actor: A, progress: { cases: 3 } }, T0 + 1).ledger;
    h.fail.update = 1;
    await h.threads.sync(l);
    expect(h.calls.filter((c) => c.op === 'update')).toHaveLength(0);
    await h.threads.sync(l);
    expect(h.calls.filter((c) => c.op === 'update')).toHaveLength(1);
  });

  it('two looks at once post one root (one sync at a time)', async () => {
    const h = harness();
    let l = enter(emptyLedger(), A, ['ABC-1'], T0);
    l = setProgress(l, { id: 'wq-1', actor: A, progress: { started: true } }, T0).ledger;
    await Promise.all([h.threads.sync(l), h.threads.sync(l)]);
    expect(h.calls.filter((c) => c.op === 'post' && !(c as { threadTs?: string }).threadTs)).toHaveLength(1);
    expect(h.calls.filter((c) => c.op === 'post' && c.text.includes('QA 시작'))).toHaveLength(1);
  });

  it('no mention configured: the start reply still goes, without a mention', async () => {
    const h = harness({ config: { 'qa-staging': { channel: 'C0QATHRD01' } } });
    const l = enter(emptyLedger(), A, ['ABC-1'], T0);
    await h.threads.sync(setProgress(l, { id: 'wq-1', actor: A, progress: { started: true } }, T0).ledger);
    const start = h.calls.find((c) => c.op === 'post' && c.text.includes('QA 시작'));
    expect(start).toBeDefined();
    expect(start?.text).not.toContain('subteam');
  });
});

describe('LaneThreads — how a run ends is what it reported, not how the lane was freed', () => {
  async function runAndEnd(progress: Record<string, unknown> | undefined, reason?: string) {
    const h = harness();
    let l = enter(emptyLedger(), A, ['ABC-1', 'ABC-2'], T0);
    const id = l.entries[0].id;
    if (progress) l = setProgress(l, { id, actor: A, progress }, T0 + 1).ledger;
    await h.threads.sync(l);
    l = endEntry(l, { id, end: 'done', actor: A, ...(reason ? { reason } : {}) }, T0 + 60_000).ledger;
    await h.threads.sync(l);
    return { h, root: lastOf(h.calls.filter((c) => c.op === 'update')).text, result: lastOf(h.calls).text };
  }

  it('every issue passed → QA 완료 (green)', async () => {
    const { root } = await runAndEnd({
      started: true,
      issues: [
        { key: 'ABC-1', status: 'passed' },
        { key: 'ABC-2', status: 'passed' },
      ],
    });
    expect(root).toContain(':white_check_mark:');
    expect(root).toContain('QA 완료 · 1분');
  });

  it('a failure → QA 완료 — 실패 n, never green', async () => {
    const { root } = await runAndEnd({
      issues: [
        { key: 'ABC-1', status: 'passed' },
        { key: 'ABC-2', status: 'failed' },
      ],
    });
    expect(root).toContain(':x:');
    expect(root).toContain('QA 완료 — 실패 1');
  });

  it('issues left unfinished (a precondition stop) → QA 미완 with the producer reason', async () => {
    const { root, result } = await runAndEnd(
      { started: true, issues: [{ key: 'ABC-1', status: 'passed' }] },
      'stopped at the precondition gate\n<!channel>',
    );
    expect(root).toContain('QA 미완');
    expect(result).toContain('stopped at the precondition gate !channel');
    expect(result).not.toContain('<!channel>');
  });

  it('every issue got its result, ended with a summary reason → the issues decide the label; the reason stays in the result reply', async () => {
    const { root, result } = await runAndEnd(
      {
        started: true,
        issues: [
          { key: 'ABC-1', status: 'passed' },
          { key: 'ABC-2', status: 'failed' },
        ],
      },
      '2건 QA 끝 — 케이스 통과 9·실패 1',
    );
    expect(root).toContain(':x:');
    expect(root).toContain('QA 완료 — 실패 1');
    expect(root).not.toContain('QA 미완');
    expect(result).toContain('QA 완료 — 실패 1 · 1분: 2건 QA 끝 — 케이스 통과 9·실패 1.');
    expect(result).toContain('끝난 이슈 2/2: 통과 1 · 실패 1');
    expect(result).not.toContain('QA 미완');
  });

  it.each([
    { first: 'passed', second: 'passed', emoji: ':white_check_mark:', label: 'QA 완료' },
    { first: 'blocked', second: 'blocked', emoji: ':warning:', label: 'QA 완료 — 막힘 2' },
    { first: 'passed', second: 'skipped', emoji: ':warning:', label: 'QA 완료 — 보류 1' },
  ])('$first + $second, ended with a summary reason → $label, never QA 미완', async (row) => {
    const { root, result } = await runAndEnd(
      {
        started: true,
        issues: [
          { key: 'ABC-1', status: row.first },
          { key: 'ABC-2', status: row.second },
        ],
      },
      'summary line',
    );
    expect(root).toContain(row.emoji);
    expect(root).toContain(`${row.label} · 1분`);
    expect(root).not.toContain('QA 미완');
    expect(result).toContain(`${row.label} · 1분: summary line.`);
  });

  it('every issue skipped, ended with a reason → QA 미완: no issue got a result, so the reason decides', async () => {
    const { root, result } = await runAndEnd(
      {
        started: true,
        issues: [
          { key: 'ABC-1', status: 'skipped' },
          { key: 'ABC-2', status: 'skipped' },
        ],
      },
      'stopped at the precondition gate',
    );
    expect(root).toContain(':warning:');
    expect(root).toContain('QA 미완 · 1분');
    expect(root).not.toContain('QA 완료');
    expect(result).toContain('QA 미완 · 1분: stopped at the precondition gate. 끝난 이슈 2/2: 보류 2');
  });

  it('no issue at all, ended with a reason → QA 미완: the reason is all there is to decide by', async () => {
    const h = harness();
    // Lining up refuses an entry with no keys; a ledger as read from disk may still hold one.
    let l = enter(emptyLedger(), A, ['ABC-1'], T0);
    l = { ...l, entries: l.entries.map((e) => ({ ...e, keys: [] })) };
    l = setProgress(l, { id: 'wq-1', actor: A, progress: { started: true } }, T0 + 1).ledger;
    await h.threads.sync(l);
    const end = { id: 'wq-1', end: 'done', actor: A, reason: 'stopped at the precondition gate' } as const;
    l = endEntry(l, end, T0 + 60_000).ledger;
    await h.threads.sync(l);
    const root = lastOf(h.calls.filter((c) => c.op === 'update')).text;
    expect(root).toContain(':warning:');
    expect(root).toContain('QA 미완 · 1분');
    expect(lastOf(h.posted).text).toContain('QA 미완 · 1분: stopped at the precondition gate. 끝난 이슈 0/0: 없음');
  });

  it('nothing reported at all → QA 종료, not a claim of success', async () => {
    const { root } = await runAndEnd(undefined);
    expect(root).toContain('QA 종료');
    expect(root).not.toContain(':white_check_mark:');
  });
});

describe('LaneThreads — a run that ends with issues left hands them to the QA group', () => {
  const REPORT = 'https://reports.example/staging-20260310-1420.html';
  const GROUP = '<!subteam^S0QAGROUP1|qa-team>';
  const link = (key: string) => `<https://tracker.example/browse/${key}|${key}>`;

  /**
   * One batch of five: ABC-1 passed, ABC-2 running, ABC-3 blocked, ABC-4 waiting (reported), ABC-5 named but never
   * reported. It ends as `end` says; the one result reply, split into lines.
   */
  async function endWithLeft(
    end: Omit<EndRequest, 'id'>,
    config?: NonNullable<Parameters<typeof harness>[0]>['config'],
  ) {
    const h = harness(config ? { config } : {});
    let l = enter(emptyLedger(), A, ['ABC-1', 'ABC-2', 'ABC-3', 'ABC-4', 'ABC-5'], T0);
    l = setProgress(
      l,
      {
        id: 'wq-1',
        actor: A,
        progress: {
          started: true,
          cases: 12,
          report: REPORT,
          issues: [
            { key: 'ABC-1', status: 'passed' },
            { key: 'ABC-2', status: 'running' },
            { key: 'ABC-3', status: 'blocked' },
            { key: 'ABC-4', status: 'waiting' },
          ],
        },
      },
      T0,
    ).ledger;
    await h.threads.sync(l);
    l = endEntry(l, { id: 'wq-1', ...end }, T0 + 88 * 60_000).ledger;
    await h.threads.sync(l);
    const results = h.posted.filter((p) => RESULT_MARK.test(p.text));
    expect(results).toHaveLength(1);
    return { h, text: results[0].text, lines: results[0].text.split('\n') };
  }

  it('given back (holder-idle): the QA group is called once and every issue not settled is listed — blocked too, never the passed one', async () => {
    const { text, lines } = await endWithLeft({ end: 'released', actor: 'host', reason: 'holder-idle' });
    expect(lines[0]).toMatch(RESULT_MARK);
    expect(lines[0]).toContain('QA 중단 · 1시간 28분: 세션이 일을 하지 않음');
    expect(lines[0]).toContain(`<${REPORT}|최종 QA 리포트>`);
    expect(text.split(GROUP)).toHaveLength(2);
    expect(lines.slice(1)).toEqual([
      `${GROUP} 수동 확인 필요 4건 — 자동 QA 가 끝내지 못한 이슈`,
      `• ${link('ABC-2')} — 진행 중`,
      `• ${link('ABC-3')} — 막힘`,
      `• ${link('ABC-4')} — 대기`,
      `• ${link('ABC-5')} — 대기`,
    ]);
    expect(lines.slice(1).join('\n')).not.toContain('ABC-1');
  });

  it('ended done with a reason: closing its own run does not QA a blocked issue — blocked is listed with what waits or runs', async () => {
    const { lines } = await endWithLeft({ end: 'done', actor: A, reason: 'stopped at the precondition gate' });
    expect(lines[0]).toContain('QA 미완');
    expect(lines.slice(1)).toEqual([
      `${GROUP} 수동 확인 필요 4건 — 자동 QA 가 끝내지 못한 이슈`,
      `• ${link('ABC-2')} — 진행 중`,
      `• ${link('ABC-3')} — 막힘`,
      `• ${link('ABC-4')} — 대기`,
      `• ${link('ABC-5')} — 대기`,
    ]);
  });

  it('done with every issue blocked: the result reply lists them all and calls the group (its start call went out)', async () => {
    const h = harness();
    let l = enter(emptyLedger(), A, ['ABC-1', 'ABC-2'], T0);
    l = setProgress(
      l,
      {
        id: 'wq-1',
        actor: A,
        progress: {
          started: true,
          report: REPORT,
          issues: [
            { key: 'ABC-1', status: 'blocked' },
            { key: 'ABC-2', status: 'blocked' },
          ],
        },
      },
      T0,
    ).ledger;
    await h.threads.sync(l);
    l = endEntry(l, { id: 'wq-1', end: 'done', actor: A }, T0 + 60_000).ledger;
    await h.threads.sync(l);
    const results = h.posted.filter((p) => RESULT_MARK.test(p.text));
    expect(results).toHaveLength(1);
    const lines = results[0].text.split('\n');
    expect(lines.slice(1)).toEqual([
      `${GROUP} 수동 확인 필요 2건 — 자동 QA 가 끝내지 못한 이슈`,
      `• ${link('ABC-1')} — 막힘`,
      `• ${link('ABC-2')} — 막힘`,
    ]);
    // Called twice: the start call, and the result reply with what is left.
    expect(
      h.posted.filter((p) => p.text.includes(GROUP)).map((p) => START_MARK.test(p.text) || RESULT_MARK.test(p.text)),
    ).toEqual([true, true]);
  });

  it('a lane with no mention still lists what is left, calling nobody', async () => {
    const { h, lines } = await endWithLeft(
      { end: 'released', actor: 'host', reason: 'holder-idle' },
      { 'qa-staging': { channel: 'C0QATHRD01', browse: 'https://tracker.example/browse' } },
    );
    expect(lines[1]).toBe('수동 확인 필요 4건 — 자동 QA 가 끝내지 못한 이슈');
    expect(lines).toHaveLength(6);
    expect(h.posted.some((p) => p.text.includes('subteam'))).toBe(false);
  });

  it('done with every issue passed, failed or skipped: the result reply is the one line it always was — no call, no list', async () => {
    const h = harness();
    let l = enter(emptyLedger(), A, ['ABC-1', 'ABC-2', 'ABC-3'], T0);
    l = setProgress(
      l,
      {
        id: 'wq-1',
        actor: A,
        progress: {
          started: true,
          report: REPORT,
          issues: [
            { key: 'ABC-1', status: 'passed' },
            { key: 'ABC-2', status: 'failed' },
            { key: 'ABC-3', status: 'skipped' },
          ],
        },
      },
      T0,
    ).ledger;
    await h.threads.sync(l);
    l = endEntry(l, { id: 'wq-1', end: 'done', actor: A }, T0 + 60_000).ledger;
    await h.threads.sync(l);
    const result = lastOf(h.posted);
    expect(result.text).toMatch(
      /^\*결과\* \[wq-1 [0-9a-f]{6} result\] — QA 완료 — 실패 1 · 1분\. 끝난 이슈 3\/3: 통과 1 · 실패 1 · 보류 1 · <https:\/\/reports\.example\/staging-20260310-1420\.html\|최종 QA 리포트>$/,
    );
    expect(result.text).not.toContain('\n');
    expect(result.text).not.toContain('수동 확인 필요');
    // The one mention is the start call.
    expect(h.posted.filter((p) => p.text.includes('subteam'))).toEqual([
      expect.objectContaining({ text: expect.stringMatching(START_MARK) }),
    ]);
  });

  it('issues the reported total holds but no report named are counted (미보고) — they have no key to list', async () => {
    const h = harness();
    let l = enter(emptyLedger(), A, ['ABC-1'], T0);
    l = setProgress(
      l,
      { id: 'wq-1', actor: A, progress: { started: true, total: 3, issues: [{ key: 'ABC-1', status: 'passed' }] } },
      T0 + 1,
    ).ledger;
    await h.threads.sync(l);
    l = endEntry(l, { id: 'wq-1', end: 'done', actor: A }, T0 + 60_000).ledger;
    await h.threads.sync(l);
    const lines = lastOf(h.posted).text.split('\n');
    expect(lines[0]).toContain('끝난 이슈 1/3');
    expect(lines.slice(1)).toEqual([`${GROUP} 수동 확인 필요 2건 — 자동 QA 가 끝내지 못한 이슈 · 미보고 2건`]);
  });

  it('the root links the report as 진행 중 while the run works, and as the final one once it is closed', async () => {
    const h = harness();
    let l = enter(emptyLedger(), A, ['ABC-1'], T0);
    l = setProgress(
      l,
      {
        id: 'wq-1',
        actor: A,
        progress: { started: true, report: REPORT, issues: [{ key: 'ABC-1', status: 'running' }] },
      },
      T0 + 1,
    ).ledger;
    await h.threads.sync(l);
    const running = lastOf(h.posted.filter((p) => !p.threadTs)).text;
    expect(running).toContain(`<${REPORT}|QA 리포트 (진행 중)>`);
    expect(running).not.toContain('최종 QA 리포트');
    l = setProgress(
      l,
      { id: 'wq-1', actor: A, progress: { issues: [{ key: 'ABC-1', status: 'passed' }] } },
      T0 + 2,
    ).ledger;
    l = endEntry(l, { id: 'wq-1', end: 'done', actor: A }, T0 + 60_000).ledger;
    await h.threads.sync(l);
    const closed = lastOf(h.calls.filter((c) => c.op === 'update')).text;
    expect(closed).toContain('QA 완료');
    expect(closed).toContain(`<${REPORT}|최종 QA 리포트>`);
    expect(closed).not.toContain('진행 중');
  });

  it('a root closed as 기록 없음 keeps its report link as the final one, not 진행 중', async () => {
    const h = harness();
    const l = setProgress(
      enter(emptyLedger(), A, ['ABC-1'], T0),
      { id: 'wq-1', actor: A, progress: { started: true, report: REPORT } },
      T0 + 1,
    ).ledger;
    await h.threads.sync(l);
    await h.threads.sync({ ...emptyLedger(), seq: 300 });
    const closed = lastOf(h.calls.filter((c) => c.op === 'update')).text;
    expect(closed).toContain('QA 종료 (기록 없음)');
    expect(closed).toContain(`<${REPORT}|최종 QA 리포트>`);
    expect(closed).not.toContain('QA 리포트 (진행 중)');
  });
});

describe("LaneThreads — each issue's people (notify) are mentioned once, in the run's result reply", () => {
  const REPORT = 'https://reports.example/staging-20260310-1420.html';
  const GROUP = '<!subteam^S0QAGROUP1|qa-team>';
  const LEFT = '수동 확인 필요';
  const ASKED = '확인 요청';
  const link = (key: string) => `<https://tracker.example/browse/${key}|${key}>`;
  type Issue = { key: string; status: string; notify?: string[] };

  function report(l: WorkQueueLedger, id: string, progress: Record<string, unknown>, now: number): WorkQueueLedger {
    const r = setProgress(l, { id, actor: A, progress }, now);
    if (!r.result.ok) throw new Error(JSON.stringify(r.result));
    return r.ledger;
  }

  /**
   * One batch (`keys`, by default the issues reported): looked at when it lines up, when it starts and reports
   * `issues`, and when it ends as `end` says — so its root is posted and edited with the people already named. The one
   * result reply, split into lines.
   */
  async function endRun(issues: Issue[], end: Omit<EndRequest, 'id'>, keys = issues.map((i) => i.key)) {
    const h = harness();
    let l = enter(emptyLedger(), A, keys, T0);
    await h.threads.sync(l);
    l = report(l, 'wq-1', { started: true, report: REPORT, issues }, T0);
    await h.threads.sync(l);
    l = endEntry(l, { id: 'wq-1', ...end }, T0 + 60_000).ledger;
    await h.threads.sync(l);
    const results = h.posted.filter((p) => RESULT_MARK.test(p.text));
    expect(results).toHaveLength(1);
    return { h, l, text: results[0].text, lines: results[0].text.split('\n') };
  }

  /** A text with the thread's random nonce taken out of its marks, so two runs can be compared byte for byte. */
  const unmarked = (text: string) => text.replace(/\[wq-(\d+) [0-9a-f]{6}/g, '[wq-$1 NONCE');
  /** Every text the root ever had: its post, then each edit. */
  const rootTexts = (h: ReturnType<typeof harness>) =>
    h.calls.filter((c) => c.op === 'update' || !c.threadTs).map((c) => unmarked(c.text));

  it('a finished run: the people of a passed and a failed issue are asked to take the result on — a list of their own', async () => {
    const { h, lines } = await endRun(
      [
        { key: 'ABC-1', status: 'passed', notify: ['U0000000001'] },
        { key: 'ABC-2', status: 'failed', notify: ['U0000000002', 'W0000000001'] },
        { key: 'ABC-3', status: 'skipped' },
      ],
      { end: 'done', actor: A },
    );
    expect(lines[0]).toMatch(RESULT_MARK);
    expect(lines[0]).toContain('QA 완료 — 실패 1');
    expect(lines.slice(1)).toEqual([
      `${ASKED} 2건 — 결과를 보고 다음 단계로 옮길 사람`,
      `• ${link('ABC-1')} — 통과 · <@U0000000001>`,
      `• ${link('ABC-2')} — 실패 · <@U0000000002> <@W0000000001>`,
    ]);
    // Nothing is left, so the lane's group is not called again: its one call is the start.
    expect(h.posted.filter((p) => p.text.includes(GROUP)).map((p) => START_MARK.test(p.text))).toEqual([true]);
  });

  it('a run given back with issues left: only the lines of the issues that name someone end with their people', async () => {
    const { text, lines } = await endRun(
      [
        { key: 'ABC-1', status: 'passed' },
        { key: 'ABC-2', status: 'running', notify: ['U0000000001'] },
        { key: 'ABC-3', status: 'blocked' },
        { key: 'ABC-4', status: 'waiting', notify: ['W0000000001', 'U0000000002'] },
      ],
      { end: 'released', actor: 'host', reason: 'holder-idle' },
      ['ABC-1', 'ABC-2', 'ABC-3', 'ABC-4', 'ABC-5'],
    );
    expect(lines.slice(1)).toEqual([
      `${GROUP} ${LEFT} 4건 — 자동 QA 가 끝내지 못한 이슈`,
      `• ${link('ABC-2')} — 진행 중 · <@U0000000001>`,
      `• ${link('ABC-3')} — 막힘`,
      `• ${link('ABC-4')} — 대기 · <@W0000000001> <@U0000000002>`,
      `• ${link('ABC-5')} — 대기`,
    ]);
    // The settled issue names nobody: there is no second list.
    expect(text).not.toContain(ASKED);
  });

  it('a user group is mentioned as a group (subteam), a user as a user; the issues left come first, then the settled ones', async () => {
    const { lines } = await endRun(
      [
        { key: 'ABC-1', status: 'failed', notify: ['S0000000001'] },
        { key: 'ABC-2', status: 'blocked', notify: ['S0000000002', 'U0000000001'] },
        { key: 'ABC-3', status: 'skipped', notify: ['U0000000002', 'S0000000001'] },
      ],
      { end: 'done', actor: A },
    );
    expect(lines.slice(1)).toEqual([
      `${GROUP} ${LEFT} 1건 — 자동 QA 가 끝내지 못한 이슈`,
      `• ${link('ABC-2')} — 막힘 · <!subteam^S0000000002> <@U0000000001>`,
      `${ASKED} 2건 — 결과를 보고 다음 단계로 옮길 사람`,
      `• ${link('ABC-1')} — 실패 · <!subteam^S0000000001>`,
      `• ${link('ABC-3')} — 보류 · <@U0000000002> <!subteam^S0000000001>`,
    ]);
  });

  it("the lane group keeps its own rule: a run cancelled before it started calls no group — its issues' people are still named", async () => {
    const h = harness();
    let l = enter(emptyLedger(), B, ['ABC-9'], T0, null);
    l = enter(l, A, ['ABC-1', 'ABC-2'], T0);
    l = report(l, 'wq-2', { issues: [{ key: 'ABC-1', status: 'waiting', notify: ['U0000000001'] }] }, T0);
    await h.threads.sync(l);
    l = endEntry(l, { id: 'wq-2', end: 'cancelled', actor: A, reason: '배포 롤백' }, T0 + 1).ledger;
    await h.threads.sync(l);
    const results = h.posted.filter((p) => RESULT_MARK.test(p.text));
    expect(results).toHaveLength(1);
    expect(results[0].text.split('\n').slice(1)).toEqual([
      `${LEFT} 2건 — 자동 QA 가 끝내지 못한 이슈`,
      `• ${link('ABC-1')} — 대기 · <@U0000000001>`,
      `• ${link('ABC-2')} — 대기`,
    ]);
    expect(h.posted.some((p) => p.text.includes('subteam'))).toBe(false);
  });

  it('a run that names nobody gets, byte for byte, the reply it always got — one line, or the issues left under the group', async () => {
    const settled = await endRun(
      [
        { key: 'ABC-1', status: 'passed' },
        { key: 'ABC-2', status: 'failed' },
        { key: 'ABC-3', status: 'skipped' },
      ],
      { end: 'done', actor: A },
    );
    expect(unmarked(settled.text)).toBe(
      `*결과* [wq-1 NONCE result] — QA 완료 — 실패 1 · 1분. 끝난 이슈 3/3: 통과 1 · 실패 1 · 보류 1 · <${REPORT}|최종 QA 리포트>`,
    );
    const left = await endRun(
      [
        { key: 'ABC-1', status: 'passed' },
        { key: 'ABC-2', status: 'failed' },
        { key: 'ABC-3', status: 'blocked' },
        { key: 'ABC-4', status: 'waiting' },
      ],
      { end: 'released', actor: 'host', reason: 'holder-idle' },
      ['ABC-1', 'ABC-2', 'ABC-3', 'ABC-4', 'ABC-5'],
    );
    expect(unmarked(left.text)).toBe(
      [
        `*결과* [wq-1 NONCE result] — QA 중단 · 1분: 세션이 일을 하지 않음. 끝난 이슈 3/5: 통과 1 · 실패 1 · 막힘 1 · <${REPORT}|최종 QA 리포트>`,
        `${GROUP} ${LEFT} 3건 — 자동 QA 가 끝내지 못한 이슈`,
        `• ${link('ABC-3')} — 막힘`,
        `• ${link('ABC-4')} — 대기`,
        `• ${link('ABC-5')} — 대기`,
      ].join('\n'),
    );
  });

  it('people named and then cleared (`[]`) leave the reply as if nobody was ever named', async () => {
    const issues: Issue[] = [
      { key: 'ABC-1', status: 'failed' },
      { key: 'ABC-2', status: 'blocked' },
    ];
    const never = await endRun(issues, { end: 'done', actor: A });
    const h = harness();
    let l = enter(emptyLedger(), A, ['ABC-1', 'ABC-2'], T0);
    const named = issues.map((i) => ({ ...i, notify: ['U0000000001', 'S0000000001'] }));
    l = report(l, 'wq-1', { started: true, report: REPORT, issues: named }, T0);
    await h.threads.sync(l);
    l = report(l, 'wq-1', { issues: issues.map((i) => ({ ...i, notify: [] })) }, T0 + 1);
    l = endEntry(l, { id: 'wq-1', end: 'done', actor: A }, T0 + 60_000).ledger;
    await h.threads.sync(l);
    const cleared = h.posted.filter((p) => RESULT_MARK.test(p.text));
    expect(cleared).toHaveLength(1);
    expect(unmarked(cleared[0].text)).toBe(unmarked(never.text));
    expect(h.posted.some((p) => /U0000000001|S0000000001/.test(p.text))).toBe(false);
  });

  it('the root never carries them: every text it ever had is the same with or without people named — each is mentioned in the result reply only, once', async () => {
    const issues = (people: boolean): Issue[] => [
      { key: 'ABC-1', status: 'passed', ...(people ? { notify: ['U0000000001'] } : {}) },
      { key: 'ABC-2', status: 'failed', ...(people ? { notify: ['U0000000002', 'S0000000001'] } : {}) },
      { key: 'ABC-3', status: 'blocked', ...(people ? { notify: ['W0000000001'] } : {}) },
    ];
    const named = await endRun(issues(true), { end: 'done', actor: A });
    const nobody = await endRun(issues(false), { end: 'done', actor: A });
    // Posted when it lined up, edited when it started and reported (the people already named), edited when it ended.
    expect(rootTexts(named.h)).toHaveLength(3);
    expect(rootTexts(named.h)).toEqual(rootTexts(nobody.h));
    for (const text of rootTexts(named.h)) expect(text).not.toMatch(/<@|<!subteam/);
    // The start reply calls the lane's group and nobody else.
    const start = named.h.posted.filter((p) => START_MARK.test(p.text));
    expect(start).toHaveLength(1);
    expect(start[0].text).not.toMatch(/<@|S0000000001/);
    for (const mention of ['<@U0000000001>', '<@U0000000002>', '<!subteam^S0000000001>', '<@W0000000001>']) {
      const messages = named.h.posted.filter((p) => p.text.includes(mention));
      expect(messages.map((p) => RESULT_MARK.test(p.text))).toEqual([true]);
      expect(messages[0].text.split(mention)).toHaveLength(2);
    }
    // Another look, and a restart, send nothing more: nobody is called twice.
    const n = named.h.calls.length;
    await named.h.threads.sync(named.l);
    await named.h.make().sync(named.l);
    expect(named.h.calls.length).toBe(n);
  });

  it('an odd stored list (a ledger handed over without its reader) mentions only the IDs in it — never markup, never a throw', async () => {
    const h = harness();
    let l = enter(emptyLedger(), A, ['ABC-1', 'ABC-2', 'ABC-3'], T0);
    l = report(
      l,
      'wq-1',
      {
        started: true,
        issues: [
          { key: 'ABC-1', status: 'failed' },
          { key: 'ABC-2', status: 'blocked' },
          { key: 'ABC-3', status: 'passed' },
        ],
      },
      T0,
    );
    await h.threads.sync(l);
    l = endEntry(l, { id: 'wq-1', end: 'done', actor: A }, T0 + 60_000).ledger;
    const odd = JSON.parse(JSON.stringify(l)) as WorkQueueLedger;
    const stored = odd.records[0].progress?.issues as Array<{ notify?: unknown }>;
    stored[0].notify = ['<!channel>', 'U0000000001', 7, '<@U0000000002>', 'U0000000001'];
    stored[1].notify = '<!everyone>';
    stored[2].notify = ['<!here>', null];
    await h.threads.sync(odd);
    const results = h.posted.filter((p) => RESULT_MARK.test(p.text));
    expect(results).toHaveLength(1);
    expect(results[0].text.split('\n').slice(1)).toEqual([
      `${GROUP} ${LEFT} 1건 — 자동 QA 가 끝내지 못한 이슈`,
      `• ${link('ABC-2')} — 막힘`,
      // The passed issue's list reads as nobody: it is not asked about.
      `${ASKED} 1건 — 결과를 보고 다음 단계로 옮길 사람`,
      `• ${link('ABC-1')} — 실패 · <@U0000000001>`,
    ]);
    for (const p of h.posted) expect(p.text).not.toMatch(/<!channel>|<!everyone>|<!here>|U0000000002/);
  });
});

describe('LaneThreads — the model error that stopped a run is shown, verbatim', () => {
  const ERROR = 'API Error: Request rejected (429) · example';
  const SHOWN = `\`${ERROR}\``;
  /** 17:50 KST: T0 (14:20 KST) plus three and a half hours. */
  const RETRY_AT = T0 + 210 * 60_000;
  const LIVE_LINE = `:warning: 오류로 멈춤 — ${SHOWN} · 17:50 KST 자동 재개 (2/3)`;
  const updates = (h: ReturnType<typeof harness>) => h.calls.filter((c) => c.op === 'update').map((c) => c.text);
  /** A text with its per-thread nonce made fixed, so it can be compared whole. */
  const fixed = (text: string) => text.replace(/\[wq-1 [0-9a-f]{6}/g, '[wq-1 NONCE');

  /** wq-1 for ABC-1, started (its start call went out) and looked at once. */
  async function started(h: ReturnType<typeof harness>) {
    let l = enter(emptyLedger(), A, ['ABC-1'], T0);
    l = setProgress(l, { id: 'wq-1', actor: A, progress: { started: true } }, T0 + 1).ledger;
    await h.threads.sync(l);
    expect(h.posted.filter((p) => START_MARK.test(p.text))).toHaveLength(1);
    return l;
  }

  it('while it runs, the root says the run is stopped on the error and when it retries; the line goes when the error does', async () => {
    const h = harness();
    let l = await started(h);
    const before = (h.calls.find((c) => c.op === 'post' && !('threadTs' in c && c.threadTs)) as Call).text;
    l = setHolderError(l, 'wq-1', { text: ERROR, retryAt: RETRY_AT, attempt: 2, maxAttempts: 3, at: T0 + 2 });
    await h.threads.sync(l);
    const stopped = lastOf(updates(h)).split('\n');
    expect(stopped[0]).toContain('QA 진행 중');
    expect(stopped[1]).toBe(LIVE_LINE);
    expect(stopped.slice(2)).toEqual(before.split('\n').slice(1));
    l = setHolderError(l, 'wq-1', undefined);
    await h.threads.sync(l);
    expect(lastOf(updates(h))).toBe(before);
  });

  it('as much of the retry as is known: no count without both numbers, no time without one', async () => {
    const h = harness();
    let l = await started(h);
    l = setHolderError(l, 'wq-1', { text: ERROR, retryAt: RETRY_AT, at: T0 + 2 });
    await h.threads.sync(l);
    expect(lastOf(updates(h)).split('\n')[1]).toBe(`:warning: 오류로 멈춤 — ${SHOWN} · 17:50 KST 자동 재개`);
    l = setHolderError(l, 'wq-1', { text: ERROR, at: T0 + 3 });
    await h.threads.sync(l);
    expect(lastOf(updates(h)).split('\n')[1]).toBe(`:warning: 오류로 멈춤 — ${SHOWN}`);
  });

  it('given back while stopped on it: the closed root and the result reply say why and the last error — and call the group that was called to start', async () => {
    const h = harness();
    let l = await started(h);
    l = setHolderError(l, 'wq-1', { text: ERROR, retryAt: RETRY_AT, attempt: 2, maxAttempts: 3, at: T0 + 2 });
    await h.threads.sync(l);
    l = releaseByHost(l, [{ id: 'wq-1', reason: 'holder-idle', detail: ERROR }], T0 + 90 * 60_000).ledger;
    await h.threads.sync(l);
    const closed = lastOf(updates(h)).split('\n');
    expect(closed[0]).toContain('QA 중단 · 1시간 30분');
    expect(closed[1]).toBe(`세션이 일을 하지 않음 — 마지막 오류: ${SHOWN}`);
    expect(closed.join('\n')).not.toContain('오류로 멈춤');
    const results = h.posted.filter((p) => RESULT_MARK.test(p.text));
    expect(results).toHaveLength(1);
    expect(fixed(results[0].text).split('\n')).toEqual([
      `*결과* [wq-1 NONCE result] — QA 중단 · 1시간 30분: 세션이 일을 하지 않음 — 마지막 오류: ${SHOWN}. 끝난 이슈 0/1: 없음`,
      '<!subteam^S0QAGROUP1|qa-team> 수동 확인 필요 1건 — 자동 QA 가 끝내지 못한 이슈',
      '• <https://tracker.example/browse/ABC-1|ABC-1> — 대기',
    ]);
  });

  it('given back with no error: the closed root and the result reply are byte for byte what they were', async () => {
    const h = harness();
    let l = await started(h);
    l = releaseByHost(l, [{ id: 'wq-1', reason: 'holder-idle' }], T0 + 90 * 60_000).ledger;
    await h.threads.sync(l);
    expect(fixed(lastOf(updates(h)))).toBe(
      [
        ':warning: *2026-03-10 14:20 KST - deploy/staging QA 1.4.2 (0123456)* · QA 중단 · 1시간 30분',
        '총 1 건 / 케이스 집계 중 — 대기 1',
        '• <https://tracker.example/browse/ABC-1|ABC-1> — 대기',
        '<https://example.slack.com/archives/CWORK1/p1796040000000100|실행 스레드> · [wq-1 NONCE] acme/app 89abcde..0123456',
      ].join('\n'),
    );
    expect(fixed(lastOf(h.posted.filter((p) => RESULT_MARK.test(p.text))).text)).toBe(
      [
        '*결과* [wq-1 NONCE result] — QA 중단 · 1시간 30분: 세션이 일을 하지 않음. 끝난 이슈 0/1: 없음',
        '<!subteam^S0QAGROUP1|qa-team> 수동 확인 필요 1건 — 자동 QA 가 끝내지 못한 이슈',
        '• <https://tracker.example/browse/ABC-1|ABC-1> — 대기',
      ].join('\n'),
    );
  });

  it('the error keeps its own marks: _ * | stay, & < > are escaped — so it links nobody and notifies nobody', async () => {
    const h = harness();
    let l = await started(h);
    l = setHolderError(l, 'wq-1', { text: 'rate_limit_error:\n *quota* <!channel> a|b & c', at: T0 + 2 });
    await h.threads.sync(l);
    expect(lastOf(updates(h)).split('\n')[1]).toBe(
      ':warning: 오류로 멈춤 — `rate_limit_error: *quota* &lt;!channel&gt; a|b &amp; c`',
    );
  });

  it('an armed retry’s reason (kept unmasked by the session) shows its secrets masked, in the root and the result reply', async () => {
    const SECRETS = ['abc123def456', 'fixture123abc', 'abcdefghij', 'proj-zyx987wvu654'];
    const reason =
      'API Error: 401 upstream rejected token=abc123def456 · sent Bearer fixture123abc.def · ' +
      'sk-ant-oat01-abcdefghij rejected, then sk-proj-zyx987wvu654tsr';
    const masked =
      '`API Error: 401 upstream rejected [REDACTED] · sent [REDACTED] [REDACTED sk-ant-oat01-...ghij] rejected, ' +
      'then [REDACTED]`';
    const h = harness();
    let l = await started(h);
    // What the probe reads of a session whose retry is armed for this run (`src/index.ts`).
    const error = holderErrorOf(
      {
        sessionId: 'sess-1',
        state: 'MAIN',
        pendingRetryAt: RETRY_AT,
        pendingRetrySessionId: 'sess-1',
        pendingRetryDetail: { attempt: 2, maxAttempts: 3, reason },
        lastTurnError: { text: reason, at: T0 + 2 },
      },
      T0 + 2,
    );
    if (!error) throw new Error('no armed error');
    l = setHolderError(l, 'wq-1', { ...error, at: T0 + 2 });
    await h.threads.sync(l);
    expect(lastOf(updates(h)).split('\n')[1]).toBe(`:warning: 오류로 멈춤 — ${masked} · 17:50 KST 자동 재개 (2/3)`);
    l = releaseByHost(l, [{ id: 'wq-1', reason: 'holder-idle', detail: error.text }], T0 + 90 * 60_000).ledger;
    await h.threads.sync(l);
    expect(lastOf(updates(h)).split('\n')[1]).toBe(`세션이 일을 하지 않음 — 마지막 오류: ${masked}`);
    const results = h.posted.filter((p) => RESULT_MARK.test(p.text));
    expect(results).toHaveLength(1);
    expect(results[0].text.split('\n')[0]).toContain(`세션이 일을 하지 않음 — 마지막 오류: ${masked}.`);
    const shown = [...h.calls.map((c) => c.text), ...h.posted.map((p) => p.text)].join('\n');
    for (const secret of SECRETS) expect(shown).not.toContain(secret);
  });

  it('a key block in the error (longer than 500, its header and first bytes inside the shown 300) never reaches the ledger or Slack — through the host’s stamp and release', async () => {
    // Assembled at load time: a complete key header in a source blob reads as a leaked key to every scanner.
    const dashes = '-'.repeat(5);
    const body = Array.from({ length: 9 }, (_, i) => `KEYBYTES${String(i).padStart(2, '0')}${'Q'.repeat(54)}`);
    const pem = `${dashes}BEGIN PRIVATE KEY${dashes}\n${body.join('\n')}\n${dashes}END PRIVATE KEY${dashes}`;
    expect(pem.length).toBeGreaterThan(500);
    const message = `upstream rejected the service account: ${pem}`;
    // Unmasked, the first key bytes would be inside the 300 chars a line shows (whitespace collapsed).
    expect(message.replace(/\s+/g, ' ').slice(0, 300)).toContain('KEYBYTES00');
    const h = harness();
    const store = new MemoryWorkQueueStore();
    store.mutate((l) => ({ ledger: enter(l, A, ['ABC-1'], T0), result: undefined }));
    store.mutate((l) => setProgress(l, { id: 'wq-1', actor: A, progress: { started: true } }, T0 + 1));
    // A session whose retry is armed for this run (its reason from retryReasonLine), the turn's error kept unmasked
    // (one saved before the executor masked it) — the worst a probe can read.
    const session: RetryMarkers = {
      sessionId: 'sess-1',
      state: 'MAIN',
      activityState: 'idle',
      pendingRetryAt: RETRY_AT,
      pendingRetrySessionId: 'sess-1',
      pendingRetryDetail: { attempt: 1, maxAttempts: 3, reason: retryReasonLine(new Error(message)) },
      lastTurnError: { text: message, at: T0 + 2 },
    };
    const hostPosts: string[] = [];
    const host = new WorkQueueHost({
      store,
      probe: () => ({
        exists: true,
        activity: 'idle',
        activityChangedAt: T0 + 2,
        lastError: holderErrorOf(session, h.clock.now),
      }),
      deliver: () => undefined,
      post: async (_holder, text) => {
        hostPosts.push(text);
      },
      now: () => h.clock.now,
    });
    // The whole block masked as one: a split one would leave its header, or bytes, behind.
    const masked = 'upstream rejected the service account: [REDACTED]';
    const shown = `\`${masked}\``;
    await h.threads.sync(store.read());
    h.clock.now = T0 + 3;
    host.sweep();
    // The stamp (it leaves the ledger with the entry, so it is looked at now).
    expect(store.read().entries[0].holderError).toEqual({
      text: masked,
      retryAt: RETRY_AT,
      attempt: 1,
      maxAttempts: 3,
      at: T0 + 3,
    });
    const stamped = JSON.stringify(store.read());
    await h.threads.sync(store.read());
    expect(lastOf(updates(h)).split('\n')[1]).toBe(`:warning: 오류로 멈춤 — ${shown} · 17:50 KST 자동 재개 (1/3)`);
    h.clock.now = T0 + 3 + WORK_QUEUE_IDLE_GRACE_MS;
    host.sweep();
    expect(store.read().records.slice(-1)[0]).toMatchObject({ reason: 'holder-idle', detail: masked });
    await h.threads.sync(store.read());
    // The closed root, the result reply and the run thread's ⏹ line each say the masked error.
    const closed = lastOf(updates(h)).split('\n');
    expect(closed[0]).toContain('QA 중단');
    expect(closed[1]).toBe(`세션이 일을 하지 않음 — 마지막 오류: ${shown}`);
    const results = h.posted.filter((p) => RESULT_MARK.test(p.text));
    expect(results).toHaveLength(1);
    expect(results[0].text.split('\n')[0]).toContain(`세션이 일을 하지 않음 — 마지막 오류: ${shown}.`);
    expect(hostPosts).toHaveLength(1);
    expect(hostPosts[0]).toContain(` — 마지막 오류: ${shown}`);
    const ledger = [stamped, JSON.stringify(store.read()), JSON.stringify(session.pendingRetryDetail)].join('\n');
    const slack = [...h.calls.map((c) => c.text), ...h.posted.map((p) => p.text), ...hostPosts].join('\n');
    expect(slack).toContain('[REDACTED]');
    for (const text of [ledger, slack]) {
      expect(text).not.toContain('KEYBYTES');
      expect(text).not.toContain('QQQQQQQQ');
      expect(text).not.toContain('PRIVATE KEY');
    }
  });

  it('a root closed as 기록 없음 does not keep the live error line it last showed', async () => {
    const h = harness();
    let l = await started(h);
    l = setHolderError(l, 'wq-1', { text: ERROR, retryAt: RETRY_AT, attempt: 2, maxAttempts: 3, at: T0 + 2 });
    await h.threads.sync(l);
    expect(lastOf(updates(h))).toContain(LIVE_LINE);
    await h.threads.sync({ ...emptyLedger(), seq: 300 });
    const closed = lastOf(updates(h));
    expect(closed).toContain('QA 종료 (기록 없음)');
    expect(closed).not.toContain('오류로 멈춤');
    expect(closed).not.toContain(ERROR);
  });

  it('an odd stored error (the ledger reads extras without checking them) is not shown and stops nothing', async () => {
    const h = harness();
    let l = await started(h);
    const odd = (x: object) => x as never;
    l = { ...l, entries: [{ ...l.entries[0], holderError: odd({ text: 42 }) }] };
    await h.threads.sync(l);
    expect(updates(h)).toEqual([]);
    l = releaseByHost(l, [{ id: 'wq-1', reason: 'holder-idle' }], T0 + 60_000).ledger;
    l = { ...l, records: [{ ...l.records[0], detail: odd({ not: 'text' }) }] };
    await h.threads.sync(l);
    expect(lastOf(updates(h))).toContain('QA 중단');
    expect(lastOf(updates(h))).not.toContain('마지막 오류');
    expect(h.posted.filter((p) => RESULT_MARK.test(p.text))).toHaveLength(1);
  });
});

describe('LaneThreads — the mention follows the real start', () => {
  it('a run that started and ended between two looks still mentions the group once, before its result', async () => {
    const h = harness();
    let l = enter(emptyLedger(), B, ['ABC-9'], T0, null);
    l = enter(l, A, ['ABC-1'], T0);
    await h.threads.sync(l);
    l = endEntry(l, { id: l.entries[0].id, end: 'done', actor: B }, T0 + 1).ledger;
    const id = l.entries[0].id;
    l = setProgress(
      l,
      { id, actor: A, progress: { started: true, issues: [{ key: 'ABC-1', status: 'passed' }] } },
      T0 + 2,
    ).ledger;
    l = endEntry(l, { id, end: 'done', actor: A }, T0 + 3).ledger;
    await h.threads.sync(l);
    const replies = h.calls.filter((c) => c.op === 'post' && (c as { threadTs?: string }).threadTs);
    expect(replies.map((c) => c.text.slice(0, 20))).toEqual([
      expect.stringContaining('<!subteam'),
      expect.stringContaining('*결과*'),
    ]);
  });
});

describe('LaneThreads — no second root, no endless open thread', () => {
  it('a closed thread whose record is still in the ledger is not posted again, even after 15 days', async () => {
    const h = harness();
    let l = enter(emptyLedger(), A, ['ABC-1'], T0);
    await h.threads.sync(l);
    l = endEntry(l, { id: l.entries[0].id, end: 'done', actor: A }, T0 + 1).ledger;
    await h.threads.sync(l);
    const n = h.calls.length;
    h.clock.now = T0 + 15 * 24 * 60 * 60_000;
    await h.threads.sync(l);
    await h.threads.sync(l);
    expect(h.calls.length).toBe(n);
  });

  it('an open thread whose record left the ledger (rotation) is closed as 기록 없음', async () => {
    const h = harness();
    const l = enter(emptyLedger(), A, ['ABC-1'], T0);
    await h.threads.sync(l);
    // A fresh, never-used ledger says nothing: no close.
    await h.threads.sync(emptyLedger());
    expect(h.calls.filter((c) => c.op === 'update')).toHaveLength(0);
    // A used ledger whose records no longer hold wq-1 (200-record rotation): closed.
    await h.threads.sync({ ...emptyLedger(), seq: 300 });
    expect(lastOf(h.calls.filter((c) => c.op === 'update')).text).toContain('QA 종료 (기록 없음)');
    expect(lastOf(h.calls).text).toContain('기록이 남아 있지 않아');
    expect(h.saved()?.threads['wq-1']).toMatchObject({ phase: 'closed' });
  });

  it('a lost post answer is found in Slack after a restart, never posted twice', async () => {
    const h = harness();
    h.fail.lostAnswer = 1;
    const l = enter(emptyLedger(), B, ['ABC-1'], T0);
    await h.threads.sync(l);
    // The process "restarts": a new LaneThreads reads the stored intent.
    await h.make().sync(l);
    expect(h.posted.filter((p) => !p.threadTs)).toHaveLength(1);
    expect(h.saved()?.threads['wq-1']).toMatchObject({ ts: '1796050000.000001' });
  });

  it('an unreadable thread map stops all posting (never replaced by an empty one) until it reads again', async () => {
    const h = harness();
    const l = enter(emptyLedger(), A, ['ABC-1'], T0);
    await h.threads.sync(l);
    const again = h.make();
    h.storeFail.load = true;
    await again.sync(l);
    expect(h.calls.filter((c) => c.op === 'post' && !(c as { threadTs?: string }).threadTs)).toHaveLength(1);
    h.storeFail.load = false;
    await again.sync(l);
    expect(h.calls.filter((c) => c.op === 'post' && !(c as { threadTs?: string }).threadTs)).toHaveLength(1);
  });

  it('a refused save holds back new messages (the intent could not be kept), then they go out once', async () => {
    const h = harness();
    await h.threads.sync(emptyLedger());
    h.storeFail.save = 1;
    const l = enter(emptyLedger(), A, ['ABC-1'], T0);
    await h.threads.sync(l);
    expect(h.calls).toEqual([]);
    await h.threads.sync(l);
    expect(h.calls.filter((c) => c.op === 'post' && !(c as { threadTs?: string }).threadTs)).toHaveLength(1);
  });

  it('a Slack error that will not pass (root deleted) closes the thread instead of retrying forever', async () => {
    const h = harness();
    let l = enter(emptyLedger(), A, ['ABC-1'], T0);
    await h.threads.sync(l);
    l = setProgress(l, { id: 'wq-1', actor: A, progress: { cases: 2 } }, T0 + 1).ledger;
    h.fail.updateError = 'message_not_found';
    const before = h.attempts.update;
    await h.threads.sync(l);
    await h.threads.sync(l);
    await h.threads.sync(l);
    expect(h.attempts.update - before).toBe(1);
    expect(h.saved()?.threads['wq-1']).toMatchObject({ phase: 'closed' });
  });
});

describe('LaneThreads — who may announce, and lanes that change', () => {
  it('a holder who may not announce in the lane gets no thread; one on the lane allow list does', async () => {
    const h = harness({ mayAnnounce: (user) => user.startsWith('env:') });
    await h.threads.sync(enter(emptyLedger(), A, ['ABC-1'], T0));
    expect(h.calls).toEqual([]);
    const h2 = harness({
      mayAnnounce: () => false,
      config: { 'qa-staging': { channel: 'C0QATHRD01', allow: ['U1'] } },
    });
    await h2.threads.sync(enter(emptyLedger(), A, ['ABC-1'], T0));
    expect(h2.calls.filter((c) => c.op === 'post' && !(c as { threadTs?: string }).threadTs)).toHaveLength(1);
  });

  it('a lane taken out of the config opens nothing new but still closes the thread it had', async () => {
    const h = harness();
    let l = enter(emptyLedger(), A, ['ABC-1'], T0);
    await h.threads.sync(l);
    h.cfg.current = {};
    l = endEntry(l, { id: 'wq-1', end: 'done', actor: A }, T0 + 60_000).ledger;
    l = enter(l, B, ['ABC-2'], T0 + 61_000);
    await h.threads.sync(l);
    expect(h.saved()?.threads['wq-1']).toMatchObject({ phase: 'closed' });
    expect(h.calls.filter((c) => c.op === 'post' && !(c as { threadTs?: string }).threadTs)).toHaveLength(1);
  });

  it('a lane added later does not flood its channel with the records it already had', async () => {
    const h = harness({ config: { 'qa-other': { channel: 'C0OTHER001' } } });
    await h.threads.sync(emptyLedger());
    let l = enter(emptyLedger(), A, ['ABC-1'], T0);
    l = endEntry(l, { id: 'wq-1', end: 'done', actor: A }, T0 + 1).ledger;
    h.clock.now = T0 + 10_000;
    h.cfg.current = { ...CONFIG, 'qa-other': { channel: 'C0OTHER001' } };
    await h.threads.sync(l);
    expect(h.calls).toEqual([]);
  });
});

describe('LaneThreads — R2: green only when all passed; first lane; own messages', () => {
  it('every issue skipped is not a green finish', async () => {
    const h = harness();
    let l = enter(emptyLedger(), A, ['ABC-1'], T0);
    l = setProgress(
      l,
      { id: 'wq-1', actor: A, progress: { started: true, issues: [{ key: 'ABC-1', status: 'skipped' }] } },
      T0,
    ).ledger;
    await h.threads.sync(l);
    l = endEntry(l, { id: 'wq-1', end: 'done', actor: A }, T0 + 60_000).ledger;
    await h.threads.sync(l);
    const root = lastOf(h.calls.filter((c) => c.op === 'update')).text;
    expect(root).toContain('QA 완료 — 보류 1');
    expect(root).not.toContain(':white_check_mark:');
  });

  it('a skip alone is no evidence of a start: no mention, 미실행 at the end', async () => {
    const h = harness();
    let l = enter(emptyLedger(), A, ['ABC-1'], T0);
    l = setProgress(
      l,
      { id: 'wq-1', actor: A, progress: { issues: [{ key: 'ABC-1', status: 'skipped' }] } },
      T0,
    ).ledger;
    await h.threads.sync(l);
    l = endEntry(l, { id: 'wq-1', end: 'done', actor: A, reason: 'lock busy' }, T0 + 1).ledger;
    await h.threads.sync(l);
    expect(h.calls.some((c) => c.text.includes('subteam'))).toBe(false);
    expect(lastOf(h.calls.filter((c) => c.op === 'update')).text).toContain('QA 미실행');
  });

  it('switching the first lane on later does not announce the batches that ended before', async () => {
    const h = harness({ config: {} });
    await h.threads.sync(emptyLedger());
    let l = enter(emptyLedger(), A, ['ABC-1'], T0 + 1);
    l = endEntry(l, { id: 'wq-1', end: 'done', actor: A }, T0 + 2).ledger;
    h.clock.now = T0 + 10_000;
    h.cfg.current = CONFIG;
    await h.threads.sync(l);
    expect(h.calls).toEqual([]);
  });

  it('a result reply whose answer was lost is found, not sent again — also for a 기록 없음 close', async () => {
    const h = harness();
    let l = enter(emptyLedger(), A, ['ABC-1'], T0);
    l = setProgress(l, { id: 'wq-1', actor: A, progress: { started: true } }, T0).ledger;
    await h.threads.sync(l);
    h.fail.lostAnswer = 1;
    await h.threads.sync({ ...emptyLedger(), seq: 300 });
    await h.threads.sync({ ...emptyLedger(), seq: 300 });
    expect(h.posted.filter((p) => p.text.includes('result]'))).toHaveLength(1);
  });

  it("marks carry a per-thread nonce, so two hosts with the same wq-1 never take each other's message", async () => {
    const h = harness();
    await h.threads.sync(enter(emptyLedger(), A, ['ABC-1'], T0));
    expect(h.posted[0].text).toMatch(/\[wq-1 [0-9a-f]{6}\]/);
  });
});

describe('LaneThreads — R3: the start is the held run saying so; ends match the batch', () => {
  it('a waiting entry that reports earlier outcomes (a resume) mentions nobody; the mention goes once when it holds the lane and starts', async () => {
    const h = harness();
    let l = enter(emptyLedger(), B, ['ABC-9'], T0);
    l = enter(l, A, ['ABC-1', 'ABC-2'], T0 + 1);
    const id = l.entries[1].id;
    l = setProgress(
      l,
      { id, actor: A, progress: { started: true, total: 2, issues: [{ key: 'ABC-1', status: 'passed' }] } },
      T0 + 2,
    ).ledger;
    await h.threads.sync(l);
    // Every call in the channel: B's batch never started, so its result reply (nothing reported) calls nobody either.
    const mentions = () => h.posted.filter((p) => p.text.includes('subteam'));
    expect(mentions()).toEqual([]);
    expect(lastOf(h.posted.filter((p) => !p.threadTs && p.text.includes(`[${id} `))).text).toContain('QA 대기');
    l = endEntry(l, { id: l.entries[0].id, end: 'done', actor: B }, T0 + 3).ledger;
    l = markNotified(l, id, T0 + 4);
    await h.threads.sync(l);
    expect(mentions()).toEqual([]);
    l = setProgress(l, { id, actor: A, progress: { started: true } }, T0 + 5).ledger;
    await h.threads.sync(l);
    await h.threads.sync(l);
    expect(mentions()).toHaveLength(1);
    expect(mentions()[0].text).toMatch(START_MARK);
    expect(mentions()[0].text).toContain(`[${id} `);
  });

  it('a held run that reports earlier outcomes before it starts does not call the group yet', async () => {
    const h = harness();
    let l = enter(emptyLedger(), A, ['ABC-1', 'ABC-2'], T0);
    l = setProgress(
      l,
      {
        id: 'wq-1',
        actor: A,
        progress: {
          total: 2,
          issues: [
            { key: 'ABC-1', status: 'passed' },
            { key: 'ABC-2', status: 'waiting' },
          ],
        },
      },
      T0 + 1,
    ).ledger;
    await h.threads.sync(l);
    expect(h.posted.some((p) => p.text.includes('subteam'))).toBe(false);
    l = setProgress(
      l,
      { id: 'wq-1', actor: A, progress: { issues: [{ key: 'ABC-2', status: 'running' }] } },
      T0 + 2,
    ).ledger;
    await h.threads.sync(l);
    expect(h.posted.filter((p) => p.text.includes('subteam'))).toHaveLength(1);
  });

  it('a root opened for a run that had already ended never calls the group — not even after its answer was lost and the host restarted; its result still lists what is left', async () => {
    const h = harness();
    let l = enter(emptyLedger(), A, ['ABC-1'], T0);
    l = setProgress(l, { id: 'wq-1', actor: A, progress: { started: true } }, T0 + 1).ledger;
    l = endEntry(l, { id: 'wq-1', end: 'done', actor: A }, T0 + 2).ledger;
    h.fail.lostAnswer = 1;
    await h.threads.sync(l);
    const again = h.make();
    await again.sync(l);
    expect(h.posted.some((p) => START_MARK.test(p.text))).toBe(false);
    expect(h.posted.filter((p) => !p.threadTs)).toHaveLength(1);
    const results = h.posted.filter((p) => p.text.includes('result]'));
    expect(results).toHaveLength(1);
    expect(results[0].text).toContain('수동 확인 필요 1건');
    expect(h.posted.some((p) => p.text.includes('subteam'))).toBe(false);
  });

  it('a stored thread with no run key is never taken for a new batch, even with the same header', async () => {
    const h = harness({ mayAnnounce: (user) => user === 'U1' });
    await h.threads.sync(enter(emptyLedger(), A, ['ABC-1'], T0));
    // A record kept without a run key (the store's own copy): a restart reads it back as it is.
    delete (h.saved() as LaneThreadState).threads['wq-1'].run;
    const again = h.make();
    const fresh = enter(emptyLedger(), B, ['ABC-2'], T0 + 1_000);
    await again.sync(fresh);
    await again.sync(fresh);
    const roots = h.posted.filter((p) => !p.threadTs);
    expect(roots).toHaveLength(1);
    expect(h.calls.some((c) => c.text.includes('ABC-2'))).toBe(false);
    expect(h.calls.some((c) => c.op === 'update' && c.ts === roots[0].ts && c.text.includes('기록 없음'))).toBe(true);
  });

  it('one batch size everywhere: the larger of the reported total and the issues named', async () => {
    const h = harness();
    let l = enter(emptyLedger(), A, ['ABC-1', 'ABC-2'], T0);
    l = setProgress(
      l,
      {
        id: 'wq-1',
        actor: A,
        progress: {
          started: true,
          total: 1,
          issues: [
            { key: 'ABC-1', status: 'passed' },
            { key: 'ABC-2', status: 'passed' },
          ],
        },
      },
      T0 + 1,
    ).ledger;
    await h.threads.sync(l);
    l = endEntry(l, { id: 'wq-1', end: 'done', actor: A }, T0 + 60_000).ledger;
    await h.threads.sync(l);
    const root = lastOf(h.calls.filter((c) => c.op === 'update')).text;
    expect(root).toContain('총 2 건');
    expect(h.posted.find((p) => p.text.includes('subteam'))?.text).toContain('총 2 건');
    expect(lastOf(h.posted).text).toContain('끝난 이슈 2/2');
  });

  it('a config that cannot be read yet posts nothing and keeps when each lane was switched on', async () => {
    const h = harness();
    await h.threads.sync(emptyLedger());
    const lanes = { ...h.saved()?.lanes };
    const slackCalls: string[] = [];
    let saves = 0;
    const threads = new LaneThreads({
      config: () => {
        throw new Error('config.json unreadable');
      },
      slack: {
        post: async () => {
          slackCalls.push('post');
          return { ts: '1.1' };
        },
        update: async () => {
          slackCalls.push('update');
        },
        permalink: async () => {
          slackCalls.push('permalink');
          return null;
        },
        findOwn: async () => {
          slackCalls.push('findOwn');
          return undefined;
        },
      },
      store: {
        load: () => JSON.parse(JSON.stringify(h.saved())),
        save: () => {
          saves++;
        },
      },
      now: () => T0 + 60_000,
      mayAnnounce: () => true,
    });
    await threads.sync(enter(emptyLedger(), A, ['ABC-1'], T0 + 1));
    expect(slackCalls).toEqual([]);
    expect(saves).toBe(0);
    expect(h.saved()?.lanes).toEqual(lanes);
  });

  it('a lane switched off and on again does not announce the batches that ended while it was off', async () => {
    const h = harness();
    await h.threads.sync(emptyLedger());
    h.cfg.current = {};
    h.clock.now = T0 + 10_000;
    await h.threads.sync(emptyLedger());
    let l = enter(emptyLedger(), A, ['ABC-1'], T0 + 20_000);
    l = endEntry(l, { id: 'wq-1', end: 'done', actor: A }, T0 + 30_000).ledger;
    h.clock.now = T0 + 40_000;
    await h.threads.sync(l);
    h.cfg.current = CONFIG;
    h.clock.now = T0 + 50_000;
    await h.threads.sync(l);
    expect(h.calls).toEqual([]);
  });

  it('fewer issues reported than the batch holds is not a green finish', async () => {
    const h = harness();
    let l = enter(emptyLedger(), A, ['ABC-1'], T0);
    l = setProgress(
      l,
      { id: 'wq-1', actor: A, progress: { started: true, total: 2, issues: [{ key: 'ABC-1', status: 'passed' }] } },
      T0 + 1,
    ).ledger;
    await h.threads.sync(l);
    l = endEntry(l, { id: 'wq-1', end: 'done', actor: A }, T0 + 60_000).ledger;
    await h.threads.sync(l);
    const root = lastOf(h.calls.filter((c) => c.op === 'update')).text;
    expect(root).toContain('QA 미완');
    expect(root).toContain('미보고 1');
    expect(root).not.toContain(':white_check_mark:');
    expect(lastOf(h.posted).text).toContain('끝난 이슈 1/2');
  });

  it('a root first posted after its run ended (an earlier post refused, nothing found) never calls the group; its result still lists what is left', async () => {
    const h = harness();
    let l = enter(emptyLedger(), A, ['ABC-1'], T0);
    l = setProgress(l, { id: 'wq-1', actor: A, progress: { started: true } }, T0 + 1).ledger;
    h.fail.post = 1;
    await h.threads.sync(l);
    expect(h.posted).toEqual([]);
    l = endEntry(l, { id: 'wq-1', end: 'done', actor: A }, T0 + 2).ledger;
    await h.make().sync(l);
    expect(h.posted.some((p) => START_MARK.test(p.text))).toBe(false);
    expect(h.posted.filter((p) => !p.threadTs)).toHaveLength(1);
    const results = h.posted.filter((p) => p.text.includes('result]'));
    expect(results).toHaveLength(1);
    expect(results[0].text).toContain('수동 확인 필요 1건');
    expect(h.posted.some((p) => p.text.includes('subteam'))).toBe(false);
  });

  it('a run is told apart by when it lined up and its own thread, not by the header: same minute, same deploy, new ledger', async () => {
    const h = harness({ mayAnnounce: (user) => user === 'U1' });
    await h.threads.sync(enter(emptyLedger(), A, ['ABC-1'], T0));
    const fresh = enter(emptyLedger(), B, ['ABC-2'], T0 + 1_000);
    await h.threads.sync(fresh);
    await h.threads.sync(fresh);
    const roots = h.posted.filter((p) => !p.threadTs);
    expect(roots).toHaveLength(1);
    expect(h.calls.some((c) => c.text.includes('ABC-2'))).toBe(false);
    expect(h.calls.some((c) => c.op === 'update' && c.ts === roots[0].ts && c.text.includes('기록 없음'))).toBe(true);
  });

  it('a ledger made anew (wq-1 again) gives the new batch its own thread; the old one is left as it was', async () => {
    const h = harness();
    let l = enter(emptyLedger(), A, ['ABC-1'], T0);
    await h.threads.sync(l);
    l = endEntry(l, { id: 'wq-1', end: 'done', actor: A }, T0 + 60_000).ledger;
    await h.threads.sync(l);
    const before = h.posted.length;
    h.clock.now = T0 + 3_600_000;
    const fresh = enter(emptyLedger(), B, ['ABC-2'], T0 + 3_600_000);
    await h.threads.sync(fresh);
    await h.threads.sync(fresh);
    const roots = h.posted.filter((p) => !p.threadTs);
    expect(roots).toHaveLength(2);
    expect(roots[1].text).toContain('ABC-2');
    expect(h.posted.slice(before).filter((p) => p.threadTs)).toEqual([]);
  });

  it('an open thread whose id a new ledger reuses is closed as 기록 없음 under its own marks, and the new batch opens its own', async () => {
    const h = harness();
    await h.threads.sync(enter(emptyLedger(), A, ['ABC-1'], T0));
    h.clock.now = T0 + 3_600_000;
    const fresh = enter(emptyLedger(), B, ['ABC-2'], T0 + 3_600_000);
    await h.threads.sync(fresh);
    await h.threads.sync(fresh);
    const roots = h.posted.filter((p) => !p.threadTs);
    expect(roots).toHaveLength(2);
    const closing = h.posted.filter((p) => p.threadTs === roots[0].ts);
    expect(closing).toHaveLength(1);
    expect(closing[0].text).toMatch(/\[wq-1 [0-9a-f]{6} result\]/);
    expect(h.calls.some((c) => c.op === 'update' && c.ts === roots[0].ts && c.text.includes('기록 없음'))).toBe(true);
  });
});

describe('LaneThreads — Slack asked to wait (Retry-After)', () => {
  it('no lane-thread call of any kind until the wait passes — not for this run, not for the next; then one root each', async () => {
    const h = harness();
    let l = enter(emptyLedger(), A, ['ABC-1'], T0);
    l = enter(l, B, ['ABC-2'], T0);
    h.fail.next.post = rateLimited(120);
    await h.threads.sync(l);
    expect(h.attempts.post).toBe(1);
    const waited = { ...h.attempts };
    for (const at of [30_000, 60_000, 119_000]) {
      h.clock.now = T0 + at;
      await h.threads.sync(l);
    }
    expect(h.attempts).toEqual(waited);
    expect(h.posted).toEqual([]);
    h.clock.now = T0 + 120_000;
    await h.threads.sync(l);
    const roots = h.posted.filter((p) => !p.threadTs);
    expect(roots).toHaveLength(2);
    expect(roots.filter((p) => p.text.includes('ABC-1'))).toHaveLength(1);
    expect(roots.filter((p) => p.text.includes('ABC-2'))).toHaveLength(1);
  });

  it('a start reply Slack refused with a wait goes out once, after the wait — one mention', async () => {
    const h = harness();
    let l = enter(emptyLedger(), A, ['ABC-1'], T0);
    await h.threads.sync(l);
    l = setProgress(l, { id: 'wq-1', actor: A, progress: { started: true } }, T0 + 1).ledger;
    h.fail.next.post = rateLimited(30);
    await h.threads.sync(l);
    const waited = { ...h.attempts };
    h.clock.now = T0 + 10_000;
    await h.threads.sync(l);
    expect(h.attempts).toEqual(waited);
    h.clock.now = T0 + 31_000;
    await h.threads.sync(l);
    expect(h.posted.filter((p) => p.text.includes('subteam'))).toHaveLength(1);
  });

  it('an update Slack refused with a wait is not tried again before it passes', async () => {
    const h = harness();
    let l = enter(emptyLedger(), A, ['ABC-1'], T0);
    await h.threads.sync(l);
    l = setProgress(l, { id: 'wq-1', actor: A, progress: { cases: 4 } }, T0 + 1).ledger;
    h.fail.next.update = rateLimited(45);
    await h.threads.sync(l);
    h.clock.now = T0 + 44_000;
    await h.threads.sync(l);
    expect(h.attempts.update).toBe(1);
    h.clock.now = T0 + 45_000;
    await h.threads.sync(l);
    expect(h.attempts.update).toBe(2);
    expect(lastOf(h.calls).text).toContain('총 4 케이스');
  });
});

describe('LaneThreads — a run is told by its run key, deploy or not', () => {
  it('a new ledger whose wq-1 has no deploy still closes the open thread of the old wq-1 as 기록 없음', async () => {
    const h = harness();
    await h.threads.sync(enter(emptyLedger(), A, ['ABC-1'], T0));
    h.clock.now = T0 + 3_600_000;
    const fresh = enter(emptyLedger(), B, ['ABC-2'], T0 + 3_600_000, null);
    await h.threads.sync(fresh);
    const roots = h.posted.filter((p) => !p.threadTs);
    expect(roots).toHaveLength(1);
    expect(h.calls.some((c) => c.op === 'update' && c.ts === roots[0].ts && c.text.includes('기록 없음'))).toBe(true);
    expect(
      h.posted.filter((p) => p.threadTs === roots[0].ts && /\[wq-1 [0-9a-f]{6} result\]/.test(p.text)),
    ).toHaveLength(1);
  });

  it('the same for an ended record without a deploy that reuses the id', async () => {
    const h = harness();
    await h.threads.sync(enter(emptyLedger(), A, ['ABC-1'], T0));
    h.clock.now = T0 + 3_600_000;
    let fresh = enter(emptyLedger(), B, ['ABC-2'], T0 + 3_600_000, null);
    fresh = endEntry(fresh, { id: 'wq-1', end: 'done', actor: B }, T0 + 3_600_001).ledger;
    expect(fresh.entries).toEqual([]);
    await h.threads.sync(fresh);
    const roots = h.posted.filter((p) => !p.threadTs);
    expect(roots).toHaveLength(1);
    expect(h.calls.some((c) => c.op === 'update' && c.ts === roots[0].ts && c.text.includes('기록 없음'))).toBe(true);
    expect(h.saved()?.threads['wq-1']).toBeUndefined();
  });
});

describe('laneThreadFileStore — a stored map of the wrong kind is unreadable', () => {
  it('threads or lanes stored as a list are refused (no backup → posting pauses, the file is never replaced)', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lane-threads-store-'));
    try {
      for (const bad of [
        { version: 1, since: T0, threads: [] },
        { version: 1, since: T0, lanes: [], threads: {} },
      ]) {
        const file = path.join(dir, 'work-queue-threads.json');
        fs.writeFileSync(file, JSON.stringify(bad));
        const store = laneThreadFileStore(file, () => {});
        expect(() => store.load()).toThrow();
        const h = harness();
        const threads = new LaneThreads({
          config: () => CONFIG,
          slack: h.slack,
          store,
          now: () => T0,
          mayAnnounce: () => true,
        });
        await threads.sync(enter(emptyLedger(), A, ['ABC-1'], T0));
        expect(h.attempts).toEqual({ post: 0, update: 0, permalink: 0, findOwn: 0 });
        expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(bad);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('LaneThreads — a lane named like an Object member is only a name', () => {
  it('a run in lane "constructor" or "__proto__" that no config names opens nothing, and the stored state reads back', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lane-threads-own-'));
    try {
      const store = laneThreadFileStore(path.join(dir, 'work-queue-threads.json'), () => {});
      const h = harness();
      const threads = new LaneThreads({
        config: () => ({ ...CONFIG }),
        slack: h.slack,
        store,
        now: () => T0,
        mayAnnounce: () => true,
      });
      const base = enter(emptyLedger(), A, ['ABC-1'], T0);
      for (const queue of ['constructor', '__proto__']) {
        await threads.sync({ ...base, entries: base.entries.map((e) => ({ ...e, queue })) });
      }
      expect(h.attempts).toEqual({ post: 0, update: 0, permalink: 0, findOwn: 0 });
      const state = store.load();
      expect(Object.keys(state?.threads ?? {})).toEqual([]);
      expect(Object.keys(state?.lanes ?? {})).toEqual(['qa-staging']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a lane configured as "constructor" is kept like any other: switched on when configured, one root per run', async () => {
    const h = harness({ config: { constructor: { channel: 'C0X000001' } } });
    await h.threads.sync(emptyLedger());
    expect(h.saved()?.lanes).toEqual({ constructor: T0 });
    const r = enterQueue(emptyLedger(), { queue: 'constructor', keys: ['ABC-1'], holder: A, deploy: DEPLOY }, T0);
    await h.threads.sync(r.ledger);
    expect(h.posted.filter((p) => !p.threadTs)).toEqual([expect.objectContaining({ channel: 'C0X000001' })]);
  });
});

describe('laneThreadFileStore — a thread record of the wrong shape is unreadable', () => {
  const good = {
    queue: 'qa-staging',
    channel: 'C0QATHRD01',
    header: 'h',
    nonce: 'abc123',
    run: '1:C1:1.1',
    phase: 'opening',
    started: false,
    resulted: false,
    text: '',
    openedAt: T0,
    updatedAt: T0,
  };
  const stateWith = (patch: Record<string, unknown>) => ({
    version: 1,
    since: T0,
    lanes: { 'qa-staging': T0 },
    threads: { 'wq-1': { ...good, ...patch } },
  });

  it('a well-formed record reads', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lane-threads-shape-'));
    try {
      const file = path.join(dir, 'work-queue-threads.json');
      fs.writeFileSync(
        file,
        JSON.stringify(stateWith({ ts: '1.2', startIntent: true, runLink: 'https://x.example/r' })),
      );
      expect(laneThreadFileStore(file, () => {}).load()?.threads['wq-1']).toMatchObject({ ts: '1.2' });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('missing or non-numeric times, an unknown phase, or a field of the wrong type fall back to the backup, else pause', async () => {
    const bad: Array<Record<string, unknown>> = [
      { openedAt: undefined },
      { openedAt: 'x' },
      { updatedAt: null },
      { phase: 'lost' },
      { ts: 5 },
      { nonce: 7 },
      { run: 1 },
      { entry: {} },
      { runLink: 3 },
      { queue: undefined },
      { started: undefined },
      { resulted: 'no' },
      { startIntent: 'yes' },
      { resultIntent: 1 },
    ];
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lane-threads-shape-'));
    try {
      const file = path.join(dir, 'work-queue-threads.json');
      const backup = { version: 1, since: T0, lanes: {}, threads: {} };
      for (const malformed of [...bad.map(stateWith), { ...stateWith({}), lanes: { 'qa-staging': 'x' } }]) {
        fs.writeFileSync(file, JSON.stringify(malformed));
        fs.writeFileSync(`${file}.bak`, JSON.stringify(backup));
        const store = laneThreadFileStore(file, () => {});
        expect(store.load()).toEqual(backup);
        // A save never makes the malformed file the backup.
        store.save({ version: 1, since: T0, lanes: {}, threads: {} });
        expect(JSON.parse(fs.readFileSync(`${file}.bak`, 'utf8'))).toEqual(backup);
        fs.writeFileSync(file, JSON.stringify(malformed));
        fs.rmSync(`${file}.bak`);
        expect(() => store.load()).toThrow();
        const h = harness();
        const threads = new LaneThreads({ config: () => CONFIG, slack: h.slack, store, now: () => T0 });
        await threads.sync(enter(emptyLedger(), A, ['ABC-1'], T0));
        expect(h.attempts).toEqual({ post: 0, update: 0, permalink: 0, findOwn: 0 });
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('LaneThreads — an unconfirmed root whose run left the ledger', () => {
  it('is found, its ts kept before the edit, its mark kept in the edit — so a lost edit answer and a restart still close it once', async () => {
    const h = harness();
    const l = enter(emptyLedger(), A, ['ABC-1'], T0);
    h.fail.lostAnswer = 1;
    await h.threads.sync(l);
    expect(h.posted).toHaveLength(1);
    const root = h.posted[0];
    expect(h.saved()?.threads['wq-1']).toMatchObject({ phase: 'opening', text: '' });
    expect(h.saved()?.threads['wq-1'].ts).toBeUndefined();
    // The run left the ledger (rotated out): its root is an orphan now.
    const gone = { ...l, entries: [], records: [] };
    h.fail.updateLostAnswer = 1;
    await h.threads.sync(gone);
    expect(h.saved()?.threads['wq-1'].ts).toBe(root.ts);
    expect(root.text).toContain('기록 없음');
    expect(root.text).toMatch(/\[wq-1 [0-9a-f]{6}\]/);
    await h.make().sync(gone);
    const results = h.posted.filter((p) => p.threadTs === root.ts && /\[wq-1 [0-9a-f]{6} result\]/.test(p.text));
    expect(results).toHaveLength(1);
    expect(h.saved()?.threads['wq-1']).toMatchObject({ phase: 'closed', resulted: true });
    expect(root.text).toMatch(/\[wq-1 [0-9a-f]{6}\]/);
  });
});

describe('laneThreadPostClient', () => {
  it('never sends a lane post twice on its own: a lost answer is left to the stored intent and findOwn', async () => {
    let calls = 0;
    const client = laneThreadPostClient('xoxb-test', {
      adapter: async () => {
        calls++;
        throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET', request: {} });
      },
    });
    await expect(slackLanePost(client)('C0QATHRD01', 'hello')).rejects.toBeTruthy();
    expect(calls).toBe(1);
  });

  it('a rate-limited post is refused at once (Slack took nothing), carrying the Retry-After the host waits out', async () => {
    let calls = 0;
    const client = laneThreadPostClient('xoxb-test', {
      adapter: async (config) => {
        calls++;
        return {
          status: 429,
          statusText: 'Too Many Requests',
          headers: { 'retry-after': '30' },
          data: { ok: false, error: 'ratelimited' },
          config,
        };
      },
    });
    const at = Date.now();
    await expect(slackLanePost(client)('C0QATHRD01', 'hello')).rejects.toMatchObject({
      code: 'slack_webapi_rate_limited_error',
      retryAfter: 30,
    });
    expect(calls).toBe(1);
    expect(Date.now() - at).toBeLessThan(5_000);
  });

  it('posts the text as is, in the thread when given, without unfurls', async () => {
    const seen: unknown[] = [];
    const post = slackLanePost({
      chat: {
        postMessage: async (args: unknown) => {
          seen.push(args);
          return { ok: true, ts: '1.2' };
        },
      },
    });
    expect(await post('C0QATHRD01', 'x', '1.1')).toEqual({ ts: '1.2' });
    expect(seen).toEqual([
      { channel: 'C0QATHRD01', text: 'x', thread_ts: '1.1', unfurl_links: false, unfurl_media: false },
    ]);
  });
});

describe('slackFindOwn', () => {
  it("reads every page and only our own bot's messages", async () => {
    const pages: Record<string, { messages: object[]; response_metadata?: { next_cursor: string } }> = {
      '': {
        messages: [{ ts: '1', text: '[wq-1 abc123]', bot_id: 'BOTHER' }],
        response_metadata: { next_cursor: 'c2' },
      },
      c2: { messages: [{ ts: '2', text: 'x' }], response_metadata: { next_cursor: 'c3' } },
      c3: { messages: [{ ts: '3', text: 'root [wq-1 abc123] ok', bot_id: 'BME' }] },
    };
    const asked: Array<string | undefined> = [];
    const client = {
      auth: { test: async () => ({ bot_id: 'BME', user_id: 'UME' }) },
      conversations: {
        history: async (args: { cursor?: string }) => {
          asked.push(args.cursor);
          return pages[args.cursor ?? ''] ?? { messages: [] };
        },
        replies: async () => ({ messages: [] }),
      },
    };
    const find = slackFindOwn(client);
    expect(await find('C1', '[wq-1 abc123]', { oldestMs: 0 })).toBe('3');
    expect(asked).toEqual([undefined, 'c2', 'c3']);
    expect(await find('C1', '[wq-1 abc123 result]', { threadTs: '3', oldestMs: 0 })).toBeUndefined();
  });

  it("reads every page of a thread's replies, by cursor, under the same parent — and only our own bot's", async () => {
    const pages: Record<string, { messages: object[]; response_metadata?: { next_cursor: string } }> = {
      '': {
        messages: [
          { ts: '3', text: 'root [wq-1 abc123]', bot_id: 'BME' },
          { ts: '3.1', text: '[wq-1 abc123 result] copy', bot_id: 'BOTHER' },
        ],
        response_metadata: { next_cursor: 'r2' },
      },
      r2: { messages: [{ ts: '3.2', text: '*결과* [wq-1 abc123 result] — done', bot_id: 'BME' }] },
    };
    const asked: Array<{ ts: string; cursor?: string }> = [];
    const client = {
      auth: { test: async () => ({ bot_id: 'BME', user_id: 'UME' }) },
      conversations: {
        history: async () => ({ messages: [] }),
        replies: async (args: { ts: string; cursor?: string }) => {
          asked.push({ ts: args.ts, cursor: args.cursor });
          return pages[args.cursor ?? ''] ?? { messages: [] };
        },
      },
    };
    expect(await slackFindOwn(client)('C1', '[wq-1 abc123 result]', { threadTs: '3', oldestMs: 0 })).toBe('3.2');
    expect(asked).toEqual([
      { ts: '3', cursor: undefined },
      { ts: '3', cursor: 'r2' },
    ]);
  });

  it('a page Slack refuses is not "not found": it throws', async () => {
    const client = {
      auth: { test: async () => ({ bot_id: 'BME' }) },
      conversations: {
        history: async () => {
          throw new Error('ratelimited');
        },
        replies: async () => ({ messages: [] }),
      },
    };
    await expect(slackFindOwn(client)('C1', '[wq-1 x]', { oldestMs: 0 })).rejects.toThrow('ratelimited');
  });
});
