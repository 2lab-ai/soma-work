/**
 * A project's chat as it is kept: one conversation per project, in the project's own folder of the vault
 * (`chat.json`, older posts in `chat-<n>.json`). There is no second chat because there is no second file.
 *
 * What was said, the ends of tasks that wait to be told, and the orders given to tasks are in the same file on purpose:
 * a report and the mark that it was told are one write, so a bot that dies tells it again or not, never twice.
 *
 * Held in memory and written through, every call synchronous, like the vault: a change is made on a copy, written, and
 * only then taken, so a write that fails changes nothing and no reader sees half of one. A file that cannot be read is
 * an error, never an empty chat.
 */

import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { atomicWriteJson, readJsonWithBackup } from '@soma/common/atomic-json';
import type { DisplayLang } from '@soma/common/i18n';
import { projectDir } from '@soma/process-shared/projects/memory.js';
import type { SessionTokens } from '../../task-turn/epic-cost';
import { prKey } from './pull-requests';

/** The posts the live file holds; over it, the older half goes to the next numbered file. */
export const LIVE_POSTS_MAX = 200;
/** Told events and finished orders are kept this many: enough to know a repeated one. */
const SETTLED_MAX = 500;
/** As long as an approval lasts (`APPROVAL_LASTS_MS`). */
const ORDER_KEEPS_MS = 24 * 60 * 60_000;
/** What holds an approval up stays in the live file for as long as one lasts (`APPROVAL_LASTS_MS`). */
const HOLDS_UP_MS = 24 * 60 * 60_000;

export interface ChatFile {
  id: string;
  name: string;
  mimetype: string;
  size: number;
}

/** A task shown under a post. Its state is not here: the page has it from the project's board. */
export interface ChatTaskRef {
  /** Not there while a new task waits in its person's line: it has no number yet, and its thread names it. */
  taskId?: string;
  threadKey?: string;
  /**
   * `new`: started for this post; `again`: an earlier task was instructed; `approved`: it was given the person's
   * approval; `passing`: it is not known yet that it has it; `held`: it gets that once others' pull requests are merged; `waiting`: once newer words are answered;
   * `report`: the post tells of it.
   */
  how: 'new' | 'again' | 'approved' | 'passing' | 'held' | 'waiting' | 'report';
}

export interface ChatSuggestion {
  id: string;
  title: string;
  /** What the project adds to the person's words when it is started. */
  context: string;
  /** An earlier task it is for; not there: a new one. */
  taskId?: string;
  /** The person's post it comes from, and its words: they go along. */
  rootPostId: string;
  /** All the posts these are the words of: what goes with them has gone where it is started. */
  posts?: string[];
  words: string;
  files?: string[];
  state: 'open' | 'starting' | 'started';
  startedBy?: string;
  startedTaskId?: string;
  startedThreadKey?: string;
}

/** What a task made that the project shows under its post: a link of the task's, or one of its artifacts. */
export interface ChatResult {
  taskId: string;
  kind: 'pr' | 'issue' | 'doc' | 'link' | 'image' | 'audio' | 'video' | 'html' | 'markdown' | 'pdf' | 'text' | 'file';
  title: string;
  /** Where a link leads. */
  url?: string;
  /** The stored file, and the conversation it is kept with. */
  artifact?: { id: string; conversationId: string };
}

/** A request of a task that the project answered, on nobody's press. */
export interface ChatDecision {
  taskId: string;
  kind: 'question' | 'permission';
  /** What was asked, one line. Of a permission only the tool's name: whoever sees the task may read it. */
  what: string;
  /** The answer it gave, one line; `approve` or `deny` to a permission. */
  answer: string;
  /** Why, in the project's words. */
  because: string;
  /** Who was asked for a permission: only they see what it would run, and the why may tell of that. */
  asked?: string;
  /** The person's own words it rests on, and their post. None: it was the project's to decide. */
  said?: { postId: string; words: string; at: number; onlyIf?: string };
  at: number;
  /**
   * `begun`: written before it goes, and until it is known that it arrived. `lost`: it went nowhere, somebody else had
   * answered by then.
   */
  state: 'begun' | 'done' | 'lost';
}

/**
 * Something the project did with tasks for their person, or offers to do (`acts.ts`): under its post, with why, and an
 * offer with a yes and a no.
 */
export interface ChatAct {
  id: string;
  act: string;
  /** `shown`, `pin`: which one of the task's it is about, for whoever is asked and for the host (`acts.ts` `Aim`). */
  tasks: { taskId: string; title: string; shown?: string; pin?: string }[];
  /** What the act was given, as the tool takes it. */
  value?: string;
  ref?: string;
  /** `value` is what the person wrote, word for word. */
  own?: true;
  because: string;
  /** The person's own words it was done on, when it needed any. */
  said?: { postId: string; words: string; at: number };
  at: number;
  /** Of one that was pressed: the tasks it is done with by now. Should the bot die, only the others are offered again. */
  did?: string[];
  /** `open`: offered · `doing`: written down before it is done · `declined`: a person said no. */
  state: 'open' | 'doing' | 'done' | 'declined';
  /** Who pressed. */
  by?: string;
  /** Why it did not work, or not for all of them. */
  error?: string;
}

/**
 * `held` waits for the project's owner to let it in · `queued` waits for its turn · `running` · `answered` · `failed`
 * can be sent again · `refused` by the owner · `dropped`: the project was archived before its turn.
 */
export type PersonPostState = 'held' | 'queued' | 'running' | 'answered' | 'failed' | 'refused' | 'dropped';

export interface ChatPost {
  id: string;
  at: number;
  by: 'person' | 'project';
  text: string;
  /** Whose words, or on whose account the project wrote. */
  userId: string;
  // A person's post.
  /** The page's own number for it: the same request sent again is the same post. */
  requestId?: string;
  state?: PersonPostState;
  files?: ChatFile[];
  /** The language its page was in, when that is not Korean: for what is written around it, if they saved none. */
  lang?: DisplayLang;
  /** Who let this one post in, when its writer may not instruct the project. */
  letInBy?: string;
  /** Why it failed or was refused, for its writer. */
  error?: string;
  /**
   * It has no whole answer, and may change what its writer had approved: nothing goes on by that until this is sent again
   * or they approve anew.
   */
  holdsUp?: true;
  /** Its writer sent it again after it had failed: it is answered by itself, whatever they have written since. */
  again?: true;
  // The project's post.
  answers?: string[];
  tasks?: ChatTaskRef[];
  suggestions?: ChatSuggestion[];
  /** The requests the project answered in this turn. */
  decided?: ChatDecision[];
  results?: ChatResult[];
  /** What it did with tasks besides instructing them, and what it offers to do. */
  acts?: ChatAct[];
  /** What the person may want to say next, as they would write it. */
  next?: string;
  /** It stopped before its end: a person stopped it, a limit was reached, or the model failed. */
  cut?: 'stopped' | 'limit' | 'failed';
  /** The tasks whose content went into it. On a person's post: into its answer. Who may not see one does not see it. */
  about?: string[];
  /** What tasks it names waited for when it was written, as far as it told of it: a yes after it can mean it. */
  asked?: ChatAsked[];
}

