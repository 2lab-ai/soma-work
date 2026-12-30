/** A project's memory over a real directory: who may change what, what is kept, and what a damaged file does. */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type Author,
  CORE_MEMORY_LIMIT,
  CORE_MEMORY_NEAR,
  coreMemoryLine,
  ITEM_BODY_MAX,
  ITEM_TITLE_MAX,
  isProjectId,
  type MemoryItem,
  memoryFile,
  newProjectId,
  ProjectMemory,
  projectDir,
  projectFile,
  projectStatus,
  projectVaultDir,
} from '../memory';

const OWNER: Author = { type: 'user', userId: 'U0OWNER' };
const TASK_A: Author = { type: 'task', taskId: 'task-a' };
const TASK_B: Author = { type: 'task', taskId: 'task-b' };
/** Shaped like a token, and put together here so that no file holds one. */
const TOKEN = `ghp_${'a1B2'.repeat(6)}`;

let dataDir: string;
let id: string;
let clock: number;
let memory: ProjectMemory;

function setStatus(status: string, projectId = id): void {
  fs.mkdirSync(projectDir(dataDir, projectId), { recursive: true });
  fs.writeFileSync(projectFile(dataDir, projectId), JSON.stringify({ version: 1, id: projectId, status }));
}

beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'project-memory-'));
  id = newProjectId();
  clock = 1_000;
  setStatus('active');
  memory = new ProjectMemory(dataDir, id, () => clock);
  memory.start();
});
afterEach(() => {
  fs.rmSync(dataDir, { recursive: true, force: true });
});

/** The item of a write that must have worked. */
function saved(result: ReturnType<ProjectMemory['add']>): MemoryItem {
  if (!result.ok) throw new Error(`${result.reason}: ${result.message}`);
  return result.item;
}
function refusal(result: ReturnType<ProjectMemory['add']>) {
  if (result.ok) throw new Error('the write was taken');
  return result;
}
const onDisk = () => fs.readFileSync(memoryFile(dataDir, id), 'utf-8');
const fact = (title: string, body = '') => ({ kind: 'fact' as const, title, body });
const decision = (title: string, body = '') => ({ kind: 'decision' as const, title, body });
/** Decisions of a task until the core memory holds `chars` characters. */
function fill(chars: number): MemoryItem[] {
  const items: MemoryItem[] = [];
  for (let before = Number.POSITIVE_INFINITY; ; ) {
    const left = chars - memory.view().usage.chars;
    if (left <= 0) return items;
    if (left >= before) throw new Error('a saved decision does not count towards the core memory');
    before = left;
    // `- [m-xxxxxxxx] t` and the line break take 17; a body adds a line break and its indent.
    items.push(saved(memory.add(TASK_A, decision('t', 'x'.repeat(Math.max(1, Math.min(left - 20, 1_000)))))));
  }
}

