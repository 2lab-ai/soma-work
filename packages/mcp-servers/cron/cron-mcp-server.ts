/**
 * Cron MCP Server — Exposes cron CRUD tools to the model.
 * Trace: docs/cron-scheduler/trace.md, Scenarios 2-3
 *
 * Pattern: mcp-servers/model-command/model-command-mcp-server.ts
 */

import * as path from 'node:path';
import { checkCronPromptValues, compileCronCondition } from '@soma/process-shared/cron/cron-condition.js';
import {
  CronStorage,
  describeCronPrecheck,
  isPersonId,
  isValidCronExpression,
  isValidCronName,
  outputChannelsOf,
} from '@soma/process-shared/cron/cron-storage.js';
import type { McpServerEnv, ToolDefinition, ToolResult } from '@soma/process-shared/mcp/base-mcp-server.js';
import { BaseMcpServer } from '@soma/process-shared/mcp/base-mcp-server.js';
import { McpServerLogger } from '@soma/process-shared/mcp/server-logger.js';

const logger = new McpServerLogger('CronMcpServer');

// --- Context parsing ---

interface CronContext {
  user: string;
  channel: string;
  threadTs?: string;
  /** Computed by the parent process (ADMIN_USERS) — cannot be forged by the model. */
  isAdmin?: boolean;
  /** The project the turn works in (the host's word): a job made in it works there too. */
  projectId?: string;
  /** The turn is a project's task (the host's word). Without a `projectId` its speaker was let into this one task alone. */
  projectTask?: boolean;
}

/**
 * Why a project's task may not write this job; undefined when it may. A job outside the project runs as its owner's
 * ordinary work, with their own memory and maybe outside the sandbox; one that somebody else added runs as them.
 */
function notItsOwnJob(context: CronContext, job: Pick<CronJob, 'owner' | 'projectId'>): string | undefined {
  if (!context.projectTask) return undefined;
  if (!context.projectId) {
    return "Error: This task belongs to a project, and the person you work for may not change its cron jobs. The project's owner can do it";
  }
  if (job.projectId === context.projectId && job.owner === context.user) return undefined;
  return 'Error: This task belongs to a project and changes only the cron jobs that the person you work for added to that project. Change this one from the dashboard or from a task outside the project';
}

/**
 * Why a project's task may not leave the job like this: it would post where the task is not. The bot is in channels that
 * the person is not, and only the project page asks whether they are.
 */
function postsElsewhere(context: CronContext, job: Pick<CronJob, 'channel' | 'target'>): string | undefined {
  if (!context.projectTask || (job.channel === context.channel && job.target !== 'dm')) return undefined;
  return 'Error: This task belongs to a project, and its cron jobs post in the channel it runs in. A job that posts somewhere else is made and changed on the project page';
}

function parseCronContext(raw?: string): CronContext {
  if (!raw) {
    logger.warn('SOMA_CRON_CONTEXT not set, using defaults');
    return { user: 'unknown', channel: 'unknown' };
  }
  try {
    return JSON.parse(raw) as CronContext;
  } catch {
    logger.warn('Failed to parse SOMA_CRON_CONTEXT');
    return { user: 'unknown', channel: 'unknown' };
  }
}

/** `condition` on cron_create and cron_update — the same words on both. */
const CONDITION_SCHEMA = {
  type: 'string',
  description:
    'Run only when this filter is true at a SCHEDULED fire (a manual run ignores it); false skips the fire and its history names the values read. Packet-filter style: > >= < <= == != (gt ge lt le eq ne), && || ! (and or not), in {1..5}, () + - * / %, MAX MIN ROUND FLOOR CEIL ABS. Values: claude.subscriptions (Claude capacity usable now, in max accounts\' worth — the dashboard\'s 계정분), claude.week, claude.total, claude.percent, claude.accounts, codex.* (same), kst.hour, kst.minute, kst.weekday (0=Sun), kst.day, kst.month, utc.* (same). Example: "claude.subscriptions > 5.0". Empty string removes it. The prompt can use the same values: ${ MAX(5, claude.subscriptions) } is written in at each fire.',
};

/** #1665 — `run_on` on cron_create and cron_update — the same words on both. */
const RUN_ON_SCHEMA = {
  type: 'string',
  enum: ['main', 'node'],
  description:
    "Where a fire that opens a NEW card runs it, when the host has remote nodes and you set your node as your default run location (`node default`). main (default): the main host, whatever your default run location says — for jobs that touch several repositories or main-host files (a node card's git token covers only its channel's repository). node: follow your default run location. A fire into a card that already exists runs where that card runs.",
};

