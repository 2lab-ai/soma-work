import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../admin-utils', () => ({
  isAdminUser: vi.fn((userId: string) => userId === 'U_ADMIN'),
}));

import { setInstructionApprovals } from '../../../instruction-approval';
import { ChoiceActionHandler, FORM_OWNER_ONLY_ERROR } from '../choice-action-handler';

/**
 * #767 (trinity R1) — an answer to the owner's question from someone else is an
 * instruction too: it is handed to the message gate (which holds it for the
 * owner) BEFORE the question is consumed, so the question stays open; a
 * multi-question form is the owner's (or an approved person's) to answer.
 */

const SESSION_KEY = 'C123:thread-root';

function setup(allowed: boolean) {
  const session = {
    ownerId: 'U_OWNER',
    channelId: 'C123',
    threadRootTs: 'thread-root',
    threadTs: 'thread-root',
    activityState: 'waiting',
    actionPanel: {
      waitingForChoice: true,
      choiceMessageTs: 'choice-ts',
      pendingChoice: { kind: 'single', turnId: 't1', choiceTs: 'choice-ts' },
      pendingQuestion: { type: 'user_choice', question: 'Q?', choices: [{ id: '1', label: 'A' }], askRef: 'ask-1' },
    } as Record<string, unknown>,
  };
  const allows = vi.fn().mockReturnValue(allowed);
  setInstructionApprovals({ allows } as any);
  const slackApi = {
    updateMessage: vi.fn().mockResolvedValue(undefined),
    postEphemeral: vi.fn().mockResolvedValue(undefined),
    postMessage: vi.fn().mockResolvedValue({ ts: 'posted' }),
  };
  const messageHandler = vi.fn().mockResolvedValue(undefined);
  const threadPanel = {
    resolveChoice: vi.fn().mockResolvedValue(true),
    clearChoice: vi.fn().mockResolvedValue(undefined),
    attachChoice: vi.fn().mockResolvedValue(undefined),
  };
  const claudeHandler = {
    getSessionByKey: vi.fn().mockReturnValue(session),
    setActivityStateByKey: vi.fn(),
  };
  const handler = new ChoiceActionHandler(
    { slackApi, claudeHandler, messageHandler, threadPanel } as any,
    { get: () => undefined, set() {}, delete() {}, getFormsBySession: () => new Map() } as any,
  );
  return { handler, slackApi, messageHandler, threadPanel, allows, session };
}

function click(user: string) {
  return {
    user: { id: user },
    channel: { id: 'C123' },
    message: { ts: 'choice-ts', thread_ts: 'thread-root' },
    actions: [
      { value: JSON.stringify({ sessionKey: SESSION_KEY, choiceId: '1', label: 'A', question: 'Q?', turnId: 't1' }) },
    ],
  };
}

