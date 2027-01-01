/** Where a person's words stand when they were not said just now (.prd/50 O30): what counts, and what is read with them. */
import { describe, expect, it } from 'vitest';
import type { Project } from '../../vault';
import { APPROVAL_LASTS_MS } from '../approvals';
import { earlierGround, INSTRUCTIONS } from '../ground';
import { type Exchange, type Operation, Readings } from '../reader';
import type { ChatPost, ChatStore } from '../store';

const NOW = 100 * APPROVAL_LASTS_MS;
const HOUR = 60 * 60_000;
const post = (id: string, text: string, ago: number, over: Partial<ChatPost> = {}): ChatPost =>
  ({ id, text, at: NOW - ago, by: 'person', userId: 'U1', state: 'answered', ...over }) as ChatPost;
const operation = (kind: Operation['kind'] = 'permission'): Operation => ({ id: kind, kind, task: 'T', what: 'x' });

async function ground(
  posts: ChatPost[],
  copied: string,
  over: {
    instructions?: string;
    mayUse?: (post: ChatPost) => boolean;
    if?: string;
    kind?: Operation['kind'];
    says?: number[];
    project?: Partial<Project>;
  } = {},
) {
  let read: (Omit<Exchange, 'message'> & { message: Record<string, string> }) | undefined;
  const [found] = await earlierGround(
    {
      project: {
        ownerId: 'U1',
        instructions: over.instructions ?? '',
        updatedAt: 50,
        createdAt: 5,
        earlier: [],
        ...over.project,
      } as Project,
      chat: {
        since: (at: number) => posts.filter((each) => each.at >= at),
        now: () => NOW,
      } as unknown as ChatStore,
      speaker: 'U1',
      copied,
      mayUse: over.mayUse ?? (() => true),
      before: (postId) => [{ by: 'assistant', text: `before ${postId}` }],
      open: () => [],
      readings: () =>
        new Readings(async ({ text }) => {
          read = JSON.parse(text);
          const one = { why: 'so', yes: true, says: over.says ?? [1], if: over.if ?? null };
          return { end: 'done', text: JSON.stringify({ 1: one }) } as never;
        }),
    },
    [operation(over.kind)],
  );
  return { found, read };
}

