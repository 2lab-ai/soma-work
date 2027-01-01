/**
 * SSOT 2026-11-02 — the one answer path, with the AI's advice.
 *
 * T4: a prompt the AI advised against is asked twice. A plain approve is
 * refused (`confirm_required`) and stores nothing; only the second, explicit
 * `approve_confirmed` runs it. Enforced here, so Slack and the dashboard ask
 * twice alike.
 *
 * T1: every answer is recorded in the session's work log as a `permission`
 * entry: who decided what, about which call, and what the AI advised.
 */

import { type PendingApproval, sharedStore } from 'somalib/permission/shared-store';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@soma/slack/pipeline/stream-executor', () => ({ recordConversationWorkLog: vi.fn() }));

import { recordConversationWorkLog } from '@soma/slack/pipeline/stream-executor';
import { resetAdminUsersCache } from '../admin-utils';
import { answerPermissionPrompt, isPermissionPromptDecision } from '../permission-prompt-response';

const ids: string[] = [];
const DENY = { recommendation: 'deny' as const, summary: '홈 폴더를 지웁니다', risk: '되돌릴 수 없습니다' };
const APPROVE = { recommendation: 'approve' as const, summary: '빌드 폴더를 지웁니다', risk: '빌드 산출물만' };

async function seed(overrides: Partial<PendingApproval> = {}): Promise<string> {
  const id = `approval_advice_${Date.now()}_${Math.random().toString(36).slice(2)}`;
  ids.push(id);
  await sharedStore.storePendingApproval(id, {
    kind: 'tool_permission',
    tool_name: 'Bash',
    input: { command: 'rm -rf ~/work' },
    channel: 'C_ADV',
    thread_ts: '171.002',
    user: 'U_REQ',
    created_at: Date.now(),
    expires_at: Date.now() + 60_000,
    rule_ids: ['rm-recursive'],
    ...overrides,
  });
  return id;
}

function sessions() {
  return {
    getSessionKey: vi.fn((channel: string, threadTs?: string) => `${channel}-${threadTs ?? ''}`),
    disableDangerousRules: vi.fn(),
    getSession: vi.fn((_channel: string, _threadTs?: string) => ({ conversationId: 'conv-1' })),
  };
}

beforeEach(() => {
  vi.mocked(recordConversationWorkLog).mockClear();
});

afterEach(async () => {
  for (const id of ids.splice(0)) await sharedStore.cleanup(id);
});

