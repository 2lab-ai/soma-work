import { isAdminUser } from '../../admin-utils';
import { envSkillExists, envSkillRegistry } from '../../env-skill-registry';
import { environmentLabel, environmentOfSkill, loadEnvironments } from '../../env-users';
import { Logger } from '../../logger';
import type { McpManager } from '../../mcp-manager';
import { getPermissionRequest, markRequestHandled, type PermissionRequest } from '../../skill-permission-request-store';
import {
  addThreadGrant,
  ENV_SKILL_GRANT_OWNER,
  grantAllSkills,
  grantEnvironment,
  grantSkill,
} from '../../user-skill-grants-store';
import {
  describeRequestPlace,
  VALUE_KIND_ENV_SKILL_ALL,
  VALUE_KIND_ENV_SKILL_ALWAYS,
  VALUE_KIND_ENV_SKILL_DENY,
  VALUE_KIND_ENV_SKILL_ENV,
  VALUE_KIND_ENV_SKILL_ONCE,
} from '../env-skill-permission-blocks';
import type { SlackApiHelper } from '../slack-api-helper';
import type { MessageHandler, RespondFn, SayFn } from './types';

interface EnvSkillPermissionContext {
  slackApi: SlackApiHelper;
  messageHandler: MessageHandler;
  /** Resolves the environment plugins (`plugin.envPlugins`) to check the skill still exists. */
  mcpManager?: Pick<McpManager, 'getPluginManager'>;
}

type EnvPermKind =
  | typeof VALUE_KIND_ENV_SKILL_ONCE
  | typeof VALUE_KIND_ENV_SKILL_ALWAYS
  | typeof VALUE_KIND_ENV_SKILL_ALL
  | typeof VALUE_KIND_ENV_SKILL_ENV
  | typeof VALUE_KIND_ENV_SKILL_DENY;

const KNOWN_KINDS: ReadonlySet<string> = new Set([
  VALUE_KIND_ENV_SKILL_ONCE,
  VALUE_KIND_ENV_SKILL_ALWAYS,
  VALUE_KIND_ENV_SKILL_ALL,
  VALUE_KIND_ENV_SKILL_ENV,
  VALUE_KIND_ENV_SKILL_DENY,
]);

/**
 * Handles the buttons of the environment-skill permission prompt the admins receive (env-access WU4, #1212):
 *   - ✅ 수락 (이 스레드)          → thread grant, then send the requester's turn again
 *   - ❌ 거절                     → no grant; the requester is told
 *   - 📋 이 스킬 항상              → persist a per-skill grant, then send the turn again
 *   - 🌐 <환경> 전체 항상          → persist a grant of the skill's environment (every skill and server-tools
 *                                   tool of it), then send the turn again
 *   - 🌐 모든 환경 스킬 항상 허용   → (prompts sent before WU4 only) persist an all-environment-skills grant
 *
 * Admin-bound: any admin (ADMIN_USERS) may answer, nobody else. The button carries only a
 * `requestId`; the request is read server-side, so a forged or replayed payload cannot fabricate
 * a grant, and the read and `markRequestHandled` stay in one synchronous span so a second click —
 * the same admin twice, or two admins — finds it handled. The cross-user skill prompt
 * (`SkillPermissionActionHandler`) is the pattern: the owner there is the admins here.
 */
/** The outcome of one environment-skill decision (shared by the Slack buttons and the dashboard). */
export type EnvSkillDecisionResult =
  | {
      ok: true;
      outcome: 'approved' | 'denied';
      /** The prompt rewrites, the requester's notice and the re-sent turn — running after the decision. */
      effects: Promise<void>;
    }
  | { ok: false; reason: 'not_found' | 'not_admin' | 'already_answered'; message: string };

export function isEnvPermKind(value: unknown): value is EnvPermKind {
  return typeof value === 'string' && KNOWN_KINDS.has(value);
}

export class EnvSkillPermissionActionHandler {
  private logger = new Logger('EnvSkillPermissionActionHandler');

  constructor(private ctx: EnvSkillPermissionContext) {}

  async handleAction(body: any, respond: RespondFn): Promise<void> {
    try {
      const rawValue: unknown = body?.actions?.[0]?.value;
      if (typeof rawValue !== 'string') {
        this.logger.warn('env_skill_perm: missing action value');
        return;
      }
      let parsed: { kind?: unknown; requestId?: unknown };
      try {
        parsed = JSON.parse(rawValue);
      } catch {
        this.logger.warn('env_skill_perm: malformed value JSON');
        return;
      }
      const kind = isEnvPermKind(parsed.kind) ? parsed.kind : null;
      const requestId = typeof parsed.requestId === 'string' ? parsed.requestId : '';
      if (!kind || !requestId) {
        this.logger.warn('env_skill_perm: invalid kind/requestId', { kind, requestId });
        return;
      }
      const result = this.decide(requestId, kind, body?.user?.id, 'slack', respond);
      if (!result.ok) {
        await this.ephemeral(respond, result.message);
        return;
      }
      await result.effects;
    } catch (error) {
      this.logger.error('env_skill_perm: unexpected error', error);
      try {
        await this.ephemeral(respond, '⚠️ 환경 스킬 권한 처리 중 오류가 발생했습니다.');
      } catch {
        /* best effort */
      }
    }
  }

