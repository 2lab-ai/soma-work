/**
 * SSOT 2026-11-02 T2 — the advice reaches the prompt; 2026-12-31 — and a prompt the policy already answered never
 * reaches the person.
 *
 * The policy hook already asked the guardian about the call it escalates; it
 * leaves that advice on the board, keyed by the session, the tool and the
 * input. The permission prompt takes it. A prompt nothing escalated (legacy
 * mode asks for every tool) asks the guardian itself, within a time limit; a
 * guardian that fails or is too slow leaves the prompt with no advice.
 */

import { describe, expect, it, vi } from 'vitest';
import { PermissionAdviceBoard, settlePermissionPrompt } from '../permission-advice';
import type { PermissionMode } from '../permission-mode';
import type { SafetyClassifier } from '../safety-classifier';

const DENY = { recommendation: 'deny' as const, summary: '저장소를 지웁니다', risk: '되돌릴 수 없습니다' };
const APPROVE = { recommendation: 'approve' as const, summary: '파일을 씁니다', risk: '작업 폴더 안입니다' };

const NO_ADVICE = { decision: 'ask', advice: null };

function classifier(result: Awaited<ReturnType<SafetyClassifier['classify']>> | Promise<never>): SafetyClassifier {
  return { classify: vi.fn(() => Promise.resolve(result)) } as unknown as SafetyClassifier;
}

describe('PermissionAdviceBoard', () => {
  it('hands the advice to the prompt of the same session, tool and input — once', () => {
    const board = new PermissionAdviceBoard();
    board.put('S1', 'Bash', { command: 'rm -rf ./build', description: 'clean' }, DENY);
    // Key order of the input does not matter.
    expect(board.take('S1', 'Bash', { description: 'clean', command: 'rm -rf ./build' })).toEqual({ advice: DENY });
    expect(board.take('S1', 'Bash', { command: 'rm -rf ./build', description: 'clean' })).toBeUndefined();
  });

  it('matches an input whose undefined keys were dropped on the way (JSON drops them)', () => {
    const board = new PermissionAdviceBoard();
    board.put('S1', 'Bash', { command: 'a', timeout: undefined }, DENY);
    expect(board.take('S1', 'Bash', { command: 'a' })).toEqual({ advice: DENY });
  });

  it('keeps sessions, tools and inputs apart', () => {
    const board = new PermissionAdviceBoard();
    board.put('S1', 'Bash', { command: 'a' }, DENY);
    expect(board.take('S2', 'Bash', { command: 'a' })).toBeUndefined();
    expect(board.take('S1', 'Write', { command: 'a' })).toBeUndefined();
    expect(board.take('S1', 'Bash', { command: 'b' })).toBeUndefined();
  });

  // Review R1 (fable P3): two identical calls escalated at once each keep their own advice, oldest first.
  it('keeps two identical escalations apart, oldest first', () => {
    const board = new PermissionAdviceBoard();
    board.put('S1', 'Bash', { command: 'a' }, DENY);
    board.put('S1', 'Bash', { command: 'a' }, APPROVE);
    expect(board.take('S1', 'Bash', { command: 'a' })).toEqual({ advice: DENY });
    expect(board.take('S1', 'Bash', { command: 'a' })).toEqual({ advice: APPROVE });
    expect(board.take('S1', 'Bash', { command: 'a' })).toBeUndefined();
  });

  it('remembers that the guardian gave no advice, so the prompt does not ask again', () => {
    const board = new PermissionAdviceBoard();
    board.put('S1', 'Bash', { command: 'a' }, null);
    expect(board.take('S1', 'Bash', { command: 'a' })).toEqual({ advice: null });
  });

  it('forgets advice after its time to live', () => {
    let now = 1_000;
    const board = new PermissionAdviceBoard({ ttlMs: 100, now: () => now });
    board.put('S1', 'Bash', { command: 'a' }, DENY);
    now += 101;
    expect(board.take('S1', 'Bash', { command: 'a' })).toBeUndefined();
  });
});

