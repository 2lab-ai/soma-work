import { tr } from '@soma/common/i18n';
import * as path from 'path';
import {
  type CronJob,
  type CronJobPatch,
  CronStorage,
  isOutputId,
  isPersonId,
  isRunAllowed,
  isValidCronExpression,
  isValidCronName,
  MAX_OUTPUT_CHANNELS,
  outputChannelsOf,
} from 'somalib/cron/cron-storage';
import { isAdminUser } from '../../admin-utils';
import { getActiveCronScheduler } from '../../cron-scheduler';
import { DATA_DIR } from '../../env-paths';
import { Logger } from '../../logger';
import { waitsInProject } from '../../projects/crons';
import { userSettingsStore } from '../../user-settings-store';
import { buildCronCard, outputMentions } from '../cron-blocks';
import {
  type CronRunPermissionSlackApi,
  describeDelivery,
  requestCronRunPermission,
} from '../cron-run-permission-request';
import type { CommandContext, CommandHandler, CommandResult } from './types';

const logger = new Logger('CronCommand');

/**
 * CronCommandHandler — `cron` / `schedule` as a first-class user command.
 *
 * Why a command and not (only) a skill: plain text goes through the model
 * dispatch path where autogoal can promote it to a session goal before the
 * model ever sees it (observed live: typing `cron` produced
 * "Autogoal: 이 지시를 goal로 설정했습니다 — cron"). Commands are routed in
 * slack-handler BEFORE dispatch/autogoal, so `cron` here always lists jobs
 * and can never be swallowed as a goal.
 *
 * Forms (bare keyword lists; unknown tails fall through to the model so
 * natural sentences like "크론 잡 하나 만들어줘" still reach the LLM flow):
 * - `cron` | `schedule` | `크론` | `스케줄` | ...      → list (admin: all users + owner)
 * - `cron list`                                        → same as bare
 * - `cron model <name> <default|opus|fable|fast|모델|별칭> [<@owner>]`
 * - `cron target <name> <channel|dm|thread> [threadTs] [<@owner>]`
 * - `cron output <name> <#channel | @person> … | none` → where its turn may post beside its thread (#1584)
 * - `cron run <name> [<@owner>]`                       → fire now (see below)
 * - `cron allow|revoke <name> <@user> [<@owner>]`      → run allowlist
 * - `cron delete <name> [<@owner>]`
 * - `cron help`                                        → usage
 *
 * Admin scoping mirrors the cron MCP server: non-admins are locked to their
 * own jobs; admins address another user's job with an explicit owner mention;
 * admin name-only calls with a cross-owner name collision are rejected.
 *
 * `run` is the one exception to that lock, because firing someone's job is a
 * request, not a mutation: a non-owner may address any job by name, and is
 * gated by the job's `runAllowlist`. Not on it → the owner is DM'd a 3-button
 * prompt (`src/slack/cron-run-permission-blocks.ts`) and, on approval, the job
 * fires with the OWNER's identity. "항상 허용" persists the requester on the
 * job's allowlist so the next `cron run` fires immediately.
 */
export class CronCommandHandler implements CommandHandler {
  private static readonly BARE_FORMS = new Set([
    'cron',
    'crons',
    'schedule',
    'scheduler',
    '크론',
    '스케줄',
    '스케쥴',
    '스케줄러',
    '스케쥴러',
  ]);

  private static readonly SUBCOMMANDS = new Set([
    'list',
    'model',
    'target',
    'mode',
    'rename',
    'prompt',
    'channel',
    'output',
    'schedule',
    'expr',
    'run',
    'allow',
    'revoke',
    'delete',
    'remove',
    'help',
  ]);

  private readonly storagePath: string;
  /** Needed to DM a job owner a run-permission prompt; absent in unit tests. */
  private readonly slackApi?: CronRunPermissionSlackApi;

  constructor(storagePath?: string, deps?: { slackApi?: CronRunPermissionSlackApi }) {
    this.storagePath = storagePath ?? path.join(DATA_DIR, 'cron-jobs.json');
    this.slackApi = deps?.slackApi;
  }

  /** Fresh instance per call — CronStorage reads from disk on every op. */
  private storage(): CronStorage {
    return new CronStorage(this.storagePath);
  }

