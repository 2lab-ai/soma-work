/**
 * GoalActionHandler — interactive goal buttons (S1) + cap-decision DM (S3).
 *
 * Locks the codex-review guards:
 *   - Delete of the active goal auto-advances + kicks the loop (resumeGoalLoop).
 *   - Continue/Cancel DM bind to the ACTIVE goal with a PENDING decision only;
 *     a stale click (no capDmPendingAt, or a different/queued goal) is rejected
 *     without mutating state.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConversationSession, SessionGoal } from '../../../types';
import { encodeGoalActionValue } from '../../goal-blocks';
import { GoalActionHandler } from '../goal-action-handler';

vi.mock('../../goal-loop-resume', () => ({
  resumeGoalLoop: vi.fn(),
  setGoalLoopResumeHandler: vi.fn(),
  getHostGoalActionHandler: vi.fn(() => undefined),
}));

import { HostGoalActionError } from '../../goal-host-actions';
import { getHostGoalActionHandler, resumeGoalLoop } from '../../goal-loop-resume';

const resumeGoalLoopMock = vi.mocked(resumeGoalLoop);
const getHostGoalActionHandlerMock = vi.mocked(getHostGoalActionHandler);

beforeEach(() => {
  resumeGoalLoopMock.mockClear();
  getHostGoalActionHandlerMock.mockReset();
  getHostGoalActionHandlerMock.mockReturnValue(undefined);
});

const SESSION_KEY = 'C1:T1';

function makeGoal(overrides: Partial<SessionGoal> = {}): SessionGoal {
  return {
    goalId: 'goal-1',
    objective: 'ship it',
    status: 'active',
    createdAt: 1,
    updatedAt: 1,
    createdBy: 'U-owner',
    continuationCount: 10,
    maxContinuations: 10,
    ...overrides,
  };
}

function makeSession(overrides: Partial<ConversationSession> = {}): ConversationSession {
  return {
    ownerId: 'U-owner',
    channelId: 'C1',
    threadTs: 'T1',
    goal: makeGoal(),
    ...overrides,
  } as ConversationSession;
}

function makeHandler(session?: ConversationSession) {
  const saveSessions = vi.fn();
  const handler = new GoalActionHandler({
    slackApi: { postSystemMessage: vi.fn().mockResolvedValue({}) } as any,
    claudeHandler: {
      getSessionByKey: vi.fn().mockReturnValue(session),
      saveSessions,
      saveSessionsOrThrow: saveSessions,
    } as any,
  });
  return { handler, saveSessions };
}

function body(goalId: string, userId = 'U-owner') {
  return {
    user: { id: userId },
    actions: [{ value: encodeGoalActionValue({ sessionKey: SESSION_KEY, goalId, channel: 'C1', threadTs: 'T1' }) }],
  };
}

describe('GoalActionHandler — delete (S1)', () => {
  it('deleting the active goal with a queued goal auto-advances and kicks the loop', async () => {
    const session = makeSession({
      goal: makeGoal({ goalId: 'g-active' }),
      goalQueue: [makeGoal({ goalId: 'g-next', objective: 'next', status: 'queued' })],
    });
    const { handler } = makeHandler(session);
    const respond = vi.fn().mockResolvedValue(undefined);

    await handler.handleDelete(body('g-active'), respond);

    expect(session.goal?.objective).toBe('next');
    expect(resumeGoalLoopMock).toHaveBeenCalledWith(SESSION_KEY);
    expect(respond).toHaveBeenCalledWith(expect.objectContaining({ replace_original: true }));
  });

  it('rejects a non-owner delete', async () => {
    const session = makeSession();
    const { handler, saveSessions } = makeHandler(session);
    const respond = vi.fn().mockResolvedValue(undefined);

    await handler.handleDelete(body('goal-1', 'U-other'), respond);

    expect(saveSessions).not.toHaveBeenCalled();
    expect(respond).toHaveBeenCalledWith(expect.objectContaining({ text: expect.stringContaining('소유자') }));
  });
});

/**
 * SSOT 2026-10-21: with the host wired, the Delete button takes the SAME path
 * as the dashboard — the promoted goal starts with its opening turn admitted
 * through the follow-up fence, not with a bare loop kick.
 */
/**
 * .prd/39 D12 · A14 (X14) — a 🗑️ on an old `goal` message's queued line, clicked after that goal was promoted, asks
 * the host for the place the line was shown (`queued`); the host answers that the list changed, and the goal that
 * runs now stays. Computed at click time, the place read `current` and deleted the running goal.
 */
