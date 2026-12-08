/**
 * The token alert's Slack text (pure). Shaped by the human-readable report contract (using-human-readable): the
 * channel message says the state and the conclusion in two lines and calls the people; the thread's first reply
 * opens with the state, the headline, the big numbers with a bar and what to do, then one row per provider, then
 * the sessions that spent the most; the record — every account's number and the method — is the last reply.
 * No ids above the record; a session is a link with its title.
 */

import { LLMUX_TIERS } from '../auth/llmux-tiers';
import { authText } from '../slack/auth/capacity';
import { mentionMarkup } from './alert-settings';
import type { BurnMeasurement, GroupBurn, GroupForecast } from './burn-model';

const EPS = 1e-9;

/** One provider group as one check saw it. */
export interface GroupStatus {
  group: string;
  label: string;
  /** The group has plan windows (claude, codex): a budget, a forecast. */
  budget: boolean;
  burn?: GroupBurn;
  forecast?: GroupForecast;
  /** The forecast reaches zero within the threshold. */
  alert: boolean;
}

export interface TopSessionLine {
  title: string;
  url?: string;
  ownerName: string;
  tokens: number;
  costUsd: number;
  turns: number;
}

// ── Formatting ─────────────────────────────────────────────────────

export function fmtDuration(seconds: number): string {
  const s = Math.max(0, seconds);
  if (s < 60) return '1분 안';
  const minutes = Math.round(s / 60);
  if (minutes < 60) return `${minutes}분`;
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  const mins = minutes % 60;
  if (days >= 2) return hours ? `${days}일 ${hours}시간` : `${days}일`;
  const h = days * 24 + hours;
  return mins ? `${h}시간 ${mins}분` : `${h}시간`;
}

/** A Slack date that reads in the viewer's own time zone; the fallback is UTC. */
export function fmtClock(epochS: number, withDate = false): string {
  const ts = Math.floor(epochS);
  const iso = new Date(ts * 1000).toISOString();
  const fallback = `${withDate ? `${iso.slice(5, 10)} ` : ''}${iso.slice(11, 16)} UTC`;
  return `<!date^${ts}^${withDate ? '{date_short_pretty} {time}' : '{time}'}|${fallback}>`;
}

export function fmtUnits(n: number): string {
  return `${(Math.round(n * 100) / 100).toFixed(2)}계정분`;
}

export function fmtTokens(n: number): string {
  const v = Math.max(0, Math.round(n));
  if (v < 10_000) return v.toLocaleString('en-US');
  if (v < 100_000_000) {
    const man = v / 10_000;
    return `${man < 100 ? man.toFixed(1) : Math.round(man).toLocaleString('en-US')}만`;
  }
  return `${(v / 100_000_000).toFixed(2)}억`;
}

function fmtPct(part: number, whole: number): string {
  if (!(whole > EPS)) return '—';
  return `${(Math.round((part / whole) * 1000) / 10).toString()}%`;
}

export function bar(ratio: number, cells = 10): string {
  const r = Math.min(1, Math.max(0, Number.isFinite(ratio) ? ratio : 0));
  const filled = Math.round(r * cells);
  return `\`${'▓'.repeat(filled)}${'░'.repeat(cells - filled)}\``;
}

/** Link text a Slack `<url|text>` cannot be broken by. */
function linkText(value: string): string {
  return authText(value.replace(/[|\n\r]/g, ' ').trim()).slice(0, 80) || '세션';
}

// ── State words ────────────────────────────────────────────────────

function isEmpty(f: GroupForecast | undefined, atS: number): boolean {
  return !!f && (f.remaining <= EPS || (f.emptyAt !== undefined && f.emptyAt <= atS));
}

/** The state of a group in one or two words. */
export function stateWord(g: GroupStatus, atS: number): string {
  if (!g.budget) return '구독 한도 없음';
  if (isEmpty(g.forecast, atS)) return '바닥남';
  if (g.alert) return '곧 바닥';
  if (!g.forecast) return '측정 중';
  return '여유';
}

function untilEmpty(f: GroupForecast, atS: number): string {
  if (f.emptyAt === undefined) return '7일 안에 바닥나지 않음';
  if (f.emptyAt <= atS) return '지금 바닥';
  return `${fmtDuration(f.emptyAt - atS)} 뒤 바닥`;
}