/** `run_on` as the caller sent it → the stored value (`null` = main, the default), or why not. */
function parseRunOnArg(raw: unknown): { ok: true; runOn: 'node' | null } | { ok: false; errorText: string } {
  if (raw === 'main') return { ok: true, runOn: null };
  if (raw === 'node') return { ok: true, runOn: 'node' };
  return { ok: false, errorText: `Error: Invalid run_on '${String(raw)}'. Use 'main' or 'node'` };
}

// --- Tool handlers ---

type CronModelConfig = import('@soma/process-shared/cron/cron-storage.js').CronModelConfig;
type CronJobPatch = import('@soma/process-shared/cron/cron-storage.js').CronJobPatch;
type CronJob = import('@soma/process-shared/cron/cron-storage.js').CronJob;

interface ValidatedCreateInput {
  name: string;
  expression: string;
  prompt: string;
  targetChannel: string;
  threadTs: string | undefined;
  effectiveMode: 'default' | 'fastlane';
  effectiveTarget: 'channel' | 'thread' | 'dm';
}

type ValidationResult = { ok: true; parsed: ValidatedCreateInput } | { ok: false; errorText: string };

type ModelConfigResult = { ok: true; modelConfig: CronModelConfig | undefined } | { ok: false; errorText: string };

function validateRequiredArgs(args: Record<string, any>): string | null {
  const { name, expression, prompt } = args;
  if (!name || !expression || !prompt) {
    return 'Error: name, expression, and prompt are required';
  }
  if (!isValidCronName(name)) {
    return `Error: Invalid cron name '${name}'. Use alphanumeric, hyphens, underscores (1-64 chars)`;
  }
  if (!isValidCronExpression(expression)) {
    return `Error: Invalid cron expression '${expression}'. Use 5-field format: min hour dom mon dow`;
  }
  if (typeof prompt !== 'string' || prompt.length === 0 || prompt.length > 4000) {
    return 'Error: prompt must be a non-empty string (max 4000 chars)';
  }
  return promptValuesError(prompt);
}

/** A `${ … }` value in the prompt that would fail at every fire, refused now. */
function promptValuesError(prompt: string): string | null {
  const values = checkCronPromptValues(prompt);
  return values.ok ? null : `Error: invalid prompt value ${values.error}`;
}

/**
 * `condition` as the caller sent it → the stored text, null to drop it, or why not. An empty string drops it too.
 */
function parseConditionArg(raw: unknown): { ok: true; condition: string | null } | { ok: false; errorText: string } {
  if (raw === null || (typeof raw === 'string' && raw.trim() === '')) return { ok: true, condition: null };
  const compiled = compileCronCondition(raw);
  if (!compiled.ok) return { ok: false, errorText: `Error: invalid condition — ${compiled.error}` };
  return { ok: true, condition: compiled.condition.source };
}

function validateModeAndTarget(
  args: Record<string, any>,
):
  | { ok: true; effectiveMode: 'default' | 'fastlane'; effectiveTarget: 'channel' | 'thread' | 'dm' }
  | { ok: false; errorText: string } {
  const { threadTs, mode, target } = args;

  const effectiveMode = mode || 'default';
  if (effectiveMode !== 'default' && effectiveMode !== 'fastlane') {
    return { ok: false, errorText: `Error: Invalid mode '${mode}'. Use 'default' or 'fastlane'` };
  }

  const effectiveTarget = target || 'channel';
  if (!['channel', 'thread', 'dm'].includes(effectiveTarget)) {
    return { ok: false, errorText: `Error: Invalid target '${target}'. Use 'channel', 'thread', or 'dm'` };
  }
  if (effectiveTarget === 'thread' && !threadTs) {
    return { ok: false, errorText: 'Error: threadTs is required when target is "thread"' };
  }
  return { ok: true, effectiveMode, effectiveTarget };
}

/**
 * target=thread without threadTs. Models send it meaning "keep running this in
 * my thread" and retry it verbatim, but target=thread only posts the prompt
 * text (no model run). Say so, and name the call that does run it — with the
 * calling thread's ts when the job stays in the calling channel.
 */
function threadTargetHint(targetChannel: string, context: CronContext): string {
  const runIt =
    context.threadTs && targetChannel === context.channel
      ? `To run the prompt in this thread, omit target and pass threadTs: "${context.threadTs}".`
      : "To run the prompt in a thread, omit target and pass that thread's threadTs.";
  return `Error: threadTs is required when target is "thread". target "thread" only posts the prompt text into the thread; the model does not run it. ${runIt}`;
}