  /**
   * Take one decision on a request — the Slack buttons (`via: 'slack'`, with the
   * click's `respond`) and the dashboard (`via: 'dashboard'`) both come here.
   *
   * Admin-bound, read server-side by id, handled once: the read and
   * `markRequestHandled` stay in this one synchronous span, so a second answer —
   * the same admin twice, two admins, or Slack and the dashboard — finds it
   * handled. The returned `effects` close every admin's prompt, tell the
   * requester and (on a grant) send their turn again.
   */
  decide(
    requestId: string,
    kind: EnvPermKind,
    actorId: string | undefined,
    via: 'slack' | 'dashboard',
    respond?: RespondFn,
  ): EnvSkillDecisionResult {
    const req = getPermissionRequest(requestId);
    if (!req || req.ownerId !== ENV_SKILL_GRANT_OWNER) {
      return {
        ok: false,
        reason: 'not_found',
        message: '⚠️ 만료되었거나 더 이상 유효하지 않은 환경 스킬 권한 요청입니다.',
      };
    }
    if (!actorId || !isAdminUser(actorId)) {
      return { ok: false, reason: 'not_admin', message: '⚠️ 환경 스킬 권한 요청은 어드민만 처리할 수 있습니다.' };
    }
    // NOTE: the read above and markRequestHandled below must stay in one synchronous span — an
    // `await` inserted between them reopens the double-click double-grant this guard closes.
    if (req.handled) {
      return { ok: false, reason: 'already_answered', message: '⚠️ 이미 처리된 환경 스킬 권한 요청입니다.' };
    }
    const where = via === 'dashboard' ? ' (대시보드에서 응답)' : '';
    const handled = (outcome: 'approved' | 'denied') =>
      markRequestHandled(requestId, { by: actorId, choiceId: kind, outcome, via, at: Date.now() });

    if (kind === VALUE_KIND_ENV_SKILL_DENY) {
      handled('denied');
      const label = `🚫 <@${actorId}>님이 <@${req.requesterId}>님의 환경 스킬 \`${req.skillName}\` 실행 요청을 거부했습니다.${where}`;
      this.logger.info('env_skill_perm: denied', { requestId, admin: actorId, requesterId: req.requesterId, via });
      return {
        ok: true,
        outcome: 'denied',
        effects: (async () => {
          await this.closePrompts(req, label, respond);
          await this.notifyRequester(
            req,
            `🚫 <@${req.requesterId}> — 환경 스킬 \`${req.skillName}\` 실행 요청이 거부되었습니다.`,
          );
        })(),
      };
    }

    const registry = envSkillRegistry(this.ctx.mcpManager?.getPluginManager());
    if (!envSkillExists(req.skillName, registry)) {
      handled('denied');
      return {
        ok: true,
        outcome: 'denied',
        effects: this.closePrompts(req, `❌ 환경 스킬 \`${req.skillName}\` 이 더 이상 이 호스트에 없습니다.`, respond),
      };
    }

    // The environment is read again now: a config change since the prompt must not grant a stale one.
    const environment =
      kind === VALUE_KIND_ENV_SKILL_ENV ? environmentOfSkill(req.skillName, loadEnvironments()) : null;
    if (kind === VALUE_KIND_ENV_SKILL_ENV && !environment) {
      return {
        ok: false,
        reason: 'not_found',
        message: `⚠️ \`${req.skillName}\` 은 지금 어느 환경에도 속하지 않습니다. 다른 답을 골라 주세요.`,
      };
    }
    // The card offered one environment: a config change since must not turn that answer into another's grant.
    if (kind === VALUE_KIND_ENV_SKILL_ENV && environment && req.environment !== environment.id) {
      const asked = req.environment ? environmentLabel(req.environment) : '(없음)';
      return {
        ok: false,
        reason: 'not_found',
        message: `⚠️ 이 카드는 환경 \`${asked}\` 기준인데 \`${req.skillName}\` 은 지금 \`${environmentLabel(environment.id)}\` 에 속합니다. 다른 답을 골라 주세요.`,
      };
    }

    let grantLabel: string;
    switch (kind) {
      case VALUE_KIND_ENV_SKILL_ENV: {
        const env = environment as NonNullable<typeof environment>;
        grantEnvironment(env.id, req.requesterId);
        grantLabel = `<@${req.requesterId}>님에게 환경 \`${environmentLabel(env.id)}\` 전체(모든 스킬과 서버 도구)를 항상 허용했습니다.`;
        break;
      }
      case VALUE_KIND_ENV_SKILL_ALL:
        grantAllSkills(ENV_SKILL_GRANT_OWNER, req.requesterId);
        grantLabel = `<@${req.requesterId}>님에게 모든 환경 스킬 실행을 항상 허용했습니다.`;
        break;
      case VALUE_KIND_ENV_SKILL_ALWAYS:
        grantSkill(ENV_SKILL_GRANT_OWNER, req.skillName, req.requesterId);
        grantLabel = `<@${req.requesterId}>님에게 환경 스킬 \`${req.skillName}\` 실행을 항상 허용했습니다.`;
        break;
      default: // VALUE_KIND_ENV_SKILL_ONCE
        addThreadGrant(ENV_SKILL_GRANT_OWNER, req.skillName, req.requesterId, {
          channel: req.channel,
          threadTs: req.threadTs,
        });
        grantLabel =
          `<@${req.requesterId}>님에게 환경 스킬 \`${req.skillName}\` 1회 실행을 허용했습니다 ` +
          `(${describeRequestPlace(req.channel, req.threadTs)}에서만).`;
        break;
    }
    handled('approved');
    this.logger.info('env_skill_perm: granted', {
      kind,
      requestId,
      admin: actorId,
      requesterId: req.requesterId,
      skillKey: req.skillName,
      via,
    });
    return {
      ok: true,
      outcome: 'approved',
      effects: (async () => {
        await this.closePrompts(req, `✅ <@${actorId}> — ${grantLabel}${where}`, respond);
        const noticeTs = await this.notifyRequester(
          req,
          `✅ <@${req.requesterId}> — 어드민 <@${actorId}>님이 환경 스킬 \`${req.skillName}\` 실행을 허용했습니다. 이어서 실행합니다.`,
        );
        await this.fulfill(req, noticeTs);
      })(),
    };
  }

