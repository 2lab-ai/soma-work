/**
 * `auth` Block Kit card builder (#llmux runtime switch).
 *
 * Layout (llmux mode):
 *   ┌ 🔐 Auth — header + current mode
 *   ├ actions: [llmux] [cct (legacy)] mode buttons        (admin only)
 *   ├ context: llmux server line (version · uptime · port, or ❌ unreachable)
 *   ├ context: settings line (base URL · masked key) + ⚙️ Edit  (admin only)
 *   ├ image: summary infographic (when the caller uploaded one — see
 *   │   `renderAuthCard`): usable now, held back, used, 7-day return forecast
 *   ├ provider summary: remaining by window, measurement coverage, next reset
 *   │   (text card only — the picture says it on the image card)
 *   ├ paged accounts: remaining percent, local reset time, cooldown + usage
 *   │   explicit admin mode: [Switch] [Remove] / overview: read-only details
 *   │   (image card overview: none — [📋 계정별 리포트] posts them as a picture)
 *   ├ 내 구독 풀 (overview only, W13): the viewer's own pools in walk order,
 *   │   each subscription's state / remaining / reset / loan end, and the last
 *   │   request served for them — or one line saying why it is not shown
 *   └ navigation: [Refresh] [📋 계정별 리포트] [Previous/Next] [Admin mode/Overview]
 *       [Add account], settings and backend controls need explicit admin mode
 *
 * Layout (ccp/cct mode): header + mode buttons + hint; the caller appends
 * the existing CCT card blocks below (see `renderAuthCard` in
 * `src/slack/z/topics/auth-topic.ts`).
 *
 * Non-admin ("readonly") rules:
 *   - account identity is fully visible — names and the `current:` account
 *     render the same for every viewer (the CCT card behaves the same, #803).
 *     Non-admins must be able to tell WHICH account is burning the quota.
 *   - no mutating buttons (mode switch / settings / switch / add / remove).
 *   - the settings line stays admin-only: base URL + API key are infra
 *     secrets, not account info.
 */

import type { AuthRuntimeState } from '../../auth/auth-runtime';
import type { LlmuxAccount, LlmuxMe, LlmuxMeMember, LlmuxMePool, LlmuxStatus } from '../../auth/llmux-client';
import type { MyPoolsView } from '../../auth/user-tenant-key';
import {
  accountLines,
  authText,
  durationUntil,
  groupAccounts,
  groupSummary,
  providerName,
  utcFallback,
} from './capacity';

export type { MyPoolsView } from '../../auth/user-tenant-key';

export { collectScopedWindows } from './capacity';

import type { ZBlock } from '../z/types';
import { AUTH_ACTION_IDS, AUTH_BLOCK_IDS, AUTH_VIEW_IDS } from './views';

export type AuthCardViewerMode = 'admin' | 'readonly';

export interface AuthCardInput {
  runtime: AuthRuntimeState;
  /** null when llmux is unreachable (or ccp mode where we skip the fetch). */
  llmuxStatus: LlmuxStatus | null;
  /** Reachability error detail shown when `llmuxStatus` is null in llmux mode. */
  llmuxError?: string;
  viewerMode: AuthCardViewerMode;
  canManage?: boolean;
  page?: number;
  nowMs: number;
  /** Uploaded summary infographic. Present → the picture replaces the text summary (and, on the overview, the account list). */
  summaryImage?: { fileId: string; altText: string };
  /** The viewer's own pools (`GET /llmux/me`, W13). Shown on the overview only; absent → nothing. */
  myPools?: MyPoolsView;
}

/** Mask a secret for display: last 4 chars only (`••••ocal`). */
export function maskSecret(secret: string): string {
  if (secret.length <= 4) return '••••';
  return `••••${secret.slice(-4)}`;
}

const STATUS_EMOJI: Record<string, string> = {
  active: '✅',
  ok: '·',
  cooldown: '🧊',
  auth_failed: '⛔',
};

