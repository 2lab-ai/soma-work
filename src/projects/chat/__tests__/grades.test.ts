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
    const some = 'The old rows are removed from the page; a copy stays.';
    expect(cannotBeUndone('Proceed with the cleanup?', { weighs: some })).toBe(true);
    expect(cannotBeUndone('Proceed with the cleanup?', { weighs: some, reversible: true })).toBe(false);
    // It says both: then it is not for the project to choose which is right.
    expect(cannotBeUndone('Proceed with the cleanup?', { weighs, reversible: true })).toBe(true);
    expect(cannotBeUndone('정리할까요?', { weighs: '백업이 영구히 사라집니다', reversible: true })).toBe(true);
  });

  it.each([
    'Shipping the fix means a production deploy tonight.',
    '승인하면 PR이 병합됩니다',
    '고객에게 환불됩니다. 결제 취소로 되돌릴 수 있습니다',
    'Answering sends the mail; a second one can correct it.',
    'A notification will be sent to all customers.',
    'The invoice will be paid.',
    '모든 고객에게 알림을 보냅니다',
    '전 직원에게 전송됩니다',
    '카드에 과금됩니다',
    'Grant write permissions to the contractor.',
    'The page goes live at once.',
    'The card is charged again.',
    'Old rows are deleted.',
  ])('“%s” on a question stays its person’s, though the task calls it harmless', (weighs) =>
    expect(cannotBeUndone('Go on?', { weighs, reversible: true })).toBe(true));

  it.each([
    'A commit brings the old text back.',
    '되돌리려면 커밋 하나를 롤백하면 됩니다',
    'Only how the page looks.',
  ])('“%s” is a way back, and no reason to ask', (weighs) =>
    expect(cannotBeUndone('Go on?', { weighs, reversible: true })).toBe(false));

  it.each([
    'rm notes.txt',
    'cd x && rm -f a',
    'git clean -fdx',
    'git -C app reset --hard',
    'git push origin dev',
    'git checkout .',
    'git checkout main -- a.ts',
    'find . -name "*.log" -delete',
    'psql -c "DROP TABLE users"',
    'sqlite3 a.db "delete from orders"',
    'python3 -c "import shutil; shutil.rmtree(\'x\')"',
  ])('“%s” takes something away, whoever finds it right', (input) => {
    // Alone, and as it comes: JSON, with the command on a line after another.
    for (const each of [input, JSON.stringify({ command: `cd x\n${input}` }, null, 2)])
      expect(isOrdinaryCall({ input: each, advice: 'approve' })).toBe(false);
  });

  it.each([
    'npm ci',
    'git status',
    'git reset',
    'grep -rn "confirm " src',
    'npm run format',
  ])('“%s” is an ordinary call', (input) => expect(isOrdinaryCall({ input, advice: 'approve' })).toBe(true));

  it('a call only when all of it was read, it can be undone, and the bot’s own look finds it right', () => {
    const call = { input: 'npm ci', advice: 'approve' as const };
    expect(isOrdinaryCall(call)).toBe(true);
    expect(isOrdinaryCall({ ...call, truncated: true })).toBe(false);
    expect(isOrdinaryCall({ ...call, irreversible: 'pr-merge' })).toBe(false);
    expect(isOrdinaryCall({ input: 'npm ci' })).toBe(false);
    expect(isOrdinaryCall({ input: 'x', advice: 'deny' })).toBe(false);
  });
});
