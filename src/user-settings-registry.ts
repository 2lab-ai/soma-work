/**
 * Personal settings registry (SSOT 2026-10-23 T2).
 *
 * Every per-user setting a user can see or change with a Slack command, in one
 * table the dashboard reads and writes. Writes go through the SAME mutation
 * path Slack uses: the `/z` card's `apply*` function where the setting has a
 * card (model, persona, theme, verbosity, permission mode, sandbox, notify,
 * email), otherwise the same validator + store setter the Slack command calls
 * (effort, autogoal, goal max, autoskills, rating, Telegram, webhook). So the
 * dashboard cannot accept a value Slack would refuse, and side effects (prompt
 * invalidation, the pending-rating note) are shared.
 *
 * Coverage is pinned by `SLACK_SETTER_COVERAGE`: every `UserSettingsStore`
 * mutator a Slack surface calls is mapped to a registry key or to a reason it
 * is not a personal setting. The contract test fails when a Slack command
 * starts calling a mutator this table does not know about.
 */

import { type DisplayLang, parseDisplayLang } from '@soma/common/i18n';
import type { LogVerbosity } from '@soma/slack/output-flags';
import { clampEffortToSupported } from 'soma-lib';
import type { PermissionMode } from './agent-runtime/policy/permission-mode';
import type {
  DashboardMode,
  DashboardPlan,
  EffortLevel,
  NotificationSettings,
  SessionTheme,
} from './user-settings-store';
import {
  BUILTIN_PRESETS,
  type DashboardLayoutDoc,
  LAYOUT_CATALOG,
  LayoutError,
  normalizeLayoutDoc,
  type PanelPlace,
  type PresetLayouts,
} from './view-layout';

export type SettingKey =
  | 'defaultModel'
  | 'defaultEffort'
  | 'logVerbosity'
  | 'sessionTheme'
  | 'persona'
  | 'displayLanguage'
  | 'notifySlackDm'
  | 'notifyTelegram'
  | 'notifyWebhook'
  | 'autoGoal'
  | 'goalMaxContinuations'
  | 'autoskills'
  | 'email'
  | 'rating'
  | 'workingDirectory'
  | 'epicTasks'
  | 'projects'
  | 'permissionMode'
  | 'sandbox'
  | 'sandboxNetwork'
  | 'trustedInstructors'
  | 'dashboardMode'
  | 'dashboardPlan';

export type SettingGroup = 'model' | 'output' | 'notify' | 'goal' | 'skills' | 'account' | 'permissions' | 'dashboard';

export const SETTING_GROUPS: ReadonlyArray<{ id: SettingGroup; label: string; description: string }> = [
  { id: 'model', label: '모델 · 추론 강도', description: '새 세션이 시작할 때 쓰는 기본값입니다.' },
  { id: 'output', label: '출력', description: 'Slack 스레드에 보이는 양과 모양, 말투입니다.' },
  { id: 'notify', label: '알림', description: '턴이 끝났을 때 어디로 알릴지 정합니다.' },
  { id: 'goal', label: '목표', description: '목표가 자동으로 이어지는 방식입니다.' },
  { id: 'skills', label: '자동 스킬', description: '모든 세션에 자동으로 넣을 스킬입니다.' },
  { id: 'account', label: '계정', description: '연락처와 작업 위치입니다.' },
  {
    id: 'permissions',
    label: '권한',
    description: '에이전트가 도구를 얼마나 자유롭게 쓰는지 정합니다. 바꾸기 전에 설명을 읽으세요.',
  },
  { id: 'dashboard', label: '대시보드', description: '대시보드 화면의 모양입니다. Slack에는 영향이 없습니다.' },
];

export type SettingKind = 'choice' | 'toggle' | 'text' | 'number' | 'list' | 'readonly';

export interface SettingOption {
  value: string;
  label: string;
  description?: string;
}

export interface SettingView {
  key: SettingKey;
  group: SettingGroup;
  label: string;
  description: string;
  kind: SettingKind;
  value: unknown;
  defaultValue?: unknown;
  /** The value differs from the default (the page marks the row). */
  modified: boolean;
  options?: SettingOption[];
  /** For `choice`: a value outside `options` may be typed (default model). */
  allowCustom?: boolean;
  min?: number;
  max?: number;
  maxItems?: number;
  /**
   * For `list`: items can only be taken off here (#767 — the always-approve
   * list is filled by an approval button). `options` then label the items.
   */
  removeOnly?: boolean;
  editable: boolean;
  /** Writes need an admin (the Slack command has the same gate). */
  adminOnly?: boolean;
  /** Why the row cannot be edited by this user. */
  lockedReason?: string;
  /** Consequential setting — shown in the danger zone, confirmed before saving. */
  danger?: boolean;
  /** The equivalent Slack command — absent for a dashboard-only setting (group `dashboard`). */
  slackCommand?: string;
}

export interface SettingsSnapshot {
  userId: string;
  isAdmin: boolean;
  /** Admin acceptance — without it the page is read-only. */
  accepted: boolean;
  groups: typeof SETTING_GROUPS;
  settings: SettingView[];
}

export class SettingsError extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
  ) {
    super(message);
    this.name = 'SettingsError';
  }
}

/** What an `apply*` function of a `/z` topic returns. */
export interface ApplyResultLike {
  ok: boolean;
  summary: string;
  description?: string;
}
type ApplyFn = (args: { userId: string; value: string }) => Promise<ApplyResultLike>;