/** One provider as one row of the map. */
export function mapRow(g: GroupStatus, atS: number): string {
  const tokens = g.burn?.tokensPerHour !== undefined ? `토큰 시간당 ${fmtTokens(g.burn.tokensPerHour)}` : '';
  const head = `• *${authText(g.label)}* — ${stateWord(g, atS)}`;
  if (!g.budget) return `${head}: ${tokens || '이번 측정에 쓴 양 없음'}`;
  const f = g.forecast;
  if (!f) {
    const why = g.burn ? '측정한 계정 없음' : '첫 측정 뒤 1시간이 지나야 속도가 나옵니다';
    return `${head}: ${why}${tokens ? ` · ${tokens}` : ''}`;
  }
  const pace = `시간당 ${fmtUnits(f.unitsPerHour)}(전체의 ${fmtPct(f.unitsPerHour, f.total)})`;
  return `${head}: ${pace}, ${untilEmpty(f, atS)}${tokens ? ` · ${tokens}` : ''}`;
}

// ── Messages ───────────────────────────────────────────────────────

function headline(g: GroupStatus, atS: number): string {
  const f = g.forecast;
  const name = authText(g.label);
  if (!f || isEmpty(f, atS)) return `${name} 토큰이 바닥났습니다`;
  return `${name} 토큰이 ${fmtDuration((f.emptyAt ?? atS) - atS)} 뒤 바닥납니다`;
}

/** The channel message: the state, the conclusion and the people it calls. */
export function rootMessage(g: GroupStatus, atS: number, mentions: readonly string[]): string {
  const f = g.forecast;
  const empty = isEmpty(f, atS);
  const icon = empty ? ':rotating_light:' : ':warning:';
  const who = mentions.length ? ` ${mentions.map(mentionMarkup).join(' ')}` : '';
  const why =
    f && !empty && f.emptyAt !== undefined
      ? `지금 속도(시간당 ${fmtUnits(f.unitsPerHour)})면 남은 ${fmtUnits(f.remaining)}이 ${fmtClock(f.emptyAt)}에 다 떨어집니다.`
      : `지금 쓸 수 있는 ${authText(g.label)} 계정이 없습니다.${f?.nextReturn ? ` 다음 회복 ${fmtDuration(f.nextReturn.at - atS)} 뒤.` : ''}`;
  return `${icon} *${headline(g, atS)}*${who}\n${why} 자세한 내용과 토큰을 가장 많이 쓴 세션 3개는 스레드에 있습니다.`;
}

export interface DetailInput {
  phase: 'start' | 'update';
  group: GroupStatus;
  all: readonly GroupStatus[];
  /** null = the session records could not be read (not the same as none). */
  top: readonly TopSessionLine[] | null;
  atS: number;
  measurement?: BurnMeasurement;
}

/** The thread's first reply: infographic first, then the map, then the sessions. */
export function detailMessage(input: DetailInput): string {
  const { group: g, atS } = input;
  const f = g.forecast;
  const name = authText(g.label);
  const empty = isEmpty(f, atS);
  const band = `${input.phase === 'update' ? '여전히 ' : ''}${stateWord(g, atS)}`;
  const lines: string[] = [`*${band} · ${name}* · ${fmtClock(atS, true)} 기준`];
  if (f && !empty && f.emptyAt !== undefined) {
    lines.push(`지금 속도면 ${name} 토큰이 *${fmtDuration(f.emptyAt - atS)} 뒤*(${fmtClock(f.emptyAt)}) 바닥납니다.`);
  } else {
    lines.push(`${name} 토큰이 바닥났습니다 — 지금 쓸 수 있는 계정이 없습니다.`);
  }
  lines.push('');
  if (f) {
    const share = f.total > EPS ? f.remaining / f.total : 0;
    lines.push(
      `• 남은 양 *${fmtUnits(f.remaining)}* / ${fmtUnits(f.total)} ${bar(share)} ${fmtPct(f.remaining, f.total)}`,
    );
  }
  const window = input.measurement ? fmtDuration(input.measurement.hours * 3600) : '1시간';
  if (f && input.measurement) {
    const used = f.unitsPerHour * input.measurement.hours;
    const tokens =
      g.burn?.tokensPerHour !== undefined ? ` · 토큰 ${fmtTokens(g.burn.tokensPerHour * input.measurement.hours)}` : '';
    lines.push(`• 지난 ${window} *${fmtUnits(used)}* 사용 (시간당 전체의 ${fmtPct(f.unitsPerHour, f.total)})${tokens}`);
  }
  if (f?.nextReturn) {
    const r = f.nextReturn;
    const after = f.emptyAt !== undefined && f.emptyAt < r.at ? ' — 바닥난 뒤에 옵니다' : '';
    lines.push(`• 다음 회복 ${fmtDuration(r.at - atS)} 뒤(${fmtClock(r.at)}) +${fmtUnits(r.gain)}${after}`);
  } else if (f) {
    lines.push('• 7일 안에 예정된 회복 없음');
  }
  lines.push(
    `*할 일:* 급하지 않은 ${name} 작업을 멈추거나 미루세요 — 아래 세션이 가장 많이 씁니다. 계정을 늘리거나 플랜을 올리면 남은 양이 늘어납니다.`,
  );
  lines.push('', '*프로바이더별*', ...input.all.map((row) => mapRow(row, atS)));
  lines.push('', `*지난 1시간 ${name} 토큰을 가장 많이 쓴 세션*`);
  if (input.top === null) {
    lines.push('세션 기록을 읽지 못해 이번에는 세션을 고르지 못했습니다 — 대시보드에서 직접 확인하세요.');
  } else if (input.top.length === 0) {
    lines.push(`지난 1시간에 끝난 ${name} 턴이 없습니다 — 지금 도는 턴은 끝나야 집계됩니다.`);
  } else {
    input.top.forEach((s, i) => {
      const title = linkText(s.title);
      const link = s.url ? `<${s.url}|${title}>` : title;
      const cost = s.costUsd > 0 ? ` · $${s.costUsd.toFixed(2)}` : '';
      lines.push(`${i + 1}. ${link} — 토큰 ${fmtTokens(s.tokens)}${cost} · ${s.turns}턴 · ${authText(s.ownerName)}`);
    });
  }
  return lines.join('\n');
}

