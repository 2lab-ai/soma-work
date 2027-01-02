import type { MemoryIndex, MemoryIndexEntry, SemanticPage } from './hierarchical-memory-store';
import { isSemanticPageType, type PageLocator, pageIdSegments, parsePageId } from './memory-page-id';
import type {
  SessionInstruction,
  SessionInstructionOperation,
  SessionLink,
  SessionResourceSnapshot,
  SessionResourceType,
  SessionResourceUpdateRequest,
} from './session-types';
// Memory store interface — injected by the host app via registerMemoryStore().
// MCP servers that don't use SAVE_MEMORY/GET_MEMORY don't need to register.
export interface MemoryStore {
  addMemory(user: string, target: string, content: string): { ok: boolean; message: string };
  replaceMemory(user: string, target: string, oldText: string, content: string): { ok: boolean; message: string };
  removeMemory(user: string, target: string, oldText: string): { ok: boolean; message: string };
  loadMemory(
    user: string,
    target: string,
  ): { entries: string[]; charLimit: number; totalChars: number; percentUsed: number };
}

/** Register the memory store implementation. Must be called before SAVE_MEMORY/GET_MEMORY commands. */
export function registerMemoryStore(store: MemoryStore): void {
  registered.memory = store;
}

function getMemoryStore(stores: ModelCommandStores): MemoryStore {
  if (!stores.memory) {
    throw new Error('Memory store not registered. Call registerMemoryStore() before using SAVE_MEMORY/GET_MEMORY.');
  }
  return stores.memory;
}

// Hierarchical (taxonomy-based) memory store — injected by the host app.
// Backs the MEMORY command (semantic pages, episodic, index, search).
export interface HierarchicalMemoryStore {
  upsertPage(
    user: string,
    loc: PageLocator,
    fields: { title?: string; aliases?: string[]; current?: string; historyEntry?: string },
  ): { ok: boolean; message: string; id: string };
  getPage(user: string, loc: PageLocator): SemanticPage | null;
  removePage(user: string, loc: PageLocator): { ok: boolean; message: string };
  appendEpisodic(user: string, content: string, date?: string): { ok: boolean; message: string; relPath: string };
  readEpisodic(user: string, date?: string): string;
  readIndex(user: string): MemoryIndex;
  search(user: string, query: string): MemoryIndexEntry[];
}

/** Register the hierarchical memory store implementation. Required for the MEMORY command. */
export function registerHierarchicalMemoryStore(store: HierarchicalMemoryStore): void {
  registered.hierarchicalMemory = store;
}

function getHierarchicalMemoryStore(stores: ModelCommandStores): HierarchicalMemoryStore {
  if (!stores.hierarchicalMemory) {
    throw new Error('Hierarchical memory store not registered. Call registerHierarchicalMemoryStore() before MEMORY.');
  }
  return stores.hierarchicalMemory;
}

// Skill store interface — injected by the host app via registerSkillStore().
export interface SkillStore {
  listSkills(user: string): Array<{ name: string; description: string }>;
  createSkill(user: string, name: string, content: string): { ok: boolean; message: string };
  updateSkill(user: string, name: string, content: string): { ok: boolean; message: string };
  deleteSkill(user: string, name: string): { ok: boolean; message: string };
  /**
   * Read the full SKILL.md content for cross-user copy-paste install.
   *
   * Contract:
   *   - happy: `{ ok: true, message, content }` — `content` is the raw SKILL.md
   *     bytes, not yet capped (the dispatcher applies `SHARE_CONTENT_CHAR_LIMIT`)
   *   - invalid name: `{ ok: false, message: invalidSkillNameMessage(name) }`
   *   - not found:    `{ ok: false, message: skillNotFoundMessage(name) }`
   *
   * Both implementations import their messages from `skill-share-errors.ts`
   * so the two layers cannot drift on user-facing wording.
   */
  shareSkill(user: string, name: string): { ok: boolean; message: string; content?: string };
  /**
   * Rename a skill directory in place: `skills/{name}/` → `skills/{newName}/`.
   *
   * Implementation contract (both storage layers):
   *   - happy:        `{ ok: true, message: skillRenameSuccessMessage(...) }`
   *   - same name:    `{ ok: false, message, error: 'INVALID' }`
   *   - source gone:  `{ ok: false, message, error: 'NOT_FOUND' }`
   *   - target taken: `{ ok: false, message, error: 'EEXIST' }`
   *   - bad name:     `{ ok: false, message, error: 'INVALID' }`
   *   - fs failure:   `{ ok: false, message, error: 'IO' }` (post-pre-check race)
   *
   * Move semantics: the implementation MUST stage through a temporary path
   * inside the user's `skills/` directory so case-only renames (e.g. `foo`
   * → `Foo`) work on case-insensitive filesystems without losing the source.
   * Plain `fs.renameSync(src, dst)` would no-op on Darwin/Windows when the
   * inode is identical.
   */
  renameSkill(
    user: string,
    name: string,
    newName: string,
  ): { ok: boolean; message: string; error?: 'NOT_FOUND' | 'EEXIST' | 'INVALID' | 'IO' };
  /**
   * Copy another user's skill into `user`'s own set (S1/S8).
   *
   * `sourceUser` is a Slack identifier (uid or display name) — the
   * implementation resolves it to a uid, reads the source SKILL.md, and writes
   * a copy into `user`'s skills dir with an embedded `copied_from` attribution
   * so the copy's owner-relative refs keep resolving to the original author.
   * `newName` optionally renames the installed copy.
   *
   *   - happy:        `{ ok: true, message }`
   *   - source gone / unresolved user / name collision / cap → `{ ok: false, message }`
   */
  copySkill(user: string, sourceUser: string, name: string, newName?: string): { ok: boolean; message: string };
}

/** Register the skill store implementation. Must be called before MANAGE_SKILL commands. */
export function registerSkillStore(store: SkillStore): void {
  registered.skill = store;
}

function getSkillStore(stores: ModelCommandStores): SkillStore {
  if (!stores.skill) {
    throw new Error('Skill store not registered. Call registerSkillStore() before using MANAGE_SKILL.');
  }
  return stores.skill;
}

// Rating store interface — passed by the caller. Returns user's current model rating (0-10, default 5).
export interface RatingStore {
  getUserRating(userId: string): number;
}

/**
 * The stores a command runs on. The model-command server passes its own (one server per turn, all in the bot's
 * process); a caller that passes none runs on the process's registered ones. Never both: a store missing from what a
 * caller passed is missing.
 */
export interface ModelCommandStores {
  memory?: MemoryStore;
  hierarchicalMemory?: HierarchicalMemoryStore;
  skill?: SkillStore;
  rating?: RatingStore;
  /** The memory of the caller's own project (`context.project`). */
  projectMemory?: ProjectMemoryStore;
}

/** What the `register…Store` functions set, for the whole process. */
const registered: ModelCommandStores = {};

import { attachCommandHelp } from './command-help';
import { applyIssueTreeOperations, issueTreeFromLinks, issueTreeFromView, issueTreeView } from './issue-tree';
import {
  PROJECT_MEMORY_DESCRIPTION,
  PROJECT_MEMORY_SCHEMA,
  type ProjectMemoryStore,
  runProjectMemoryCommand,
} from './project-memory-command';
import {
  getSuccessMessage,
  SHARE_CONTENT_CHAR_LIMIT,
  shareOverLimitMessage,
  shareSuccessMessage,
} from './skill-share-errors';
import type {
  ContinueSessionParams,
  ManageSkillParams,
  MemoryParams,
  ModelCommandContext,
  ModelCommandDescriptor,
  ModelCommandError,
  ModelCommandRunRequest,
  ModelCommandRunResponse,
  SaveMemoryParams,
} from './types';
import { checkAskUserQuestionQuality } from './validator';

