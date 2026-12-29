/**
 * `/z sandbox` Block Kit topic.
 *
 * Sandbox on/off plus network allowlist toggle.
 * - Sandbox on/off is admin-only; enforcement lives in `applySandbox`.
 * - Network allowlist is user-wide (any user may toggle).
 */

import { isAdminUser } from '../../../admin-utils';
import { getSandboxOffAllowed } from '../../../config';
import { isSandboxOffInEffect } from '../../../sandbox/admin-sandbox-profile';
import { DEV_DOMAIN_ALLOWLIST } from '../../../sandbox/dev-domain-allowlist';
import { userSettingsStore } from '../../../user-settings-store';
import type { ApplyResult, RenderResult, ZTopicBinding } from '../../actions/z-settings-actions';
import { buildSettingCard } from '../ui-builder';

export async function renderSandboxCard(args: { userId: string; issuedAt: number }): Promise<RenderResult> {
  const { userId, issuedAt } = args;
  const offRequested = userSettingsStore.getUserSandboxDisabled(userId);
  const networkDisabled = userSettingsStore.getUserNetworkDisabled(userId);
  const admin = isAdminUser(userId);
  // The state sessions actually run with (env-access WU2, #1210): off only for an admin, on a host that
  // allows it.
  const sandboxDisabled = isSandboxOffInEffect({
    isAdmin: admin,
    requested: offRequested,
    hostAllows: getSandboxOffAllowed(),
  });

  const currentLabel = sandboxDisabled ? 'OFF' : 'ON';

  const sandboxLine = sandboxDisabled
    ? '• Sandbox: `OFF` — bash runs without isolation; a project’s tasks stay in the sandbox'
    : offRequested && admin
      ? '• Sandbox: `ON` — off was requested, but this host runs admins in the admin sandbox (`SOMA_SANDBOX_OFF_ALLOWED` is not set)'
      : admin
        ? '• Sandbox: `ON` — admin sandbox: every domain, gh and local servers; it reads and writes only your work area (session folder, `/tmp/<your id>`, your data) and the code it runs'
        : '• Sandbox: `ON` — bash runs in an isolated environment';

  let networkLine: string;
  if (admin && !sandboxDisabled) {
    // The admin profile allows every domain; the allowlist toggle does not apply to it.
    networkLine = '• Network: every domain (admin sandbox) — the network allowlist toggle does not apply to admins';
  } else if (networkDisabled) {
    networkLine = sandboxDisabled
      ? '• Network allowlist: `OFF` _(stored; inactive while sandbox is OFF)_'
      : '• Network allowlist: `OFF` — sandboxed commands may reach every domain';
  } else {
    networkLine = sandboxDisabled
      ? '• Network allowlist: `ON` _(stored; inactive while sandbox is OFF)_'
      : `• Network allowlist: \`ON\` — outbound restricted to ${DEV_DOMAIN_ALLOWLIST.length} preset dev domains; others are refused`;
  }

  const currentDescription = [sandboxLine, networkLine].join('\n');

  const options: Array<{ id: string; label: string; description?: string; style?: 'danger' | 'primary' }> = [];
  if (admin) {
    options.push({
      id: 'on',
      label: '🛡️ Sandbox ON',
      description: '샌드박스 격리 활성화 (기본)',
    });
    // Off is offered only where it would take effect (`SOMA_SANDBOX_OFF_ALLOWED`, env-access WU2 #1210).
    if (getSandboxOffAllowed()) {
      options.push({
        id: 'off',
        label: '⚠️ Sandbox OFF',
        description: '⚠️ 샌드박스 격리 해제 (admin only, 이 호스트가 허용)',
        style: 'danger',
      });
    }
  }
  // Network allowlist toggles are user-wide.
  options.push({
    id: 'network_on',
    label: '🌐 Network allowlist ON',
    description: '아웃바운드 접근을 dev allowlist로 제한',
  });
  options.push({
    id: 'network_off',
    label: '🌐 Network allowlist OFF',
    description: '아웃바운드 제한 해제',
    style: 'danger',
  });

  const blocks = buildSettingCard({
    topic: 'sandbox',
    icon: '🛡️',
    title: 'Sandbox',
    currentLabel,
    currentDescription,
    options,
    additionalCommands: [
      '`/z sandbox set on|off` — 샌드박스 토글 (admin)',
      '`/z sandbox network set on|off` — 네트워크 allowlist 토글',
    ],
    issuedAt,
  });
  return {
    text: `🛡️ *Sandbox Status* (current: ${currentLabel})\n\n${sandboxLine}\n${networkLine}`,
    blocks,
  };
}

export async function applySandbox(args: { userId: string; value: string }): Promise<ApplyResult> {
  const { userId, value } = args;
  const normalized = value.toLowerCase();

  if (normalized === 'on' || normalized === 'off') {
    if (!isAdminUser(userId)) {
      return {
        ok: false,
        summary: '🚫 Admin only: sandbox on/off는 관리자만 변경 가능합니다.',
      };
    }
    const disable = normalized === 'off';
    if (disable && !getSandboxOffAllowed()) {
      // env-access WU2 (#1210): admins run in the admin sandbox; only the host's operator allows off.
      return {
        ok: false,
        summary: '🛡️ Sandbox stays ON — 이 호스트는 sandbox off를 허용하지 않습니다 (`SOMA_SANDBOX_OFF_ALLOWED`).',
        description:
          '어드민은 어드민 샌드박스에서 실행됩니다(모든 도메인·gh·로컬 서버 사용 가능, 읽기·쓰기는 내 작업 영역(세션 폴더·`/tmp/<유저 ID>`·내 데이터)과 실행 코드만). 홈의 패키지 캐시는 읽기 전용이니 설치 명령에 임시 디렉터리 캐시를 직접 지정하세요(`npm install --cache /tmp/<유저 ID>/npm` 또는 그 도구의 캐시 옵션). 끄기는 호스트 운영자가 `.env`에서만 허용합니다.',
      };
    }
    userSettingsStore.setUserSandboxDisabled(userId, disable);
    return {
      ok: true,
      summary: disable ? '⚠️ Sandbox → OFF' : '🛡️ Sandbox → ON',
      description: disable
        ? 'Bash 명령이 샌드박스 격리 없이 실행됩니다 (다음 메시지부터). 프로젝트 작업은 그대로 샌드박스 안에서 실행합니다.'
        : 'Bash 명령이 샌드박스에서 실행됩니다 (다음 메시지부터).',
    };
  }

  if (normalized === 'network_on' || normalized === 'network_off') {
    const disable = normalized === 'network_off';
    userSettingsStore.setUserNetworkDisabled(userId, disable);
    return {
      ok: true,
      summary: disable ? '🌐 Network allowlist → OFF' : '🌐 Network allowlist → ON',
      description: disable
        ? '아웃바운드 네트워크 제한이 해제되었습니다.'
        : '아웃바운드 네트워크가 dev allowlist로 제한됩니다.',
    };
  }

  return {
    ok: false,
    summary: `❌ Unknown sandbox value: \`${value}\``,
    description: '허용 값: `on`, `off`, `network_on`, `network_off`',
  };
}

export function createSandboxTopicBinding(): ZTopicBinding {
  return {
    topic: 'sandbox',
    apply: (args) => applySandbox({ userId: args.userId, value: args.value }),
    renderCard: (args) => renderSandboxCard({ userId: args.userId, issuedAt: args.issuedAt }),
  };
}
