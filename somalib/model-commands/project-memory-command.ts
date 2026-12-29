/**
 * PROJECT_MEMORY — a project task's own memory. The host says which project the task is of (`context.project`) and
 * binds the store to it: no parameter names a project, so a task cannot reach another one's.
 *
 * The store is `@soma/process-shared/projects/memory`; this file knows only the shape it needs of it.
 */

import { StderrLogger } from '../stderr-logger';
import type { ModelCommandError, ProjectMemoryItem, ProjectMemoryParams, ProjectMemoryPayload } from './types';

const logger = new StderrLogger('ProjectMemoryCommand');

interface StoredItem {
  id: string;
  rev: number;
  at: number;
  kind: 'decision' | 'fact';
  title: string;
  body: string;
  pinned: boolean;
  author: { type: string };
  source?: { taskId: string; at: number };
}

interface StoredProposal {
  id: string;
  target: string | { itemId: string };
  action: string;
}

interface StoreUsage {
  chars: number;
  limit: number;
  near: boolean;
}

type StoreAuthor = { type: 'task'; taskId: string; suggests?: true };
type StoreRefusal = {
  ok: false;
  reason: string;
  message: string;
  item?: StoredItem;
  proposal?: StoredProposal;
  usage?: StoreUsage;
};
type StoreResult = { ok: true; item: StoredItem; usage: StoreUsage; redacted: boolean } | StoreRefusal;
type StoreInput = { kind?: 'decision' | 'fact'; title?: string; body?: string };

/** One project's memory, bound by the host. */
export interface ProjectMemoryStore {
  status(): 'active' | 'archived' | 'gone';
  view(): { items: StoredItem[]; proposals: StoredProposal[]; usage: StoreUsage };
  get(id: string): StoredItem | undefined;
  add(by: StoreAuthor, input: StoreInput): StoreResult;
  edit(by: StoreAuthor, id: string, rev: number, input: StoreInput, reason?: string): StoreResult;
  remove(by: StoreAuthor, id: string, rev: number, reason?: string): StoreResult;
  propose(
    taskId: string,
    proposal: { target: 'goal' | 'instructions'; action: 'replace' | 'append'; text: string; reason?: string },
  ): { ok: true; proposal: StoredProposal } | StoreRefusal;
}

export const PROJECT_MEMORY_OPS = ['list', 'get', 'add', 'update', 'remove', 'propose'] as const;

export const PROJECT_MEMORY_DESCRIPTION =
  'The memory of the project this task belongs to, shared by its tasks and its owner, and by nothing else. ' +
  'list: every item (id, kind, title, rev); get: one item with its text, its `rev` and the task it came from; ' +
  'add: save a decision or a fact; update / remove: change an item, with the `rev` you read (a change made since is ' +
  'refused, with the item as it is now); propose: suggest a change of the project’s goal or instructions, which only ' +
  'the owner makes. An item the owner wrote or pinned is not changed either: your update or remove is kept as a ' +
  'proposal for them. So is every change while someone other than the owner speaks. Decisions are read in full by every new task and facts by their title, up to 8,000 characters ' +
  'together: a save over that is refused until something is merged, shortened or removed.';

export const PROJECT_MEMORY_SCHEMA = {
  type: 'object',
  properties: {
    op: { type: 'string', enum: [...PROJECT_MEMORY_OPS], description: 'Operation to perform' },
    id: { type: 'string', description: 'Item id, as listed (`m-…`): get, update, remove' },
    rev: { type: 'number', description: 'The item’s `rev` as you last read it: update, remove' },
    kind: {
      type: 'string',
      enum: ['decision', 'fact'],
      description: 'add (required), update. decision: what was decided, with why; fact: what was found out',
    },
    title: { type: 'string', maxLength: 200, description: 'One line that says it by itself: add (required), update' },
    body: { type: 'string', maxLength: 4000, description: 'The rest, when a line is not enough: add, update' },
    target: { type: 'string', enum: ['goal', 'instructions'], description: 'propose: what to change' },
    mode: {
      type: 'string',
      enum: ['append', 'replace'],
      description: 'propose: add `text` to the end, or put it in place of the whole (default append)',
    },
    text: {
      type: 'string',
      description: 'propose: the words you suggest. A goal holds 2,000 characters, the instructions 16,000',
    },
    reason: { type: 'string', description: 'Why, for the owner: propose; update and remove of an owner’s item' },
  },
  required: ['op'],
};