/** One thing a task waited for a person with (`TaskWait`). Its number is one only within its task. */
export interface ChatAsked {
  id: string;
  taskId: string;
  kind: 'question' | 'permission';
  text: string;
  /** No call: whether its goal goes on, or its plan starts. */
  card?: 'goal' | 'plan';
}

/**
 * The permissions a post told of. They have no numbers: the next post would count anew, and “the second” be
 * another one there.
 */
export const permissionsAsked = ({ asked = [] }: Pick<ChatPost, 'asked'>): (ChatAsked & { name: string })[] =>
  asked.filter(({ kind }) => kind === 'permission').map((each) => ({ ...each, name: each.text }));

export type ChatEventKind = 'done' | 'question' | 'permission' | 'failed' | 'stopped' | 'interrupted';

export interface ChatEvent {
  /** Made of the task and of what it is: the start of the turn that ended (`endId`), or the wait's number. One of each. */
  id: string;
  taskId: string;
  kind: ChatEventKind;
  at: number;
  /** Why it failed, or what waits. The answer itself is read when it is told. */
  detail?: string;
  state: 'pending' | 'told' | 'dropped';
  /** When a report that had it was over: from then on a wait stands on the page, also when there was nothing to say. */
  toldAt?: number;
  /** The post that told it; none when there was nothing to say. */
  postId?: string;
  /** A wait: what the project answered. */
  decided?: ChatDecision;
}

/** Something a task waits for a person with, for the DM that tells them (`ProjectChats.remind`). Not news: see events. */
export interface ChatWait {
  id: string;
  /** When it was first seen. */
  at: number;
  /** Whose words the turn that asks works on. The running bot knows it, and forgets it when it stops. */
  by?: string;
  /** When its person was told. */
  remindedAt?: number;
}

/** A task by the numbers it has and had, and the thread it runs in (`ProjectTaskView`). */
export interface TaskNumbers {
  taskId: string;
  earlier?: readonly string[];
  thread?: string;
  ownerId?: string;
}

/** Whether an order went to this task: by its number, or while it has none by its thread and whose task it is. */
export const isOrderOf = (
  { taskId, threadKey, userId }: Pick<ChatOrder, 'taskId' | 'threadKey' | 'userId'>,
  { taskId: number, earlier = [], thread, ownerId }: TaskNumbers,
): boolean =>
  taskId
    ? taskId === number || earlier.includes(taskId)
    : !!threadKey && threadKey === thread && (!ownerId || ownerId === userId);

/** A person's own approval, as the host has looked it up (`approvals.ts`). It is worth what is written here, no more. */
export interface ChatApproval {
  /** Their words that say it, out of the post the order comes from, and when they wrote them. */
  quote: string;
  at: number;
  /** The last of their posts that this was read with: what they wrote after it may change it. */
  asOf: string;
  /** The pull requests that may be merged, by address. */
  merge?: string[];
  /** Where may be deployed to, in words the person said or was asked with. */
  deploy?: string[];
  /** Anything else they allow, in a few words of the project's that were held against theirs. */
  other?: string[];
  /** The task's question they say yes to, in short, and the answer the project reads out of their words, if it offers any. */
  answer?: string;
  choice?: string;
  /** When they said each of these, where that is not when they said the first of them. */
  said?: Record<string, number>;
  /** What of all this they allow only when something is so that the host cannot see, with that condition. */
  onlyIf?: Record<string, string>;
  /** Pull requests of other tasks that are to be merged before. */
  after?: string[];
  /** What of their words does not stand any more: it was taken back, or said anew. */
  gone?: string[];
  /** Nothing of it stands any more. */
  over?: true;
}

const APPROVED_KINDS = ['merge', 'deploy', 'other'] as const;
/** What an approval is for, one by one: a person may take back, or change, one of them alone. */
export const saidAt = ({ at, said }: Pick<ChatApproval, 'at' | 'said'>, thing: string): number => said?.[thing] ?? at;
export const approvedThings = (approval: ChatApproval): string[] =>
  [...APPROVED_KINDS.flatMap((kind) => approval[kind] ?? []), approval.answer].filter((each) => each !== undefined);

export interface ChatOrder {
  id: string;
  /** The post, the task and the words it is made of: the same one is given once. */
  key: string;
  at: number;
  /** The run of the turn that gave it: a turn that is run again is another one. */
  runId: string;
  /** The person's post it comes from, and what was said there, word for word. */
  rootPostId: string;
  words: string;
  /** On whose account the task runs. */
  userId: string;
  /** The language it was written in: that of its page is not known any more when no one is there. */
  lang?: DisplayLang;
  letInBy?: string;
  how: 'new' | 'again';
  title: string;
  /** Whole, as the task gets it. That of an approval is written anew when it goes later: some of it may be over by then. */
  text: string;
  /** Of an approval: what the project added, for that. */
  context?: string;
  files?: string[];
  /** The question it answers (`TaskWait.id`): to another one it does not go. */
  answers?: string;
  /** Its task had taken this answer in, which closed the question, before the order was taken out unread. */
  closed?: true;
  approval?: ChatApproval;
  /**
   * What its task was told that this takes the place of. Should this not arrive, or be taken out of the task's line
   * unread, the task goes by that still, and hears that it does not stand (`takenBack`).
   */
  replaces?: string[];
  /**
   * These do not stand any more, and nobody knows yet whether its task has read of them: it is being taken out of the
   * task's line (`recalled`). `was`: its state before that. `instead`: the order that is given in its place.
   */
  recalling?: { things: string[]; was: 'begun' | 'sent'; by: ChatWords; after?: string[]; instead?: string };
  /** An order that tells its task what does not stand any more of what was approved; `after`: that it waits for these. */
  takenBack?: { things: string[]; after?: string[] };
  /** The private tasks whose content the one who wrote it had read: only who reads those may read it. */
  about?: string[];
  /** The messages whose words it carries, when there are more than the root. */
  posts?: string[];
  /** … and those a turn had read that gave only a person's own words: the turn may read on after a restart. */
  read?: string[];
  /** The new task would be, or is, in a conversation not everyone reads. */
  hidden?: true;
  /** That conversation. */
  channelId?: string;
  /** Not there: a new task that has no number yet. */
  taskId?: string;
  /** The task's thread, once it is known. */
  threadKey?: string;
  /** The project gave it by itself, with no new word of a person. */
  own?: true;
  /** `words` are the project's own: its answer to a question of the task. */
  decided?: true;
  /**
   * … and rests on words of its person, written `at` (none: they stand in the instructions, for every time): what they
   * wrote after `asOf` is read before it goes. `rules`: the instructions they stand in, by `rulesOf`.
   */
  grounded?: { asOf: string; at?: number; rules?: string };
  /** When one that was held began to go. */
  freedAt?: number;
  /**
   * `begun`: written before anything is sent. `sent`: the task took it. `refused`: it went nowhere, and the model was
   * told so. One left at `begun` by a bot that died is finished by the host (`unsettledOrders`). `held`: nothing was
   * sent. An approval waits for what comes before it, be it a merge or newer words; what tells a task that one does not
   * stand, until that task takes it (`OrderDesk.release`).
   */
  state: 'held' | 'begun' | 'sent' | 'refused';
}

