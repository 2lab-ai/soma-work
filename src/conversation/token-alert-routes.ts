/**
 * The settings page 토큰 알림 tab's HTTP surface: where the token alert goes and whom it calls
 * (`token-burn/alert-settings.ts`), and what the hourly monitor measured (`token-burn/monitor.ts`).
 *
 *   GET  /api/settings/token-alert        → { settings, effective, defaults, monitor }
 *   PUT  /api/settings/token-alert        { enabled?, channel?, mentions?, thresholdHours? } → the same body
 *                                           (`null` = back to the default: the release-notes channel, the admins, 3 h)
 *   POST /api/settings/token-alert/check  → run one check now (it alerts if a provider is forecast to run out),
 *                                           then the same body
 *
 * Mentions may be typed as names (`@saul`): a name is looked up among the people this instance knows. Only an admin
 * signed in with Slack reads it; a change or a check needs admin mode and CSRF (`namedAdmin`).
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { getAdminUsers } from '../admin-utils';
import { Logger } from '../logger';
import { getConfiguredUpdateChannel } from '../release-notifier';
import {
  effectiveAlertTargets,
  getActiveTokenAlertSettings,
  getTokenAlertChannelResolver,
  MAX_MENTIONS,
  MAX_THRESHOLD_HOURS,
  MIN_THRESHOLD_HOURS,
  parseAlertChannel,
  parseAlertMentions,
  parseThresholdHours,
  type TokenAlertSettingsPatch,
} from '../token-burn/alert-settings';
import { getActiveTokenBurnMonitor } from '../token-burn/monitor';
import { knownUsers, namedAdmin } from './secrets-routes';

type Middleware = (request: FastifyRequest, reply: FastifyReply) => Promise<void>;

const logger = new Logger('TokenAlertRoutes');

const REFUSAL = {
  read: '토큰 알림 설정은 Slack 계정으로 로그인한 관리자만 보고 바꿉니다',
  change: '관리자 모드를 켜야 토큰 알림 설정을 바꿀 수 있습니다',
};
/** History rows the tab draws (one per hourly check). */
const HISTORY_ROWS = 48;

function nameOf(token: string, users: ReadonlyArray<{ id: string; name: string }>): string {
  if (token === '!here') return '@here';
  if (token === '!channel') return '@channel';
  if (token.startsWith('S')) return `팀 ${token}`;
  return users.find((u) => u.id === token)?.name ?? token;
}

function body() {
  const users = knownUsers();
  const store = getActiveTokenAlertSettings();
  const settings = store?.get() ?? {
    version: 1 as const,
    enabled: true,
    channel: null,
    mentions: null,
    thresholdHours: null,
  };
  const defaults = { releaseChannel: getConfiguredUpdateChannel(), admins: [...getAdminUsers()] };
  const effective = effectiveAlertTargets(settings, defaults);
  const monitor = getActiveTokenBurnMonitor();
  const last = monitor?.lastResult() ?? null;
  return {
    settings: {
      enabled: settings.enabled,
      channel: settings.channel,
      mentions: settings.mentions?.map((token) => ({ token, name: nameOf(token, users) })) ?? null,
      thresholdHours: settings.thresholdHours,
    },
    effective: {
      ...effective,
      mentions: effective.mentions.map((token) => ({ token, name: nameOf(token, users) })),
    },
    defaults: {
      releaseChannel: defaults.releaseChannel ?? null,
      admins: defaults.admins.map((id) => ({ id, name: nameOf(id, users) })),
    },
    limits: {
      minThresholdHours: MIN_THRESHOLD_HOURS,
      maxThresholdHours: MAX_THRESHOLD_HOURS,
      maxMentions: MAX_MENTIONS,
    },
    monitor: monitor
      ? {
          running: true,
          last: last
            ? {
                at: last.at,
                trigger: last.trigger,
                ...(last.unavailable ? { unavailable: last.unavailable } : {}),
                ...(last.measurement ? { hours: last.measurement.hours } : {}),
                groups: last.groups.map((g) => ({
                  group: g.group,
                  label: g.label,
                  budget: g.budget,
                  alert: g.alert,
                  ...(g.burn?.unitsPerHour !== undefined ? { unitsPerHour: g.burn.unitsPerHour } : {}),
                  ...(g.burn?.tokensPerHour !== undefined ? { tokensPerHour: g.burn.tokensPerHour } : {}),
                  ...(g.forecast
                    ? {
                        remaining: g.forecast.remaining,
                        total: g.forecast.total,
                        ...(g.forecast.emptyAt !== undefined ? { emptyAt: g.forecast.emptyAt } : {}),
                      }
                    : {}),
                })),
                posts: last.posts,
              }
            : null,
          history: monitor.history().slice(-HISTORY_ROWS),
          episodes: monitor.episodes(),
        }
      : { running: false, last: null, history: [], episodes: {} },
  };
}