/** The store surface the registry reads and writes (the real one is `userSettingsStore`). */
export interface SettingsStoreLike {
  getUserDefaultModel(userId: string): string;
  setUserDefaultModel(userId: string, model: string): void;
  getModelDisplayName(model: string): string;
  getUserDefaultEffort(userId: string): EffortLevel;
  setUserDefaultEffort(userId: string, effort: EffortLevel): void;
  resolveEffortInput(input: string): EffortLevel | null;
  getUserDefaultLogVerbosity(userId: string): LogVerbosity;
  getUserSessionTheme(userId: string): SessionTheme;
  getUserPersona(userId: string): string;
  getUserEmail(userId: string): string | undefined;
  getUserSettings(userId: string): { notification?: NotificationSettings } | undefined;
  patchNotification(userId: string, patch: Partial<NotificationSettings>): void;
  getUserAutoGoalEnabled(userId: string): boolean;
  setUserAutoGoalEnabled(userId: string, enabled: boolean): void;
  getUserGoalMaxContinuations(userId: string): number | undefined;
  setUserGoalMaxContinuations(userId: string, value: number): void;
  getUserAutoskills(userId: string): string[];
  setUserAutoskills(userId: string, skills: string[]): void;
  getUserRating(userId: string): number;
  changeUserRating(userId: string, rating: number): { from: number; to: number };
  getUserPermissionMode(userId: string): PermissionMode;
  getUserEpicTasks(userId: string): boolean;
  setUserEpicTasks(userId: string, enabled: boolean): void;
  getUserProjects(userId: string): boolean;
  setUserProjects(userId: string, enabled: boolean): void;
  getUserSandboxDisabled(userId: string): boolean;
  getUserNetworkDisabled(userId: string): boolean;
  getUserDashboardMode(userId: string): DashboardMode;
  setUserDashboardMode(userId: string, mode: DashboardMode): void;
  getUserDisplayLanguage(userId: string): DisplayLang;
  setUserDisplayLanguage(userId: string, lang: DisplayLang): void;
  getUserDashboardPlan(userId: string): DashboardPlan;
  setUserDashboardPlan(userId: string, plan: DashboardPlan): void;
  getUserDashboardLayout(userId: string): DashboardLayoutDoc;
  setUserDashboardLayout(userId: string, doc: DashboardLayoutDoc): void;
  getUserTrustedInstructors(userId: string): Array<{ userId: string; name?: string; addedAt: number }>;
  setUserTrustedInstructors(userId: string, list: Array<{ userId: string; name?: string; addedAt: number }>): void;
}

/** The 대시보드 화면 editor's data (.prd/21): what the user saved, the built-ins and the catalog to edit with. */
export interface LayoutSnapshot {
  userId: string;
  accepted: boolean;
  doc: DashboardLayoutDoc;
  /** The quick switch (`dashboardPlan`): each surface's preset when it has no default of its own. */
  plan: DashboardPlan;
  mode: DashboardMode;
  builtins: Record<string, PresetLayouts>;
  catalog: typeof LAYOUT_CATALOG;
}

export interface SettingsRegistryDeps {
  store: SettingsStoreLike;
  /**
   * The /z model resolver without the save (`resolveModelChoice`): the model
   * write re-checks admin acceptance after this await, right before saving.
   */
  resolveModel(
    value: string,
  ): Promise<{ ok: true; modelId: string } | { ok: false; summary: string; description?: string }>;
  apply: {
    persona: ApplyFn;
    theme: ApplyFn;
    verbosity: ApplyFn;
    permissionMode: ApplyFn;
    sandbox: ApplyFn;
    notify: ApplyFn;
    email: ApplyFn;
  };
  effortLevels: readonly string[];
  /**
   * The effort levels `model` runs (its catalog menu ∩ `effortLevels`), or
   * undefined when nothing is known — then every level is offered and the
   * runtime clamp decides. The default effort is kept to the default model's.
   */
  effortMenu?(model: string): readonly string[] | undefined;
  verbosityLevels: readonly string[];
  themes: Readonly<Record<string, string>>;
  defaults: { model: string; effort: string; verbosity: string; theme: string; goalMaxContinuations: number };
  goalMaxBounds: { min: number; max: number };
  maxAutoskills: number;
  validateGoalMax(value: unknown): number;
  listPersonas(): string[];
  /** Representative models (nickname + the model id it resolves to). */
  listModels(userId: string): Array<{ nickname: string; model: string; label: string }>;
  listSkills(userId: string): Array<{ name: string; source?: string; description?: string }>;
  skillExists(name: string, userId: string): boolean;
  validateWebhookUrl(url: string): { valid: boolean; error?: string };
  workingDirectoryFor(userId: string): string | undefined;
  isAdmin(userId: string): boolean;
  /**
   * Admin acceptance. A write for a user without it is refused: every store
   * setter re-creates a missing record as accepted, so a settings write would
   * otherwise undo an admin's deny (design review P1).
   */
  isAccepted(userId: string): boolean;
}