/** Whose words an order comes from, and in which turn. */
export type ChatWords = Pick<
  ChatOrder,
  'runId' | 'rootPostId' | 'posts' | 'words' | 'userId' | 'lang' | 'letInBy' | 'about'
>;

/** Whether an order comes from one of these posts. */
export const isFromPosts = (
  { rootPostId, posts }: Pick<ChatOrder, 'rootPostId' | 'posts'>,
  postIds: readonly string[],
): boolean => (posts ?? [rootPostId]).some((id) => postIds.includes(id));

/** What is approved no more: it was taken back, or said anew. */
export interface Retraction {
  which(order: ChatOrder, thing: string): boolean;
  /** In whose words. A task that goes by it hears it from them. */
  by: ChatWords;
  /** … or what another task than that one gets of them: the words may tell of a task its readers do not know of. */
  elsewhere?: ChatWords;
  /** The task it is said anew for, and what comes before it there now. */
  task?: TaskNumbers;
  after?: readonly string[];
}

export interface ChatTurn {
  id: string;
  at: number;
  kind: 'person' | 'report';
  postIds: string[];
  eventIds: string[];
  userId: string;
  /** How often it was started: more than once when the bot died in it. */
  tries: number;
  /** What it has done so far: a later try does none of it again, and its post has all of it. */
  acts?: ChatAct[];
}

export interface ChatUsage {
  tokens: SessionTokens;
  costUsd: number;
  turns: number;
}

export interface ChatState {
  version: 1;
  createdAt: number;
  /** When someone first opened it. Before that, news is kept and not told: there is nobody to read it. */
  openedAt?: number;
  /** When its project was last archived: of what tasks did in a turn from before then nobody is told. */
  shutAt?: number;
  /** How many numbered files of older posts there are. */
  rolled: number;
  posts: ChatPost[];
  events: ChatEvent[];
  orders: ChatOrder[];
  waits?: ChatWait[];
  turn?: ChatTurn;
  usage: ChatUsage;
  /** The part of it that went into turns about private tasks: only who sees them all is told of that. */
  hidden?: ChatUsage;
}

/** A task's wait, by what it waits with: another question of the same task has another number. */
export const waitId = (taskId: string, wait: { id: string }): string => `${taskId}:${wait.id}`;
export const isWait = ({ kind }: Pick<ChatEvent, 'kind'>): boolean => kind === 'question' || kind === 'permission';
const WAITS_KEEP = 200;

const isPending = (event: ChatEvent): boolean => event.state === 'pending';
const isBegun = (order: ChatOrder): boolean => order.state === 'begun';
const isHeld = (order: ChatOrder): boolean => order.state === 'held';
const sameThing = (one: string, other: string): boolean => (prKey(one) ?? one) === (prKey(other) ?? other);
const has = (things: readonly string[], thing: string): boolean => things.some((each) => sameThing(each, thing));
/** The things of an order that still count: what it approves, or what it has to tell its task of. */
const thingsOf = ({ approval, takenBack, state }: ChatOrder): string[] =>
  state === 'refused' || approval?.over ? [] : approval ? approvedThings(approval) : (takenBack?.things ?? []);
/** A person's post that is still to be answered, or let in. */
const isOpen = (post: ChatPost): boolean => !!post.state && ['held', 'queued', 'running'].includes(post.state);

/** What a person wrote is part of the conversation once it was answered; until then, and when it never is, it is theirs. */
export const isSaid = (post: ChatPost): boolean => !post.state || post.state === 'answered';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const rows = (value: unknown): value is { id: string }[] =>
  Array.isArray(value) && value.every((row) => isRecord(row) && typeof row.id === 'string');

function validState(raw: unknown): ChatState {
  if (!isRecord(raw) || raw.version !== 1 || typeof raw.rolled !== 'number') throw new Error('not a chat');
  if (!rows(raw.posts) || !rows(raw.events) || !rows(raw.orders)) throw new Error('not a chat');
  if (raw.waits !== undefined && !rows(raw.waits)) throw new Error('not a chat');
  if (!isRecord(raw.usage) || !isRecord(raw.usage.tokens)) throw new Error('not a chat');
  return raw as unknown as ChatState;
}

export const newChatId = (kind: 'u' | 'a' | 't' | 'o' | 's' | 'f' | 'x'): string =>
  `${kind}-${randomBytes(8).toString('hex')}`;

const noUsage = (): ChatUsage => ({
  tokens: { input: 0, output: 0, cacheWrite: 0, cacheRead: 0 },
  costUsd: 0,
  turns: 0,
});

function addUsage(to: ChatUsage, used: NonNullable<TurnEnd['usage']>): void {
  to.turns += 1;
  to.costUsd += used.costUsd;
  for (const key of ['input', 'output', 'cacheWrite', 'cacheRead'] as const) to.tokens[key] += used.tokens[key];
}

/** What the turns used that everyone in the project may know of. */
export function openUsage({ usage, hidden }: Pick<ChatState, 'usage' | 'hidden'>): ChatUsage {
  if (!hidden) return usage;
  const { input, output, cacheWrite, cacheRead } = usage.tokens;
  return {
    turns: usage.turns - hidden.turns,
    costUsd: Math.max(usage.costUsd - hidden.costUsd, 0),
    tokens: {
      input: input - hidden.tokens.input,
      output: output - hidden.tokens.output,
      cacheWrite: cacheWrite - hidden.tokens.cacheWrite,
      cacheRead: cacheRead - hidden.tokens.cacheRead,
    },
  };
}

/** What a turn leaves behind, all in one write. */
export interface TurnEnd {
  /** None: there was nothing to say. */
  post?: Omit<ChatPost, 'at' | 'by' | 'userId' | 'answers'>;
  /** The state its person's posts end in. */
  posts: 'answered' | 'failed';
  /** It failed, and what it was to tell is told all the same. Else that waits for the next turn. */
  told?: boolean;
  error?: string;
  holdsUp?: boolean;
  about?: string[];
  usage?: { tokens: SessionTokens; costUsd: number };
}

export class ChatStore {
  private state: ChatState | undefined;
  private gone = false;
  /** How often it was shut in this process: what began before then and is still waiting for something is over. */
  shuts = 0;
  /** The waits that are being answered now (`requests.ts`). */
  readonly answering = new Set<string>();
  private readonly coming = new Set<{ userId: string }>();