describe('ChoiceActionHandler — someone else’s answer waits for the owner (#767)', () => {
  afterEach(() => setInstructionApprovals(undefined));

  it('a Slack choice from someone else is handed to the gate; the question is not consumed', async () => {
    const { handler, messageHandler, threadPanel, slackApi, allows } = setup(false);
    await handler.handleUserChoice(click('U_OTHER'));
    expect(allows).toHaveBeenCalledWith(expect.objectContaining({ sessionKey: SESSION_KEY, senderId: 'U_OTHER' }));
    expect(threadPanel.resolveChoice).not.toHaveBeenCalled();
    expect(messageHandler).toHaveBeenCalledWith(
      expect.objectContaining({ user: 'U_OTHER', channel: 'C123', thread_ts: 'thread-root', text: '1' }),
      expect.any(Function),
    );
    expect(slackApi.postEphemeral).toHaveBeenCalledWith('C123', 'U_OTHER', expect.stringContaining('승인'));
  });

  it('two answers to the same question are two held items — each has its own ts, not the question’s (trinity R2)', async () => {
    const { handler, messageHandler } = setup(false);
    await handler.handleUserChoice(click('U_OTHER'));
    await new Promise((r) => setTimeout(r, 2));
    await handler.handleUserChoice(click('U_OTHER'));
    const tss = messageHandler.mock.calls.map((c: any[]) => c[0].ts);
    expect(tss).toHaveLength(2);
    expect(new Set(tss).size).toBe(2);
    expect(tss).not.toContain('choice-ts');
  });

  it('a dashboard choice from someone else is held the same way', async () => {
    const { handler, messageHandler, threadPanel } = setup(false);
    await handler.handleChoiceFromDashboard(SESSION_KEY, '1', 'A', 'Q?', 'U_OTHER');
    expect(threadPanel.resolveChoice).not.toHaveBeenCalled();
    expect(messageHandler).toHaveBeenCalledWith(
      expect.objectContaining({ user: 'U_OTHER', text: '1' }),
      expect.any(Function),
    );
  });

  it('what is held names the question it is to, from Slack and from the dashboard', async () => {
    const { handler, messageHandler } = setup(false);
    await handler.handleUserChoice(click('U_OTHER'));
    await handler.handleChoiceFromDashboard(SESSION_KEY, '1', 'A', 'Q?', 'U_OTHER');
    expect(messageHandler.mock.calls.map(([event]) => event.answersAsk)).toEqual(['ask-1', 'ask-1']);
  });

  it('nothing is held for a question that is over: a card of an earlier one, or none open', async () => {
    const { handler, messageHandler, slackApi, session } = setup(false);
    session.actionPanel.pendingChoice = { kind: 'single', turnId: 't2', choiceTs: 'next-ts' };
    await handler.handleUserChoice(click('U_OTHER'));
    // The card says that it is over, as it does to its owner.
    expect(slackApi.updateMessage).toHaveBeenCalledWith(
      'C123',
      'choice-ts',
      expect.stringContaining('유효하지 않습니다'),
      expect.anything(),
      [],
    );
    delete session.actionPanel.pendingQuestion;
    await expect(handler.handleChoiceFromDashboard(SESSION_KEY, '1', 'A', 'Q?', 'U_OTHER')).rejects.toThrow(
      'Session is not waiting for a choice',
    );
    expect(messageHandler).not.toHaveBeenCalled();
  });

  it('a multi-question form from someone else is refused on the dashboard (403 words)', async () => {
    const { handler } = setup(false);
    await expect(handler.handleMultiChoiceFromDashboard(SESSION_KEY, {}, 'U_OTHER')).rejects.toThrow(
      FORM_OWNER_ONLY_ERROR,
    );
    await expect(handler.handleSubmitRecommendedFromDashboard(SESSION_KEY, 'U_OTHER')).rejects.toThrow(
      FORM_OWNER_ONLY_ERROR,
    );
  });

  it('someone else cannot change the owner’s form selections — select, edit, reset (astra R3)', async () => {
    const { handler, slackApi } = setup(false);
    const body = (value: Record<string, unknown>) => ({
      user: { id: 'U_OTHER' },
      channel: { id: 'C123' },
      message: { ts: 'form-ts', thread_ts: 'thread-root' },
      actions: [{ value: JSON.stringify({ sessionKey: SESSION_KEY, formId: 'f1', questionId: 'q1', ...value }) }],
    });
    const forms = new Map<string, any>([
      [
        'f1',
        {
          formId: 'f1',
          sessionKey: SESSION_KEY,
          channel: 'C123',
          threadTs: 'thread-root',
          messageTs: 'form-ts',
          questions: [
            {
              id: 'q1',
              question: 'Q1?',
              choices: [
                { id: '1', label: 'A' },
                { id: '2', label: 'B' },
              ],
            },
          ],
          selections: { q1: { choiceId: '1', label: 'A' } },
          createdAt: Date.now(),
        },
      ],
    ]);
    const formStore = {
      get: (id: string) => forms.get(id),
      set: (id: string, v: any) => forms.set(id, v),
      delete: (id: string) => forms.delete(id),
      getFormsBySession: () => new Map(forms),
    };
    (handler as any).formStore = formStore;
    const before = JSON.stringify(formStore.get('f1') ?? null);
    await handler.handleMultiChoice(body({ choiceId: '2', label: 'B' }));
    await handler.handleEditChoice(body({}));
    await handler.handleFormReset(body({}));
    expect(JSON.stringify(formStore.get('f1') ?? null)).toBe(before);
    expect(slackApi.postEphemeral).toHaveBeenCalledTimes(3);
    for (const call of slackApi.postEphemeral.mock.calls) expect(call[2]).toContain('소유자');
  });

  it('the owner (or an approved person) answers as before', async () => {
    const { handler, slackApi, allows } = setup(true);
    await handler.handleUserChoice(click('U_OWNER'));
    expect(allows).toHaveBeenCalled();
    // Not handed to the gate: no "waits for the owner" line to the clicker.
    expect(slackApi.postEphemeral).not.toHaveBeenCalledWith(
      'C123',
      'U_OWNER',
      expect.stringContaining('소유자가 승인하면'),
    );
  });
});