const HISTORY_KEY_BY_RESOURCE: Record<SessionResourceType, 'issues' | 'prs' | 'docs'> = {
  issue: 'issues',
  pr: 'prs',
  doc: 'docs',
};

const ACTIVE_KEY_BY_RESOURCE: Record<SessionResourceType, 'issue' | 'pr' | 'doc'> = {
  issue: 'issue',
  pr: 'pr',
  doc: 'doc',
};

const UPDATE_SESSION_SCHEMA = {
  type: 'object',
  properties: {
    expectedSequence: {
      type: 'number',
      description: 'Optional optimistic lock sequence from GET_SESSION',
    },
    title: {
      type: 'string',
      maxLength: 100,
      description:
        'Update session title (e.g. after linking issue or merging PR). Also set it once you know what the user ' +
        'wants when the session still has a temporary title such as "New Session" (voice / image-only first message).',
    },
    titleFillOnly: {
      type: 'boolean',
      description:
        'With `title`: apply it only if the session still has a temporary host title ("New Session", ' +
        '"Session Reset", "Direct (skipDispatch)"); a deliberate title is left unchanged.',
    },
    operations: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['add', 'remove', 'set_active', 'add_internal', 'move'],
            description:
              "add/remove/set_active: the card's links (an issue or PR also enters/leaves the session issue tree). " +
              'add_internal: an issue that lives only in this session (title; `id` to retitle or close one). ' +
              'move: put an issue-tree node (`node`) under `parent`, or at the root with `parent: null`.',
          },
          resourceType: {
            type: 'string',
            enum: ['issue', 'pr', 'doc'],
          },
          link: { type: 'object' },
          url: { type: 'string' },
          parent: {
            type: ['string', 'null'],
            description:
              'Issue tree (add · add_internal · move): the node to sit under — its URL, or an id from ' +
              'GET_SESSION `issueTree` (`internal:<n>`). `null` = unrelated, a root (issues only: every PR has a ' +
              'parent issue or PR). Omit on add to let the host place it (an issue it closes, the PR it is stacked ' +
              'on, the GitHub parent issue, else the representative issue).',
          },
          node: { type: 'string', description: 'move: the node to move (URL or id).' },
          title: { type: 'string', description: "add_internal: the internal issue's title." },
          status: { type: 'string', enum: ['open', 'closed'], description: 'add_internal: open or closed.' },
          id: {
            type: 'string',
            description: 'add_internal: change this internal issue (internal:<n>) instead of making one.',
          },
        },
        required: ['action', 'resourceType'],
      },
    },
    instructionOperations: {
      type: 'array',
      description:
        'Operations on user SSOT instructions (add/remove/clear/complete/setStatus). ' +
        'Writes are NOT applied immediately — the host wraps them in a user y/n ' +
        'confirmation button in Slack. Only `y` commits.',
      items: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['add', 'remove', 'clear', 'complete', 'setStatus'],
          },
          text: {
            type: 'string',
            description: 'Instruction text (required for add)',
          },
          source: {
            type: 'string',
            description: 'Who added this instruction (default: "user")',
          },
          id: {
            type: 'string',
            description: 'Instruction ID (required for remove/complete/setStatus)',
          },
          evidence: {
            type: 'string',
            description: 'Evidence string (required for complete)',
          },
          status: {
            type: 'string',
            enum: ['active', 'todo', 'completed'],
            description: 'New status (required for setStatus)',
          },
        },
        required: ['action'],
      },
    },
    executiveSummary: {
      type: 'object',
      description:
        "Put the Executive Summary's TL;DR on the session's task card (the es skill does this after writing " +
        'its summary). Send the same 3 lines the summary opens with. A line that starts with ⚠️ (an issue/PR ' +
        'this session created is not complete, and why) makes the host go on with that work by itself after the ' +
        'turn, a limited number of times, without asking whether or how to go on. It asks nobody for you: a decision, ' +
        'an approval (a merge, a deploy, a deletion) or a step only the user can do still has to be asked for or ' +
        'handed over in this turn.',
      properties: {
        tldr: {
          type: 'array',
          minItems: 1,
          maxItems: 5,
          items: { type: 'string' },
          description: 'TL;DR lines, one sentence each',
        },
      },
      required: ['tldr'],
    },
  },
  // operations OR title OR instructionOperations OR executiveSummary must be present
  additionalProperties: false,
};

/**
 * #1073 — decision lines on a question (single, or each question of a group). Optional; most questions need none.
 * The card shows them under the context, in this order; the answer the model gets back does not change.
 */
const DECISION_LINE_PROPERTIES = {
  blockedWork: {
    type: 'string',
    description:
      'Optional — most questions need none. One line: the work this answer is holding up (e.g. "PR #42 merge"). Use only when the answer blocks work.',
  },
  stakes: {
    type: 'string',
    description:
      'Optional. One line: what is at stake in the choice (data, money, a release). Leave out when nothing is.',
  },
  reversible: {
    type: 'boolean',
    description:
      'Optional. false = the choice cannot be undone (shown prominently, give reversibleWhy); true = it can. Leave out when it does not matter.',
  },
  reversibleWhy: {
    type: 'string',
    description: 'One line: why it can or cannot be undone. Required in practice when reversible is false.',
  },
} as const;

const ASK_USER_QUESTION_SCHEMA = {
  type: 'object',
  properties: {
    payload: {
      oneOf: [
        {
          type: 'object',
          properties: {
            type: { type: 'string', enum: ['user_choice'] },
            question: { type: 'string' },
            context: { type: 'string' },
            audience: {
              type: 'string',
              enum: ['admins'],
              description:
                "'admins' when the decision belongs to an admin (an approval, a privileged step): the question also appears on the dashboard's 관리자 승인 screen for admins, not only in Slack",
            },
            recommendedChoiceId: {
              type: 'string',
              description: 'ID of the recommended choice — must be the FIRST choice (defaults to it when omitted)',
            },
            choices: {
              type: 'array',
              description:
                '3–4 choices: 1 = the recommended action, 2–4 = alternatives. The host adds 직접 입력 (direct input) last — do not add one.',
              minItems: 3,
              maxItems: 4,
              items: {
                type: 'object',
                properties: {
                  id: { type: 'string' },
                  label: { type: 'string' },
                  description: { type: 'string' },
                },
                required: ['label'],
              },
            },
            ...DECISION_LINE_PROPERTIES,
          },
          required: ['type', 'question', 'choices'],
        },
        {
          type: 'object',
          properties: {
            type: { type: 'string', enum: ['user_choice_group'] },
            question: { type: 'string' },
            context: { type: 'string' },
            choices: {
              type: 'array',
              minItems: 1,
              items: {
                type: 'object',
                properties: {
                  question: { type: 'string' },
                  context: { type: 'string' },
                  recommendedChoiceId: {
                    type: 'string',
                    description: 'ID of the recommended option — must be the FIRST option (defaults to it)',
                  },
                  options: {
                    type: 'array',
                    description: '3–4 options: 1 = recommended, 2–4 = alternatives; the host adds 직접 입력 last',
                    minItems: 3,
                    maxItems: 4,
                    items: {
                      type: 'object',
                      properties: {
                        id: { type: 'string' },
                        label: { type: 'string' },
                        description: { type: 'string' },
                      },
                      required: ['label'],
                    },
                  },
                  choices: {
                    type: 'array',
                    minItems: 3,
                    maxItems: 4,
                    items: {
                      type: 'object',
                      properties: {
                        id: { type: 'string' },
                        label: { type: 'string' },
                        description: { type: 'string' },
                      },
                      required: ['label'],
                    },
                  },
                  ...DECISION_LINE_PROPERTIES,
                },
                required: ['question'],
              },
            },
          },
          required: ['type', 'question', 'choices'],
        },
      ],
      description: 'Strict payload: user_choice or user_choice_group',
    },
  },
  required: ['payload'],
};