  constructor(
    private readonly dataDir: string,
    readonly projectId: string,
    readonly now: () => number = Date.now,
    private readonly livePosts = LIVE_POSTS_MAX,
  ) {}

  private file(n?: number): string {
    return path.join(projectDir(this.dataDir, this.projectId), n === undefined ? 'chat.json' : `chat-${n}.json`);
  }

  /** The project was deleted: whoever still holds this writes nothing back into its folder. */
  retire(): void {
    this.gone = true;
  }

  exists(): boolean {
    return !!this.state || fs.existsSync(this.file());
  }

  /** Someone looks at it, or writes. */
  open(): Readonly<ChatState> {
    return this.read().openedAt
      ? this.read()
      : this.change((next) => {
          next.openedAt = this.now();
          return next;
        });
  }

  /** The chat, made at the first question. */
  read(): Readonly<ChatState> {
    if (this.state) return this.state;
    const read = readJsonWithBackup(this.file(), validState);
    if (read) {
      this.state = read;
      return read;
    }
    const at = this.now();
    return this.write({ version: 1, createdAt: at, rolled: 0, posts: [], events: [], orders: [], usage: noUsage() });
  }

  /** Never into the folder of a project that is gone: that would bring a deleted one half back. */
  private mustBeThere(): void {
    if (this.gone || !fs.existsSync(projectDir(this.dataDir, this.projectId))) throw new Error('the project is gone');
  }

  private write(next: ChatState): ChatState {
    this.mustBeThere();
    atomicWriteJson(this.file(), next, {
      validatePrevious: (parsed) => {
        validState(parsed);
        return true;
      },
    });
    this.state = next;
    return next;
  }

  /** One change, one write. `make` works on a copy; what it returns goes to the caller once the change is kept. */
  private change<T>(make: (next: ChatState) => T): T {
    this.mustBeThere();
    const next = structuredClone(this.read()) as ChatState;
    const result = make(next);
    this.roll(next);
    this.write(next);
    return result;
  }

  /** The oldest posts to their own file first: a crash between the two leaves them in both, and reading drops one. */
  private roll(next: ChatState): void {
    if (next.posts.length > this.livePosts) {
      const busy = next.posts.findIndex(
        (post) =>
          isOpen(post) ||
          post.suggestions?.some((suggestion) => suggestion.state === 'starting') ||
          post.acts?.some((act) => act.state === 'doing') ||
          (post.holdsUp && this.now() - post.at <= HOLDS_UP_MS),
      );
      const half = Math.ceil(this.livePosts / 2);
      const until = busy < 0 ? half : Math.min(half, busy);
      if (until > 0) {
        atomicWriteJson(this.file(next.rolled + 1), { version: 1, posts: next.posts.slice(0, until) });
        next.posts = next.posts.slice(until);
        next.rolled += 1;
      }
    }
    // The last of each task stays: a wait that is still open, or a turn that was cut, is seen again at every look.
    const last = new Set(new Map(next.events.map((event) => [event.taskId, event.id])).values());
    next.events = settledCut(next.events, (event) => event.state !== 'pending' && !last.has(event.id));
    // An approval can be taken back as long as it lasts, however much was settled since.
    const lasts = ({ approval, grounded, at }: ChatOrder) =>
      approval
        ? !approval.over && this.now() - approval.at <= ORDER_KEEPS_MS
        : !!grounded && this.now() - at <= ORDER_KEEPS_MS;
    next.orders = settledCut(next.orders, (order) => !isBegun(order) && !isHeld(order) && !lasts(order));
  }

  // ── Posts ──

  post(id: string): ChatPost | undefined {
    return this.read().posts.find((post) => post.id === id) ?? this.older().find((post) => post.id === id);
  }

  /** The posts of one numbered file, the oldest first. The highest number (`rolled`) is the newest. */
  olderFile(n: number): ChatPost[] {
    const read = readJsonWithBackup(this.file(n), (raw) => {
      if (!isRecord(raw) || !rows(raw.posts)) throw new Error('not a chat');
      return raw.posts as unknown as ChatPost[];
    });
    const live = new Set(this.read().posts.map((post) => post.id));
    return (read ?? []).filter((post) => !live.has(post.id));
  }

  /** All posts before the live file, the newest first. */
  older(): ChatPost[] {
    const { rolled } = this.read();
    return Array.from({ length: rolled }, (_, n) => this.olderFile(rolled - n).reverse()).flat();
  }

  /** All posts from `at` on, the oldest first, whichever file they are in by now. */
  since(at: number): ChatPost[] {
    return this.scan(at).posts;
  }

  /** The same, for who has to know all of them; undefined: a file of them is not there any more. */
  allSince(at: number): ChatPost[] | undefined {
    const { posts, whole } = this.scan(at);
    return whole ? posts : undefined;
  }

  private scan(at: number): { posts: ChatPost[]; whole: boolean } {
    const { posts, rolled } = this.read();
    const young = ({ at: when }: ChatPost) => when >= at;
    const files = [posts.filter(young)];
    for (let n = rolled; n > 0; n -= 1) {
      const file = this.olderFile(n);
      // No file is empty: this one is lost, and what is before it may belong here.
      if (!file.length) return { posts: files.flat(), whole: false };
      const older = file.filter(young);
      if (!older.length) break;
      files.unshift(older);
    }
    return { posts: files.flat(), whole: true };
  }

  /** A person's words. The same request again is the post that is there. */
  say(input: Pick<ChatPost, 'text' | 'userId' | 'requestId' | 'files' | 'letInBy' | 'lang'> & { held?: boolean }): {
    post: ChatPost;
    made: boolean;
  } {
    const { held, ...given } = input;
    const known = given.requestId
      ? this.read().posts.find((post) => post.requestId === given.requestId && post.userId === given.userId)
      : undefined;
    if (known) return { post: known, made: false };
    return this.change((next) => {
      const post: ChatPost = {
        id: newChatId('u'),
        at: this.now(),
        by: 'person',
        ...given,
        state: held ? 'held' : 'queued',
      };
      next.posts.push(post);
      return { post, made: true };
    });
  }

  /** Move a person's post on; undefined when it was not in one of those states any more. */
  movePost(
    id: string,
    from: readonly PersonPostState[],
    to: PersonPostState,
    more: Pick<ChatPost, 'letInBy' | 'error' | 'again'> = {},
  ): ChatPost | undefined {
    const now = this.read().posts.find((post) => post.id === id);
    if (!now?.state || !from.includes(now.state)) return undefined;
    return this.change((next) => {
      const post = next.posts.find((each) => each.id === id) as ChatPost;
      delete post.error;
      delete post.holdsUp;
      Object.assign(post, more, { state: to });
      return post;
    });
  }

  // ── Turns ──