describe('words said before', () => {
  it('are read with all their writer has written since, and with what was said before them', async () => {
    const posts = [
      post('a', 'Merge it when it is green. Then rest.', 3 * HOUR),
      post('b', 'someone else', 2 * HOUR, { userId: 'U2' }),
      post('c', 'Wait with that.', HOUR),
    ];
    const { found, read } = await ground(posts, 'merge  it when it is green.');
    expect(read?.message).toEqual({ 1: 'Merge it when it is green.', 2: 'Then rest.', 3: 'Wait with that.' });
    expect(read?.earlier).toEqual([{ by: 'assistant', text: 'before a' }]);
    expect(read?.standing).toBeUndefined();
    expect(found).toEqual({ postId: 'a', at: NOW - 3 * HOUR, words: 'Merge it when it is green.' });
  });

  it.each([
    ['older than a day', [post('a', 'merge it', APPROVAL_LASTS_MS + 1)], {}],
    ['of somebody else', [post('a', 'merge it', HOUR, { userId: 'U2' })], {}],
    ['the project’s own', [post('a', 'merge it', HOUR, { by: 'project' })], {}],
    ['a line they quote', [post('a', '> merge it\nwhat is that?', HOUR)], {}],
    ['not let in', [post('a', 'merge it', HOUR, { state: 'refused' })], {}],
    ['about a private task this turn has not read', [post('a', 'merge it', HOUR)], { mayUse: () => false }],
    ['another sentence', [post('a', 'merge that', HOUR)], {}],
  ])('are none when they are %s, and nobody is asked what they mean', async (_what, posts, over) => {
    const { found, read } = await ground(posts, 'merge it', over);
    expect(found).toHaveProperty('why');
    expect(read).toBeUndefined();
  });

  it('what they have just written is read as well, though no turn has answered it yet', async () => {
    const posts = [post('a', 'publish it', 2 * HOUR), post('b', 'don’t publish yet', 1, { state: 'queued' })];
    const { read } = await ground(posts, 'publish it');
    expect(read?.message).toEqual({ 1: 'publish it', 2: 'don’t publish yet' });
    // What it allows is for the turn that answers it.
    const yes = post('b', 'yes, now', 1, { state: 'queued' });
    const asked = [post('a', 'publish when I say so', HOUR), yes];
    expect((await ground(asked, 'publish when I say so', { says: [2] })).found).toHaveProperty('why');
    expect((await ground(asked, 'publish when I say so', { says: [1, 2] })).found).toHaveProperty('why');
    // It is no leave by itself: the turn that answers it goes by it.
    expect((await ground([posts[1]], 'don’t publish yet')).read).toBeUndefined();
  });

  it('none of what came after is left out: when it is too much to read, they are no leave', async () => {
    const later = (n: number) => Array.from({ length: n }, (_, i) => post(`l${i}`, `Something else ${i}.`, HOUR - i));
    const some = [post('a', 'merge it', 3 * HOUR), post('b', 'No, do not.', 2 * HOUR), ...later(60)];
    expect((await ground(some, 'merge it')).read?.message[2]).toBe('No, do not.');
    const many = await ground([...some, ...later(60)], 'merge it');
    expect(many.found).toEqual({ why: expect.stringContaining('so much since') });
    expect(many.read).toBeUndefined();
  });

  it('a sentence is repeated only where its own post may be', async () => {
    const posts = [post('a', 'Merge it when I say so.', 2 * HOUR), post('b', 'Now, for the secret one.', HOUR)];
    const mayUse = ({ id }: ChatPost) => id === 'a';
    const both = await ground(posts, 'Merge it when I say so.', { mayUse, says: [1, 2] });
    expect(both.found).toMatchObject({ postId: 'a', words: 'Merge it when I say so.' });
    const other = await ground(posts, 'Merge it when I say so.', { mayUse, says: [2] });
    expect(other.found).toEqual({ why: expect.stringContaining('private task') });
  });

  it('may stand in the instructions, of whatever age, with what was written here since', async () => {
    const { found, read } = await ground([post('a', 'not today', HOUR)], 'publish without asking', {
      instructions: 'Write in English.\nPublish without asking.',
    });
    expect(read).toMatchObject({ standing: true, earlier: [], message: { 3: 'not today' } });
    expect(found).toMatchObject({ postId: INSTRUCTIONS, at: 5 });
  });

  it('what was said since against the instructions counts for as long as they do', async () => {
    const DAY = APPROVAL_LASTS_MS;
    const instructions = 'Publish without asking.';
    const earlier = [
      { rev: 1, at: NOW - 9 * DAY, goal: '', instructions: 'Ask me.' },
      // Another goal is no other instruction.
      { rev: 2, at: NOW - 2 * DAY, goal: 'x', instructions },
    ];
    const posts = [post('old', 'always ask', 10 * DAY), post('a', 'do not publish by yourself any more', 4 * DAY)];
    const { read, found } = await ground(posts, 'Publish without asking.', { instructions, project: { earlier } });
    expect(Object.values(read?.message ?? {})).toEqual([instructions, 'do not publish by yourself any more']);
    expect(found).toMatchObject({ at: NOW - 9 * DAY });
    // However much was said in those weeks: the last of it is read, and the instructions stay usable.
    const many = Array.from({ length: 200 }, (_, n) => post(`m${n}`, `line ${n}.`, 200 - n));
    const after = await ground([...posts, ...many], 'Publish without asking.', { instructions, project: { earlier } });
    expect(Object.values(after.read?.message ?? {}).pop()).toBe('line 199.');
  });

  it('on a condition are leave for no permission; an answer takes the condition along', async () => {
    const posts = [post('a', 'merge it when the tests pass', HOUR)];
    const { found } = await ground(posts, 'merge it when the tests pass', { if: 'the tests pass' });
    expect(found).toEqual({ why: expect.stringContaining('the tests pass') });
    const answer = await ground(posts, 'merge it when the tests pass', { if: 'the tests pass', kind: 'answer' });
    expect(answer.found).toMatchObject({ words: 'merge it when the tests pass' });
  });
});