/** The settings patch from a request body, or the error words for the page. */
function parsePatch(raw: Record<string, unknown>): { patch: TokenAlertSettingsPatch } | { error: string } {
  const patch: TokenAlertSettingsPatch = {};
  if ('enabled' in raw) {
    if (typeof raw.enabled !== 'boolean') return { error: 'enabled는 true 또는 false입니다' };
    patch.enabled = raw.enabled;
  }
  if ('channel' in raw) {
    if (raw.channel === null || raw.channel === '') patch.channel = null;
    else {
      const channel = parseAlertChannel(raw.channel);
      if (!channel) return { error: '채널은 #이름 또는 채널 id(C…)입니다' };
      patch.channel = channel;
    }
  }
  if ('mentions' in raw) {
    if (raw.mentions === null) patch.mentions = null;
    else if (
      typeof raw.mentions !== 'string' &&
      !(Array.isArray(raw.mentions) && raw.mentions.every((m) => typeof m === 'string'))
    ) {
      // Never read a malformed value as "mention nobody".
      return { error: 'mentions는 문자열, 문자열 목록, 또는 null(관리자 전원)입니다' };
    } else {
      const users = knownUsers();
      // A name names one person or nobody: two people called "kim" are not guessed between.
      const { mentions, invalid } = parseAlertMentions(raw.mentions, (name) => {
        const lower = name.toLowerCase();
        const hits = users.filter((u) => u.name.toLowerCase() === lower);
        return hits.length === 1 ? hits[0].id : undefined;
      });
      if (invalid.length > 0) {
        return {
          error: `찾을 수 없거나 같은 이름이 여럿인 멘션: ${invalid.join(', ')} — 사용자 id(U…), 팀 id(S…), @here로 쓰세요`,
        };
      }
      if (mentions.length > MAX_MENTIONS) return { error: `멘션은 ${MAX_MENTIONS}개까지입니다` };
      patch.mentions = mentions;
    }
  }
  if ('thresholdHours' in raw) {
    if (raw.thresholdHours === null) patch.thresholdHours = null;
    else {
      const hours = parseThresholdHours(raw.thresholdHours);
      if (hours === undefined) {
        return { error: `기준 시간은 ${MIN_THRESHOLD_HOURS}~${MAX_THRESHOLD_HOURS}시간입니다` };
      }
      patch.thresholdHours = hours;
    }
  }
  return { patch };
}

export function registerTokenAlertRoutes(
  server: FastifyInstance,
  authMiddleware: Middleware,
  csrfMiddleware?: Middleware,
): void {
  const read = { preHandler: [authMiddleware] };
  const write = { preHandler: [authMiddleware, ...(csrfMiddleware ? [csrfMiddleware] : [])] };

  server.get('/api/settings/token-alert', read, async (request, reply) => {
    if (!namedAdmin(request, reply, false, REFUSAL)) return;
    reply.send(body());
  });

  server.put<{ Body: Record<string, unknown> | null }>('/api/settings/token-alert', write, async (request, reply) => {
    const admin = namedAdmin(request, reply, true, REFUSAL);
    if (!admin) return;
    const store = getActiveTokenAlertSettings();
    if (!store) {
      reply.status(503).send({ error: '토큰 알림이 꺼져 있습니다 (이 인스턴스에서 시작되지 않음)' });
      return;
    }
    const raw = request.body && typeof request.body === 'object' && !Array.isArray(request.body) ? request.body : {};
    const parsed = parsePatch(raw);
    if ('error' in parsed) {
      reply.status(400).send({ error: parsed.error });
      return;
    }
    // A channel the bot cannot post to is refused now, not discovered at the next alert.
    const resolve = getTokenAlertChannelResolver();
    if (parsed.patch.channel && resolve) {
      let found: string | null;
      try {
        found = await resolve(parsed.patch.channel);
      } catch (error) {
        logger.warn('Token alert channel check failed', { error: (error as Error)?.message });
        reply.status(502).send({ error: 'Slack에서 채널을 확인하지 못했습니다 — 다시 시도하세요' });
        return;
      }
      if (!found) {
        reply.status(400).send({
          error: `채널 ${parsed.patch.channel}을(를) 찾을 수 없습니다 — 이름을 확인하고, 비공개 채널이면 봇을 초대하거나 채널 id를 쓰세요`,
        });
        return;
      }
    }
    try {
      store.set(parsed.patch);
    } catch (error) {
      reply.status(500).send({ error: (error as Error)?.message ?? '토큰 알림 설정을 저장하지 못했습니다' });
      return;
    }
    logger.info('Token alert settings changed', { change: parsed.patch, by: admin });
    reply.send(body());
  });

  server.post('/api/settings/token-alert/check', write, async (request, reply) => {
    const admin = namedAdmin(request, reply, true, REFUSAL);
    if (!admin) return;
    const monitor = getActiveTokenBurnMonitor();
    if (!monitor) {
      reply.status(503).send({ error: '토큰 모니터가 꺼져 있습니다 (이 인스턴스에서 시작되지 않음)' });
      return;
    }
    try {
      await monitor.check('manual');
    } catch (error) {
      logger.warn('Manual token burn check failed', { error: (error as Error)?.message, by: admin });
      reply.status(500).send({ error: '토큰 사용량을 확인하지 못했습니다' });
      return;
    }
    logger.info('Token burn checked by hand', { by: admin });
    reply.send(body());
  });
}