const SAVE_CONTEXT_RESULT_SCHEMA = {
  type: 'object',
  properties: {
    result: {
      type: 'object',
      description: 'save_result payload (success/id/path/files/error)',
    },
  },
  required: ['result'],
};

const SAVE_MEMORY_SCHEMA = {
  type: 'object',
  properties: {
    action: {
      type: 'string',
      enum: ['add', 'replace', 'remove'],
      description: 'add: append new entry, replace: update existing, remove: delete entry',
    },
    target: {
      type: 'string',
      enum: ['memory', 'user'],
      description: 'memory: agent notes (env facts, conventions), user: user profile (preferences, style)',
    },
    content: {
      type: 'string',
      description: 'Text to save (required for add/replace)',
    },
    old_text: {
      type: 'string',
      description: 'Substring to match existing entry (required for replace/remove)',
    },
  },
  required: ['action', 'target'],
};

const MEMORY_SCHEMA = {
  type: 'object',
  properties: {
    op: {
      type: 'string',
      enum: ['page_upsert', 'page_get', 'page_remove', 'episodic_append', 'episodic_get', 'search', 'index'],
      description: 'Operation to perform',
    },
    id: {
      type: 'string',
      description:
        'Canonical page id as listed in MEMORY INDEX (agent/foo, project/soma-work/1234, cron/daily). ' +
        'Enough on its own for page_* ops — no need to split it into type + slug.',
    },
    type: {
      type: 'string',
      enum: ['agent', 'sites', 'concepts', 'project', 'cron'],
      description: 'Semantic page category (only needed for page_* ops when `id` is not given)',
    },
    slug: { type: 'string', description: 'Page slug for agent|sites|concepts' },
    project: { type: 'string', description: 'Project name for type=project' },
    issue: { type: 'string', description: 'Issue id under a project (omit for project-level page)' },
    routine: { type: 'string', description: 'Routine name for type=cron' },
    title: { type: 'string', description: 'Page title (page_upsert)' },
    aliases: { type: 'array', items: { type: 'string' }, description: 'Page aliases (page_upsert)' },
    current: { type: 'string', description: 'Replacement text for the Current section (page_upsert)' },
    history: { type: 'string', description: 'Dated bullet appended to History (page_upsert)' },
    content: { type: 'string', description: 'Raw observation text (episodic_append)' },
    date: { type: 'string', description: 'YYYY-MM-DD for episodic ops (default today)' },
    query: { type: 'string', description: 'Keyword for search' },
  },
  required: ['op'],
};

const MANAGE_SKILL_SCHEMA = {
  type: 'object',
  properties: {
    action: {
      type: 'string',
      enum: ['create', 'update', 'delete', 'list', 'share', 'rename', 'get', 'copy'],
      description:
        'create: new skill, update: overwrite existing, delete: remove, ' +
        'list: show all, share: return full content for cross-user copy-paste install, ' +
        'rename: move SKILL.md directory from `name` to `newName`, ' +
        'get: read back the full SKILL.md of one of your own skills (self-fetch, no share cap), ' +
        "copy: install another user's skill `name` (from `sourceUser`) into your own set",
    },
    name: {
      type: 'string',
      description:
        'Skill name in kebab-case (e.g. my-deploy). Required for create/update/delete/share/rename/get/copy.',
    },
    newName: {
      type: 'string',
      description:
        'New skill name (kebab-case). Required for rename (must differ from `name`); optional for copy ' +
        '(install the copied skill under a different name).',
    },
    sourceUser: {
      type: 'string',
      description:
        'Source user for copy — a Slack uid (e.g. U094E5L4A15) or display name (e.g. Zhuge) whose skill ' +
        '`name` will be copied into your own set. Required for copy only.',
    },
    content: {
      type: 'string',
      description:
        'Full SKILL.md content with YAML frontmatter. Required for create/update. ' +
        'Must NOT be supplied for share, rename, or get (server reads existing content for ' +
        'share/get; rename is metadata-only and does not change SKILL.md bytes).',
    },
  },
  required: ['action'],
};

// Issue #1082 T2: SET_GOAL params schema (set-only model goal command).
const SET_GOAL_SCHEMA = {
  type: 'object',
  properties: {
    objective: {
      type: 'string',
      minLength: 1,
      maxLength: 4000,
      description: 'The goal objective to install on the session (1..4000 Unicode code points, trimmed)',
    },
    userRequestEvidence: {
      type: 'string',
      description:
        "Verbatim quote from the user's current message proving the explicit request to set a goal. " +
        'The host rejects the command when this is not an exact substring of the current user message.',
    },
  },
  required: ['objective', 'userRequestEvidence'],
};

// #1304: RUN_ENV_SKILL params schema.
const RUN_ENV_SKILL_SCHEMA = {
  type: 'object',
  properties: {
    skill: {
      type: 'string',
      description:
        "The environment user's skill as you would type it: `$<env>:<skill>`, e.g. `$acme-dev2:qa-dev2` " +
        '(the environment name, without `env:`).',
    },
    text: {
      type: 'string',
      description:
        'What follows the ref in the typed message: the instructions or arguments for that skill. ' +
        'The whole message is at most 2000 characters (the admin card shows it whole).',
    },
  },
  required: ['skill'],
  additionalProperties: false,
};

const CONTINUE_SESSION_SCHEMA = {
  type: 'object',
  properties: {
    prompt: {
      type: 'string',
      description: 'Prompt to send into the next execution turn',
    },
    resetSession: {
      type: 'boolean',
      description: 'Reset session context before continuing',
    },
    dispatchText: {
      type: 'string',
      description: 'Optional dispatch text used for workflow routing',
    },
    forceWorkflow: {
      type: 'string',
      enum: [
        'onboarding',
        'jira-executive-summary',
        'jira-brainstorming',
        'jira-planning',
        'jira-create-pr',
        'pr-review',
        'pr-fix-and-update',
        'pr-docs-confluence',
        'deploy',
        'default',
      ],
      description: 'Optional explicit workflow to enter after reset',
    },
  },
  required: ['prompt'],
};

export function getDefaultSessionSnapshot(): SessionResourceSnapshot {
  return {
    issues: [],
    prs: [],
    docs: [],
    active: {},
    instructions: [],
    sequence: 0,
  };
}

export function normalizeSessionSnapshot(snapshot: SessionResourceSnapshot | undefined): SessionResourceSnapshot {
  if (!snapshot) {
    return getDefaultSessionSnapshot();
  }

  return {
    issues: (snapshot.issues || []).map((link) => normalizeLink(link, 'issue')),
    prs: (snapshot.prs || []).map((link) => normalizeLink(link, 'pr')),
    docs: (snapshot.docs || []).map((link) => normalizeLink(link, 'doc')),
    active: {
      issue: snapshot.active?.issue ? normalizeLink(snapshot.active.issue, 'issue') : undefined,
      pr: snapshot.active?.pr ? normalizeLink(snapshot.active.pr, 'pr') : undefined,
      doc: snapshot.active?.doc ? normalizeLink(snapshot.active.doc, 'doc') : undefined,
    },
    instructions: Array.isArray(snapshot.instructions) ? snapshot.instructions : [],
    sequence: Number.isFinite(snapshot.sequence) ? snapshot.sequence : 0,
    ...(snapshot.codeChanges && typeof snapshot.codeChanges === 'object' ? { codeChanges: snapshot.codeChanges } : {}),
    ...(snapshot.issueTree && Array.isArray(snapshot.issueTree.nodes) ? { issueTree: snapshot.issueTree } : {}),
  };
}

