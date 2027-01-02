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
import { belowPrivate, saidPrivate, sameWords } from './words';

/** Where the words stand when they are in the project's instructions, not in a post. */
export const INSTRUCTIONS = 'instructions';
/** How much of what they wrote later can be read with the words: any of it may take them back, so it is all or nothing. */
const SINCE_MAX = 100;
const SINCE_CHARS = 40_000;
/** With the instructions, which count for longer than a day: more. Beyond that their person is asked. */
const STANDING_MAX = 600;
const STANDING_CHARS = 150_000;
const SENTENCES_MAX = 4_000;

/** `rule`: an instruction of the project allows it, whichever words say it. `since`: the oldest post that it takes besides. */
export type Said = NonNullable<ChatDecision['said']> & { rule?: true; since?: number };
/** Words of a person that tell to do a thing, or why there are none. */
export type Ground = Said | { why: string };

export const isGround = (found: Ground | undefined): found is Said => !!found && !('why' in found);

const NOT_FOUND =
  'The person has written no such sentence here in the last day, nor do the project’s instructions have it. Copy it exactly.';
const TOO_MUCH =
  'They have written so much since that it cannot all be read with these words, and any of it may take them back. Name a later sentence of theirs.';
const TOO_LONG_AGO =
  'They have written so much since these instructions that it cannot all be read with them, and any of it may take them back: this one is theirs to decide.';
const NOT_HERE =
  'What says it stands in a post about a private task, and may not be repeated here. `read_post` shows it if it is for this one.';
const NOT_YET_ITS_TURN =
  'It is said only in a message of theirs that is not answered yet: that is for the turn that answers it.';
const SAYS_PRIVATE = 'These words say themselves that something is private.';
const UNCLEAR = 'It cannot be told which words of that post are theirs: it has a block of code without an end.';
const LONG_AGO = 'They said that more than a day ago, of one thing. Ask whether it still holds.';
const NOT_SAID_WHY =
  'What they wrote since, or a condition they made, may speak against it, and part of that is private: it is theirs to decide.';
const ON_CONDITION = 'They allow it only when something is so that the host cannot see';

const chars = (posts: readonly ChatPost[]): number => posts.reduce((sum, { text }) => sum + text.length, 0);
/** When the instructions became what they are; not later than that, where it is not known to the minute. */
export const writtenAt = ({ earlier, instructions, instructionsAt, createdAt }: Project): number =>
  instructionsAt ?? [...earlier].reverse().find((each) => each.instructions !== instructions)?.at ?? createdAt;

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
  /** Whether all of that may be repeated where the thing is done. */
  mayUseBefore(postId: string): boolean;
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
  const all = at < 0 ? chat.allSince(source.at) : undefined;
  if (at < 0 && !all) return operations.map(() => ({ why: TOO_LONG_AGO }));
  const since = all ? all.filter(isTheirs) : theirs.slice(at + 1);
  const [posts, room, why] = at < 0 ? [STANDING_MAX, STANDING_CHARS, TOO_LONG_AGO] : [SINCE_MAX, SINCE_CHARS, TOO_MUCH];
  if (since.length > posts || chars(since) > room) return operations.map(() => ({ why }));
  // Where nobody can tell what of a post is pasted, all of it is read: it may be a no, and it allows nothing.
  const sentences = [source, ...since].flatMap(({ id, text, at: when }) => {
    const own = ownWords(text);
    return sentencesOf(own.open ? text : own.text).map((words) => ({ postId: id, words, at: when, unclear: own.open }));
  });
  if (sentences.length > SENTENCES_MAX) return operations.map(() => ({ why }));
  const message = sentences.map(({ words }) => words);
  const said: Exchange = {
    message,
    ...(at < 0 ? { standing: true as const } : {}),
    earlier: at < 0 ? [] : from.before(source.id),
    open: from.open(message.join('\n')),
  };
  const found = await from.readings().of(said, dated(operations, sentences));
  // Of one that no turn has answered nobody knows yet whom it concerns.
  const isShared = (post: Pick<ChatPost, 'state'>) =>
    !post.state || post.state === 'answered' || post.state === 'running';
  // The reader's own words tell of all it read: they go no further than every one of these may.
  const isOpen =
    !saidPrivate(source.text) &&
    [...(at < 0 ? [] : [theirs[at]]), ...since].every(
      (post) => isShared(post) && from.mayUse(post) && !saidPrivate(post.text),
    );
  // So may a condition that is only in what was said before them.
  const isOpenBefore = at < 0 || from.mayUseBefore(source.id);
  const texts = [source, ...since].map(({ text }) => text);
  return found.map((one, n): Ground => {
    if (!isOpen && (!one.yes || one.onlyIf)) return { why: NOT_SAID_WHY };
    if (one.yes && one.onlyIf && !isOpenBefore) return { why: NOT_SAID_WHY };
    if (!one.yes) return { why: one.why };
    // The task sees to a condition of an answer: it is told of it with the words (`decidedText`).
    if (one.onlyIf && operations[n].kind !== 'answer') return { why: `${ON_CONDITION}: ${one.onlyIf}.` };
    // Each sentence goes only where its own post may be repeated, and it takes all of them to say it: “when I say so”
    // is no yes without the “now”.
    const open = (id: string) => id === source.id || since.some((post) => post.id === id && from.mayUse(post));
    const says = one.says.map((number) => sentences[number]);
    if (!says.length || !says.every(({ postId }) => open(postId))) return { why: NOT_HERE };
    const quoted = says.map(({ words }) => words);
    if (quoted.some((each) => saidPrivate(each)) || belowPrivate(quoted, texts)) return { why: SAYS_PRIVATE };
    // Such a word may stop it. It allows nothing before its own turn, which would do the same once more.
    const cited = new Set(one.says.map((number) => sentences[number].postId));
    if (since.some((post) => cited.has(post.id) && !isShared(post))) return { why: NOT_YET_ITS_TURN };
    if (one.says.some((number) => sentences[number].unclear)) return { why: UNCLEAR };
    // What they said of one thing holds for a day; only the instructions hold for longer.
    const old = ({ postId, at: when }: (typeof sentences)[number]) =>
      postId !== INSTRUCTIONS && chat.now() - when > APPROVAL_LASTS_MS;
    if (one.says.some((number) => old(sentences[number]))) return { why: LONG_AGO };
    // It holds no longer than the oldest post it needs.
    const posts = says.filter(({ postId }) => postId !== INSTRUCTIONS).map(({ at: when }) => when);
    const oldest = posts.length ? Math.min(...posts) : undefined;
    // Under a rule it is the rule that allows it, also where the words that count are of a later post. Those are shown to
    // whoever may see that post.
    // A rule is read by fewer people than a post: beside the words of one it is not quoted, only said to be there (`rule`).
    const ofPosts = says.filter((each) => each.postId !== INSTRUCTIONS);
    const shown = ofPosts.length ? ofPosts : says;
    const [{ postId, at: when }] = shown;
    return {
      ...(at < 0 ? { rule: true as const, ...(oldest === undefined ? {} : { since: oldest }) } : {}),
      ...{
        postId,
        at: at < 0 ? when : (oldest ?? when),
        words: shown.map(({ words }) => words).join(' '),
      },
      ...(one.onlyIf ? { onlyIf: one.onlyIf } : {}),
    };
  });
}
