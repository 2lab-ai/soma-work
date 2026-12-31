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
  over: { instructions?: string; mayUse?: (post: ChatPost) => boolean; if?: string; kind?: Operation['kind'] } = {},
) {
  let read: (Omit<Exchange, 'message'> & { message: Record<string, string> }) | undefined;
  const [found] = await earlierGround(
    {
      project: { ownerId: 'U1', instructions: over.instructions ?? '', updatedAt: 5 } as Project,
      chat: { read: () => ({ posts }), now: () => NOW } as unknown as ChatStore,
      speaker: 'U1',
      copied,
      mayUse: over.mayUse ?? (() => true),
      before: (postId) => [{ by: 'assistant', text: `before ${postId}` }],
      open: () => [],
      readings: () =>
        new Readings(async ({ text }) => {
          read = JSON.parse(text);
          const one = { why: 'so', yes: true, says: [1], if: over.if ?? null };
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

  it('may stand in the instructions, of whatever age, with what was written here since', async () => {
    const { found, read } = await ground([post('a', 'not today', HOUR)], 'publish without asking', {
      instructions: 'Write in English.\nPublish without asking.',
    });
    expect(read).toMatchObject({ standing: true, earlier: [], message: { 3: 'not today' } });
    expect(found).toMatchObject({ postId: INSTRUCTIONS, at: 5 });
  });

  it('on a condition are leave for no permission; an answer takes the condition along', async () => {
    const posts = [post('a', 'merge it when the tests pass', HOUR)];
    const { found } = await ground(posts, 'merge it when the tests pass', { if: 'the tests pass' });
    expect(found).toEqual({ why: expect.stringContaining('the tests pass') });
    const answer = await ground(posts, 'merge it when the tests pass', { if: 'the tests pass', kind: 'answer' });
    expect(answer.found).toMatchObject({ words: 'merge it when the tests pass' });
  });
});