export function listModelCommands(context: ModelCommandContext): ModelCommandDescriptor[] {
  const commands: ModelCommandDescriptor[] = [
    {
      id: 'GET_SESSION',
      description:
        "Read current session resources (issues/prs/docs + active + instructions + sequence), the session's code " +
        'changes (`codeChanges`: uncommitted · committed-not-in-a-PR · PR · merged files and lines per repo, as of the ' +
        "last turn end), the session's issue tree (`issueTree.nodes`: id · kind · source · title · status · parent · " +
        'placed — external issues, internal issues and PRs) and the host receipt (`host`, `hostPending`). After an ' +
        'UPDATE_SESSION pass `waitForAckMs` to wait for the host to handle it.',
      paramsSchema: {
        type: 'object',
        properties: {
          waitForAckMs: {
            type: 'number',
            minimum: 0,
            maximum: 30_000,
            description:
              'Wait up to this many ms for the host to handle your last UPDATE_SESSION (hostWaitedMs says how long it waited).',
          },
        },
        additionalProperties: false,
      },
    },
    {
      id: 'UPDATE_SESSION',
      description:
        'Update session resources (issues/prs/docs) with add/remove/set_active operations, and shape the session ' +
        'issue tree: `parent` on an issue/PR add, `add_internal` (an issue only this session has), `move`. ' +
        'Instruction writes via `instructionOperations` (add/remove/clear/complete/setStatus) ' +
        'are **gated**: the host posts a user y/n button and only commits on `y`. ' +
        'Until `y`, the model’s view of `session.instructions` is unchanged.',
      paramsSchema: UPDATE_SESSION_SCHEMA,
      metadata: {
        user_instructions_write_gated: true,
      },
    },
    {
      id: 'ASK_USER_QUESTION',
      description:
        'Ask the user (Slack thread + dashboard card): 3–4 choices per question, 1 = recommended, the rest alternatives; the host adds 직접 입력 last',
      paramsSchema: ASK_USER_QUESTION_SCHEMA,
    },
    {
      id: 'CONTINUE_SESSION',
      description: 'Return a typed continuation so the host can continue or re-dispatch the workflow',
      paramsSchema: CONTINUE_SESSION_SCHEMA,
    },
  ];

  if (context.project) {
    commands.push(
      {
        id: 'PROJECT_MEMORY',
        description: PROJECT_MEMORY_DESCRIPTION,
        paramsSchema: PROJECT_MEMORY_SCHEMA,
      },
      {
        id: 'GET_MEMORY',
        description: 'Read the user profile entries. Personal notes are closed in a project’s task.',
        paramsSchema: { type: 'object', properties: {}, additionalProperties: false },
      },
    );
  } else if (context.user) {
    commands.push(
      {
        id: 'SAVE_MEMORY',
        description:
          'Save persistent memory across sessions. Use for: user preferences, environment details, tool quirks, stable conventions. Do NOT save: task progress, session outcomes, temporary state.',
        paramsSchema: SAVE_MEMORY_SCHEMA,
      },
      {
        id: 'GET_MEMORY',
        description: 'Read current persistent memory and user profile entries',
        paramsSchema: { type: 'object', properties: {}, additionalProperties: false },
      },
      {
        id: 'MEMORY',
        description:
          'Hierarchical taxonomy memory beyond the flat MEMORY.md/USER.md. Organize durable knowledge into ' +
          'semantic pages and date-grouped episodic observations. Ops: ' +
          'page_upsert (create/update a page: pass type + locator + title/current/history); ' +
          'page_get (read one page); page_remove (delete a page); ' +
          'episodic_append (append a raw dated observation: pass content); episodic_get (read a day); ' +
          'search (find pages by query); index (list all pages). ' +
          'Page ops take `id` — the canonical id listed in MEMORY INDEX (agent/foo, project/soma-work/1234, ' +
          'cron/daily) — or, if you have no id, `type` plus a locator field: ' +
          'type=agent|sites|concepts use `slug`; type=project uses `project` (+ optional `issue`); ' +
          'type=cron uses `routine`. Pages carry a Current section (stable understanding) and a History log. ' +
          'Use episodic for sparse/uncertain events; promote to a page once a fact is durable.',
        paramsSchema: MEMORY_SCHEMA,
      },
    );
  }

  if (context.user) {
    commands.push(
      {
        id: 'MANAGE_SKILL',
        description:
          'Create, update, delete, rename, list, share, or get user personal skills. ' +
          'Skills are SKILL.md files with YAML frontmatter. Invoke via $user:skill-name. ' +
          'Immediately available after creation. ' +
          'get: pass only `name` — the response payload returns the full SKILL.md ' +
          'content of your own skill (self-fetch for inspect/edit; unlike share it is ' +
          'not capped and carries no install instructions). ' +
          'rename: pass `name` (current) + `newName` (kebab-case, different) — moves ' +
          'the entire skill directory in place so multi-file skills keep their ' +
          'sibling resources. ' +
          'share: pass only `name` — the response payload returns the full SKILL.md ' +
          'content for cross-user copy-paste install. When you receive a share response, ' +
          'render the returned content verbatim inside a fenced code block in the Slack ' +
          'thread, then append a single line instructing any reader to invoke MANAGE_SKILL ' +
          'with action=create using the same name and content to install the skill on ' +
          'their own account. Maximum shareable content is ' +
          `${SHARE_CONTENT_CHAR_LIMIT} characters; over-cap returns ok=false and the ` +
          'caller must trim the SKILL.md before retrying.',
        paramsSchema: MANAGE_SKILL_SCHEMA,
      },
      {
        id: 'RATE',
        description:
          'Get the current user rating for this model (0-10). The rating reflects user satisfaction and is also visible in <your_rating> context tag.',
        paramsSchema: { type: 'object', properties: {}, additionalProperties: false },
      },
      // Issue #1082 T2: SET_GOAL — set-only, user-gated like SAVE_MEMORY.
      {
        id: 'SET_GOAL',
        description:
          'Set the session goal (set-only). Use ONLY when the user explicitly asked in their CURRENT ' +
          'message to set a goal — quote that request verbatim in userRequestEvidence; the host verifies ' +
          'it against the actual message and refuses otherwise. Once set, the goal is re-injected every ' +
          'turn, the host evaluates goal completion outside the model and drives a capped ' +
          'auto-continuation loop; the model cannot mark the goal complete itself. The user keeps ' +
          'lifecycle control and can pause, clear or complete it with the `goal` command.',
        paramsSchema: SET_GOAL_SCHEMA,
      },
    );
  }

  // #1304: RUN_ENV_SKILL — the host acts as the turn's user, in the turn's thread, and tells the outcome there: offered
  // only on a turn that has both.
  if (context.user && context.channel && context.threadTs) {
    commands.push({
      id: 'RUN_ENV_SKILL',
      description:
        "Hand a task to an environment user's skill (`$<env>:<skill>`, e.g. `$acme-dev2:qa-dev2`) exactly as if " +
        'the user of this turn had typed `$<env>:<skill> <text>` in this thread: it runs as the environment user ' +
        "(an admin without a sandbox, with that environment's own credentials) in a new thread of this channel. " +
        "Only for an admin's turn: for anyone else the host refuses — ask that user to type it themselves (a " +
        "non-admin's session is sandboxed and the environment user is not, so only a person's request crosses). " +
        'Same rules as typing: without a grant the request goes to the admins as a card and runs only once one ' +
        "approves. Only an environment user's existing skill; one per call; no other `$skill` refs in text. " +
        'The call answers `submitted`; the host decides after it and tells you in a host turn (`[env-skill]`, ' +
        "not the user's words): rejected with the reason, waiting for an admin, or — when the environment " +
        "user's work ends — the link to its thread. Do not wait for it inside this turn. A lane (a deploy, a QA run) " +
        "lines up in the host work queue by its keys; when the environment user's run has to wait there, it ends " +
        'its turn and the host wakes it in turn — your session reads as waiting on the host, and you hear the end ' +
        'once its work is over. Never poll the lane or its lock, sleep, or create a cron to retry it — send it once ' +
        'and end your turn; never ask the user whether to wait.',
      paramsSchema: RUN_ENV_SKILL_SCHEMA,
    });
  }

  if (context.renewState === 'pending_save') {
    commands.push({
      id: 'SAVE_CONTEXT_RESULT',
      description: 'Store save result payload for renew continuation',
      paramsSchema: SAVE_CONTEXT_RESULT_SCHEMA,
    });
  }

  return commands;
}