function validateCreateInput(args: Record<string, any>, context: CronContext): ValidationResult {
  const requiredErr = validateRequiredArgs(args);
  if (requiredErr) return { ok: false, errorText: requiredErr };

  const targetChannel = args.channel || context.channel;
  if (!targetChannel || (!targetChannel.startsWith('C') && !targetChannel.startsWith('D'))) {
    return { ok: false, errorText: `Error: Invalid channel '${targetChannel}'` };
  }

  if (args.target === 'thread' && !args.threadTs) {
    return { ok: false, errorText: threadTargetHint(targetChannel, context) };
  }

  const modeTarget = validateModeAndTarget(args);
  if (!modeTarget.ok) return { ok: false, errorText: modeTarget.errorText };

  return {
    ok: true,
    parsed: {
      name: args.name,
      expression: args.expression,
      prompt: args.prompt,
      targetChannel,
      threadTs: args.threadTs || undefined,
      effectiveMode: modeTarget.effectiveMode,
      effectiveTarget: modeTarget.effectiveTarget,
    },
  };
}

function buildModelConfig(args: Record<string, any>): ModelConfigResult {
  const { model_type, model_name } = args;
  const effectiveModelType = model_type || 'default';

  if (effectiveModelType === 'default') {
    return { ok: true, modelConfig: undefined };
  }
  if (effectiveModelType === 'opus' || effectiveModelType === 'fable') {
    // Floating alias — the scheduler resolves it to the latest generation at fire time.
    return { ok: true, modelConfig: { type: effectiveModelType } };
  }
  if (effectiveModelType === 'fast') {
    return { ok: true, modelConfig: { type: 'fast' } };
  }
  if (effectiveModelType === 'custom') {
    if (!model_name) {
      return { ok: false, errorText: 'Error: model_name is required when model_type is "custom"' };
    }
    return { ok: true, modelConfig: { type: 'custom', model: model_name } };
  }
  return {
    ok: false,
    errorText: `Error: Invalid model_type '${model_type}'. Use 'default', 'opus', 'fable', 'fast', or 'custom'`,
  };
}

function formatCreateSuccess(
  job: { name: string; id: string; expression: string; channel: string; prompt: string },
  effectiveMode: 'default' | 'fastlane',
  modelConfig: CronModelConfig | undefined,
  effectiveTarget: 'channel' | 'thread' | 'dm',
  runOn: 'node' | null = null,
): string {
  const modeStr = effectiveMode === 'fastlane' ? ' | mode: fastlane' : '';
  const modelStr = modelConfig
    ? ` | model: ${modelConfig.type}${modelConfig.model ? `(${modelConfig.model})` : ''}`
    : '';
  const targetStr = effectiveTarget !== 'channel' ? ` | target: ${effectiveTarget}` : '';
  const runOnStr = runOn === 'node' ? ' | run on: node (your default run location)' : '';
  return `Cron job '${job.name}' created.\nID: ${job.id}\nExpression: ${job.expression}\nChannel: ${job.channel}${modeStr}${modelStr}${targetStr}${runOnStr}\nPrompt: ${job.prompt}`;
}

export function handleCreate(
  args: Record<string, any>,
  context: CronContext,
  storage: CronStorage,
): { text: string; isError: boolean } {
  const validation = validateCreateInput(args, context);
  if (!validation.ok) {
    return { text: validation.errorText, isError: true };
  }
  const { name, expression, prompt, targetChannel, threadTs, effectiveMode, effectiveTarget } = validation.parsed;
  const no =
    notItsOwnJob(context, { owner: context.user, projectId: context.projectId }) ??
    postsElsewhere(context, { channel: targetChannel, target: effectiveTarget });
  if (no) return { text: no, isError: true };

  const modelResult = buildModelConfig(args);
  if (!modelResult.ok) {
    return { text: modelResult.errorText, isError: true };
  }
  const { modelConfig } = modelResult;

  let condition: string | null = null;
  if (args.condition !== undefined) {
    const parsed = parseConditionArg(args.condition);
    if (!parsed.ok) return { text: parsed.errorText, isError: true };
    condition = parsed.condition;
  }

  let runOn: 'node' | null = null;
  if (args.run_on !== undefined) {
    const parsed = parseRunOnArg(args.run_on);
    if (!parsed.ok) return { text: parsed.errorText, isError: true };
    runOn = parsed.runOn;
  }

  try {
    const job = storage.addJob({
      name,
      expression,
      prompt,
      owner: context.user,
      channel: targetChannel,
      threadTs: threadTs || null,
      mode: effectiveMode === 'default' ? undefined : effectiveMode,
      modelConfig,
      target: effectiveTarget === 'channel' ? undefined : effectiveTarget,
      ...(condition ? { condition } : {}),
      ...(runOn ? { runOn } : {}),
      ...(context.projectId ? { projectId: context.projectId } : {}),
    });
    const conditionLine = condition ? `\nCondition: ${condition}` : '';
    return {
      text: formatCreateSuccess(job, effectiveMode, modelConfig, effectiveTarget, runOn) + conditionLine,
      isError: false,
    };
  } catch (error: any) {
    if (error.message?.startsWith('DUPLICATE_NAME')) {
      return { text: `Error: Cron job '${name}' already exists for this user`, isError: true };
    }
    return { text: `Error creating cron job: ${error.message}`, isError: true };
  }
}

