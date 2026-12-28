import type { HostReceipt } from './host-receipt';
import type {
  Continuation,
  RenewState,
  SaveContextResultPayload,
  SessionResourceSnapshot,
  SessionResourceUpdateRequest,
  UserChoice,
  UserChoices,
  WorkflowType,
} from './session-types';

export type ModelCommandId =
  | 'GET_SESSION'
  | 'UPDATE_SESSION'
  | 'ASK_USER_QUESTION'
  | 'CONTINUE_SESSION'
  | 'SAVE_CONTEXT_RESULT'
  | 'SAVE_MEMORY'
  | 'GET_MEMORY'
  | 'MEMORY'
  | 'PROJECT_MEMORY'
  | 'MANAGE_SKILL'
  | 'RATE'
  | 'SET_GOAL'
  | 'RUN_ENV_SKILL';

export interface ModelCommandContext {
  channel?: string;
  threadTs?: string;
  user?: string;
  workflow?: WorkflowType;
  renewState?: RenewState;
  session?: SessionResourceSnapshot;
  /** Current session title (for GET_SESSION response) */
  sessionTitle?: string;
  /** #846 — the host's receipt file for this session (`host-receipt.ts`); GET_SESSION reads it back. */
  receiptFile?: string;
  /** #846 — the `receiptId` of this server's last UPDATE_SESSION, to tell whether the host handled it yet. */
  lastReceiptId?: string;
  /**
   * The project this task belongs to, as the host decided. With one, PROJECT_MEMORY works on that project's memory and
   * the owner's personal memory is closed (their profile stays readable). An id nothing is stored under closes both.
   * `suggests`: the turn runs for someone else than the project's owner, so its changes are kept as proposals.
   */
  project?: { id: string; taskId: string; suggests?: true };
}

export interface ModelCommandDescriptor {
  id: ModelCommandId;
  description: string;
  paramsSchema: Record<string, unknown>;
  /**
   * Optional metadata flags consumed by the host runtime. Currently:
   *   - `user_instructions_write_gated` — the command may write `session.instructions`
   *     but the host requires user y/n confirmation before committing.
   */
  metadata?: Record<string, unknown>;
}

export interface ModelCommandListResponse {
  type: 'model_command_list';
  commands: ModelCommandDescriptor[];
}

export interface AskUserQuestionParams {
  question: UserChoice | UserChoices;
}

export interface SaveContextResultParams {
  result: SaveContextResultPayload;
}

export interface ContinueSessionParams extends Continuation {}

export interface SaveMemoryParams {
  action: 'add' | 'replace' | 'remove';
  target: 'memory' | 'user';
  content?: string;
  old_text?: string;
}

/**
 * Hierarchical (taxonomy-based) memory operations — semantic pages, episodic
 * observations, and the page index. Complements the flat SAVE_MEMORY/GET_MEMORY
 * L1 store (MEMORY.md/USER.md).
 */
export interface MemoryParams {
  op: 'page_upsert' | 'page_get' | 'page_remove' | 'episodic_append' | 'episodic_get' | 'search' | 'index';
  /**
   * Canonical page id, exactly as listed in the prompt's MEMORY INDEX —
   * `agent/foo`, `project/soma-work/1234`, `cron/daily`. Enough on its own for
   * page_* ops; the explicit locator fields below win when both are given.
   */
  id?: string;
  /** Semantic page category (needed only when `id` is not given). */
  type?: 'agent' | 'sites' | 'concepts' | 'project' | 'cron';
  /** Page slug for agent | sites | concepts. */
  slug?: string;
  /** Project name for type='project'. */
  project?: string;
  /** Issue id under a project (omit → project-level page). */
  issue?: string;
  /** Routine name for type='cron'. */
  routine?: string;
  /** Page title (page_upsert). */
  title?: string;
  /** Page aliases (page_upsert). */
  aliases?: string[];
  /** Replacement text for the Current section (page_upsert). */
  current?: string;
  /** Dated bullet appended to History (page_upsert). */
  history?: string;
  /** Raw observation text (episodic_append). */
  content?: string;
  /** YYYY-MM-DD for episodic_append / episodic_get (default: today). */
  date?: string;
  /** Keyword for search. */
  query?: string;
}

export interface ProjectMemoryParams {
  op: 'list' | 'get' | 'add' | 'update' | 'remove' | 'propose';
  id?: string;
  /** The item's revision as the caller read it (update, remove). */
  rev?: number;
  kind?: 'decision' | 'fact';
  title?: string;
  body?: string;
  /** propose. */
  target?: 'goal' | 'instructions';
  mode?: 'append' | 'replace';
  text?: string;
  reason?: string;
}

export interface ProjectMemoryItem {
  id: string;
  rev: number;
  kind: 'decision' | 'fact';
  title: string;
  body?: string;
  pinned?: true;
  /** Who wrote it as it reads now, and when. */
  by: 'owner' | 'task';
  savedAt: string;
  /** get and every change: the task it came from, and when; an owner's edit keeps it. */
  source?: { taskId: string; at: string };
}