describe('GoalActionHandler — delete asks for the place the line was shown (X14)', () => {
  it('a queued line clicked after its goal was promoted asks for queued, not current', async () => {
    const session = makeSession({ goal: makeGoal({ goalId: 'g-promoted' }) });
    const hostAction = vi.fn().mockRejectedValue(new HostGoalActionError(409, 'The goal list changed — refresh'));
    getHostGoalActionHandlerMock.mockReturnValue(hostAction);
    const { handler } = makeHandler(session);
    const respond = vi.fn().mockResolvedValue(undefined);
    const shownQueued = {
      user: { id: 'U-owner' },
      actions: [
        {
          value: encodeGoalActionValue({
            sessionKey: SESSION_KEY,
            goalId: 'g-promoted',
            channel: 'C1',
            threadTs: 'T1',
            place: 'queued',
          }),
        },
      ],
    };

    await handler.handleDelete(shownQueued, respond);

    expect(hostAction).toHaveBeenCalledWith(
      SESSION_KEY,
      { action: 'delete', goalId: 'g-promoted', expect: 'queued' },
      'U-owner',
    );
    expect(session.goal?.goalId).toBe('g-promoted');
    expect(respond).toHaveBeenCalledWith(expect.objectContaining({ text: expect.stringContaining('changed') }));
  });
});

describe('GoalActionHandler — delete through the host goal action', () => {
  it('delegates deleting the current goal with expect=current and never mutates locally', async () => {
    const session = makeSession({
      goal: makeGoal({ goalId: 'g-active' }),
      goalQueue: [makeGoal({ goalId: 'g-next', objective: 'next', status: 'queued' })],
    });
    const hostAction = vi.fn().mockResolvedValue({
      outcome: 'deleted',
      goalId: 'g-active',
      promoted: { goalId: 'g-next', objective: 'next' },
    });
    getHostGoalActionHandlerMock.mockReturnValue(hostAction);
    const { handler, saveSessions } = makeHandler(session);
    const respond = vi.fn().mockResolvedValue(undefined);

    await handler.handleDelete(body('g-active'), respond);

    expect(hostAction).toHaveBeenCalledWith(
      SESSION_KEY,
      { action: 'delete', goalId: 'g-active', expect: 'current' },
      'U-owner',
    );
    expect(session.goal?.goalId, 'the host owns the mutation').toBe('g-active');
    expect(saveSessions).not.toHaveBeenCalled();
    expect(resumeGoalLoopMock).not.toHaveBeenCalled();
    expect(respond).toHaveBeenCalledWith(expect.objectContaining({ text: expect.stringContaining('next') }));
  });

  it('delegates a queued goal with expect=queued', async () => {
    const session = makeSession({
      goal: makeGoal({ goalId: 'g-active' }),
      goalQueue: [makeGoal({ goalId: 'g-next', objective: 'next', status: 'queued' })],
    });
    const hostAction = vi.fn().mockResolvedValue({ outcome: 'deleted', goalId: 'g-next' });
    getHostGoalActionHandlerMock.mockReturnValue(hostAction);
    const { handler } = makeHandler(session);

    await handler.handleDelete(body('g-next'), vi.fn().mockResolvedValue(undefined));

    expect(hostAction).toHaveBeenCalledWith(
      SESSION_KEY,
      { action: 'delete', goalId: 'g-next', expect: 'queued' },
      'U-owner',
    );
  });

  it('shows a host refusal (stale / not started) as an ephemeral warning', async () => {
    const session = makeSession({ goal: makeGoal({ goalId: 'g-active' }) });
    getHostGoalActionHandlerMock.mockReturnValue(
      vi.fn().mockRejectedValue(new HostGoalActionError(409, 'The current goal has changed — refresh and try again')),
    );
    const { handler } = makeHandler(session);
    const respond = vi.fn().mockResolvedValue(undefined);

    await handler.handleDelete(body('g-active'), respond);

    expect(respond).toHaveBeenCalledWith(
      expect.objectContaining({ response_type: 'ephemeral', text: expect.stringContaining('changed') }),
    );
  });
});