// The dashboard's words for the levels (its EFFORT_LABELS): one name per level on every page.
const EFFORT_LABELS: Record<string, string> = {
  low: '낮음',
  medium: '보통',
  high: '높음',
  xhigh: '매우 높음',
  max: '최대',
  ultra: '울트라',
  persistent: '지속',
};
// What each level shows, first; the Slack value in brackets.
const VERBOSITY_LABELS: Record<string, string> = {
  minimal: '결과만 (minimal)',
  compact: '요약 (compact)',
  detail: '도구 호출까지 (detail)',
  verbose: '전부 (verbose)',
};
const TELEGRAM_CHAT_ID = /^-?\d{1,20}$/;
const DISPLAY_LANGUAGE_OPTIONS: SettingOption[] = [
  { value: 'ko', label: '한국어', description: '기본값입니다.' },
  { value: 'en', label: 'English', description: 'Dashboard, Slack thread and answers in English.' },
];
const DASHBOARD_MODE_OPTIONS: SettingOption[] = [
  {
    value: 'minimal',
    label: '미니멀',
    description: '보드와, 상세 카드의 작업 목록과 대화 · 작업 로그 탭만 보여 줍니다.',
  },
  { value: 'advanced', label: '어드밴스드', description: '통계, 토큰, 에이전트 트리, 작업 로그까지 모두 보여 줍니다.' },
];
// The three layouts of .prd/20 §5 — one number for both modes; each option says what it is in each.
const DASHBOARD_PLAN_OPTIONS: SettingOption[] = [
  {
    value: '1',
    label: '1안 (기본)',
    description:
      '미니멀 결과 우선: 현재 작업 · 산출물 · PR · 비용 · 모델, 펼치면 링크와 모델 전환. 어드밴스드 정리: 지금 화면에서 중복 별 버튼을 빼고 모델을 더함.',
  },
  {
    value: '2',
    label: '2안',
    description:
      '미니멀 진행 우선: 진행 n/m · 요약, 펼치면 작업 창, 상세에 서브에이전트 탭. 어드밴스드 원본: 바꾸기 전 화면 그대로.',
  },
  {
    value: '3',
    label: '3안',
    description:
      '미니멀 한눈에: 제목 · 상태 · 비용 · 모델만, 상세의 작업은 한 줄. 어드밴스드 압축: 숫자는 바닥 줄로, 펼치면 조작만, 상세는 접혀서 열림.',
  },
];

/**
 * Every `UserSettingsStore` mutator a Slack surface (`src/slack/**`) calls,
 * mapped to the registry key that exposes it, or to why it is not a personal
 * setting. Pinned by `user-settings-registry.slack-coverage.test.ts`.
 */
export const SLACK_SETTER_COVERAGE: Readonly<Record<string, SettingKey | { excluded: string }>> = {
  setUserDefaultModel: 'defaultModel',
  setUserDefaultEffort: 'defaultEffort',
  setUserDefaultLogVerbosity: 'logVerbosity',
  setUserSessionTheme: 'sessionTheme',
  setUserPersona: 'persona',
  patchNotification: 'notifySlackDm',
  setUserAutoGoalEnabled: 'autoGoal',
  toggleUserAutoGoalEnabled: 'autoGoal',
  setUserGoalMaxContinuations: 'goalMaxContinuations',
  setUserAutoskills: 'autoskills',
  addUserAutoskill: 'autoskills',
  removeUserAutoskill: 'autoskills',
  setUserEmail: 'email',
  setUserRating: 'rating',
  setPendingRatingChange: 'rating',
  changeUserRating: 'rating',
  setUserPermissionMode: 'permissionMode',
  setUserEpicTasks: 'epicTasks',
  setUserProjects: 'projects',
  setUserDisplayLanguage: 'displayLanguage',
  setUserSandboxDisabled: 'sandbox',
  setUserNetworkDisabled: 'sandboxNetwork',
  setUserTrustedInstructors: 'trustedInstructors',
  addUserTrustedInstructor: 'trustedInstructors',
  clearUserCompactThreshold: {
    excluded: 'deprecated: `compact-threshold` only clears it and moves the value onto the session',
  },
  setUserEpicCostLimitUsd: {
    excluded: 'E4 ③ — read by the epic cost cap; shown and edited with the epic lane (E4 ⑨), no Slack command yet',
  },
  setUserDefaultRunNode: {
    excluded:
      '#1535 — the default run location: the settings page Nodes tab sets it (`PUT /api/remote-nodes/default-location`), only on a host with both remote-node switches on',
  },
  acceptUser: { excluded: 'admin action on another user (accept / deny), not a personal setting' },
  settlePendingUser: { excluded: 'admin decision on a pending sign-up (accept / deny), not a personal setting' },
  removeUserSettings: { excluded: 'admin action on another user (deny), not a personal setting' },
  createPendingUser: { excluded: 'onboarding bookkeeping, not a personal setting' },
  ensureUserExists: { excluded: 'onboarding bookkeeping, not a personal setting' },
  updateUserJiraInfo: { excluded: 'synced from the Jira mapping file, not user-editable' },
  setUserSlackDisplayName: { excluded: 'synced from the Slack profile, not user-editable' },
  consumePendingRatingChange: { excluded: 'read-and-clear by the prompt builder, not a write path' },
};

