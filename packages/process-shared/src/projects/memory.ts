/**
 * A project's own memory: the decisions and facts its tasks and its owner saved, in one file per project,
 * `{dataDir}/project-vault/<projectId>/memory.json`.
 *
 * It lies outside every user's folder on purpose: a session may read its speaker's folder, and a project's memory is
 * for that project's tasks only. The host decides which project a task belongs to (`src/projects/`); this module is
 * handed the id and never looks for one.
 *
 * Every item says who wrote it and which task it came from, and keeps its earlier versions, so a wrong one can be
 * traced and put back. What the owner wrote or pinned is theirs: a task's change to it is refused and kept as a
 * proposal the owner answers.
 *
 * Read from disk on every call: the dashboard, the prompt and each turn's model-command server hold no copy that could
 * overwrite another's write. All of them run in the bot's one process and every call here is synchronous, so a
 * read-check-write is never interleaved. (An MCP server uses this module: it takes the data directory as an argument
 * and never loads `env-paths`.)
 */

import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { atomicWriteJson, readJsonWithBackup } from '@soma/common/atomic-json';
import { redactMemoryText } from '@soma/common/logger';

/** Under the data directory. Not `projects`: the policy guard refuses a shell that names this folder relatively. */
export const PROJECT_VAULT_DIRNAME = 'project-vault';

/** Decisions in full and the index of facts, together: what every new task reads. */
export const CORE_MEMORY_LIMIT = 8_000;
/** From here on the writer is told to merge or shorten. */
export const CORE_MEMORY_NEAR = 6_400;
export const ITEM_TITLE_MAX = 200;
export const ITEM_BODY_MAX = 4_000;
/** What a project's goal and its instructions may hold, and so what a proposal for them may. */
export const PROJECT_GOAL_MAX = 2_000;
export const PROJECT_INSTRUCTIONS_MAX = 16_000;
const EARLIER_VERSIONS_MAX = 20;
const DELETED_ITEMS_MAX = 100;
const PROPOSALS_MAX = 50;

const PROJECT_ID = /^p-[0-9a-f]{16}$/;

export function newProjectId(): string {
  return `p-${randomBytes(8).toString('hex')}`;
}

export function isProjectId(id: unknown): id is string {
  return typeof id === 'string' && PROJECT_ID.test(id);
}

export function projectVaultDir(dataDir: string): string {
  return path.join(dataDir, PROJECT_VAULT_DIRNAME);
}

export function projectDir(dataDir: string, projectId: string): string {
  if (!isProjectId(projectId)) throw new Error('not a project id');
  return path.join(projectVaultDir(dataDir), projectId);
}

export function projectFile(dataDir: string, projectId: string): string {
  return path.join(projectDir(dataDir, projectId), 'project.json');
}

export function memoryFile(dataDir: string, projectId: string): string {
  return path.join(projectDir(dataDir, projectId), 'memory.json');
}

export type ItemKind = 'decision' | 'fact';
export type Author = { type: 'user'; userId: string } | { type: 'task'; taskId: string };
/**
 * Who asks for a change. `suggests`: the task's turn runs for someone else than the project's owner, so whatever it
 * would save is kept as a proposal for them.
 */
export type Writer = Author | { type: 'task'; taskId: string; suggests: true };
const onlySuggests = (by: Writer): boolean => 'suggests' in by;

/** The task an item came from, and when. An edit by the owner keeps it. */
export interface ItemSource {
  taskId: string;
  at: number;
}

export interface ItemVersion {
  rev: number;
  at: number;
  author: Author;
  source?: ItemSource;
  kind: ItemKind;
  title: string;
  body: string;
  pinned: boolean;
  deleted?: true;
}

export interface MemoryItem extends ItemVersion {
  id: string;
  createdAt: number;
  /** Newest last. */
  earlier: ItemVersion[];
}

/** `item`: one that is not there yet (`add`). */
export type ProposalTarget = 'goal' | 'instructions' | 'item' | { itemId: string };

export interface Proposal {
  id: string;
  at: number;
  taskId: string;
  target: ProposalTarget;
  /** `append` is for the instructions and the goal only. */
  action: 'replace' | 'append' | 'remove' | 'add';
  /** An item's proposed title, when it is another one; the goal and the instructions have none. */
  title?: string;
  /** The item's proposed kind, when it is another one. */
  kind?: ItemKind;
  text: string;
  /** `text` is the item's body as it was: the proposal is for something else, and the present body stays. */
  sameBody?: true;
  reason?: string;
}