describe('second confirmation (T4)', () => {
  it('accepts approve_confirmed as a decision', () => {
    expect(isPermissionPromptDecision('approve_confirmed')).toBe(true);
  });

  it.each([
    'approve',
    'approve_disable_rule',
  ] as const)('refuses a plain %s on a prompt the AI advised against, storing nothing', async (decision) => {
    const id = await seed({ advice: DENY });
    const reg = sessions();
    const result = await answerPermissionPrompt({ approvalId: id, actor: 'U_REQ', decision, sessions: reg });
    expect(result).toEqual({ ok: false, reason: 'confirm_required', advice: DENY });
    // Not claimed: the prompt is still open to the confirmed answer.
    expect(await sharedStore.getPendingApproval(id)).not.toBeNull();
    expect(reg.disableDangerousRules).not.toHaveBeenCalled();
    expect(recordConversationWorkLog).not.toHaveBeenCalled();
  });

  // Z 2026-11-27 (review R1) — the requester and an admin in 관리자 모드 answer one prompt: one's first ask stays.
  it("an admin's first ask does not erase the requester's: the requester's confirmation still runs", async () => {
    const prev = process.env.ADMIN_USERS;
    process.env.ADMIN_USERS = 'U_ADMIN';
    resetAdminUsersCache();
    try {
      const id = await seed({ advice: DENY });
      expect(await answerPermissionPrompt({ approvalId: id, actor: 'U_REQ', decision: 'approve' })).toMatchObject({
        ok: false,
        reason: 'confirm_required',
      });
      expect(
        await answerPermissionPrompt({ approvalId: id, actor: 'U_ADMIN', decision: 'approve', adminMode: true }),
      ).toMatchObject({ ok: false, reason: 'confirm_required' });
      const confirmed = await answerPermissionPrompt({ approvalId: id, actor: 'U_REQ', decision: 'approve_confirmed' });
      expect(confirmed.ok).toBe(true);
    } finally {
      if (prev === undefined) delete process.env.ADMIN_USERS;
      else process.env.ADMIN_USERS = prev;
      resetAdminUsersCache();
    }
  });

  it('runs it on approve_confirmed after the first ask — and does not silence any rule', async () => {
    const id = await seed({ advice: DENY });
    const reg = sessions();
    expect(
      await answerPermissionPrompt({ approvalId: id, actor: 'U_REQ', decision: 'approve', sessions: reg }),
    ).toMatchObject({ ok: false, reason: 'confirm_required' });
    const result = await answerPermissionPrompt({
      approvalId: id,
      actor: 'U_REQ',
      decision: 'approve_confirmed',
      sessions: reg,
    });
    expect(result).toMatchObject({ ok: true, disabledRuleIds: [] });
    const stored = await sharedStore.waitForPermissionResponse(id, 1500);
    expect(stored.behavior).toBe('allow');
    expect(reg.disableDangerousRules).not.toHaveBeenCalled();
  });

  // Review R1 (astra P1): the second answer must follow a first ask the server made — an approve_confirmed sent
  // straight away is itself only the first answer.
  it('an approve_confirmed with no first ask is refused like a first approve, then the next one runs', async () => {
    const id = await seed({ advice: DENY });
    const first = await answerPermissionPrompt({ approvalId: id, actor: 'U_REQ', decision: 'approve_confirmed' });
    expect(first).toEqual({ ok: false, reason: 'confirm_required', advice: DENY });
    expect(await sharedStore.getPendingApproval(id)).not.toBeNull();
    const second = await answerPermissionPrompt({ approvalId: id, actor: 'U_REQ', decision: 'approve_confirmed' });
    expect(second.ok).toBe(true);
  });

  it("the first ask is the asker's: another user's refused attempt does not count, and a deny ends it", async () => {
    const id = await seed({ advice: DENY });
    await answerPermissionPrompt({ approvalId: id, actor: 'U_OTHER', decision: 'approve' });
    expect(
      await answerPermissionPrompt({ approvalId: id, actor: 'U_REQ', decision: 'approve_confirmed' }),
    ).toMatchObject({ ok: false, reason: 'confirm_required' });
  });

  it('a deny on a red prompt needs no second answer', async () => {
    const id = await seed({ advice: DENY });
    const result = await answerPermissionPrompt({ approvalId: id, actor: 'U_REQ', decision: 'deny' });
    expect(result.ok).toBe(true);
  });

  it('a green prompt, or one with no advice, approves at once', async () => {
    const green = await seed({ advice: APPROVE });
    expect((await answerPermissionPrompt({ approvalId: green, actor: 'U_REQ', decision: 'approve' })).ok).toBe(true);
    const none = await seed();
    expect((await answerPermissionPrompt({ approvalId: none, actor: 'U_REQ', decision: 'approve' })).ok).toBe(true);
  });

  it('only the requester may confirm', async () => {
    const id = await seed({ advice: DENY });
    const result = await answerPermissionPrompt({ approvalId: id, actor: 'U_OTHER', decision: 'approve_confirmed' });
    expect(result).toMatchObject({ ok: false, reason: 'not_requester' });
  });
});