/** Compact human-readable rendering of a semantic page for page_get. */
function renderPageForRead(page: SemanticPage): string {
  const lines = [`# ${page.title} (${page.id})`, '', '## Current', '', page.current || '(empty)'];
  if (page.history.length > 0) {
    lines.push('', '## History', '', ...page.history.slice(0, 20).map((h) => `- ${h}`));
  }
  return lines.join('\n');
}

function toRunError(commandId: ModelCommandRunRequest['commandId'], error: ModelCommandError): ModelCommandRunResponse {
  return {
    type: 'model_command_result',
    commandId,
    ok: false,
    // Attach full command help to INVALID_ARGS runtime failures (no-op for
    // other codes) so a model that just failed can self-correct on the first
    // try — same guarantee as the validation layer. See command-help.ts.
    error: attachCommandHelp(commandId, error),
  };
}

function updateActiveFromArray(snapshot: SessionResourceSnapshot, resourceType: SessionResourceType): void {
  const historyKey = HISTORY_KEY_BY_RESOURCE[resourceType];
  const activeKey = ACTIVE_KEY_BY_RESOURCE[resourceType];
  const links = snapshot[historyKey];
  snapshot.active[activeKey] = links.length > 0 ? links[links.length - 1] : undefined;
}

function applySessionUpdateToSnapshot(
  snapshot: SessionResourceSnapshot,
  request: SessionResourceUpdateRequest,
): { ok: true; snapshot: SessionResourceSnapshot } | { ok: false; error: ModelCommandError } {
  if (typeof request.expectedSequence === 'number' && request.expectedSequence !== snapshot.sequence) {
    return {
      ok: false,
      error: {
        code: 'SEQUENCE_MISMATCH',
        message: 'Session sequence mismatch',
        details: {
          expected: request.expectedSequence,
          actual: snapshot.sequence,
        },
      },
    };
  }

  let changed = false;
  // .prd/29 — the tree before the batch (the link loop below changes the links): from the view, or — a snapshot with
  // links and no tree (a session read before its tree was made) — the one the host makes from its links.
  const treeBefore = snapshot.issueTree
    ? issueTreeFromView(snapshot.issueTree)
    : issueTreeFromLinks({ issues: [...snapshot.issues], prs: [...snapshot.prs], docs: [] }, 0, { ...snapshot.active });

  for (const operation of request.operations ?? []) {
    // The issue tree's own operations change no card link (applied below).
    if (operation.action === 'add_internal' || operation.action === 'move') continue;
    const historyKey = HISTORY_KEY_BY_RESOURCE[operation.resourceType];
    const activeKey = ACTIVE_KEY_BY_RESOURCE[operation.resourceType];
    const links = snapshot[historyKey];

    if (operation.action === 'add') {
      const normalized = normalizeLink(operation.link, operation.resourceType);
      const existingIndex = links.findIndex((link) => link.url === normalized.url);
      if (existingIndex >= 0) {
        links.splice(existingIndex, 1);
      }
      links.push(normalized);
      snapshot.active[activeKey] = normalized;
      changed = true;
      continue;
    }

    if (operation.action === 'remove') {
      const existingIndex = links.findIndex((link) => link.url === operation.url);
      if (existingIndex >= 0) {
        links.splice(existingIndex, 1);
        changed = true;
      }
      if (snapshot.active[activeKey]?.url === operation.url) {
        updateActiveFromArray(snapshot, operation.resourceType);
        changed = true;
      }
      continue;
    }

    if (!operation.url) {
      if (snapshot.active[activeKey]) {
        snapshot.active[activeKey] = undefined;
        changed = true;
      }
      continue;
    }

    const found = links.find((link) => link.url === operation.url);
    if (!found) {
      return {
        ok: false,
        error: {
          code: 'INVALID_OPERATION',
          message: `Cannot set active ${operation.resourceType}: url not found in history`,
          details: operation,
        },
      };
    }

    if (snapshot.active[activeKey]?.url !== found.url) {
      snapshot.active[activeKey] = found;
      changed = true;
    }
  }

  // .prd/29 — the issue tree, with the host's own function (the host's write is the truth; this is its preview).
  const treeOps = request.operations ?? [];
  if (treeOps.some((op) => op.resourceType !== 'doc' && op.action !== 'set_active')) {
    const seedTitle = snapshot.issueTree?.title ?? snapshot.issueTree?.nodes.find((n) => n.placed === 'seed')?.title;
    const applied = applyIssueTreeOperations(treeBefore, treeOps, Date.now());
    if (!applied.ok) {
      return { ok: false, error: { code: 'INVALID_OPERATION', message: applied.error } };
    }
    if (applied.changed) {
      snapshot.issueTree = issueTreeView(applied.tree, seedTitle);
      changed = true;
    }
  }

  // NOTE: Instruction operations are NOT applied here.
  // They are applied host-side only (session-registry) to ensure
  // a single source of truth for generated IDs/timestamps.

  if (changed) {
    snapshot.sequence += 1;
  }

  return { ok: true, snapshot };
}

