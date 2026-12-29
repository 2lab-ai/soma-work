import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../slack/autoskill-fire', () => ({
  buildAutoskillFire: vi.fn(() => null),
}));

import type { FollowupQueueSnapshot } from '@soma/slack/followup-queue';
import { replayAdmission } from '@soma/slack/replay-admission';
import { InstructionApprovals } from '../instruction-approval';
import { getMetricsEmitter } from '../metrics/event-emitter';
import { SlackHandler } from '../slack-handler';
import { userSettingsStore } from '../user-settings-store';

/**
 * #767 T1 — the gate in the real `SlackHandler`: an instruction from someone
 * who is not the thread's owner never reaches the model (not dispatched, not
 * queued, not steered) until the owner approves it, and runs once approved.
 * The real follow-up queue and dispatcher; the leaves (Slack API, pipeline,
 * agent session) are faked as in slack-handler.followup-dashboard.test.ts.
 */

const SESSION_KEY = 'C123:111.222';
const CHANNEL = 'C123';
const THREAD_TS = '111.222';

function message(overrides: Record<string, any> = {}): any {
  return {
    user: 'U_OWNER',
    channel: CHANNEL,
    team: 'T1',
    ts: '222.333',
    thread_ts: THREAD_TS,
    text: '지시',
    ...overrides,
  };
}