describe('what a write keeps', () => {
  it('a task’s item carries the task and the time it came from; the owner’s carries the owner', () => {
    clock = 5_000;
    const byTask = saved(memory.add(TASK_A, decision('Google login only', 'Asked the owner.')));
    const byOwner = saved(memory.add(OWNER, { ...fact('Tests need macOS'), pinned: true }));

    expect(byTask).toMatchObject({
      kind: 'decision',
      title: 'Google login only',
      body: 'Asked the owner.',
      author: TASK_A,
      source: { taskId: 'task-a', at: 5_000 },
      pinned: false,
      createdAt: 5_000,
      earlier: [],
    });
    expect(byOwner).toMatchObject({ author: OWNER, pinned: true });
    expect(byOwner.source).toBeUndefined();
    // Another reader of the same directory sees both.
    expect(new ProjectMemory(dataDir, id).view().items).toEqual([byTask, byOwner]);
    expect(fs.statSync(memoryFile(dataDir, id)).mode & 0o777).toBe(0o600);
  });

  it('a task cannot pin what it adds or edits', () => {
    const item = saved(memory.add(TASK_A, { ...fact('a'), pinned: true }));
    expect(item.pinned).toBe(false);
    expect(saved(memory.edit(TASK_A, item.id, item.rev, { pinned: true, title: 'b' })).pinned).toBe(false);
  });

  it('an edit leaves the version before it, and the owner’s edit leaves the source', () => {
    const first = saved(memory.add(TASK_A, fact('one', 'body one')));
    clock = 2_000;
    const second = saved(memory.edit(OWNER, first.id, first.rev, { title: 'two' }));

    expect(second).toMatchObject({ title: 'two', body: 'body one', author: OWNER, at: 2_000, createdAt: 1_000 });
    expect(second.source).toEqual({ taskId: 'task-a', at: 1_000 });
    expect(second.earlier).toEqual([
      {
        rev: first.rev,
        at: 1_000,
        author: TASK_A,
        source: { taskId: 'task-a', at: 1_000 },
        kind: 'fact',
        title: 'one',
        body: 'body one',
        pinned: false,
      },
    ]);
    expect(second.rev).toBeGreaterThan(first.rev);
  });

  it('another task’s rewrite makes that task the source', () => {
    const first = saved(memory.add(TASK_A, fact('one')));
    clock = 2_000;
    const second = saved(memory.edit(TASK_B, first.id, first.rev, { body: 'more' }));
    expect(second).toMatchObject({ author: TASK_B, source: { taskId: 'task-b', at: 2_000 } });
  });

  it('a pin that is neither on nor off is refused, and the memory still reads', () => {
    const item = saved(memory.add(OWNER, fact('Kept')));
    for (const pinned of [null, 'yes', 1] as unknown as boolean[]) {
      for (const result of [
        memory.add(OWNER, { ...fact('x'), pinned }),
        memory.edit(OWNER, item.id, item.rev, { title: 'x', pinned }),
        memory.pin(item.id, item.rev, pinned),
      ]) {
        expect(result, String(pinned)).toMatchObject({ ok: false, reason: 'invalid' });
      }
    }
    expect(memory.view().items).toEqual([item]);
  });

  it('pinning changes neither the words nor who wrote them', () => {
    const first = saved(memory.add(TASK_A, fact('one', 'body')));
    clock = 2_000;
    const pinned = saved(memory.pin(first.id, first.rev, true));
    expect(pinned).toMatchObject({ pinned: true, title: 'one', body: 'body', author: TASK_A, source: first.source });
    expect(saved(memory.pin(pinned.id, pinned.rev, false)).pinned).toBe(false);
  });

  it('a removed item comes back with the same content, author, source and pin', () => {
    const added = saved(memory.add(TASK_A, decision('one', 'body\nof two lines')));
    const before = saved(memory.pin(added.id, added.rev, true));
    const removed = saved(memory.remove(OWNER, before.id, before.rev));
    expect(memory.get(before.id)).toBeUndefined();
    expect(memory.view().items).toEqual([]);
    expect(memory.view().deleted.map((item) => item.id)).toEqual([before.id]);

    const back = saved(memory.restore(removed.id, removed.rev, before.rev));
    const { rev: _rev, at: _at, earlier: _earlier, ...content } = before;
    expect(back).toMatchObject(content);
    expect('deleted' in back).toBe(false);
    expect(memory.view().deleted).toEqual([]);
  });

  it('putting a version back in which the item was deleted deletes it: what was proposed for it is answered', () => {
    const one = saved(memory.add(OWNER, fact('one')));
    const removed = saved(memory.remove(OWNER, one.id, one.rev));
    const back = saved(memory.restore(removed.id, removed.rev, one.rev));
    memory.edit(TASK_A, back.id, back.rev, { title: 'two' });
    expect(memory.view().proposals).toHaveLength(1);
    saved(memory.restore(back.id, back.rev, removed.rev));
    expect(memory.view()).toMatchObject({ items: [], deleted: [{ id: one.id }], proposals: [] });
  });

  it('keeps the last removed items by their order, whatever the clock says', { timeout: 30_000 }, () => {
    for (let n = 0; n < 101; n += 1) {
      clock -= 1;
      const gone = saved(memory.add(OWNER, fact(`gone ${n}`)));
      saved(memory.remove(OWNER, gone.id, gone.rev));
    }
    const deleted = memory.view().deleted.map((item) => item.title);
    expect(deleted).toHaveLength(100);
    expect(deleted).toContain('gone 100');
    expect(deleted).not.toContain('gone 0');
  });

  it('any earlier version can be put back, and the present one stays among the earlier ones', () => {
    const one = saved(memory.add(TASK_A, fact('one', 'first')));
    const two = saved(memory.edit(TASK_B, one.id, one.rev, { title: 'two', body: 'second', kind: 'decision' }));
    const back = saved(memory.restore(two.id, two.rev, one.rev));
    expect(back).toMatchObject({ title: 'one', body: 'first', kind: 'fact', author: TASK_A, source: one.source });
    expect(back.earlier.map((v) => v.title)).toEqual(['one', 'two']);
    // An item without a source does not get one from the version it replaces.
    const own = saved(memory.add(OWNER, fact('mine')));
    expect('source' in saved(memory.edit(OWNER, own.id, own.rev, { title: 'mine too' }))).toBe(false);
  });

  it('putting an earlier version of a pinned item back does not take the pin off', () => {
    const one = saved(memory.add(TASK_A, fact('one')));
    const pinned = saved(memory.pin(one.id, one.rev, true));
    const wrong = saved(memory.edit(OWNER, pinned.id, pinned.rev, { title: 'wrong' }));
    const back = saved(memory.restore(wrong.id, wrong.rev, one.rev));
    expect(back).toMatchObject({ title: 'one', pinned: true });
    expect(refusal(memory.edit(TASK_B, back.id, back.rev, { title: 'mine now' })).reason).toBe('protected');
  });

  it('there is no such earlier version: refused with the item as it is', () => {
    const one = saved(memory.add(TASK_A, fact('one')));
    expect(refusal(memory.restore(one.id, one.rev, 999))).toMatchObject({ reason: 'missing', item: { id: one.id } });
  });

  it('keeps the last 20 versions of an item and the last 100 removed items', { timeout: 30_000 }, () => {
    let item = saved(memory.add(OWNER, fact('v0')));
    for (let n = 1; n <= 25; n += 1) item = saved(memory.edit(OWNER, item.id, item.rev, { title: `v${n}` }));
    expect(item.earlier.map((v) => v.title)).toEqual(Array.from({ length: 20 }, (_, n) => `v${n + 5}`));

    for (let n = 0; n < 102; n += 1) {
      clock += 1;
      const gone = saved(memory.add(OWNER, fact(`gone ${n}`)));
      memory.remove(OWNER, gone.id, gone.rev);
    }
    const { deleted, items } = memory.view();
    expect(deleted).toHaveLength(100);
    expect(deleted.map((i) => i.title)).not.toContain('gone 1');
    expect(deleted.map((i) => i.title)).toContain('gone 2');
    expect(items.map((i) => i.id)).toEqual([item.id]);

    // One that a task proposed to remove, and its owner lets go.
    clock += 1;
    memory.remove(TASK_A, item.id, item.rev, 'It is old');
    saved(memory.accept(memory.view().proposals[0].id, item.rev, 'U0OWNER'));
    const after = memory.view().deleted.map((i) => i.title);
    expect(after).toHaveLength(100);
    expect(after).toContain('v25');
    expect(after).not.toContain('gone 2');
  });
});

