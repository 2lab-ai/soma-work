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
    /** A file of older posts is not there. */
    lost?: true;
    /** Something private was said before the words. */
    secretBefore?: true;
    /** Why it is a no, by what is read with the words. */
    no?: (message: string[]) => string | undefined;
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
        allSince: (at: number) => (over.lost ? undefined : posts.filter((each) => each.at >= at)),
        now: () => NOW,
      } as unknown as ChatStore,
      speaker: 'U1',
      copied,
      mayUse: over.mayUse ?? (() => true),
      before: (postId) => [{ by: 'assistant', text: `before ${postId}` }],
      mayUseBefore: () => !over.secretBefore,
      open: () => [],
      readings: () =>
        new Readings(async ({ text }) => {
          read = JSON.parse(text);
          const why = over.no?.(Object.values(read?.message ?? {}));
          if (why) return { end: 'done', text: JSON.stringify({ 1: { why, yes: false } }) } as never;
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
    // It takes both to say it: the one alone is a yes to nothing.
    const both = await ground(posts, 'Merge it when I say so.', { mayUse, says: [1, 2] });
    expect(both.found).toEqual({ why: expect.stringContaining('private task') });
    const one = await ground(posts, 'Merge it when I say so.', { mayUse, says: [1] });
    expect(one.found).toMatchObject({ postId: 'a', words: 'Merge it when I say so.' });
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
    // However much was said in those weeks: all of it is read at once, as one line may say what another is about.
    const many = (n: number) => Array.from({ length: n }, (_, at) => post(`m${at}`, `line ${at}.`, n - at));
    const over = { instructions, project: { earlier } };
    const all = await ground([...posts, ...many(500)], 'Publish without asking.', over);
    expect(Object.values(all.read?.message ?? {})).toHaveLength(502);
    expect(all.found).toMatchObject({ postId: INSTRUCTIONS });
    // More than can be read: nothing is left out, its person is asked.
    const endless = await ground([...posts, ...many(700)], 'Publish without asking.', over);
    expect([endless.found, endless.read]).toEqual([{ why: expect.stringContaining('theirs to decide') }, undefined]);
    const lost = await ground(posts, 'Publish without asking.', { ...over, lost: true });
    expect([lost.found, lost.read]).toEqual([endless.found, undefined]);
    // … unless they have written the instructions anew since then.
    const anew = { instructions, project: { earlier, instructionsAt: NOW - HOUR } };
    expect((await ground([...posts, ...many(700)], 'Publish without asking.', anew)).found).toMatchObject({
      why: expect.stringContaining('theirs to decide'),
    });
    expect(
      (
        await ground([...posts, ...many(700)], 'Publish without asking.', {
          ...anew,
          project: { ...anew.project, instructionsAt: NOW },
        })
      ).found,
    ).toMatchObject({ postId: INSTRUCTIONS });
  });

  it('a word on one thing is no standing leave a day later, and neither is one nobody can tell from a paste', async () => {
    const instructions = 'Publish only what I name.';
    const over = { instructions, project: { createdAt: 1 } };
    const named = (ago: number) => [post('a', 'publish version 3', ago)];
    const says = [2];
    // It is the rule that allows it, and it is asked again whether that still stands; the post says for how long.
    expect((await ground(named(HOUR), instructions, { ...over, says })).found).toMatchObject({
      ...{ postId: 'a', rule: true },
      since: NOW - HOUR,
    });
    expect((await ground(named(2 * APPROVAL_LASTS_MS), instructions, { ...over, says })).found).toEqual({
      why: expect.stringContaining('a day ago'),
    });
    // All of an unclear post is read, for it may be a no; it allows nothing.
    const pasted = [post('a', 'publish version 3\n```\nlog\n``\nno, do not publish it', HOUR)];
    const { read, found } = await ground(pasted, instructions, { ...over, says });
    expect(Object.values(read?.message ?? {})).toContain('no, do not publish it');
    expect(found).toEqual({ why: expect.stringContaining('block of code') });
  });

  it('hold no longer than the oldest post they need, also where the instructions say the rest', async () => {
    const posts = [post('a', 'Ship what I name.', 20 * HOUR), post('b', 'Version 3.', HOUR)];
    expect((await ground(posts, 'Ship what I name.', { says: [1, 2] })).found).toMatchObject({ at: NOW - 20 * HOUR });
    const rule = { instructions: 'Publish what I name.' };
    const mixed = await ground(posts, 'Publish what I name.', { ...rule, says: [1, 3] });
    expect(mixed.found).toMatchObject({ postId: 'b', rule: true, since: NOW - HOUR, words: 'Version 3.' });
    expect((await ground(posts, 'Publish what I name.', rule)).found).not.toHaveProperty('since');
  });

  it('a condition that may come from something private said before them goes nowhere', async () => {
    const posts = [post('a', 'do it then', HOUR)];
    const signs = { if: 'Acme signs', kind: 'answer' as const, secretBefore: true as const };
    expect(JSON.stringify((await ground(posts, 'do it then', signs)).found)).not.toContain('Acme');
    expect((await ground(posts, 'do it then', { secretBefore: true })).found).toMatchObject({ postId: 'a' });
  });

  it('a heading that says private counts however the sentence under it is spaced', async () => {
    const posts = [post('a', 'Private:\nPublish  the draft for Acme.', HOUR)];
    expect((await ground(posts, 'Publish the draft for Acme.', { says: [2] })).found).toEqual({
      why: expect.stringContaining('private'),
    });
  });

  it('on a condition are leave for no permission; an answer takes the condition along', async () => {
    const posts = [post('a', 'merge it when the tests pass', HOUR)];
    const { found } = await ground(posts, 'merge it when the tests pass', { if: 'the tests pass' });
    expect(found).toEqual({ why: expect.stringContaining('the tests pass') });
    const answer = await ground(posts, 'merge it when the tests pass', { if: 'the tests pass', kind: 'answer' });
    expect(answer.found).toMatchObject({ words: 'merge it when the tests pass' });
    // The condition may be out of a post that may not be repeated there: then neither goes.
    const secret = post('b', 'only once the secret one is done', 1);
    const mayUse = ({ id }: ChatPost) => id === 'a';
    const both = { if: 'the secret one is done', kind: 'answer' as const, mayUse };
    expect((await ground([...posts, secret], 'merge it when the tests pass', both)).found).toEqual({
      why: expect.stringContaining('theirs to decide'),
    });
    // Nor does what the reader says of it, whether that is a no or a condition.
    const no = () => 'the secret merger is not announced';
    const told = await ground([...posts, secret], 'merge it when the tests pass', { mayUse, no });
    expect(JSON.stringify(told.found)).not.toContain('merger');
    const hushed = post('b', 'Confidential:\nOnly after Acme signs', 1);
    const signs = { if: 'Acme signs', kind: 'answer' as const };
    const acme = await ground([...posts, hushed], 'merge it when the tests pass', signs);
    expect(JSON.stringify(acme.found)).not.toContain('Acme');
    // Nor of its own post, or of one nobody has answered: whom that concerns is not known.
    const under = [post('a', 'merge it\nConfidential:\nonly after Acme signs', HOUR)];
    expect(JSON.stringify((await ground(under, 'merge it', signs)).found)).not.toContain('Acme');
    const failed = post('b', 'only after Acme signs', 1, { state: 'failed' });
    expect(
      JSON.stringify((await ground([...posts, failed], 'merge it when the tests pass', signs)).found),
    ).not.toContain('Acme');
    // Nor out of instructions that say so themselves.
    const rules = { instructions: 'Publish without asking.\nConfidential:\nOnly after Acme signs.', ...signs };
    expect(JSON.stringify((await ground([], 'Publish without asking.', rules)).found)).not.toContain('Acme');
    // What repeats a piece of the instructions may be the very thing they speak of: it is read as well.
    const freeze = [post('f', 'release freeze', 2 * APPROVAL_LASTS_MS)];
    const until = { instructions: 'Publish unless I post release freeze.', project: { createdAt: 1 } };
    const frozen = await ground(freeze, 'release freeze', until);
    expect(Object.values(frozen.read?.message ?? {})).toHaveLength(2);
    const cited = await ground([...posts, hushed], 'merge it when the tests pass', { kind: 'answer', says: [3] });
    expect(cited.found).toHaveProperty('why');
  });
});