describe('GoalActionHandler — ⏸️ pause / ▶️ resume through the host goal action (SSOT 2026-11-06)', () => {
  it('pause hands the goal to the host and says which goal runs next; the handler mutates nothing itself', async () => {
    const session = makeSession({
      goal: makeGoal({ goalId: 'g-active' }),
      goalQueue: [makeGoal({ goalId: 'g-next', objective: 'next', status: 'queued' })],
    });
    const hostAction = vi.fn().mockResolvedValue({
      outcome: 'paused',
      goalId: 'g-active',
      promoted: { goalId: 'g-next', objective: 'next' },
    });
    getHostGoalActionHandlerMock.mockReturnValue(hostAction);
    const { handler, saveSessions } = makeHandler(session);
    const respond = vi.fn().mockResolvedValue(undefined);

    await handler.handlePause(body('g-active'), respond);

    expect(hostAction).toHaveBeenCalledWith(SESSION_KEY, { action: 'pause', goalId: 'g-active' }, 'U-owner');
    expect(saveSessions).not.toHaveBeenCalled();
    expect(respond).toHaveBeenCalledWith(
      expect.objectContaining({ replace_original: true, text: expect.stringContaining('next') }),
    );
  });

  it('resume says where the goal landed: next behind the running goal, or the current goal now', async () => {
    const session = makeSession({
      goal: makeGoal({ goalId: 'g-active' }),
      goalPaused: [makeGoal({ goalId: 'g-paused', objective: 'held', status: 'paused' })],
    });
    const hostAction = vi
      .fn()
      .mockResolvedValueOnce({ outcome: 'resumed', goalId: 'g-paused', placement: 'next' })
      .mockResolvedValueOnce({ outcome: 'resumed', goalId: 'g-paused', placement: 'current', opening: 'started' });
    getHostGoalActionHandlerMock.mockReturnValue(hostAction);
    const { handler } = makeHandler(session);
    const respond = vi.fn().mockResolvedValue(undefined);

    await handler.handleResume(body('g-paused'), respond);
    await handler.handleResume(body('g-paused'), respond);

    expect(hostAction).toHaveBeenCalledWith(SESSION_KEY, { action: 'resume', goalId: 'g-paused' }, 'U-owner');
    expect(respond.mock.calls[0][0].text).toContain('다음에 시작');
    expect(respond.mock.calls[1][0].text).toContain('지금 goal로 시작');
  });

  it('a non-owner click, a host refusal, and no host wired are ephemeral warnings', async () => {
    const session = makeSession({ goal: makeGoal({ goalId: 'g-active' }) });
    const { handler } = makeHandler(session);
    const respond = vi.fn().mockResolvedValue(undefined);

    await handler.handlePause(body('g-active', 'U-stranger'), respond);
    getHostGoalActionHandlerMock.mockReturnValue(
      vi.fn().mockRejectedValue(new HostGoalActionError(409, 'The current goal has changed — refresh and try again')),
    );
    await handler.handlePause(body('g-active'), respond);
    getHostGoalActionHandlerMock.mockReturnValue(undefined);
    await handler.handleResume(body('g-active'), respond);

    expect(respond.mock.calls.map((c) => c[0].response_type)).toEqual(['ephemeral', 'ephemeral', 'ephemeral']);
    expect(respond.mock.calls[1][0].text).toContain('changed');
    expect(session.goal?.status).toBe('active');
  });

  it('delete of a paused goal goes to the host with expect=paused', async () => {
    const session = makeSession({
      goal: makeGoal({ goalId: 'g-active' }),
      goalPaused: [makeGoal({ goalId: 'g-paused', status: 'paused' })],
    });
    const hostAction = vi.fn().mockResolvedValue({ outcome: 'deleted', goalId: 'g-paused' });
    getHostGoalActionHandlerMock.mockReturnValue(hostAction);
    const { handler } = makeHandler(session);

    await handler.handleDelete(body('g-paused'), vi.fn().mockResolvedValue(undefined));

    expect(hostAction).toHaveBeenCalledWith(
      SESSION_KEY,
      { action: 'delete', goalId: 'g-paused', expect: 'paused' },
      'U-owner',
    );
  });
});