describe('what is the owner’s', () => {
  it.each([
    ['wrote', () => saved(memory.add(OWNER, fact('one', 'body')))],
    [
      'pinned',
      () => {
        const item = saved(memory.add(TASK_A, fact('one', 'body')));
        return saved(memory.pin(item.id, item.rev, true));
      },
    ],
    [
      'edited',
      () => {
        const item = saved(memory.add(TASK_A, fact('nearly', 'body')));
        return saved(memory.edit(OWNER, item.id, item.rev, { title: 'one' }));
      },
    ],
  ])('a task may not change what the owner %s: its change is kept once, as a proposal', (_what, make) => {
    const item = make();
    clock = 9_000;
    const first = refusal(memory.edit(TASK_B, item.id, item.rev, { title: 'two' }, 'the\nreason'));
    const second = refusal(memory.edit(TASK_B, item.id, item.rev, { title: 'two' }, 'again'));

    expect(first).toMatchObject({
      reason: 'protected',
      proposal: {
        taskId: 'task-b',
        at: 9_000,
        target: { itemId: item.id },
        action: 'replace',
        title: 'two',
        text: 'body',
        reason: 'the reason',
      },
    });
    expect(second.proposal?.id).toBe(first.proposal?.id);
    expect(memory.view().proposals).toHaveLength(1);
    expect(memory.get(item.id)).toEqual(item);

    // Another wording, and a removal, are proposals of their own.
    memory.edit(TASK_B, item.id, item.rev, { title: 'three' });
    expect(refusal(memory.remove(TASK_B, item.id, item.rev, 'old')).proposal?.action).toBe('remove');
    expect(memory.view().proposals).toHaveLength(3);
    expect(memory.get(item.id)).toEqual(item);
  });

  it('a task may change what the owner unpinned, and its own', () => {
    const own = saved(memory.add(TASK_A, fact('one')));
    const pinned = saved(memory.pin(own.id, own.rev, true));
    const free = saved(memory.pin(own.id, pinned.rev, false));
    expect(memory.edit(TASK_B, free.id, free.rev, { title: 'two' }).ok).toBe(true);
    const mine = saved(memory.add(TASK_A, fact('other')));
    expect(memory.remove(TASK_B, mine.id, mine.rev).ok).toBe(true);
  });

  it('the owner takes a proposed change: the words are theirs, the task their source', () => {
    const item = saved(memory.add(OWNER, decision('one', 'body')));
    clock = 3_000;
    const { proposal } = refusal(memory.edit(TASK_B, item.id, item.rev, { title: 'two', body: 'better' }));
    clock = 4_000;
    const taken = saved(memory.accept(proposal?.id ?? '', item.rev, 'U0OWNER'));
    expect(taken).toMatchObject({
      title: 'two',
      body: 'better',
      kind: 'decision',
      author: OWNER,
      source: { taskId: 'task-b', at: 3_000 },
      at: 4_000,
    });
    expect(taken.earlier.map((v) => v.title)).toEqual(['one']);
    expect(memory.view().proposals).toEqual([]);
  });

  it('a proposal that changes only the kind changes it when it is taken', () => {
    const item = saved(memory.add(OWNER, fact('one', 'body')));
    const { proposal } = refusal(memory.edit(TASK_B, item.id, item.rev, { kind: 'decision' }));
    expect(proposal).toMatchObject({ kind: 'decision', text: 'body' });
    expect(saved(memory.accept(proposal?.id ?? '', item.rev, 'U0OWNER')).kind).toBe('decision');
  });

  it.each([
    [{ title: 'two' }, { title: 'two', body: 'the owner’s newer body' }],
    [{ body: 'better' }, { title: 'the owner’s newer title', body: 'better' }],
    [{ kind: 'fact' as const }, { title: 'the owner’s newer title', body: 'the owner’s newer body', kind: 'fact' }],
  ])('a proposed %o leaves what the owner has rewritten since', (change, expected) => {
    const item = saved(memory.add(OWNER, decision('one', 'body')));
    const { proposal } = refusal(memory.edit(TASK_B, item.id, item.rev, change));
    const newer = saved(
      memory.edit(OWNER, item.id, item.rev, { title: 'the owner’s newer title', body: 'the owner’s newer body' }),
    );
    expect(saved(memory.accept(proposal?.id ?? '', newer.rev, 'U0OWNER'))).toMatchObject(expected);
  });

  it('a body that is proposed again, after the owner has rewritten it, is a proposal of its own', () => {
    const item = saved(memory.add(OWNER, fact('one', 'body')));
    memory.edit(TASK_B, item.id, item.rev, { kind: 'decision' });
    const newer = saved(memory.edit(OWNER, item.id, item.rev, { body: 'newer' }));
    const { proposal } = refusal(memory.edit(TASK_B, item.id, newer.rev, { kind: 'decision', body: 'body' }));
    expect(memory.view().proposals).toHaveLength(2);
    expect(saved(memory.accept(proposal?.id ?? '', newer.rev, 'U0OWNER')).body).toBe('body');
  });

  it('the owner takes a proposed removal: every proposal for the item goes with it, and it can come back', () => {
    const item = saved(memory.add(OWNER, fact('one', 'body')));
    memory.edit(TASK_B, item.id, item.rev, { title: 'two' });
    const { proposal } = refusal(memory.remove(TASK_B, item.id, item.rev));
    const removed = saved(memory.accept(proposal?.id ?? '', item.rev, 'U0OWNER'));
    expect(removed).toMatchObject({ deleted: true, author: OWNER });
    expect(memory.view()).toMatchObject({ items: [], proposals: [] });
    expect(saved(memory.restore(item.id, removed.rev, item.rev))).toMatchObject({ title: 'one', body: 'body' });
  });

  it('a proposal is not taken for an item that changed or went away, and stays on the list', () => {
    const item = saved(memory.add(OWNER, fact('one')));
    const { proposal } = refusal(memory.edit(TASK_B, item.id, item.rev, { title: 'two' }));
    const changed = saved(memory.edit(OWNER, item.id, item.rev, { title: 'newer' }));
    const before = onDisk();
    expect(refusal(memory.accept(proposal?.id ?? '', item.rev, 'U0OWNER'))).toMatchObject({
      reason: 'conflict',
      item: { title: 'newer', rev: changed.rev },
    });
    expect(onDisk()).toBe(before);
    expect(refusal(memory.accept('r-00000000', item.rev, 'U0OWNER')).reason).toBe('missing');

    // Removing the item answers what was proposed for it.
    memory.remove(OWNER, changed.id, changed.rev);
    expect(memory.view().proposals).toEqual([]);
    expect(refusal(memory.accept(proposal?.id ?? '', changed.rev, 'U0OWNER')).reason).toBe('missing');
  });

  it('a proposal for the goal or the instructions is kept once, and settled when it is answered', () => {
    const asked = { target: 'instructions', action: 'append', text: ' Use pnpm. ', reason: 'npm fails' } as const;
    const one = memory.propose('task-a', asked);
    const two = memory.propose('task-b', asked);
    if (!one.ok || !two.ok) throw new Error('not kept');
    expect(one.proposal).toMatchObject({
      target: 'instructions',
      action: 'append',
      text: 'Use pnpm.',
      taskId: 'task-a',
    });
    expect(two.proposal.id).toBe(one.proposal.id);
    expect(memory.propose('task-a', { ...asked, target: 'goal' }).ok).toBe(true);
    expect(memory.view().proposals).toHaveLength(2);

    // It is not one for an item.
    expect(refusal(memory.accept(one.proposal.id, 0, 'U0OWNER')).reason).toBe('missing');
    expect(memory.settleProposal(one.proposal.id)).toEqual(one.proposal);
    expect(memory.settleProposal(one.proposal.id)).toBeUndefined();
    expect(memory.view().proposals.map((p) => p.target)).toEqual(['goal']);
  });

  it('a proposal that could never be taken is refused: no text, or more than the text may hold', () => {
    const propose = (target: 'goal' | 'instructions', text: string) =>
      memory.propose('task-a', { target, action: 'replace', text });
    expect(propose('goal', ' \n ')).toMatchObject({ ok: false, reason: 'invalid' });
    expect(propose('goal', 'x'.repeat(2_001))).toMatchObject({ ok: false, reason: 'invalid' });
    expect(propose('goal', 'x'.repeat(2_000)).ok).toBe(true);
    expect(propose('instructions', 'x'.repeat(16_001))).toMatchObject({ ok: false, reason: 'invalid' });
    expect(propose('instructions', 'x'.repeat(16_000)).ok).toBe(true);
    expect(memory.view().proposals).toHaveLength(2);
  });

  it('keeps 50 proposals: a new one is refused with why, and none that waits for an answer is dropped for it', {
    timeout: 30_000,
  }, () => {
    const add = (n: number) => memory.propose('task-a', { target: 'goal', action: 'append', text: `n${n}` });
    for (let n = 0; n < 50; n += 1) expect(add(n).ok).toBe(true);
    const before = memory.view().proposals;
    expect(before.map((p) => p.text)).toEqual(Array.from({ length: 50 }, (_each, n) => `n${n}`));
    const refused = { ok: false, reason: 'over-limit', message: expect.stringContaining('50 proposals') };
    expect(add(50)).toEqual(refused);
    expect(memory.view().proposals).toEqual(before);
    // One that is there already is no new one, and an answer makes room.
    expect(add(0).ok).toBe(true);
    memory.settleProposal(memory.view().proposals[0].id);
    expect(add(50).ok).toBe(true);
  });

  it('a change that changes nothing is no proposal', () => {
    const item = saved(memory.add(OWNER, fact('one', 'body')));
    expect(refusal(memory.edit(TASK_A, item.id, item.rev, { title: ' one ' })).message).toContain('already');
    expect(memory.view().proposals).toEqual([]);
  });

  it('the same new title is proposed once, also after the owner has edited the text it leaves alone', () => {
    const item = saved(memory.add(OWNER, fact('one', 'body')));
    memory.edit(TASK_A, item.id, item.rev, { title: 'two' });
    const edited = saved(memory.edit(OWNER, item.id, item.rev, { body: 'other body' }));
    memory.edit(TASK_A, item.id, edited.rev, { title: 'two' });
    expect(memory.view().proposals).toHaveLength(1);
    memory.edit(TASK_A, item.id, edited.rev, { title: 'two', body: 'a third body' });
    expect(memory.view().proposals).toHaveLength(2);
  });
});