function statusEmoji(status: string): string {
  return STATUS_EMOJI[status] ?? '·';
}

function formatUptime(uptimeSecs: number | undefined): string {
  if (uptimeSecs === undefined) return '—';
  const h = Math.floor(uptimeSecs / 3600);
  const m = Math.floor((uptimeSecs % 3600) / 60);
  if (h >= 24) return `${Math.floor(h / 24)}d ${h % 24}h`;
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

/** Header + mode-switch row shared by BOTH modes. */
export function buildAuthModeHeaderBlocks(runtime: AuthRuntimeState, viewerMode: AuthCardViewerMode): ZBlock[] {
  const modeLabel = runtime.mode === 'llmux' ? '🟢 llmux (proxy)' : '🔑 cct (legacy)';
  const blocks: ZBlock[] = [
    {
      type: 'header',
      text: { type: 'plain_text', text: '🔐 Auth', emoji: true },
    },
    {
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: `*Mode:* ${modeLabel}\n_llmux is the default backend; cct is legacy (direct OAuth token pool)._`,
      },
    },
  ];
  if (viewerMode === 'admin') {
    const buttonFor = (mode: 'llmux' | 'ccp', label: string): ZBlock => ({
      type: 'button',
      action_id: `${AUTH_ACTION_IDS.mode}_${mode}`,
      text: { type: 'plain_text', text: label, emoji: true },
      value: mode,
      ...(runtime.mode === mode ? { style: 'primary' } : {}),
    });
    blocks.push({
      type: 'actions',
      elements: [buttonFor('llmux', 'llmux'), buttonFor('ccp', 'cct (legacy)')],
    });
  }
  return blocks;
}

/** One llmux account section block (+ optional admin accessory). */
function buildAccountBlocks(account: LlmuxAccount, viewerMode: AuthCardViewerMode, nowMs: number): ZBlock[] {
  const isActive = account.status === 'active';
  // Account identity is viewer-independent — every viewer sees the real name.
  const name = authText(account.name);
  const emoji = statusEmoji(account.status);
  const badges: string[] = [authText(account.type)];
  if (isActive) badges.push('active');
  const details = accountLines(account, nowMs).join('\n');
  const section: ZBlock = {
    type: 'section',
    text: {
      type: 'mrkdwn',
      text: boundedText(`  ${emoji} *${name}* — ${badges.join(' · ')}\n${details}`),
    },
  };
  const blocks: ZBlock[] = [section];
  if (viewerMode === 'admin') {
    const elements: ZBlock[] = [];
    if (!isActive) {
      elements.push({
        type: 'button',
        action_id: AUTH_ACTION_IDS.switch,
        text: { type: 'plain_text', text: 'Switch', emoji: true },
        style: 'primary',
        value: account.name,
      });
    }
    elements.push({
      type: 'button',
      action_id: AUTH_ACTION_IDS.remove,
      text: { type: 'plain_text', text: 'Remove', emoji: true },
      style: 'danger',
      value: account.name,
    });
    blocks.push({ type: 'actions', elements });
  }
  return blocks;
}

/** Eight rows leave room for headers, admin controls and mutation banners. */
const PAGE_SIZE = 8;

function boundedText(text: string): string {
  return text.length <= 2900 ? text : `${text.slice(0, 2800)}\n… 상세 정보가 길어 일부 생략되었습니다.`;
}

