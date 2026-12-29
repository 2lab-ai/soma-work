import { Logger } from '@soma/common/logger';
import type { WorkflowType } from '../action-panel-builder';
import { CommandParser } from '../command-parser';
import { isAutoCompactPaused } from '../compact-state';
import type { MessageEvent, ProcessedFile, SayFn } from './types';

export interface FileHandlerReader {
  /** `userId`: the uploader — their files are saved where only their sessions read them. */
  downloadAndProcessFiles(files: NonNullable<MessageEvent['files']>, userId?: string): Promise<ProcessedFile[]>;
}

/** See `DeferredSkillFire` in `commands/command-router.ts`. */
export interface DeferredSkillFireResult {
  keys: string[];
  invokedBlock: string;
  banner: { text: string };
}

export interface CommandRouteResult {
  handled: boolean;
  continueWithPrompt?: string;
  forceWorkflow?: WorkflowType;
  /**
   * Issue #1082 T1: objective parsed from a `goal <objective>` set-form that
   * arrived with NO active session — see `CommandResult.setGoalObjective` in
   * `commands/command-router.ts`.
   */
  setGoalObjective?: string;
  /** Deferred forced `$skill` (banner + block) for a fresh-context start. */
  deferredSkillFire?: DeferredSkillFireResult;
  /** Router-caught handler crash (the failure notice is already posted). */
  error?: string;
  /** A cross-user `$skill` parked until its owner answers the permission request. */
  awaitingPermission?: boolean;
  /** `continueWithPrompt` is a goal objective (user text) — see `CommandResult.verbatimPrompt`. */
  verbatimPrompt?: boolean;
}

export interface CommandRouterReader {
  route(args: {
    user: string;
    channel: string;
    threadTs: string;
    text: string;
    say: SayFn;
    postEphemeral?: (msg: { text: string; blocks?: any[] }) => Promise<void>;
    deferSkillFire?: boolean;
  }): Promise<CommandRouteResult>;
}

export interface AutoCompactSession {
  autoCompactPending?: boolean;
  autoCompactSuppressedUntilMs?: number | null;
  pendingUserText?: string | null;
  pendingEventContext?: {
    channel: string;
    threadTs: string;
    user: string;
    ts: string;
    hostTurn?: boolean;
    /** #785: the dashboard send it was — the post-compact replay carries it on. */
    dashboardClientRef?: string;
    /** #1533: nobody known said it (`routeContext.actorUnknown`) — the replay says so too. */
    actorUnknown?: boolean;
  } | null;
}

export interface ClaudeSessionReader {
  getSession(channel: string, threadTs: string): AutoCompactSession | undefined;
}

export interface SlackApiInputProcessor {
  postSystemMessage(channel: string, text: string, opts?: { threadTs?: string }): Promise<unknown>;
  postEphemeral(channel: string, user: string, text: string, threadTs?: string, blocks?: any[]): Promise<unknown>;
}

export interface InputProcessorDeps {
  fileHandler: FileHandlerReader;
  commandRouter: CommandRouterReader;
  // Compaction Tracking (#617): required by the AC3 auto-compact interception
  // path. Kept optional so pre-#617 tests that construct InputProcessor with
  // only fileHandler + commandRouter keep working.
  claudeHandler?: ClaudeSessionReader;
  slackApi?: SlackApiInputProcessor;
  /** Whether the session is a node card whose node is offline: none of its turns runs now, `/compact` included. */
  nodeAway?: (session: AutoCompactSession) => boolean;
}

export interface InputProcessorProviders {
  updateUserJiraInfo?: (userId: string) => void;
}

let inputProcessorProviders: Required<InputProcessorProviders> = {
  updateUserJiraInfo: () => {},
};

export function setInputProcessorProviders(providers: InputProcessorProviders): void {
  inputProcessorProviders = {
    ...inputProcessorProviders,
    ...providers,
  };
}

/**
 * 입력 처리 (파일 다운로드, 명령어 라우팅)
 */
export class InputProcessor {
  private logger = new Logger('InputProcessor');

  constructor(private deps: InputProcessorDeps) {}

  /**
   * 파일 처리 및 입력 검증
   */
  async processFiles(event: MessageEvent, say: SayFn): Promise<{ files: ProcessedFile[]; shouldContinue: boolean }> {
    const { user, thread_ts, ts, files } = event;

    // Update user's Jira info from mapping
    inputProcessorProviders.updateUserJiraInfo(user);

    let processedFiles: ProcessedFile[] = [];
    if (files && files.length > 0) {
      this.logger.info('Processing uploaded files', { count: files.length });
      processedFiles = await this.deps.fileHandler.downloadAndProcessFiles(files, user);

      if (processedFiles.length > 0) {
        await say({
          text: `📎 Processing ${processedFiles.length} file(s): ${processedFiles.map((f) => f.name).join(', ')}`,
          thread_ts: thread_ts || ts,
        });
      }
    }

    // If no text and no files, nothing to process
    const shouldContinue = !!(event.text || processedFiles.length > 0);

    return { files: processedFiles, shouldContinue };
  }