/**
 * Resolve which owner's job the call addresses. Non-admins are always scoped
 * to themselves; admins may pass `owner` to address another user's job.
 *
 * Ambiguity guard: an admin calling by name only (no `owner`) while another
 * user also has a job with the same name is rejected — the admin may believe
 * they are editing the job they just saw in the all-users list. Cross-owner
 * collisions must be disambiguated with the explicit `owner` parameter.
 */
function resolveTargetOwner(
  args: Record<string, any>,
  context: CronContext,
  name: string,
  storage: CronStorage,
): { ok: true; owner: string } | { ok: false; errorText: string } {
  const requested = args.owner;
  if (requested && requested !== context.user) {
    if (context.isAdmin !== true) {
      return { ok: false, errorText: 'Error: owner parameter requires admin privileges' };
    }
    return { ok: true, owner: requested };
  }
  if (!requested && context.isAdmin === true) {
    const otherOwners = storage
      .getAll()
      .filter((j) => j.name === name && j.owner !== context.user)
      .map((j) => j.owner);
    if (otherOwners.length > 0) {
      const hasOwn = storage.getJobsByOwner(context.user).some((j) => j.name === name);
      const candidates = hasOwn ? [context.user, ...otherOwners] : otherOwners;
      return {
        ok: false,
        errorText: `Error: Cron job '${name}' is ambiguous — jobs with this name exist under owner(s): ${candidates.join(', ')}. Pass the owner parameter to address one.`,
      };
    }
  }
  return { ok: true, owner: context.user };
}

export function handleDelete(
  args: Record<string, any>,
  context: CronContext,
  storage: CronStorage,
): { text: string; isError: boolean } {
  const { name } = args;
  if (!name) {
    return { text: 'Error: name is required', isError: true };
  }

  const ownerResult = resolveTargetOwner(args, context, name, storage);
  if (!ownerResult.ok) {
    return { text: ownerResult.errorText, isError: true };
  }

  const job = storage.getJobsByOwner(ownerResult.owner).find((j) => j.name === name);
  if (!job) {
    return { text: `Error: Cron job '${name}' not found`, isError: true };
  }
  const no = notItsOwnJob(context, job);
  if (no) return { text: no, isError: true };

  const removed = storage.removeJob(ownerResult.owner, name);
  if (!removed) {
    return { text: `Error: Cron job '${name}' not found`, isError: true };
  }

  const ownerNote = ownerResult.owner !== context.user ? ` (owner: ${ownerResult.owner})` : '';
  return { text: `Cron job '${name}' deleted${ownerNote}`, isError: false };
}

// --- cron_update ---

