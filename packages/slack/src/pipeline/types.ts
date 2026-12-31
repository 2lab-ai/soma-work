import type { IncidentRequest } from '../incident-contract';
import type { SdkUsageBaseline, TaskUsage } from '../session-usage-math';
import type { SayPostSwitches } from '../stream-processor';

export interface ProcessedFile {
  path: string;
  name: string;
  mimetype: string;
  isImage: boolean;
  isText: boolean;
  isVideo: boolean;
  isAudio: boolean;
  size: number;
  tempPath?: string;
  /** Slack file id and permalink — the dashboard keeps them with the user turn (user media). */
  slackFileId?: string;
  permalink?: string;
  /** The bot could not fetch the file: over the download cap, or the download failed. `path` is ''. */
  unavailable?: 'too_large' | 'download_failed';
  /** #1533 — a node card's upload: its place in the card's folder on the node (the prompt names it). */
  nodePath?: string;
  /** `.prd/47` — an audio file sent to the model as audio, or transcribed and why (`src/audio-input.ts`). */
  audioInput?: { native: true; mediaType: string; seconds: number } | { native: false; reason: string; note: string };
}

export interface ConversationSession {
  channelId: string;
  /** #1531 — the card runs on a remote node: its folder there (the main host's `NodePlacement`). */
  nodePlacement?: {
    readonly nodeId: string;
    readonly workDir: string;
    /** RN-9 (#1540) — the existing checkout its owner chose: where the card's CLI works (its uploads stay in `workDir`). */
    readonly checkout?: { readonly root: string; readonly path: string };
  };
  /** #1533 — the uploads the next node turn brings (runtime-only; the turn's options hand them on and clear them). */
  nodeUploads?: Array<{ readonly source: string; readonly target: string; readonly size: number }>;
  /** .prd/26 — the session's code changes as of its last collect (somalib `CodeChangesSummary`). */
  codeChanges?: import('./code-changes-context').CodeChangesContextInput;
  threadTs?: string;
  threadRootTs?: string;
  /**
   * Set once, at session init, from `routeContext.incidentRequest` of a
   * verified Eagle incident request (see `incident-contract.ts`). Its presence
   * makes the session incident-owned: the ingress refuses ordinary traffic in
   * that thread and the runtime restricts the turn. Never set from message
   * text, and deliberately NOT cleared by a session reset — a reset must not
   * become the way to turn a restricted session into an unrestricted one.
   */
  incidentRequest?: IncidentRequest;
  /**
   * `attempt_id` of the incident attempt the HOST observed finish. Written only
   * by the completion path — never by the model, message text, or a command —
   * and cleared when the ingress hands the session to the next attempt. Without
   * it, a retry on the same incident parent is denied.
   */
  incidentAttemptFinishedId?: string;
  /**
   * `attempt_id` of the incident attempt whose conclusion the HOST actually
   * posted to the thread. Distinct from the finished marker: a graceful
   * shutdown aborts a running attempt, which still writes its finished marker
   * on the way out, but its conclusion is never posted — the restart side
   * reads this to know a result is still owed to Eagle.
   */
  incidentAttemptPublishedId?: string;
  actionPanel?: {
    waitingForChoice?: boolean;
    [key: string]: any;
  };
  sourceThread?: {
    channel?: string;
    threadTs?: string;
    [key: string]: any;
  };
  /** SSOT 2026-10-22 T5 — a dashboard model switch waiting for its compact (runtime-only). */
  pendingModelSwitch?: {
    model: string;
    nickname: string;
    requestedAt: number;
    compactTs?: string;
    armed?: boolean;
    /** The session's effort once the switch lands — set when the target does not run the session's level. */
    effort?: string;
    /** The level `effort` replaces (a level set while the switch waited stays). */
    effortFrom?: string;
  };
  /** Last per-model SDK running total for `sessionId` (persisted) — see `toTurnUsage`. */
  sdkUsageBaseline?: SdkUsageBaseline;
  /** Context rollback (#743, `../context-anchor`): SDK session id, compactions, cut point, waiting rollback. */
  sessionId?: string;
  /** `.prd/47` — audio bytes sent as audio in the SDK session `sessionId` (persisted). */
  nativeAudio?: { sessionId?: string; bytes: number };
  compactionCount?: number;
  contextAnchor?: string;
  pendingRewind?: import('../context-anchor').PendingRewind;
  contextRewinds?: import('../context-anchor').ContextRewindRecord[];
  rewindRedo?: Array<import('../context-anchor').PendingRewind | null>;
  /** What the whole task spent (persisted, never reset) — see `creditTaskSpend`. */
  taskUsage?: TaskUsage;
  /** #810 — the model was told the display language in this SDK session (persisted in sessions.json). */
  displayLangTold?: boolean;
  /** Anthropic safeguards lock — no turn runs until an admin lifts it (`../safeguard`). */
  safeguardHalt?: import('@soma/common/safeguard').SafeguardHalt;
  [key: string]: any;
}

