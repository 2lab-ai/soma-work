/**
 * PROJECT_MEMORY as the model has it: through the turn's own model-command server, over MCP, on a real vault.
 *
 *   - it is offered only in a project's task, and no parameter names a project;
 *   - every operation, and where a saved item says it came from;
 *   - a refusal is a sentence the model can act on, and an owner's item becomes a proposal;
 *   - the owner's personal memory is closed there, and an ordinary task's is as it was.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { CORE_MEMORY_LIMIT, memoryFile } from '@soma/process-shared/projects/memory.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createInternalMcpServer } from '../internal-mcp-servers';
import type { Project } from '../projects/vault';
import { openTestVault, type TestVault } from '../test-utils/project-vault';

const OWNER = 'U0OWNER1';
const TASK = 't-running';

let test: TestVault;
let project: Project;
let clients: Client[];

beforeEach(() => {
  test = openTestVault();
  project = test.project(OWNER);
  test.join(project, TASK);
  clients = [];
});

afterEach(async () => {
  for (const client of clients) await client.close();
  test.close();
});

/** The server of one turn, with what the host says of its task. */
async function turn(of: { project?: unknown; user?: string } = { project: { id: project.id, taskId: TASK } }) {
  const { instance } = createInternalMcpServer('model-command', {
    SOMA_COMMAND_CONTEXT: JSON.stringify({ channel: 'C0WORK', threadTs: '100.000', user: OWNER, ...of }),
    SOMA_DATA_DIR: test.dir,
  });
  const [ours, theirs] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '1.0.0' });
  await Promise.all([instance.connect(theirs), client.connect(ours)]);
  clients.push(client);
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = (await client.callTool({ name, arguments: args })) as { content: { text: string }[] };
    return JSON.parse(result.content[0].text);
  };
  return {
    client,
    ids: async (): Promise<string[]> => (await call('list', {})).commands.map((c: { id: string }) => c.id),
    commands: async (): Promise<{ id: string; paramsSchema: { properties: object } }[]> =>
      (await call('list', {})).commands,
    run: (commandId: string, params: unknown = {}) => call('run', { commandId, params }),
    /** The payload of a PROJECT_MEMORY call that reached the memory. */
    memory: async (params: Record<string, unknown>) => {
      const result = await call('run', { commandId: 'PROJECT_MEMORY', params });
      expect(result, JSON.stringify(result)).toMatchObject({ commandId: 'PROJECT_MEMORY', ok: true });
      return result.payload;
    },
  };
}

const memory = () => test.vault.memory(project.id);
const owner = { type: 'user' as const, userId: OWNER };

function added(result: ReturnType<ReturnType<typeof memory>['add']>) {
  if (!result.ok) throw new Error(result.message);
  return result.item;
}