  /**
   * The project was archived: nothing that is open here goes on, also when it is brought back. A reply that is being
   * written belongs to no turn from now on, so its end says nothing.
   */
  shut(): void {
    this.shuts += 1;
    this.change((next) => {
      next.shutAt = this.now();
      delete next.turn;
      for (const post of next.posts) if (isOpen(post)) post.state = 'dropped';
      for (const event of next.events) if (isPending(event)) event.state = 'dropped';
      for (const order of next.orders) {
        if (isBegun(order) || isHeld(order)) order.state = 'refused';
        if (order.approval) order.approval.over = true;
      }
    });
  }

  /** Start one, or start the one the bot died in once more. */
  startTurn(input: Omit<ChatTurn, 'id' | 'at' | 'tries'>): ChatTurn {
    return this.change((next) => {
      const turn: ChatTurn = { id: newChatId('t'), at: this.now(), tries: 1, ...input };
      next.turn = turn;
      for (const post of next.posts) if (input.postIds.includes(post.id)) post.state = 'running';
      return turn;
    });
  }

  retryTurn(): ChatTurn | undefined {
    if (!this.read().turn) return undefined;
    return this.change((next) => {
      const turn = next.turn as ChatTurn;
      turn.tries += 1;
      return turn;
    });
  }

  /** What a running turn has read of private tasks. Its end may never be written: the next try must know it. */
  noteReads(turnId: string, about: readonly string[]): void {
    const { turn } = this.read();
    if (turn?.id !== turnId || !turn.postIds.length) return;
    this.change((next) => {
      for (const post of next.posts) {
        if (turn.postIds.includes(post.id)) post.about = [...new Set([...(post.about ?? []), ...about])];
      }
    });
  }

  /**
   * The end of the running turn: its post, the posts it answered, the events it told and what it cost, in one write.
   * False when it is not the turn that runs: of a late end only the cost counts.
   */
  endTurn(turnId: string, end: TurnEnd): boolean {
    const runs = this.read().turn?.id === turnId;
    if (!runs && !end.usage) return false;
    return this.change((next) => {
      if (end.usage) {
        addUsage(next.usage, end.usage);
        if (end.about?.length) {
          next.hidden ??= noUsage();
          addUsage(next.hidden, end.usage);
        }
      }
      if (!runs) return false;
      const turn = next.turn as ChatTurn;
      delete next.turn;
      const said: ChatPost | undefined = end.post && {
        ...end.post,
        at: this.now(),
        by: 'project',
        userId: turn.userId,
        ...(turn.postIds.length ? { answers: turn.postIds } : {}),
      };
      if (said) next.posts.push(said);
      for (const post of next.posts) {
        if (!turn.postIds.includes(post.id)) continue;
        post.state = end.posts;
        if (end.error) post.error = end.error;
        if (end.holdsUp) post.holdsUp = true;
        if (end.about?.length) post.about = end.about;
      }
      if (end.posts === 'answered' || end.told) {
        for (const event of next.events) {
          if (!isPending(event) || !turn.eventIds.includes(event.id)) continue;
          event.state = 'told';
          event.toldAt = this.now();
          if (said) event.postId = said.id;
        }
      }
      return true;
    });
  }

  // ── Events ──

  /** The end of something in a task. False: it is known already. */
  addEvent(event: Omit<ChatEvent, 'state' | 'postId'>): boolean {
    if (this.read().events.some((known) => known.id === event.id)) return false;
    return this.change((next) => {
      // Nobody reads it yet: of each task only the last is worth telling once someone does.
      if (!next.openedAt) {
        next.events = next.events.filter((known) => !isPending(known) || known.taskId !== event.taskId);
      }
      next.events.push({ ...event, state: 'pending' });
      return true;
    });
  }

  pending(): ChatEvent[] {
    return this.read().events.filter(isPending);
  }

  /** What waits now, each with when it was first seen. One that is over is forgotten only when many newer ones are too. */
  seeWaits(open: readonly Pick<ChatWait, 'id' | 'by'>[]): ReadonlyMap<string, ChatWait> {
    const { waits: known = [] } = this.read();
    const fresh = open.filter(({ id }) => !known.some((each) => each.id === id));
    if (fresh.length) {
      const now = new Set(open.map(({ id }) => id));
      const over = known.filter(({ id }) => !now.has(id)).slice(-WAITS_KEEP);
      this.change((next) => {
        next.waits = [...over, ...known.filter(({ id }) => now.has(id))].map((each) => ({ ...each }));
        for (const { id, by } of fresh) next.waits.push({ id, at: this.now(), ...(by ? { by } : {}) });
      });
    }
    return new Map((this.read().waits ?? []).map((each) => [each.id, each]));
  }

  /** Its person is told in Slack now. Written before it is sent: twice would be worse than not. */
  reminded(ids: readonly string[]): void {
    this.change((next) => {
      for (const wait of next.waits ?? []) if (ids.includes(wait.id)) wait.remindedAt = this.now();
    });
  }

  /**
   * The project answers a request: written down before the answer goes, and again with what came of it. `event`: the wait
   * as it is seen now, for one that was not noted yet.
   */
  decide(event: Omit<ChatEvent, 'state' | 'postId'>, decided: ChatDecision): void {
    this.change((next) => {
      let known = next.events.find((each) => each.id === event.id);
      if (!known) {
        known = { ...event, state: 'pending' };
        next.events.push(known);
      }
      known.decided = decided;
    });
  }

  /** How many requests the project answered by itself since a person last wrote, not on words of theirs. */
  ownDecisions(): number {
    const { posts, events } = this.read();
    const since = lastWritten(posts)?.at ?? 0;
    return events.filter(({ decided }) => decided && !decided.said && decided.at >= since).length;
  }

  /**
   * What this person wrote here that went to the task, as an instruction or as the ground of an answer the project gave
   * it: only what was said to a task says anything about it. The newest first.
   */
  saidTo(task: TaskNumbers, userId: string): { postId: string; words: string; at: number }[] {
    const { orders, events } = this.read();
    const names = new Set([task.taskId, ...(task.earlier ?? [])]);
    return [
      ...orders
        .filter((order) => order.state !== 'refused' && !order.decided && order.userId === userId)
        .filter((order) => isOrderOf(order, task) && !!order.words.trim())
        .map(({ rootPostId, words, at }) => ({ postId: rootPostId, words, at: this.post(rootPostId)?.at ?? at })),
      ...events.flatMap(({ taskId, decided }) => {
        const post = names.has(taskId) && decided?.said ? this.post(decided.said.postId) : undefined;
        return post?.userId === userId && post.by === 'person'
          ? [{ postId: post.id, words: post.text, at: post.at }]
          : [];
      }),
    ].sort((a, b) => b.at - a.at);
  }

  /** What there is no longer a reason to tell: a question that was answered. */
  dropEvents(ids: readonly string[]): void {
    if (!this.pending().some((event) => ids.includes(event.id))) return;
    this.change((next) => {
      for (const event of next.events) {
        if (isPending(event) && ids.includes(event.id)) event.state = 'dropped';
      }
    });
  }