/**
 * What a turn was asked when nothing of it reached the CLI (a node card whose data connection never opened): the error
 * auto-retry brings it, for the transcript does not hold it and a cron fire has no message to read it from.
 */
export interface UndeliveredRequest {
  /** What the CLI was to read, whole. */
  text: string;
  /** Who the turn ran as: the retry runs as them, also when a restart arms it again. */
  user: string;
  /** What came attached. */
  files?: MessageEvent['files'];
  /** Nobody known said it, or the host did: the retry has no more powers than that turn had (`routeContext`). */
  actorUnknown?: true;
  /** #1584 — the cron job whose work that turn did (`routeContext.cronJobId`). None: the retry does no job's work. */
  cronJobId?: string;
}

export interface MessageEvent {
  user: string;
  channel: string;
  /**
   * Slack workspace/team id of the originating user. Slack populates this
   * for both AppMentionEvent and GenericMessageEvent; missing only on
   * synthetic events (auto-resume, auto-retry, mid-thread injection).
   * Required by `chat.startStream` (`recipient_team_id`) — see
   * `TurnContext.recipientTeamId`.
   */
  team?: string;
  thread_ts?: string;
  ts: string;
  text?: string;
  /** True for auto-resume, auto-retry, and other system-generated messages (not real user input) */
  synthetic?: boolean;
  /**
   * #785 — set by the dashboard on an instruction sent from its panel: the ref
   * the panel gave its own pending copy. Rides to the user turn the message is
   * recorded as, so the panel replaces that copy whatever text gets recorded.
   */
  dashboardClientRef?: string;
  /**
   * What the message was written to: a task (its thread may have another one by the time it goes in), the answer whose
   * next step it is (`after`, a turn's id), the question it answers. It is asked again right before the message is taken,
   * so also after a wait for somebody's word; not so any more, it does not go in. Set only by the host; dropped from
   * Slack events (`HOST_ONLY_EVENT_FIELDS`).
   */
  meantFor?: {
    task?: string;
    after?: string;
    question?: string;
    /** With `after`: where the thread stood when it was asked. Another turn or a rollback since, and it has passed. */
    turn?: string;
  };
  /**
   * #1474 — the message is its owner's answer to a question the model asked (a choice, a form, direct input),
   * handed in by the choice handlers. A follow-up row that holds it says so (`DashboardFollowupItem.answer`), so
   * the card can tell an answer on its way to the model apart from an answer the model read. Set only by the host;
   * dropped from Slack events (`HOST_ONLY_EVENT_FIELDS`).
   */
  questionAnswer?: true;
  /**
   * Original message text BEFORE leading inline session directives
   * (`%model <v>` / `%nogoal`) were stripped by the message handler.
   * Replay stashes (channel-route halt advisory `userMessage`, auto-compact
   * `pendingUserText`) must store THIS text so a replayed message re-parses
   * the directives instead of silently losing them. Never used as dispatch
   * text for the current turn.
   */
  inlineDirectiveRawText?: string;
  /** Skip dispatch (workflow classification) entirely — transition straight to default workflow */
  skipDispatch?: boolean;
  /** Model override for cron jobs (e.g. "claude-sonnet-4-20250514"). Applied at session creation. */
  modelOverride?: string;
  /**
   * The cron job behind a scheduled fire (SSOT 2026-10-23 T1). Read only
   * together with `skipDispatch` (see `cron-origin.ts`): a session the fire
   * creates is named after the job and stamped with it. #1584 — with
   * `routeContext.cronFire` its turn may post in the job's output channels, so
   * it is dropped from Slack events (`HOST_ONLY_EVENT_FIELDS`).
   */
  cron?: { jobId: string; jobName: string };
  /**
   * Per-task reasoning effort (dashboard "New task", SSOT 2026-10-23 T4).
   * Applied to the session the message lands in, like `modelOverride`; an
   * unknown level is ignored and the user's default stays.
   */
  effortOverride?: string;
  /**
   * Per-task autogoal toggle (dashboard "New task", SSOT 2026-10-23 T6). When
   * set, it decides autogoal for this message instead of the sender's
   * `autoGoalEnabled` setting — in both directions. The setting is unchanged.
   */
  autoGoalOverride?: boolean;
  /**
   * #853 — the dashboard "New task" plan switch: the session plans first (a drafting plan
   * gate, `applySessionPlanTurn`) and works only once its owner starts the plan.
   */
  planModeOverride?: boolean;
  /**
   * #854 — the dashboard "New task" epic switch: the new session is an epic (its turns get the
   * epic's tools). Set only by the host's launcher; the owner's `epicTasks` flag was checked there.
   */
  epicOverride?: boolean;
  /**
   * The thread root is a thread header the host posted for this task (the dashboard "New task"
   * launcher), not a user's message: a new session born on it is bot-initiated with that root as
   * its surface — the thread model a task started in Slack gets from the bot-thread migration, so
   * the panel is the root (updated in place), not a reply re-posted at the thread's tail. Set only
   * by the host's launcher; dropped from Slack events (`HOST_ONLY_EVENT_FIELDS`).
   */
  botThreadRoot?: boolean;
  /**
   * SSOT 2026-11-12 — the new session is a task its sender started from an instruction in another thread (a source
   * thread whose earlier mention already has a work thread): link it back there (`session.sourceThread`), so its
   * result is reported to that thread. Set only by the host (`src/slack/source-thread-new-task.ts`); dropped from
   * Slack events (`HOST_ONLY_EVENT_FIELDS`).
   */
  sourceThreadLink?: { channel: string; threadTs: string };
  /**
   * #1584 — whose own words these are, as far as the host knows: the person Slack names for a message or a click, the
   * signed-in sender of a dashboard message or answer. Absent on what the host wrote and on a send nobody signed (a
   * viewer token), though both run as `user`. Set where a message comes in, never taken from the event itself
   * (`HOST_ONLY_EVENT_FIELDS`).
   */
  saidBy?: string;
  /** Host-only: the project the dashboard started this new task in. */
  projectId?: string;
  /** Host-only: the new session's title, given by the project's chat that started it. */
  taskTitle?: string;
  /**
   * #854 — the first message of an epic's child, in its own new thread: the new session takes
   * the id its epic reserved, and its place under the epic (`SessionRegistry.bindEpicChild`).
   * Set only by the epic's host (`spawn_child`).
   */
  epicChild?: { taskId: string; parentTaskId: string; planNodeId: string; title?: string };
  /**
   * #854 — the folder a NEW session works in instead of a fresh `session_*` one: an epic's child
   * the epic placed inside its own folder (already checked to lie inside the owner's root, and
   * made). Not registered for cleanup — it is the epic's. Set only by the epic's host.
   */
  workingDirectoryOverride?: string;
  routeContext?: {
    skipAutoBotThread?: boolean;
    sourceChannel?: string;
    sourceThreadTs?: string;
    /**
     * True only for post-compact deferred replays (codex F2). Such a turn
     * must NEVER supersede a live request: if a real turn grabbed the slot
     * between the finally's isRequestActive check and this event reaching
     * concurrency control, the replay is RE-PARKED on the session queue
     * (the active turn's own finally replays it later), never aborted into.
     */
    compactRedispatch?: boolean;
    /**
     * True for a post-compact replay of a host turn (a synthetic event — goal
     * continuation, resume — the auto-compact intercepted or a compaction
     * parked). The replay runs through the user-message path; this only makes
     * the executor record the turn as soma-work's (`origin.by: 'system'`).
     */
    hostTurn?: boolean;
    /**
     * #1533 (review R1 of #1553) — nobody known said this turn: a dashboard send with no signed-in actor or the host's
     * own injection, run as the card's owner (`injectedRouteContext`). A node card's turn then takes no owner's
     * sandbox-off switch. Only narrows (a Slack event carrying it only sandboxes itself); survives the replays.
     */
    actorUnknown?: boolean;
    /**
     * #1533 (review R1 · R2 of #1553) — set only by the host on a node card's emergency /compact replay of an overflowed
     * turn: a turn the owner-approval gate already let through, replayed as the person who sent it. The admission of
     * that very message (`replay-admission.ts`: its session, sender, ts and words) — edited words admit nothing.
     * Host-only (`HOST_ONLY_ROUTE_FIELDS`).
     */
    admittedReplay?: string;
    /**
     * #1535 (RN-3) — the node a new card's first turn runs on: its owner's own, chosen by 내 맥에서 실행 (the replay of
     * the entry it claimed) or the owner's default run location, checked by the host's ingress plan. The session
     * initializer places the new session there before its first turn. Host-only (`HOST_ONLY_ROUTE_FIELDS`).
     */
    nodeRun?: string;
    /**
     * #1535 (review round 2 of #1571) — the request of a node card that fell back to main before its first node turn,
     * handed back by the line (a replay with its admission). Host-only (`HOST_ONLY_ROUTE_FIELDS`).
     */
    mainFallback?: boolean;
    /**
     * True only for goal auto-continuation injections. Such a turn must
     * NEVER supersede a live request: if the slot is busy when this event
     * reaches concurrency control, the continuation is dropped (the active
     * turn wins), not aborted. See `GoalLoopController` (M2).
     */
    goalContinuation?: boolean;
    /**
     * #893 — with `goalContinuation`: this continuation spent one of this
     * goal's continuations at this intent epoch (the loop's `continue` verdict,
     * never a queued goal's opening). If the busy slot drops it, the host gives
     * that one back while the same goal and epoch are still live.
     */
    goalContinuationSpent?: { goalId: string; epoch: number };
    /**
     * True only for the crash-recovery auto-resume turn (`autoResumeSession`)
     * — the turn that carries on a session a restart cut. With
     * `goalContinuation` it is how the follow-up host tells a real resume
     * apart from any other synthetic turn (a cron fire) when deciding which
     * run takes over the follow-up the restart left `uncertain`.
     */
    autoResume?: boolean;
    /**
     * With `autoResume`: the request this retry brings ({@link UndeliveredRequest}). Kept beside the retry's own text, so
     * a retry that does not reach the CLI either brings the request again, not its own words around it. Host-only
     * (`HOST_ONLY_ROUTE_FIELDS`).
     */
    undelivered?: UndeliveredRequest;
    /**
     * Main parity — a cron fire (`CronScheduler`): the job owner's own stored prompt, run as that owner. With
     * `goalContinuation` and `autoResume` it is a synthetic turn that carries the owner's own authority, so a node card
     * counts it as the owner's turn (`ownerOriginated`), not as one nobody known said.
     */
    cronFire?: boolean;
    /**
     * #1584 — the cron job whose work this turn does (`src/session/cron-output.ts` `cronJobOfTurn`), set as the turn
     * starts and carried by its replay after a compaction: the replay is an event of its own. Host-only
     * (`HOST_ONLY_ROUTE_FIELDS`).
     */
    cronJobId?: string;
    /**
     * #1584 — with `hostTurn`: the host's own word that the card goes on, with nobody else's words in it (a mail or a
     * pr-watch message is a host turn without it). `work`: what the card waited for is here (its turn in a lane, the end
     * of its hand-off). `turn`: the turn that was cut goes on (to compact, to let another task go first). Host-only
     * (`HOST_ONLY_ROUTE_FIELDS`).
     */
    cardWake?: 'work' | 'turn';
    /**
     * #1665 — with `cronFire`: the job opted into the node (`runOn: 'node'`), so a new card this fire opens follows the
     * owner's default run location. Without it the ingress plan keeps a cron fire's new card on the main host (a node
     * card's token covers one repository; it has no main-host files). Host-only (`HOST_ONLY_ROUTE_FIELDS`).
     */
    cronRunsOnNode?: boolean;
    /**
     * True when `text` is a `/z` command's verbatim `continueWithPrompt` (a
     * goal objective) that already went through command routing. The message
     * path dispatches it as the user's words: no second command routing, no
     * inline `%` directives, no `!` abort/steer, always a real turn. Set only
     * by the `/z` consumers (DM branch, app_mention); survives the follow-up
     * queue because stored messages are never rebuilt.
     */
    verbatimPrompt?: boolean;
    /**
     * The opening turn of the goal with this id (always together with
     * `verbatimPrompt`). Set by the host when a goal command or a dashboard
     * goal action starts a goal while it cannot dispatch directly; the message
     * path runs it only while that goal is still the ACTIVE goal — a goal
     * deleted or replaced while its opening turn waited in the follow-up queue
     * never runs. Survives the queue for the same reason as `verbatimPrompt`.
     */
    goalOpeningId?: string;
    /**
     * Present ONLY on a turn the incident ingress itself built after the
     * contract accepted it (`event-router.ts` → `evaluateIncidentIngress`).
     * Internal: it never survives a round-trip through Slack, so a message
     * body cannot forge it. `SessionInitializer` copies it onto the session.
     */
    incidentRequest?: IncidentRequest;
    /**
     * #767 — set only by the host when the session owner approved this held
     * message once (`instruction-approval.ts`). Internal like
     * `incidentRequest`: it never survives a round-trip through Slack, and the
     * gate re-checks it against the request store (approved, this owner, this
     * sender, this very message) — a made-up id releases nothing. Survives the
     * follow-up queue so a release that had to queue still runs.
     */
    instructionApprovalId?: string;
    /**
     * Z 2026-11-27 — set only by the host on a message a signed-in admin sent from the dashboard with 관리자 모드 on
     * (the route checked the verified JWT and the `X-Admin-Mode` header). The #767 gate lets it run without the
     * owner's approval, after checking again that the sender is in ADMIN_USERS. Internal like `instructionApprovalId`:
     * it never survives a round-trip through Slack. Survives the follow-up queue, so a queued instruction still runs.
     */
    adminModeInstruction?: boolean;
    /**
     * Set only by the host when the per-user task queue starts an entry that waited (`src/user-task-queue`): the
     * replay of a held request, or the host turn that carries a stopped task on. The ingress takes the admission
     * once (`UserTaskQueue.takeAdmission` — admitted, this thread, not expired), so a made-up id admits nothing and
     * the message is gated like any other.
     */
    userTaskEntryId?: string;
    /**
     * The host held this event until its owner had a free slot (`UserTaskQueue.hasFreeSlot` — pr-watch's settled
     * delivery): the per-user task queue lets it through instead of lining it up as a person's request, where it would
     * outlive its own staleness checks (a merged PR, a closed session).
     */
    userTaskReady?: boolean;
    /**
     * Set only by the host when the person pressed 그래도 시작 on a request the per-user queue refused as the same work
     * (`UserTaskQueue.startSameWork`): it is gated like any request, minus the same-work check.
     */
    userTaskSameWorkOk?: boolean;
    /**
     * Who let these words into a project their sender may not instruct: the person who answered for the post in the
     * project's chat that they come from. Host-only (`HOST_ONLY_ROUTE_FIELDS`).
     */
    projectLetInBy?: string;
  };
  files?: Array<{
    id: string;
    name: string;
    mimetype: string;
    filetype: string;
    url_private: string;
    url_private_download: string;
    size: number;
  }>;
}

/** `SayPostSwitches` are set only by the incident conclusion post (see stream-processor.ts). */
export type SayFn = (
  args: {
    text: string;
    thread_ts?: string;
    blocks?: any[];
    attachments?: any[];
  } & SayPostSwitches,
) => Promise<{ ts?: string }>;

export interface InputProcessResult {
  processedFiles: ProcessedFile[];
  text: string | undefined;
  shouldContinue: boolean;
}

export interface SessionInitResult {
  session: ConversationSession;
  sessionKey: string;
  isNewSession: boolean;
  userName: string;
  workingDirectory: string;
  abortController: AbortController;
  /** Set to true when channel routing advisory was shown. Caller should halt. */
  halted?: boolean;
  /** Halted because the task the message was written to (`meantFor.task`) is gone: nothing was made or changed. */
  outdated?: true;
  /**
   * The dispatcher's work size estimate for this new session's first input (`small` = one task or
   * less, about 10 minutes). Present only when this call ran the dispatch and the model gave one.
   * The dashboard's epic switch makes an epic only when it is not `small`.
   */
  workSize?: 'small' | 'large';
}

export interface StreamExecuteResult {
  success: boolean;
  aborted: boolean;
  messageCount: number;
}