  /**
   * Send the requester's ask again as them, now that the gate lets it through.
   *
   * The turn rides on the "이어서 실행합니다" notice: a real message in the requester's thread,
   * so when the session is still running and the turn is queued, its queue identity and its
   * controls land on something the requester can see (`autoResumeSession` does the same). With
   * no notice, `handleMessage` mints a ts.
   */
  private async fulfill(req: PermissionRequest, noticeTs: string | undefined): Promise<void> {
    if (!req.originalText) return;
    await this.ctx.messageHandler(
      {
        user: req.requesterId,
        channel: req.channel,
        thread_ts: req.threadTs,
        ts: noticeTs ?? '',
        text: req.originalText,
        // #785: a `$plugin:skill` typed in the dashboard panel — its turn replaces the panel's copy.
        ...(req.dashboardClientRef ? { dashboardClientRef: req.dashboardClientRef } : {}),
        ...(req.meantFor ? { meantFor: req.meantFor } : {}),
      },
      this.createSayFn(req.channel),
    );
  }

  /**
   * Replace the clicked prompt (via `respond`, Slack answers only) and every admin's copy (via
   * `chat.update`) with the outcome, so no stale buttons are left in anyone's DMs.
   */
  private async closePrompts(req: PermissionRequest, text: string, respond?: RespondFn): Promise<void> {
    const blocks = [{ type: 'section', text: { type: 'mrkdwn', text } }];
    if (respond) {
      await respond({ response_type: 'in_channel', replace_original: true, text, blocks }).catch((err: unknown) =>
        this.logger.warn('env_skill_perm: clicked prompt replace failed', {
          err: (err as Error)?.message ?? String(err),
        }),
      );
    }
    for (const prompt of req.prompts ?? []) {
      await this.ctx.slackApi
        .updateMessage(prompt.channel, prompt.ts, text, blocks, [])
        .catch((err: unknown) =>
          this.logger.warn('env_skill_perm: prompt close failed', { err: (err as Error)?.message ?? String(err) }),
        );
    }
  }

  /** Tell the requester in their thread; returns the notice's ts when it was posted. */
  private async notifyRequester(req: PermissionRequest, text: string): Promise<string | undefined> {
    if (!req.channel) return undefined;
    const posted = await this.ctx.slackApi
      .postMessage(req.channel, text, { threadTs: req.threadTs })
      .catch((err: unknown) => {
        this.logger.warn('env_skill_perm: requester notify failed', { err: (err as Error)?.message ?? String(err) });
        return undefined;
      });
    return posted?.ts || undefined;
  }

  private async ephemeral(respond: RespondFn, text: string): Promise<void> {
    await respond({ response_type: 'ephemeral', replace_original: false, text });
  }

  private createSayFn(channel: string): SayFn {
    return async (args: any) => {
      const msgArgs = typeof args === 'string' ? { text: args } : args;
      return this.ctx.slackApi.postMessage(channel, msgArgs.text, {
        threadTs: msgArgs.thread_ts,
        blocks: msgArgs.blocks,
        attachments: msgArgs.attachments,
      });
    };
  }
}
