import { afterEach, describe, expect, it, vi } from 'vitest';

// The current per-turn UI and native status spinner are permanent defaults.
// These tests pin that they stay active, and that the removed rollout variables cannot turn them off.

const createMockSlackApi = () => ({
  setAssistantStatus: vi.fn().mockResolvedValue(undefined),
  setAssistantTitle: vi.fn().mockResolvedValue(undefined),
});

const createThreadPanelDeps = () => ({
  slackApi: { postMessage: vi.fn(), updateMessage: vi.fn(), postEphemeral: vi.fn() } as any,
  claudeHandler: { getSessionByKey: vi.fn() } as any,
  requestCoordinator: { isRequestActive: vi.fn().mockReturnValue(false) } as any,
  todoManager: { getTodos: vi.fn().mockReturnValue([]) } as any,
  slackBlockKitChannel: { send: vi.fn().mockResolvedValue(undefined) } as any,
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('current UI defaults', () => {
  it('uses the per-turn stream and completion marker', async () => {
    const { ThreadPanel } = await import('@soma/slack/thread-panel');
    const panel = new ThreadPanel(createThreadPanelDeps());

    expect(panel.isCompletionMarkerActive()).toBe(true);
  });

  it('ignores the removed rollout variables, even set to their old "off" values', async () => {
    vi.stubEnv('SOMA_UI_5BLOCK_PHASE', '0');
    vi.stubEnv('SOMA_UI_B4_NATIVE_STATUS', 'false');
    vi.resetModules();
    const { ThreadPanel } = await import('@soma/slack/thread-panel');
    const { AssistantStatusManager } = await import('@soma/slack/assistant-status-manager');

    expect(new ThreadPanel(createThreadPanelDeps()).isCompletionMarkerActive()).toBe(true);
    expect(new AssistantStatusManager(createMockSlackApi() as any).isEnabled()).toBe(true);
  });

  it('enables the native status spinner', async () => {
    const { AssistantStatusManager } = await import('@soma/slack/assistant-status-manager');
    const manager = new AssistantStatusManager(createMockSlackApi() as any);

    expect(manager.isEnabled()).toBe(true);
  });
});