describe('settlePermissionPrompt — the advice of a call that goes to the person', () => {
  // legacy: every prompt goes to the person, so what is left to check is the advice.
  const base = {
    scope: 'S1',
    toolName: 'Bash',
    input: { command: 'rm -rf ./build' },
    user: 'U1',
    mode: 'legacy' as const,
  };

  it('uses the advice the escalation left, without a second guardian call', async () => {
    const board = new PermissionAdviceBoard();
    board.put('S1', 'Bash', base.input, DENY);
    const c = classifier({ verdict: 'ask', reason: 'x', advice: APPROVE });
    expect(await settlePermissionPrompt({ ...base, board, classifier: c })).toMatchObject({
      decision: 'ask',
      advice: DENY,
    });
    expect(c.classify).not.toHaveBeenCalled();
  });

  it('asks the guardian when nothing was left (legacy mode)', async () => {
    const board = new PermissionAdviceBoard();
    const c = classifier({ verdict: 'ask', reason: 'x', advice: APPROVE });
    expect(await settlePermissionPrompt({ ...base, board, classifier: c })).toMatchObject({
      decision: 'ask',
      advice: APPROVE,
    });
    expect(c.classify).toHaveBeenCalledWith(
      expect.objectContaining({ toolName: 'Bash', command: 'rm -rf ./build', user: 'U1' }),
    );
  });

  it('gives no advice when the guardian throws', async () => {
    const board = new PermissionAdviceBoard();
    const c = { classify: vi.fn().mockRejectedValue(new Error('down')) } as unknown as SafetyClassifier;
    expect(await settlePermissionPrompt({ ...base, board, classifier: c })).toMatchObject(NO_ADVICE);
  });

  it('gives no advice when the guardian is slower than the limit', async () => {
    const board = new PermissionAdviceBoard();
    const c = { classify: vi.fn(() => new Promise(() => {})) } as unknown as SafetyClassifier;
    const started = Date.now();
    expect(await settlePermissionPrompt({ ...base, board, classifier: c, timeoutMs: 50 })).toMatchObject(NO_ADVICE);
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  // Review R1 (astra P2): the limit stops the guardian call too, not only the wait.
  it('aborts the guardian call when the limit is reached', async () => {
    let signal: AbortSignal | undefined;
    const c = {
      classify: vi.fn((req: { signal?: AbortSignal }) => {
        signal = req.signal;
        return new Promise(() => {});
      }),
    } as unknown as SafetyClassifier;
    await settlePermissionPrompt({ ...base, board: new PermissionAdviceBoard(), classifier: c, timeoutMs: 30 });
    expect(signal?.aborted).toBe(true);
  });

  // Review R1 (fable P2): the turn stopping ends the wait and the guardian call at once.
  it('stops at once, aborting the guardian call, when the turn is aborted', async () => {
    let signal: AbortSignal | undefined;
    const c = {
      classify: vi.fn((req: { signal?: AbortSignal }) => {
        signal = req.signal;
        return new Promise(() => {});
      }),
    } as unknown as SafetyClassifier;
    const turn = new AbortController();
    const started = Date.now();
    const pending = settlePermissionPrompt({
      ...base,
      board: new PermissionAdviceBoard(),
      classifier: c,
      timeoutMs: 60_000,
      signal: turn.signal,
    });
    turn.abort();
    expect(await pending).toMatchObject(NO_ADVICE);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(signal?.aborted).toBe(true);
  });

  it('gives no advice with no guardian wired', async () => {
    expect(await settlePermissionPrompt({ ...base, board: new PermissionAdviceBoard() })).toMatchObject(NO_ADVICE);
  });
});

/**
 * Z 2026-12-31 — the CLI raises prompts of its own for a call the policy hook already allowed: its delete checks
 * (`rm -f *`, `rm -f $OUT/*.log`, a script it cannot read in full) hold in `bypassPermissions` too, whatever the hook
 * answered. The policy's answer stands for exactly that call.
 */
describe('settlePermissionPrompt — a prompt the CLI raised for a call the policy did not stop', () => {
  const ID = 'toolu_1';
  const call = { scope: 'S1', toolName: 'Bash', toolUseId: ID, input: { command: 'rm -f *' }, user: 'U1' };
  const settle = (
    mode: PermissionMode,
    board: PermissionAdviceBoard,
    c?: SafetyClassifier,
    over: Partial<typeof call> = {},
  ) => settlePermissionPrompt({ ...call, ...over, mode, board, ...(c ? { classifier: c } : {}) });
  const green = () => classifier({ verdict: 'allow', reason: 'scoped', advice: APPROVE });
  const red = () => classifier({ verdict: 'ask', reason: 'broad', advice: DENY });

  it('bypass: runs it, and asks neither the person nor the guardian', async () => {
    const board = new PermissionAdviceBoard();
    board.pass('S1', ID, 'Bash', call.input, { by: 'policy' });
    const c = red();
    expect((await settle('bypass', board, c)).decision).toBe('allow');
    expect(c.classify).not.toHaveBeenCalled();
  });

  it('auto: the guardian cleared it at the hook → runs it without a second guardian call', async () => {
    const board = new PermissionAdviceBoard();
    board.pass('S1', ID, 'Bash', call.input, { by: 'guardian' });
    const c = red();
    expect((await settle('auto', board, c)).decision).toBe('allow');
    expect(c.classify).not.toHaveBeenCalled();
  });

  it('auto: only the static rules let it pass → the guardian judges it, and green runs at once', async () => {
    const board = new PermissionAdviceBoard();
    board.pass('S1', ID, 'Bash', call.input, { by: 'policy' });
    const c = green();
    expect((await settle('auto', board, c)).decision).toBe('allow');
    expect(c.classify).toHaveBeenCalledTimes(1);
  });

  it('auto: red goes to the person with the advice', async () => {
    const board = new PermissionAdviceBoard();
    board.pass('S1', ID, 'Bash', call.input, { by: 'policy' });
    expect(await settle('auto', board, red())).toMatchObject({ decision: 'ask', advice: DENY });
  });

  it('auto: no guardian answer (none wired, failed, too slow) goes to the person', async () => {
    for (const c of [undefined, { classify: vi.fn().mockRejectedValue(new Error('down')) } as SafetyClassifier]) {
      const board = new PermissionAdviceBoard();
      board.pass('S1', ID, 'Bash', call.input, { by: 'policy' });
      expect(await settle('auto', board, c)).toMatchObject(NO_ADVICE);
    }
  });

  it('auto: a call the guardian escalated at the hook still goes to the person', async () => {
    const board = new PermissionAdviceBoard();
    board.put('S1', 'Bash', call.input, DENY);
    const c = green();
    expect(await settle('auto', board, c)).toMatchObject({ decision: 'ask', advice: DENY });
    expect(c.classify).not.toHaveBeenCalled();
  });

  it('legacy: green goes to the person too — that mode asks for every tool', async () => {
    const board = new PermissionAdviceBoard();
    board.pass('S1', ID, 'Bash', call.input, { by: 'guardian' });
    expect(await settle('legacy', board, green())).toMatchObject({ decision: 'ask', advice: APPROVE });
  });

  it('a call the policy hook has no record of goes to the person, in every mode', async () => {
    for (const mode of ['bypass', 'auto', 'legacy'] as const) {
      expect((await settle(mode, new PermissionAdviceBoard(), green())).decision).toBe('ask');
    }
  });

  // Review of #1779: an id alone does not name a call — a hook of a plugin may rewrite the input after the policy judged it.
  it('the record is of the input judged: another command under the same id goes to the person', async () => {
    for (const mode of ['bypass', 'auto'] as const) {
      const board = new PermissionAdviceBoard();
      board.pass('S1', ID, 'Bash', call.input, { by: 'guardian' });
      const other = { input: { command: 'rm -rf ~' } };
      expect(await settle(mode, board, red(), other)).toMatchObject({ decision: 'ask', advice: DENY });
    }
  });

  it('a forgotten record is gone: the hook judged the id again', async () => {
    const board = new PermissionAdviceBoard();
    board.pass('S1', ID, 'Bash', call.input, { by: 'guardian' });
    board.forgetPass('S1', ID);
    expect((await settle('bypass', board)).decision).toBe('ask');
  });

  it('the guardian judges with the directory and the sandbox the hook saw', async () => {
    const board = new PermissionAdviceBoard();
    board.pass('S1', ID, 'Bash', call.input, { by: 'policy', cwd: '/tmp/U1/s/repo', sandboxed: false });
    const c = green();
    await settlePermissionPrompt({ ...call, mode: 'auto', board, classifier: c, cwd: '/tmp/U1/s' });
    expect(c.classify).toHaveBeenCalledWith(expect.objectContaining({ cwd: '/tmp/U1/s/repo', sandboxed: false }));
  });

  it('the record is of one call: another id, tool or session, or a second prompt, finds nothing', async () => {
    const board = new PermissionAdviceBoard();
    board.pass('S1', ID, 'Bash', call.input, { by: 'policy' });
    for (const over of [{ toolUseId: 'toolu_2' }, { toolUseId: undefined }, { scope: 'S2' }, { toolName: 'Write' }]) {
      expect((await settle('bypass', board, undefined, over as Partial<typeof call>)).decision).toBe('ask');
    }
    expect((await settle('bypass', board)).decision).toBe('allow');
    expect((await settle('bypass', board)).decision).toBe('ask');
  });

  it('a record is gone after its time to live, and the board keeps a bounded number', async () => {
    let now = 1_000;
    const old = new PermissionAdviceBoard({ ttlMs: 100, now: () => now });
    old.pass('S1', ID, 'Bash', call.input, { by: 'policy' });
    now += 101;
    expect((await settle('bypass', old)).decision).toBe('ask');

    const board = new PermissionAdviceBoard();
    for (let i = 0; i < 5_000; i++) board.pass('S1', `toolu_n${i}`, 'Bash', call.input, { by: 'policy' });
    expect((await settle('bypass', board, undefined, { toolUseId: 'toolu_n0' })).decision).toBe('ask');
    expect((await settle('bypass', board, undefined, { toolUseId: 'toolu_n4999' })).decision).toBe('allow');
  });
});