export interface ProjectMemoryPayload {
  ok: boolean;
  message: string;
  /** list. */
  items?: ProjectMemoryItem[];
  /** list: what waits for the owner's answer — not to be proposed again. */
  openProposals?: { id: string; target: string; action: string }[];
  /** get and every change; the present item when a change was refused because of it. */
  item?: ProjectMemoryItem;
  usage?: { chars: number; limit: number };
  /** With `ok: false`: the change was kept as a proposal for the project's owner. */
  proposed?: true;
}

export interface ManageSkillParams {
  action: 'create' | 'update' | 'delete' | 'list' | 'share' | 'rename' | 'get' | 'copy';
  name?: string;
  /**
   * New skill name for `action='rename'` only.
   *
   * Validator and dispatcher both require `newName` to be present (and a
   * different string than `name`) when `action==='rename'`; absent for every
   * other action. Same kebab-case predicate as `name`.
   *
   * Also reused (optional) by `action='copy'` to install the copied skill under
   * a different name than the source.
   */
  newName?: string;
  /**
   * Source user for `action='copy'` only — a Slack identifier (uid or display
   * name) whose skill `name` is copied into the caller's own set. The store
   * implementation resolves the identifier to a uid. (S1/S6)
   */
  sourceUser?: string;
  content?: string;
}

/**
 * Mutation signal attached to a successful MANAGE_SKILL payload.
 *
 * Why it's a distinct field rather than implicit on `action`: the payload
 * crosses an MCP wire boundary (model-command server → host stream-executor),
 * so the host needs an explicit, machine-readable trigger to invalidate the
 * cached `session.systemPrompt` for the affected user. `kind: 'skill'` lets
 * future stores (e.g. team-shared skills) widen this without breaking the
 * existing match.
 *
 * Only emitted on the four mutating actions (create/update/delete/rename)
 * AND only on `payload.ok === true`. `share` and `list` are read-only.
 */
export interface ManageSkillMutationSignal {
  kind: 'skill';
  user: string;
  action: 'create' | 'update' | 'delete' | 'rename';
}

/**
 * Issue #1082 T2: SET_GOAL — model-initiated session goal (set-only).
 *
 * The MCP layer only validates and echoes these params; the HOST
 * (stream-executor) is the enforcement point — it verifies that
 * `userRequestEvidence` is a verbatim quote from the user's CURRENT message
 * and applies the goal side effect (mirror of the ASK_USER_QUESTION pattern).
 */
export interface SetGoalParams {
  /** The goal objective to install on the session (1..4000 Unicode code points, trimmed). */
  objective: string;
  /** Verbatim quote from the user's current message proving the explicit request. */
  userRequestEvidence: string;
}

/**
 * #1304 — RUN_ENV_SKILL: hand a task to an environment user's skill, exactly as if the turn's user had typed
 * `$<env>:<skill> <text>` in the thread.
 *
 * The MCP layer only checks the shape and echoes it (`status: 'submitted'`). The HOST (stream-executor → the
 * `handOffEnvironmentSkill` provider in `src/`) routes the message through `SkillForceHandler` after the call returns:
 * resolution, the grant check, the admin card, one-time grants and the run as the environment user are that path's.
 */
export interface RunEnvSkillParams {
  /** The environment user's skill as typed: `$acme-dev2:qa-dev2` (normalized: one `$`, no `env:`). */
  skill: string;
  /** What follows the ref in the typed message — the instructions/arguments ('' when none). */
  text: string;
}

/** #881 A — GET_SESSION params. */
export interface GetSessionParams {
  /** Wait up to this many ms (≤ 30 000) for the host's ack of this server's last UPDATE_SESSION before answering. */
  waitForAckMs?: number;
}

export interface ModelCommandParamsMap {
  GET_SESSION: GetSessionParams | undefined;
  UPDATE_SESSION: SessionResourceUpdateRequest;
  ASK_USER_QUESTION: AskUserQuestionParams;
  CONTINUE_SESSION: ContinueSessionParams;
  SAVE_CONTEXT_RESULT: SaveContextResultParams;
  SAVE_MEMORY: SaveMemoryParams;
  GET_MEMORY: undefined;
  MEMORY: MemoryParams;
  PROJECT_MEMORY: ProjectMemoryParams;
  MANAGE_SKILL: ManageSkillParams;
  RATE: undefined;
  SET_GOAL: SetGoalParams;
  RUN_ENV_SKILL: RunEnvSkillParams;
}