describe('a turn that runs for someone else than the owner', () => {
  const GUEST = { type: 'task', taskId: 'task-g', suggests: true } as const;

  it('saves nothing by itself: a new item, a change and a removal are proposals', () => {
    const item = saved(memory.add(TASK_A, fact('one', 'body')));
    const before = memory.view();
    const added = refusal(memory.add(GUEST, decision('two', 'why')));
    expect(added).toMatchObject({
      reason: 'protected',
      proposal: { target: 'item', action: 'add', kind: 'decision', title: 'two', text: 'why', taskId: 'task-g' },
    });
    expect(refusal(memory.add(GUEST, decision('two', 'why'))).proposal?.id).toBe(added.proposal?.id);
    expect(refusal(memory.edit(GUEST, item.id, item.rev, { title: 'other' })).proposal?.action).toBe('replace');
    expect(refusal(memory.remove(GUEST, item.id, item.rev)).proposal?.action).toBe('remove');
    expect(memory.view()).toMatchObject({ items: before.items, usage: before.usage });
    // They are read back from the disk as they were kept.
    expect(new ProjectMemory(dataDir, id).view().proposals).toHaveLength(3);
  });

  it('the owner takes a new item: the words are theirs, the task its source', () => {
    clock = 3_000;
    const { proposal } = refusal(memory.add(GUEST, decision('two', 'why')));
    clock = 4_000;
    const taken = saved(memory.accept(proposal?.id ?? '', -1, 'U0OWNER'));
    expect(taken).toMatchObject({
      kind: 'decision',
      title: 'two',
      body: 'why',
      author: OWNER,
      source: { taskId: 'task-g', at: 3_000 },
      createdAt: 4_000,
    });
    expect(memory.view()).toMatchObject({ items: [{ id: taken.id }], proposals: [] });
    expect(refusal(memory.accept(proposal?.id ?? '', -1, 'U0OWNER')).reason).toBe('missing');
  });

  it('one that does not fit the limit stays on the list', () => {
    const { proposal } = refusal(memory.add(GUEST, decision('two', 'x'.repeat(500))));
    fill(CORE_MEMORY_LIMIT - 100);
    expect(refusal(memory.accept(proposal?.id ?? '', -1, 'U0OWNER')).reason).toBe('over-limit');
    expect(memory.view().proposals).toHaveLength(1);
  });
});