  // ── Orders ──

  /**
   * Write an order down before it is sent. One with the same key that did not go nowhere is returned instead.
   * `replacing`: what was approved before and does not stand beside it, in the same write.
   */
  beginOrder(
    order: Omit<ChatOrder, 'id' | 'at' | 'state'>,
    state: 'begun' | 'held' = 'begun',
    replacing?: Retraction,
  ): { order: ChatOrder; made: boolean } {
    const known = this.read().orders.find((each) => each.key === order.key && each.state !== 'refused');
    if (known) return { order: known, made: false };
    return this.change((next) => {
      const made: ChatOrder = { ...order, id: newChatId('o'), at: this.now(), state };
      // One that waits for a merge does not reach its task for long: it hears now that it is not to go on.
      if (replacing) this.take(next, replacing, made.approval?.after ? undefined : made);
      next.orders.push(made);
      return { order: made, made: true };
    });
  }

  /**
   * What became of it; still `begun`: only more is known of where it goes. The first word stands: who sent it and who
   * looked for it both say how it ended, and the project may have been archived in between.
   */
  settleOrder(
    id: string,
    state: ChatOrder['state'],
    task: Partial<Pick<ChatOrder, 'taskId' | 'threadKey' | 'hidden' | 'channelId' | 'text'>> = {},
  ): ChatOrder | undefined {
    const now = this.read().orders.find((order) => order.id === id);
    if (!now || !isBegun(now)) return now;
    return this.change((next) => {
      const order = next.orders.find((each) => each.id === id) as ChatOrder;
      order.state = state;
      if (state === 'refused') this.refuse(next, order);
      if (task.hidden) order.hidden = true;
      if (task.channelId) order.channelId = task.channelId;
      if (task.taskId) order.taskId = task.taskId;
      if (task.threadKey) order.threadKey = task.threadKey;
      if (task.text) order.text = task.text;
      settleDecision(next, order);
      return order;
    });
  }

  /** It goes nowhere: what it was to take the place of does not stand either, and its task has to hear that. */
  private refuse(next: ChatState, order: ChatOrder): void {
    order.state = 'refused';
    settleDecision(next, order);
    const { replaces = [], runId, rootPostId, posts, words, userId, lang, letInBy, about } = order;
    delete order.replaces;
    const by = {
      ...{ runId, rootPostId, words, userId },
      ...(posts ? { posts } : {}),
      ...(lang ? { lang } : {}),
      ...(letInBy ? { letInBy } : {}),
      ...(about ? { about } : {}),
    };
    if (replaces.length) this.tell(next, order, replaces, by);
  }

  /** The task of this order goes by something that stands no more: what tells it so is written down with that. */
  private tell(
    next: ChatState,
    { taskId, threadKey, title, hidden }: ChatOrder,
    things: readonly string[],
    by: ChatWords,
    after: readonly string[] = [],
  ): void {
    const known = next.orders.find(
      (each) => isHeld(each) && each.takenBack && each.runId === by.runId && each.taskId === taskId,
    );
    if (known?.takenBack && (known.takenBack.after ?? []).join() === after.join()) {
      known.takenBack.things = [...new Set([...known.takenBack.things, ...things])];
      return;
    }
    const id = newChatId('o');
    next.orders.push({
      ...by,
      id,
      key: id,
      at: this.now(),
      how: 'again',
      title,
      text: '',
      ...(taskId ? { taskId } : {}),
      ...(threadKey ? { threadKey } : {}),
      ...(hidden ? { hidden } : {}),
      takenBack: { things: [...things], ...(after.length ? { after: [...after] } : {}) },
      state: 'held',
    });
  }

  /**
   * An order that went nowhere after its turn was over: no model hears of it, so the host says it, in the same write.
   * Without a post there is nothing to say. `unread`: also one that its task's line had taken, and no turn.
   */
  loseOrder(id: string, post?: Pick<ChatPost, 'text' | 'tasks' | 'about'> & { userId?: string }, unread = false): void {
    this.change((next) => {
      const order = next.orders.find((each) => each.id === id);
      if (!order || order.state === 'refused' || (order.state === 'sent' && !unread)) return;
      this.refuse(next, order);
      if (!post) return;
      // A press that came to nothing can be made again.
      for (const suggestion of next.posts.flatMap((each) => each.suggestions ?? [])) {
        if (suggestion.id === order.rootPostId) suggestion.state = 'open';
      }
      next.posts.push({ userId: order.userId, ...post, id: newChatId('a'), at: this.now(), by: 'project' });
    });
  }

  /** Those that wait: approvals for what comes before them, and what a task has to hear until it can. */
  heldOrders(): ChatOrder[] {
    return this.read().orders.filter(isHeld);
  }

  /**
   * What a held one waited for is there: from now on it is an order like any other, written (`textOf`) by what of it
   * stands. Without `answers` the question it was to answer is answered by now, and the rest of it is work. Undefined:
   * it is held no more, or nothing is left of it. `task`: what is still to be said there of the same things is said by this
   * now.
   */
  letGo(
    id: string,
    { task, taskId, answers }: Pick<ChatOrder, 'taskId' | 'answers'> & { task: TaskNumbers },
    textOf: (order: ChatOrder) => string,
  ): ChatOrder | undefined {
    if (!this.heldOrders().some((order) => order.id === id)) return undefined;
    return this.change((next) => {
      const order = next.orders.find((each) => each.id === id) as ChatOrder;
      if (!answers && order.approval?.answer && !order.closed) this.takeOut(order, [order.approval.answer]);
      if (!thingsOf(order).length) return void this.refuse(next, order);
      // Of a question that is closed the answer's words stay, and go as work.
      if (answers) order.answers = answers;
      else delete order.answers;
      order.state = 'begun';
      order.freedAt = this.now();
      if (order.approval) {
        for (const notice of next.orders) if (isOrderOf(notice, task)) this.absorb(notice, thingsOf(order), order);
      }
      if (taskId) order.taskId = taskId;
      order.text = textOf(order);
      return order;
    });
  }

  /**
   * These things are approved no more: taken back, or said anew. A task that goes by them is written to in the same write.
   * What may still wait unread in its task's line is asked for there next (`recalled`).
   */
  retract(retraction: Retraction): void {
    const { which } = retraction;
    const meant = (order: ChatOrder) => !!order.approval && thingsOf(order).some((thing) => which(order, thing));
    if (this.read().orders.some(meant)) this.change((next) => this.take(next, retraction));
  }

