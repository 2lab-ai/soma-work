/**
 * What the host can look up of an approval by itself: which words of a post are its writer's own, whether they name a
 * thing, which pull request an address is of, which pull requests a task's call merges, and whether what was approved
 * gives leave to. What the words mean is not asked here: a list of words that say yes is always too loose and too strict at
 * once (`reader.ts`).
 */

import { prKey } from './pull-requests';
import { type ChatOrder, isOrderOf, type TaskNumbers } from './store';

/** An approval is for what is at hand: after this long it is asked for again. A starting point, not a measurement. */
export const APPROVAL_LASTS_MS = 24 * 60 * 60_000;

/** How long a post can be answered with a yes to what it told of. Who writes later may have forgotten what that was. */
export const POST_ASKS_MS = 24 * 60 * 60_000;

const plain = (text: string): string => text.normalize('NFC').replace(/\s+/g, ' ').trim().toLowerCase();

/**
 * What of a post its writer said themself: no line they quote, and nothing in a block of code. `open`: a block has no end,
 * so that nobody can tell what after its start is theirs.
 */
export function ownWords(post: string): { text: string; open: boolean } {
  let fence: string | undefined;
  const own = post.split('\n').filter((line) => {
    const [, mark] = /^\s*(`{3,}(?=[^`]*$)|~{3,})/.exec(line) ?? [];
    if (fence) {
      if (mark?.startsWith(fence) && line.trim() === mark) fence = undefined;
      return false;
    }
    fence = mark;
    return !mark && !/^\s*>/.test(line);
  });
  return { text: own.join('\n').trim(), open: fence !== undefined };
}

/** The sentences of a text, each as it was written. A line ends one, too. */
export const sentencesOf = (text: string): string[] =>
  text
    .split(/(?<=[.!?。…])(?=\s)|\n+/)
    .map((sentence) => sentence.replace(/\s+/g, ' ').trim())
    .filter(Boolean);

/** Whether a name stands in a text by itself: “dev” is not in “dev-tools”. */
export function saysWord(text: string, word: string): boolean {
  const name = plain(word);
  const literal = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return !!name && new RegExp(`(?<![a-z0-9_-])${literal}(?![a-z0-9_-])`).test(plain(text));
}

// ── A call that an approved merge answers ──

