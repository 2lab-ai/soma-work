/** What a project used and made: the lines of a pull request once, whoever worked on it. */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { projectDir } from '@soma/process-shared/projects/memory.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { sessionTokens } from '../../task-turn/epic-cost';
import type { ConversationSession } from '../../types';
import { type TaskWork, taskWorkOf, usageOf } from '../usage';
import { ProjectVault } from '../vault';

const PR = 'https://github.com/acme/a/pull/1';
const tokens = (n: number) => ({ input: n, output: 2 * n, cacheWrite: 3 * n, cacheRead: 4 * n });
const work = (over: Partial<TaskWork> = {}): TaskWork => ({
  prs: [],
  added: 0,
  removed: 0,
  files: 0,
  pages: 0,
  ...over,
});
const layer = (additions: number, deletions: number) => ({ files: [], filesChanged: 1, additions, deletions });
const pr = (over: object = {}) => ({ url: PR, additions: 30, deletions: 4, state: 'open', ...over });
const changed = (prs: object[]) =>
  taskWorkOf({ codeChanges: { prs, layers: { committed: layer(5, 1), uncommitted: layer(2, 1) } } as never });

describe('taskWorkOf', () => {
  it('its pull requests’ lines, or what is in its folder while it has none; a closed one is not work', () => {
    expect(changed([pr()])).toEqual(work({ prs: [{ url: PR, added: 30, removed: 4 }] }));
    expect(changed([])).toEqual(work({ added: 7, removed: 2 }));
    expect(changed([pr({ state: 'closed' })])).toEqual(work({ added: 7, removed: 2 }));
    expect(taskWorkOf({})).toEqual(work());
  });
});

describe('usageOf', () => {
  it('sums what the tasks used, and counts a pull request two of them worked on once', () => {
    const link = { kind: 'pr', url: PR };
    const usage = usageOf([
      {
        tokens: tokens(1),
        work: work({ prs: [{ url: PR, added: 10, removed: 1 }], files: 2, pages: 1 }),
        links: [link],
      },
      { tokens: tokens(10), work: work({ prs: [{ url: PR, added: 30, removed: 4 }], added: 5 }), links: [] },
      // A record of before any of this was counted, with a pull request it links to.
      {
        links: [
          { kind: 'pr', url: `${PR}2` },
          { kind: 'doc', url: 'https://acme.test' },
        ],
      },
    ]);
    expect(usage).toEqual({ tokens: tokens(11), prs: 2, added: 35, removed: 4, files: 2, pages: 1 });
  });
});

describe('sessionTokens', () => {
  const task = { inputTokens: 1, outputTokens: 2, cacheCreateTokens: 3, cacheReadTokens: 4 };
  it('the task’s total, else the session’s; nothing yet is zero', () => {
    const usage = {
      totalInputTokens: 10,
      totalOutputTokens: 20,
      totalCacheCreateTokens: 30,
      totalCacheReadTokens: 40,
    } as never;
    expect(sessionTokens({ taskUsage: task as never, usage })).toEqual(tokens(1));
    expect(sessionTokens({ usage })).toEqual(tokens(10));
    expect(sessionTokens({ taskUsage: { costUsd: 1 } as never })).toEqual(tokens(0));
    expect(sessionTokens({} as ConversationSession)).toEqual(tokens(0));
  });
});

describe('the numbers in a task’s record', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'project-usage-'));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('are kept; ones that are no numbers are left out, and the task stays', () => {
    const vault = new ProjectVault(dir);
    const made = vault.create('U1', { name: 'Checkout' });
    if (!made.ok) throw new Error(made.message);
    const record = {
      taskId: 't1',
      sessionKey: 'C1-1.0',
      channelId: 'C1',
      title: 'Coupons',
      request: '',
      result: '',
      lastActivityAt: 1,
      costUsd: 1,
      links: [],
      tokens: tokens(1),
      work: work({ prs: [{ url: PR, added: 1, removed: 2 }] }),
    };
    expect(vault.join(made.project.id, record).ok).toBe(true);
    const read = () => new ProjectVault(dir).tasks(made.project.id)[0];
    expect(read()).toMatchObject({ tokens: tokens(1), work: record.work });

    const file = path.join(projectDir(dir, made.project.id), 'tasks', 't1.json');
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.writeFileSync(file, JSON.stringify({ ...saved, tokens: { input: 'many' }, work: { ...record.work, prs: [1] } }));
    expect(read()).toMatchObject({ title: 'Coupons', costUsd: 1 });
    expect(read()).not.toHaveProperty('damaged');
    expect(read()).not.toHaveProperty('tokens');
    expect(read()).not.toHaveProperty('work');
  });
});
