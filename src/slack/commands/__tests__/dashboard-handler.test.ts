import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Mock modules before imports. The handler touches:
//   - web-server.getViewerBaseUrl (static base URL)
//   - oauth.issueSlackToken
//   - userSettingsStore.getUserSettings
// Each is stubbed so the test stays unit-scoped (no Fastify, no fs).

vi.mock('../../../conversation/web-server', () => ({
  getViewerBaseUrl: vi.fn(() => 'http://devbox-a:33000'),
}));

const mockIssueSlackToken = vi.fn();
vi.mock('../../../conversation/oauth', () => ({
  issueSlackToken: (...args: any[]) => mockIssueSlackToken(...args),
}));

const mockGetUserSettings = vi.fn();
vi.mock('../../../user-settings-store', () => ({
  userSettingsStore: {
    getUserSettings: (...args: any[]) => mockGetUserSettings(...args),
  },
}));

import { USER_STILL_PENDING_TEXT } from '@soma/slack/pipeline/session-initializer';
import { resetAdminUsersCache } from '../../../admin-utils';
import { DashboardHandler, NOT_APPROVED_TEXT } from '../dashboard-handler';
import type { CommandContext } from '../types';

function makeCtx(overrides: Partial<CommandContext> = {}): CommandContext {
  return {
    user: 'U_USER1',
    channel: 'C1',
    threadTs: 'thread1',
    text: 'dashboard',
    say: vi.fn().mockResolvedValue({ ts: 'msg_ts' }),
    ...overrides,
  };
}

describe('DashboardHandler (#704)', () => {
  let handler: DashboardHandler;

  beforeEach(() => {
    handler = new DashboardHandler();
    vi.stubEnv('ADMIN_USERS', 'U_ADMIN');
    resetAdminUsersCache();
    mockIssueSlackToken.mockReset();
    mockGetUserSettings.mockReset();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    resetAdminUsersCache();
  });

  describe('canHandle', () => {
    it('matches bare `dashboard`', () => {
      expect(handler.canHandle('dashboard')).toBe(true);
    });
    it('matches `/dashboard` slash form', () => {
      expect(handler.canHandle('/dashboard')).toBe(true);
    });
    it('is case-insensitive', () => {
      expect(handler.canHandle('DASHBOARD')).toBe(true);
    });
    it('ignores surrounding whitespace', () => {
      expect(handler.canHandle('  dashboard  ')).toBe(true);
    });
    it('does NOT match `dashboard foo` (subcommands unsupported)', () => {
      expect(handler.canHandle('dashboard status')).toBe(false);
    });
    it('does NOT match partial words', () => {
      expect(handler.canHandle('dashboards')).toBe(false);
      expect(handler.canHandle('mydashboard')).toBe(false);
    });
  });

  describe('execute', () => {
    it('issues a token keyed on Slack user id and replies with SSO URL', async () => {
      mockGetUserSettings.mockReturnValue({
        userId: 'U_USER1',
        accepted: true,
        slackName: 'Alice',
        email: 'alice@corp.com',
      });
      mockIssueSlackToken.mockReturnValue('signed.jwt.value');
      const ctx = makeCtx();

      const result = await handler.execute(ctx);

      expect(result.handled).toBe(true);
      expect(mockGetUserSettings).toHaveBeenCalledWith('U_USER1');
      expect(mockIssueSlackToken).toHaveBeenCalledWith({
        slackUserId: 'U_USER1',
        email: 'alice@corp.com',
        name: 'Alice',
      });

      const sayArg = (ctx.say as any).mock.calls[0][0];
      expect(sayArg.thread_ts).toBe('thread1');
      expect(sayArg.text).toContain('http://devbox-a:33000/auth/sso?token=signed.jwt.value');
      // URL-encode reserved characters if the signer ever returns any
      expect(sayArg.text).toMatch(/auth\/sso\?token=[^\s]+/);
    });

    it('falls back to placeholder email/name when settings are sparse', async () => {
      mockGetUserSettings.mockReturnValue({
        userId: 'U_USER1',
        accepted: true,
        // slackName missing
        // email missing
      });
      mockIssueSlackToken.mockReturnValue('signed.jwt');
      const ctx = makeCtx();

      await handler.execute(ctx);

      expect(mockIssueSlackToken).toHaveBeenCalledWith({
        slackUserId: 'U_USER1',
        email: 'U_USER1@slack.local',
        name: 'U_USER1',
      });
    });

    it('reports failure without leaking the exception', async () => {
      mockGetUserSettings.mockReturnValue({ userId: 'U_USER1', accepted: true });
      mockIssueSlackToken.mockImplementation(() => {
        throw new Error('signing exploded');
      });
      const ctx = makeCtx();

      const result = await handler.execute(ctx);

      expect(result.handled).toBe(true);
      const sayArg = (ctx.say as any).mock.calls[0][0];
      expect(sayArg.text).toContain('Failed to create a dashboard login link');
      expect(sayArg.text).not.toContain('signing exploded');
    });

    // #716 — ephemeral path: when ctx.postEphemeral is provided, the
    // handler MUST use it and MUST NOT fall back to say (which posts to
    // the public thread).
    it('uses postEphemeral when available and never calls say', async () => {
      mockGetUserSettings.mockReturnValue({ userId: 'U_USER1', accepted: true, slackName: 'Alice', email: 'a@x' });
      mockIssueSlackToken.mockReturnValue('signed.jwt');
      const postEphemeral = vi.fn().mockResolvedValue(undefined);
      const ctx = makeCtx({ postEphemeral });

      await handler.execute(ctx);

      expect(postEphemeral).toHaveBeenCalledTimes(1);
      const arg = postEphemeral.mock.calls[0][0];
      expect(arg.text).toContain('Dashboard login link');
      expect(arg.text).toContain('http://devbox-a:33000/auth/sso?token=signed.jwt');
      expect(ctx.say).not.toHaveBeenCalled();
    });
  });

  describe('who gets a link', () => {
    const linkFor = async (user: string, settings: unknown, admins = 'U_ADMIN') => {
      vi.stubEnv('ADMIN_USERS', admins);
      resetAdminUsersCache();
      mockGetUserSettings.mockReturnValue(settings);
      mockIssueSlackToken.mockReturnValue('signed.jwt');
      const ctx = makeCtx({ user });
      await handler.execute(ctx);
      return (ctx.say as any).mock.calls[0][0].text as string;
    };

    it('an admin with no settings record yet does', async () => {
      expect(await linkFor('U_ADMIN', undefined)).toContain('/auth/sso?token=');
    });

    it('so does one whose record still waits for approval', async () => {
      expect(await linkFor('U_ADMIN', { accepted: false })).toContain('/auth/sso?token=');
    });

    it('a user the admin has not approved does not', async () => {
      expect(await linkFor('U_NEW', undefined)).toBe(NOT_APPROVED_TEXT);
      expect(await linkFor('U_NEW', { accepted: false })).toBe(USER_STILL_PENDING_TEXT);
      expect(mockIssueSlackToken).not.toHaveBeenCalled();
    });

    it('anyone does while the install names no admin: nobody could approve them', async () => {
      expect(await linkFor('U_NEW', undefined, '')).toContain('/auth/sso?token=');
      expect(await linkFor('U_NEW', { accepted: false }, '')).toContain('/auth/sso?token=');
    });
  });
});