describe('SlackHandler — someone else’s instruction waits for the owner (#767)', () => {
  let handler: SlackHandler;
  let handlerAny: any;
  let registrySession: any;
  let startWithContinuation: ReturnType<typeof vi.fn>;
  let approvals: InstructionApprovals;
  let dir: string;
  const say = vi.fn().mockResolvedValue({ ts: 'say' });

  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(getMetricsEmitter(), 'emitFollowupQueue').mockResolvedValue(undefined);
    vi.spyOn(userSettingsStore, 'getUserAutoGoalEnabled').mockReturnValue(false);
    vi.spyOn(userSettingsStore, 'getUserGoalMaxContinuations').mockReturnValue(10);
    vi.spyOn(userSettingsStore, 'isUserAccepted').mockReturnValue(true);

    registrySession = {
      ownerId: 'U_OWNER',
      channelId: CHANNEL,
      threadTs: THREAD_TS,
      threadRootTs: THREAD_TS,
      sessionId: 'sess-1',
    };
    const claudeHandler = {
      getSessionKey: vi.fn().mockReturnValue(SESSION_KEY),
      getSession: vi.fn().mockReturnValue(registrySession),
      getSessionByKey: vi.fn((key: string) => (key === SESSION_KEY ? registrySession : undefined)),
      saveSessions: vi.fn(),
      canInterrupt: vi.fn().mockReturnValue(true),
      setActivityStateByKey: vi.fn(),
      broadcastSessionUpdate: vi.fn(),
    };
    const store = {
      load: () => undefined,
      save: (_snapshot: FollowupQueueSnapshot) => {},
      recoveryWarning: undefined,
    };
    const app = { client: {}, assistant: vi.fn() } as any;
    handler = new SlackHandler(app, claudeHandler as any, {} as any, { followupQueueStore: store });
    handlerAny = handler as any;
    handlerAny.slackApi = {
      addReaction: vi.fn().mockResolvedValue(undefined),
      removeReaction: vi.fn().mockResolvedValue(undefined),
      postMessage: vi.fn().mockResolvedValue({ ts: 'm' }),
      postSystemMessage: vi.fn().mockResolvedValue({ ts: 'm' }),
      deleteMessage: vi.fn().mockResolvedValue(undefined),
      postEphemeral: vi.fn().mockResolvedValue({ ts: 'eph' }),
      getUserName: vi.fn().mockResolvedValue('Other'),
    };
    handlerAny.assistantStatusManager = {
      bumpEpoch: vi.fn().mockReturnValue(1),
      setStatus: vi.fn().mockResolvedValue(undefined),
      clearStatus: vi.fn().mockResolvedValue(undefined),
    };
    handlerAny.inputProcessor = {
      processFiles: vi.fn().mockResolvedValue({ files: [], shouldContinue: true }),
      routeCommand: vi.fn().mockResolvedValue({ handled: false }),
    };
    handlerAny.messageValidator = {
      validateWorkingDirectory: vi.fn().mockReturnValue({ valid: true, workingDirectory: '/tmp/work' }),
    };
    handlerAny.sessionInitializer = {
      validateWorkingDirectory: vi.fn().mockResolvedValue({ valid: true, workingDirectory: '/tmp/work' }),
      initialize: vi.fn().mockImplementation(async () => ({
        session: registrySession,
        sessionKey: SESSION_KEY,
        isNewSession: false,
        userName: 'Someone',
        workingDirectory: '/tmp/work',
        abortController: new AbortController(),
        halted: false,
      })),
    };
    handlerAny.threadPanel = {
      create: vi.fn().mockResolvedValue(undefined),
      updatePanel: vi.fn().mockResolvedValue(undefined),
      clearChoice: vi.fn().mockResolvedValue(undefined),
    };
    startWithContinuation = vi.fn().mockResolvedValue({ hasPendingChoice: false });
    handlerAny.createAgentSession = vi.fn().mockImplementation(() => ({
      startWithContinuation,
      getLastTurnSucceeded: () => true,
      getRetryAfterMs: () => undefined,
    }));

    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sh-instr-'));
    approvals = new InstructionApprovals({
      storeFile: path.join(dir, 'instruction-approvals.json'),
      getSession: (key) => (key === SESSION_KEY ? registrySession : undefined),
      saveSessions: vi.fn(),
      isTrusted: () => false,
      trust: vi.fn(),
      // The production release: the held event through the normal entry, carrying the approval id.
      release: async (request, held) => {
        if (held.kind !== 'message') return;
        const event = {
          ...held.event,
          routeContext: { ...((held.event.routeContext as object) ?? {}), instructionApprovalId: request.requestId },
        };
        await handler.handleMessage(event as any, say);
      },
    });
    handler.setInstructionApprovals(approvals);
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const queue = () => handlerAny.getFollowupQueue();

  it("the owner's own message runs as before", async () => {
    await handler.handleMessage(message(), say);
    expect(startWithContinuation).toHaveBeenCalledTimes(1);
    expect(approvals.pendingFor(SESSION_KEY)).toEqual([]);
  });

  it('someone else’s message is held — not run — and the owner is asked', async () => {
    await handler.handleMessage(message({ user: 'U_OTHER', ts: '300.1', text: '배포해줘' }), say);
    expect(startWithContinuation).not.toHaveBeenCalled();
    expect(handlerAny.inputProcessor.routeCommand).not.toHaveBeenCalled();
    const pending = approvals.pendingFor(SESSION_KEY);
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({ requesterId: 'U_OTHER', requesterName: 'Other', count: 1, preview: '배포해줘' });
  });

  it('while a turn runs, someone else’s message is neither queued nor steered into it', async () => {
    let finish!: () => void;
    startWithContinuation.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () => resolve({ hasPendingChoice: false });
        }),
    );
    const running = handler.handleMessage(message({ ts: '300.2' }), say);
    await vi.waitFor(() => expect(startWithContinuation).toHaveBeenCalledTimes(1));
    await handler.handleMessage(message({ user: 'U_OTHER', ts: '300.3', text: '이것도 해줘' }), say);
    expect(
      queue()
        .list(SESSION_KEY)
        .map((item: any) => item.message.ts),
    ).not.toContain('300.3');
    expect(queue().holdsPending(CHANNEL, '300.3')).toBe(false);
    expect(approvals.pendingFor(SESSION_KEY)).toHaveLength(1);
    finish();
    await running;
    expect(startWithContinuation).toHaveBeenCalledTimes(1);
  });

  // Z 2026-12-18 — the card stays 실행 중 while the work goes on and moves to 응답 필요 once it stops. A card patch never
  // moves columns and the turn's own pushes land while its run still holds the session, so the chain's end pushes the
  // board — read with no turn held — and a run with more work queued behind it pushes nothing.
  /** A turn that holds the session (its request controller) until `finish`, as the stream executor's turn does. */
  function heldTurn(): { finish: () => void } {
    const turn = { finish: () => {} };
    startWithContinuation.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          const controller = new AbortController();
          handlerAny.requestCoordinator.setController(SESSION_KEY, controller);
          turn.finish = () => {
            handlerAny.requestCoordinator.removeController(SESSION_KEY, controller);
            resolve({ hasPendingChoice: false });
          };
        }),
    );
    return turn;
  }
  /** Each board push, with whether a turn still held the session when it was read. */
  function pushes(): boolean[] {
    const heldAtPush: boolean[] = [];
    const broadcast = handlerAny.claudeHandler.broadcastSessionUpdate as ReturnType<typeof vi.fn>;
    broadcast.mockReset();
    broadcast.mockImplementation(() => heldAtPush.push(handlerAny.goalBoardRuntimeOf(SESSION_KEY).turnHeld));
    return heldAtPush;
  }

  it('the turn ends while someone’s instruction is held: the board is pushed at the chain’s end, no turn held', async () => {
    const turn = heldTurn();
    const running = handler.handleMessage(message({ ts: '310.1' }), say);
    await vi.waitFor(() => expect(startWithContinuation).toHaveBeenCalledTimes(1));
    await handler.handleMessage(message({ user: 'U_OTHER', ts: '310.2', text: '이것도 해줘' }), say);
    expect(approvals.pendingFor(SESSION_KEY)).toHaveLength(1);
    const heldAtPush = pushes();
    turn.finish();
    await running;
    await vi.waitFor(() => expect(heldAtPush).not.toHaveLength(0));
    expect(heldAtPush).toEqual([false]);
  });

  it('the owner’s queued follow-up runs next: no push between the runs, one when the chain ends', async () => {
    const first = heldTurn();
    const running = handler.handleMessage(message({ ts: '320.1' }), say);
    await vi.waitFor(() => expect(startWithContinuation).toHaveBeenCalledTimes(1));
    await handler.handleMessage(message({ ts: '320.2', text: '이어서 이것도' }), say);
    await handler.handleMessage(message({ user: 'U_OTHER', ts: '320.3', text: '이것도 해줘' }), say);
    expect(approvals.pendingFor(SESSION_KEY)).toHaveLength(1);
    expect(
      queue()
        .list(SESSION_KEY)
        .map((item: any) => item.message.ts),
    ).toContain('320.2');
    const heldAtPush = pushes();
    // The gap between the runs: the first run let its slot go and the drain has not taken the next one yet — the
    // chain is still open (the board keeps the card 실행 중 whatever reads it then).
    const openInGap: boolean[] = [];
    const second = heldTurn();
    const sweep = handlerAny.sweepSteerBucketsIfIdle.bind(handler);
    handlerAny.sweepSteerBucketsIfIdle = async (key: string) => {
      openInGap.push(handler.isChainOpen(SESSION_KEY) && !handler.isFollowupTurnBusy(SESSION_KEY));
      return sweep(key);
    };
    first.finish();
    await vi.waitFor(() => expect(startWithContinuation).toHaveBeenCalledTimes(2));
    for (let i = 0; i < 4; i++) await new Promise((r) => setImmediate(r));
    expect(heldAtPush).toEqual([]);
    expect(openInGap[0]).toBe(true);
    second.finish();
    await running;
    await vi.waitFor(() => expect(heldAtPush).not.toHaveLength(0));
    expect(heldAtPush).toEqual([false]);
    expect(handler.isChainOpen(SESSION_KEY)).toBe(false);
  });

  it('a settled run’s gap is open until the next run starts or the chain ends — never longer than its bound', () => {
    const report = {
      sessionKey: SESSION_KEY,
      runId: 90,
      turnEpoch: 1,
      kind: 'initial',
      outcome: { result: 'safe' },
      itemDisposition: 'none',
      canDrain: true,
    };
    handlerAny.observeDispatcherNotice({ type: 'run-settled', sessionKey: SESSION_KEY, report });
    expect(handler.isChainOpen(SESSION_KEY)).toBe(true);
    // The next run's slot covers it from its start.
    handlerAny.observeDispatcherNotice({
      type: 'run-started',
      sessionKey: SESSION_KEY,
      runId: 91,
      turnEpoch: 2,
      kind: 'drain',
    });
    expect(handler.isChainOpen(SESSION_KEY)).toBe(false);
    // A path that never reaches its chain's end cannot keep a real 응답 필요 hidden past the bound.
    const settledAt = Date.now();
    const now = vi.spyOn(Date, 'now').mockReturnValue(settledAt); // the notice reads the clock itself
    try {
      handlerAny.observeDispatcherNotice({
        type: 'run-settled',
        sessionKey: SESSION_KEY,
        report: { ...report, runId: 91 },
      });
      now.mockReturnValue(settledAt + SlackHandler.CHAIN_GAP_MAX_MS + 1);
      expect(handler.isChainOpen(SESSION_KEY)).toBe(false);
    } finally {
      now.mockRestore();
    }
  });

  it('a restart drain ends its chain too: the gap closes and the board is pushed for a held instruction', async () => {
    await handler.handleMessage(message({ user: 'U_OTHER', ts: '330.1', text: '이것도 해줘' }), say);
    expect(approvals.pendingFor(SESSION_KEY)).toHaveLength(1);
    handlerAny.followupQueue.enqueue(SESSION_KEY, message({ ts: '330.2', text: '재시작 뒤 남은 지시' }));
    const heldAtPush = pushes();
    expect(handlerAny.drainIdleRestartRequeued([SESSION_KEY])).toBe(1);
    await vi.waitFor(() => expect(startWithContinuation).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(heldAtPush).not.toHaveLength(0));
    expect(heldAtPush).toEqual([false]);
    expect(handler.isChainOpen(SESSION_KEY)).toBe(false);
  });

  it('a run with nothing held (and no goal) ends without an extra board push', async () => {
    const heldAtPush = pushes();
    await handler.handleMessage(message({ ts: '310.3' }), say);
    for (let i = 0; i < 4; i++) await new Promise((r) => setImmediate(r));
    expect(startWithContinuation).toHaveBeenCalledTimes(1);
    expect(heldAtPush).toEqual([]);
  });

  it('once the owner approves, the held message runs — as the person who wrote it', async () => {
    await handler.handleMessage(message({ user: 'U_OTHER', ts: '300.4', text: '배포해줘' }), say);
    const [{ requestId }] = approvals.pendingFor(SESSION_KEY);
    const answer = approvals.answer({ requestId, decision: 'approve', actor: 'U_OWNER', surface: 'slack' });
    expect(answer.ok).toBe(true);
    if (answer.ok) await answer.done;
    await vi.waitFor(() => expect(startWithContinuation).toHaveBeenCalledTimes(1));
    const initArgs = handlerAny.sessionInitializer.initialize.mock.calls[0][0];
    expect(initArgs.user ?? initArgs.event?.user).toBe('U_OTHER');
  });

  it('a one-time approval does not cover the next message', async () => {
    await handler.handleMessage(message({ user: 'U_OTHER', ts: '300.5' }), say);
    const [{ requestId }] = approvals.pendingFor(SESSION_KEY);
    const answer = approvals.answer({ requestId, decision: 'approve', actor: 'U_OWNER', surface: 'slack' });
    if (answer.ok) await answer.done;
    await vi.waitFor(() => expect(startWithContinuation).toHaveBeenCalledTimes(1));
    await handler.handleMessage(message({ user: 'U_OTHER', ts: '300.6' }), say);
    expect(startWithContinuation).toHaveBeenCalledTimes(1);
    expect(approvals.pendingFor(SESSION_KEY)).toHaveLength(1);
  });

  it('a person approved for this session runs without asking', async () => {
    registrySession.approvedInstructors = ['U_OTHER'];
    await handler.handleMessage(message({ user: 'U_OTHER', ts: '300.7' }), say);
    expect(startWithContinuation).toHaveBeenCalledTimes(1);
    expect(approvals.pendingFor(SESSION_KEY)).toEqual([]);
  });

  it('a made-up approval id on the event releases nothing', async () => {
    await handler.handleMessage(
      message({ user: 'U_OTHER', ts: '300.8', routeContext: { instructionApprovalId: 'iap_forged' } }),
      say,
    );
    expect(startWithContinuation).not.toHaveBeenCalled();
    expect(approvals.pendingFor(SESSION_KEY)).toHaveLength(1);
  });

  it('a queued message of someone else that reaches a dispatch another way is held there too', async () => {
    // Parked before the gate (or before its writer lost an approval), then drained.
    const parked = queue().enqueue(SESSION_KEY, message({ user: 'U_OTHER', ts: '300.9', text: '큐에 있던 지시' }));
    expect(parked.status).toBe('queued');
    const outcome = await handlerAny.processMessage(parked.item.message, say);
    expect(outcome).toEqual({ result: 'safe' });
    expect(startWithContinuation).not.toHaveBeenCalled();
    expect(approvals.pendingFor(SESSION_KEY)[0]).toMatchObject({ requesterId: 'U_OTHER', preview: '큐에 있던 지시' });
  });

  it('a non-owner’s control command (`!`, `goal pause`, `%model`) is held too — it changes the owner’s session (trinity R1)', async () => {
    const abort = vi.spyOn(handlerAny.requestCoordinator, 'abortSession');
    await handler.handleMessage(message({ user: 'U_OTHER', ts: '302.1', text: '!' }), say);
    await handler.handleMessage(message({ user: 'U_OTHER', ts: '302.2', text: 'goal pause' }), say);
    await handler.handleMessage(message({ user: 'U_OTHER', ts: '302.3', text: '%model sonnet' }), say);
    expect(abort).not.toHaveBeenCalled();
    expect(handlerAny.inputProcessor.routeCommand).not.toHaveBeenCalled();
    expect(startWithContinuation).not.toHaveBeenCalled();
    expect(approvals.pendingFor(SESSION_KEY)[0]).toMatchObject({ requesterId: 'U_OTHER', count: 3 });
    // The owner's own control still runs at once.
    await handler.handleMessage(message({ ts: '302.4', text: '%model sonnet' }), say);
    expect(handlerAny.inputProcessor.routeCommand).toHaveBeenCalledTimes(1);
  });

  // Z 2026-11-23: "내가 어드민인데 … 내가 왜 중지 못함? … 어드민이면 다른 사람 작업 중지할수 있게 픽스해"
  describe('an admin’s bare `!` stops someone else’s work at once (Z 2026-11-23)', () => {
    const previousAdmins = process.env.ADMIN_USERS;
    beforeEach(async () => {
      process.env.ADMIN_USERS = 'U_ADMIN';
      (await import('../admin-utils')).resetAdminUsersCache();
    });
    afterEach(async () => {
      if (previousAdmins === undefined) delete process.env.ADMIN_USERS;
      else process.env.ADMIN_USERS = previousAdmins;
      (await import('../admin-utils')).resetAdminUsersCache();
    });

    it('while the owner’s turn runs, the admin’s `!` aborts it — not held for the owner', async () => {
      let finish!: () => void;
      startWithContinuation.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = () => resolve({ hasPendingChoice: false });
          }),
      );
      const running = handler.handleMessage(message({ ts: '303.1' }), say);
      await vi.waitFor(() => expect(startWithContinuation).toHaveBeenCalledTimes(1));
      const abort = vi.spyOn(handlerAny.requestCoordinator, 'abortSession');
      await handler.handleMessage(message({ user: 'U_ADMIN', ts: '303.2', text: '!' }), say);
      expect(abort).toHaveBeenCalledWith(SESSION_KEY);
      expect(approvals.pendingFor(SESSION_KEY)).toEqual([]);
      finish();
      await running;
    });

    it('only the bare stop: the admin’s `!{prompt}` and words stay held — they would run in the owner’s session', async () => {
      const abort = vi.spyOn(handlerAny.requestCoordinator, 'abortSession');
      await handler.handleMessage(message({ user: 'U_ADMIN', ts: '303.3', text: '!이거 대신 해' }), say);
      await handler.handleMessage(message({ user: 'U_ADMIN', ts: '303.4', text: '배포해줘' }), say);
      expect(abort).not.toHaveBeenCalled();
      expect(startWithContinuation).not.toHaveBeenCalled();
      expect(approvals.pendingFor(SESSION_KEY)[0]).toMatchObject({ requesterId: 'U_ADMIN', count: 2 });
    });

    it('on a session whose goal runs, the admin’s `!` pauses the goal first — a stop alone would not hold', async () => {
      registrySession.goal = { goalId: 'g1', objective: 'PR 리뷰', status: 'active' };
      const order: string[] = [];
      const pause = vi.spyOn(handler, 'pauseGoalForStop').mockImplementation(() => {
        order.push('pause');
        return { outcome: 'paused', inPlace: false };
      });
      const abort = vi.spyOn(handlerAny.requestCoordinator, 'abortSession').mockImplementation(() => {
        order.push('abort');
        return false;
      });
      await handler.handleMessage(message({ user: 'U_ADMIN', ts: '303.6', text: '!' }), say);
      expect(pause).toHaveBeenCalledWith(SESSION_KEY, 'g1', 'slack');
      expect(abort).toHaveBeenCalledWith(SESSION_KEY);
      expect(order).toEqual(['pause', 'abort']);
    });

    it('the owner’s own `!` keeps its meaning — it does not pause the goal', async () => {
      registrySession.goal = { goalId: 'g1', objective: 'PR 리뷰', status: 'active' };
      const pause = vi.spyOn(handler, 'pauseGoalForStop');
      await handler.handleMessage(message({ ts: '303.7', text: '!' }), say);
      expect(pause).not.toHaveBeenCalled();
    });

    it('an admin’s `!` that is a verbatim prompt (a `/z goal` objective) is words, not a stop — still held', async () => {
      const abort = vi.spyOn(handlerAny.requestCoordinator, 'abortSession');
      await handler.handleMessage(
        message({ user: 'U_ADMIN', ts: '303.8', text: '!', routeContext: { verbatimPrompt: true } }),
        say,
      );
      expect(abort).not.toHaveBeenCalled();
      expect(startWithContinuation).not.toHaveBeenCalled();
      expect(approvals.pendingFor(SESSION_KEY)[0]).toMatchObject({ requesterId: 'U_ADMIN', count: 1 });
    });

    // Z 2026-11-27 — "권한 물어볼필요 없이 다른 사람의 세션에 직접 지시를 내릴 수 있어야함" (관리자 모드, the dashboard).
    it('an admin’s instruction sent in 관리자 모드 runs at once — as the admin, not held for the owner', async () => {
      await handler.handleMessage(
        message({ user: 'U_ADMIN', ts: '304.1', text: '배포해줘', routeContext: { adminModeInstruction: true } }),
        say,
      );
      expect(startWithContinuation).toHaveBeenCalledTimes(1);
      expect(approvals.pendingFor(SESSION_KEY)).toEqual([]);
      const initArgs = handlerAny.sessionInitializer.initialize.mock.calls[0][0];
      expect(initArgs.user ?? initArgs.event?.user).toBe('U_ADMIN');
    });

    it('queued behind a turn and drained later, the 관리자 모드 instruction still runs (the mode survives the queue)', async () => {
      const parked = queue().enqueue(
        SESSION_KEY,
        message({ user: 'U_ADMIN', ts: '304.2', text: '큐에 있던 지시', routeContext: { adminModeInstruction: true } }),
      );
      expect(parked.status).toBe('queued');
      await handlerAny.processMessage(parked.item.message, say);
      expect(startWithContinuation).toHaveBeenCalledTimes(1);
      expect(approvals.pendingFor(SESSION_KEY)).toEqual([]);
    });

    it('the 관리자 모드 flag on a non-admin’s message releases nothing — still held for the owner', async () => {
      await handler.handleMessage(
        message({ user: 'U_OTHER', ts: '304.3', text: '배포해줘', routeContext: { adminModeInstruction: true } }),
        say,
      );
      expect(startWithContinuation).not.toHaveBeenCalled();
      expect(approvals.pendingFor(SESSION_KEY)[0]).toMatchObject({ requesterId: 'U_OTHER' });
    });

    it('a non-admin’s bare `!` is still held for the owner', async () => {
      const abort = vi.spyOn(handlerAny.requestCoordinator, 'abortSession');
      await handler.handleMessage(message({ user: 'U_OTHER', ts: '303.5', text: '!' }), say);
      expect(abort).not.toHaveBeenCalled();
      expect(approvals.pendingFor(SESSION_KEY)[0]).toMatchObject({ requesterId: 'U_OTHER', count: 1 });
    });
  });

  // #1533 (review R2 of #1553): a node card's emergency /compact replay runs as the person who sent the overflowed turn
  // — a turn the gate already let through. The host's mark admits that very message only: bound to its session, its
  // sender, its ts and the sha256 of its words. Edited words, another message or a bare claim go through the gate.
  describe('the admitted replay of a node card', () => {
    const replay = (over: Record<string, unknown> = {}, admission?: string) => {
      const base = { user: 'U_OTHER', ts: '301.5', text: '관리자 지시', ...over } as Record<string, any>;
      const mark =
        admission ??
        replayAdmission({
          channel: base.channel ?? message().channel,
          threadTs: base.thread_ts ?? message().thread_ts,
          user: 'U_OTHER',
          ts: '301.5',
          text: '관리자 지시',
        });
      return message({ ...base, routeContext: { admittedReplay: mark } } as any);
    };

    it('the untouched replay runs as its sender, not held again', async () => {
      await handler.handleMessage(replay(), say);
      expect(approvals.pendingFor(SESSION_KEY)).toEqual([]);
      expect(startWithContinuation).toHaveBeenCalledTimes(1);
    });

    it('edited words (a queued replay’s Edit) go through the gate', async () => {
      await handler.handleMessage(replay({ text: '고친 지시' }), say);
      expect(startWithContinuation).not.toHaveBeenCalled();
      expect(approvals.pendingFor(SESSION_KEY)[0]).toMatchObject({ requesterId: 'U_OTHER', preview: '고친 지시' });
    });

    it('the same mark on another message, or a mark that is not the admission, admits nothing', async () => {
      await handler.handleMessage(replay({ ts: '301.9' }), say);
      await handler.handleMessage(replay({ ts: '302.1' }, 'true'), say);
      expect(startWithContinuation).not.toHaveBeenCalled();
      expect(approvals.pendingFor(SESSION_KEY)[0]).toMatchObject({ requesterId: 'U_OTHER', count: 2 });
    });
  });

  it('a cron job its project’s owner let in opens the task on their word, and nobody else’s event does', () => {
    const letInBy = (over: object) => handlerAny.letNewTaskInBy(message({ user: 'U_OTHER', ...over }));
    const routeContext = { cronFire: true, cronLetInBy: 'U_OWNER' };
    expect(letInBy({ synthetic: true, routeContext })).toBe('U_OWNER');
    expect(letInBy({ routeContext })).toBeUndefined();
    expect(letInBy({ synthetic: true, routeContext: { cronLetInBy: 'U_OWNER' } })).toBeUndefined();
    expect(letInBy({ synthetic: true, routeContext: { cronFire: true } })).toBeUndefined();
  });

  it('a host turn (synthetic) and a top-level message are not held', async () => {
    await handler.handleMessage(message({ user: 'U_OTHER', ts: '301.0', synthetic: true }), say);
    expect(approvals.pendingFor(SESSION_KEY)).toEqual([]);
  });
});