export function runModelCommand(
  request: ModelCommandRunRequest,
  context: ModelCommandContext,
  stores: ModelCommandStores = registered,
): ModelCommandRunResponse {
  const session = normalizeSessionSnapshot(context.session);

  if (request.commandId === 'GET_SESSION') {
    return {
      type: 'model_command_result',
      commandId: 'GET_SESSION',
      ok: true,
      payload: {
        session,
        title: context.sessionTitle ?? null,
      },
    };
  }

  if (request.commandId === 'UPDATE_SESSION') {
    // Apply resource operations (model-side preview)
    const operations = request.params.operations ?? [];
    const updateResult = applySessionUpdateToSnapshot(session, { ...request.params, operations });
    if (!updateResult.ok) {
      return toRunError('UPDATE_SESSION', updateResult.error);
    }

    const instructionOps = request.params.instructionOperations ?? [];
    // Instruction writes are user y/n gated — the model-command layer
    // never applies them directly. The host (stream-executor) wraps them
    // in a confirmation UI and only commits on `y`. Emit the counts so the
    // model can see its writes are pending, not dropped.
    const confirmationRequired = instructionOps.length > 0;

    return {
      type: 'model_command_result',
      commandId: 'UPDATE_SESSION',
      ok: true,
      payload: {
        session: updateResult.snapshot,
        appliedOperations: operations.length,
        appliedInstructionOperations: 0,
        pendingInstructionOperations: instructionOps.length,
        confirmationRequired,
        request: request.params,
        // title is passed through for host to apply
        ...(request.params.title ? { title: request.params.title } : {}),
        ...(request.params.title && request.params.titleFillOnly === true ? { titleFillOnly: true } : {}),
        // #829 — the card TL;DR (and its ⚠️ follow-up) is the host's to apply too
        ...(request.params.executiveSummary ? { executiveSummary: request.params.executiveSummary } : {}),
      },
    };
  }

  if (request.commandId === 'ASK_USER_QUESTION') {
    const warnings = checkAskUserQuestionQuality(request.params);
    return {
      type: 'model_command_result',
      commandId: 'ASK_USER_QUESTION',
      ok: true,
      payload: {
        question: request.params.question,
        ...(warnings.length > 0 ? { warnings } : {}),
      },
    };
  }

  if (request.commandId === 'CONTINUE_SESSION') {
    return {
      type: 'model_command_result',
      commandId: 'CONTINUE_SESSION',
      ok: true,
      payload: {
        continuation: normalizeContinuation(request.params),
      },
    };
  }

  if (request.commandId === 'PROJECT_MEMORY') {
    const result = runProjectMemoryCommand(request.params, context.project, stores.projectMemory);
    if ('code' in result) return toRunError('PROJECT_MEMORY', result);
    return { type: 'model_command_result', commandId: 'PROJECT_MEMORY', ok: true, payload: result };
  }

  if (context.project && (request.commandId === 'SAVE_MEMORY' || request.commandId === 'MEMORY')) {
    return toRunError(request.commandId, {
      code: 'CONTEXT_ERROR',
      message: 'This is a project’s task: its owner’s personal memory is closed. Use PROJECT_MEMORY.',
    });
  }

  if (request.commandId === 'SAVE_MEMORY') {
    if (!context.user) {
      return toRunError('SAVE_MEMORY', { code: 'CONTEXT_ERROR', message: 'No user context available' });
    }
    const params = request.params as SaveMemoryParams;
    let result;
    if (params.action === 'add') {
      if (!params.content) {
        return toRunError('SAVE_MEMORY', { code: 'INVALID_ARGS', message: 'content is required for add' });
      }
      result = getMemoryStore(stores).addMemory(context.user, params.target, params.content);
    } else if (params.action === 'replace') {
      if (!params.old_text || !params.content) {
        return toRunError('SAVE_MEMORY', {
          code: 'INVALID_ARGS',
          message: 'old_text and content are required for replace',
        });
      }
      result = getMemoryStore(stores).replaceMemory(context.user, params.target, params.old_text, params.content);
    } else if (params.action === 'remove') {
      if (!params.old_text) {
        return toRunError('SAVE_MEMORY', { code: 'INVALID_ARGS', message: 'old_text is required for remove' });
      }
      result = getMemoryStore(stores).removeMemory(context.user, params.target, params.old_text);
    } else {
      return toRunError('SAVE_MEMORY', { code: 'INVALID_ARGS', message: `Unknown action: ${params.action}` });
    }
    return {
      type: 'model_command_result',
      commandId: 'SAVE_MEMORY',
      ok: true,
      payload: { ok: result.ok, message: result.message },
    };
  }

  if (request.commandId === 'GET_MEMORY') {
    if (!context.user) {
      return toRunError('GET_MEMORY', { code: 'CONTEXT_ERROR', message: 'No user context available' });
    }
    const store = getMemoryStore(stores);
    const mem = context.project
      ? { entries: [], charLimit: 0, totalChars: 0 }
      : store.loadMemory(context.user, 'memory');
    const usr = store.loadMemory(context.user, 'user');
    return {
      type: 'model_command_result',
      commandId: 'GET_MEMORY',
      ok: true,
      payload: {
        memory: mem.entries,
        user: usr.entries,
        memoryChars: mem.totalChars,
        memoryLimit: mem.charLimit,
        userChars: usr.totalChars,
        userLimit: usr.charLimit,
      },
    };
  }

  if (request.commandId === 'MEMORY') {
    if (!context.user) {
      return toRunError('MEMORY', { code: 'CONTEXT_ERROR', message: 'No user context available' });
    }
    const params = request.params as MemoryParams;
    const store = getHierarchicalMemoryStore(stores);
    const user = context.user;

    /**
     * Resolve the caller's params into a page locator.
     *
     * The MEMORY INDEX injected into the system prompt lists canonical page ids
     * (`agent/foo`, `project/soma-work/1234`) and nothing else, so `id` is a
     * first-class locator here — decomposing an id back into type + slug is not
     * the caller's job.
     *
     * Precedence: a locator field (`project` / `routine` / `slug`) names the
     * page when one is given, and `id` is read only when none is. A `slug` may
     * carry its own type prefix, since that is exactly what the index shows.
     * Whenever the caller's fields disagree with each other this errors rather
     * than picking a winner — resolving to the wrong page would mean
     * `page_upsert` writing over an unrelated one.
     */
    const buildLocator = (): PageLocator | { error: string } => {
      const text = (v: unknown): string | undefined => {
        const s = typeof v === 'string' ? v.trim() : '';
        return s.length > 0 ? s : undefined;
      };
      const type = text(params.type);
      const slug = text(params.slug);
      const project = text(params.project);
      const issue = text(params.issue);
      const routine = text(params.routine);

      const mismatch = (field: string, expected: string) =>
        `\`${field}\` is only valid with type=${expected}, but type=${type} was given`;

      let id: string | undefined;
      if (project) {
        // A project (or issue) is a name, never a type-prefixed id — a project
        // legitimately named `agent` must not be read as an agent page.
        if (type && type !== 'project') return { error: mismatch('project', 'project') };
        id = issue ? `project/${project}/${issue}` : `project/${project}`;
      } else if (routine) {
        if (type && type !== 'cron') return { error: mismatch('routine', 'cron') };
        id = `cron/${routine}`;
      } else if (slug) {
        const prefix = slug.includes('/') ? pageIdSegments(slug)[0] : undefined;
        if (prefix && isSemanticPageType(prefix)) {
          if (type && type !== prefix) {
            return { error: `\`slug\` "${slug}" belongs to type=${prefix}, but type=${type} was given` };
          }
          id = slug;
        } else if (type) {
          id = `${type}/${slug}`;
        } else {
          return {
            error: `\`slug\` "${slug}" needs a \`type\`, or pass the whole id (e.g. id="agent/${slug}")`,
          };
        }
      } else {
        id = text(params.id);
      }

      if (!id) {
        return {
          error:
            'page ops need a locator: pass `id` as listed in MEMORY INDEX (e.g. "agent/build-system", ' +
            '"project/soma-work/1234", "cron/daily"), or `type` plus slug/project/routine',
        };
      }
      try {
        return parsePageId(id);
      } catch (err) {
        return { error: err instanceof Error ? err.message : String(err) };
      }
    };

    const ok = (payload: Record<string, unknown>) =>
      ({ type: 'model_command_result', commandId: 'MEMORY', ok: true, payload }) as ModelCommandRunResponse;

    try {
      if (params.op === 'page_upsert') {
        const loc = buildLocator();
        if ('error' in loc) return toRunError('MEMORY', { code: 'INVALID_ARGS', message: loc.error });
        const res = store.upsertPage(user, loc, {
          title: params.title,
          aliases: params.aliases,
          current: params.current,
          historyEntry: params.history,
        });
        const page = store.getPage(user, loc);
        return ok({
          ok: res.ok,
          message: res.message,
          id: res.id,
          ...(page ? { page: page.current } : {}),
          ...(res.ok ? { mutated: { kind: 'memory' as const, user } } : {}),
        });
      }
      if (params.op === 'page_get') {
        const loc = buildLocator();
        if ('error' in loc) return toRunError('MEMORY', { code: 'INVALID_ARGS', message: loc.error });
        const page = store.getPage(user, loc);
        if (!page) return ok({ ok: false, message: 'Page not found' });
        return ok({
          ok: true,
          message: `Loaded ${page.id}`,
          id: page.id,
          page: renderPageForRead(page),
        });
      }
      if (params.op === 'page_remove') {
        const loc = buildLocator();
        if ('error' in loc) return toRunError('MEMORY', { code: 'INVALID_ARGS', message: loc.error });
        const res = store.removePage(user, loc);
        return ok({
          ok: res.ok,
          message: res.message,
          ...(res.ok ? { mutated: { kind: 'memory' as const, user } } : {}),
        });
      }
      if (params.op === 'episodic_append') {
        if (!params.content) return toRunError('MEMORY', { code: 'INVALID_ARGS', message: 'content is required' });
        const res = store.appendEpisodic(user, params.content, params.date);
        return ok({ ok: res.ok, message: res.message });
      }
      if (params.op === 'episodic_get') {
        const text = store.readEpisodic(user, params.date);
        return ok({ ok: true, message: text ? 'Loaded episodic' : 'No episodic entries', episodic: text });
      }
      if (params.op === 'search') {
        if (!params.query) return toRunError('MEMORY', { code: 'INVALID_ARGS', message: 'query is required' });
        const entries = store.search(user, params.query);
        return ok({ ok: true, message: `${entries.length} matches`, entries });
      }
      if (params.op === 'index') {
        const index = store.readIndex(user);
        return ok({ ok: true, message: `${index.entries.length} pages`, entries: index.entries });
      }
      return toRunError('MEMORY', { code: 'INVALID_ARGS', message: `Unknown op: ${params.op}` });
    } catch (err) {
      return toRunError('MEMORY', { code: 'INVALID_ARGS', message: err instanceof Error ? err.message : String(err) });
    }
  }

  if (request.commandId === 'MANAGE_SKILL') {
    if (!context.user) {
      return toRunError('MANAGE_SKILL', { code: 'CONTEXT_ERROR', message: 'No user context available' });
    }
    const params = request.params as ManageSkillParams;
    const store = getSkillStore(stores);

    if (params.action === 'list') {
      const skills = store.listSkills(context.user);
      return {
        type: 'model_command_result',
        commandId: 'MANAGE_SKILL',
        ok: true,
        payload: { ok: true, message: `${skills.length} skills found`, skills },
      };
    }
    if (params.action === 'create') {
      if (!params.name || !params.content) {
        return toRunError('MANAGE_SKILL', { code: 'INVALID_ARGS', message: 'name and content required for create' });
      }
      const result = store.createSkill(context.user, params.name, params.content);
      return {
        type: 'model_command_result',
        commandId: 'MANAGE_SKILL',
        ok: true,
        payload: {
          ok: result.ok,
          message: result.message,
          // Stamp the mutation signal only on the happy path. A failed create
          // (over cap, name collision, validation error) hasn't changed disk
          // state, so emitting `mutated` would falsely invalidate the cached
          // system prompt and trigger a wasted rebuild.
          ...(result.ok ? { mutated: { kind: 'skill' as const, user: context.user, action: 'create' as const } } : {}),
        },
      };
    }
    if (params.action === 'update') {
      if (!params.name || !params.content) {
        return toRunError('MANAGE_SKILL', { code: 'INVALID_ARGS', message: 'name and content required for update' });
      }
      const result = store.updateSkill(context.user, params.name, params.content);
      return {
        type: 'model_command_result',
        commandId: 'MANAGE_SKILL',
        ok: true,
        payload: {
          ok: result.ok,
          message: result.message,
          ...(result.ok ? { mutated: { kind: 'skill' as const, user: context.user, action: 'update' as const } } : {}),
        },
      };
    }
    if (params.action === 'delete') {
      if (!params.name) {
        return toRunError('MANAGE_SKILL', { code: 'INVALID_ARGS', message: 'name required for delete' });
      }
      const result = store.deleteSkill(context.user, params.name);
      return {
        type: 'model_command_result',
        commandId: 'MANAGE_SKILL',
        ok: true,
        payload: {
          ok: result.ok,
          message: result.message,
          ...(result.ok ? { mutated: { kind: 'skill' as const, user: context.user, action: 'delete' as const } } : {}),
        },
      };
    }
    if (params.action === 'rename') {
      if (!params.name || !params.newName) {
        return toRunError('MANAGE_SKILL', {
          code: 'INVALID_ARGS',
          message: 'name and newName required for rename',
        });
      }
      const result = store.renameSkill(context.user, params.name, params.newName);
      return {
        type: 'model_command_result',
        commandId: 'MANAGE_SKILL',
        ok: true,
        payload: {
          ok: result.ok,
          message: result.message,
          // Same emit-on-success-only invariant as create/update/delete:
          // a failed rename did not change disk state. The granular `error`
          // discriminant from storage is intentionally NOT exposed on the
          // wire — Slack rename modal consumes it via the in-process call,
          // and remote callers only need ok/message.
          ...(result.ok ? { mutated: { kind: 'skill' as const, user: context.user, action: 'rename' as const } } : {}),
        },
      };
    }
    if (params.action === 'get') {
      if (!params.name) {
        return toRunError('MANAGE_SKILL', { code: 'INVALID_ARGS', message: 'name required for get' });
      }
      // `get` is a self-read: the caller fetches the full SKILL.md of one of
      // their own skills. The storage read is identical to `share`, so we reuse
      // `shareSkill` as the underlying read primitive (DRY — both layers source
      // their not-found / invalid-name wording from `skill-share-errors.ts`).
      // The two actions diverge only in post-processing: `share` applies the
      // SHARE_CONTENT_CHAR_LIMIT cap and emits install instructions, whereas
      // `get` returns the raw content uncapped (the model reads its own skill,
      // e.g. for read-modify-write, and must not be blocked on large bodies).
      const result = store.shareSkill(context.user, params.name);
      if (!result.ok || result.content === undefined) {
        return {
          type: 'model_command_result',
          commandId: 'MANAGE_SKILL',
          ok: true,
          payload: { ok: result.ok, message: result.message },
        };
      }
      return {
        type: 'model_command_result',
        commandId: 'MANAGE_SKILL',
        ok: true,
        payload: {
          ok: true,
          message: getSuccessMessage(params.name),
          name: params.name,
          content: result.content,
        },
      };
    }
    if (params.action === 'share') {
      if (!params.name) {
        return toRunError('MANAGE_SKILL', { code: 'INVALID_ARGS', message: 'name required for share' });
      }
      const result = store.shareSkill(context.user, params.name);
      // Storage-level failures (invalid name / not found) propagate verbatim —
      // both layers source their messages from `skill-share-errors.ts` so they
      // cannot drift.
      if (!result.ok || result.content === undefined) {
        return {
          type: 'model_command_result',
          commandId: 'MANAGE_SKILL',
          ok: true,
          payload: { ok: result.ok, message: result.message },
        };
      }
      // Wire-format constraint owned by the dispatcher, not the storage layer:
      // refuse to ship payloads larger than the Slack rich-text rendering
      // budget. Measured in characters (UTF-16 code units), matching how the
      // recipient model will count when it inlines the body in a code block.
      if (result.content.length > SHARE_CONTENT_CHAR_LIMIT) {
        return {
          type: 'model_command_result',
          commandId: 'MANAGE_SKILL',
          ok: true,
          payload: {
            ok: false,
            message: shareOverLimitMessage(params.name, result.content.length),
          },
        };
      }
      return {
        type: 'model_command_result',
        commandId: 'MANAGE_SKILL',
        ok: true,
        payload: {
          ok: true,
          message: shareSuccessMessage(params.name),
          name: params.name,
          content: result.content,
        },
      };
    }
    if (params.action === 'copy') {
      if (!params.name || !params.sourceUser) {
        return toRunError('MANAGE_SKILL', {
          code: 'INVALID_ARGS',
          message: 'name and sourceUser required for copy',
        });
      }
      const result = store.copySkill(context.user, params.sourceUser, params.name, params.newName);
      return {
        type: 'model_command_result',
        commandId: 'MANAGE_SKILL',
        ok: true,
        payload: {
          ok: result.ok,
          message: result.message,
          // Copy creates a new skill in the caller's set — same emit-on-success
          // invariant as create. `action: 'create'` so the host invalidates the
          // caller's cached system prompt (the new skill must appear).
          ...(result.ok ? { mutated: { kind: 'skill' as const, user: context.user, action: 'create' as const } } : {}),
        },
      };
    }
    return toRunError('MANAGE_SKILL', { code: 'INVALID_ARGS', message: `Unknown action: ${params.action}` });
  }

  if (request.commandId === 'RATE') {
    if (!context.user) {
      return toRunError('RATE', { code: 'CONTEXT_ERROR', message: 'No user context available' });
    }
    const rating = stores.rating ? stores.rating.getUserRating(context.user) : 5;
    return {
      type: 'model_command_result',
      commandId: 'RATE',
      ok: true,
      payload: { rating },
    };
  }

  // Issue #1082 T2: SET_GOAL — pure echo on the MCP side. The HOST
  // (stream-executor) is the enforcement point: it verifies the evidence
  // quote against the actual current user message and applies the goal to
  // the session (mirror of the ASK_USER_QUESTION echo pattern).
  if (request.commandId === 'SET_GOAL') {
    if (!context.user) {
      return toRunError('SET_GOAL', { code: 'CONTEXT_ERROR', message: 'No user context available' });
    }
    return {
      type: 'model_command_result',
      commandId: 'SET_GOAL',
      ok: true,
      payload: {
        objective: request.params.objective,
        userRequestEvidence: request.params.userRequestEvidence,
      },
    };
  }

  // #1304: RUN_ENV_SKILL — pure echo on the MCP side, like SET_GOAL. The HOST (stream-executor → the
  // `handOffEnvironmentSkill` provider) routes `request` through SkillForceHandler as the turn's user once this call
  // has returned, and reports the outcome back in a host turn.
  if (request.commandId === 'RUN_ENV_SKILL') {
    if (!context.user) {
      return toRunError('RUN_ENV_SKILL', { code: 'CONTEXT_ERROR', message: 'No user context available' });
    }
    // The host hands off in this thread and tells the outcome there: without one it could do neither.
    if (!context.channel || !context.threadTs) {
      return toRunError('RUN_ENV_SKILL', {
        code: 'CONTEXT_ERROR',
        message: 'RUN_ENV_SKILL needs a Slack thread for this turn — none here',
      });
    }
    const { skill, text } = request.params;
    return {
      type: 'model_command_result',
      commandId: 'RUN_ENV_SKILL',
      ok: true,
      payload: {
        status: 'submitted',
        skill,
        text,
        request: text ? `${skill} ${text}` : skill,
        next:
          'The host now hands this to the environment user exactly as a typed message — nothing has run yet. ' +
          'You will get a host turn ([env-skill]) with the outcome: rejected (with the reason), waiting for an ' +
          "admin's approval, or the link to the environment user's thread once its turn ends. Do not call this " +
          'again for the same task; end this turn or continue with work that does not depend on it. If its lane ' +
          'is busy, the run waits in the host work queue and the host wakes it in turn — do not poll the lane or ' +
          'its lock, sleep, or create a cron for it, and do not ask the user whether to wait.',
      },
    };
  }

  if (request.commandId === 'SAVE_CONTEXT_RESULT') {
    return {
      type: 'model_command_result',
      commandId: 'SAVE_CONTEXT_RESULT',
      ok: true,
      payload: {
        saveResult: request.params.result,
      },
    };
  }

  const unreachable: never = request;
  throw new Error(`Unknown command: ${(unreachable as { commandId: string }).commandId}`);
}