interface MemoryData {
  version: 1;
  /** Counts every write; part of what an item's `rev` is drawn from. */
  rev: number;
  /** Counts what running tasks must see at their next turn: the owner's writes. A task's own save does not move it. */
  userRev: number;
  items: MemoryItem[];
  proposals: Proposal[];
}

export interface MemoryUsage {
  chars: number;
  limit: number;
  near: boolean;
}

export type RefusalReason =
  | 'conflict' // someone changed it since the caller read it: `item` is the latest
  | 'missing'
  | 'invalid'
  | 'over-limit'
  | 'protected' // the owner's: kept as `proposal` instead
  | 'archived'
  | 'gone'; // no such project

export interface Refusal {
  ok: false;
  reason: RefusalReason;
  message: string;
  item?: MemoryItem;
  proposal?: Proposal;
  usage?: MemoryUsage;
}

export type ItemResult = { ok: true; item: MemoryItem; usage: MemoryUsage; redacted: boolean } | Refusal;

export interface ItemInput {
  kind?: ItemKind;
  title?: string;
  body?: string;
  pinned?: boolean;
}

export interface MemoryView {
  items: MemoryItem[];
  deleted: MemoryItem[];
  proposals: Proposal[];
  usage: MemoryUsage;
  /** Moves with every write. */
  rev: number;
  userRev: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const isKind = (value: unknown): value is ItemKind => value === 'decision' || value === 'fact';
const isAuthor = (value: unknown): boolean =>
  isRecord(value) &&
  ((value.type === 'user' && typeof value.userId === 'string') ||
    (value.type === 'task' && typeof value.taskId === 'string'));
const isSource = (value: unknown): boolean =>
  isRecord(value) && typeof value.taskId === 'string' && typeof value.at === 'number';

function isVersion(value: unknown): value is Record<string, unknown> {
  return (
    isRecord(value) &&
    typeof value.rev === 'number' &&
    typeof value.at === 'number' &&
    isAuthor(value.author) &&
    (value.source === undefined || isSource(value.source)) &&
    isKind(value.kind) &&
    typeof value.title === 'string' &&
    typeof value.body === 'string' &&
    typeof value.pinned === 'boolean' &&
    (value.deleted === undefined || value.deleted === true)
  );
}

function isItem(value: unknown): boolean {
  if (!isVersion(value) || typeof value.id !== 'string' || typeof value.createdAt !== 'number') return false;
  return Array.isArray(value.earlier) && value.earlier.every(isVersion);
}

function isProposal(value: unknown): boolean {
  if (!isRecord(value) || typeof value.id !== 'string' || typeof value.at !== 'number') return false;
  const { target, action } = value;
  return (
    (target === 'item'
      ? action === 'add' && typeof value.title === 'string' && isKind(value.kind)
      : (target === 'goal' || target === 'instructions' || (isRecord(target) && typeof target.itemId === 'string')) &&
        (action === 'replace' || action === 'append' || action === 'remove')) &&
    typeof value.taskId === 'string' &&
    typeof value.text === 'string' &&
    (value.title === undefined || typeof value.title === 'string') &&
    (value.kind === undefined || isKind(value.kind)) &&
    (value.sameBody === undefined || value.sameBody === true) &&
    (value.reason === undefined || typeof value.reason === 'string')
  );
}

/** The file as this module wrote it, or a throw: a memory that cannot be read is never shown as an empty one. */
function validData(raw: unknown): MemoryData {
  if (!isRecord(raw) || raw.version !== 1 || !Array.isArray(raw.items) || !Array.isArray(raw.proposals)) {
    throw new Error('not a project memory');
  }
  if (!raw.items.every(isItem)) throw new Error('a bad item');
  if (!raw.proposals.every(isProposal)) throw new Error('a bad proposal');
  if (typeof raw.rev !== 'number' || typeof raw.userRev !== 'number') throw new Error('no revision');
  return raw as unknown as MemoryData;
}

/** The line a new task reads for an item: a decision whole, a fact by its title only. */
export function coreMemoryLine(item: Pick<MemoryItem, 'id' | 'kind' | 'title' | 'body' | 'pinned'>): string {
  const head = `- [${item.id}]${item.pinned ? ' (pinned)' : ''} ${item.title}`;
  if (item.kind === 'fact' || !item.body) return head;
  return `${head}\n${item.body
    .split('\n')
    .map((line) => `  ${line}`)
    .join('\n')}`;
}

function usageOf(items: readonly MemoryItem[]): MemoryUsage {
  let chars = 0;
  for (const item of items) if (!item.deleted) chars += coreMemoryLine(item).length + 1;
  return { chars, limit: CORE_MEMORY_LIMIT, near: chars >= CORE_MEMORY_NEAR };
}

function versionOf(item: MemoryItem): ItemVersion {
  const { id: _id, createdAt: _createdAt, earlier: _earlier, ...version } = item;
  return version;
}

/** Whether a task may not change the item: the owner pinned it, or its present content is the owner's. */
export function isOwnersItem(item: Pick<MemoryItem, 'pinned' | 'author'>): boolean {
  return item.pinned || item.author.type === 'user';
}

const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim();

export class ProjectMemory {
  constructor(
    private readonly dataDir: string,
    readonly projectId: string,
    private readonly now: () => number = Date.now,
  ) {}