export interface ModelCommandPayloadMap {
  GET_SESSION: {
    session: SessionResourceSnapshot;
    title: string | null;
    /** #846 — what the host applied (its receipt file), when the host wrote one for this session. */
    host?: HostReceipt;
    /** #846 — the host has not handled this server's last UPDATE_SESSION yet: read again before trusting `host`. */
    hostPending?: boolean;
    /** #881 A — how long this answer waited for the host's ack (`waitForAckMs`); absent when it did not wait. */
    hostWaitedMs?: number;
  };
  UPDATE_SESSION: {
    session: SessionResourceSnapshot;
    appliedOperations: number;
    /**
     * Count of instruction operations that were actually committed.
     * Since instruction writes now require user y/n confirmation (see
     * `UPDATE_SESSION` description), this is always `0` on the model-command
     * layer. `pendingInstructionOperations` carries the count queued for
     * confirmation.
     */
    appliedInstructionOperations: number;
    /** Count of instruction operations queued for user y/n confirmation. */
    pendingInstructionOperations: number;
    /** True when the host must render a confirmation UI before committing. */
    confirmationRequired: boolean;
    request: SessionResourceUpdateRequest;
    title?: string;
    /** Host applies `title` only while the session has a stand-in title. */
    titleFillOnly?: true;
    /** #829 — the card TL;DR for the host to apply (its ⚠️ line keeps the card waiting for the user). */
    executiveSummary?: { tldr: string[] };
    /** #846 — names this write; the host echoes it in its receipt (`lastWrite.receiptId`) once it handled it. */
    receiptId?: string;
  };
  ASK_USER_QUESTION: {
    question: UserChoice | UserChoices;
    /**
     * Soft quality warnings from `checkAskUserQuestionQuality`.
     * Present only when at least one rule triggered; absent when the question
     * is high-quality. Never causes validation failure — purely advisory.
     */
    warnings?: string[];
  };
  CONTINUE_SESSION: {
    continuation: Continuation;
  };
  SAVE_CONTEXT_RESULT: {
    saveResult: SaveContextResultPayload;
  };
  SAVE_MEMORY: {
    ok: boolean;
    message: string;
  };
  GET_MEMORY: {
    memory: string[];
    user: string[];
    memoryChars: number;
    memoryLimit: number;
    userChars: number;
    userLimit: number;
  };
  MEMORY: {
    ok: boolean;
    message: string;
    /** page_get / page_upsert: the affected page id and rendered markdown. */
    id?: string;
    page?: string;
    /** episodic_get: raw day file content. */
    episodic?: string;
    /** search / index: matched/all page index entries. */
    entries?: Array<{ id: string; type: string; title: string; aliases: string[]; updated: string }>;
    /** Host invalidation signal for mutating ops (page_upsert / page_remove). */
    mutated?: { kind: 'memory'; user: string };
  };
  PROJECT_MEMORY: ProjectMemoryPayload;
  MANAGE_SKILL: {
    ok: boolean;
    message: string;
    skills?: Array<{ name: string; description: string }>;
    /**
     * Skill name echoed on the share/get happy path (so the caller knows which
     * skill the returned `content` belongs to).
     */
    name?: string;
    /**
     * Full SKILL.md content. Present on the share or get happy path; omitted on
     * not-found / invalid-name (and, for share only, over-limit). `share`
     * renders it as a fenced code block for cross-user install; `get` is a
     * self-read of the caller's own skill (no share cap — see MANAGE_SKILL
     * dispatcher for the difference).
     */
    content?: string;
    /**
     * Wire-level signal that the host should invalidate cached system prompts
     * for `user`. Present iff the dispatcher succeeded on a mutating action
     * (create/update/delete/rename) AND the storage call returned ok=true.
     * Absent for share/list and for failures, by design — see
     * `ManageSkillMutationSignal` for the field contract.
     */
    mutated?: ManageSkillMutationSignal;
  };
  RATE: {
    rating: number;
  };
  // Issue #1082 T2: pure echo — the host (stream-executor) verifies the
  // evidence against the actual user message and applies the side effect.
  SET_GOAL: {
    objective: string;
    userRequestEvidence: string;
  };
  // #1304: pure echo — the host routes `request` through SkillForceHandler after this call returns.
  RUN_ENV_SKILL: {
    /** Only the shape was checked here; the host decides (and the outcome comes back as a host turn). */
    status: 'submitted';
    skill: string;
    text: string;
    /** The message the host routes, as if the turn's user had typed it: `<skill> <text>`. */
    request: string;
    /** What happens next, for the model. */
    next: string;
  };
}

export interface ModelCommandError {
  code: 'INVALID_ARGS' | 'INVALID_COMMAND' | 'INVALID_OPERATION' | 'SEQUENCE_MISMATCH' | 'CONTEXT_ERROR';
  message: string;
  details?: unknown;
}

export type ModelCommandRunRequest = {
  [K in ModelCommandId]: {
    commandId: K;
    params: ModelCommandParamsMap[K];
  };
}[ModelCommandId];

export type ModelCommandRunSuccess = {
  [K in ModelCommandId]: {
    type: 'model_command_result';
    commandId: K;
    ok: true;
    payload: ModelCommandPayloadMap[K];
  };
}[ModelCommandId];

export interface ModelCommandRunErrorResponse {
  type: 'model_command_result';
  commandId: ModelCommandId | 'UNKNOWN';
  ok: false;
  error: ModelCommandError;
}

export type ModelCommandRunResponse = ModelCommandRunSuccess | ModelCommandRunErrorResponse;