describe('the answer in the work log (T1)', () => {
  it('records an approve of a Slack prompt in its session work log', async () => {
    const id = await seed({ advice: APPROVE });
    await answerPermissionPrompt({ approvalId: id, actor: 'U_REQ', decision: 'approve', sessions: sessions() });
    expect(recordConversationWorkLog).toHaveBeenCalledTimes(1);
    const [conversationId, entry] = vi.mocked(recordConversationWorkLog).mock.calls[0];
    expect(conversationId).toBe('conv-1');
    expect(entry).toMatchObject({
      kind: 'permission',
      tool: 'Bash',
      ok: true,
      permission: { decision: 'approve', by: 'U_REQ', ai: 'approve' },
    });
    expect(entry.text).toContain('승인');
    expect(entry.text).toContain('rm -rf ~/work');
  });

  it('records the words of a yes that came through the project’s chat', async () => {
    const id = await seed();
    const said = 'go ahead';
    await answerPermissionPrompt({ approvalId: id, actor: 'U_REQ', decision: 'approve', sessions: sessions(), said });
    const [, entry] = vi.mocked(recordConversationWorkLog).mock.calls[0];
    expect(entry).toMatchObject({ permission: { decision: 'approve', by: 'U_REQ' }, chatQuote: said });
  });

  it('a yes from the chat that is let go of again leaves the prompt to whoever pressed meanwhile', async () => {
    for (const holds of [false, true]) {
      const id = await seed();
      let deny: ReturnType<typeof answerPermissionPrompt> | undefined;
      const claims = vi.spyOn(sharedStore, 'claimPermissionResponse');
      const release = sharedStore.releasePermissionClaim.bind(sharedStore);
      // It lets go only once the press has found the prompt taken.
      const releases = vi.spyOn(sharedStore, 'releasePermissionClaim').mockImplementation(async (which) => {
        await vi.waitFor(() => expect(claims).toHaveBeenCalledTimes(2));
        expect(await claims.mock.results[1].value).toBe(false);
        return release(which);
      });
      // The card is pressed once the chat has the prompt, and before it looks whether its yes still holds.
      const stands = () => {
        deny = answerPermissionPrompt({ approvalId: id, actor: 'U_REQ', decision: 'deny' });
        return holds;
      };
      const yes = await answerPermissionPrompt({ approvalId: id, actor: 'U_REQ', decision: 'approve', stands });
      expect(yes, `${holds}`).toMatchObject(holds ? { ok: true } : { ok: false, reason: 'taken_back' });
      expect(await deny, `${holds}`).toMatchObject(holds ? { ok: false, reason: 'already_answered' } : { ok: true });
      claims.mockRestore();
      releases.mockRestore();
    }
  });

  it('a second yes from the chat that came too late does not hide the first from whoever pressed', async () => {
    const id = await seed();
    let second: ReturnType<typeof answerPermissionPrompt> | undefined;
    let deny: ReturnType<typeof answerPermissionPrompt> | undefined;
    const release = sharedStore.releasePermissionClaim.bind(sharedStore);
    const claims = vi.spyOn(sharedStore, 'claimPermissionResponse');
    const releases = vi.spyOn(sharedStore, 'releasePermissionClaim').mockImplementation(async (which) => {
      // The second has lost, and the card is pressed after that.
      expect(await second).toMatchObject({ ok: false, reason: 'already_answered' });
      deny = answerPermissionPrompt({ approvalId: id, actor: 'U_REQ', decision: 'deny' });
      await vi.waitFor(() => expect(claims).toHaveBeenCalledTimes(3));
      expect(await claims.mock.results[2].value).toBe(false);
      return release(which);
    });
    const from = { approvalId: id, actor: 'U_REQ', decision: 'approve' as const };
    const stands = () => {
      second ??= answerPermissionPrompt({ ...from, stands: () => true });
      return false;
    };
    expect(await answerPermissionPrompt({ ...from, stands })).toMatchObject({ ok: false, reason: 'taken_back' });
    expect(await deny).toMatchObject({ ok: true });
    claims.mockRestore();
    releases.mockRestore();
  });

  it('records a confirmed approve against the AI advice, saying so', async () => {
    const id = await seed({ advice: DENY });
    await answerPermissionPrompt({ approvalId: id, actor: 'U_REQ', decision: 'approve', sessions: sessions() });
    await answerPermissionPrompt({
      approvalId: id,
      actor: 'U_REQ',
      decision: 'approve_confirmed',
      sessions: sessions(),
    });
    const [, entry] = vi.mocked(recordConversationWorkLog).mock.calls[0];
    expect(entry).toMatchObject({
      kind: 'permission',
      ok: true,
      permission: { decision: 'approve_confirmed', ai: 'deny' },
    });
    expect(entry.text).toContain('2차 확인');
  });

  it.each([
    ['deny', false, '거부'],
    ['explain', false, '설명'],
  ] as const)('records %s', async (decision, ok, word) => {
    const id = await seed();
    await answerPermissionPrompt({ approvalId: id, actor: 'U_REQ', decision, sessions: sessions() });
    const [, entry] = vi.mocked(recordConversationWorkLog).mock.calls[0];
    expect(entry).toMatchObject({ kind: 'permission', ok, permission: { decision } });
    expect(entry.text).toContain(word);
  });

  it('records nothing for a refused answer', async () => {
    const id = await seed();
    await answerPermissionPrompt({ approvalId: id, actor: 'U_OTHER', decision: 'approve', sessions: sessions() });
    expect(recordConversationWorkLog).not.toHaveBeenCalled();
  });

  it('still answers when the work log cannot be reached', async () => {
    vi.mocked(recordConversationWorkLog).mockImplementationOnce(() => {
      throw new Error('store down');
    });
    const id = await seed();
    const result = await answerPermissionPrompt({
      approvalId: id,
      actor: 'U_REQ',
      decision: 'approve',
      sessions: sessions(),
    });
    expect(result.ok).toBe(true);
  });
});