  /** The empty memory of a new project. From then on a file that is not there is a lost one, never an empty one. */
  start(): void {
    if (this.read()) return;
    this.save({ version: 1, rev: 0, userRev: 0, items: [], proposals: [] });
  }

  private read(): MemoryData | undefined {
    return readJsonWithBackup(memoryFile(this.dataDir, this.projectId), validData);
  }

  private load(): MemoryData {
    const data = this.read();
    if (!data) throw new Error(`the memory of project ${this.projectId} is lost: its file and the copy are not there`);
    return data;
  }

  private save(data: MemoryData): void {
    atomicWriteJson(memoryFile(this.dataDir, this.projectId), data, {
      // The empty memory a project starts with makes no copy: beside a damaged file it would say nothing was ever kept.
      validatePrevious: (parsed) => validData(parsed).rev > 0,
      // The first save replaces that one, and there is nothing to warn of.
      ...(data.rev === 1 ? { warn: () => undefined } : {}),
    });
  }

  /** Whether the project is there, asked anew: it may be archived or deleted while a turn has its memory open. */
  status(): 'active' | 'archived' | 'gone' {
    return projectStatus(this.dataDir, this.projectId);
  }

  /** A write is refused for a project that is archived, deleted or unreadable — and never makes its folder anew. */
  private closed(): Refusal | undefined {
    const status = this.status();
    if (status === 'active') return undefined;
    if (status === 'archived') return { ok: false, reason: 'archived', message: 'the project is archived' };
    return { ok: false, reason: 'gone', message: 'there is no such project' };
  }

  view(): MemoryView {
    const data = this.load();
    return {
      items: data.items.filter((item) => !item.deleted),
      deleted: data.items.filter((item) => item.deleted),
      proposals: data.proposals,
      usage: usageOf(data.items),
      rev: data.rev,
      userRev: data.userRev,
    };
  }

  get(id: string): MemoryItem | undefined {
    return this.load().items.find((item) => item.id === id && !item.deleted);
  }

  add(by: Writer, input: ItemInput): ItemResult {
    const closed = this.closed();
    if (closed) return closed;
    const data = this.load();
    // Only what is left out has a default: null is no text and no kind, and is refused.
    const { kind = 'fact', title = '', body = '' } = input;
    const checked = checkedContent({ kind, title, body, pinned: input.pinned });
    if ('reason' in checked) return checked;
    if (by.type === 'task' && onlySuggests(by)) {
      return this.keepProposal(data, by.taskId, {
        target: 'item',
        action: 'add',
        title: checked.title,
        kind: checked.kind,
        text: checked.body,
      });
    }
    const at = this.now();
    data.rev += 1;
    const item: MemoryItem = {
      id: newItemId(),
      createdAt: at,
      rev: data.rev,
      at,
      author: by,
      ...(by.type === 'task' ? { source: { taskId: by.taskId, at } } : {}),
      kind: checked.kind,
      title: checked.title,
      body: checked.body,
      pinned: by.type === 'user' && input.pinned === true,
      earlier: [],
    };
    data.items.push(item);
    return this.commit(data, item, by, checked.redacted);
  }

