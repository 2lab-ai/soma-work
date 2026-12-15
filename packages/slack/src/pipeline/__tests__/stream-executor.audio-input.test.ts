/**
 * `.prd/47` — the executor asks the file handler which audio files go to the model as audio before it writes the
 * prompt, and hands those clips to the handler with the turn (`slackContext.audioInput`) for the opening message.
 * Harness shape copied from `stream-executor.release-notes.test.ts`.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LOG_DETAIL } from '../../output-flags';
import { StreamExecutor, setStreamExecutorProviders } from '../stream-executor';

setStreamExecutorProviders({
  userSettingsStore: {
    getUserSessionTheme: () => 'D',
    getUserEmail: () => 'user@example.com',
    setUserEmail: () => {},
    ensureUserExists: () => {},
    setUserSlackDisplayName: () => {},
    shouldRefreshSlackIdentity: () => false,
    getUserJiraAccountId: () => undefined,
    getUserJiraName: () => undefined,
    getUserBypassPermission: () => false,
    getUserDefaultLogVerbosity: () => 'detail',
    getUserLogVerbosityFlags: () => 0,
    getUserSettings: () => undefined,
    getUserPersona: () => 'default',
    getUserDefaultModel: () => 'gpt-6.3-astra[1m]',
    setUserDefaultModel: () => {},
    getUserDefaultEffort: () => 'high',
    getUserShowThinking: () => true,
    getUserRating: () => 5,
    setUserRating: () => {},
    consumePendingRatingChange: () => null,
    setPendingRatingChange: () => {},
  } as any,
});

const CHANNEL = 'C0INFRA0001';
const THREAD = '1757500000.000100';
const SESSION_KEY = `${CHANNEL}:${THREAD}`;

function createDeps(turnText: string): any {
  return {
    claudeHandler: {
      setActivityState: vi.fn(),
      clearSessionId: vi.fn(),
      setSessionLinks: vi.fn(),
      addSourceWorkingDir: vi.fn(),
      // The assistant message and the SDK result carry the same text, exactly as
      // `buildIncidentTerminalMessages` emits them.
      streamAgentEvents: vi.fn().mockImplementation(() =>
        (async function* () {
          yield { type: 'assistant_delta', text: turnText };
          yield { type: 'result', stopReason: 'end_turn', finalText: turnText };
        })(),
      ),
      getSessionRegistry: vi.fn().mockReturnValue({
        beginTurn: vi.fn(),
        endTurn: vi.fn(),
        broadcastSessionUpdate: vi.fn(),
        getActivityState: vi.fn().mockReturnValue('idle'),
      }),
    },
    fileHandler: {
      formatFilePrompt: vi.fn().mockResolvedValue(''),
      cleanupTempFiles: vi.fn().mockResolvedValue(undefined),
    },
    toolEventProcessor: {
      handleToolUse: vi.fn().mockResolvedValue(undefined),
      handleToolResult: vi.fn().mockResolvedValue(undefined),
      handleAgentTaskLifecycle: vi.fn(),
      setReactionManager: vi.fn(),
      setToolResultSink: vi.fn(),
      getLiveBackgroundWork: vi.fn().mockReturnValue({ count: 0, labels: [], signature: '' }),
      cleanup: vi.fn(),
    },
    statusReporter: {
      getStatusEmoji: vi.fn().mockReturnValue('thinking_face'),
    },
    reactionManager: {
      updateReaction: vi.fn().mockResolvedValue(undefined),
      cleanup: vi.fn(),
    },
    contextWindowManager: {
      handlePromptTooLong: vi.fn().mockResolvedValue(undefined),
      cleanup: vi.fn(),
      calculateRemainingPercent: vi.fn().mockReturnValue(100),
      updateContextEmoji: vi.fn().mockResolvedValue(undefined),
    },
    toolTracker: {
      scheduleCleanup: vi.fn(),
      trackToolUse: vi.fn(),
      getToolName: vi.fn(),
      trackMcpCall: vi.fn(),
      getMcpCallId: vi.fn(),
      removeMcpCallId: vi.fn(),
      getActiveMcpCallIds: vi.fn().mockReturnValue([]),
    },
    todoDisplayManager: {
      cleanupSession: vi.fn(),
      cleanup: vi.fn(),
      handleTodoUpdate: vi.fn().mockResolvedValue(undefined),
      setRenderRequestCallback: vi.fn(),
      setPlanRenderCallback: vi.fn(),
    },
    actionHandlers: {},
    requestCoordinator: {
      removeController: vi.fn(),
      touchSession: vi.fn(),
    },
    slackApi: {
      getUserProfile: vi.fn().mockResolvedValue({ email: 'user@example.com', displayName: 'User' }),
      getClient: vi.fn().mockReturnValue({}),
      getBotUserId: vi.fn().mockResolvedValue('U_BOT'),
      deleteMessage: vi.fn().mockResolvedValue(undefined),
      updateMessage: vi.fn().mockResolvedValue(undefined),
      // The `channel_message` directive's only effect: a post to the channel ROOT.
      postMessage: vi.fn().mockResolvedValue({ ts: '1757500009.000100' }),
      getPermalink: vi.fn().mockResolvedValue('https://slack.test/p1757500009000100'),
    },
    turnNotifier: { notify: vi.fn().mockResolvedValue(undefined) },
    assistantStatusManager: {
      isEnabled: vi.fn().mockReturnValue(true),
      setStatus: vi.fn().mockResolvedValue(undefined),
      clearStatus: vi.fn().mockResolvedValue(undefined),
      getToolStatusText: vi.fn().mockReturnValue('is reading files...'),
      bumpEpoch: vi.fn().mockReturnValue(7),
      buildBashStatus: vi.fn().mockReturnValue('is running commands...'),
      registerBackgroundBashActive: vi.fn().mockReturnValue(() => {}),
      setTitle: vi.fn().mockResolvedValue(undefined),
    },
    threadPanel: {
      beginTurn: vi.fn().mockResolvedValue(undefined),
      endTurn: vi.fn().mockResolvedValue({ snapshotResolved: true }),
      failTurn: vi.fn().mockResolvedValue(undefined),
      isTurnSurfaceActive: vi.fn().mockReturnValue(true),
      appendText: vi.fn().mockResolvedValue(true),
      setStatus: vi.fn().mockResolvedValue(undefined),
      updatePanel: vi.fn().mockResolvedValue(undefined),
      attachChoice: vi.fn().mockResolvedValue(undefined),
      finalizeOnEndTurn: vi.fn().mockResolvedValue(undefined),
      renderTasks: vi.fn().mockResolvedValue(false),
      updateHeader: vi.fn().mockResolvedValue(undefined),
      clearChoice: vi.fn().mockResolvedValue(undefined),
      isCompletionMarkerActive: vi.fn().mockReturnValue(false),
    },
  };
}

function createSession(extra: Record<string, unknown> = {}): any {
  return {
    sessionId: 'sess_deploy',
    ownerId: 'U_DEPLOYER',
    title: 'App develop -> deploy/dev2',
    logVerbosity: LOG_DETAIL,
    usage: {},
    terminated: false,
    ...extra,
  };
}

function createParams(session: any): any {
  return {
    session,
    sessionKey: SESSION_KEY,
    userName: 'deployer',
    workingDirectory: '/tmp/test',
    abortController: new AbortController(),
    processedFiles: [],
    text: 'App develop -> dev2',
    channel: CHANNEL,
    threadTs: THREAD,
    user: 'U_DEPLOYER',
    isUserInput: true,
    say: vi.fn().mockResolvedValue({ ts: 'm' }),
  };
}

/** Let the fire-and-forget liveness writes settle. */
async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