/**
 * What each operation takes. Another field is refused, and so is a text that is none: a save that leaves words out would
 * say "Saved" all the same.
 */
const FIELDS: Record<(typeof PROJECT_MEMORY_OPS)[number], readonly string[]> = {
  list: [],
  get: ['id'],
  add: ['kind', 'title', 'body'],
  update: ['id', 'rev', 'kind', 'title', 'body', 'reason'],
  remove: ['id', 'rev', 'reason'],
  propose: ['target', 'mode', 'text', 'reason'],
};
const TEXT_FIELDS = ['id', 'title', 'body', 'text', 'reason'];

/** The params, or what is wrong with them. */
export function parseProjectMemoryParams(params: unknown): ProjectMemoryParams | string {
  if (typeof params !== 'object' || params === null || Array.isArray(params))
    return 'params must be an object with `op`';
  const raw = params as Record<string, unknown>;
  const op = PROJECT_MEMORY_OPS.find((known) => known === raw.op);
  if (!op) return `op must be one of ${PROJECT_MEMORY_OPS.join(', ')}, got: ${String(raw.op)}`;
  for (const [key, value] of Object.entries(raw)) {
    if (key === 'op' || value === undefined) continue;
    if (!FIELDS[op].includes(key)) {
      const takes = FIELDS[op].map((field) => `\`${field}\``).join(', ') || 'nothing but `op`';
      return `${op} does not take \`${key}\`: it takes ${takes}`;
    }
    if (TEXT_FIELDS.includes(key) && typeof value !== 'string') return `\`${key}\` must be text`;
  }
  const text = (key: string): string | undefined => (typeof raw[key] === 'string' ? (raw[key] as string) : undefined);
  const id = text('id')?.trim();
  if ((op === 'get' || op === 'update' || op === 'remove') && !id) return `${op} needs \`id\``;
  const rev = typeof raw.rev === 'string' && raw.rev.trim() ? Number(raw.rev) : raw.rev;
  if ((op === 'update' || op === 'remove') && (typeof rev !== 'number' || !Number.isInteger(rev))) {
    return `${op} needs \`rev\`, the revision of the item you read (\`get\` tells it)`;
  }
  const { kind } = raw;
  if (kind !== undefined && kind !== 'decision' && kind !== 'fact')
    return `kind must be decision or fact, got: ${kind}`;
  const title = text('title');
  const body = text('body');
  if (op === 'add' && !kind) return 'add needs `kind`: decision or fact';
  if (op === 'add' && !title?.trim()) return 'add needs `title`';
  if (op === 'update' && kind === undefined && title === undefined && body === undefined) {
    return 'update needs `title`, `body` or `kind`';
  }
  const target = raw.target;
  const mode = raw.mode === undefined ? 'append' : raw.mode;
  if (op === 'propose') {
    if (target !== 'goal' && target !== 'instructions') return 'propose needs `target`: goal or instructions';
    if (mode !== 'append' && mode !== 'replace') return 'mode must be append or replace';
    if (!text('text')?.trim()) return 'propose needs `text`';
  }
  return {
    op,
    id,
    rev: typeof rev === 'number' ? rev : undefined,
    kind,
    title,
    body,
    target: target === 'goal' || target === 'instructions' ? target : undefined,
    mode: mode === 'replace' ? 'replace' : 'append',
    text: text('text'),
    reason: text('reason'),
  };
}

/** `list` names an item, the answer to a change adds where it comes from, and `get` its text too. */
function shown(item: StoredItem, as: 'named' | 'changed' | 'whole'): ProjectMemoryItem {
  return {
    id: item.id,
    rev: item.rev,
    kind: item.kind,
    title: item.title,
    ...(as === 'whole' ? { body: item.body } : {}),
    ...(item.pinned ? { pinned: true } : {}),
    by: item.author.type === 'user' ? 'owner' : 'task',
    savedAt: new Date(item.at).toISOString(),
    ...(as !== 'named' && item.source
      ? { source: { taskId: item.source.taskId, at: new Date(item.source.at).toISOString() } }
      : {}),
  };
}

