import type { ModelCommandError, ModelCommandId } from './types';

/**
 * Self-correcting failure help for the `run` model command.
 *
 * The model that drives this MCP only sees the JSON error returned by a failed
 * `run` call. A terse one-liner like "SAVE_MEMORY action must be 'add',
 * 'replace', or 'remove', got: undefined" tells it *what* was wrong but not the
 * full shape of a valid request — so it retries and fails again the same way
 * (observed in production: six back-to-back SAVE_MEMORY failures).
 *
 * The fix: on the FIRST failure, hand the model a complete, copy-pasteable
 * spec of the command — every action it accepts and at least one example per
 * action — embedded in `error.details.help`. One failure is enough to recover.
 *
 * This module is the single source of that spec. It is intentionally
 * dependency-free (types only) so both the validation layer (`validator.ts`)
 * and the runtime layer (`catalog.ts`) can attach the same help without a
 * circular import.
 */

/** One copy-pasteable example of a valid `params` object for `run`. */
export interface CommandHelpExample {
  /**
   * The `action` this example demonstrates, for commands that dispatch on an
   * `action` enum (SAVE_MEMORY, MANAGE_SKILL). Omitted for commands whose shape
   * is not action-keyed (UPDATE_SESSION, CONTINUE_SESSION, …).
   */
  action?: string;
  /** One-line description of what this example does. */
  title: string;
  /** A complete `params` object that would pass validation. */
  params: Record<string, unknown>;
}

/** Full self-contained help for one command. */
export interface CommandHelp {
  commandId: ModelCommandId;
  summary: string;
  /** The full action enum, present only for action-dispatch commands. */
  actions?: string[];
  /** At least one example per action (or per shape for non-action commands). */
  examples: CommandHelpExample[];
}

const SAVE_MEMORY_HELP: CommandHelp = {
  commandId: 'SAVE_MEMORY',
  summary:
    'Persist long-lived memory. target="memory" = agent notes (env facts, tool quirks, conventions); ' +
    'target="user" = user profile (preferences, style). add appends, replace edits an existing entry by ' +
    'substring match, remove deletes one. Do NOT save task progress or session outcomes.',
  actions: ['add', 'replace', 'remove'],
  examples: [
    {
      action: 'add',
      title: 'Append a new agent-memory entry',
      params: { action: 'add', target: 'memory', content: 'Repo builds with bun, not npm.' },
    },
    {
      action: 'replace',
      title: 'Replace an existing user-profile entry (old_text matches a substring)',
      params: {
        action: 'replace',
        target: 'user',
        old_text: 'prefers verbose explanations',
        content: 'prefers terse, conclusion-first answers',
      },
    },
    {
      action: 'remove',
      title: 'Remove an entry by substring match',
      params: { action: 'remove', target: 'memory', old_text: 'obsolete fact to drop' },
    },
  ],
};

const MEMORY_HELP: CommandHelp = {
  commandId: 'MEMORY',
  summary:
    'Hierarchical taxonomy memory (semantic pages + episodic). op selects the operation. ' +
    'page_upsert/page_get/page_remove take a locator, and the simplest one is `id` — the canonical page id ' +
    'listed in MEMORY INDEX (agent/foo, project/soma-work/1234, cron/daily), passed verbatim. Without an id, ' +
    'pass type + a field: type=agent|sites|concepts use slug; type=project uses project (+ optional issue); ' +
    'type=cron uses routine. page_upsert sets title/current/history. ' +
    'episodic_append stores a raw dated observation (content). search/index browse pages.',
  examples: [
    {
      title: 'Read a page listed in MEMORY INDEX (the id alone is enough)',
      params: { op: 'page_get', id: 'agent/build-system' },
    },
    {
      title: 'Create/update an agent page',
      params: {
        op: 'page_upsert',
        type: 'agent',
        slug: 'build-system',
        title: 'Build system',
        current: 'Repo builds with bun; run `bun run build`.',
        history: 'Confirmed bun build after npm failed.',
      },
    },
    {
      title: 'Create a project→issue page',
      params: { op: 'page_upsert', type: 'project', project: 'soma-work', issue: '1234', current: 'Spec: ...' },
    },
    { title: 'Append an episodic observation', params: { op: 'episodic_append', content: 'User prefers KRW tables.' } },
    { title: 'Read a page by explicit locator', params: { op: 'page_get', type: 'agent', slug: 'build-system' } },
    { title: 'Search pages', params: { op: 'search', query: 'build' } },
    { title: 'List all pages', params: { op: 'index' } },
  ],
};