  edit(by: Writer, id: string, rev: number, input: ItemInput, reason?: string): ItemResult {
    const found = this.writable(id, rev);
    if ('reason' in found) return found;
    const { data, item } = found;
    const { kind = item.kind, title = item.title, body = item.body } = input;
    const checked = checkedContent({ kind, title, body, pinned: input.pinned });
    if ('reason' in checked) return checked;
    if (by.type === 'task' && (onlySuggests(by) || isOwnersItem(item))) {
      if (checked.title === item.title && checked.kind === item.kind && checked.body === item.body) {
        return { ok: false, reason: 'invalid', message: `${id} says exactly this already: nothing to propose` };
      }
      return this.keepProposal(data, by.taskId, {
        target: { itemId: id },
        action: 'replace',
        // Only what is to change: the owner may have rewritten the rest by the time they answer.
        ...(checked.title !== item.title ? { title: checked.title } : {}),
        ...(checked.kind !== item.kind ? { kind: checked.kind } : {}),
        text: checked.body,
        ...(checked.body === item.body ? { sameBody: true as const } : {}),
        reason,
      });
    }
    this.advance(data, item, by, {
      kind: checked.kind,
      title: checked.title,
      body: checked.body,
      pinned: by.type === 'user' ? (input.pinned ?? item.pinned) : item.pinned,
      // A task that rewrites a task's item is where the present words come from; the owner's edit keeps the source.
      source: by.type === 'task' ? { taskId: by.taskId, at: this.now() } : item.source,
    });
    return this.commit(data, item, by, checked.redacted);
  }

  /** Pin or unpin (the owner only): the words, their author and their source stay as they are. */
  pin(id: string, rev: number, pinned: boolean): ItemResult {
    const found = this.writable(id, rev);
    if ('reason' in found) return found;
    const { data, item } = found;
    if (typeof pinned !== 'boolean') return { ok: false, reason: 'invalid', message: NO_PIN };
    this.advance(data, item, item.author, { pinned });
    return this.commit(data, item, { type: 'user', userId: '' }, false);
  }

  remove(by: Writer, id: string, rev: number, reason?: string): ItemResult {
    const found = this.writable(id, rev);
    if ('reason' in found) return found;
    const { data, item } = found;
    if (by.type === 'task' && (onlySuggests(by) || isOwnersItem(item))) {
      return this.keepProposal(data, by.taskId, { target: { itemId: id }, action: 'remove', text: '', reason });
    }
    this.takeAway(data, item);
    return this.commit(data, item, by, false);
  }

  /**
   * Put an earlier version back (the owner only), a deleted item too. The present one becomes an earlier one. A pin stays
   * on: without it a task could change again what the owner has just put right.
   */
  restore(id: string, rev: number, version: number): ItemResult {
    const found = this.writable(id, rev, { deleted: true });
    if ('reason' in found) return found;
    const { data, item } = found;
    const back = item.earlier.find((v) => v.rev === version);
    if (!back) return { ok: false, reason: 'missing', message: 'there is no such earlier version', item };
    this.advance(data, item, back.author, {
      kind: back.kind,
      title: back.title,
      body: back.body,
      pinned: item.pinned || back.pinned,
      source: back.source,
      deleted: back.deleted,
    });
    if (item.deleted) this.afterDeletion(data, item);
    return this.commit(data, item, { type: 'user', userId: '' }, false);
  }

  /** A task's proposal for what it may not write: the goal, the instructions. (An owner's item: `edit` and `remove`.) */
  propose(
    taskId: string,
    proposal: { target: 'goal' | 'instructions'; action: 'replace' | 'append'; text: string; reason?: string },
  ): { ok: true; proposal: Proposal } | Refusal {
    const closed = this.closed();
    if (closed) return closed;
    const text = redactMemoryText(proposal.text).trim();
    if (!text) return { ok: false, reason: 'invalid', message: 'the proposal has no text' };
    const max = proposal.target === 'goal' ? PROJECT_GOAL_MAX : PROJECT_INSTRUCTIONS_MAX;
    if (text.length > max) return { ok: false, reason: 'invalid', message: `the text is over ${max} characters` };
    const kept = this.keepProposal(this.load(), taskId, { ...proposal, text });
    return kept.proposal ? { ok: true, proposal: kept.proposal } : kept;
  }

