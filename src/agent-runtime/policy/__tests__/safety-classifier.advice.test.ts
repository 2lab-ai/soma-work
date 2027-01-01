/**
 * SSOT 2026-11-02 T2 — every permission prompt the user sees carries the
 * auto-mode guardian's advice: what the call does, why it is risky, and
 * whether to accept it (`approve` | `deny`).
 *
 * The guardian already judges the escalated call; it now answers with the
 * advice in the same JSON, so a prompt costs no second model call.
 */

import { describe, expect, it, vi } from 'vitest';
import { LlmSafetyClassifier, parseSafetyVerdict, type SafetyClassifyRequest } from '../safety-classifier';

const REQ: SafetyClassifyRequest = {
  toolName: 'Bash',
  command: 'rm -rf ./build',
  toolInput: { command: 'rm -rf ./build' },
  matchedRuleIds: ['rm-recursive'],
  cwd: '/tmp/U1/repo',
  user: 'U1',
};

describe('parseSafetyVerdict — advice (T2)', () => {
  it('deny: the call goes to the person, with the advice', () => {
    const v = parseSafetyVerdict(
      '{"recommendation":"deny","summary":"저장소 전체를 지웁니다","risk":"되돌릴 수 없습니다","reason":"broad delete"}',
    );
    expect(v.verdict).toBe('ask');
    expect(v.advice).toEqual({ recommendation: 'deny', summary: '저장소 전체를 지웁니다', risk: '되돌릴 수 없습니다' });
  });

  // Z 2026-12-31: green is what runs. The guardian used to give two answers (a verdict and a recommendation), and a
  // call it recommended approving still waited for the person when its verdict was `ask`.
  it('approve: the call runs — there is no "approve, but ask"', () => {
    const v = parseSafetyVerdict(
      '{"recommendation":"approve","summary":"빌드 폴더를 지웁니다","risk":"빌드 산출물만 사라집니다","reason":"scoped"}',
    );
    expect(v).toMatchObject({ verdict: 'allow', reason: 'scoped', advice: { recommendation: 'approve' } });
    expect(parseSafetyVerdict('{"verdict":"ask","recommendation":"approve"}').verdict).toBe('allow');
  });

  it('asks, with no advice, when the recommendation is missing or not one of approve / deny', () => {
    for (const raw of [
      '{"reason":"x"}',
      '{"recommendation":"maybe","summary":"a","risk":"b"}',
      '{"verdict":"allow"}',
    ]) {
      expect(parseSafetyVerdict(raw)).toMatchObject({ verdict: 'ask' });
      expect(parseSafetyVerdict(raw).advice).toBeUndefined();
    }
  });

  it('cuts long advice text', () => {
    const long = 'x'.repeat(5000);
    const v = parseSafetyVerdict(JSON.stringify({ recommendation: 'deny', summary: long, risk: long }));
    expect(v.advice?.summary.length).toBeLessThanOrEqual(400);
    expect(v.advice?.risk.length).toBeLessThanOrEqual(400);
  });

  // Review R1 (astra P1): a reply that also says "allow" next to a "deny" is never auto-approved.
  it('a deny is an ask whatever else the reply says, keeping the red advice', () => {
    const v = parseSafetyVerdict('{"verdict":"allow","recommendation":"deny","summary":"s","risk":"r","reason":"x"}');
    expect(v.verdict).toBe('ask');
    expect(v.advice?.recommendation).toBe('deny');
  });

  it('still fails closed to ask, with no advice, on garbage', () => {
    const v = parseSafetyVerdict('not json');
    expect(v.verdict).toBe('ask');
    expect(v.advice).toBeUndefined();
  });
});

describe('LlmSafetyClassifier — the prompt asks for the advice (T2)', () => {
  it('asks what the call does, why it is risky, and approve or deny', async () => {
    const chat = vi.fn().mockResolvedValue('{"recommendation":"deny","summary":"s","risk":"r","reason":"x"}');
    const v = await new LlmSafetyClassifier(chat, { timeoutMs: 5000 }).classify(REQ);
    const prompt = chat.mock.calls[0][0] as string;
    expect(prompt).toContain('"recommendation"');
    expect(prompt).toContain('"summary"');
    expect(prompt).toContain('"risk"');
    // The guardian is told what its answer does: approve is not advice to a reader, it runs the call.
    expect(prompt).not.toContain('"verdict"');
    expect(prompt).toMatch(/"approve": it runs at once/);
    expect(v.advice).toEqual({ recommendation: 'deny', summary: 's', risk: 'r' });
  });

  // Its answer runs the call, so it must not lean on a sandbox that is not there (an admin may turn it off).
  it('claims the sandbox only where there is one', async () => {
    const chat = vi.fn().mockResolvedValue('{"recommendation":"deny"}');
    const c = new LlmSafetyClassifier(chat, { timeoutMs: 5000 });
    await c.classify({ ...REQ, sandboxed: true });
    await c.classify({ ...REQ, sandboxed: false });
    expect(chat.mock.calls[0][0]).toContain('runs inside an OS sandbox');
    expect(chat.mock.calls[1][0]).not.toContain('runs inside an OS sandbox');
    expect(chat.mock.calls[1][0]).toContain('No OS sandbox holds this agent');
  });

  it('says no static rule flagged the call when none did (a prompt with no dangerous-rule hit)', async () => {
    const chat = vi.fn().mockResolvedValue('{"recommendation":"approve","summary":"s","risk":"r"}');
    await new LlmSafetyClassifier(chat, { timeoutMs: 5000 }).classify({
      ...REQ,
      toolName: 'Write',
      command: '',
      toolInput: { file_path: '/tmp/U1/repo/a.txt', content: 'hello' },
      matchedRuleIds: [],
    });
    const prompt = chat.mock.calls[0][0] as string;
    expect(prompt).not.toContain('A static rule already flagged');
    // A non-Bash call is shown by its input.
    expect(prompt).toContain('/tmp/U1/repo/a.txt');
  });
});