describe('GoalActionHandler — cap-decision DM guards (S3, codex #2)', () => {
  it('Continue resets the counter + resumes ONLY when a decision is pending', async () => {
    const session = makeSession({ goal: makeGoal({ capDmPendingAt: 123, continuationCount: 10 }) });
    const { handler } = makeHandler(session);
    const respond = vi.fn().mockResolvedValue(undefined);

    await handler.handleContinueDm(body('goal-1'), respond);

    expect(session.goal?.continuationCount).toBe(0);
    expect(session.goal?.capDmPendingAt).toBeUndefined();
    expect(resumeGoalLoopMock).toHaveBeenCalledWith(SESSION_KEY);
  });

  it('Continue is a no-op stale click when capDmPendingAt is NOT set', async () => {
    const session = makeSession({ goal: makeGoal({ capDmPendingAt: undefined, continuationCount: 7 }) });
    const { handler, saveSessions } = makeHandler(session);
    const respond = vi.fn().mockResolvedValue(undefined);

    await handler.handleContinueDm(body('goal-1'), respond);

    expect(session.goal?.continuationCount).toBe(7); // untouched
    expect(resumeGoalLoopMock).not.toHaveBeenCalled();
    expect(saveSessions).not.toHaveBeenCalled();
    expect(respond).toHaveBeenCalledWith(expect.objectContaining({ text: expect.stringContaining('유효하지 않은') }));
  });

  it('Cancel on a goalId that is no longer the active goal is a stale no-op', async () => {
    const session = makeSession({ goal: makeGoal({ goalId: 'g-current', capDmPendingAt: 123 }) });
    const { handler, saveSessions } = makeHandler(session);
    const respond = vi.fn().mockResolvedValue(undefined);

    await handler.handleCancelDm(body('g-OLD'), respond);

    expect(session.goal?.status).toBe('active'); // not paused
    expect(saveSessions).not.toHaveBeenCalled();
  });

  it('Cancel pauses the active goal when a decision is pending', async () => {
    const session = makeSession({ goal: makeGoal({ capDmPendingAt: 123 }) });
    const { handler } = makeHandler(session);
    const respond = vi.fn().mockResolvedValue(undefined);

    await handler.handleCancelDm(body('goal-1'), respond);

    expect(session.goal?.status).toBe('paused');
    expect(session.goal?.capDmPendingAt).toBeUndefined();
  });

  // Continuation turns carry a one-line nudge; the objective reaches the
  // model only through the `<session-goal>` system block, which is rebuilt
  // only when `session.systemPrompt` is dropped. Every goal-state change must
  // drop it and advance the epoch, like `GoalHandler.persistGoalChange`.
  it('Cancel drops the cached system prompt and advances the epoch', async () => {
    const session = makeSession({
      goal: makeGoal({ capDmPendingAt: 123, epoch: 4 }),
      systemPrompt: '<session-goal status="active">stale</session-goal>',
    });
    const { handler, saveSessions } = makeHandler(session);

    await handler.handleCancelDm(body('goal-1'), vi.fn().mockResolvedValue(undefined));

    expect(session.goal?.status).toBe('paused');
    expect(session.systemPrompt).toBeUndefined();
    expect(session.goal?.epoch).toBe(5);
    expect(saveSessions).toHaveBeenCalled();
  });

  it('Continue drops the cached system prompt and advances the epoch before resuming', async () => {
    const session = makeSession({
      goal: makeGoal({ capDmPendingAt: 123, epoch: 4 }),
      systemPrompt: 'cached',
    });
    const { handler } = makeHandler(session);
    let promptAtResume: string | undefined = 'not-called';
    resumeGoalLoopMock.mockImplementationOnce(() => {
      promptAtResume = session.systemPrompt;
    });

    await handler.handleContinueDm(body('goal-1'), vi.fn().mockResolvedValue(undefined));

    expect(promptAtResume).toBeUndefined();
    expect(session.goal?.epoch).toBe(5);
  });

  it('Continue does NOT resurrect a goal that has since completed (round-2 #1)', async () => {
    // `goal done` with no queue keeps a status=complete goal in session.goal,
    // and capDmPendingAt may still be set if it was never cleared — a stale
    // Continue click must NOT flip it back to active.
    const session = makeSession({ goal: makeGoal({ status: 'complete', capDmPendingAt: 123 }) });
    const { handler, saveSessions } = makeHandler(session);
    const respond = vi.fn().mockResolvedValue(undefined);

    await handler.handleContinueDm(body('goal-1'), respond);

    expect(session.goal?.status).toBe('complete'); // not resurrected
    expect(resumeGoalLoopMock).not.toHaveBeenCalled();
    expect(saveSessions).not.toHaveBeenCalled();
  });
});