  /** `instead`: what is given now in their place. Its own task goes by the last word it hears and needs no other. */
  private take(next: ChatState, { which, by, elsewhere = by, task, after }: Retraction, instead?: ChatOrder): void {
    for (const order of [...next.orders]) {
      const gone = thingsOf(order).filter((thing) => which(order, thing));
      if (!gone.length) continue;
      const same = !!task && isOrderOf(order, task);
      if (order.takenBack) {
        if (same && instead) this.absorb(order, gone, instead);
        continue;
      }
      this.takeOut(order, gone);
      const said = {
        by: same ? by : elsewhere,
        ...(same && after?.length ? { after: [...after] } : {}),
        ...(same && instead ? { instead: instead.id } : {}),
      };
      if (order.state === 'held') this.hears(next, order, gone, said, instead);
      else if (order.state !== 'refused') {
        order.recalling = { things: gone, was: order.state, ...said };
        order.state = 'begun';
      }
    }
  }

  /**
   * Whether that order was still in its task's line and is out of it (`out`). Then it is held like one that never went:
   * what is left of it goes again, and the task has to hear only of what this was to take the place of there.
   */
  recalled(id: string, out: boolean): void {
    this.change((next) => {
      const order = next.orders.find((each) => each.id === id);
      const { recalling } = order ?? {};
      if (!order || !recalling) return;
      delete order.recalling;
      order.state = out ? 'held' : recalling.was;
      // The question went when the answer got in line, whoever reads it.
      if (out && order.answers) order.closed = true;
      this.hears(next, order, recalling.things, recalling);
    });
  }

  /** The task of this order may go by these things, which stand no more: another order says so there, or a notice. */
  private hears(
    next: ChatState,
    order: ChatOrder,
    gone: readonly string[],
    { by, after, instead: id }: { by: ChatWords; after?: readonly string[]; instead?: string },
    made?: ChatOrder,
  ): void {
    const { replaces = [] } = order;
    const heard = isHeld(order) ? replaces.filter((thing) => has(gone, thing)) : gone;
    order.replaces = replaces.filter((thing) => !has(gone, thing));
    if (isHeld(order) && !thingsOf(order).length) this.refuse(next, order);
    if (!heard.length) return;
    const instead = made?.id === id ? made : next.orders.find((each) => each.id === id && each.state !== 'refused');
    if (id && instead) instead.replaces = [...new Set([...(instead.replaces ?? []), ...heard])];
    else this.tell(next, order, heard, by, after);
  }

  /** What a task was still to hear of these things, the order that goes there now says. */
  private absorb(notice: ChatOrder, things: readonly string[], order: ChatOrder): void {
    const { takenBack } = notice;
    // On its way it is asked once more whether it stands (`OrderDesk.send`).
    if (!takenBack || !(isHeld(notice) || isBegun(notice))) return;
    const said = takenBack.things.filter((thing) => has(things, thing));
    if (!said.length) return;
    order.replaces = [...new Set([...(order.replaces ?? []), ...said])];
    takenBack.things = takenBack.things.filter((thing) => !said.includes(thing));
    if (!takenBack.things.length) notice.state = 'refused';
  }

  private takeOut(order: ChatOrder, gone: readonly string[]): void {
    const { approval } = order;
    if (!approval) return;
    for (const kind of APPROVED_KINDS) {
      const left = approval[kind]?.filter((thing) => !gone.includes(thing));
      if (left?.length) approval[kind] = left;
      else delete approval[kind];
    }
    for (const thing of gone) delete approval.onlyIf?.[thing];
    approval.gone = [...(approval.gone ?? []), ...gone];
    if (approval.answer && gone.includes(approval.answer)) {
      delete approval.answer;
      delete approval.choice;
      delete order.answers;
    }
    if (!approvedThings(approval).length) approval.over = true;
  }

  /**
   * Words of this person are on their way and not written down yet: a voice note is being turned into text. Nothing goes
   * on by what they said before until they are there. Call what it returns when they are, or will not be.
   */
  awaits(userId: string): () => void {
    const one = { userId };
    this.coming.add(one);
    return () => void this.coming.delete(one);
  }

  isAwaiting(userId: string): boolean {
    return [...this.coming].some((one) => one.userId === userId);
  }

  /** Words of this person wait for their turn, or are about to. */
  hasQueued(userId: string): boolean {
    return (
      this.isAwaiting(userId) || this.read().posts.some((post) => post.state === 'queued' && post.userId === userId)
    );
  }

  /** Someone has written something that is not answered yet: it may change what was approved before. */
  hasNewWords(): boolean {
    if (this.coming.size) return true;
    return this.read().posts.some(({ state }) => state === 'queued' || state === 'running');
  }

  /** What this person has written after that post, in these states. A post that is in the older files was before all here. */
  private after(id: string, userId: string, is: (post: ChatPost) => boolean): ChatPost[] {
    const { posts } = this.read();
    return posts
      .slice(posts.findIndex((post) => post.id === id) + 1)
      .filter((post) => post.userId === userId && is(post));
  }

  /** What they have written since this was read, and have no answer to: it may change it. */
  unanswered(order: Pick<ChatOrder, 'userId' | 'rootPostId' | 'posts'> & Pick<ChatApproval, 'asOf'>): ChatPost[] {
    const { asOf, userId } = order;
    return [
      ...this.after(asOf, userId, ({ state }) => state === 'queued' || state === 'running'),
      ...this.failedSince(order),
    ];
  }

  /** Whether they have written something after that post that has no whole answer yet, or are about to: it may be a no. */
  hasNewer(userId: string, asOf: string): boolean {
    return (
      this.isAwaiting(userId) ||
      !!this.after(
        asOf,
        userId,
        ({ state, holdsUp }) => state === 'queued' || state === 'running' || state === 'failed' || !!holdsUp,
      ).length
    );
  }

  /** From the post that an order comes from, for what was only read along with it has an answer of its own to get. */
  private failedSince(
    { userId, rootPostId, posts = [rootPostId] }: Pick<ChatOrder, 'userId' | 'rootPostId' | 'posts'>,
    failing: readonly string[] = [],
  ): ChatPost[] {
    const last = posts[posts.length - 1];
    const is = ({ id, state, holdsUp }: ChatPost) => state === 'failed' || !!holdsUp || failing.includes(id);
    return this.after(last, userId, is);
  }

  /**
   * What the one who approved this has written since and has no whole answer to: its turn failed, or was cut short. It may
   * take the approval back, so nothing goes on until they send it again or approve anew. `failing`: posts whose turn ends
   * like that now.
   */
  unreadSince(order: ChatOrder, failing: readonly string[] = []): ChatPost[] {
    return order.approval ? this.failedSince(order, failing) : [];
  }

  /** One that was written down as held goes now: what it takes the place of is out of its task's line. */
  start(id: string): ChatOrder | undefined {
    if (!this.heldOrders().some((order) => order.id === id)) return undefined;
    return this.change((next) => {
      const order = next.orders.find((each) => each.id === id) as ChatOrder;
      order.state = 'begun';
      return order;
    });
  }