describe('two writers', () => {
  it('a write from an older version changes nothing and shows the latest', () => {
    const item = saved(memory.add(TASK_A, fact('one')));
    // Another instance on the same directory: a turn's model-command server beside the dashboard.
    const other = new ProjectMemory(dataDir, id, () => clock);
    const latest = saved(other.edit(TASK_B, item.id, item.rev, { title: 'two' }));
    const before = onDisk();

    const late = [
      memory.edit(OWNER, item.id, item.rev, { title: 'mine' }),
      memory.edit(TASK_A, item.id, item.rev, { title: 'mine' }),
      memory.remove(OWNER, item.id, item.rev),
      memory.pin(item.id, item.rev, true),
      memory.restore(item.id, item.rev, item.rev),
    ];
    for (const result of late) expect(refusal(result)).toMatchObject({ reason: 'conflict', item: latest });
    expect(onDisk()).toBe(before);
  });

  it('an item that is not there, or was removed, is told as missing', () => {
    expect(refusal(memory.edit(OWNER, 'm-none', 1, { title: 'x' })).reason).toBe('missing');
    expect(refusal(memory.edit(OWNER, '__proto__', 1, { title: 'x' })).reason).toBe('missing');
    const item = saved(memory.add(OWNER, fact('one')));
    const gone = saved(memory.remove(OWNER, item.id, item.rev));
    expect(refusal(memory.edit(OWNER, item.id, gone.rev, { title: 'x' }))).toMatchObject({
      reason: 'missing',
      item: { deleted: true },
    });
    expect(refusal(memory.remove(OWNER, item.id, gone.rev)).reason).toBe('missing');
  });

  it('userRev moves with the owner’s writes only, rev with every write', () => {
    const revs = () => {
      const { rev, userRev } = memory.view();
      return { rev, userRev };
    };
    const item = saved(memory.add(TASK_A, fact('one')));
    const edited = saved(memory.edit(TASK_A, item.id, item.rev, { title: 'two' }));
    memory.propose('task-a', { target: 'goal', action: 'append', text: 'x' });
    const scrap = saved(memory.add(TASK_A, fact('scrap')));
    memory.remove(TASK_A, scrap.id, scrap.rev);
    expect(revs()).toEqual({ rev: 5, userRev: 0 });

    let last = saved(memory.pin(item.id, edited.rev, true));
    expect(revs().userRev).toBe(1);
    last = saved(memory.edit(OWNER, last.id, last.rev, { title: 'three' }));
    expect(revs().userRev).toBe(2);
    memory.edit(TASK_B, last.id, last.rev, { title: 'four' }); // a proposal
    expect(revs().userRev).toBe(2);
    memory.accept(memory.view().proposals[1].id, last.rev, 'U0OWNER');
    expect(revs().userRev).toBe(3);
    last = saved(memory.remove(OWNER, last.id, memory.get(last.id)?.rev ?? 0));
    expect(revs().userRev).toBe(4);
    memory.restore(last.id, last.rev, edited.rev);
    expect(revs().userRev).toBe(5);
    memory.add(OWNER, fact('mine'));
    expect(revs().userRev).toBe(6);
  });
});