describe('GoalActionHandler — the DM and the dashboard card are one request (T2)', () => {
  function roundBody(goalId: string, decisionId: string, userId = 'U-owner') {
    return {
      user: { id: userId },
      actions: [
        {
          value: encodeGoalActionValue({ sessionKey: SESSION_KEY, goalId, channel: 'C1', threadTs: 'T1', decisionId }),
        },
      ],
    };
  }

  it('Continue from the DM answers its own round and rewrites the clicked DM', async () => {
    const session = makeSession({
      goal: makeGoal({ capDmPendingAt: 123, capDecisionId: 'round-2', capDmRef: { channel: 'D1', ts: '1.1' } }),
    });
    const { handler, saveSessions } = makeHandler(session);
    const respond = vi.fn().mockResolvedValue(undefined);

    await handler.handleContinueDm(roundBody('goal-1', 'round-2'), respond);

    expect(session.goal?.capDmPendingAt).toBeUndefined();
    expect(session.goal?.capDecisionId).toBeUndefined();
    expect(saveSessions).toHaveBeenCalled();
    expect(resumeGoalLoopMock).toHaveBeenCalledWith(SESSION_KEY);
    expect(respond).toHaveBeenCalledWith({ replace_original: true, text: '✅ goal을 계속 진행합니다.' });
  });

  it('a DM button from an earlier round is stale once the goal hit its budget again', async () => {
    const session = makeSession({
      goal: makeGoal({ capDmPendingAt: 456, capDecisionId: 'round-2', capDmRef: { channel: 'D1', ts: '2.2' } }),
    });
    const { handler, saveSessions } = makeHandler(session);
    const respond = vi.fn().mockResolvedValue(undefined);

    await handler.handleContinueDm(roundBody('goal-1', 'round-1'), respond);

    expect(session.goal?.capDmPendingAt).toBe(456);
    expect(saveSessions).not.toHaveBeenCalled();
    expect(resumeGoalLoopMock).not.toHaveBeenCalled();
    expect(respond).toHaveBeenCalledWith(expect.objectContaining({ text: expect.stringContaining('유효하지 않은') }));
  });

  it('a non-owner click is refused without touching the round', async () => {
    const session = makeSession({ goal: makeGoal({ capDmPendingAt: 1, capDecisionId: 'r' }) });
    const { handler } = makeHandler(session);
    const respond = vi.fn().mockResolvedValue(undefined);

    await handler.handleCancelDm(roundBody('goal-1', 'r', 'U-other'), respond);

    expect(session.goal?.status).toBe('active');
    expect(respond).toHaveBeenCalledWith(expect.objectContaining({ text: '❌ goal 소유자만 응답할 수 있습니다.' }));
  });
});

/**
 * .prd/39 I4 · X9 — every intent change moves the epoch through one `bumpEpoch`, which also ends the judge retry
 * window. The objective edit bumped inline and left the window: the retry armed for the old epoch never fires, and
 * the card kept advertising a re-check that never runs.
 */
describe('GoalActionHandler — the objective edit moves the epoch through bumpEpoch (X9)', () => {
  it('ends a waiting judge retry window with the epoch it moves', async () => {
    const session = makeSession({
      goal: makeGoal({ continuationCount: 2, epoch: 3, evalBackoffUntil: Date.now() + 60_000, evalRetryReason: '429' }),
    });
    const { handler } = makeHandler(session);
    const ack = vi.fn().mockResolvedValue(undefined);
    const view = {
      private_metadata: encodeGoalActionValue({
        sessionKey: SESSION_KEY,
        goalId: 'goal-1',
        channel: 'C1',
        threadTs: 'T1',
      }),
      state: { values: { goal_update_block: { goal_update_input: { value: '새 목표: 배포까지' } } } },
    };

    await handler.handleUpdateSubmit(ack, { user: { id: 'U-owner' }, view });

    expect(session.goal?.objective).toBe('새 목표: 배포까지');
    expect(session.goal?.epoch).toBe(4);
    expect(session.goal?.evalBackoffUntil).toBeUndefined();
    expect(session.goal?.evalRetryReason).toBeUndefined();
  });

  it('#1584: the owner’s new words sign the goal, not the skill of whoever set it', async () => {
    const edit = async (signedBy: string | undefined) => {
      const session = makeSession({ goal: makeGoal({ openingPrompt: 'the skill’s text', signedBy }) });
      const { handler } = makeHandler(session);
      const view = {
        private_metadata: encodeGoalActionValue({
          sessionKey: SESSION_KEY,
          goalId: 'goal-1',
          channel: 'C1',
          threadTs: 'T1',
        }),
        state: { values: { goal_update_block: { goal_update_input: { value: '새 목표' } } } },
      };
      await handler.handleUpdateSubmit(vi.fn().mockResolvedValue(undefined), { user: { id: 'U-owner' }, view });
      return session.goal;
    };
    const taken = await edit(undefined);
    expect(taken?.signedBy).toBe('U-owner');
    expect(taken?.openingPrompt).toBeUndefined();
    expect(await edit('U-owner')).toMatchObject({ signedBy: 'U-owner', openingPrompt: 'the skill’s text' });
  });
});