function buildUpdatePatch(
  args: Record<string, any>,
  job: CronJob,
): { ok: true; patch: CronJobPatch } | { ok: false; errorText: string } {
  const patch: CronJobPatch = {};

  if (args.expression !== undefined) {
    if (typeof args.expression !== 'string' || !isValidCronExpression(args.expression)) {
      return {
        ok: false,
        errorText: `Error: Invalid cron expression '${args.expression}'. Use 5-field format: min hour dom mon dow`,
      };
    }
    patch.expression = args.expression;
  }

  if (args.prompt !== undefined) {
    if (typeof args.prompt !== 'string' || args.prompt.length === 0 || args.prompt.length > 4000) {
      return { ok: false, errorText: 'Error: prompt must be a non-empty string (max 4000 chars)' };
    }
    const valuesError = promptValuesError(args.prompt);
    if (valuesError) return { ok: false, errorText: valuesError };
    patch.prompt = args.prompt;
  }

  if (args.condition !== undefined) {
    const parsed = parseConditionArg(args.condition);
    if (!parsed.ok) return { ok: false, errorText: parsed.errorText };
    patch.condition = parsed.condition;
  }

  if (args.run_on !== undefined) {
    const parsed = parseRunOnArg(args.run_on);
    if (!parsed.ok) return { ok: false, errorText: parsed.errorText };
    patch.runOn = parsed.runOn;
  }

  if (args.channel !== undefined) {
    if (typeof args.channel !== 'string' || (!args.channel.startsWith('C') && !args.channel.startsWith('D'))) {
      return { ok: false, errorText: `Error: Invalid channel '${args.channel}'` };
    }
    patch.channel = args.channel;
  }

  if (args.mode !== undefined) {
    if (args.mode !== 'default' && args.mode !== 'fastlane') {
      return { ok: false, errorText: `Error: Invalid mode '${args.mode}'. Use 'default' or 'fastlane'` };
    }
    patch.mode = args.mode === 'default' ? null : args.mode;
  }

  if (args.model_type !== undefined) {
    const modelResult = buildModelConfig(args);
    if (!modelResult.ok) {
      return { ok: false, errorText: modelResult.errorText };
    }
    // 'default' → clear override: fire-time model = creator's current default model.
    patch.modelConfig = modelResult.modelConfig ?? null;
  }

  if (args.threadTs !== undefined) {
    if (typeof args.threadTs !== 'string' || args.threadTs.length === 0) {
      return { ok: false, errorText: `Error: Invalid threadTs '${args.threadTs}'` };
    }
    patch.threadTs = args.threadTs;
  }
  if (args.clear_threadTs === true) {
    patch.threadTs = null;
  }

  if (args.target !== undefined) {
    if (!['channel', 'thread', 'dm'].includes(args.target)) {
      return { ok: false, errorText: `Error: Invalid target '${args.target}'. Use 'channel', 'thread', or 'dm'` };
    }
    if (args.target === 'channel') {
      // The prompt runs as a model turn. A channel job's anchor is the thread whose session runs it, so a
      // thread reply turned into a run keeps its thread; a DM job has no thread to keep. clear_threadTs
      // (above) drops the anchor explicitly — the job then runs in a thread of its own.
      patch.target = null;
      if (job.target === 'dm' && args.threadTs === undefined) patch.threadTs = null;
    } else if (args.target === 'dm') {
      patch.target = 'dm';
      patch.threadTs = null;
    } else {
      patch.target = 'thread';
    }
  }

  if (Object.keys(patch).length === 0) {
    return { ok: false, errorText: 'Error: nothing to update — provide at least one field to change' };
  }

  // Invariant: thread delivery always has a thread anchor.
  const finalTarget = patch.target !== undefined ? patch.target : job.target;
  const finalThreadTs = patch.threadTs !== undefined ? patch.threadTs : job.threadTs;
  if (finalTarget === 'thread' && !finalThreadTs) {
    return { ok: false, errorText: 'Error: threadTs is required when target is "thread"' };
  }

  return { ok: true, patch };
}

function describeModel(modelConfig: CronModelConfig | undefined): string {
  if (!modelConfig || modelConfig.type === 'default') return 'default(creator current model)';
  if (modelConfig.type === 'opus') return 'opus(latest)';
  if (modelConfig.type === 'fable') return 'fable(latest)';
  if (modelConfig.type === 'fast') return 'fast';
  return `custom(${modelConfig.model ?? '?'})`;
}

function describeTarget(job: CronJob): string {
  const target = job.target ?? 'channel';
  const where = job.threadTs ? `${target}(ts:${job.threadTs})` : target;
  // Its history says `success` for a prompt that was only posted: say here that nothing ran it.
  return target === 'channel' ? where : `${where} (posts the prompt text only, nothing runs it)`;
}

