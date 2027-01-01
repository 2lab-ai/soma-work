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

/** The posts the live file holds; over it, the older half goes to the next numbered file. */
export const LIVE_POSTS_MAX = 200;
/** Told events and finished orders are kept this many: enough to know a repeated one. */
const SETTLED_MAX = 500;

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
   * approval; `held`: it gets that once others' pull requests are merged; `report`: the post tells of it.
   */
  how: 'new' | 'again' | 'approved' | 'held' | 'report';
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
  /** The person's own words it rests on, and their post. None: it was the project's to decide. */
  said?: { postId: string; words: string; at: number };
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
  /** What tasks it names waited for when it was written. The page shows it with the post: a yes after it can mean it. */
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

/** The permissions a post was shown with. Several of one task have a number: their texts can be the same. */
export function permissionsAsked({
  asked = [],
}: Pick<ChatPost, 'asked'>): (ChatAsked & { name: string; at?: number })[] {
  const all = asked.filter(({ kind }) => kind === 'permission');
  return all.map((each) => {
    const same = all.filter(({ taskId }) => taskId === each.taskId);
    const at = same.length > 1 ? same.indexOf(each) + 1 : undefined;
    return { ...each, name: at ? `${at}. ${each.text}` : each.text, ...(at ? { at } : {}) };
  });
}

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
  /** The pull requests that may be merged, by address. */
  merge?: string[];
  /** Where may be deployed to, in words the person said or was asked with. */
  deploy?: string[];
  /** Anything else they allow, in a few words of the project's that were held against theirs. */
  other?: string[];
  /** The task's question they say yes to, in short, and the answer the project reads out of their words, if it offers any. */
  answer?: string;
  choice?: string;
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
  approval?: ChatApproval;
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
  /** When one that was held began to go. */
  freedAt?: number;
  /**
   * `begun`: written before anything is sent. `sent`: the task took it. `refused`: it went nowhere, and the model was
   * told so. One left at `begun` by a bot that died is finished by the host (`unsettledOrders`). `held`: an approval
   * that waits for what comes before it, be it a merge or newer words; nothing was sent (`OrderDesk.release`).
   */
  state: 'held' | 'begun' | 'sent' | 'refused';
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
  about?: string[];
  usage?: { tokens: SessionTokens; costUsd: number };
}