  /**
   * 명령어 라우팅 체크
   */
  async routeCommand(
    event: MessageEvent,
    say: SayFn,
    options?: { deferSkillFire?: boolean },
  ): Promise<{
    handled: boolean;
    continueWithPrompt?: string;
    forceWorkflow?: WorkflowType;
    setGoalObjective?: string;
    deferredSkillFire?: DeferredSkillFireResult;
    error?: string;
    awaitingPermission?: boolean;
    verbatimPrompt?: boolean;
  }> {
    const { user, channel, thread_ts, ts, text } = event;

    if (!text) {
      return { handled: false };
    }

    // #617 AC3: auto-compact interception. If the previous turn's threshold
    // check flagged the session, swallow the current user message text,
    // post a short notice, and inject `/compact` via the existing
    // continueWithPrompt pipeline (event-router.ts:158-160). The original
    // user text is stashed on the session and re-dispatched by the
    // PostCompact hook / `onCompactBoundary` path — whichever fires first.
    const threadTs = thread_ts || ts;
    const session = this.deps.claudeHandler?.getSession(channel, threadTs);
    // A `/compact` failed after this flag was armed (compact retry loop,
    // 2026-10-22): drop the flag and let the message run as a normal turn.
    if (session?.autoCompactPending && isAutoCompactPaused(session)) {
      session.autoCompactPending = false;
      this.logger.info('input-processor: auto-compact paused after a failed /compact — not intercepting', {
        channel,
        threadTs,
        user,
      });
    }
    // Not while the card's node is offline: `/compact` would be refused as any turn is, and the replay of what it set
    // aside is no one's own turn. The message is refused as itself, and waits for the node; the next turn compacts.
    if (session?.autoCompactPending && (CommandParser.isNewCommand(text) || !this.deps.nodeAway?.(session))) {
      // Atomically consume the pending flag — both branches below treat the
      // pending state as resolved (compaction either runs or is bypassed),
      // and the threshold-checker is idempotent on re-set.
      session.autoCompactPending = false;

      // #952: `new` / `/new` preempts auto-compact. The user is explicitly
      // discarding the conversation, so compacting it first is wasted work
      // (compact output is thrown away on session reset) AND delays the
      // reset by an entire turn. We do NOT stash pendingUserText — there's
      // no conversation to replay after reset.
      if (CommandParser.isNewCommand(text)) {
        this.logger.info('input-processor: new command preempts pending auto-compact', {
          channel,
          threadTs,
          user,
        });
      } else {
        // Preserve leading inline session directives (`%model <v>` / `%nogoal`)
        // that the message handler stripped off `event.text` — the post-compact
        // replay re-enters the handler and re-parses them.
        session.pendingUserText = event.inlineDirectiveRawText || text;
        // A host turn (synthetic: a goal continuation, a resume — or one
        // already replayed once) is replayed through the user-message path;
        // `hostTurn` keeps it recorded as soma-work's, not the person's.
        const hostTurn = event.synthetic === true || event.routeContext?.hostTurn === true;
        session.pendingEventContext = {
          channel,
          threadTs,
          user,
          ts,
          ...(hostTurn ? { hostTurn: true } : {}),
          // #1533: a turn nobody known said stays so when it replays (a node card's sandbox goes by who spoke).
          ...(event.routeContext?.actorUnknown === true ? { actorUnknown: true } : {}),
          // #785: a dashboard send parked behind the compaction is still that send when it replays.
          ...(typeof event.dashboardClientRef === 'string' && event.dashboardClientRef
            ? { dashboardClientRef: event.dashboardClientRef }
            : {}),
        };

        // Notice post is decorative — fire-and-forget so Slack latency cannot
        // delay the `/compact` injection that the pipeline is about to run.
        this.deps.slackApi
          ?.postSystemMessage(channel, '🗜️ Auto-compact 실행 — 원 메시지는 compact 완료 후 재처리됩니다', { threadTs })
          .catch((err) => {
            this.logger.warn('input-processor: pending-compact notice post failed', {
              error: (err as Error)?.message ?? String(err),
            });
          });

        return { handled: true, continueWithPrompt: '/compact' };
      }
    }

    // #716: provide a closed-over postEphemeral so handlers like
    // `dashboard` can reply privately to the requester without leaking
    // credentials to the rest of the channel/thread. Falls back silently
    // if SlackApiHelper isn't injected (tests / minimal pipelines).
    const slackApi = this.deps.slackApi;
    const postEphemeral = slackApi
      ? async (msg: { text: string; blocks?: any[] }) => {
          await slackApi.postEphemeral(channel, user, msg.text, threadTs, msg.blocks);
        }
      : undefined;

    const commandResult = await this.deps.commandRouter.route({
      user,
      channel,
      threadTs,
      text,
      say,
      postEphemeral,
      deferSkillFire: options?.deferSkillFire,
      ...(typeof event.dashboardClientRef === 'string' && event.dashboardClientRef
        ? { dashboardClientRef: event.dashboardClientRef }
        : {}),
    });

    return {
      handled: commandResult.handled,
      continueWithPrompt: commandResult.continueWithPrompt,
      forceWorkflow: commandResult.forceWorkflow,
      // Issue #1082 T1: objective from a goal-prefixed message with no
      // session — must survive this field-by-field rebuild to reach
      // slack-handler.
      setGoalObjective: commandResult.setGoalObjective,
      // Deferred forced `$skill` — fired by slack-handler after autoskill.
      deferredSkillFire: commandResult.deferredSkillFire,
      // Outcome qualifiers for a message the command consumed WITHOUT a
      // prompt: slack-handler maps a crash to `error` and a pending
      // permission to `blocked`; everything else consumed is `safe`.
      error: commandResult.error,
      awaitingPermission: commandResult.awaitingPermission,
      // `continueWithPrompt` is a goal objective (user text): slack-handler
      // dispatches it as a literal turn, never as an SDK slash command.
      verbatimPrompt: commandResult.verbatimPrompt,
    };
  }
}