export function buildAuthNavigationBlocks(
  viewerMode: AuthCardViewerMode,
  canManage: boolean,
  page = 0,
  pageCount = 1,
  /** Offer [📋 계정별 리포트] (llmux pool cards only). */
  report = false,
): ZBlock[] {
  const button = (id: string, label: string, mode: AuthCardViewerMode, targetPage: number): ZBlock => ({
    type: 'button',
    action_id: id,
    text: { type: 'plain_text', text: label },
    value: JSON.stringify({ viewerMode: mode, page: targetPage }),
  });
  const elements = [button(AUTH_ACTION_IDS.refresh, '🔄 Refresh', viewerMode, page)];
  if (report)
    elements.push({
      type: 'button',
      action_id: AUTH_ACTION_IDS.report,
      text: { type: 'plain_text', text: '📋 계정별 리포트' },
      value: 'report',
    });
  if (page > 0) elements.push(button(`${AUTH_ACTION_IDS.page}_prev`, '← 이전', viewerMode, page - 1));
  if (page + 1 < pageCount) elements.push(button(`${AUTH_ACTION_IDS.page}_next`, '다음 →', viewerMode, page + 1));
  if (viewerMode === 'admin') elements.push(button(AUTH_ACTION_IDS.viewer, '일반 보기', 'readonly', page));
  else if (canManage) elements.push(button(AUTH_ACTION_IDS.viewer, '어드민 모드', 'admin', page));
  return [{ type: 'actions', elements }];
}