const PROJECT_MEMORY_HELP: CommandHelp = {
  commandId: 'PROJECT_MEMORY',
  summary:
    'The memory of the project this task belongs to. op selects the operation: list, get (id), add (kind, title, ' +
    'body), update (id, rev, and title, body or kind), remove (id, rev), propose (target goal|instructions, text, ' +
    'reason). `rev` is the item’s revision as `get` told it.',
  examples: [
    { title: 'List every item', params: { op: 'list' } },
    { title: 'Read one item', params: { op: 'get', id: 'm-1a2b3c4d' } },
    {
      title: 'Save a decision with its reason',
      params: {
        op: 'add',
        kind: 'decision',
        title: 'Release from the main branch only',
        body: 'The release branch drifted twice; the owner chose main on 12 May.',
      },
    },
    {
      title: 'Save a fact (new tasks read its title and open the rest)',
      params: { op: 'add', kind: 'fact', title: 'The staging database is reset every Monday', body: 'At 04:00 UTC.' },
    },
    {
      title: 'Update an item you have read',
      params: { op: 'update', id: 'm-1a2b3c4d', rev: 7, title: 'Release from main, tagged by CI' },
    },
    { title: 'Remove an item you have read', params: { op: 'remove', id: 'm-1a2b3c4d', rev: 7, reason: 'outdated' } },
    {
      title: 'Propose an addition to the instructions (the owner answers it)',
      params: {
        op: 'propose',
        target: 'instructions',
        mode: 'append',
        text: 'Run the full test suite before every pull request.',
        reason: 'Two pull requests failed on tests that were not run.',
      },
    },
  ],
};

const MANAGE_SKILL_HELP: CommandHelp = {
  commandId: 'MANAGE_SKILL',
  summary:
    'Manage personal skills (SKILL.md files invoked via $user:skill-name). create/update need name + content; ' +
    'delete/share/rename/get need name (no content); rename also needs newName; list needs nothing.',
  actions: ['create', 'update', 'delete', 'list', 'share', 'rename', 'get'],
  examples: [
    {
      action: 'create',
      title: 'Create a new skill',
      params: {
        action: 'create',
        name: 'my-deploy',
        content: '---\nname: my-deploy\ndescription: Deploy helper\n---\n\nSteps...',
      },
    },
    {
      action: 'update',
      title: 'Overwrite an existing skill',
      params: {
        action: 'update',
        name: 'my-deploy',
        content: '---\nname: my-deploy\ndescription: Deploy helper v2\n---\n\nUpdated steps...',
      },
    },
    { action: 'delete', title: 'Delete a skill', params: { action: 'delete', name: 'my-deploy' } },
    { action: 'list', title: 'List all your skills', params: { action: 'list' } },
    {
      action: 'share',
      title: 'Return full SKILL.md for cross-user install',
      params: { action: 'share', name: 'my-deploy' },
    },
    {
      action: 'rename',
      title: 'Rename a skill (newName must differ, kebab-case)',
      params: { action: 'rename', name: 'my-deploy', newName: 'my-deploy-v2' },
    },
    {
      action: 'get',
      title: 'Read back your own skill content (self-fetch, no cap)',
      params: { action: 'get', name: 'my-deploy' },
    },
  ],
};

const UPDATE_SESSION_HELP: CommandHelp = {
  commandId: 'UPDATE_SESSION',
  summary:
    'Update session resources and/or title. Provide at least one of: operations (add/remove/set_active on ' +
    'issue/pr/doc), instructionOperations (user SSOT, y/n gated), title, or executiveSummary (the task ' +
    "card's TL;DR; a line starting with ⚠️ keeps the card waiting for the user). Issues and PRs also form the " +
    "session's issue tree (GET_SESSION `issueTree`): give `parent` on add (a node's URL or id; null = an unrelated " +
    'issue at the root; every PR has a parent issue or PR), `add_internal` for an issue only this session has, ' +
    '`move` to re-place a node.',
  examples: [
    {
      title: 'Link a PR and make it active',
      params: {
        operations: [{ action: 'add', resourceType: 'pr', link: { url: 'https://github.com/acme/repo/pull/1' } }],
      },
    },
    {
      title: 'Link a PR under the issue it works on (issue tree)',
      params: {
        operations: [
          {
            action: 'add',
            resourceType: 'pr',
            link: { url: 'https://github.com/acme/repo/pull/2' },
            parent: 'https://github.com/acme/repo/issues/1',
          },
        ],
      },
    },
    {
      title: 'An issue only this session has (no tracker), then a PR under it',
      params: { operations: [{ action: 'add_internal', resourceType: 'issue', title: '로그인 오류 조사' }] },
    },
    {
      title: 'Move a node: an unrelated issue to the root, a PR under another issue',
      params: {
        operations: [
          { action: 'move', resourceType: 'issue', node: 'https://github.com/acme/repo/issues/9', parent: null },
          { action: 'move', resourceType: 'pr', node: 'https://github.com/acme/repo/pull/2', parent: 'internal:2' },
        ],
      },
    },
    { title: 'Set the session title', params: { title: 'Fix model-command help' } },
    {
      title: 'Name a session that still has a temporary title (fill-only)',
      params: { title: '대시보드 제목 자동 갱신', titleFillOnly: true },
    },
    {
      title: 'Add a user instruction (queued for y/n confirmation)',
      params: { instructionOperations: [{ action: 'add', text: 'Always run tests before PR' }] },
    },
    {
      title: 'Put the Executive Summary TL;DR on the task card (⚠️ line = the card waits for the user)',
      params: {
        executiveSummary: {
          tldr: [
            'PR #12 opened: login error fixed, CI green.',
            '⚠️ **PR #12 not merged — merging needs a maintainer approval.**',
            'Next: approve and merge PR #12, then reply "merged".',
          ],
        },
      },
    },
  ],
};