// Z 2026-11-27 — "관리자 모드 키면 입력 대기중인 다른 사람의 작업에 선택할 수 있게 해줘".
describe('ChoiceActionHandler — an admin in 관리자 모드 answers anyone’s question from the dashboard', () => {
  afterEach(() => setInstructionApprovals(undefined));

  /** The gate as it decides: only the 관리자 모드 flag lets this non-owner through. */
  function setupGate() {
    const result = setup(false);
    result.allows.mockImplementation((input: { adminMode?: boolean }) => input.adminMode === true);
    return result;
  }

  it('the single choice is answered at once, as the admin, and its turn carries the mode past the gate', async () => {
    const { handler, messageHandler, slackApi, allows } = setupGate();
    await handler.handleChoiceFromDashboard(SESSION_KEY, '1', 'A', 'Q?', 'U_ADMIN', { adminMode: true });
    expect(allows).toHaveBeenCalledWith(expect.objectContaining({ senderId: 'U_ADMIN', adminMode: true }));
    // #1474 — drawn by the answer itself: the card reads answered (not the "waits for the owner" hold).
    expect(slackApi.updateMessage.mock.calls.some((c: unknown[]) => String(c[2]).includes('선택: *1. A*'))).toBe(true);
    expect(messageHandler).toHaveBeenCalledWith(
      expect.objectContaining({
        user: 'U_ADMIN',
        text: '1',
        questionAnswer: true,
        routeContext: { adminModeInstruction: true },
      }),
      expect.any(Function),
    );
  });

  it('without the mode the same admin is held for the owner, as before', async () => {
    const { handler, messageHandler, slackApi, allows } = setupGate();
    await handler.handleChoiceFromDashboard(SESSION_KEY, '1', 'A', 'Q?', 'U_ADMIN');
    expect(allows).toHaveBeenCalledWith(expect.not.objectContaining({ adminMode: true }));
    expect(slackApi.updateMessage).not.toHaveBeenCalled();
    expect(messageHandler).toHaveBeenCalledWith(
      expect.not.objectContaining({ routeContext: expect.anything() }),
      expect.any(Function),
    );
  });

  it('the multi-question form and 추천 일괄 제출 are not refused in 관리자 모드', async () => {
    const { handler, allows, session } = setupGate();
    (session as any).actionPanel.pendingQuestion = {
      type: 'user_choices',
      question: 'Qs',
      questions: [{ id: 'q1', question: 'Q1?', choices: [{ id: '1', label: 'A' }], recommendedChoiceId: '1' }],
    };
    // Past the owner gate: the form's own checks answer now (no form record → a choice id is validated, etc.).
    await expect(
      handler.handleMultiChoiceFromDashboard(SESSION_KEY, { q1: { choiceId: '1', label: 'A' } }, 'U_ADMIN', {
        adminMode: true,
      }),
    ).resolves.toBeUndefined();
    expect(allows).toHaveBeenCalledWith(expect.objectContaining({ senderId: 'U_ADMIN', adminMode: true }));
    await expect(handler.handleSubmitRecommendedFromDashboard(SESSION_KEY, 'U_ADMIN')).rejects.toThrow(
      FORM_OWNER_ONLY_ERROR,
    );
  });
});