/** Full auth card body for llmux mode (header included). */
export function buildAuthCardBlocks(input: AuthCardInput): ZBlock[] {
  const { runtime, llmuxStatus, llmuxError, viewerMode, nowMs, summaryImage } = input;
  // The overview picture stands for the account list: nothing to page through.
  const pictureOverview = !!summaryImage && viewerMode !== 'admin';
  const pageCount = pictureOverview ? 1 : Math.max(1, Math.ceil((llmuxStatus?.accounts.length ?? 0) / PAGE_SIZE));
  const page = Math.max(0, Math.min(pageCount - 1, Number.isFinite(input.page) ? Math.floor(input.page ?? 0) : 0));
  const blocks = buildAuthModeHeaderBlocks(runtime, viewerMode);

  if (runtime.mode !== 'llmux') return blocks;

  // ── llmux server line ────────────────────────────────────────────
  if (llmuxStatus) {
    blocks.push({
      type: 'context',
      elements: [
        {
          type: 'mrkdwn',
          text: `llmux \`${llmuxStatus.version ?? '?'}\` · up ${formatUptime(llmuxStatus.uptime_secs)} · port ${llmuxStatus.port ?? '?'} · current: *${authText(llmuxStatus.current ?? 'none')}*`,
        },
      ],
    });
  } else {
    blocks.push({
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: `❌ *llmux unreachable* — ${viewerMode === 'admin' ? authText(llmuxError ?? 'no response') : '상태를 불러오지 못했습니다. 관리자에게 확인하세요.'}\n_Start llmux locally (\`llmux serve\`) or fix the base URL below, then Refresh._`,
      },
    });
  }

  // ── settings line (admin only — base URL may reveal infra) ──────
  if (viewerMode === 'admin') {
    blocks.push({
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: `*Settings* — \`ANTHROPIC_BASE_URL\`: \`${runtime.llmux.baseUrl}\` · \`ANTHROPIC_API_KEY\`: \`${maskSecret(runtime.llmux.apiKey)}\``,
      },
      accessory: {
        type: 'button',
        action_id: AUTH_ACTION_IDS.settings,
        text: { type: 'plain_text', text: '⚙️ Edit', emoji: true },
        value: 'settings',
      },
    });
  }

  // ── summary picture ──────────────────────────────────────────────
  if (llmuxStatus && summaryImage) {
    blocks.push({
      type: 'image',
      slack_file: { id: summaryImage.fileId },
      alt_text: summaryImage.altText.slice(0, 2000),
    });
  }

  // ── accounts ─────────────────────────────────────────────────────
  if (llmuxStatus && pictureOverview) {
    blocks.push({
      type: 'context',
      elements: [
        {
          type: 'mrkdwn',
          text: `${llmuxStatus.accounts.length} slot(s) · 계정별 상세는 📋 계정별 리포트 · 조회 <!date^${Math.floor(nowMs / 1000)}^{date_short_pretty} {time}|${new Date(nowMs).toISOString()}>`,
        },
      ],
    });
  } else if (llmuxStatus) {
    blocks.push({ type: 'divider' });
    if (llmuxStatus.accounts.length === 0) {
      blocks.push({
        type: 'section',
        text: { type: 'mrkdwn', text: '_No accounts in the llmux pool. Add one below or via llmux TUI/islands._' },
      });
    }
    let offset = 0;
    for (const [group, accounts] of groupAccounts(llmuxStatus.accounts)) {
      const visible = accounts.slice(
        Math.max(0, page * PAGE_SIZE - offset),
        Math.max(0, (page + 1) * PAGE_SIZE - offset),
      );
      offset += accounts.length;
      // Keep the three requested provider summaries visible on every page;
      // unknown groups appear on their account page to bound the block count.
      if (!visible.length && !['claude', 'codex', 'grok'].includes(group)) continue;
      const current = llmuxStatus.current_by_group?.[group] ?? (group === 'claude' ? llmuxStatus.current : undefined);
      blocks.push({
        type: 'section',
        text: {
          type: 'mrkdwn',
          text: boundedText(
            `*${providerName(group)}* · ${accounts.length}계정${current ? ` · current: *${authText(current)}*` : ''}${summaryImage ? '' : `\n${groupSummary(accounts, nowMs).join('\n')}`}`,
          ),
        },
      });
      for (const account of visible)
        blocks.push(
          ...buildAccountBlocks(
            { ...account, status: current === account.name && account.status === 'ok' ? 'active' : account.status },
            viewerMode,
            nowMs,
          ),
        );
    }
    blocks.push({
      type: 'context',
      elements: [
        {
          type: 'mrkdwn',
          text: `${llmuxStatus.accounts.length} slot(s) · ${page + 1}/${pageCount} 페이지 · 조회 <!date^${Math.floor(nowMs / 1000)}^{date_short_pretty} {time}|${new Date(nowMs).toISOString()}> · 공급자 측정 시각 미제공`,
        },
      ],
    });
  }

  // ── the viewer's own pools (overview only — the admin card is unchanged) ──
  if (input.myPools && viewerMode !== 'admin') blocks.push(...buildMyPoolsBlocks(input.myPools, nowMs));

  // ── footer actions ──────────────────────────────────────────────
  const footer: ZBlock[] = [];
  if (viewerMode === 'admin') {
    footer.push({
      type: 'button',
      action_id: AUTH_ACTION_IDS.add,
      text: { type: 'plain_text', text: '➕ Add account', emoji: true },
      value: 'add',
    });
  }
  if (footer.length) blocks.push({ type: 'actions', elements: footer });
  blocks.push(
    ...buildAuthNavigationBlocks(viewerMode, input.canManage ?? viewerMode === 'admin', page, pageCount, !!llmuxStatus),
  );
  if (viewerMode === 'admin') {
    blocks.push({
      type: 'context',
      elements: [
        {
          type: 'mrkdwn',
          text: '➕ adds an *API-key* account. OAuth (Pro/Max) accounts need a browser on the llmux host — use `llmux login` / islands.',
        },
      ],
    });
  }
  return blocks;
}

/* ------------------------------------------------------------------ *
 * 내 구독 풀 — the viewer's own pools (W13)
 * ------------------------------------------------------------------ */

/** llmux's member states (trace T4 3c) in the card's words; an unknown word shows as llmux wrote it. */
const MEMBER_STATE: Record<string, string> = {
  ready: '사용 가능',
  active: '사용 중',
  paused: '일시정지',
  'cooling down': '쿨다운',
  'loan ended': '대여 끝남',
  'login failed': '로그인 실패',
  spent: '주간 소진',
  stale: '측정 오래됨',
};