function normalizeLink(link: SessionLink, resourceType: SessionResourceType): SessionLink {
  return {
    ...link,
    type: resourceType,
    provider: link.provider || 'unknown',
  };
}

function normalizeContinuation(params: ContinueSessionParams) {
  return {
    prompt: params.prompt,
    resetSession: params.resetSession,
    dispatchText: params.dispatchText,
    forceWorkflow: params.forceWorkflow,
  };
}

/** Maximum number of instructions per session to prevent unbounded growth. */
const MAX_INSTRUCTIONS = 50;

let _instrCounter = 0;

/**
 * Apply instruction operations (add/remove/clear) to a mutable instructions array.
 * Shared between catalog (snapshot) and session-registry (host-side).
 * Returns true if any mutation occurred.
 */
export function applyInstructionOperations(
  instructions: SessionInstruction[],
  ops: SessionInstructionOperation[] | undefined,
): boolean {
  if (!ops || ops.length === 0) return false;

  let changed = false;
  for (const op of ops) {
    if (op.action === 'add') {
      if (!op.text || op.text.trim().length === 0) continue;
      if (instructions.length >= MAX_INSTRUCTIONS) continue;
      const now = Date.now();
      instructions.push({
        id: `instr_${now}_${++_instrCounter}`,
        text: op.text.trim(),
        addedAt: now,
        source: op.source || 'user',
        status: 'active',
      });
      changed = true;
      continue;
    }

    if (op.action === 'remove') {
      const idx = instructions.findIndex((i) => i.id === op.id);
      if (idx >= 0) {
        instructions.splice(idx, 1);
        changed = true;
      }
      continue;
    }

    if (op.action === 'clear') {
      if (instructions.length > 0) {
        instructions.length = 0;
        changed = true;
      }
      continue;
    }

    if (op.action === 'complete') {
      // Evidence is required — silently skip rather than throw, matching the
      // lenient semantics of the rest of this function (malformed ops drop).
      if (!op.id || !op.evidence || op.evidence.trim().length === 0) continue;
      const entry = instructions.find((i) => i.id === op.id);
      if (!entry) continue;
      entry.status = 'completed';
      entry.evidence = op.evidence.trim();
      entry.completedAt = Date.now();
      changed = true;
      continue;
    }

    if (op.action === 'setStatus') {
      if (!op.id || !op.status) continue;
      const entry = instructions.find((i) => i.id === op.id);
      if (!entry) continue;
      if (entry.status === op.status) continue;
      entry.status = op.status;
      if (op.status === 'completed') {
        // setStatus→completed is an escape hatch — stamp completedAt so the
        // summary hash and block builder see a consistent timestamp. Evidence
        // is NOT required on this path (prefer `complete` when evidence exists).
        entry.completedAt = entry.completedAt ?? Date.now();
      } else {
        // Moving out of `completed` — clear the boundary fields.
        entry.completedAt = undefined;
        entry.evidence = undefined;
      }
      changed = true;
    }
  }
  return changed;
}