const CONTINUE_SESSION_HELP: CommandHelp = {
  commandId: 'CONTINUE_SESSION',
  summary:
    'Return a typed continuation so the host continues or re-dispatches the workflow. prompt is required. ' +
    'forceWorkflow requires resetSession=true.',
  examples: [
    { title: 'Continue with a follow-up prompt', params: { prompt: 'Now run the full test suite' } },
    {
      title: 'Reset and re-dispatch into a workflow',
      params: {
        prompt: 'new https://github.com/acme/repo/pull/1',
        resetSession: true,
        forceWorkflow: 'pr-review',
        dispatchText: 'https://github.com/acme/repo/pull/1',
      },
    },
  ],
};

const SAVE_CONTEXT_RESULT_HELP: CommandHelp = {
  commandId: 'SAVE_CONTEXT_RESULT',
  summary:
    'Store the save-result payload during a renew continuation (only available while renewState is pending_save). ' +
    'Wrap the payload under `result`.',
  examples: [
    {
      title: 'Report a successful save',
      params: { result: { success: true, id: 'save_123', summary: 'Saved 3 files' } },
    },
  ],
};

const ASK_USER_QUESTION_HELP: CommandHelp = {
  commandId: 'ASK_USER_QUESTION',
  summary:
    'Ask the user (Slack thread form + dashboard card). params.payload.type must be "user_choice" or "user_choice_group". ' +
    'Every question takes 3–4 choices/options { label, ... }: choice 1 = the recommended action (recommendedChoiceId, ' +
    'defaults to it), choices 2–4 = alternatives. The host adds 직접 입력 (direct input) as the last option — never add one. ' +
    'When the decision belongs to an admin (an approval, a privileged step), add audience: "admins" to a user_choice: ' +
    "it also becomes a card on the dashboard's 관리자 승인 screen, where an admin answers it.",
  examples: [
    {
      action: 'user_choice',
      title: 'Single question',
      params: {
        payload: {
          type: 'user_choice',
          question: 'Choose next step',
          recommendedChoiceId: '1',
          choices: [
            { id: '1', label: 'Write implementation spec', description: 'Recommended — document API and tasks first' },
            { id: '2', label: 'Start implementation', description: 'Code immediately from current context' },
            { id: '3', label: 'Prototype first', description: 'Throwaway spike, then decide' },
          ],
        },
      },
    },
    {
      action: 'user_choice_group',
      title: 'Batched multiple questions',
      params: {
        payload: {
          type: 'user_choice_group',
          question: 'Choose implementation path',
          context: 'Need a decision before coding',
          choices: [
            {
              question: 'Which approach?',
              recommendedChoiceId: '1',
              options: [
                { id: '1', label: 'Option A (recommended)' },
                { id: '2', label: 'Option B' },
                { id: '3', label: 'Option C' },
              ],
            },
          ],
        },
      },
    },
  ],
};

