/**
 * Where a person's words that tell to do something stand when they are not in the message that is answered now: in an
 * earlier post of theirs, or in the project's instructions. The chat's model names the sentence; here it is found, with
 * all they have written since, and what it means the second reading says (`reader.ts`), which knows nothing of what
 * tasks wrote.
 */

import type { ProjectTaskView } from '../board';
import { type Project, projectVault } from '../vault';
import { APPROVAL_LASTS_MS, ownWords, sentencesOf } from './approvals';
import { dated, type Exchange, type Operation, type Readings } from './reader';
import { type ChatDecision, type ChatPost, type ChatStore, isSaid } from './store';
import { sameWords } from './words';

/** Where the words stand when they are in the project's instructions, not in a post. */
export const INSTRUCTIONS = 'instructions';
/** How much of what they wrote later can be read with the words: any of it may take them back, so it is all or nothing. */
const SINCE_MAX = 100;
const SINCE_CHARS = 40_000;
/** In how many parts what was said since the instructions is read, each for itself. */
const PARTS_MAX = 6;

/** Words of a person that tell to do a thing, or why there are none. */
export type Ground = NonNullable<ChatDecision['said']> | { why: string };

export type Said = NonNullable<ChatDecision['said']>;
export const isGround = (found: Ground | undefined): found is Said => !!found && !('why' in found);

const NOT_FOUND =
  'The person has written no such sentence here in the last day, nor do the project’s instructions have it. Copy it exactly.';
const TOO_MUCH =
  'They have written so much since that it cannot all be read with these words, and any of it may take them back. Name a later sentence of theirs.';
const TOO_LONG_AGO =
  'They have written so much since these instructions that it cannot all be read with them, and any of it may take them back. Saved anew on the project’s page they count again.';
const NOT_HERE =
  'What says it stands in a post about a private task, and may not be repeated here. `read_post` shows it if it is for this one.';
const NOT_YET_ITS_TURN =
  'It is said only in a message of theirs that is not answered yet: that is for the turn that answers it.';
const CONDITION_NOT_HERE =
  'They allow it on a condition, and that may stand in a post about a private task: it may not be repeated here.';
const ON_CONDITION = 'They allow it only when something is so that the host cannot see';

const chars = (posts: readonly ChatPost[]): number => posts.reduce((sum, { text }) => sum + text.length, 0);
const isReadable = (posts: readonly ChatPost[]): boolean => posts.length <= SINCE_MAX && chars(posts) <= SINCE_CHARS;
/** All of them, in parts that can each be read with the instructions: none is left out, as any may take those back. */
function inParts(posts: readonly ChatPost[]): ChatPost[][] {
  const parts: ChatPost[][] = [[]];
  for (const post of posts) {
    const last = parts[parts.length - 1];
    if (last.length && !isReadable([...last, post])) parts.push([post]);
    else last.push(post);
  }
  return parts;
}

/** When the instructions became what they are; not later than that, where it is not known to the minute. */
const writtenAt = ({ earlier, instructions, createdAt }: Project): number =>
  [...earlier].reverse().find((each) => each.instructions !== instructions)?.at ?? createdAt;

export interface EarlierWords {
  project: Project;
  chat: ChatStore;
  /** Whose words count. */
  speaker: string;
  copied: string;
  /** Whether words of this post may be repeated where the thing is done. */
  mayUse(post: ChatPost): boolean;
  /** What was said here before that post, for whoever reads what it means. */
  before(postId: string): Exchange['earlier'];
  open(text: string): string[];
  /** Another place is another reading. */
  readings(): Readings;
}