/** Commands of plain words alone: nothing in them is worked out by the shell, sent into a file or left running. */
function plainCommands(command: string): string[][] | undefined {
  const commands: string[][] = [[]];
  const text = command.replace(/[ \t]2>&1(?=\s|[;|]|&&|$)/g, ' ');
  const piece = /[ \t]+|(&&|\|\||[;|\n])|(?:"([^"$`\\\n]*)"|'([^'\n]*)'|([\w@%+=:,./-]+))(?=\s|[;|]|&&|$)/y;
  while (piece.lastIndex < text.length) {
    const found = piece.exec(text);
    if (!found) return undefined;
    const [, next, double, single, bare] = found;
    const word = double ?? single ?? bare;
    if (next) commands.push([]);
    else if (word !== undefined) commands[commands.length - 1].push(word);
  }
  return commands.filter((words) => words.length);
}

const READS = new Set(['--watch', '--required']);
const READ_VALUES = new Set(['--repo', '-R', '--json', '--jq', '-q', '--interval', '-i']);

/** Whether all the options are among these, and how many words are none. */
function optionsAre(args: readonly string[], alone: ReadonlySet<string>, valued: ReadonlySet<string>): number {
  let words = 0;
  for (let at = 0; at < args.length; at += 1) {
    if (valued.has(args[at])) at += 1;
    else if (!args[at].startsWith('-')) words += 1;
    else if (!alone.has(args[at]) && !valued.has(args[at].split('=')[0])) return Number.NaN;
  }
  return words;
}

/** They change nothing, and open nothing. `tail` and `head` only cut what the merge says. */
const isHarmless = ([name, ...args]: readonly string[]): boolean =>
  ['cd', 'echo', 'sleep'].includes(name) ||
  (['tail', 'head'].includes(name) && /^(?:|-n \d+|-n?\d+)$/.test(args.join(' '))) ||
  (name === 'gh' &&
    args[0] === 'pr' &&
    ['view', 'checks'].includes(args[1]) &&
    optionsAre(args.slice(2), READS, READ_VALUES) <= 1);

const MERGE_WAYS = new Set(['--squash', '-s', '--merge', '-m', '--rebase', '-r', '--auto']);
const MERGE_VALUES = new Set(['--repo', '-R', '--match-head-commit', '--subject', '-t', '--body', '-b']);

/** The pull request a `gh pr merge` merges; undefined when it does not say it whole, or does more than that. */
function mergedBy([gh, pr, merge, ...args]: readonly string[]): string | undefined {
  if (gh !== 'gh' || pr !== 'pr' || merge !== 'merge') return undefined;
  const named: string[] = [];
  let repo: string | undefined;
  for (let at = 0; at < args.length; at += 1) {
    const [, option = args[at], joined] = /^(--[\w-]+)=(.*)$/.exec(args[at]) ?? [];
    if (MERGE_VALUES.has(option)) {
      if (joined === undefined) at += 1;
      const value = joined ?? args[at];
      if (value === undefined) return undefined;
      if (option === '--repo' || option === '-R') repo = value;
    } else if (args[at].startsWith('-')) {
      if (!MERGE_WAYS.has(args[at])) return undefined;
    } else named.push(args[at]);
  }
  if (named.length !== 1) return undefined;
  const whole = prKey(named[0]);
  if (whole) return !repo || whole.startsWith(`${repo.toLowerCase()}#`) ? whole : undefined;
  return repo && /^\d+$/.test(named[0]) ? prKey(`https://github.com/${repo}/pull/${named[0]}`) : undefined;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;

/**
 * The pull requests a call merges when it does nothing else, by `prKey`; undefined when it is no such call. Read narrowly:
 * what is not plainly that is asked of a person as ever, so a miss costs one more question and never a merge nobody
 * approved.
 */
export function mergedIn({ tool, input }: { tool: string; input: unknown }): string[] | undefined {
  if (!isRecord(input)) return undefined;
  const { command, args, owner, repo, pull_number: number } = input;
  if (tool === 'mcp__github__merge_pull_request') {
    const key = prKey(`https://github.com/${owner}/${repo}/pull/${number}`);
    return key ? [key] : undefined;
  }
  let commands: readonly (readonly string[])[] | undefined;
  if (tool === 'Bash' && typeof command === 'string') commands = plainCommands(command);
  // With an account it is an environment's own, under that environment's conditions.
  else if (tool === 'mcp__dev-tools__gh' && !('account' in input) && Array.isArray(args)) {
    commands = args.every((arg) => typeof arg === 'string') ? [['gh', ...args]] : undefined;
  }
  const merged = commands?.filter((words) => !isHarmless(words)).map(mergedBy) ?? [];
  return merged.length && merged.every((key) => key !== undefined) ? (merged as string[]) : undefined;
}

/** A call that has a merge in it, whatever else it does and whether or not it can be told of what. */
export const mayMerge = ({ input }: { input: unknown }): boolean => /merge/i.test(JSON.stringify(input) ?? '');

/**
 * Whose leave it is, in which words; or that a merge waits for another one, is approved only on a condition, or that
 * nobody knows yet whether the task has the approval.
 */
export type Leave =
  | { userId: string; quote: string; orders: ChatOrder[] }
  | 'held'
  | 'condition'
  | 'unsure'
  | undefined;

/**
 * Whether a person's approvals give leave for this very call. The one place that says so, whoever asks and when: all it
 * does is merge pull requests, and each of them was approved for this task, plainly and not long ago. What was said anew
 * or taken back is not in the orders any more (`ChatStore.retract`).
 */
export function leaveToMerge(
  call: { tool: string; input: unknown } | undefined,
  task: TaskNumbers,
  orders: readonly ChatOrder[],
  now: number,
): Leave {
  if (!call) return undefined;
  const standing = orders.filter(({ approval, state }) => approval?.merge && !approval.over && state !== 'refused');
  const merged = mergedIn(call);
  // What waits for its turn waits also in a call nobody can see through.
  if (!merged) {
    const waits = standing.some((order) => order.state === 'held' && isOrderOf(order, task));
    return waits && mayMerge(call) ? 'held' : undefined;
  }
  const by = merged.map((key) => standing.find(({ approval }) => approval?.merge?.some((url) => prKey(url) === key)));
  if (by.some((order) => order?.state === 'held')) return 'held';
  // The task does the merge on the word it was given. While that may not have reached it, there is nothing to permit.
  if (by.some((order) => order?.state === 'begun')) return 'unsure';
  const quotes = new Set<string>();
  for (const [at, order] of by.entries()) {
    if (!order?.approval || !isOrderOf(order, task) || order.userId !== by[0]?.userId) return undefined;
    const { approval } = order;
    if (now - approval.at > APPROVAL_LASTS_MS) return undefined;
    if (Object.keys(approval.onlyIf ?? {}).some((what) => prKey(what) === merged[at])) return 'condition';
    quotes.add(approval.quote);
  }
  const from = by as ChatOrder[];
  return { userId: from[0].userId, quote: [...quotes].join(' '), orders: [...new Set(from)] };
}