// Issue #1082 T2: SET_GOAL self-correcting help.
const SET_GOAL_HELP: CommandHelp = {
  commandId: 'SET_GOAL',
  summary:
    'Set the session goal (set-only) — ONLY when the user explicitly asked for it in their CURRENT message. ' +
    'objective: 1..4000 Unicode code points (trimmed). userRequestEvidence: verbatim quote from the ' +
    "user's current message proving the explicit request — the host refuses when it is not an exact " +
    'substring of that message. The host evaluates goal completion and runs a capped auto-continuation ' +
    'loop; the model cannot mark the goal complete.',
  examples: [
    {
      title: 'Set a goal the user explicitly requested in their current message',
      params: {
        objective: 'ship the goal feature end to end',
        userRequestEvidence: 'goal로 설정해줘: ship the goal feature end to end',
      },
    },
  ],
};

const GET_SESSION_HELP: CommandHelp = {
  commandId: 'GET_SESSION',
  summary:
    'Read the session resources (issues/prs/docs + active + instructions + sequence) and the host receipt (`host`). ' +
    'Optional `waitForAckMs` (0–30000): after an UPDATE_SESSION, wait up to that long for the host to handle it — ' +
    'the host can apply a write ~20 s late. `hostPending: true` after the wait means it still has not.',
  examples: [
    { title: 'Plain read', params: {} },
    { title: 'Verify your last write: wait for the host to handle it', params: { waitForAckMs: 30_000 } },
  ],
};

// #1304: RUN_ENV_SKILL self-correcting help.
const RUN_ENV_SKILL_HELP: CommandHelp = {
  commandId: 'RUN_ENV_SKILL',
  summary:
    "Hand a task to an environment user's skill, as if the turn's user had typed `<skill> <text>` in this thread. " +
    "Only for an admin's turn — for anyone else the host refuses; ask that user to type it themselves. " +
    'skill: exactly one environment skill ref, `$<env>:<skill>` (the environment name without `env:`). ' +
    'text: optional instructions/arguments for that skill — no other `$skill` refs in it. ' +
    'The call answers `submitted`; the host decides after it and tells you in a host turn: rejected (why), waiting ' +
    "for an admin, or — once the environment user's turn ends — the link to its thread.",
  examples: [
    {
      title: 'Hand QA on dev2 to the environment user',
      params: { skill: '$acme-dev2:qa-dev2', text: 'QA the tickets deployed in 1.4.0..1.4.2' },
    },
    { title: 'Run the skill with no arguments', params: { skill: '$acme-dev2:deploy-dev2' } },
  ],
};

const COMMAND_HELP: Partial<Record<ModelCommandId, CommandHelp>> = {
  GET_SESSION: GET_SESSION_HELP,
  RUN_ENV_SKILL: RUN_ENV_SKILL_HELP,
  SAVE_MEMORY: SAVE_MEMORY_HELP,
  MEMORY: MEMORY_HELP,
  PROJECT_MEMORY: PROJECT_MEMORY_HELP,
  MANAGE_SKILL: MANAGE_SKILL_HELP,
  UPDATE_SESSION: UPDATE_SESSION_HELP,
  CONTINUE_SESSION: CONTINUE_SESSION_HELP,
  SAVE_CONTEXT_RESULT: SAVE_CONTEXT_RESULT_HELP,
  ASK_USER_QUESTION: ASK_USER_QUESTION_HELP,
  SET_GOAL: SET_GOAL_HELP,
  // GET_MEMORY / RATE take no params — nothing to guide.
};

/**
 * Full help for a command, or `undefined` for no-arg commands (
 * GET_MEMORY, RATE) and the synthetic 'UNKNOWN' id.
 */
export function getCommandHelp(commandId: ModelCommandId): CommandHelp | undefined {
  return COMMAND_HELP[commandId];
}

/**
 * Attach `details.help` to an INVALID_ARGS error so the model can self-correct
 * on the first failure. No-ops (returns the error unchanged) when:
 *   - the error is not INVALID_ARGS (e.g. CONTEXT_ERROR — not a schema problem
 *     the model can fix by reading the schema), or
 *   - the command has no help (no-arg command / UNKNOWN).
 *
 * Existing `error.message` and any existing `error.details` are preserved; help
 * is merged in under the `help` key (object-shaped details) or alongside the
 * original value (non-object details lifted to `details.info`).
 */
export function attachCommandHelp(commandId: ModelCommandId | 'UNKNOWN', error: ModelCommandError): ModelCommandError {
  if (error.code !== 'INVALID_ARGS') {
    return error;
  }
  if (commandId === 'UNKNOWN') {
    return error;
  }
  const help = getCommandHelp(commandId);
  if (!help) {
    return error;
  }
  let details: Record<string, unknown>;
  if (isRecord(error.details)) {
    details = { ...error.details, help };
  } else if (error.details !== undefined) {
    details = { info: error.details, help };
  } else {
    details = { help };
  }
  return { ...error, details };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