  /** One that waited in its task's line, and is out of it: newer words of its person are read first. */
  hold(id: string): void {
    this.change((next) => {
      const order = next.orders.find((each) => each.id === id);
      if (!order || order.state === 'refused') return;
      order.state = 'held';
      // The question went when the answer got in line, whoever reads it.
      if (order.answers) order.closed = true;
    });
  }

  /** One that was on its way waits once more (`OrderDesk.release`). */
  putBack(id: string): void {
    this.change((next) => {
      const order = next.orders.find((each) => each.id === id);
      if (order && isBegun(order)) order.state = 'held';
    });
  }

  /** Whether an order may still go into its task: not once its approval was taken back, or the project archived. */
  stands(id: string): boolean {
    const order = this.read().orders.find((each) => each.id === id);
    return !!order && order.state !== 'refused' && !order.approval?.over;
  }

  /** Orders that were written down and not settled: the bot died while it sent them, or no answer came. */
  unsettledOrders(): ChatOrder[] {
    return this.read().orders.filter(isBegun);
  }

  /**
   * The work a task last got from the chat, and so whose words it comes from. An answer to its question is no work. One
   * that is still `begun` may have arrived: then nobody knows whose words the task works on.
   */
  workOrderOf(task: TaskNumbers): ChatOrder | undefined {
    return [...this.read().orders]
      .reverse()
      .find(
        (order) =>
          order.state !== 'refused' && !isHeld(order) && !order.answers && !order.takenBack && isOrderOf(order, task),
      );
  }

  /**
   * What an earlier run of this turn gave, or an earlier try of the same posts; not what the project later gave by
   * itself because of them.
   */
  ordersFor(turnId: string, runId: string, postIds: readonly string[]): ChatOrder[] {
    return this.triedFor(turnId, runId, postIds).filter(
      // A press on a suggestion is its presser's own, and its title may say what the writer of the post may not know.
      (order) => order.state !== 'refused' && !order.runId.startsWith('press:'),
    );
  }

  /** Every order that took words of these posts anywhere, whoever gave it: where they have been. */
  ordersWith(runId: string, postIds: readonly string[]): ChatOrder[] {
    return this.read().orders.filter(
      (order) => order.runId !== runId && (order.posts ?? [order.rootPostId]).some((id) => postIds.includes(id)),
    );
  }

  /** … and what it gave in vain: that it had read something private then still holds. */
  triedFor(turnId: string, runId: string, postIds: readonly string[]): ChatOrder[] {
    return this.read().orders.filter(
      (order) =>
        order.runId !== runId && (order.runId.startsWith(`${turnId}#`) || (!order.own && isFromPosts(order, postIds))),
    );
  }

  /** How many orders the project gave by itself since a person last wrote. */
  ownOrders(): number {
    const { posts, orders } = this.read();
    const since = lastWritten(posts);
    return orders.filter((order) => order.own && order.state !== 'refused' && order.at >= (since?.at ?? 0)).length;
  }

  // ── Acts ──

  /**
   * The running turn does something: written down before, and again with what came of it. Undefined: nothing did. When the
   * turn was stopped meanwhile, its post has what was under way, and is told there.
   */
  noteAct(turnId: string, id: string, act: ChatAct | undefined): void {
    if (this.read().turn?.id !== turnId) {
      if (this.act(id)?.act.state !== 'doing') return;
      this.change((next) => {
        const post = next.posts.find((each) => each.acts?.some((known) => known.id === id)) as ChatPost;
        const acts = (post.acts ?? []).flatMap((each) => (each.id === id ? (act ?? []) : each));
        if (acts.length) post.acts = acts;
        else delete post.acts;
      });
      return;
    }
    this.change((next) => {
      const turn = next.turn as ChatTurn;
      const others = (turn.acts ?? []).filter((each) => each.id !== id);
      turn.acts = act ? [...others, act] : others;
    });
  }

  act(id: string): { post: ChatPost; act: ChatAct } | undefined {
    for (const post of this.read().posts) {
      const act = post.acts?.find((each) => each.id === id);
      if (act) return { post, act };
    }
    return undefined;
  }

  /** One person's press on an offer; undefined when it is not in that state any more. */
  moveAct(
    id: string,
    from: ChatAct['state'],
    to: ChatAct['state'],
    more: Partial<Pick<ChatAct, 'by' | 'error' | 'tasks' | 'did'>> = {},
  ): ChatAct | undefined {
    if (this.act(id)?.act.state !== from) return undefined;
    return this.change((next) => {
      const act = next.posts.flatMap((post) => post.acts ?? []).find((each) => each.id === id) as ChatAct;
      delete act.error;
      Object.assign(act, more, { state: to });
      return act;
    });
  }

  // ── Suggestions ──

  suggestion(id: string): { post: ChatPost; suggestion: ChatSuggestion } | undefined {
    for (const post of this.read().posts) {
      const suggestion = post.suggestions?.find((each) => each.id === id);
      if (suggestion) return { post, suggestion };
    }
    return undefined;
  }

  /** One person's press starts it; undefined when it was pressed before. */
  moveSuggestion(
    id: string,
    from: ChatSuggestion['state'],
    to: ChatSuggestion['state'],
    more: Pick<ChatSuggestion, 'startedBy' | 'startedTaskId' | 'startedThreadKey'> = {},
  ): ChatSuggestion | undefined {
    if (this.suggestion(id)?.suggestion.state !== from) return undefined;
    return this.change((next) => {
      for (const post of next.posts) {
        const suggestion = post.suggestions?.find((each) => each.id === id);
        if (!suggestion) continue;
        Object.assign(suggestion, more, { state: to });
        return suggestion;
      }
      return undefined;
    });
  }
}

/** What the project answered a question with has arrived when its order has. */
function settleDecision(next: ChatState, { decided, answers, taskId, state }: ChatOrder): void {
  if (!decided || !answers || !taskId || state === 'begun' || state === 'held') return;
  const event = next.events.find(({ id }) => id === waitId(taskId, { id: answers }));
  const known = event?.decided;
  // One that had got in line there may still come out of it unread.
  const open = known?.state === 'begun' || (known?.state === 'done' && state === 'refused');
  if (!known || !open) return;
  const shown = next.posts.flatMap((post) => post.decided ?? []).filter((each) => each.taskId === known.taskId);
  for (const each of [known, ...shown.filter(({ at }) => at === known.at)]) {
    each.state = state === 'sent' ? 'done' : 'lost';
  }
}

/** The last words of a person that count. */
const lastWritten = (posts: readonly ChatPost[]): ChatPost | undefined =>
  [...posts].reverse().find((post) => post.by === 'person' && post.state !== 'held' && post.state !== 'refused');

/** The settled ones over the limit go, the oldest first; what is open stays however many there are. */
function settledCut<T>(all: T[], settled: (each: T) => boolean): T[] {
  let over = all.filter(settled).length - SETTLED_MAX;
  return over <= 0 ? all : all.filter((each) => !settled(each) || over-- <= 0);
}