describe('where it is offered', () => {
  it('in a project’s task: its own memory in place of the personal one, which keeps only the profile', async () => {
    const t = await turn();
    const ids = await t.ids();
    expect(ids).toContain('PROJECT_MEMORY');
    expect(ids).not.toContain('SAVE_MEMORY');
    expect(ids).not.toContain('MEMORY');
    expect(ids.filter((id) => id === 'GET_MEMORY')).toHaveLength(1);
    expect(ids).toContain('MANAGE_SKILL');
  });

  it('in an ordinary task: not listed, and refused with what to use instead', async () => {
    const t = await turn({});
    const ids = await t.ids();
    expect(ids).not.toContain('PROJECT_MEMORY');
    expect(ids).toEqual(expect.arrayContaining(['SAVE_MEMORY', 'GET_MEMORY', 'MEMORY']));
    const refused = await t.run('PROJECT_MEMORY', { op: 'list' });
    expect(refused).toMatchObject({ ok: false, error: { code: 'CONTEXT_ERROR' } });
    expect(refused.error.message).toMatch(/belongs to no project.*SAVE_MEMORY/);
  });

  it('no parameter names a project: the schema has none, and one passed anyway is refused', async () => {
    const other = test.project(OWNER, { name: 'Another' });
    const t = await turn();
    const command = (await t.commands()).find((c) => c.id === 'PROJECT_MEMORY');
    expect(
      Object.keys(command?.paramsSchema.properties ?? { projectId: 1 }).filter((key) => /project/i.test(key)),
    ).toEqual([]);

    for (const named of [
      { projectId: other.id },
      { project: { id: other.id, taskId: 't-other' } },
      { taskId: 't-other' },
    ]) {
      const refused = await t.run('PROJECT_MEMORY', { op: 'add', kind: 'fact', title: 'Stays here', ...named });
      expect(refused).toMatchObject({ ok: false, error: { code: 'INVALID_ARGS' } });
      expect(refused.error.message).toContain(`add does not take \`${Object.keys(named)[0]}\``);
    }
    expect(memory().view().items).toEqual([]);
    expect(await t.memory({ op: 'add', kind: 'fact', title: 'Stays here' })).toMatchObject({ ok: true });
    expect(test.vault.memory(other.id).view().items).toEqual([]);
    expect(memory().view().items).toMatchObject([
      { title: 'Stays here', author: { type: 'task', taskId: TASK }, source: { taskId: TASK } },
    ]);
  });

  it('the tool the CLI reads names the command', async () => {
    const t = await turn();
    const { tools } = await t.client.listTools();
    const run = tools.find((tool) => tool.name === 'run');
    expect(JSON.stringify(run?.inputSchema)).toContain('PROJECT_MEMORY');
  });
});

