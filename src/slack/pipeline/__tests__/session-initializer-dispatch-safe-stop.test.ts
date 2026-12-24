/**
 * Integration tests for safe-stop on dispatch failure (#698).
 *
 * Trace: docs/archive/features/dispatch-safe-stop/trace.md (v3) §S2 — Site C
 * (runDispatch forceWorkflow). Sites A and B were the model classifier's
 * failures; the workflow is read off the message in code now.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../user-settings-store', () => ({
  userSettingsStore: {
    getUserSettings: vi.fn().mockReturnValue(undefined),
    createPendingUser: vi.fn(),
    getModelDisplayName: vi.fn().mockReturnValue('Opus 4.7'),
    getUserSessionTheme: vi.fn().mockReturnValue('D'),
  },
  DEFAULT_MODEL: 'claude-opus-4-8[1m]',
}));

import { DispatchAbortError } from '../../dispatch-abort';
import { SessionInitializer } from '../session-initializer';

interface MockSession {
  channelId: string;
  threadTs: string;
  workflow?: string;
  state?: string;
  title?: string;
  handoffContext?: any;
  autoHandoffBudget?: number;
}

function buildInitializer(options: { transitionReturns?: boolean } = {}) {
  const sessionByKey = new Map<string, MockSession>();
  const transitionToMain = vi.fn((c: string, t: string, workflow: string, title?: string) => {
    const key = `${c}:${t}`;
    const s = sessionByKey.get(key);
    if (s) {
      s.workflow = workflow;
      s.state = 'MAIN';
      if (title) s.title = title;
    }
    return options.transitionReturns ?? true;
  });

  const mockClaudeHandler = {
    getSessionKey: vi.fn((c: string, t: string) => `${c}:${t}`),
    getSession: vi.fn((c: string, t: string) => sessionByKey.get(`${c}:${t}`)),
    needsDispatch: vi.fn().mockReturnValue(true),
    transitionToMain,
    saveSessions: vi.fn(),
  };

  const sessionInitializer = new SessionInitializer({
    claudeHandler: mockClaudeHandler as any,
    slackApi: {} as any,
    messageValidator: {} as any,
    workingDirManager: {} as any,
    reactionManager: {} as any,
    contextWindowManager: {} as any,
    requestCoordinator: {} as any,
  });

  const primeSession = (channel: string, threadTs: string, overrides: Partial<MockSession> = {}): MockSession => {
    const s: MockSession = { channelId: channel, threadTs, ...overrides };
    sessionByKey.set(`${channel}:${threadTs}`, s);
    return s;
  };

  return { sessionInitializer, mockClaudeHandler, primeSession, transitionToMain };
}

describe('runDispatch forceWorkflow — Site C (#698)', () => {
  it('T2.8a forceWorkflow="pr-review" + transitionToMain returns true → no throw, session transitioned', async () => {
    const { sessionInitializer, primeSession } = buildInitializer({ transitionReturns: true });
    primeSession('C1', 't1');

    await expect(
      sessionInitializer.runDispatch('C1', 't1', 'https://github.com/x/y/pull/1', 'pr-review'),
    ).resolves.not.toThrow();
  });

  it('T2.8 forceWorkflow="pr-review" + transitionToMain returns false → DispatchAbortError (workflow=pr-review)', async () => {
    const { sessionInitializer, primeSession } = buildInitializer({ transitionReturns: false });
    primeSession('C1', 't2', { handoffContext: { chainId: 'abc', handoffKind: 'plan-to-work' } as any });

    await expect(
      sessionInitializer.runDispatch('C1', 't2', 'https://github.com/x/y/pull/1', 'pr-review'),
    ).rejects.toThrow(DispatchAbortError);

    try {
      await sessionInitializer.runDispatch('C1', 't2', 'https://github.com/x/y/pull/1', 'pr-review');
    } catch (err) {
      expect(err).toBeInstanceOf(DispatchAbortError);
      const e = err as DispatchAbortError;
      expect(e.workflow).toBe('pr-review');
      expect(e.handoffContext?.chainId).toBe('abc');
    }
  });

  it('T2.9 forceWorkflow="onboarding" + transitionToMain returns false → DispatchAbortError with workflow="onboarding"', async () => {
    const { sessionInitializer, primeSession } = buildInitializer({ transitionReturns: false });
    primeSession('C1', 't3');

    try {
      await sessionInitializer.runDispatch('C1', 't3', 'onboarding', 'onboarding');
      expect.fail('should have thrown');
    } catch (err) {
      expect(err).toBeInstanceOf(DispatchAbortError);
      expect((err as DispatchAbortError).workflow).toBe('onboarding');
    }
  });
});
