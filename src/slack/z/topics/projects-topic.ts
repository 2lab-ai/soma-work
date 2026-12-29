/**
 * `/z projects` Block Kit topic — the per-user switch for the dashboard's projects (experimental, off by default).
 *
 * Off closes the project pages and starts no task in a project; it lets nothing loose: a task that is in a project
 * stays there, with the project's memory instead of its owner's, and answers in its thread as before.
 *
 * Only an accepted user can turn it on, as `/z epictasks`: the store's setters create a missing record as accepted.
 */

import { userSettingsStore } from '../../../user-settings-store';
import type { ApplyResult, RenderResult, ZTopicBinding } from '../../actions/z-settings-actions';
import { buildSettingCard } from '../ui-builder';
import { parseOnOffValue } from './epictasks-topic';

const ON_DESCRIPTION = '대시보드에서 프로젝트를 만들고, 프로젝트마다 지침과 메모리를 따로 둘 수 있습니다.';
const OFF_DESCRIPTION = '대시보드에 프로젝트 화면이 없습니다.';

export async function renderProjectsCard(args: { userId: string; issuedAt: number }): Promise<RenderResult> {
  const on = userSettingsStore.getUserProjects(args.userId);
  const blocks = buildSettingCard({
    topic: 'projects',
    icon: '🗂️',
    title: '프로젝트 (실험)',
    currentLabel: on ? 'ON' : 'OFF',
    currentDescription: on ? ON_DESCRIPTION : OFF_DESCRIPTION,
    options: [
      { id: 'on', label: '✅ ON', description: '프로젝트 쓰기' },
      { id: 'off', label: '❌ OFF', description: '프로젝트 화면 닫기 (기본)' },
    ],
    additionalCommands: [
      '`/z projects on|off` — 켜기/끄기',
      '_꺼도 만든 프로젝트와 메모리는 남습니다. 프로젝트에 속한 작업은 스레드에서 그대로 이어집니다._',
    ],
    issuedAt: args.issuedAt,
  });
  return { text: `🗂️ 프로젝트 (${on ? 'ON' : 'OFF'})`, blocks };
}

export async function applyProjects(args: { userId: string; value: string }): Promise<ApplyResult> {
  const enabled = parseOnOffValue(args.value);
  if (enabled === null) {
    return { ok: false, summary: `❌ \`on\` 또는 \`off\`만 받습니다: \`${args.value}\`` };
  }
  if (userSettingsStore.getUserSettings(args.userId)?.accepted !== true) {
    return { ok: false, summary: '🚫 관리자 승인을 받은 뒤에 바꿀 수 있습니다.' };
  }
  try {
    userSettingsStore.setUserProjects(args.userId, enabled);
  } catch (error) {
    return { ok: false, summary: '❌ 저장 실패', description: (error as Error).message };
  }
  return enabled
    ? { ok: true, summary: '🗂️ 프로젝트: ON', description: ON_DESCRIPTION }
    : { ok: true, summary: '🗂️ 프로젝트: OFF', description: OFF_DESCRIPTION };
}

export function createProjectsTopicBinding(): ZTopicBinding {
  return {
    topic: 'projects',
    apply: (args) => applyProjects({ userId: args.userId, value: args.value }),
    renderCard: (args) => renderProjectsCard({ userId: args.userId, issuedAt: args.issuedAt }),
  };
}