/** What the task can do about a refusal the store only names. */
function refusalText(refusal: StoreRefusal): string {
  if (refusal.reason === 'archived' || refusal.reason === 'gone') {
    const became = refusal.reason === 'archived' ? 'archived' : 'deleted';
    return `Not saved: the project was ${became}, and its memory takes no more changes. Go on with your task, and tell the owner what you would have saved.`;
  }
  if (refusal.reason === 'conflict') return `Not saved: ${refusal.message}. \`item\` is as it is now: use its \`rev\`.`;
  return `Not saved: ${refusal.message}`;
}

function answer(result: StoreResult, done: string, suggests = false): ProjectMemoryPayload {
  const usage = result.usage && { chars: result.usage.chars, limit: result.usage.limit };
  if (!result.ok) {
    return {
      ok: false,
      message: !result.proposal
        ? refusalText(result)
        : suggests
          ? 'Not saved yet: this turn runs for someone other than the project’s owner, so it was kept as a proposal for the owner. Go on with your task.'
          : 'Not changed: the item is its owner’s. Your change was kept as a proposal for them. Go on with your task.',
      ...(result.proposal ? { proposed: true as const } : {}),
      // Not a removed item's words: they were taken away.
      ...(result.item && result.reason === 'conflict' ? { item: shown(result.item, 'whole') } : {}),
      ...(usage ? { usage } : {}),
    };
  }
  const notes = [
    result.redacted ? 'Something that looked like a secret was left out.' : '',
    result.usage.near ? 'The memory is nearly full: merge or shorten items.' : '',
  ].filter(Boolean);
  return {
    ok: true,
    message: [done, ...notes].join(' '),
    item: shown(result.item, 'changed'),
    ...(usage ? { usage } : {}),
  };
}

export function runProjectMemoryCommand(
  params: ProjectMemoryParams,
  project: { id: string; taskId: string; suggests?: true } | undefined,
  store: ProjectMemoryStore | undefined,
): ProjectMemoryPayload | ModelCommandError {
  if (!project) {
    return { code: 'CONTEXT_ERROR', message: 'This task belongs to no project. Personal memory: MEMORY, SAVE_MEMORY.' };
  }
  const failed = (error: unknown): ModelCommandError => {
    logger.error('A project’s memory was not read or written', { projectId: project.id, op: params.op, error });
    return { code: 'CONTEXT_ERROR', message: 'The project’s memory cannot be read or written now. Nothing was saved.' };
  };
  if (!store) return failed('this server has no memory of the project');
  const { suggests } = project;
  const by: StoreAuthor = { type: 'task', taskId: project.taskId, ...(suggests ? { suggests } : {}) };
  try {
    // A deleted project's memory is not there any more: that is no fault to report, and not an empty memory either.
    if ((params.op === 'list' || params.op === 'get') && store.status() === 'gone') {
      return { ok: false, message: 'The project was deleted, and its memory with it. Go on with your task.' };
    }
    switch (params.op) {
      case 'list': {
        const { items, proposals, usage } = store.view();
        return {
          ok: true,
          message: `${items.length} items`,
          items: items.map((item) => shown(item, 'named')),
          ...(proposals.length > 0
            ? {
                openProposals: proposals.map((p) => ({
                  id: p.id,
                  target: typeof p.target === 'string' ? p.target : p.target.itemId,
                  action: p.action,
                })),
              }
            : {}),
          usage: { chars: usage.chars, limit: usage.limit },
        };
      }
      case 'get': {
        const item = store.get(params.id ?? '');
        if (!item) return { ok: false, message: `There is no item ${params.id}. \`list\` names those there are.` };
        return { ok: true, message: item.title, item: shown(item, 'whole') };
      }
      case 'add':
        return answer(store.add(by, params), 'Saved for the project’s next tasks.', suggests);
      case 'update':
        return answer(store.edit(by, params.id ?? '', params.rev ?? -1, params, params.reason), 'Updated.', suggests);
      case 'remove':
        return answer(store.remove(by, params.id ?? '', params.rev ?? -1, params.reason), 'Removed.', suggests);
      case 'propose': {
        const kept = store.propose(project.taskId, {
          target: params.target ?? 'instructions',
          action: params.mode ?? 'append',
          text: params.text ?? '',
          reason: params.reason,
        });
        return kept.ok
          ? {
              ok: true,
              message: 'Kept as a proposal for the owner. Go on with your task; it holds once they accept it.',
            }
          : { ok: false, message: refusalText(kept) };
      }
    }
  } catch (error) {
    return failed(error);
  }
}