export class ChatStore {
  private state: ChatState | undefined;
  private gone = false;
  /** How often it was shut in this process: what began before then and is still waiting for something is over. */
  shuts = 0;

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
          post.acts?.some((act) => act.state === 'doing'),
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
    next.orders = settledCut(next.orders, (order) => !isBegun(order) && !isHeld(order));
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
    const { posts, rolled } = this.read();
    const young = ({ at: when }: ChatPost) => when >= at;
    const files = [posts.filter(young)];
    for (let n = rolled; n > 0; n -= 1) {
      const older = this.olderFile(n).filter(young);
      if (!older.length) break;
      files.unshift(older);
    }
    return files.flat();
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
    more: Pick<ChatPost, 'letInBy' | 'error'> = {},
  ): ChatPost | undefined {
    const now = this.read().posts.find((post) => post.id === id);
    if (!now?.state || !from.includes(now.state)) return undefined;
    return this.change((next) => {
      const post = next.posts.find((each) => each.id === id) as ChatPost;
      delete post.error;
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
        if (end.about?.length) post.about = end.about;
      }
      if (end.posts === 'answered' || end.told) {
        for (const event of next.events) {
          if (!isPending(event) || !turn.eventIds.includes(event.id)) continue;
          event.state = 'told';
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

  /** Write an order down before it is sent. One with the same key that did not go nowhere is returned instead. */
  beginOrder(
    order: Omit<ChatOrder, 'id' | 'at' | 'state'>,
    state: 'begun' | 'held' = 'begun',
  ): { order: ChatOrder; made: boolean } {
    const known = this.read().orders.find((each) => each.key === order.key && each.state !== 'refused');
    if (known) return { order: known, made: false };
    return this.change((next) => {
      const made: ChatOrder = { ...order, id: newChatId('o'), at: this.now(), state };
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
      if (task.hidden) order.hidden = true;
      if (task.channelId) order.channelId = task.channelId;
      if (task.taskId) order.taskId = task.taskId;
      if (task.threadKey) order.threadKey = task.threadKey;
      if (task.text) order.text = task.text;
      settleDecision(next, order);
      return order;
    });
  }

  /** An order that went nowhere after its turn was over: no model hears of it, so the host says it, in the same write. */
  loseOrder(id: string, post: Pick<ChatPost, 'text' | 'tasks' | 'about'>): void {
    this.change((next) => {
      const order = next.orders.find((each) => each.id === id);
      if (!order || !(isBegun(order) || isHeld(order))) return;
      order.state = 'refused';
      settleDecision(next, order);
      // A press that came to nothing can be made again.
      for (const suggestion of next.posts.flatMap((each) => each.suggestions ?? [])) {
        if (suggestion.id === order.rootPostId) suggestion.state = 'open';
      }
      next.posts.push({ ...post, id: newChatId('a'), at: this.now(), by: 'project', userId: order.userId });
    });
  }

  /** Approvals that wait for what comes before them. */
  heldOrders(): ChatOrder[] {
    return this.read().orders.filter(isHeld);
  }

  /** What a held one waited for is there: from now on it is an order like any other. Undefined: it is held no more. */
  letGo(id: string, answers: string | undefined): ChatOrder | undefined {
    if (!this.heldOrders().some((order) => order.id === id)) return undefined;
    return this.change((next) => {
      const order = next.orders.find((each) => each.id === id) as ChatOrder;
      order.state = 'begun';
      order.freedAt = this.now();
      // The question it was to answer may be answered by now: then it is work.
      if (!answers) delete order.answers;
      return order;
    });
  }

  /**
   * These things are approved no more, one by one: taken back, or said anew. What is held loses them without a word.
   * Returned are those a task has been told of: it still goes by them.
   */
  retract(which: (order: ChatOrder, thing: string) => boolean): string[] {
    const stands = (order: ChatOrder) => !!order.approval && !order.approval.over && order.state !== 'refused';
    const goneOf = (order: ChatOrder) =>
      stands(order) ? approvedThings(order.approval as ChatApproval).filter((thing) => which(order, thing)) : [];
    const orders = this.read().orders.filter((order) => goneOf(order).length);
    if (!orders.length) return [];
    const told = orders.filter((order) => !isHeld(order)).flatMap(goneOf);
    this.change((next) => {
      for (const order of next.orders) {
        const gone = goneOf(order);
        const { approval } = order;
        if (!approval || !gone.length) continue;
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
        if (approvedThings(approval).length) continue;
        approval.over = true;
        if (isHeld(order)) order.state = 'refused';
      }
    });
    return told;
  }

  /** Someone has written something that is not answered yet: it may change what was approved before. */
  hasNewWords(): boolean {
    return this.read().posts.some(({ state }) => state === 'queued' || state === 'running');
  }

  /** An approval that was on its way waits once more: what was written meanwhile comes first (`OrderDesk.release`). */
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
      .find((order) => order.state !== 'refused' && !isHeld(order) && !order.answers && isOrderOf(order, task));
  }

  /**
   * What an earlier run of this turn gave, or an earlier try of the same posts; not what the project later gave by
   * itself because of them.
   */
  ordersFor(turnId: string, runId: string, postIds: readonly string[]): ChatOrder[] {
    return this.triedFor(turnId, runId, postIds).filter((order) => order.state !== 'refused');
  }

  /** … and what it gave in vain: that it had read something private then still holds. */
  triedFor(turnId: string, runId: string, postIds: readonly string[]): ChatOrder[] {
    return this.read().orders.filter(
      (order) =>
        order.runId !== runId &&
        (order.runId.startsWith(`${turnId}#`) ||
          (!order.own && (order.posts ?? [order.rootPostId]).some((id) => postIds.includes(id)))),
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
    more: Pick<ChatAct, 'by' | 'error'> = {},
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
  if (known?.state !== 'begun') return;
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