  canHandle(text: string): boolean {
    const tokens = text.trim().replace(/^\//, '').split(/\s+/);
    const head = tokens[0]?.toLowerCase() ?? '';
    if (!CronCommandHandler.BARE_FORMS.has(head)) return false;
    if (tokens.length === 1) return true;
    return CronCommandHandler.SUBCOMMANDS.has(tokens[1].toLowerCase());
  }

  async execute(ctx: CommandContext): Promise<CommandResult> {
    const tokens = ctx.text.trim().replace(/^\//, '').split(/\s+/);
    const sub = tokens[1]?.toLowerCase();

    if (!sub || sub === 'list') {
      await this.list(ctx);
    } else if (sub === 'help') {
      await ctx.say({ text: usageText(), thread_ts: ctx.threadTs });
    } else if (sub === 'model') {
      await this.changeModel(ctx, tokens.slice(2));
    } else if (sub === 'target') {
      await this.changeTarget(ctx, tokens.slice(2));
    } else if (sub === 'mode') {
      await this.changeMode(ctx, tokens.slice(2));
    } else if (sub === 'rename') {
      await this.renameJob(ctx, tokens.slice(2));
    } else if (sub === 'prompt') {
      await this.changePrompt(ctx, tokens.slice(2));
    } else if (sub === 'channel') {
      await this.changeChannel(ctx, tokens.slice(2));
    } else if (sub === 'output') {
      await this.changeOutputChannels(ctx, tokens.slice(2));
    } else if (sub === 'schedule' || sub === 'expr') {
      await this.changeSchedule(ctx, tokens.slice(2));
    } else if (sub === 'run') {
      await this.runNow(ctx, tokens.slice(2));
    } else if (sub === 'allow' || sub === 'revoke') {
      await this.changeRunAllowlist(ctx, tokens.slice(2), sub === 'allow');
    } else if (sub === 'delete' || sub === 'remove') {
      await this.deleteJob(ctx, tokens.slice(2));
    }
    return { handled: true };
  }

  // --- list ---

  private async list(ctx: CommandContext): Promise<void> {
    const admin = isAdminUser(ctx.user);
    const storage = this.storage();
    const jobs = admin ? storage.getAll() : storage.getJobsByOwner(ctx.user);

    // Interactive Block Kit card: per-job model/target dropdowns + delete
    // button (src/slack/cron-blocks.ts); mutations land in
    // src/slack/actions/cron-action-handler.ts. `text` stays as the plain
    // fallback for notifications/clients without Block Kit.
    const card = buildCronCard({ jobs, isAdmin: admin });
    await ctx.say({ text: card.text, blocks: card.blocks, thread_ts: ctx.threadTs });
  }

  // --- model ---

  private async changeModel(ctx: CommandContext, args: string[]): Promise<void> {
    const { name, rest, owner } = splitOwnerArg(args);
    const value = rest[0];
    if (!name || !value) {
      await ctx.say({
        text: `사용법: \`cron model <name> <default|opus|fable|fast|모델>\`\n${usageText()}`,
        thread_ts: ctx.threadTs,
      });
      return;
    }

    const resolved = this.resolveJob(ctx, name, owner);
    if ('error' in resolved) {
      await ctx.say({ text: resolved.error, thread_ts: ctx.threadTs });
      return;
    }

    let patch: CronJobPatch;
    let desc: string;
    const lower = value.toLowerCase();
    if (lower === 'default') {
      patch = { modelConfig: null };
      desc = 'default — 만든 사람의 현재 기본 모델을 실행 시점에 사용';
    } else if (lower === 'opus' || lower === 'fable') {
      // Bare `opus` / `fable` store the floating alias type — resolved to the
      // latest generation at fire time. Pinned spellings (`opus-5`,
      // `claude-opus-5-5[1m]`, …) fall through to a fixed custom id.
      patch = { modelConfig: { type: lower } };
      desc = `${lower} — 실행 시점의 최신 ${lower}(1M)`;
    } else if (lower === 'fast') {
      patch = { modelConfig: { type: 'fast' } };
      // The sonnet aux tier of the creator's default model, resolved at fire time.
      desc = 'fast — 실행 시점에 만든 사람 모델의 sonnet급 (sonnet·terra·grok)';
    } else {
      // Cache miss → forced llmux catalog re-fetch + one retry before erroring.
      // A REFUSED id (the retired gpt-5.5, a fake grok `[1m]`) skips the
      // refresh and keeps its reason — it is not a typo, so it gets the reason
      // and the id to use instead, not the "unknown model" hint.
      const resolution = await userSettingsStore.resolveModelInputDetailedWithRefresh(value);
      if (resolution.status === 'rejected') {
        await ctx.say({
          text: `❌ ${resolution.rejectedReason}\n*Use* \`${resolution.suggestedModel}\` instead.`,
          thread_ts: ctx.threadTs,
        });
        return;
      }
      if (resolution.status === 'unknown') {
        await ctx.say({
          text: `❌ 알 수 없는 모델: \`${value}\`\n\`default\` / \`opus\` / \`fable\` / \`fast\` / 모델 별칭(예: sonnet, haiku, gpt) 또는 canonical id를 쓰세요.`,
          thread_ts: ctx.threadTs,
        });
        return;
      }
      const modelId = resolution.modelId;
      patch = { modelConfig: { type: 'custom', model: modelId } };
      desc = `custom(${modelId})`;
    }

    const updated = this.storage().updateJob(resolved.owner, name, patch, editorOf(ctx));
    if (!updated) {
      await ctx.say({ text: `❌ 크론잡 \`${name}\` 을 찾을 수 없습니다.`, thread_ts: ctx.threadTs });
      return;
    }
    await ctx.say({
      text: `✅ *${updated.name}* 모델 변경 → ${desc}${ownerSuffix(ctx, resolved.owner)}`,
      thread_ts: ctx.threadTs,
    });
  }

  // --- target ---

  private async changeTarget(ctx: CommandContext, args: string[]): Promise<void> {
    const { name, rest, owner } = splitOwnerArg(args);
    const value = rest[0]?.toLowerCase();
    if (!name || !value || !['channel', 'thread', 'dm'].includes(value)) {
      await ctx.say({
        text: `사용법: \`cron target <name> <channel|dm|thread> [threadTs]\`\n${usageText()}`,
        thread_ts: ctx.threadTs,
      });
      return;
    }

    const resolved = this.resolveJob(ctx, name, owner);
    if ('error' in resolved) {
      await ctx.say({ text: resolved.error, thread_ts: ctx.threadTs });
      return;
    }

    let patch: CronJobPatch;
    let desc: string;
    if (value === 'channel') {
      // The prompt runs as a model turn. A thread reply turned into a run keeps its thread (the one it posted in)
      // and runs in that thread's session; a DM job has no thread to keep.
      const keep = resolved.job.target !== 'dm' ? resolved.job.threadTs : null;
      patch = keep ? { target: null } : { target: null, threadTs: null };
      desc = keep ? `channel — 스레드(ts:${keep}) 세션에서 실행` : 'channel — 채널에 새 메시지';
    } else if (value === 'dm') {
      patch = { target: 'dm', threadTs: null };
      desc = 'dm — 프롬프트 글만 오너에게 DM (모델은 실행하지 않음)';
    } else {
      // thread: explicit ts arg > existing job ts > the thread this command ran in
      const explicitTs = rest[1];
      const ts = explicitTs ?? resolved.job.threadTs ?? ctx.threadTs;
      if (!ts) {
        await ctx.say({ text: '❌ thread 대상에는 threadTs가 필요합니다.', thread_ts: ctx.threadTs });
        return;
      }
      patch = { target: 'thread', threadTs: ts };
      // Anchoring to the CURRENT thread must also repoint the job channel —
      // the scheduler replies via threadReplier(job.channel, job.threadTs),
      // so a ts from this channel with the old job.channel would miss.
      if (!explicitTs && !resolved.job.threadTs) {
        patch.channel = ctx.channel;
      }
      desc = tr`thread(ts:${ts}) — 프롬프트 글만 그 스레드에 답글 (모델은 실행하지 않음)`;
    }

    const updated = this.storage().updateJob(resolved.owner, name, patch, editorOf(ctx));
    if (!updated) {
      await ctx.say({ text: `❌ 크론잡 \`${name}\` 을 찾을 수 없습니다.`, thread_ts: ctx.threadTs });
      return;
    }
    await ctx.say({
      text: `✅ *${updated.name}* 출력 대상 변경 → ${desc}${ownerSuffix(ctx, resolved.owner)}`,
      thread_ts: ctx.threadTs,
    });
  }

  // --- mode / rename / prompt / channel / schedule / run ---

  private async changeMode(ctx: CommandContext, args: string[]): Promise<void> {
    const { name, rest, owner } = splitOwnerArg(args);
    const value = rest[0]?.toLowerCase();
    if (!name || !value || !['default', 'fastlane'].includes(value)) {
      await ctx.say({ text: '사용법: `cron mode <name> <default|fastlane>`', thread_ts: ctx.threadTs });
      return;
    }
    const resolved = this.resolveJob(ctx, name, owner);
    if ('error' in resolved) {
      await ctx.say({ text: resolved.error, thread_ts: ctx.threadTs });
      return;
    }
    const patch: CronJobPatch = { mode: value === 'default' ? null : 'fastlane' };
    const updated = this.storage().updateJob(resolved.owner, name, patch, editorOf(ctx));
    await ctx.say({
      text: updated
        ? `✅ *${name}* 실행 모드 → ${value === 'fastlane' ? '⚡fastlane (항상 새 스레드 즉시)' : 'default (대기열)'}${ownerSuffix(ctx, resolved.owner)}`
        : `❌ 크론잡 \`${name}\` 을 찾을 수 없습니다.`,
      thread_ts: ctx.threadTs,
    });
  }

  private async renameJob(ctx: CommandContext, args: string[]): Promise<void> {
    const { name, rest, owner } = splitOwnerArg(args);
    const newName = rest[0];
    if (!name || !newName || !isValidCronName(newName)) {
      await ctx.say({
        text: '사용법: `cron rename <name> <새이름>` (영문/숫자/하이픈/언더스코어 1-64자)',
        thread_ts: ctx.threadTs,
      });
      return;
    }
    const resolved = this.resolveJob(ctx, name, owner);
    if ('error' in resolved) {
      await ctx.say({ text: resolved.error, thread_ts: ctx.threadTs });
      return;
    }
    try {
      const updated = this.storage().updateJob(resolved.owner, name, { name: newName }, editorOf(ctx));
      await ctx.say({
        text: updated
          ? `✅ *${name}* → *${newName}* 이름 변경${ownerSuffix(ctx, resolved.owner)}`
          : `❌ 크론잡 \`${name}\` 을 찾을 수 없습니다.`,
        thread_ts: ctx.threadTs,
      });
    } catch (error: any) {
      if (error?.message?.startsWith('DUPLICATE_NAME')) {
        await ctx.say({ text: `❌ 이미 같은 이름의 잡이 있습니다: \`${newName}\``, thread_ts: ctx.threadTs });
        return;
      }
      throw error;
    }
  }

  private async changePrompt(ctx: CommandContext, args: string[]): Promise<void> {
    const { name, rest, owner } = splitOwnerArg(args);
    const prompt = rest.join(' ').trim();
    if (!name || !prompt || prompt.length > 4000) {
      await ctx.say({ text: '사용법: `cron prompt <name> <새 프롬프트…>` (1-4000자)', thread_ts: ctx.threadTs });
      return;
    }
    const resolved = this.resolveJob(ctx, name, owner);
    if ('error' in resolved) {
      await ctx.say({ text: resolved.error, thread_ts: ctx.threadTs });
      return;
    }
    const updated = this.storage().updateJob(resolved.owner, name, { prompt }, editorOf(ctx));
    await ctx.say({
      text: updated
        ? `✅ *${name}* 프롬프트 변경 → ${prompt.substring(0, 120)}${ownerSuffix(ctx, resolved.owner)}`
        : `❌ 크론잡 \`${name}\` 을 찾을 수 없습니다.`,
      thread_ts: ctx.threadTs,
    });
  }

  private async changeChannel(ctx: CommandContext, args: string[]): Promise<void> {
    const { name, rest, owner } = splitOwnerArg(args);
    const raw = rest[0] ?? '';
    const channel = channelIdOf(raw);
    if (!name || !channel || !/^[CDG]/.test(channel)) {
      await ctx.say({ text: '사용법: `cron channel <name> <#채널>` (또는 채널 ID)', thread_ts: ctx.threadTs });
      return;
    }
    const resolved = this.resolveJob(ctx, name, owner);
    if ('error' in resolved) {
      await ctx.say({ text: resolved.error, thread_ts: ctx.threadTs });
      return;
    }
    // Repointing the channel invalidates a thread anchor from the old channel
    // (scheduler posts threadReplier(job.channel, job.threadTs)) — clear it.
    const patch: CronJobPatch = { channel };
    let anchorNote = '';
    if (channel !== resolved.job.channel && (resolved.job.target === 'thread' || resolved.job.threadTs)) {
      patch.target = null;
      patch.threadTs = null;
      anchorNote = ' (이전 채널의 thread anchor 해제 → 채널 새 메시지)';
    }
    const updated = this.storage().updateJob(resolved.owner, name, patch, editorOf(ctx));
    await ctx.say({
      text: updated
        ? `✅ *${name}* 출력 채널 → <#${channel}>${anchorNote}${ownerSuffix(ctx, resolved.owner)}`
        : `❌ 크론잡 \`${name}\` 을 찾을 수 없습니다.`,
      thread_ts: ctx.threadTs,
    });
  }

  /**
   * `cron output <name> <#channel | @person> … | none` (#1584) — the whole list, each time; a person is their DM with
   * the bot. A person's word only: the model's cron tools cannot say it, so an instruction it read somewhere cannot
   * send a job's output elsewhere.
   */
  private async changeOutputChannels(ctx: CommandContext, args: string[]): Promise<void> {
    // It widens where a job may read and post: the words of a person the host knows, not of whoever holds the
    // dashboard's shared viewer token (such a send runs as the card's owner).
    if (ctx.unsigned) {
      await ctx.say({
        text: '❌ `cron output` 은 로그인한 사람의 말로만 바꿉니다. Slack에서 입력하거나 대시보드에 Slack으로 로그인해 주세요.',
        thread_ts: ctx.threadTs,
      });
      return;
    }
    // A person at the end is one who gets the output, not the job's owner as in the other commands: it is one's own job.
    const [name, ...rest] = args;
    // `none` may still name the owner after it, as the other commands do: it can mean nobody else.
    const toSelf = rest.length === 2 && parseUserRef(rest[1]) === ctx.user;
    const clear = (rest.length === 1 || toSelf) && ['none', '없음'].includes(rest[0].toLowerCase());
    const channels = clear ? [] : [...new Set(rest.map(outputIdOf))];
    if (!name || !channels.every(isOutputId) || (!clear && channels.length === 0)) {
      await ctx.say({
        text: '사용법: `cron output <name> <#채널 | @사람> …` (사람은 봇의 DM, `/z` 에서는 채널도 사람도 ID로) · 비우기: `cron output <name> none`',
        thread_ts: ctx.threadTs,
      });
      return;
    }
    if (channels.length > MAX_OUTPUT_CHANNELS) {
      await ctx.say({ text: `❌ 게시 채널은 ${MAX_OUTPUT_CHANNELS}개까지입니다.`, thread_ts: ctx.threadTs });
      return;
    }
    // One's own job, also when another has one of that name.
    // Its turns read and post as far as the job's owner sees: nobody else says where, an admin neither.
    const resolved = this.resolveJob(ctx, name, ctx.user);
    if ('error' in resolved) {
      await ctx.say({ text: resolved.error, thread_ts: ctx.threadTs });
      return;
    }
    const updated = this.storage().updateJob(
      resolved.owner,
      name,
      { outputChannels: clear ? null : channels },
      ctx.user,
    );
    // Its project's owner let in a job that posted elsewhere: it waits for their word again. They are asked before the
    // answer here, which may not reach anyone: the change is saved, and the same list again would be no change.
    const waits = updated !== null && waitsInProject(updated);
    const list = (job: CronJob) => JSON.stringify(outputChannelsOf(job.outputChannels) ?? []);
    if (waits && list(resolved.job) !== list(updated)) await askProjectOwner(updated);
    const now = clear
      ? '없음 (자기 스레드에만 씁니다)'
      : `${outputMentions(channels)} — 이 잡의 턴이 여기에 봇으로 게시할 수 있습니다 (채널은 읽기도, 사람의 DM은 자기 글만)`;
    await ctx.say({
      text: updated ? `✅ *${name}* 게시 채널 → ${now}` : `❌ 크론잡 \`${name}\` 을 찾을 수 없습니다.`,
      thread_ts: ctx.threadTs,
    });
    if (!waits) return;
    await ctx.say({
      text: '⚠️ 이 잡은 프로젝트를 만든 사람이 다시 허락할 때까지 실행하지 않습니다.',
      thread_ts: ctx.threadTs,
    });
  }

  private async changeSchedule(ctx: CommandContext, args: string[]): Promise<void> {
    const { name, rest, owner } = splitOwnerArg(args);
    const expression = rest.join(' ').trim();
    if (!name || !isValidCronExpression(expression)) {
      await ctx.say({
        text: '사용법: `cron schedule <name> <분 시 일 월 요일>` — 예: `cron schedule daily 0 9 * * 1-5` (UTC)',
        thread_ts: ctx.threadTs,
      });
      return;
    }
    const resolved = this.resolveJob(ctx, name, owner);
    if ('error' in resolved) {
      await ctx.say({ text: resolved.error, thread_ts: ctx.threadTs });
      return;
    }
    const updated = this.storage().updateJob(resolved.owner, name, { expression }, editorOf(ctx));
    await ctx.say({
      text: updated
        ? `✅ *${name}* 스케줄 → \`${expression}\` (UTC)${ownerSuffix(ctx, resolved.owner)}`
        : `❌ 크론잡 \`${name}\` 을 찾을 수 없습니다.`,
      thread_ts: ctx.threadTs,
    });
  }

  private async runNow(ctx: CommandContext, args: string[]): Promise<void> {
    const { name, owner } = splitOwnerArg(args);
    if (!name) {
      await ctx.say({ text: '사용법: `cron run <name>`', thread_ts: ctx.threadTs });
      return;
    }
    const resolved = this.resolveRunTarget(ctx, name, owner);
    if ('error' in resolved) {
      await ctx.say({ text: resolved.error, thread_ts: ctx.threadTs });
      return;
    }

    // Cross-user run without a grant: ask the owner instead of refusing.
    // A granted run still fires with the OWNER's identity (runJobNow(owner,…)).
    if (!isRunAllowed(resolved.job, ctx.user) && !isAdminUser(ctx.user)) {
      const { delivered } = await requestCronRunPermission({
        slackApi: this.slackApi,
        requesterId: ctx.user,
        ownerId: resolved.owner,
        jobId: resolved.job.id,
        jobName: name,
        channel: ctx.channel,
        threadTs: ctx.threadTs,
        postFallback: (msg) => ctx.say({ text: msg.text, blocks: msg.blocks, thread_ts: ctx.threadTs }),
      });
      await ctx.say({ text: describeDelivery(delivered, resolved.owner, name), thread_ts: ctx.threadTs });
      return;
    }

    const scheduler = getActiveCronScheduler();
    if (!scheduler) {
      await ctx.say({ text: '⚠️ 크론 스케줄러가 아직 기동되지 않았습니다.', thread_ts: ctx.threadTs });
      return;
    }
    const result = await scheduler.runJobNow(resolved.owner, name, { triggeredBy: ctx.user });
    await ctx.say({
      text: result.ok
        ? `▶ *${name}* 실행 트리거됨 — 실제 크론 경로로 발동${ownerSuffix(ctx, resolved.owner)}`
        : `⚠️ *${name}* 실행 실패: ${result.message}`,
      thread_ts: ctx.threadTs,
    });
  }

  // --- run allowlist (allow / revoke) ---

  /**
   * `cron allow <name> <@user> [<@owner>]` / `cron revoke …` — the owner-side
   * inverse of the grant prompt: grant up front without waiting to be asked,
   * and take a grant back. Owner/admin only (this IS the permission surface),
   * so it goes through {@link resolveJob}, not the run-specific addressing.
   */
  private async changeRunAllowlist(ctx: CommandContext, args: string[], grant: boolean): Promise<void> {
    const verb = grant ? 'allow' : 'revoke';
    const name = args[0];
    const targetUser = parseUserRef(args[1]);
    const owner = parseUserRef(args[2]);
    if (!name || !targetUser) {
      await ctx.say({
        text: `사용법: \`cron ${verb} <name> <@user>\` — 해당 유저의 \`cron run\` 실행 권한을 ${grant ? '부여' : '회수'}합니다.`,
        thread_ts: ctx.threadTs,
      });
      return;
    }

    const resolved = this.resolveJob(ctx, name, owner);
    if ('error' in resolved) {
      await ctx.say({ text: resolved.error, thread_ts: ctx.threadTs });
      return;
    }

    // allowRun/revokeRun re-read immediately before writing, so a concurrent
    // writer loses at most this one entry — never a whole stale list.
    const storage = this.storage();
    const updated = grant
      ? storage.allowRun(resolved.owner, name, targetUser)
      : storage.revokeRun(resolved.owner, name, targetUser);
    if (!updated) {
      await ctx.say({ text: `❌ 크론잡 \`${name}\` 을 찾을 수 없습니다.`, thread_ts: ctx.threadTs });
      return;
    }
    await ctx.say({
      text: grant
        ? `✅ <@${targetUser}>님에게 *${name}* 즉시 실행을 허용했습니다 — 실행은 오너 권한으로 발동합니다.${ownerSuffix(ctx, resolved.owner)}`
        : `🚫 <@${targetUser}>님의 *${name}* 즉시 실행 권한을 회수했습니다.${ownerSuffix(ctx, resolved.owner)}`,
      thread_ts: ctx.threadTs,
    });
  }

  // --- delete ---

  private async deleteJob(ctx: CommandContext, args: string[]): Promise<void> {
    const { name, owner } = splitOwnerArg(args);
    if (!name) {
      await ctx.say({ text: `사용법: \`cron delete <name>\``, thread_ts: ctx.threadTs });
      return;
    }

    const resolved = this.resolveJob(ctx, name, owner);
    if ('error' in resolved) {
      await ctx.say({ text: resolved.error, thread_ts: ctx.threadTs });
      return;
    }

    const removed = this.storage().removeJob(resolved.owner, name);
    if (!removed) {
      await ctx.say({ text: `❌ 크론잡 \`${name}\` 이 없습니다.`, thread_ts: ctx.threadTs });
      return;
    }
    await ctx.say({ text: `🗑️ *${name}* 삭제됨${ownerSuffix(ctx, resolved.owner)}`, thread_ts: ctx.threadTs });
  }

  /**
   * Address a job for `cron run` — the ONLY subcommand a non-owner may target.
   * Mutations stay owner/admin-scoped via {@link resolveJob}; running is gated
   * afterwards by the job's allowlist (grant flow), not by addressing. Resolves
   * to the job itself so the caller can consult `isRunAllowed`.
   *
   * Addressing is identical for admins and everyone else — only the gate that
   * follows differs — so a name that exists for exactly one owner resolves, and
   * a name shared by several owners demands an explicit `<@owner>`.
   */
  private resolveRunTarget(
    ctx: CommandContext,
    name: string,
    requestedOwner: string | undefined,
  ): { owner: string; job: CronJob } | { error: string } {
    const storage = this.storage();

    // Own job (or an explicit self-mention) — no cross-user question at all.
    if (!requestedOwner || requestedOwner === ctx.user) {
      const own = storage.getJobsByOwner(ctx.user).find((j) => j.name === name);
      if (own) return { owner: ctx.user, job: own };
    }

    if (requestedOwner) {
      const job = storage.getJobsByOwner(requestedOwner).find((j) => j.name === name);
      if (!job) return { error: `❌ <@${requestedOwner}> 의 크론잡 \`${name}\` 을 찾을 수 없습니다.` };
      return { owner: requestedOwner, job };
    }

    const candidates = storage.getAll().filter((j) => j.name === name);
    if (candidates.length === 0) {
      return { error: `❌ 크론잡 \`${name}\` 을 찾을 수 없습니다. \`cron\` 으로 목록을 확인하세요.` };
    }
    if (candidates.length > 1) {
      // Deliberately does NOT list the owners: to a non-owner that would be a
      // free directory of who runs what. The asker knows whose job they want.
      return {
        error: `❌ \`${name}\` 이름의 잡이 여러 유저에게 있습니다. 실행할 오너를 지정하세요: \`cron run ${name} <@owner>\``,
      };
    }
    return { owner: candidates[0].owner, job: candidates[0] };
  }

  // --- shared job addressing (mirrors cron MCP server's resolveTargetOwner) ---

  private resolveJob(
    ctx: CommandContext,
    name: string,
    requestedOwner: string | undefined,
  ): { owner: string; job: CronJob } | { error: string } {
    const admin = isAdminUser(ctx.user);
    const storage = this.storage();

    if (requestedOwner && requestedOwner !== ctx.user) {
      if (!admin) {
        return { error: '❌ 다른 유저의 크론잡 수정은 admin만 가능합니다.' };
      }
      const job = storage.getJobsByOwner(requestedOwner).find((j) => j.name === name);
      if (!job) return { error: `❌ <@${requestedOwner}> 의 크론잡 \`${name}\` 을 찾을 수 없습니다.` };
      return { owner: requestedOwner, job };
    }

    // Ambiguity guard applies only when NO owner was requested — an explicit
    // self-mention (`... <@me>`) is already a disambiguation, same contract as
    // the cron MCP server's resolveTargetOwner.
    if (admin && !requestedOwner) {
      const others = storage.getAll().filter((j) => j.name === name && j.owner !== ctx.user);
      if (others.length > 0) {
        const own = storage.getJobsByOwner(ctx.user).some((j) => j.name === name);
        const candidates = [...(own ? [ctx.user] : []), ...others.map((j) => j.owner)];
        return {
          error: `❌ \`${name}\` 이름의 잡이 여러 유저에게 있습니다: ${candidates.map((o) => `<@${o}>`).join(', ')}\n뒤에 오너를 지정하세요: \`cron model ${name} <값> <@owner>\``,
        };
      }
    }

    const job = storage.getJobsByOwner(ctx.user).find((j) => j.name === name);
    if (!job) return { error: `❌ 크론잡 \`${name}\` 을 찾을 수 없습니다. \`cron\` 으로 목록을 확인하세요.` };
    return { owner: ctx.user, job };
  }
}

// --- helpers ---

/** Ask the owner of the job's project to let it in again. The project page shows it too, when this fails. */
async function askProjectOwner(job: CronJob): Promise<void> {
  try {
    // Loaded here: it brings the dashboard with it.
    (await import('../../conversation/project-crons')).askAboutCron(job);
  } catch (error) {
    logger.warn('The owner of a project was not asked about a cron job that waits', { name: job.name, error });
  }
}

/** Whose words a change to a job has: nobody's for a send nobody signed, though it runs as the card's owner. */
const editorOf = (ctx: CommandContext): string | undefined => (ctx.unsigned ? undefined : ctx.user);

function ownerSuffix(ctx: CommandContext, owner: string): string {
  return owner !== ctx.user ? ` (owner: <@${owner}>)` : '';
}

/** `<#C123|name>` / `<#C123>` as the id; anything else as it is (a bare C…/G…/D… id — G = private channel). */
function channelIdOf(token: string): string {
  return token.match(/^<#([CDG][A-Z0-9_]+)(\|[^>]*)?>$/)?.[1] ?? token;
}

/**
 * Where `cron output` may send: a channel, or a person by mention, or by an id as long as Slack's and with a digit in
 * it (a word in capitals would replace a list that works; an id without one is given as a mention).
 */
function outputIdOf(token: string): string | undefined {
  const bare = /^(?=.*\d)[UW][A-Z0-9]{8,}$/;
  const person = token.match(/^<@([UW][A-Z0-9_]+)(\|[^>]*)?>$/)?.[1] ?? token.match(bare)?.[0];
  const id = person ?? channelIdOf(token);
  return isOutputId(id) && (person || !isPersonId(id)) ? id : undefined;
}

/** Parse `<@U123>` / `<@U123|name>` / bare `U123...` as a user id. */
function parseUserRef(token: string | undefined): string | undefined {
  if (!token) return undefined;
  const mention = token.match(/^<@([A-Z0-9_]+)(\|[^>]*)?>$/);
  if (mention) return mention[1];
  return /^U[A-Z0-9_]{4,}$/.test(token) ? token : undefined;
}

/** Parse trailing `<@U123>` / `<@U123|name>` / bare `U123...` as the owner argument. */
function splitOwnerArg(args: string[]): { name?: string; rest: string[]; owner?: string } {
  const rest = [...args];
  const owner = parseUserRef(rest[rest.length - 1]);
  if (owner) rest.pop();
  const [name, ...remainder] = rest;
  return { name, rest: remainder, owner };
}

function usageText(): string {
  return [
    '수정 명령 (카드 버튼/드롭다운 또는 텍스트):',
    '• `cron model <name> <default|opus|fable|fast|모델>` — 모델 (default = 만든 사람의 현재 모델, opus/fable = 실행 시점 최신)',
    '• `cron target <name> <channel|dm|thread>` — 출력 대상 (`dm` · `thread` 는 프롬프트 글만 보내고 실행하지 않음)',
    '• `cron mode <name> <default|fastlane>` — 실행 모드',
    '• `cron channel <name> <#채널>` · `cron schedule <name> <5-field cron>` · `cron prompt <name> <텍스트>` · `cron rename <name> <새이름>`',
    '• `cron output <name> <#채널 | @사람> …` — 자기 스레드 말고 리포트를 올릴 채널, 또는 봇이 DM으로 보낼 사람 (비우기: `none`)',
    '• `cron run <name>` — 지금 즉시 실행 (실제 크론 경로)',
    '• `cron allow <name> <@user>` / `cron revoke <name> <@user>` — 다른 유저의 즉시 실행 허용/회수',
    '• `cron delete <name>` — 삭제',
    '_다른 유저의 잡에 `cron run` 을 치면 오너에게 DM으로 승인 요청이 갑니다. 승인되면 오너 권한으로 실행되고, "항상 허용" 시 다음부터는 바로 실행됩니다._',
    '_admin은 명령 끝에 `<@owner>` 를 붙여 다른 유저 잡을 수정합니다 (`cron output` 은 자기 잡만 — 거기서 사람은 받는 사람입니다)._',
  ].join('\n');
}