export function handleUpdate(
  args: Record<string, any>,
  context: CronContext,
  storage: CronStorage,
): { text: string; isError: boolean } {
  const { name } = args;
  if (!name) {
    return { text: 'Error: name is required', isError: true };
  }

  const ownerResult = resolveTargetOwner(args, context, name, storage);
  if (!ownerResult.ok) {
    return { text: ownerResult.errorText, isError: true };
  }

  const jobs = storage.getJobsByOwner(ownerResult.owner);
  const job = jobs.find((j) => j.name === name);
  if (!job) {
    return { text: `Error: Cron job '${name}' not found`, isError: true };
  }

  const patchResult = buildUpdatePatch(args, job);
  if (!patchResult.ok) {
    return { text: patchResult.errorText, isError: true };
  }
  const { channel = job.channel, target = job.target } = patchResult.patch;
  const no = notItsOwnJob(context, job) ?? postsElsewhere(context, { channel, target: target ?? undefined });
  if (no) return { text: no, isError: true };

  const updated = storage.updateJob(ownerResult.owner, name, patchResult.patch, context.user);
  if (!updated) {
    return { text: `Error: Cron job '${name}' not found`, isError: true };
  }

  const ownerNote = ownerResult.owner !== context.user ? ` (owner: ${ownerResult.owner})` : '';
  const ran = (job.target ?? 'channel') === 'channel' && (updated.target ?? 'channel') !== 'channel';
  const queuedNote = ran
    ? '\nFrom its next fire on: one that already waits for a busy session still runs the prompt.'
    : '';
  const modeLine = updated.mode === 'fastlane' ? '\nMode: fastlane' : '';
  return {
    text:
      `Cron job '${updated.name}' updated${ownerNote}.\n` +
      `Expression: ${updated.expression}\n` +
      `Channel: ${updated.channel}${modeLine}\n` +
      `Model: ${describeModel(updated.modelConfig)}\n` +
      `Target: ${describeTarget(updated)}${queuedNote}\n` +
      `Condition: ${updated.condition ?? '(none — always fires)'}\n` +
      `Run on: ${updated.runOn === 'node' ? 'node (your default run location)' : 'main'}\n` +
      `Prompt: ${updated.prompt.substring(0, 200)}`,
    isError: false,
  };
}

export function handleHistory(
  args: Record<string, any>,
  context: CronContext,
  storage: CronStorage,
): { text: string; isError: boolean } {
  const { name, limit } = args;
  const effectiveLimit = typeof limit === 'number' && limit > 0 ? limit : 10;

  const history = storage.getExecutionHistory(name || undefined, context.user, effectiveLimit);

  if (history.length === 0) {
    return { text: name ? `No execution history for '${name}'.` : 'No cron execution history.', isError: false };
  }

  const lines = history.map((r) => {
    const status = r.status === 'success' ? '✅' : r.status === 'failed' ? '❌' : r.status === 'skipped' ? '⏭️' : '⏳';
    const time = r.executedAt.slice(0, 19).replace('T', ' ');
    // A collapsed precheck row stands for this many consecutive fires; `time` is the newest.
    const repeatPart = r.repeats ? ` ×${r.repeats}` : '';
    const errPart = r.error ? ` | err: ${r.error.substring(0, 80)}` : '';
    // A condition skip says the values it read.
    const detailPart = r.detail ? ` | ${r.detail.substring(0, 160)}` : '';
    return `${status} ${time} | **${r.jobName}** | ${r.executionPath}${repeatPart}${errPart}${detailPart}`;
  });

  const header = name ? `Execution history for '${name}'` : 'Cron execution history';
  return { text: `${header} (${history.length}):\n${lines.join('\n')}`, isError: false };
}

export function handleList(context: CronContext, storage: CronStorage): { text: string; isError: boolean } {
  const isAdmin = context.isAdmin === true;
  const jobs = isAdmin ? storage.getAll() : storage.getJobsByOwner(context.user);

  if (jobs.length === 0) {
    return { text: 'No cron jobs registered.', isError: false };
  }

  const lines = jobs.map((j) => {
    const ownerStr = isAdmin ? ` | owner:<@${j.owner}>` : '';
    const modeStr = j.mode === 'fastlane' ? ' | ⚡fastlane' : '';
    // Model and output target are always rendered — defaults made explicit so
    // the current setting is visible without reading the schema docs.
    const modelStr = ` | model:${describeModel(j.modelConfig)}`;
    const targetStr = ` | target:${describeTarget(j)}`;
    // Who else may fire this job on demand. Hidden when empty so the common
    // listing is unchanged, shown otherwise — a grant nobody can see is a
    // grant nobody audits.
    const allowStr = j.runAllowlist?.length ? ` | run-allow:${j.runAllowlist.map((u) => `<@${u}>`).join(',')}` : '';
    // #1584 — set by its owner in Slack (`cron output`); no cron tool can change it.
    const outputs = outputChannelsOf(j.outputChannels);
    const outputStr = outputs
      ? ` | posts-to:${outputs.map((id) => (isPersonId(id) ? `${id}(DM)` : id)).join(',')} (owner-set, read-only)`
      : '';
    // Set only in the jobs file on the host; no cron tool can change it. Shown so a job that seldom fires explains itself.
    const precheck = describeCronPrecheck(j.precheck);
    const precheckStr = precheck ? ` | precheck:${precheck} (host-set, read-only)` : '';
    const conditionStr = j.condition ? ` | if:${j.condition}` : '';
    // #1665 — shown only when set: absent is main, the default.
    const runOnStr = j.runOn === 'node' ? ' | run-on:node' : '';
    // The last real fire. lastRunMinute is the dedup key, which a precheck skip also advances.
    const last = j.lastRunAt ? j.lastRunAt.slice(0, 16) : 'never';
    return `- **${j.name}**${ownerStr} | \`${j.expression}\` | ch:${j.channel}${modeStr}${modelStr}${targetStr}${outputStr}${allowStr}${precheckStr}${conditionStr}${runOnStr} | last: ${last}\n  prompt: ${j.prompt.substring(0, 100)}`;
  });

  const header = isAdmin
    ? `Registered cron jobs (${jobs.length}) — admin view, all users`
    : `Registered cron jobs (${jobs.length})`;
  return { text: `${header}:\n${lines.join('\n')}`, isError: false };
}