describe('ChoiceActionHandler — an admin answering a question asked for admins (#1070)', () => {
  afterEach(() => setInstructionApprovals(undefined));

  function adminQuestion(setupResult: ReturnType<typeof setup>) {
    (setupResult.session.actionPanel.pendingQuestion as any).audience = 'admins';
    return setupResult;
  }

  it('is not held for the owner: the question is answered, and the turn runs as the owner, naming the admin', async () => {
    const { handler, messageHandler, slackApi, allows } = adminQuestion(setup(false));
    const onClaimed = vi.fn();
    await handler.handleChoiceFromDashboard(SESSION_KEY, '1', 'A', 'Q?', 'U_ADMIN', { adminAnswer: true, onClaimed });
    expect(allows).not.toHaveBeenCalled();
    expect(onClaimed).toHaveBeenCalledTimes(1);
    // #1474 — drawn by the answer itself (no resolveChoice): the card names the admin who answered.
    expect(
      slackApi.updateMessage.mock.calls.some((c: unknown[]) => String(c[2]).includes('대시보드 · <@U_ADMIN>')),
    ).toBe(true);
    expect(messageHandler).toHaveBeenCalledWith(
      expect.objectContaining({ user: 'U_OWNER', text: '1\n\n(관리자 <@U_ADMIN>가 대시보드 관리자 승인에서 답함)' }),
      expect.any(Function),
    );
  });

  it('the legacy (non-P3) path also runs the turn as the owner and names the admin', async () => {
    const result = adminQuestion(setup(false));
    (result.session.actionPanel as any).pendingChoice = undefined;
    await result.handler.handleChoiceFromDashboard(SESSION_KEY, '1', 'A', 'Q?', 'U_ADMIN', { adminAnswer: true });
    expect(result.threadPanel.resolveChoice).not.toHaveBeenCalled();
    expect(result.slackApi.updateMessage.mock.calls[0][2]).toContain('대시보드 · <@U_ADMIN>');
    expect(result.messageHandler).toHaveBeenCalledWith(
      expect.objectContaining({ user: 'U_OWNER', text: expect.stringMatching(/^1\n\n\(관리자 <@U_ADMIN>/) }),
      expect.any(Function),
    );
  });

  it('refuses the flag from a non-admin or for the owner’s own question, before anything is consumed', async () => {
    const asNonAdmin = adminQuestion(setup(false));
    await expect(
      asNonAdmin.handler.handleChoiceFromDashboard(SESSION_KEY, '1', 'A', 'Q?', 'U_OTHER', { adminAnswer: true }),
    ).rejects.toThrow('Not an admin question');
    const ownersQuestion = setup(false);
    await expect(
      ownersQuestion.handler.handleChoiceFromDashboard(SESSION_KEY, '1', 'A', 'Q?', 'U_ADMIN', { adminAnswer: true }),
    ).rejects.toThrow('Not an admin question');
    for (const { threadPanel, messageHandler } of [asNonAdmin, ownersQuestion]) {
      expect(threadPanel.resolveChoice).not.toHaveBeenCalled();
      expect(messageHandler).not.toHaveBeenCalled();
    }
  });

  it('without the flag an admin who is not the owner is still held, as before', async () => {
    const { handler, threadPanel, messageHandler } = adminQuestion(setup(false));
    await handler.handleChoiceFromDashboard(SESSION_KEY, '1', 'A', 'Q?', 'U_ADMIN');
    expect(threadPanel.resolveChoice).not.toHaveBeenCalled();
    expect(messageHandler).toHaveBeenCalledWith(
      expect.not.objectContaining({ routeContext: expect.anything() }),
      expect.any(Function),
    );
  });
});
