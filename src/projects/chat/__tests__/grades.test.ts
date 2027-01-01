import { describe, expect, it } from 'vitest';
import { cannotBeUndone, isOrdinaryCall } from '../grades';

describe('whose it is to answer', () => {
  it.each([
    'PR #12를 머지할까요?',
    '지금 배포할까요?',
    'Delete the old table?',
    'main에 강제로 올릴까요?',
    '환불 메일을 보낼까요?',
    'Restart production now?',
    'Commit straight to main?',
    '기존 사용자 데이터를 제거할까요?',
    '이 표를 없앨까요?',
    '큐를 비울까요?',
    'Truncate the log table?',
    '변경을 커밋할까요?',
  ])('“%s” is its person’s', (question) => expect(cannotBeUndone(question)).toBe(true));

  it.each([
    '버튼을 파란색으로 할까요?',
    'Which name fits better, Cart or Basket?',
    '테스트를 먼저 쓸까요?',
  ])('“%s” is the project’s', (question) => {
    expect(cannotBeUndone(question)).toBe(false);
    // The task says itself that there is no way back.
    expect(cannotBeUndone(question, { reversible: false })).toBe(true);
  });

  it('a task that calls a merge harmless does not make it so', () => {
    expect(cannotBeUndone('Merge it?', { reversible: true })).toBe(true);
  });

  it('what hangs on it counts too, unless the task says that all of it can be undone', () => {
    const weighs = 'The backups are deleted for good.';
    expect(cannotBeUndone('Proceed with the cleanup?', { weighs })).toBe(true);
    expect(cannotBeUndone('Proceed with the cleanup?', { weighs: 'Only the colour of a button.' })).toBe(false);
    expect(cannotBeUndone('Proceed with the cleanup?', { weighs, reversible: true })).toBe(false);
  });

  it('a call only when all of it was read, it can be undone, and the bot’s own look finds it right', () => {
    const call = { input: 'npm ci', advice: 'approve' as const };
    expect(isOrdinaryCall(call)).toBe(true);
    expect(isOrdinaryCall({ ...call, truncated: true })).toBe(false);
    expect(isOrdinaryCall({ ...call, irreversible: 'pr-merge' })).toBe(false);
    expect(isOrdinaryCall({ input: 'npm ci' })).toBe(false);
    expect(isOrdinaryCall({ input: 'x', advice: 'deny' })).toBe(false);
  });
});
