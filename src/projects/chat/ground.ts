/**
 * Where a person's words that tell to do something stand when they are not in the message that is answered now: in an
 * earlier post of theirs, or in the project's instructions. The chat's model names the sentence; here it is found, with
 * all they have written since, and what it means the second reading says (`reader.ts`), which knows nothing of what
 * tasks wrote.
 */

import type { ProjectTaskView } from '../board';
import type { Project } from '../vault';
import { APPROVAL_LASTS_MS, ownWords, sentencesOf } from './approvals';
import type { Exchange, Operation, Readings } from './reader';
import { type ChatDecision, type ChatPost, type ChatStore, isSaid } from './store';
import { sameWords } from './words';

/** Where the words stand when they are in the project's instructions, not in a post. */
export const INSTRUCTIONS = 'instructions';
/** How many later posts of theirs are read with the words: any of them may take them back. */
const SINCE_MAX = 20;

/** Words of a person that tell to do a thing, or why there are none. */
export type Ground = NonNullable<ChatDecision['said']> | { why: string };

export type Said = NonNullable<ChatDecision['said']>;
export const isGround = (found: Ground | undefined): found is Said => !!found && !('why' in found);

const NOT_FOUND =
  'The person has written no such sentence here in the last day, nor do the project’s instructions have it. Copy it exactly.';
const ON_CONDITION = 'They allow it only when something is so that the host cannot see';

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
  const { project, chat, speaker, copied } = from;
  const wanted = sameWords(copied);
  const theirs = chat
    .read()
    .posts.filter((post) => post.by === 'person' && post.userId === speaker && isSaid(post))
    .filter(({ at }) => chat.now() - at <= APPROVAL_LASTS_MS);
  const has = (text: string) => !!wanted && sameWords(ownWords(text).text).includes(wanted);
  const usable = theirs.map((post) => has(post.text) && from.mayUse(post));
  const at = usable.lastIndexOf(true);
  const rules = speaker === project.ownerId && has(project.instructions) ? project.instructions : undefined;
  if (at < 0 && !rules) return operations.map(() => ({ why: NOT_FOUND }));

  const source =
    at < 0
      ? { id: INSTRUCTIONS, text: rules as string, at: project.updatedAt }
      : (theirs[at] as Pick<ChatPost, 'id' | 'text' | 'at'>);
  const since = theirs.slice(at + 1).slice(-SINCE_MAX);
  const sentences = [source, ...since].flatMap(({ id, text, at: when }) =>
    sentencesOf(ownWords(text).text).map((sentence) => ({ postId: id, words: sentence, at: when })),
  );
  const message = sentences.map(({ words }) => words);
  const said: Exchange = {
    message,
    ...(at < 0 ? { standing: true as const } : {}),
    earlier: at < 0 ? [] : from.before(source.id),
    open: from.open(message.join('\n')),
  };
  const found = await from.readings().of(said, operations);
  return found.map((one, n): Ground => {
    if (!one.yes) return { why: one.why };
    // The task sees to a condition of an answer: it stands in the words it is told.
    if (one.onlyIf && operations[n].kind !== 'answer') return { why: `${ON_CONDITION}: ${one.onlyIf}.` };
    const says = one.says.map((number) => sentences[number]);
    return { postId: says[0].postId, at: says[0].at, words: says.map(({ words }) => words).join(' ') };
  });
}
