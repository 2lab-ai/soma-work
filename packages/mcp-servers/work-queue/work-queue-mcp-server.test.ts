/**
 * The work-queue MCP server (.prd/36 v2 §4.1, .prd/37 §3): five tools over the shared ledger, answered on the spot.
 * Lanes need no configuration; the config only pins lanes to list while empty.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readPinnedQueuesFromConfigFile } from '@soma/process-shared/work-queue/config.js';
import { MemoryWorkQueueStore } from '@soma/process-shared/work-queue/memory-store.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createWorkQueueTools, WORK_QUEUE_TOOLS } from './work-queue-mcp-server';

let dir: string;
// The tools run on the in-process store (same contract as the SQLite one), so they are checked on every runtime.
let store: MemoryWorkQueueStore;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'work-queue-mcp-'));
  store = new MemoryWorkQueueStore();
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

function tools(threadTs: string, pinned: string[] = [], now = 1_000) {
  return createWorkQueueTools({
    store,
    pinned: () => pinned,
    context: { user: `U-${threadTs}`, channel: 'C1', threadTs },
    now: () => now,
  });
}

describe('work-queue MCP tools', () => {
  it('defines queue_list, queue_try, queue_enter, queue_done, queue_cancel', () => {
    expect(WORK_QUEUE_TOOLS.map((t) => t.name)).toEqual([
      'queue_list',
      'queue_try',
      'queue_enter',
      'queue_done',
      'queue_cancel',
      'queue_progress',
    ]);
    const enter = WORK_QUEUE_TOOLS.find((t) => t.name === 'queue_enter');
    expect(enter?.inputSchema.required).toEqual(['queue', 'keys']);
    expect(enter?.description).toMatch(/cron/i);
    expect(enter?.description).toMatch(/Jira/);
    // A skill's own lock for the lane is replaced by the line: busy is a wait, never a stop or a question.
    expect(enter?.description).toMatch(/lock/i);
  });

  it('a lane needs no configuration: the first enter makes it and runs now', () => {
    const r = tools('1.1').call('queue_enter', { queue: 'qa-dev2', keys: ['abc-1'] });
    expect(r).toMatchObject({
      ok: true,
      status: 'running',
      created: true,
      entry: { id: 'wq-1', queue: 'qa-dev2', keys: ['ABC-1'], holder: { channel: 'C1', threadTs: '1.1' } },
    });
    expect(r.next).toMatch(/queue_done/);
    expect(r.next).toMatch(/new lane/);
  });

  it('the v1 name `qa:dev2` is the same lane as `qa-dev2`', () => {
    tools('1.1').call('queue_enter', { queue: 'qa:dev2', keys: ['ABC-1'] });
    expect(tools('2.2').call('queue_enter', { queue: 'qa-dev2', keys: ['ABC-2'] })).toMatchObject({
      status: 'queued',
      position: 1,
    });
  });

  it('enter behind a running entry waits and says to end the turn — no polling, no cron, no question', () => {
    tools('1.1').call('queue_enter', { queue: 'qa-dev2', keys: ['ABC-1'] });
    const r = tools('2.2').call('queue_enter', { queue: 'qa-dev2', keys: ['ABC-2'] });
    expect(r).toMatchObject({ ok: true, status: 'queued', position: 1, ahead: [{ id: 'wq-1', state: 'running' }] });
    expect(r.created).toBeUndefined();
    expect(r.next).toMatch(/end (this|your) turn/i);
    expect(r.next).toMatch(/cron/i);
  });

  it('try takes a free lane, and on a busy one adds nothing and says what is ahead', () => {
    expect(tools('1.1').call('queue_try', { queue: 'qa-dev2', keys: ['ABC-1'] })).toMatchObject({
      ok: true,
      status: 'running',
      entry: { id: 'wq-1' },
    });
    const busy = tools('2.2').call('queue_try', { queue: 'qa-dev2', keys: ['ABC-2'] });
    expect(busy).toMatchObject({ ok: true, status: 'busy', queue: 'qa-dev2', position: 1, ahead: [{ id: 'wq-1' }] });
    expect(busy.next).toMatch(/queue_enter/);
    expect(store.read().entries).toHaveLength(1);
  });

  it('a conflict names the claimed keys and the free ones to enter again with; none free → not needed', () => {
    tools('1.1').call('queue_enter', { queue: 'qa-dev2', keys: ['ABC-1'] });
    const r = tools('2.2').call('queue_enter', { queue: 'qa-dev2', keys: ['ABC-1', 'ABC-2'] });
    expect(r).toMatchObject({
      ok: false,
      code: 'CONFLICT',
      free: ['ABC-2'],
      conflicts: [{ key: 'ABC-1', entry: 'wq-1', state: 'running' }],
    });
    expect(r.next).toMatch(/ABC-2/);
    const all = tools('3.3').call('queue_enter', { queue: 'qa-dev2', keys: ['ABC-1'] });
    expect(all).toMatchObject({ ok: false, code: 'CONFLICT', free: [] });
    expect(all.next).toMatch(/not needed/);
  });

  it('done hands over to the next entry and names it; only the holder thread may end its entry', () => {
    tools('1.1').call('queue_enter', { queue: 'qa-dev2', keys: ['ABC-1'] });
    tools('2.2').call('queue_enter', { queue: 'qa-dev2', keys: ['ABC-2'] });
    expect(tools('2.2').call('queue_done', { entry: 'wq-1' })).toMatchObject({ ok: false, code: 'NOT_HOLDER' });
    const r = tools('1.1').call('queue_done', { entry: 'wq-1' });
    expect(r).toMatchObject({
      ok: true,
      ended: { id: 'wq-1', end: 'done' },
      next_entry: { id: 'wq-2', state: 'running' },
    });
    expect(store.read().entries.map((e) => [e.id, e.state])).toEqual([['wq-2', 'running']]);
  });

  it('cancel leaves the line (or gives the turn back) with a reason', () => {
    tools('1.1').call('queue_enter', { queue: 'qa-dev2', keys: ['ABC-1'] });
    tools('2.2').call('queue_enter', { queue: 'qa-dev2', keys: ['ABC-2'] });
    expect(tools('2.2').call('queue_cancel', { entry: 'wq-2', reason: 'not needed' })).toMatchObject({
      ok: true,
      ended: { id: 'wq-2', end: 'cancelled', reason: 'not needed' },
    });
  });

  it('list shows pinned lanes (even empty) and every lane in use, with what runs, waits and left; marks this thread', () => {
    tools('1.1').call('queue_enter', { queue: 'qa-dev2', keys: ['ABC-1'] });
    tools('2.2').call('queue_enter', { queue: 'qa-dev2', keys: ['ABC-2'] });
    tools('3.3').call('queue_enter', { queue: 'build-x', keys: ['ABC-3'] });
    tools('3.3').call('queue_done', { entry: 'wq-3' });
    const r = tools('2.2', ['deploy-dev2']).call('queue_list', {}) as any;
    expect(r.queues.map((q: any) => [q.id, q.running.map((e: any) => e.id), q.waiting.map((e: any) => e.id)])).toEqual([
      ['deploy-dev2', [], []],
      ['build-x', [], []],
      ['qa-dev2', ['wq-1'], ['wq-2']],
    ]);
    expect(r.queues[1].recent.map((e: any) => [e.id, e.end])).toEqual([['wq-3', 'done']]);
    expect(r.mine).toEqual([expect.objectContaining({ id: 'wq-2', position: 1 })]);
    expect(tools('2.2').call('queue_list', { queue: 'QA:dev2' })).toMatchObject({ queues: [{ id: 'qa-dev2' }] });
  });

  it('a thread-less session can list but not enter', () => {
    const t = createWorkQueueTools({ store, pinned: () => [], context: undefined, now: () => 1 });
    expect(t.call('queue_list', {})).toMatchObject({ ok: true });
    expect(t.call('queue_enter', { queue: 'qa-dev2', keys: ['ABC-1'] })).toMatchObject({
      ok: false,
      code: 'NO_THREAD',
    });
  });

  it('a runtime without node:sqlite says so and the model goes on without a line', () => {
    const t = createWorkQueueTools({
      store,
      pinned: () => [],
      context: { user: 'U', channel: 'C', threadTs: '1' },
      now: () => 1,
      available: () => false,
    });
    expect(t.call('queue_enter', { queue: 'qa-dev2', keys: ['ABC-1'] })).toMatchObject({
      ok: false,
      code: 'QUEUE_UNAVAILABLE',
    });
  });

  it('a bad lane name or bad keys are refused with what to fix', () => {
    expect(tools('1.1').call('queue_enter', { queue: 'qa dev2', keys: ['ABC-1'] })).toMatchObject({
      ok: false,
      code: 'INVALID_QUEUE',
    });
    expect(tools('1.1').call('queue_enter', { queue: 'qa-dev2', keys: ['nope'] })).toMatchObject({
      ok: false,
      code: 'INVALID_KEYS',
    });
    expect(tools('1.1').call('queue_done', { entry: 'x' })).toMatchObject({ ok: false, code: 'INVALID_ARGS' });
  });
});

describe('readPinnedQueuesFromConfigFile', () => {
  it('pins `config.json#workQueues` and re-reads it when the file changes', () => {
    const file = path.join(dir, 'config.json');
    fs.writeFileSync(file, JSON.stringify({ workQueues: { qa: ['dev2'] } }));
    const pinned = readPinnedQueuesFromConfigFile(file);
    expect(pinned()).toEqual(['qa-dev2']);
    fs.writeFileSync(file, JSON.stringify({ workQueues: { qa: ['dev2'], deploy: ['dev2'] } }));
    fs.utimesSync(file, new Date(), new Date(Date.now() + 5_000));
    expect(pinned()).toEqual(['qa-dev2', 'deploy-dev2']);
  });

  it('a missing or broken config pins nothing (or keeps the last good list) — lanes work either way', () => {
    expect(readPinnedQueuesFromConfigFile(path.join(dir, 'none.json'))()).toEqual([]);
    expect(readPinnedQueuesFromConfigFile(undefined)()).toEqual([]);
    const file = path.join(dir, 'config.json');
    fs.writeFileSync(file, JSON.stringify({ workQueues: { qa: ['dev2'] } }));
    const pinned = readPinnedQueuesFromConfigFile(file);
    expect(pinned()).toEqual(['qa-dev2']);
    fs.writeFileSync(file, '{ broken');
    fs.utimesSync(file, new Date(), new Date(Date.now() + 5_000));
    expect(pinned()).toEqual(['qa-dev2']);
  });
});

describe('Lane threads — the deploy a QA batch covers, and its progress', () => {
  const SHA = '0123456789abcdef0123456789abcdef01234567';
  const DEPLOY = {
    repo: 'acme/app',
    target: 'deploy/staging',
    before: '89abcde',
    after: SHA,
    version: '1.4.2',
  };

  it('queue_enter and queue_try take a structured deploy (the host opens one thread per batch from it)', () => {
    for (const name of ['queue_enter', 'queue_try']) {
      const tool = WORK_QUEUE_TOOLS.find((t) => t.name === name);
      expect(Object.keys(tool?.inputSchema.properties ?? {})).toContain('deploy');
    }
    const r = tools('1.1').call('queue_enter', { queue: 'qa-staging', keys: ['ABC-1'], deploy: DEPLOY });
    expect(r).toMatchObject({ ok: true, status: 'running' });
    expect(store.read().entries[0].deploy).toEqual(DEPLOY);
  });

  it('a deploy that is not one is refused with a fix-it answer', () => {
    const r = tools('1.1').call('queue_enter', { queue: 'qa-staging', keys: ['ABC-1'], deploy: { repo: 'o/r' } });
    expect(r).toMatchObject({ ok: false, code: 'INVALID_DEPLOY' });
    expect(store.read().entries).toHaveLength(0);
  });

  it('queue_progress: the holder reports totals, issue statuses and the report link; others are refused', () => {
    const tool = WORK_QUEUE_TOOLS.find((t) => t.name === 'queue_progress');
    expect(tool?.inputSchema.required).toEqual(['entry']);
    const a = tools('1.1');
    a.call('queue_enter', { queue: 'qa-staging', keys: ['ABC-1', 'ABC-2'], deploy: DEPLOY });
    const id = store.read().entries[0].id;
    expect(tools('2.2').call('queue_progress', { entry: id, total: 2 })).toMatchObject({
      ok: false,
      code: 'NOT_HOLDER',
    });
    expect(
      a.call('queue_progress', { entry: id, total: 2, cases: 9, issues: [{ key: 'ABC-1', status: 'running' }] }),
    ).toMatchObject({ ok: true, progress: { total: 2, cases: 9 } });
    expect(a.call('queue_progress', { entry: id, report: 'https://reports.example/r.html' })).toMatchObject({
      ok: true,
      progress: { total: 2, cases: 9, report: 'https://reports.example/r.html' },
    });
    expect(a.call('queue_progress', { entry: id, issues: [{ key: 'ABC-1', status: 'nope' }] })).toMatchObject({
      ok: false,
      code: 'INVALID_PROGRESS',
    });
    expect(a.call('queue_progress', { total: 1 })).toMatchObject({ ok: false, code: 'INVALID_ARGS' });
  });

  it('queue_progress refuses a report that would list more than 50 issues, and says what to do', () => {
    const a = tools('1.1');
    a.call('queue_enter', { queue: 'qa-staging', keys: ['ABC-1'], deploy: DEPLOY });
    const id = store.read().entries[0].id;
    const fifty = Array.from({ length: 50 }, (_, i) => ({ key: `ABC-${i + 1}`, status: 'passed' }));
    expect(a.call('queue_progress', { entry: id, issues: fifty })).toMatchObject({ ok: true });
    const r = a.call('queue_progress', { entry: id, issues: [{ key: 'ABC-51', status: 'failed' }] });
    expect(r).toMatchObject({ ok: false, code: 'TOO_MANY_ISSUES' });
    expect((r as { next?: string }).next).toMatch(/50/);
    expect(store.read().entries[0].progress?.issues).toHaveLength(50);
  });

  it('queue_progress takes the people an issue names (`notify`): the schema says so, the list is kept, omitted keeps it, [] clears it', () => {
    const tool = WORK_QUEUE_TOOLS.find((t) => t.name === 'queue_progress');
    const item = (
      tool?.inputSchema.properties.issues as {
        items: {
          additionalProperties: boolean;
          required: string[];
          properties: Record<string, { description?: string }>;
        };
      }
    ).items;
    // The item takes no field the schema does not name, so `notify` has to be named.
    expect(item.additionalProperties).toBe(false);
    expect(item.required).toEqual(['key', 'status']);
    expect(item.properties.notify).toMatchObject({ type: 'array', items: { type: 'string' }, maxItems: 10 });
    expect(item.properties.notify.description).toMatch(/U….*S…/);
    expect(item.properties.notify.description).toMatch(/once, in the result reply only/);
    expect(item.properties.notify.description).toMatch(/omit to keep the earlier list, \[\] to clear/);
    expect(tool?.description).toMatch(/notify/);

    const a = tools('1.1');
    a.call('queue_enter', { queue: 'qa-staging', keys: ['ABC-1', 'ABC-2'], deploy: DEPLOY });
    const id = store.read().entries[0].id;
    const first = a.call('queue_progress', {
      entry: id,
      issues: [
        { key: 'abc-1', status: 'running', notify: ['U0000000001', 'S0000000001'] },
        { key: 'ABC-2', status: 'waiting', notify: ['W0000000001'] },
      ],
    });
    expect(first).toMatchObject({
      ok: true,
      progress: {
        issues: [
          { key: 'ABC-1', status: 'running', notify: ['U0000000001', 'S0000000001'] },
          { key: 'ABC-2', status: 'waiting', notify: ['W0000000001'] },
        ],
      },
    });
    a.call('queue_progress', {
      entry: id,
      issues: [
        { key: 'ABC-1', status: 'failed' },
        { key: 'ABC-2', status: 'passed', notify: [] },
      ],
    });
    expect(store.read().entries[0].progress?.issues).toEqual([
      { key: 'ABC-1', status: 'failed', notify: ['U0000000001', 'S0000000001'] },
      { key: 'ABC-2', status: 'passed' },
    ]);
  });

  it('queue_progress refuses a `notify` that is not Slack IDs, or more than 10, naming the issue — nothing is kept', () => {
    const a = tools('1.1');
    a.call('queue_enter', { queue: 'qa-staging', keys: ['ABC-1'], deploy: DEPLOY });
    const id = store.read().entries[0].id;
    for (const notify of [['<!channel>'], ['<@U0000000001>'], ['someone'], 'U0000000001']) {
      const r = a.call('queue_progress', { entry: id, total: 1, issues: [{ key: 'ABC-1', status: 'failed', notify }] });
      expect(r).toMatchObject({ ok: false, code: 'INVALID_PROGRESS' });
      expect(r.message).toMatch(/notify.*ABC-1/);
      expect(r.next).toMatch(/Fix the report/);
    }
    const eleven = Array.from({ length: 11 }, (_, i) => `U00000000${10 + i}`);
    const over = a.call('queue_progress', { entry: id, issues: [{ key: 'ABC-1', status: 'failed', notify: eleven }] });
    expect(over).toMatchObject({ ok: false, code: 'INVALID_PROGRESS' });
    expect(over.message).toMatch(/at most 10.*ABC-1/);
    expect(store.read().entries[0].progress).toBeUndefined();
  });
});

describe('Lane threads — queue_progress names the lane thread the host keeps', () => {
  it('answers `thread` once the host has one for the entry', () => {
    const t = createWorkQueueTools({
      store,
      pinned: () => [],
      context: { user: 'U1', channel: 'C1', threadTs: '1.1' },
      now: () => 1_000,
      threadOf: (entry, run) =>
        entry === 'wq-1' && run === '1000:C1:1.1' ? { channel: 'C0QATHRD01', ts: '1796050000.000001' } : undefined,
    });
    t.call('queue_enter', { queue: 'qa-staging', keys: ['ABC-1'] });
    expect(t.call('queue_progress', { entry: 'wq-1', total: 1 })).toMatchObject({
      ok: true,
      thread: { channel: 'C0QATHRD01', ts: '1796050000.000001' },
    });
  });
});