/** Why there is no pool view — the one plain line shown instead. */
const MY_POOLS_REASON: Record<Exclude<MyPoolsView['kind'], 'ok'>, string> = {
  'dm-only': '내 구독 풀은 봇과의 DM에서 `auth`로 볼 수 있습니다.',
  'not-llmux': 'llmux 모드가 아니어서 내 구독 풀을 표시하지 않습니다.',
  'no-key': '아직 llmux 키가 없습니다 — 첫 작업 때 발급됩니다.',
  unsupported: '이 llmux는 풀 보기를 지원하지 않습니다.',
  rejected: 'llmux가 내 키를 받지 않아(폐기·정지·교체) 구독 풀을 표시하지 않습니다.',
  error: '구독 풀을 불러오지 못했습니다.',
};

/** Pool sections on the card; the rest is counted in one line (a key has its own pool, a few extras and `global`). */
const MY_POOLS_MAX_SECTIONS = 6;

const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

/** Epoch seconds a Date can hold (`toISOString` throws past ±8.64e12 s) — anything else is not shown. */
const epochSecs = (value: unknown): value is number => finite(value) && value > 0 && value < 8.64e12;

/** A Slack date token for `epoch`; the UTC text is the fallback. */
const dateToken = (epoch: number, format: string): string =>
  `<!date^${Math.floor(epoch)}^${format}|${utcFallback(Math.floor(epoch))}>`;

/**
 * One subscription: marker (▶ = its lane's current), label, plan, state,
 * weekly remaining (1 − used), time to the weekly reset, loan end. Parts are
 * joined with ` · ` so each one is a catalog entry of its own.
 */
function memberLine(member: LlmuxMeMember, nowMs: number): string {
  const plan = typeof member.plan === 'string' && member.plan ? ` (${authText(member.plan)})` : '';
  const parts = [
    `${member.current === true ? '▶' : '•'} *${authText(String(member.label))}*${plan}`,
    MEMBER_STATE[String(member.state)] ?? authText(String(member.state)),
  ];
  parts.push(
    finite(member.used) ? `남은 ${Math.round((1 - Math.min(1, Math.max(0, member.used))) * 100)}%` : '남은 양 미제공',
  );
  if (epochSecs(member.resets_at) && member.resets_at > nowMs / 1000)
    parts.push(`리셋 ${durationUntil(member.resets_at, nowMs)} 후`);
  if (epochSecs(member.until)) parts.push(`대여 기한 ${dateToken(member.until, '{date_short_pretty} {time}')}`);
  return parts.join(' · ');
}

/** A pool's head line (walk position, label, mode, size) and its subscriptions. */
function poolText(pool: LlmuxMePool, index: number, nowMs: number): string {
  const count = pool.members.length;
  const head = [
    `*${index + 1}. ${authText(String(pool.label))}*`,
    `방식 ${authText(String(pool.mode))}`,
    count ? `구독 ${count}개` : '구독 없음',
  ].join(' · ');
  return [head, ...pool.members.map((member) => memberLine(member, nowMs))].join('\n');
}

/** "마지막 처리: <pool> · <member> · <time ago>" — Slack renders the `{ago}` token in the reader's language. */
function lastServedLine(me: LlmuxMe): string {
  const served = me.last_served;
  if (!served) return '마지막 처리: 아직 없음';
  const pool = typeof served.pool_label === 'string' && served.pool_label ? authText(served.pool_label) : '';
  const parts = [
    pool ? `마지막 처리: ${pool}` : '마지막 처리: 지금 순서에 없는 풀',
    typeof served.member === 'string' && served.member ? authText(served.member) : '풀에서 빠진 구독',
  ];
  if (epochSecs(served.at)) parts.push(dateToken(served.at, '{ago}'));
  return parts.join(' · ');
}

const MY_POOLS_TITLE = '*내 구독 풀* — 요청은 1번 풀부터 순서대로 시도합니다 · ▶ 지금 쓰는 구독';

/**
 * The viewer's pools as card blocks: title, one section per pool in walk
 * order, then the last served request. Anything but `ok` is one plain line
 * saying why there is no pool view.
 */