  /**
   * The owner takes a proposal for an item (a new one, or one they have seen at `rev`): the words become theirs, and the task that
   * proposed them their source. One write: the proposal leaves the list with it, or stays with a refusal.
   */
  accept(proposalId: string, rev: number, userId: string): ItemResult {
    const closed = this.closed();
    if (closed) return closed;
    const proposal = this.load().proposals.find((p) => p.id === proposalId);
    if (proposal?.target === 'item') return this.acceptNew(proposal, userId);
    if (!proposal || typeof proposal.target === 'string') {
      return { ok: false, reason: 'missing', message: 'there is no such proposal for an item' };
    }
    const found = this.writable(proposal.target.itemId, rev);
    if ('reason' in found) return found;
    const { data, item } = found;
    const by: Author = { type: 'user', userId };
    data.proposals = data.proposals.filter((p) => p.id !== proposalId);
    if (proposal.action === 'remove') {
      this.takeAway(data, item);
    } else {
      this.advance(data, item, by, {
        kind: proposal.kind ?? item.kind,
        title: proposal.title || item.title,
        body: proposal.sameBody ? item.body : proposal.text,
        source: { taskId: proposal.taskId, at: proposal.at },
      });
    }
    return this.commit(data, item, by, false);
  }

  private acceptNew({ id, kind = 'fact', title = '', text, taskId, at }: Proposal, userId: string): ItemResult {
    const data = this.load();
    data.proposals = data.proposals.filter((p) => p.id !== id);
    data.rev += 1;
    const now = this.now();
    const by: Author = { type: 'user', userId };
    const item: MemoryItem = {
      id: newItemId(),
      createdAt: now,
      rev: data.rev,
      at: now,
      author: by,
      source: { taskId, at },
      kind,
      title,
      body: text,
      pinned: false,
      earlier: [],
    };
    data.items.push(item);
    return this.commit(data, item, by, false);
  }

  /** The proposal, taken off the list: answered by the owner (who applies it, or not). */
  settleProposal(proposalId: string): Proposal | undefined {
    if (this.closed()) return undefined;
    const data = this.load();
    const proposal = data.proposals.find((p) => p.id === proposalId);
    if (!proposal) return undefined;
    data.proposals = data.proposals.filter((p) => p !== proposal);
    data.rev += 1;
    this.save(data);
    return proposal;
  }

  /** The item to write, when the project takes writes and the caller saw its latest version. */
  private writable(
    id: string,
    rev: number,
    opts: { deleted?: boolean } = {},
  ): { data: MemoryData; item: MemoryItem } | Refusal {
    const closed = this.closed();
    if (closed) return closed;
    const data = this.load();
    const item = data.items.find((i) => i.id === id);
    if (!item || (item.deleted && !opts.deleted)) {
      return { ok: false, reason: 'missing', message: `there is no memory item ${id}`, ...(item ? { item } : {}) };
    }
    if (item.rev !== rev) {
      return { ok: false, reason: 'conflict', message: `${id} was changed since you read it`, item };
    }
    return { data, item };
  }

  /** The item is deleted: its words' author and source stay as they were. */
  private takeAway(data: MemoryData, item: MemoryItem): void {
    this.advance(data, item, item.author, { deleted: true });
    this.afterDeletion(data, item);
  }

  /** What was proposed for a deleted item is answered, and of the deleted ones only the last are kept. */
  private afterDeletion(data: MemoryData, item: MemoryItem): void {
    data.proposals = data.proposals.filter((p) => typeof p.target === 'string' || p.target.itemId !== item.id);
    const deleted = data.items.filter((i) => i.deleted).sort((a, b) => b.rev - a.rev);
    const dropped = new Set(deleted.slice(DELETED_ITEMS_MAX));
    data.items = data.items.filter((i) => !dropped.has(i));
  }

  private advance(data: MemoryData, item: MemoryItem, author: Author, change: Partial<ItemVersion>): void {
    item.earlier = [...item.earlier, versionOf(item)].slice(-EARLIER_VERSIONS_MAX);
    data.rev += 1;
    Object.assign(item, change, { rev: data.rev, at: this.now(), author });
    if (!item.deleted) delete item.deleted;
    if (!item.source) delete item.source;
  }