const AUDIO = {
  path: '/tmp/test/slack-file-1-voice.webm',
  name: 'voice.webm',
  mimetype: 'audio/webm',
  isImage: false,
  isText: false,
  isVideo: false,
  isAudio: true,
  size: 2000,
};

describe('StreamExecutor — audio input (.prd/47)', () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(() => vi.clearAllMocks());

  it('plans the audio before the prompt and hands the clips to the turn', async () => {
    const clips = [{ path: AUDIO.path, mediaType: 'audio/webm', bytes: 2000 }];
    const deps = createDeps('It says pineapple.');
    const order: string[] = [];
    deps.fileHandler.planAudioInput = vi.fn().mockImplementation(async () => {
      order.push('plan');
      return clips;
    });
    deps.fileHandler.formatFilePrompt = vi.fn().mockImplementation(async () => {
      order.push('prompt');
      return 'what does it say?';
    });
    const session = createSession();
    const params = { ...createParams(session), processedFiles: [AUDIO], text: 'what does it say?' };

    await new StreamExecutor(deps).execute(params);
    await settle();

    // The session's model is unset: the speaker's default decides (here an audio model).
    expect(deps.fileHandler.planAudioInput).toHaveBeenCalledWith([AUDIO], session, 'gpt-6.3-astra[1m]');
    expect(order.slice(0, 2)).toEqual(['plan', 'prompt']);
    const slackContext = deps.claudeHandler.streamAgentEvents.mock.calls[0][4];
    expect(slackContext.audioInput).toEqual(clips);
  });

  it('a turn without clips carries no audioInput', async () => {
    const deps = createDeps('ok');
    deps.fileHandler.planAudioInput = vi.fn().mockResolvedValue([]);
    const session = createSession({ model: 'claude-opus-5-5' });
    await new StreamExecutor(deps).execute({ ...createParams(session), processedFiles: [AUDIO] });
    await settle();
    // The card's own model decides, not the speaker's default (an audio model here).
    expect(deps.fileHandler.planAudioInput).toHaveBeenCalledWith([AUDIO], session, 'claude-opus-5-5');
    const slackContext = deps.claudeHandler.streamAgentEvents.mock.calls[0][4];
    expect(slackContext).not.toHaveProperty('audioInput');
  });
});