/** For each thing, the sentences of theirs that tell to do it. */
export async function earlierGround(from: EarlierWords, operations: readonly Operation[]): Promise<Ground[]> {
  const { chat, speaker, copied } = from;
  // As they are now: a turn has them from when it began.
  const project = projectVault().get(from.project.id) ?? from.project;
  const wanted = sameWords(copied);
  const isTheirs = (post: ChatPost) => post.by === 'person' && post.userId === speaker && post.state !== 'refused';
  // What they have just written too, that no turn has answered yet: it may be a no.
  const theirs = chat.since(chat.now() - APPROVAL_LASTS_MS).filter(isTheirs);
  const has = (text: string) => !!wanted && sameWords(ownWords(text).text).includes(wanted);
  const usable = theirs.map((post) => isSaid(post) && has(post.text) && from.mayUse(post));
  const at = usable.lastIndexOf(true);
  const rules = speaker === project.ownerId && has(project.instructions) ? project.instructions : undefined;
  if (at < 0 && !rules) return operations.map(() => ({ why: NOT_FOUND }));

  const source = at < 0 ? { id: INSTRUCTIONS, text: rules as string, at: writtenAt(project) } : theirs[at];
  // What is said for every time holds for longer than a day, and so does what they said of it since.
  if (at >= 0) {
    const since = theirs.slice(at + 1);
    return isReadable(since) ? readWith(from, source, since, operations) : operations.map(() => ({ why: TOO_MUCH }));
  }
  const parts = inParts(chat.since(source.at).filter((post) => isTheirs(post) && sameWords(post.text) !== wanted));
  if (parts.length > PARTS_MAX || !parts.every(isReadable)) return operations.map(() => ({ why: TOO_LONG_AGO }));
  const found = await Promise.all(parts.map((since) => readWith(from, source, since, operations, true)));
  // One that takes them back is enough, wherever it stands. A condition of any part holds.
  return operations.map((_operation, n): Ground => {
    const each = found.map((grounds) => grounds[n]);
    const no = each.find((one) => !isGround(one));
    if (no) return no;
    const onlyIf = [...new Set(each.filter(isGround).flatMap((one) => one.onlyIf ?? []))].join('; ');
    return { ...(each[0] as Said), ...(onlyIf ? { onlyIf } : {}) };
  });
}

/** What these words mean together with what was written after them. */
async function readWith(
  from: EarlierWords,
  source: Pick<ChatPost, 'id' | 'text' | 'at'>,
  since: readonly ChatPost[],
  operations: readonly Operation[],
  standing = false,
): Promise<Ground[]> {
  const sentences = [source, ...since].flatMap(({ id, text, at: when }) =>
    sentencesOf(ownWords(text).text).map((sentence) => ({ postId: id, words: sentence, at: when })),
  );
  const message = sentences.map(({ words }) => words);
  const said: Exchange = {
    message,
    ...(standing ? { standing: true as const } : {}),
    earlier: standing ? [] : from.before(source.id),
    open: from.open(message.join('\n')),
  };
  const found = await from.readings().of(said, dated(operations, sentences));
  return found.map((one, n): Ground => {
    if (!one.yes) return { why: one.why };
    // The task sees to a condition of an answer: it is told of it with the words (`decidedText`).
    if (one.onlyIf && operations[n].kind !== 'answer') return { why: `${ON_CONDITION}: ${one.onlyIf}.` };
    // Each sentence goes only where its own post may be repeated.
    const open = (id: string) => id === source.id || since.some((post) => post.id === id && from.mayUse(post));
    const says = one.says.map((number) => sentences[number]).filter(({ postId }) => open(postId));
    if (!says.length) return { why: NOT_HERE };
    // It is in the reader's words, out of all that was read.
    if (one.onlyIf && !since.every((post) => from.mayUse(post))) return { why: CONDITION_NOT_HERE };
    // Such a word may stop it. It allows nothing before its own turn, which would do the same once more.
    if (since.some(({ id, state }) => state === 'queued' && says.some(({ postId }) => postId === id)))
      return { why: NOT_YET_ITS_TURN };
    return {
      ...{ postId: says[0].postId, at: says[0].at, words: says.map(({ words }) => words).join(' ') },
      ...(one.onlyIf ? { onlyIf: one.onlyIf } : {}),
    };
  });
}