// --- Server ---

export class CronMcpServer extends BaseMcpServer {
  private readonly context: CronContext;
  private readonly storage: CronStorage;

  constructor(env: McpServerEnv) {
    super('cron', env);
    this.context = parseCronContext(this.env.SOMA_CRON_CONTEXT);
    // The host's data directory: the file CronScheduler reads.
    const dataDir = this.env.SOMA_DATA_DIR || path.join(process.cwd(), 'data');
    this.storage = new CronStorage(path.join(dataDir, 'cron-jobs.json'));
  }

  defineTools(): ToolDefinition[] {
    return [
      {
        name: 'cron_create',
        description:
          'Register a recurring cron job. When the cron fires, the prompt is injected as a user message into the target session. ' +
          'A job answers in its own thread. For one that must also read or post in another channel, tell its owner to type ' +
          '"cron output <name> <#channel>" (or <@person>: the bot\'s DM to them) in Slack (you cannot set it), and have the prompt post with mcp__slack-mcp__post_channel_message — never with a bot token.',
        inputSchema: {
          type: 'object',
          properties: {
            name: {
              type: 'string',
              description: 'Unique name for the cron job (alphanumeric, hyphens, underscores, 1-64 chars)',
            },
            expression: {
              type: 'string',
              description: '5-field cron expression: min hour dom mon dow. Example: "0 9 * * 1-5" (weekdays at 9am)',
            },
            prompt: { type: 'string', description: 'Message to inject when cron fires (max 4000 chars)' },
            channel: { type: 'string', description: 'Target Slack channel ID. Defaults to current channel.' },
            threadTs: {
              type: 'string',
              description:
                'Thread whose session runs the prompt (target=thread: the thread the prompt is posted in). If omitted, the prompt runs in the session an earlier fire of this job opened when that session is awake, otherwise in a new thread — never in another session of the channel.',
            },
            mode: {
              type: 'string',
              enum: ['default', 'fastlane'],
              description:
                "Execution mode. default: run in the job's own session (see threadTs), queued while a turn runs there — a session waiting on its user's answer runs the prompt at once and its question stays open. fastlane: always create new thread immediately.",
            },
            target: {
              type: 'string',
              enum: ['channel', 'thread', 'dm'],
              description:
                "Delivery target. channel (default): the prompt runs as a model turn — in threadTs's session when threadTs is given, else in the job's own thread. thread: posts the prompt TEXT as a reply in threadTs and nothing runs it (a reminder, not a task) — to have the model run the prompt and report in a thread, keep target channel and pass threadTs. dm: sends the prompt text to the owner as a DM; nothing runs it.",
            },
            condition: CONDITION_SCHEMA,
            run_on: RUN_ON_SCHEMA,
            model_type: {
              type: 'string',
              enum: ['default', 'opus', 'fable', 'fast', 'custom'],
              description:
                "Model selection. default: use the creator's current default model at fire time. opus / fable: the latest opus / fable (1M), resolved at fire time. fast: the sonnet tier of the creator's current default model, resolved at fire time (Claude → sonnet, Codex → terra, Grok → grok). custom: specify model_name.",
            },
            model_name: {
              type: 'string',
              description: 'Model identifier when model_type=custom (e.g. "claude-sonnet-4-20250514")',
            },
          },
          required: ['name', 'expression', 'prompt'],
        },
      },
      {
        name: 'cron_update',
        description:
          'Update fields of an existing cron job (partial update — omitted fields stay unchanged). ' +
          "Model: model_type 'default' clears the override so the job uses the creator's current default model at fire time; 'opus' / 'fable' use the latest opus / fable (1M) resolved at fire time; 'fast' uses the sonnet tier of the creator's current default model (Claude → sonnet, Codex → terra, Grok → grok), resolved at fire time; 'custom' requires model_name. " +
          "Output: target 'channel' runs the prompt as a model turn: with mode fastlane always in a thread of its own; with mode default in the session of the job's thread, or the one an earlier fire opened, while that is awake, else in a new message. A job that was 'thread' keeps its thread until clear_threadTs: true drops it. 'thread' (requires threadTs) and 'dm' (the job owner) only post the prompt TEXT there, and nothing runs it. " +
          "Admins may pass owner to update another user's job.",
        inputSchema: {
          type: 'object',
          properties: {
            name: { type: 'string', description: 'Name of the cron job to update' },
            owner: {
              type: 'string',
              description: "Job owner's Slack user ID. Admin only — required to update another user's job.",
            },
            expression: { type: 'string', description: 'New 5-field cron expression: min hour dom mon dow' },
            prompt: { type: 'string', description: 'New prompt (max 4000 chars)' },
            channel: { type: 'string', description: 'New target Slack channel ID' },
            threadTs: { type: 'string', description: 'New thread timestamp (for target=thread)' },
            clear_threadTs: { type: 'boolean', description: 'Clear the stored thread anchor' },
            mode: {
              type: 'string',
              enum: ['default', 'fastlane'],
              description: 'Execution mode. default clears the fastlane override.',
            },
            target: {
              type: 'string',
              enum: ['channel', 'thread', 'dm'],
              description:
                "Delivery target. channel: runs the prompt as a model turn: with mode fastlane always in a thread of its own; with mode default in the session of the job's thread, or the one an earlier fire opened, while that is awake, else in a new message. A job that was 'thread' keeps its thread until clear_threadTs: true drops it. thread (requires threadTs) and dm (the job owner): the prompt TEXT is posted there and nothing runs it — a reminder, not a task. For a result by DM keep channel; the owner types 'cron output <name> <@person>'.",
            },
            condition: CONDITION_SCHEMA,
            run_on: RUN_ON_SCHEMA,
            model_type: {
              type: 'string',
              enum: ['default', 'opus', 'fable', 'fast', 'custom'],
              description:
                "Model selection. default: use the creator's current default model at fire time. opus / fable: the latest opus / fable (1M), resolved at fire time. fast: the sonnet tier of the creator's current default model, resolved at fire time (Claude → sonnet, Codex → terra, Grok → grok). custom: specify model_name.",
            },
            model_name: {
              type: 'string',
              description: 'Model identifier when model_type=custom (e.g. "claude-sonnet-4-20250514")',
            },
          },
          required: ['name'],
        },
      },
      {
        name: 'cron_delete',
        description: "Delete a registered cron job by name. Admins may pass owner to delete another user's job.",
        inputSchema: {
          type: 'object',
          properties: {
            name: { type: 'string', description: 'Name of the cron job to delete' },
            owner: {
              type: 'string',
              description: "Job owner's Slack user ID. Admin only — required to delete another user's job.",
            },
          },
          required: ['name'],
        },
      },
      {
        name: 'cron_list',
        description:
          "List registered cron jobs with schedule, model, and output target. Non-admins see their own jobs; admins see all users' jobs with the owner shown.",
        inputSchema: {
          type: 'object',
          properties: {},
        },
      },
      {
        name: 'cron_history',
        description:
          'Show execution history for cron jobs. Shows when jobs ran, whether they succeeded or failed, and the execution path (idle inject, busy queue, new thread).',
        inputSchema: {
          type: 'object',
          properties: {
            name: { type: 'string', description: 'Filter by cron job name. Omit for all jobs.' },
            limit: { type: 'number', description: 'Max records to return (default: 10)' },
          },
        },
      },
    ];
  }

  async handleTool(name: string, args: Record<string, unknown>): Promise<ToolResult> {
    const { text, isError } = this.call(name, args ?? {});
    return { content: [{ type: 'text', text }], isError };
  }

  /** A tool answers its own errors; anything thrown is a protocol error, not a tool's answer. */
  protected override formatError(_toolName: string, error: unknown): never {
    throw error;
  }

  private call(name: string, args: Record<string, any>): { text: string; isError: boolean } {
    switch (name) {
      case 'cron_create':
        return handleCreate(args, this.context, this.storage);
      case 'cron_update':
        return handleUpdate(args, this.context, this.storage);
      case 'cron_delete':
        return handleDelete(args, this.context, this.storage);
      case 'cron_list':
        return handleList(this.context, this.storage);
      case 'cron_history':
        return handleHistory(args, this.context, this.storage);
      default:
        throw new Error(`Unknown tool: ${name}`);
    }
  }
}