export function buildMyPoolsBlocks(view: MyPoolsView, nowMs: number): ZBlock[] {
  if (view.kind !== 'ok')
    return [{ type: 'context', elements: [{ type: 'mrkdwn', text: MY_POOLS_REASON[view.kind] }] }];
  const pools = view.me.order.map((pool, i) => poolText(pool, i, nowMs));
  const shown = pools.slice(0, MY_POOLS_MAX_SECTIONS);
  const blocks: ZBlock[] = [
    { type: 'divider' },
    { type: 'section', text: { type: 'mrkdwn', text: MY_POOLS_TITLE } },
    ...shown.map((text): ZBlock => ({ type: 'section', text: { type: 'mrkdwn', text: boundedText(text) } })),
  ];
  if (pools.length > shown.length)
    blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: `…외 ${pools.length - shown.length}개 풀` }] });
  blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: lastServedLine(view.me) }] });
  return blocks;
}

/** The same summary as plain message text — what the `key` DM puts under the key details. Same pool cap as the card. */
export function myPoolsDmText(view: MyPoolsView, nowMs: number): string {
  if (view.kind !== 'ok') return MY_POOLS_REASON[view.kind];
  const pools = view.me.order;
  const shown = pools.slice(0, MY_POOLS_MAX_SECTIONS).map((pool, i) => poolText(pool, i, nowMs));
  const more = pools.length > shown.length ? [`…외 ${pools.length - shown.length}개 풀`] : [];
  return [MY_POOLS_TITLE, ...shown, ...more, lastServedLine(view.me)].join('\n');
}

/** Message block budget for the text report (Slack caps a message at 50). */
const REPORT_TEXT_MAX_BLOCKS = 48;

/**
 * The per-account report as text — what [📋 계정별 리포트] posts when its
 * picture cannot be made or Slack refuses it. Read-only rows, every provider,
 * bounded to one message.
 */
export function buildAccountReportTextBlocks(llmuxStatus: LlmuxStatus, nowMs: number, header: string): ZBlock[] {
  const blocks: ZBlock[] = [{ type: 'context', elements: [{ type: 'mrkdwn', text: header }] }];
  let omitted = 0;
  for (const [group, accounts] of groupAccounts(llmuxStatus.accounts)) {
    const current = llmuxStatus.current_by_group?.[group] ?? (group === 'claude' ? llmuxStatus.current : undefined);
    if (blocks.length >= REPORT_TEXT_MAX_BLOCKS) {
      omitted += accounts.length;
      continue;
    }
    blocks.push({
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: boundedText(
          `*${providerName(group)}* · ${accounts.length}계정${current ? ` · current: *${authText(current)}*` : ''}\n${groupSummary(accounts, nowMs).join('\n')}`,
        ),
      },
    });
    for (const account of accounts) {
      if (blocks.length >= REPORT_TEXT_MAX_BLOCKS) {
        omitted += 1;
        continue;
      }
      blocks.push(
        ...buildAccountBlocks(
          { ...account, status: current === account.name && account.status === 'ok' ? 'active' : account.status },
          'readonly',
          nowMs,
        ),
      );
    }
  }
  if (omitted)
    blocks.push({
      type: 'context',
      elements: [
        {
          type: 'mrkdwn',
          text: `… ${omitted}개 계정은 메시지 한도로 생략 — 어드민 모드 카드에서 페이지로 확인하세요.`,
        },
      ],
    });
  return blocks;
}

/* ------------------------------------------------------------------ *
 * Modals
 * ------------------------------------------------------------------ */

/**
 * Settings modal — llmux base URL + API key. `private_metadata` carries the
 * originating card surface (`{channel, ts}` JSON) so the submit handler can
 * re-render the card in place.
 */