describe('the limit of what every task reads', () => {
  it('counts decisions whole and facts by their title, and says when it is nearly full', () => {
    saved(memory.add(TASK_A, fact('f', 'x'.repeat(ITEM_BODY_MAX))));
    expect(memory.view().usage).toEqual({ chars: '- [m-00000000] f\n'.length, limit: CORE_MEMORY_LIMIT, near: false });
    fill(CORE_MEMORY_NEAR - 50);
    expect(memory.view().usage.near).toBe(false);
    fill(CORE_MEMORY_NEAR);
    expect(memory.view().usage.near).toBe(true);
  });

  it('refuses a save over it and keeps what was there; a fact still fits by its title', () => {
    fill(CORE_MEMORY_LIMIT - 100);
    const before = memory.view();
    const over = refusal(memory.add(TASK_A, decision('one more', 'x'.repeat(200))));
    expect(over).toMatchObject({ reason: 'over-limit', usage: before.usage });
    expect(over.message).toMatch(/merge, shorten or remove/);
    expect(memory.view()).toEqual(before);
    expect(memory.add(TASK_A, fact('one more', 'x'.repeat(200))).ok).toBe(true);
  });

  it('over it already: a write that shortens is taken, one that lengthens or keeps adding is not', () => {
    const items = fill(CORE_MEMORY_LIMIT - 100);
    // A lower limit in an older or later version leaves a file over the present one.
    const data = JSON.parse(onDisk());
    data.items[0].body = 'y'.repeat(3_000);
    fs.writeFileSync(memoryFile(dataDir, id), JSON.stringify(data));
    expect(memory.view().usage.chars).toBeGreaterThan(CORE_MEMORY_LIMIT);

    const [first, second] = items;
    expect(refusal(memory.edit(TASK_A, first.id, first.rev, { body: 'y'.repeat(3_001) })).reason).toBe('over-limit');
    expect(refusal(memory.add(OWNER, fact('x'))).reason).toBe('over-limit');
    const shorter = saved(memory.edit(TASK_A, first.id, first.rev, { body: 'y'.repeat(2_500) }));
    expect(memory.view().usage.chars).toBeGreaterThan(CORE_MEMORY_LIMIT);
    expect(shorter.body).toHaveLength(2_500);
    expect(memory.remove(TASK_A, second.id, second.rev).ok).toBe(true);
  });

  it('a removed item does not count, and does not come back over the limit', () => {
    const big = saved(memory.add(TASK_A, decision('big', 'x'.repeat(3_000))));
    const removed = saved(memory.remove(OWNER, big.id, big.rev));
    fill(CORE_MEMORY_LIMIT - 100);
    expect(refusal(memory.restore(big.id, removed.rev, big.rev)).reason).toBe('over-limit');
    expect(memory.view().deleted.map((i) => i.id)).toEqual([big.id]);
  });
});

describe('what is written down', () => {
  it('leaves secrets out of titles, texts, proposals and reasons, and says so', () => {
    const result = memory.add(TASK_A, decision(`Deploy with ${TOKEN}`, `line\nAKIA${'A1'.repeat(8)}\nend`));
    if (!result.ok) throw new Error(result.message);
    expect(result.redacted).toBe(true);
    expect(result.item.title).toBe('Deploy with [REDACTED]');
    expect(result.item.body).toBe('line\n[REDACTED]\nend');

    const own = saved(memory.add(OWNER, fact('mine')));
    memory.edit(TASK_A, own.id, own.rev, { body: `use ${TOKEN}` }, `because of ${TOKEN}`);
    memory.remove(TASK_A, own.id, own.rev, `${'x'.repeat(490)} ${TOKEN}`);
    memory.propose('task-a', { target: 'goal', action: 'append', text: `key ${TOKEN}`, reason: TOKEN });
    expect(memory.view().proposals).toHaveLength(3);
    // Neither the file nor its backup, and no first part of one where a reason was cut.
    for (const file of [memoryFile(dataDir, id), `${memoryFile(dataDir, id)}.bak`]) {
      expect(fs.readFileSync(file, 'utf-8')).not.toContain('ghp_');
    }
  });

  it('a clean item says nothing was left out, whatever its line breaks and spaces were', () => {
    const result = memory.add(OWNER, decision('  a\r\n title\t of  words ', '\r\none\r\ntwo\rthree\n\n'));
    if (!result.ok) throw new Error(result.message);
    expect(result.item).toMatchObject({ title: 'a title of words', body: 'one\ntwo\nthree' });
    expect(result.redacted).toBe(false);
    expect(coreMemoryLine(result.item)).toBe(`- [${result.item.id}] a title of words\n  one\n  two\n  three`);
  });

  it('keeps names and texts in any script as they were given', () => {
    const title = '로그인은 Google만 👩‍👩‍👧';
    const item = saved(memory.add(OWNER, fact(title, '설명 é ‮ \u0000')));
    expect(memory.get(item.id)).toMatchObject({ title, body: '설명 é ‮ \u0000' });
  });

  it.each([
    ['no title', { title: '  ', body: 'x' }],
    ['a title over its length', { title: 'x'.repeat(ITEM_TITLE_MAX + 1) }],
    ['a text over its length', { title: 'x', body: 'x'.repeat(ITEM_BODY_MAX + 1) }],
    ['a text of a megabyte', { title: 'x', body: '가 '.repeat(500_000) }],
    ['an unknown kind', { title: 'x', kind: 'rule' as never }],
    ['a title that is no text', { title: { toString: () => 'x' } as never }],
    ['a body that is no text', { title: 'x', body: 7 as never }],
    // Nothing is what a field left out says; null says something else, and is not taken for it.
    ['a kind that is null', { title: 'x', kind: null as never }],
    ['a title that is null', { title: null as never, body: 'x' }],
    ['a text that is null', { title: 'x', body: null as never }],
  ])('refuses %s, for the owner too', (_what, input) => {
    expect(refusal(memory.add(OWNER, input)).reason).toBe('invalid');
    const item = saved(memory.add(OWNER, fact('one', 'body')));
    expect(refusal(memory.edit(OWNER, item.id, item.rev, input)).reason).toBe('invalid');
    expect(memory.view().items).toEqual([item]);
  });

  it('takes a title and a text of exactly their length', () => {
    expect(memory.add(OWNER, fact('x'.repeat(ITEM_TITLE_MAX), 'x'.repeat(ITEM_BODY_MAX))).ok).toBe(true);
  });
});