function accountRow(a: GroupBurn['accounts'][number]): string {
  const tier = a.tier
    ? `${LLMUX_TIERS[a.tier].label}${a.tierAssumed ? '(가정)' : ''}`
    : a.used === undefined
      ? '구독 한도 없음'
      : '플랜 모름';
  const parts = [`• ${authText(a.label)} · ${tier}`];
  if (a.used !== undefined) {
    const pct = (Math.round(a.used * 1000) / 10).toString();
    const use = a.reset ? `리셋 뒤 ${pct}%` : `+${pct}%p`;
    parts.push(
      a.units !== undefined ? `${use} = ${(Math.round(a.units * 1000) / 1000).toFixed(3)}계정분` : `${use} (합계 제외)`,
    );
  } else if (a.tier) {
    parts.push('주간 사용률 없음');
  }
  if (a.tokens !== undefined) parts.push(`토큰 ${fmtTokens(a.tokens)}`);
  return parts.join(' · ');
}

/** The last reply: every account's number and how they were counted. */
export function recordMessage(input: {
  measurement?: BurnMeasurement;
  thresholdHours: number;
  settingsUrl?: string;
}): string {
  const m = input.measurement;
  const lines: string[] = [
    m
      ? `*기록* · 측정 ${fmtClock(m.from / 1000)} → ${fmtClock(m.to / 1000)} (${fmtDuration(m.hours * 3600)})`
      : '*기록* · 아직 비교할 이전 측정이 없습니다',
    '계정분 = 플랜 가중치 × 주간 창 사용률 변화. 가중치: Max x20 · Pro $500 = 1, Max x5 = 0.25, Pro $200 = 0.4. 플랜을 모르는 Claude 계정은 Max x20으로 셉니다(가정 표시).',
  ];
  for (const g of m?.groups ?? []) {
    const budgetless = g.accounts.every((a) => a.weight === null && a.used === undefined);
    lines.push(
      budgetless
        ? `*${authText(g.label)}* (계정 ${g.accounts.length}개 · 구독 한도 없음 — 토큰만)`
        : `*${authText(g.label)}* (계정 ${g.accounts.length}개 중 ${g.measured}개 측정)`,
    );
    lines.push(...g.accounts.map(accountRow));
  }
  lines.push(
    `예측: 남은 양(지금 쓸 수 있는 계정의 남은 주간 한도)을 지금 속도로 나눈 시각. 그 사이 예정된 주간 리셋 · 차단 해제는 돌아오는 양만큼 더합니다 — 실제보다 이르게 잡힙니다. ${input.thresholdHours}시간 안이면 알립니다.`,
  );
  if (input.settingsUrl) lines.push(`채널 · 멘션 · 기준 시간 바꾸기: <${input.settingsUrl}|토큰 알림 설정>`);
  return lines.join('\n');
}

/** A thread reply when the forecast no longer reaches zero within the threshold. */
export function clearedMessage(g: GroupStatus, atS: number, thresholdHours: number): string {
  const name = authText(g.label);
  const f = g.forecast;
  const head = `*해소 · ${name}* · ${fmtClock(atS, true)} 기준`;
  if (!f) return `${head}\n지금은 ${thresholdHours}시간 안에 바닥난다는 예측이 나오지 않습니다.`;
  return `${head}\n지금 속도면 ${thresholdHours}시간 안에 바닥나지 않습니다 — 시간당 ${fmtUnits(f.unitsPerHour)}, 남은 ${fmtUnits(f.remaining)}, ${untilEmpty(f, atS)}.`;
}