describe('every operation', () => {
  it('add: a decision and a fact, from the running task, read back by list and get', async () => {
    const t = await turn();
    const decision = await t.memory({
      op: 'add',
      kind: 'decision',
      title: 'Release from main only',
      body: 'The release branch drifted twice.',
    });
    expect(decision).toMatchObject({
      ok: true,
      message: 'Saved for the project’s next tasks.',
      item: { kind: 'decision', title: 'Release from main only', by: 'task' },
      usage: { limit: CORE_MEMORY_LIMIT },
    });
    const fact = await t.memory({ op: 'add', kind: 'fact', title: 'Staging resets on Monday', body: 'At 04:00 UTC.' });

    const listed = await t.memory({ op: 'list' });
    expect(listed.items.map((item: { id: string }) => item.id)).toEqual([decision.item.id, fact.item.id]);
    expect(listed.items[0]).not.toHaveProperty('body');
    expect(listed).not.toHaveProperty('openProposals');

    const got = await t.memory({ op: 'get', id: fact.item.id });
    expect(got.item).toMatchObject({ body: 'At 04:00 UTC.', rev: fact.item.rev, by: 'task', source: { taskId: TASK } });
    // The next turn, a server of its own, reads the same.
    expect((await (await turn()).memory({ op: 'list' })).items).toEqual(listed.items);
    expect(memory().get(decision.item.id)).toMatchObject({
      author: { type: 'task', taskId: TASK },
      source: { taskId: TASK, at: expect.any(Number) },
    });
  });

  it('update: another task’s item, whose words then come from this one', async () => {
    const before = added(memory().add({ type: 'task', taskId: 't-before' }, { kind: 'fact', title: 'Old', body: 'b' }));
    const t = await turn();
    const updated = await t.memory({ op: 'update', id: before.id, rev: before.rev, title: 'New', kind: 'decision' });
    expect(updated).toMatchObject({ ok: true, message: 'Updated.', item: { title: 'New', kind: 'decision' } });
    expect(memory().get(before.id)).toMatchObject({
      title: 'New',
      body: 'b',
      source: { taskId: TASK },
      earlier: [{ title: 'Old', source: { taskId: 't-before' } }],
    });
  });

  it('the answer to a change says which task the item now comes from, and when', async () => {
    const t = await turn();
    const source = { taskId: TASK, at: expect.any(String) };
    const { item: saved } = await t.memory({ op: 'add', kind: 'fact', title: 'New' });
    expect(saved.source).toEqual(source);
    const before = added(memory().add({ type: 'task', taskId: 't-before' }, { kind: 'fact', title: 'Old' }));
    const { item: updated } = await t.memory({ op: 'update', id: before.id, rev: before.rev, title: 'Newer' });
    expect(updated.source).toEqual(source);
    expect(updated.source.at).toBe(new Date(memory().get(before.id)?.source?.at ?? 0).toISOString());
  });

  it('get: the owner’s correction of a task’s item still says which task it came from, and when', async () => {
    const before = added(memory().add({ type: 'task', taskId: 't-before' }, { kind: 'fact', title: 'Old' }));
    const now = added(memory().edit(owner, before.id, before.rev, { title: 'New' }));
    const t = await turn();
    const { item } = await t.memory({ op: 'get', id: before.id });
    expect(item).toMatchObject({ title: 'New', by: 'owner', savedAt: new Date(now.at).toISOString() });
    expect(item.source).toEqual({ taskId: 't-before', at: new Date(before.at).toISOString() });
    // One the owner wrote came from no task; a list keeps to what names the item.
    const own = added(memory().add(owner, { kind: 'fact', title: 'Mine' }));
    expect((await t.memory({ op: 'get', id: own.id })).item).not.toHaveProperty('source');
    expect((await t.memory({ op: 'list' })).items[0]).not.toHaveProperty('source');
  });

  it('a revision sent as text is one', async () => {
    const before = added(memory().add({ type: 'task', taskId: TASK }, { kind: 'fact', title: 'Old' }));
    const t = await turn();
    expect(await t.memory({ op: 'update', id: before.id, rev: String(before.rev), title: 'New' })).toMatchObject({
      ok: true,
    });
  });

  it('remove: it leaves the list, and its owner can bring it back', async () => {
    const item = added(memory().add({ type: 'task', taskId: 't-before' }, { kind: 'fact', title: 'Outdated' }));
    const t = await turn();
    expect(await t.memory({ op: 'remove', id: item.id, rev: item.rev, reason: 'outdated' })).toMatchObject({
      ok: true,
      message: 'Removed.',
    });
    expect((await t.memory({ op: 'list' })).items).toEqual([]);
    expect(await t.memory({ op: 'get', id: item.id })).toMatchObject({
      ok: false,
      message: expect.stringContaining('`list`'),
    });
    expect(memory().view().deleted).toMatchObject([{ id: item.id }]);
  });

  it('propose: kept for the owner, the project itself unchanged, and told of by list so it is not sent twice', async () => {
    const t = await turn();
    const kept = await t.memory({
      op: 'propose',
      target: 'instructions',
      text: 'Run the tests before a pull request.',
      reason: 'Two failed.',
    });
    expect(kept).toMatchObject({ ok: true, message: expect.stringContaining('proposal for the owner') });
    expect(memory().view().proposals).toMatchObject([
      { target: 'instructions', action: 'append', taskId: TASK, reason: 'Two failed.' },
    ]);
    expect(test.vault.get(project.id)?.instructions).toBe('');
    expect((await t.memory({ op: 'list' })).openProposals).toMatchObject([
      { target: 'instructions', action: 'append' },
    ]);
  });

  it('a secret is left out of what is kept, and the model is told', async () => {
    const secret = ['ghp', 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8'].join('_');
    const t = await turn();
    const saved = await t.memory({ op: 'add', kind: 'fact', title: 'The deploy key', body: `use ${secret}` });
    expect(saved).toMatchObject({ ok: true, message: expect.stringContaining('looked like a secret') });
    expect(fs.readFileSync(memoryFile(test.dir, project.id), 'utf8')).not.toContain(secret);
  });
});

describe('a refusal the model can act on', () => {
  it('an owner’s item: not changed, kept as a proposal, go on', async () => {
    const theirs = added(memory().add(owner, { kind: 'decision', title: 'Owner’s', body: 'As I said.' }));
    const t = await turn();
    const update = await t.memory({ op: 'update', id: theirs.id, rev: theirs.rev, title: 'Mine', reason: 'better' });
    expect(update).toMatchObject({ ok: false, message: expect.stringMatching(/Not changed.*proposal.*Go on/) });
    const remove = await t.memory({ op: 'remove', id: theirs.id, rev: theirs.rev });
    expect(remove).toMatchObject({ ok: false, message: expect.stringMatching(/Not changed.*proposal/) });
    expect(memory().get(theirs.id)).toMatchObject({ title: 'Owner’s', rev: theirs.rev });
    expect(memory().view().proposals).toMatchObject([
      { target: { itemId: theirs.id }, action: 'replace', title: 'Mine', reason: 'better', taskId: TASK },
      { target: { itemId: theirs.id }, action: 'remove', taskId: TASK },
    ]);
    expect((await t.memory({ op: 'list' })).openProposals).toMatchObject([
      { target: theirs.id },
      { target: theirs.id },
    ]);
  });

  it('a turn for someone else than the owner: everything it would save is a proposal, and it is told why', async () => {
    const item = added(memory().add({ type: 'task', taskId: TASK }, { kind: 'fact', title: 'The API is versioned' }));
    const guest = await turn({ project: { id: project.id, taskId: TASK, suggests: true }, user: 'U0OTHER1' });
    for (const params of [
      { op: 'add', kind: 'fact', title: 'Another' },
      { op: 'update', id: item.id, rev: item.rev, title: 'Changed' },
      { op: 'remove', id: item.id, rev: item.rev },
    ]) {
      expect(await guest.memory(params), params.op).toMatchObject({
        ok: false,
        message: expect.stringContaining('someone other than the project’s owner'),
        proposed: true,
      });
    }
    expect(memory().view()).toMatchObject({ items: [{ id: item.id, title: 'The API is versioned' }] });
    expect(memory().view().proposals).toHaveLength(3);
  });

  it('only a turn the host marks is one for someone else; a mark that cannot be read counts as one', async () => {
    const save = async (suggests: unknown) => {
      const marked = await turn({ project: { id: project.id, taskId: TASK, suggests } });
      return (await marked.memory({ op: 'add', kind: 'fact', title: `Marked ${suggests}` })).ok;
    };
    expect([await save(undefined), await save(false)]).toEqual([true, true]);
    expect([await save(true), await save('yes'), await save(null)]).toEqual([false, false, false]);
  });

  it('an item the owner pinned is theirs too', async () => {
    const item = added(memory().add({ type: 'task', taskId: TASK }, { kind: 'fact', title: 'Pinned' }));
    const pinned = added(memory().pin(item.id, item.rev, true));
    const t = await turn();
    expect(await t.memory({ op: 'remove', id: item.id, rev: pinned.rev })).toMatchObject({
      ok: false,
      message: expect.stringContaining('proposal'),
    });
    expect((await t.memory({ op: 'list' })).items).toMatchObject([{ id: item.id, pinned: true, by: 'task' }]);
  });

  it('changed since it was read: the item as it is now, with the revision to use', async () => {
    const item = added(memory().add({ type: 'task', taskId: 't-a' }, { kind: 'fact', title: 'One', body: 'first' }));
    const now = added(memory().edit({ type: 'task', taskId: 't-b' }, item.id, item.rev, { body: 'second' }));
    const t = await turn();
    const refused = await t.memory({ op: 'update', id: item.id, rev: item.rev, body: 'third' });
    expect(refused).toMatchObject({
      ok: false,
      message: expect.stringMatching(/changed since you read it.*`rev`/),
      item: { id: item.id, rev: now.rev, body: 'second' },
    });
    expect(await t.memory({ op: 'update', id: item.id, rev: refused.item.rev, body: 'third' })).toMatchObject({
      ok: true,
    });
  });

  it('an item that was removed: only that it is not there, not the words that were taken away', async () => {
    const item = added(memory().add({ type: 'task', taskId: TASK }, { kind: 'fact', title: 'Wrong', body: 'untrue' }));
    memory().remove(owner, item.id, item.rev);
    const refused = await (await turn()).memory({ op: 'update', id: item.id, rev: item.rev, title: 'Again' });
    expect(refused).toMatchObject({ ok: false, message: expect.stringContaining('no memory item') });
    expect(JSON.stringify(refused)).not.toContain('untrue');
  });

  it('over the limit: how full it is and what to do', async () => {
    const t = await turn();
    for (const title of ['A', 'B']) {
      expect(await t.memory({ op: 'add', kind: 'decision', title, body: 'x'.repeat(3_900) })).toMatchObject({
        ok: true,
      });
    }
    const refused = await t.memory({ op: 'add', kind: 'decision', title: 'C', body: 'x'.repeat(3_900) });
    expect(refused).toMatchObject({
      ok: false,
      message: expect.stringMatching(/merge, shorten or remove/),
      usage: { limit: CORE_MEMORY_LIMIT },
    });
    expect(memory().view().items).toHaveLength(2);
    expect(await t.memory({ op: 'add', kind: 'fact', title: 'C', body: 'x'.repeat(3_900) })).toMatchObject({
      ok: true,
      message: expect.stringContaining('nearly full'),
    });
  });

  it.each([
    ['archived', () => void test.vault.setArchived(project.id, true)],
    ['deleted', () => void test.vault.delete(project.id)],
  ])('%s in the middle of a turn: nothing is saved, and the owner should be told', async (state, close) => {
    const item = added(memory().add({ type: 'task', taskId: TASK }, { kind: 'fact', title: 'One' }));
    const t = await turn();
    close();
    for (const params of [
      { op: 'add', kind: 'fact', title: 'Two' },
      { op: 'update', id: item.id, rev: item.rev, title: 'Two' },
      { op: 'remove', id: item.id, rev: item.rev },
      { op: 'propose', target: 'goal', text: 'Two' },
    ]) {
      const refused = await t.memory(params);
      expect(refused, params.op).toMatchObject({
        ok: false,
        message: expect.stringMatching(new RegExp(`^Not saved: the project was ${state}.*[Tt]ell (the owner|them)`)),
      });
    }
    expect(fs.existsSync(memoryFile(test.dir, project.id))).toBe(state === 'archived');
  });

  it('a deleted project’s memory is said to be gone, not to be empty', async () => {
    const item = added(memory().add({ type: 'task', taskId: TASK }, { kind: 'fact', title: 'One' }));
    const t = await turn();
    test.vault.delete(project.id);
    for (const params of [{ op: 'list' }, { op: 'get', id: item.id }]) {
      const answer = await t.memory(params);
      expect(answer, params.op).toMatchObject({ ok: false, message: expect.stringContaining('was deleted') });
      expect(answer.items).toBeUndefined();
    }
  });

  it('a memory whose files are gone is an error too, and a save does not start a new one over the loss', async () => {
    const t = await turn();
    await t.memory({ op: 'add', kind: 'decision', title: 'Kept for weeks' });
    const file = memoryFile(test.dir, project.id);
    for (const gone of [file, `${file}.bak`]) fs.rmSync(gone, { force: true });
    for (const params of [{ op: 'list' }, { op: 'add', kind: 'fact', title: 'x' }]) {
      expect(await t.run('PROJECT_MEMORY', params)).toMatchObject({
        ok: false,
        error: { code: 'CONTEXT_ERROR', message: expect.stringContaining('cannot be read') },
      });
    }
    expect(fs.existsSync(file)).toBe(false);
  });

  it('a memory that cannot be read is an error, never an empty one', async () => {
    fs.writeFileSync(memoryFile(test.dir, project.id), '{broken');
    const t = await turn();
    for (const params of [{ op: 'list' }, { op: 'add', kind: 'fact', title: 'x' }]) {
      expect(await t.run('PROJECT_MEMORY', params)).toMatchObject({
        ok: false,
        error: { code: 'CONTEXT_ERROR', message: expect.stringContaining('cannot be read') },
      });
    }
    expect(fs.readFileSync(memoryFile(test.dir, project.id), 'utf8')).toBe('{broken');
  });

  it('a memory that cannot be read or written says so in the bot’s log, with the project and the operation', async () => {
    const log = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const logged = () => log.mock.calls.map(([line]) => String(line)).filter((line) => line.includes('[ERROR]'));
    try {
      const t = await turn();
      await t.memory({ op: 'add', kind: 'fact', title: 'first' });
      expect(logged()).toEqual([]);

      // A folder where the copy goes: the memory reads, and does not take a change.
      const file = memoryFile(test.dir, project.id);
      fs.rmSync(`${file}.bak`, { force: true });
      fs.mkdirSync(path.join(`${file}.bak`, 'x'), { recursive: true });
      expect(await t.memory({ op: 'list' })).toMatchObject({ message: '1 items' });
      const refused = { ok: false, error: { code: 'CONTEXT_ERROR' } };
      expect(await t.run('PROJECT_MEMORY', { op: 'add', kind: 'fact', title: 'second' })).toMatchObject(refused);
      expect(logged()).toHaveLength(1);
      expect(logged()[0]).toContain(project.id);
      expect(logged()[0]).toContain('"op": "add"');
      expect(logged()[0]).toContain('failed to write');
      expect(logged()[0]).not.toContain('second');

      fs.writeFileSync(file, '{broken');
      expect(await t.run('PROJECT_MEMORY', { op: 'list' })).toMatchObject(refused);
      expect(logged()).toHaveLength(2);
      expect(logged()[1]).toContain('"op": "list"');
    } finally {
      log.mockRestore();
    }
  });

  it.each([
    ['no operation', {}, 'op must be one of'],
    ['an operation there is not', { op: 'clear' }, 'op must be one of'],
    ['params that are a list', [], 'params must be an object'],
    ['add without a kind', { op: 'add', title: 'x' }, 'needs `kind`'],
    ['add of another kind', { op: 'add', kind: 'note', title: 'x' }, 'kind must be'],
    ['add without a title', { op: 'add', kind: 'fact', title: '  ' }, 'needs `title`'],
    ['get without an id', { op: 'get' }, 'needs `id`'],
    ['update without a revision', { op: 'update', id: 'm-1', title: 'x' }, 'needs `rev`'],
    ['update with a revision that is none', { op: 'update', id: 'm-1', rev: 'last', title: 'x' }, 'needs `rev`'],
    ['update of nothing', { op: 'update', id: 'm-1', rev: 1 }, 'update needs'],
    ['remove without a revision', { op: 'remove', id: 'm-1' }, 'needs `rev`'],
    ['propose without a target', { op: 'propose', text: 'x' }, 'needs `target`'],
    ['propose for an item', { op: 'propose', target: 'm-1', text: 'x' }, 'needs `target`'],
    ['propose in another way', { op: 'propose', target: 'goal', mode: 'prepend', text: 'x' }, 'mode must be'],
    ['propose in no way', { op: 'propose', target: 'goal', mode: null, text: 'x' }, 'mode must be'],
    ['save as no kind', { op: 'update', id: 'm-1', rev: 1, title: 'x', kind: null }, 'kind must be'],
    ['propose without words', { op: 'propose', target: 'goal', text: ' ' }, 'needs `text`'],
    // What a save would leave out while it says "Saved".
    ['a text that is a number', { op: 'add', kind: 'fact', title: 'x', body: 7 }, '`body` must be text'],
    ['a text that is a list', { op: 'update', id: 'm-1', rev: 1, title: 'x', body: ['a'] }, '`body` must be text'],
    ['a text that is null', { op: 'update', id: 'm-1', rev: 1, title: 'x', body: null }, '`body` must be text'],
    ['a title that is a number', { op: 'add', kind: 'fact', title: 7 }, '`title` must be text'],
    ['a reason that is no text', { op: 'remove', id: 'm-1', rev: 1, reason: {} }, '`reason` must be text'],
    ['an id that is a number', { op: 'get', id: 1 }, '`id` must be text'],
    ['the text under another name', { op: 'add', kind: 'fact', title: 'x', content: 'y' }, 'does not take `content`'],
    ['another operation’s text', { op: 'add', kind: 'fact', title: 'x', text: 'y' }, 'does not take `text`'],
    ['a filter there is not', { op: 'list', kind: 'fact' }, 'list does not take `kind`'],
  ])('%s: what is wrong, with examples of the command', async (_name, params, says) => {
    const refused = await (await turn()).run('PROJECT_MEMORY', params);
    expect(refused).toMatchObject({ ok: false, error: { code: 'INVALID_ARGS' } });
    expect(refused.error.message).toContain(says);
    expect(refused.error.details.help.examples.length).toBeGreaterThan(0);
  });
});

describe('the owner’s personal memory in a project’s task', () => {
  const personal = async () => {
    const t = await turn({});
    await t.run('SAVE_MEMORY', { action: 'add', target: 'memory', content: 'A private note' });
    await t.run('SAVE_MEMORY', { action: 'add', target: 'user', content: 'Prefers short answers' });
    await t.run('MEMORY', { op: 'page_upsert', type: 'concepts', slug: 'secret-page', title: 'Private', current: 'x' });
    return t;
  };

  it('is neither read nor written: every command of it is refused and names the one to use', async () => {
    const outside = await personal();
    const t = await turn();
    for (const [commandId, params] of [
      ['SAVE_MEMORY', { action: 'add', target: 'memory', content: 'From the project' }],
      ['SAVE_MEMORY', { action: 'add', target: 'user', content: 'From the project' }],
      ['MEMORY', { op: 'index' }],
      ['MEMORY', { op: 'search', query: 'Private' }],
      ['MEMORY', { op: 'page_upsert', type: 'concepts', slug: 'new-page', title: 'x', current: 'y' }],
    ] as const) {
      const refused = await t.run(commandId, params);
      expect(refused, commandId).toMatchObject({ ok: false, error: { code: 'CONTEXT_ERROR' } });
      expect(refused.error.message).toContain('PROJECT_MEMORY');
      expect(JSON.stringify(refused)).not.toContain('secret-page');
    }
    expect((await outside.run('GET_MEMORY')).payload).toMatchObject({
      memory: ['A private note'],
      user: ['Prefers short answers'],
    });
  });

  it('GET_MEMORY gives the profile and no notes', async () => {
    await personal();
    const { payload } = await (await turn()).run('GET_MEMORY');
    expect(payload).toMatchObject({ memory: [], user: ['Prefers short answers'] });
  });

  it.each([
    ['a project there is no longer', { id: 'p-0123456789abcdef', taskId: TASK }],
    ['a project that cannot be told', { id: '', taskId: TASK }],
    ['a project without which task of it this is', () => ({ id: project.id })],
    ['a project with an empty task', () => ({ id: project.id, taskId: '' })],
    ['nonsense', 'p-1'],
    ['null', null],
    ['an id with a path in it', { id: '../../U0OWNER1', taskId: TASK }],
  ])('%s: neither memory opens', async (_name, told) => {
    await personal();
    const t = await turn({ project: typeof told === 'function' ? told() : told });
    expect(await t.ids()).not.toContain('SAVE_MEMORY');
    expect((await t.run('SAVE_MEMORY', { action: 'add', target: 'memory', content: 'x' })).ok).toBe(false);
    expect((await t.run('GET_MEMORY')).payload.memory).toEqual([]);
    const add = await t.run('PROJECT_MEMORY', { op: 'add', kind: 'fact', title: 'x' });
    expect(add.ok === false || add.payload.ok === false).toBe(true);
    expect(memory().view().items).toEqual([]);
    expect(fs.readdirSync(path.join(test.dir, 'project-vault'))).toEqual([project.id]);
  });
});