describe('a project that takes no writes', () => {
  function writes(target: ProjectMemory, item: { id: string; rev: number }, proposalId: string) {
    return [
      target.add(OWNER, fact('x')),
      target.edit(TASK_A, item.id, item.rev, { title: 'x' }),
      target.pin(item.id, item.rev, true),
      target.remove(OWNER, item.id, item.rev),
      target.restore(item.id, item.rev, item.rev),
      target.propose('task-a', { target: 'goal', action: 'append', text: 'x' }),
      target.accept(proposalId, item.rev, 'U0OWNER'),
    ];
  }

  it('archived: every write is refused, reading goes on', () => {
    const item = saved(memory.add(OWNER, fact('one')));
    const { proposal } = refusal(memory.edit(TASK_A, item.id, item.rev, { title: 'two' }));
    setStatus('archived');
    const before = onDisk();
    for (const result of writes(memory, item, proposal?.id ?? '')) {
      expect(result).toMatchObject({ ok: false, reason: 'archived' });
    }
    expect(memory.settleProposal(proposal?.id ?? '')).toBeUndefined();
    expect(onDisk()).toBe(before);
    expect(memory.view().items).toEqual([item]);
  });

  it('deleted or never made: refused, and no folder or file appears', () => {
    const before = onDisk();
    setStatus('deleted');
    const never = newProjectId();
    for (const target of [memory, new ProjectMemory(dataDir, never)]) {
      for (const result of writes(target, { id: 'm-1', rev: 1 }, 'r-1')) {
        expect(result).toMatchObject({ ok: false, reason: 'gone' });
      }
      expect(target.settleProposal('r-1')).toBeUndefined();
    }
    expect(onDisk()).toBe(before);
    expect(fs.readdirSync(projectVaultDir(dataDir))).toEqual([id]);
  });

  it('a project file that cannot be read: the write throws instead of passing for either', () => {
    const before = onDisk();
    fs.writeFileSync(projectFile(dataDir, id), '{"status":');
    expect(() => memory.add(OWNER, fact('x'))).toThrow(/unusable/);
    expect(onDisk()).toBe(before);
    expect(() => projectStatus(dataDir, id)).toThrow();
  });

  it('a project folder that cannot be looked at: it throws, and is not told as deleted', () => {
    const vault = projectVaultDir(dataDir);
    fs.renameSync(vault, `${vault}.away`);
    // No folder on the way to it: the look fails, which is not the same as finding nothing there.
    fs.writeFileSync(vault, '');
    expect(() => projectStatus(dataDir, id)).toThrow(/ENOTDIR/);
    expect(() => memory.add(OWNER, fact('x'))).toThrow(/ENOTDIR/);
  });
});

const VERSION = { rev: 1, at: 1_000, author: OWNER, kind: 'fact', title: 't', body: 'b', pinned: false };
/** The file with these fields of its last item changed; `undefined` leaves one out. */
const inItem = (fields: Record<string, unknown>) => (text: string) => {
  const data = JSON.parse(text);
  Object.assign(data.items[data.items.length - 1], fields);
  return JSON.stringify(data);
};
/** The file with one proposal, good but for these fields. */
const withProposal = (fields: Record<string, unknown>) => (text: string) => {
  const good = { id: 'r-1', at: 1_000, taskId: 'task-a', target: 'goal', action: 'append', text: 'x' };
  return JSON.stringify({ ...JSON.parse(text), proposals: [{ ...good, ...fields }] });
};