/** Slack card text → plain sentence for the page (drop mrkdwn markers). */
function plain(text: string): string {
  return text.replace(/[`*_]/g, '').trim();
}

async function viaApply(fn: ApplyFn, userId: string, value: string): Promise<void> {
  const r = await fn({ userId, value });
  if (!r.ok) {
    throw new SettingsError(400, plain([r.summary, r.description].filter(Boolean).join(' — ')));
  }
}

function expectString(value: unknown, key: SettingKey): string {
  if (typeof value !== 'string') throw new SettingsError(400, `${key}: 문자열이어야 합니다`);
  if (value.length > 2000) throw new SettingsError(400, `${key}: 너무 깁니다`);
  return value;
}

function expectBoolean(value: unknown, key: SettingKey): boolean {
  if (typeof value !== 'boolean') throw new SettingsError(400, `${key}: true 또는 false여야 합니다`);
  return value;
}

export interface SettingsRegistry {
  read(userId: string): SettingsSnapshot;
  write(userId: string, key: string, value: unknown): Promise<SettingView>;
  /** The user's surface layouts for the editor and the dashboard (.prd/21). */
  readLayout(userId: string): LayoutSnapshot;
  /**
   * Replace the user's surface layouts — checked (400) and only for an accepted user (403). A document without the
   * detail card's place keeps the saved one: the place has its own writer (writePanelPlace), so a whole-document save
   * from an editor loaded before a drag on the dashboard does not move the card back.
   */
  writeLayout(userId: string, doc: unknown): LayoutSnapshot;
  /**
   * Set only the detail card's place (side · lock, SSOT 2026-11-19) — checked (400), accepted users only (403). The
   * fields it names replace the stored ones; the others stay (a dashboard move names the side only).
   */
  writePanelPlace(userId: string, place: unknown): LayoutSnapshot;
}

export function createSettingsRegistry(deps: SettingsRegistryDeps): SettingsRegistry {
  const { store } = deps;

  function assertAccepted(userId: string): void {
    if (!deps.isAccepted(userId)) throw new SettingsError(403, '관리자 승인을 받은 뒤에 설정을 바꿀 수 있습니다');
  }

  function view(userId: string, key: SettingKey): SettingView {
    const isAdmin = deps.isAdmin(userId);
    switch (key) {
      case 'defaultModel': {
        const value = store.getUserDefaultModel(userId);
        const models = deps.listModels(userId);
        const options = models.map((m) => ({ value: m.nickname, label: m.label, description: m.model }));
        const current = models.find((m) => m.model === value);
        if (!current) options.unshift({ value, label: store.getModelDisplayName(value), description: value });
        return {
          key,
          group: 'model',
          label: '기본 모델',
          description: '새 세션이 쓰는 모델입니다. 진행 중인 세션은 세션 카드나 패널에서 바꿉니다.',
          kind: 'choice',
          value: current ? current.nickname : value,
          defaultValue: deps.defaults.model,
          modified: value !== deps.defaults.model,
          options,
          allowCustom: true,
          editable: true,
          slackCommand: 'model set <모델>',
        };
      }
      case 'defaultEffort': {
        const value = store.getUserDefaultEffort(userId);
        // Only the levels the default model runs (a model change fits the effort to them).
        const levels = deps.effortMenu?.(store.getUserDefaultModel(userId)) ?? deps.effortLevels;
        return {
          key,
          group: 'model',
          label: '기본 추론 강도',
          description: '새 세션의 추론 강도입니다. 높을수록 느리고 토큰을 더 씁니다.',
          kind: 'choice',
          value,
          defaultValue: deps.defaults.effort,
          modified: value !== deps.defaults.effort,
          options: levels.map((l) => ({ value: l, label: EFFORT_LABELS[l] ?? l })),
          editable: true,
          slackCommand: `effort <${deps.effortLevels.join('|')}>`,
        };
      }
      case 'logVerbosity': {
        const value = store.getUserDefaultLogVerbosity(userId);
        return {
          key,
          group: 'output',
          label: '출력 상세도',
          description: '스레드에 도구 호출과 중간 과정을 얼마나 보여줄지 정합니다.',
          kind: 'choice',
          value,
          defaultValue: deps.defaults.verbosity,
          modified: value !== deps.defaults.verbosity,
          options: deps.verbosityLevels.map((l) => ({ value: l, label: VERBOSITY_LABELS[l] ?? l })),
          editable: true,
          slackCommand: 'verbosity <minimal|compact|detail|verbose>',
        };
      }
      case 'sessionTheme': {
        const value = store.getUserSessionTheme(userId);
        return {
          key,
          group: 'output',
          label: '스레드 헤더 테마',
          description:
            'Slack 턴 종료 카드의 모양입니다. 스레드 헤더는 대시보드 화면 › 스레드 카드가 "서버 슬랙 테마"일 때 이 테마를 씁니다.',
          kind: 'choice',
          value,
          defaultValue: deps.defaults.theme,
          modified: value !== deps.defaults.theme,
          options: Object.entries(deps.themes).map(([id, name]) => ({ value: id, label: `${id} · ${name}` })),
          editable: true,
          slackCommand: 'theme <default|compact|minimal>',
        };
      }
      case 'persona': {
        const value = store.getUserPersona(userId);
        return {
          key,
          group: 'output',
          label: '페르소나',
          description: '에이전트의 말투와 판단 기준입니다. 새 세션부터 적용됩니다.',
          kind: 'choice',
          value,
          defaultValue: 'default',
          modified: value !== 'default',
          options: deps.listPersonas().map((p) => ({ value: p, label: p })),
          editable: true,
          slackCommand: 'persona set <이름>',
        };
      }
      case 'notifySlackDm': {
        const value = !!store.getUserSettings(userId)?.notification?.slackDm;
        return {
          key,
          group: 'notify',
          label: 'Slack DM 알림',
          description: '턴이 끝나면 Slack DM으로 알립니다.',
          kind: 'toggle',
          value,
          defaultValue: false,
          modified: value,
          editable: true,
          slackCommand: 'notify on|off',
        };
      }
      case 'notifyTelegram': {
        const value = store.getUserSettings(userId)?.notification?.telegramChatId ?? '';
        return {
          key,
          group: 'notify',
          label: '텔레그램 Chat ID',
          description: '숫자 Chat ID를 넣으면 턴 종료를 텔레그램으로도 알립니다. 비우면 해제됩니다.',
          kind: 'text',
          value,
          defaultValue: '',
          modified: value !== '',
          editable: true,
          slackCommand: 'notify telegram <chat_id> | notify telegram off',
        };
      }
      case 'notifyWebhook': {
        const value = store.getUserSettings(userId)?.notification?.webhookUrl ?? '';
        return {
          key,
          group: 'notify',
          label: '웹훅 URL',
          description: 'HTTPS 주소만 받습니다. 내부망 주소는 거부됩니다. 비우면 삭제됩니다.',
          kind: 'text',
          value,
          defaultValue: '',
          modified: value !== '',
          editable: true,
          slackCommand: 'webhook register <url> | webhook remove',
        };
      }
      case 'epicTasks': {
        const value = store.getUserEpicTasks(userId);
        return {
          key,
          group: 'account',
          label: '에픽 작업 (실험)',
          description:
            '대시보드에서 에픽 작업을 만들 수 있습니다. 에픽은 계획을 세우고 하위 작업을 맡깁니다. 이미 만든 에픽은 꺼도 그대로입니다.',
          kind: 'toggle',
          value,
          defaultValue: false,
          modified: value,
          editable: true,
          slackCommand: 'epictasks on|off',
        };
      }
      case 'projects': {
        const value = store.getUserProjects(userId);
        return {
          key,
          group: 'account',
          label: '프로젝트 (실험)',
          description:
            '대시보드에서 프로젝트를 만들고, 프로젝트마다 지침과 메모리를 따로 둡니다. 꺼도 만든 프로젝트와 메모리는 남고, 속한 작업은 스레드에서 그대로 이어집니다.',
          kind: 'toggle',
          value,
          defaultValue: false,
          modified: value,
          editable: true,
          slackCommand: 'projects on|off',
        };
      }
      case 'displayLanguage': {
        const value = store.getUserDisplayLanguage(userId);
        return {
          key,
          group: 'output',
          label: '표시 언어',
          description:
            '대시보드, 슬랙 스레드의 봇 문구, 모델의 답변이 쓰는 언어입니다. 대시보드 오른쪽 위 en / ko 토글과 같은 설정입니다.',
          kind: 'choice',
          value,
          defaultValue: 'ko',
          modified: value !== 'ko',
          options: DISPLAY_LANGUAGE_OPTIONS,
          editable: true,
          slackCommand: 'lang ko|en',
        };
      }
      case 'dashboardMode': {
        const value = store.getUserDashboardMode(userId);
        return {
          key,
          group: 'dashboard',
          label: '화면 모드',
          description: '대시보드 오른쪽 위 어드밴스드 버튼과 같은 설정입니다.',
          kind: 'choice',
          value,
          defaultValue: 'minimal',
          modified: value !== 'minimal',
          options: DASHBOARD_MODE_OPTIONS,
          editable: true,
        };
      }
      case 'dashboardPlan': {
        const value = store.getUserDashboardPlan(userId);
        return {
          key,
          group: 'dashboard',
          label: '화면 구성안',
          description:
            '화면에 무엇을 보여 줄지 고르는 안입니다. 1안: 미니멀 결과 우선 · 어드밴스드 정리(기본). 2안: 미니멀 진행 우선 · 어드밴스드 원본(바꾸기 전 화면). 3안: 미니멀 한눈에 · 어드밴스드 압축.',
          kind: 'choice',
          value,
          defaultValue: '1',
          modified: value !== '1',
          options: DASHBOARD_PLAN_OPTIONS,
          editable: true,
        };
      }
      case 'autoGoal': {
        const value = store.getUserAutoGoalEnabled(userId);
        return {
          key,
          group: 'goal',
          label: '자동 목표',
          description: '목표가 없는 세션에서 다음 지시를 자동으로 목표로 삼습니다.',
          kind: 'toggle',
          value,
          defaultValue: false,
          modified: value,
          editable: true,
          slackCommand: 'goal auto on|off',
        };
      }
      case 'goalMaxContinuations': {
        const stored = store.getUserGoalMaxContinuations(userId);
        const value = stored ?? deps.defaults.goalMaxContinuations;
        return {
          key,
          group: 'goal',
          label: '목표 자동 연속 최대 횟수',
          description:
            '새 목표가 스스로 이어갈 수 있는 최대 턴 수입니다. 진행 중인 목표는 아래 Slack 명령으로 바꿉니다.',
          kind: 'number',
          value,
          defaultValue: deps.defaults.goalMaxContinuations,
          modified: stored !== undefined && stored !== deps.defaults.goalMaxContinuations,
          min: deps.goalMaxBounds.min,
          max: deps.goalMaxBounds.max,
          editable: true,
          slackCommand: 'goal max <N>',
        };
      }
      case 'autoskills': {
        const value = store.getUserAutoskills(userId);
        return {
          key,
          group: 'skills',
          label: '자동 스킬',
          description: `모든 새 세션에 자동으로 넣을 스킬입니다. 최대 ${deps.maxAutoskills}개.`,
          kind: 'list',
          value,
          defaultValue: [],
          modified: value.length > 0,
          options: deps.listSkills(userId).map((s) => ({
            value: s.name,
            label: s.name,
            ...(s.description ? { description: s.description } : {}),
          })),
          maxItems: deps.maxAutoskills,
          editable: true,
          slackCommand: 'set autoskill <a, b> | set autoskill clear',
        };
      }
      case 'email': {
        const value = store.getUserEmail(userId) ?? '';
        return {
          key,
          group: 'account',
          label: '이메일',
          description: '커밋과 PR의 Co-Authored-By에 쓰입니다. 비우면 삭제됩니다.',
          kind: 'text',
          value,
          defaultValue: '',
          modified: false,
          editable: true,
          slackCommand: 'set email <주소>',
        };
      }
      case 'rating': {
        const value = store.getUserRating(userId);
        return {
          key,
          group: 'account',
          label: '모델 평가 점수',
          description: '에이전트에게 전하는 만족도(0–10)입니다. 바뀌면 다음 메시지에서 에이전트가 알게 됩니다.',
          kind: 'number',
          value,
          defaultValue: 5,
          modified: value !== 5,
          min: 0,
          max: 10,
          editable: true,
          slackCommand: 'rate + | rate -',
        };
      }
      case 'workingDirectory': {
        const value = deps.workingDirectoryFor(userId) ?? '';
        return {
          key,
          group: 'account',
          label: '작업 디렉터리',
          description: '사용자마다 고정된 경로입니다. 바꿀 수 없습니다.',
          kind: 'readonly',
          value,
          modified: false,
          editable: false,
          lockedReason: '사용자별로 고정된 경로입니다.',
          slackCommand: 'cwd',
        };
      }
      case 'permissionMode': {
        const value = store.getUserPermissionMode(userId);
        const options: SettingOption[] = [
          { value: 'auto', label: '자동 (권장)', description: '위험한 도구는 실행 전에 확인합니다.' },
          { value: 'bypass', label: '확인 없이 실행', description: '모든 도구를 확인 없이 실행합니다.' },
        ];
        if (value === 'legacy') options.push({ value: 'legacy', label: 'legacy', description: '이전 방식' });
        return {
          key,
          group: 'permissions',
          label: '권한 모드',
          description: '확인 없이 실행하면 에이전트가 파일 삭제나 배포 명령도 묻지 않고 실행합니다.',
          kind: 'choice',
          value,
          defaultValue: 'auto',
          modified: value !== 'auto',
          options,
          editable: true,
          danger: true,
          slackCommand: 'bypass on|off',
        };
      }
      case 'sandbox': {
        const value = !store.getUserSandboxDisabled(userId);
        return {
          key,
          group: 'permissions',
          label: '샌드박스',
          description:
            '끄면 Bash 명령이 격리 없이 실행됩니다. 다음 메시지부터 적용됩니다. 프로젝트 작업은 그대로 샌드박스 안에서 실행합니다.',
          kind: 'toggle',
          value,
          defaultValue: true,
          modified: !value,
          editable: isAdmin,
          adminOnly: true,
          ...(isAdmin ? {} : { lockedReason: '관리자만 바꿀 수 있습니다.' }),
          danger: true,
          slackCommand: 'sandbox on|off',
        };
      }
      case 'sandboxNetwork': {
        const value = !store.getUserNetworkDisabled(userId);
        return {
          key,
          group: 'permissions',
          label: '네트워크 허용 목록',
          description: '켜면 샌드박스 안의 아웃바운드 접속을 개발용 도메인으로 제한합니다.',
          kind: 'toggle',
          value,
          defaultValue: true,
          modified: !value,
          editable: true,
          danger: true,
          slackCommand: 'sandbox network on|off',
        };
      }
      case 'trustedInstructors': {
        const entries = store.getUserTrustedInstructors(userId);
        return {
          key,
          group: 'permissions',
          label: '항상 승인하는 사람',
          description:
            '내 작업 스레드에 이 사람들이 보낸 지시는 승인을 묻지 않고 바로 실행됩니다. 다른 사람의 지시 승인 요청에서 "이 사람의 지시 항상 승인"을 누르면 여기에 더해집니다. 빼면 다음 지시부터 다시 묻습니다.',
          kind: 'list',
          value: entries.map((e) => e.userId),
          defaultValue: [],
          modified: entries.length > 0,
          options: entries.map((e) => ({ value: e.userId, label: e.name || e.userId })),
          removeOnly: true,
          editable: true,
        };
      }
    }
  }

  const ORDER: SettingKey[] = [
    'defaultModel',
    'defaultEffort',
    'logVerbosity',
    'sessionTheme',
    'persona',
    'displayLanguage',
    'notifySlackDm',
    'notifyTelegram',
    'notifyWebhook',
    'autoGoal',
    'goalMaxContinuations',
    'autoskills',
    'email',
    'rating',
    'workingDirectory',
    'epicTasks',
    'projects',
    'permissionMode',
    'sandbox',
    'sandboxNetwork',
    'trustedInstructors',
    'dashboardMode',
    'dashboardPlan',
  ];

  async function apply(userId: string, key: SettingKey, value: unknown): Promise<void> {
    switch (key) {
      case 'defaultModel': {
        // A representative nickname (what the menus offer, e.g. grok[1m]) is
        // saved as the model id it stands for — the /z model resolver does not
        // know every nickname (grok[1m] → grok-4.7 lives in model-switch).
        const input = expectString(value, key).trim();
        const rep = deps.listModels(userId).find((m) => m.nickname === input);
        const choice = await deps.resolveModel(rep ? rep.model : input);
        if (!choice.ok) {
          throw new SettingsError(400, plain([choice.summary, choice.description].filter(Boolean).join(' — ')));
        }
        // The resolution may have waited on a catalog refresh: an admin deny in
        // that window must win — every setter re-creates a missing record as
        // accepted, so check again right before the synchronous save.
        assertAccepted(userId);
        store.setUserDefaultModel(userId, choice.modelId);
        // The default effort follows the model: a level it does not run becomes
        // the nearest one it does (the runtime clamp's rule).
        const menu = deps.effortMenu?.(choice.modelId);
        const effort = store.getUserDefaultEffort(userId);
        if (menu && menu.length > 0 && !menu.includes(effort)) {
          const fitted = store.resolveEffortInput(clampEffortToSupported(menu, effort));
          if (fitted) store.setUserDefaultEffort(userId, fitted);
        }
        return;
      }
      case 'defaultEffort': {
        const effort = store.resolveEffortInput(expectString(value, key));
        if (!effort) throw new SettingsError(400, `effort는 ${deps.effortLevels.join(', ')} 중 하나여야 합니다`);
        const model = store.getUserDefaultModel(userId);
        const menu = deps.effortMenu?.(model);
        if (menu && menu.length > 0 && !menu.includes(effort)) {
          throw new SettingsError(
            400,
            `${store.getModelDisplayName(model)}은(는) effort ${effort}를 지원하지 않습니다 — ${menu.join(', ')} 중 하나`,
          );
        }
        store.setUserDefaultEffort(userId, effort);
        return;
      }
      case 'logVerbosity':
        return viaApply(deps.apply.verbosity, userId, expectString(value, key));
      case 'sessionTheme':
        return viaApply(deps.apply.theme, userId, expectString(value, key));
      case 'persona':
        return viaApply(deps.apply.persona, userId, expectString(value, key));
      case 'notifySlackDm':
        return viaApply(deps.apply.notify, userId, expectBoolean(value, key) ? 'dm_on' : 'dm_off');
      case 'notifyTelegram': {
        const id = expectString(value, key).trim();
        if (!id) return viaApply(deps.apply.notify, userId, 'tg_clear');
        if (!TELEGRAM_CHAT_ID.test(id)) throw new SettingsError(400, 'Chat ID는 숫자만 받습니다 (그룹은 앞에 -)');
        store.patchNotification(userId, { telegramChatId: id });
        return;
      }
      case 'notifyWebhook': {
        const url = expectString(value, key).trim();
        if (!url) {
          store.patchNotification(userId, { webhookUrl: undefined });
          return;
        }
        const v = deps.validateWebhookUrl(url);
        if (!v.valid) throw new SettingsError(400, v.error || '웹훅 URL을 쓸 수 없습니다');
        store.patchNotification(userId, { webhookUrl: url });
        return;
      }
      case 'autoGoal':
        store.setUserAutoGoalEnabled(userId, expectBoolean(value, key));
        return;
      case 'epicTasks':
        store.setUserEpicTasks(userId, expectBoolean(value, key));
        return;
      case 'projects':
        store.setUserProjects(userId, expectBoolean(value, key));
        return;
      case 'displayLanguage': {
        const lang = typeof value === 'string' ? parseDisplayLang(value) : null;
        if (!lang) throw new SettingsError(400, 'displayLanguage는 ko 또는 en이어야 합니다');
        store.setUserDisplayLanguage(userId, lang);
        return;
      }
      case 'dashboardMode': {
        const mode = expectString(value, key);
        if (mode !== 'minimal' && mode !== 'advanced') {
          throw new SettingsError(400, 'dashboardMode는 minimal 또는 advanced여야 합니다');
        }
        store.setUserDashboardMode(userId, mode);
        return;
      }
      case 'dashboardPlan': {
        const plan = expectString(value, key);
        if (plan !== '1' && plan !== '2' && plan !== '3') {
          throw new SettingsError(400, 'dashboardPlan은 1, 2, 3 중 하나여야 합니다');
        }
        store.setUserDashboardPlan(userId, plan);
        return;
      }
      case 'goalMaxContinuations': {
        let n: number;
        try {
          n = deps.validateGoalMax(value);
        } catch (e) {
          throw new SettingsError(400, `${(e as Error).message} (${deps.goalMaxBounds.min}–${deps.goalMaxBounds.max})`);
        }
        store.setUserGoalMaxContinuations(userId, n);
        return;
      }
      case 'autoskills': {
        if (!Array.isArray(value) || value.some((s) => typeof s !== 'string')) {
          throw new SettingsError(400, 'autoskills: 스킬 이름 목록이어야 합니다');
        }
        const names = [...new Set((value as string[]).map((s) => s.trim()).filter(Boolean))];
        if (names.length > deps.maxAutoskills) {
          throw new SettingsError(400, `자동 스킬은 최대 ${deps.maxAutoskills}개입니다`);
        }
        const unknown = names.filter((n) => !deps.skillExists(n, userId));
        if (unknown.length) throw new SettingsError(400, `찾을 수 없는 스킬: ${unknown.join(', ')}`);
        store.setUserAutoskills(userId, names);
        return;
      }
      case 'email': {
        const email = expectString(value, key).trim();
        return viaApply(deps.apply.email, userId, email || 'clear');
      }
      case 'rating': {
        if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 10) {
          throw new SettingsError(400, '평가 점수는 0–10 정수입니다');
        }
        store.changeUserRating(userId, value);
        return;
      }
      case 'workingDirectory':
        throw new SettingsError(400, '작업 디렉터리는 사용자별로 고정되어 바꿀 수 없습니다');
      case 'permissionMode':
        return viaApply(deps.apply.permissionMode, userId, expectString(value, key));
      case 'sandbox':
        // applySandbox enforces the admin gate itself (`isAdminUser`), like Slack.
        return viaApply(deps.apply.sandbox, userId, expectBoolean(value, key) ? 'on' : 'off');
      case 'sandboxNetwork':
        return viaApply(deps.apply.sandbox, userId, expectBoolean(value, key) ? 'network_on' : 'network_off');
      case 'trustedInstructors': {
        // Remove only (#767): the kept people stay exactly as saved; nobody is added here.
        if (!Array.isArray(value) || value.some((v) => typeof v !== 'string')) {
          throw new SettingsError(400, `${key}: 사용자 ID 목록이어야 합니다`);
        }
        const current = store.getUserTrustedInstructors(userId);
        const known = new Set(current.map((e) => e.userId));
        if (value.some((v) => !known.has(v))) {
          throw new SettingsError(
            400,
            '항상 승인할 사람은 지시 승인 요청에서만 더할 수 있습니다 — 여기서는 뺄 수만 있습니다',
          );
        }
        const keep = new Set(value);
        store.setUserTrustedInstructors(
          userId,
          current.filter((e) => keep.has(e.userId)),
        );
        return;
      }
    }
  }

  return {
    read(userId) {
      return {
        userId,
        isAdmin: deps.isAdmin(userId),
        accepted: deps.isAccepted(userId),
        groups: SETTING_GROUPS,
        settings: ORDER.map((k) => view(userId, k)),
      };
    },
    readLayout(userId) {
      return {
        userId,
        accepted: deps.isAccepted(userId),
        doc: store.getUserDashboardLayout(userId),
        plan: store.getUserDashboardPlan(userId),
        mode: store.getUserDashboardMode(userId),
        builtins: BUILTIN_PRESETS,
        catalog: LAYOUT_CATALOG,
      };
    },
    writeLayout(userId, input) {
      let doc: DashboardLayoutDoc;
      try {
        doc = normalizeLayoutDoc(input);
      } catch (e) {
        if (e instanceof LayoutError) throw new SettingsError(400, e.message);
        throw e;
      }
      assertAccepted(userId);
      const kept = store.getUserDashboardLayout(userId).panel;
      if (!doc.panel) {
        if (kept) doc.panel = kept;
      } else {
        // A document that names a place (an older editor) is a place write: the next revision, never the client's.
        doc.panel = { side: doc.panel.side, locked: doc.panel.locked, rev: (kept?.rev ?? 0) + 1 };
      }
      store.setUserDashboardLayout(userId, doc);
      return this.readLayout(userId);
    },
    writePanelPlace(userId, place) {
      try {
        // Checked by normalizeLayoutDoc's own rule, before anything is read or written (400 before 403).
        normalizeLayoutDoc({ v: 1, panel: place });
      } catch (e) {
        if (e instanceof LayoutError) throw new SettingsError(400, e.message);
        throw e;
      }
      assertAccepted(userId);
      // What the write names over what is stored: a dashboard move names the side only, so a lock set meanwhile on
      // the settings page stays. The revision is the server's: the stored one plus one (a client's is ignored).
      const doc = store.getUserDashboardLayout(userId);
      const { rev: _clientRev, ...named } = place as Record<string, unknown>;
      const merged = normalizeLayoutDoc({ v: 1, panel: { side: doc.panel?.side, locked: doc.panel?.locked, ...named } })
        .panel as PanelPlace;
      const panel: PanelPlace = { side: merged.side, locked: merged.locked, rev: (doc.panel?.rev ?? 0) + 1 };
      store.setUserDashboardLayout(userId, { ...doc, panel });
      return this.readLayout(userId);
    },
    async write(userId, key, value) {
      if (!(ORDER as string[]).includes(key)) throw new SettingsError(400, `알 수 없는 설정: ${key}`);
      assertAccepted(userId);
      const k = key as SettingKey;
      const before = view(userId, k);
      if (!before.editable) throw new SettingsError(403, before.lockedReason || '바꿀 수 없는 설정입니다');
      await apply(userId, k, value);
      return view(userId, k);
    },
  };
}