export function buildLlmuxSettingsModal(runtime: AuthRuntimeState, privateMetadata: string): Record<string, unknown> {
  return {
    type: 'modal',
    callback_id: AUTH_VIEW_IDS.settings,
    private_metadata: privateMetadata,
    title: { type: 'plain_text', text: 'llmux settings' },
    submit: { type: 'plain_text', text: 'Save' },
    close: { type: 'plain_text', text: 'Cancel' },
    blocks: [
      {
        type: 'input',
        block_id: AUTH_BLOCK_IDS.settings_base_url,
        label: { type: 'plain_text', text: 'ANTHROPIC_BASE_URL' },
        element: {
          type: 'plain_text_input',
          action_id: 'value',
          initial_value: runtime.llmux.baseUrl,
          placeholder: { type: 'plain_text', text: 'http://localhost:3456' },
        },
      },
      {
        type: 'input',
        block_id: AUTH_BLOCK_IDS.settings_api_key,
        optional: true,
        label: { type: 'plain_text', text: 'ANTHROPIC_API_KEY' },
        element: {
          type: 'plain_text_input',
          action_id: 'value',
          placeholder: { type: 'plain_text', text: `unchanged (${maskSecret(runtime.llmux.apiKey)})` },
        },
        hint: {
          type: 'plain_text',
          text: 'Leave blank to keep the current key. Loopback llmux ignores the value; remote llmux checks it against proxy.api_key.',
        },
      },
      {
        type: 'context',
        elements: [
          {
            type: 'mrkdwn',
            text: 'Applies to the *next* dispatch immediately (no restart) and persists across restarts (`data/auth-runtime.json`).',
          },
        ],
      },
    ],
  };
}

/** Add-account modal (llmux api-key account). */
export function buildLlmuxAddAccountModal(privateMetadata: string): Record<string, unknown> {
  return {
    type: 'modal',
    callback_id: AUTH_VIEW_IDS.add,
    private_metadata: privateMetadata,
    title: { type: 'plain_text', text: 'Add llmux account' },
    submit: { type: 'plain_text', text: 'Add' },
    close: { type: 'plain_text', text: 'Cancel' },
    blocks: [
      {
        type: 'input',
        block_id: AUTH_BLOCK_IDS.add_name,
        optional: true,
        label: { type: 'plain_text', text: 'Name' },
        element: {
          type: 'plain_text_input',
          action_id: 'value',
          placeholder: { type: 'plain_text', text: 'auto (api-N)' },
        },
      },
      {
        type: 'input',
        block_id: AUTH_BLOCK_IDS.add_api_key,
        label: { type: 'plain_text', text: 'Anthropic API key' },
        element: {
          type: 'plain_text_input',
          action_id: 'value',
          placeholder: { type: 'plain_text', text: 'sk-ant-api03-…' },
        },
        hint: {
          type: 'plain_text',
          text: 'Sent once to the local llmux daemon (POST /llmux/add-account); never stored by soma-work.',
        },
      },
      {
        type: 'context',
        elements: [
          {
            type: 'mrkdwn',
            text: 'OAuth (Pro/Max) accounts require a browser on the llmux host — run `llmux login` there or use llmux-islands.',
          },
        ],
      },
    ],
  };
}

/** Remove-account confirm modal. `private_metadata` = JSON {channel, ts, name}. */
export function buildLlmuxRemoveAccountModal(name: string, privateMetadata: string): Record<string, unknown> {
  return {
    type: 'modal',
    callback_id: AUTH_VIEW_IDS.remove,
    private_metadata: privateMetadata,
    title: { type: 'plain_text', text: 'Remove llmux account' },
    submit: { type: 'plain_text', text: 'Remove' },
    close: { type: 'plain_text', text: 'Cancel' },
    blocks: [
      {
        type: 'section',
        text: {
          type: 'mrkdwn',
          text: `Remove *${name}* from the llmux pool?\nThis calls \`POST /llmux/remove-account\` with \`confirm:true\` — the credential is deleted from the llmux config file.`,
        },
      },
    ],
  };
}