  /** Save, unless the write would take what every task reads over the limit (a write that shortens it always may). */
  private commit(data: MemoryData, item: MemoryItem, by: Author, redacted: boolean): ItemResult {
    const usage = usageOf(data.items);
    if (usage.chars > CORE_MEMORY_LIMIT) {
      const before = usageOf(this.load().items);
      if (usage.chars > before.chars) {
        return {
          ok: false,
          reason: 'over-limit',
          message:
            `decisions and the index of facts would take ${usage.chars} of ${CORE_MEMORY_LIMIT} characters: ` +
            'merge, shorten or remove items first, or save this as a fact (only its title counts)',
          usage: before,
        };
      }
    }
    if (by.type === 'user') data.userRev += 1;
    this.save(data);
    return { ok: true, item, usage, redacted };
  }

  private keepProposal(data: MemoryData, taskId: string, proposal: Omit<Proposal, 'id' | 'at' | 'taskId'>): Refusal {
    const same = (p: Proposal) =>
      p.action === proposal.action &&
      // With `sameBody` the text is only what the item said then: the owner may have edited it since.
      p.sameBody === proposal.sameBody &&
      (proposal.sameBody || p.text === proposal.text) &&
      p.title === proposal.title &&
      p.kind === proposal.kind &&
      JSON.stringify(p.target) === JSON.stringify(proposal.target);
    let kept = data.proposals.find(same);
    if (!kept) {
      // One that waits for the owner's answer is not dropped for a newer one: a guest's task could push out any of them.
      if (data.proposals.length >= PROPOSALS_MAX) {
        const message = `${PROPOSALS_MAX} proposals wait for the owner’s answer already: this one was not kept. Tell the person so`;
        return { ok: false, reason: 'over-limit', message };
      }
      const reason = proposal.reason ? oneLine(redactMemoryText(proposal.reason)).slice(0, 500) : undefined;
      kept = { ...proposal, reason, id: `r-${randomBytes(4).toString('hex')}`, at: this.now(), taskId };
      if (!reason) delete kept.reason;
      data.proposals = [...data.proposals, kept];
      data.rev += 1;
      this.save(data);
    }
    return {
      ok: false,
      reason: 'protected',
      message: 'this is the owner’s to change: it was kept as a proposal for them to answer',
      proposal: kept,
    };
  }
}

const newItemId = () => `m-${randomBytes(4).toString('hex')}`;

/** A pin of another kind would be written, and the file would not read again. */
const NO_PIN = 'pinned is true or false';

function checkedContent(input: {
  kind: ItemKind;
  title: string;
  body: string;
  pinned: boolean | undefined;
}): { kind: ItemKind; title: string; body: string; redacted: boolean } | Refusal {
  const invalid = (message: string): Refusal => ({ ok: false, reason: 'invalid', message });
  const { kind } = input;
  if (kind !== 'decision' && kind !== 'fact') return invalid('kind is decision or fact');
  if (typeof input.title !== 'string' || typeof input.body !== 'string') return invalid('title and body are text');
  if (input.pinned !== undefined && typeof input.pinned !== 'boolean') return invalid(NO_PIN);
  const title = oneLine(redactMemoryText(input.title));
  const body = redactMemoryText(input.body).replace(/\r\n?/g, '\n').trim();
  if (!title) return invalid('the item has no title');
  if (title.length > ITEM_TITLE_MAX) return invalid(`the title is over ${ITEM_TITLE_MAX} characters`);
  if (body.length > ITEM_BODY_MAX) return invalid(`the text is over ${ITEM_BODY_MAX} characters`);
  const redacted = title !== oneLine(input.title) || body !== input.body.replace(/\r\n?/g, '\n').trim();
  return { kind, title, body, redacted };
}

/**
 * What a project's own file says of it, without the rest of the file: `gone` for one that was deleted or never was.
 * Throws when the file is there and cannot be read (never `gone`: its tasks must stop, not become ordinary ones).
 */
export function projectStatus(dataDir: string, projectId: string): 'active' | 'archived' | 'gone' {
  const file = projectFile(dataDir, projectId);
  try {
    fs.statSync(path.dirname(file));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'gone';
    throw error;
  }
  const status = readJsonWithBackup(file, (raw) => {
    const value = isRecord(raw) ? raw.status : undefined;
    if (value !== 'active' && value !== 'archived' && value !== 'deleted') throw new Error('not a project');
    return value;
  });
  return status === 'active' || status === 'archived' ? status : 'gone';
}