describe('a damaged memory file', () => {
  it('what the damaged ones below are made of is good before the damage', () => {
    saved(memory.add(OWNER, fact('one')));
    const whole = { pinned: true, deleted: true, earlier: [VERSION], source: { taskId: 'task-a', at: 1_000 } };
    const item = { itemId: 'm-1' };
    const proposed = withProposal({ target: item, action: 'replace', title: 't', kind: 'fact', reason: 'r' });
    fs.writeFileSync(memoryFile(dataDir, id), proposed(inItem(whole)(onDisk())));
    expect(memory.view()).toMatchObject({ items: [], deleted: [whole], proposals: [{ target: item }] });
  });

  it.each([
    ['cut short', (text: string) => text.slice(0, text.length / 2)],
    ['empty', () => ''],
    ['another shape', () => '{"version":2}'],
    ['a bad item', (text: string) => text.replace('"earlier"', '"later"')],
    ['a proposal that is none', (text: string) => text.replace('"proposals": []', '"proposals": [null]')],
    ['no author', inItem({ author: undefined })],
    ['an author of no kind', inItem({ author: { type: 'admin', userId: 'U0OWNER' } })],
    ['a task without its id as the author', inItem({ author: { type: 'task' } })],
    ['a source without its time', inItem({ source: { taskId: 'task-a' } })],
    ['another kind', inItem({ kind: 'note' })],
    ['a revision that is text', inItem({ rev: '2' })],
    ['no time', inItem({ at: undefined })],
    ['no creation time', inItem({ createdAt: undefined })],
    ['a pin that is text', inItem({ pinned: 'false' })],
    ['a removal that is none', inItem({ deleted: false })],
    ['an earlier version that is none', inItem({ earlier: [null] })],
    ['an earlier version without its text', inItem({ earlier: [{ ...VERSION, body: undefined }] })],
    ['a proposal without its text', withProposal({ text: undefined })],
    ['a proposal without its task', withProposal({ taskId: undefined })],
    ['a proposal for nothing', withProposal({ target: 'model' })],
    ['a proposal for an item without its id', withProposal({ target: {} })],
    ['a proposal to do something else', withProposal({ action: 'delete' })],
    ['a proposal of another kind', withProposal({ kind: 'note' })],
  ])('%s: the last good copy is read, and a write goes on from it', (_what, damage) => {
    const one = saved(memory.add(OWNER, fact('one')));
    saved(memory.add(OWNER, fact('two')));
    fs.writeFileSync(memoryFile(dataDir, id), damage(onDisk()));
    expect(memory.view().items).toEqual([one]);

    // The write after it does not put the damaged file in the good copy's place.
    saved(memory.add(OWNER, fact('three')));
    expect(memory.view().items.map((i) => i.title)).toEqual(['one', 'three']);
    expect(JSON.parse(fs.readFileSync(`${memoryFile(dataDir, id)}.bak`, 'utf-8')).items).toHaveLength(1);
  });

  it('no good copy: it throws, and never reads as an empty memory or is written over', () => {
    saved(memory.add(OWNER, fact('one')));
    fs.writeFileSync(memoryFile(dataDir, id), '{');
    fs.rmSync(`${memoryFile(dataDir, id)}.bak`, { force: true });
    expect(() => memory.view()).toThrow(/unusable/);
    expect(() => memory.get('m-1')).toThrow(/unusable/);
    expect(() => memory.add(OWNER, fact('two'))).toThrow(/unusable/);
    expect(() => memory.propose('task-a', { target: 'goal', action: 'append', text: 'x' })).toThrow(/unusable/);
    expect(onDisk()).toBe('{');
  });

  it('damaged after its first save: it throws, for the empty memory before that save is no copy to read', () => {
    saved(memory.add(OWNER, fact('one')));
    fs.writeFileSync(memoryFile(dataDir, id), '{');
    expect(() => memory.view()).toThrow(/unusable/);
    expect(() => memory.add(OWNER, fact('two'))).toThrow(/unusable/);
    expect(onDisk()).toBe('{');
  });

  it.each([1, 2])('its files are gone after %i saves: it is a lost memory, not an empty one', (saves) => {
    const items = Array.from({ length: saves }, (_, n) => saved(memory.add(TASK_A, fact(`item ${n}`))));
    const { proposal } = refusal(memory.edit(TASK_A, saved(memory.add(OWNER, fact('mine'))).id, saves + 1, fact('x')));
    for (const file of [memoryFile(dataDir, id), `${memoryFile(dataDir, id)}.bak`]) fs.rmSync(file, { force: true });
    for (const use of [
      () => memory.view(),
      () => memory.get(items[0].id),
      ...[OWNER, TASK_A].map((by) => () => memory.add(by, fact('two'))),
      () => memory.edit(TASK_A, items[0].id, items[0].rev, { title: 'two' }),
      () => memory.remove(OWNER, items[0].id, items[0].rev),
      () => memory.propose('task-a', { target: 'goal', action: 'append', text: 'x' }),
      () => memory.accept(proposal?.id ?? '', saves + 1, 'U0OWNER'),
      () => memory.settleProposal(proposal?.id ?? ''),
    ]) {
      expect(use).toThrow(/lost/);
    }
    expect(fs.existsSync(memoryFile(dataDir, id))).toBe(false);
  });

  it('a write that fails leaves the memory as it was', () => {
    const one = saved(memory.add(OWNER, fact('one')));
    fs.mkdirSync(`${memoryFile(dataDir, id)}.bak`);
    expect(() => memory.add(OWNER, fact('two'))).toThrow(/failed to write/);
    expect(memory.view().items).toEqual([one]);
    expect(fs.readdirSync(projectDir(dataDir, id)).filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });
});

describe('a new project’s memory', () => {
  it('is an empty one on the disk, and starting it again takes nothing away', () => {
    expect(memory.view()).toMatchObject({ items: [], deleted: [], proposals: [], rev: 0, userRev: 0 });
    expect(fs.statSync(memoryFile(dataDir, id)).mode & 0o777).toBe(0o600);
    const one = saved(memory.add(OWNER, fact('one')));
    memory.start();
    expect(memory.view().items).toEqual([one]);
  });

  it('takes its first save without a word in the log: nothing is wrong with the empty one it replaces', () => {
    const log = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      saved(memory.add(OWNER, fact('one')));
      expect(log.mock.calls).toEqual([]);
      expect(fs.readdirSync(projectDir(dataDir, id)).sort()).toEqual(['memory.json', 'project.json']);
      saved(memory.add(OWNER, fact('two')));
      expect(log.mock.calls).toEqual([]);
      expect(fs.existsSync(`${memoryFile(dataDir, id)}.bak`)).toBe(true);
    } finally {
      log.mockRestore();
    }
  });
});

describe('ids and places', () => {
  it('an id that is not a project’s names no path', () => {
    expect(isProjectId(id)).toBe(true);
    for (const bad of ['', '..', 'p-../../x', '__proto__', 'p-0123456789ABCDEF', `${id}/x`, `${id}\n`, 7, null, {}]) {
      expect(isProjectId(bad)).toBe(false);
      expect(() => projectDir(dataDir, bad as string)).toThrow(/not a project id/);
    }
  });

  it('lies outside every person’s folder', () => {
    expect(projectDir(dataDir, id)).toBe(path.join(dataDir, 'project-vault', id));
  });
});
