/** Which requests are a person's, and which of their words answer one. */

import { describe, expect, it } from 'vitest';
import { deedsOfQuestion, gradeOfCall, leaveIn, saysAll, saysYes, takesBack, wants } from '../leave';

describe('the grade of a request', () => {
  it.each([
    ['PR #12를 머지할까요?', ['merge']],
    ['Deploy to prod now?', ['deploy']],
    ['테이블을 삭제할까요?', ['delete']],
    ['main에 바로 올릴까요?', ['overwrite']],
    ['고객에게 안내 메일을 보낼까요?', ['send']],
    ['이 사람에게 권한을 줄까요?', ['access']],
    ['파란색과 빨간색 중 무엇으로 할까요?', []],
    ['테스트를 먼저 쓸까요, 코드를 먼저 쓸까요?', []],
  ])('%s', (text, deeds) => {
    expect(deedsOfQuestion(text)).toEqual(deeds);
  });

  it('a question that says itself that there is no way back', () => {
    expect(deedsOfQuestion('이름을 무엇으로 할까요?', false)).toEqual(['other']);
    expect(deedsOfQuestion('이름은 되돌릴 수 없습니다. 무엇으로 할까요?')).toEqual(['other']);
    expect(deedsOfQuestion('이름을 무엇으로 할까요?', true)).toEqual([]);
  });

  it('a permission: ordinary only when the bot’s own look says yes and nothing in it is for good', () => {
    expect(gradeOfCall({ input: 'npm ci', advice: 'approve' })).toEqual({ deeds: [] });
    expect(gradeOfCall({ input: 'gh pr merge 1', advice: 'approve', irreversible: 'pr-merge' })).toEqual({
      deeds: ['merge'],
    });
    // Nobody could tell.
    expect(gradeOfCall({ input: 'npm ci' })).toEqual({ deeds: ['other'] });
    expect(gradeOfCall({ input: 'x', advice: 'approve', irreversible: 'one-we-do-not-know' })).toEqual({
      deeds: ['other'],
    });
    // The bot says no: its person may say yes all the same. What was not read whole takes their press.
    expect(gradeOfCall({ input: 'x', advice: 'deny' })).toEqual({ deeds: ['other'] });
    expect(gradeOfCall({ input: 'x', advice: 'approve', truncated: true }).never).toBe(true);
  });
});

describe('words that want it', () => {
  it.each([
    ['다 니가 판단해서 진행해서 배포해', ['deploy']],
    // Nothing is deployed that was not merged.
    ['다 니가 판단해서 진행해서 배포해', ['merge']],
    ['머지까지 해줘', ['merge']],
    ['묻지 말고 머지해', ['merge']],
    ['개발 -> qa -> 코드리뷰 검사 -> 머지 -> 배포 (로컬 배포)', ['merge', 'deploy']],
    ['Merge it, don’t ask me again.', ['merge']],
    ['Review it. Then merge and deploy.', ['merge', 'deploy']],
    ['배포는 아직 하지 말고 머지만 해', ['merge']],
    ['내가 배포하라고 했잖아', ['deploy']],
    ['내가 여기서 작업 지시한건 로컬에 배포까지 하라고 한것임', ['deploy']],
    ['테스트 안 되면 말해주고, 되면 배포해', ['deploy']],
    ['A 작업 멈춰', ['stop']],
    ['그거 강제 종료해', ['stop', 'close']],
    ['두 번 전으로 롤백해줘', ['rewind']],
    ['결제 피쳐에 대한 모든 작업을 tasks로 전부 모아서 네가 관리해줘', ['take-in']],
    ['그 작업은 빼줘', ['take-out']],
    ['로그인 했어', ['hand-done']],
  ] as const)('%s → %j', (words, deeds) => {
    expect(wants(words, deeds)).toBe(true);
  });

  it.each([
    ['머지까지 해줘', ['deploy']],
    ['배포하지 마', ['deploy']],
    ['배포는 아직 하지 말고 머지만 해', ['deploy']],
    ['배포는 나중에', ['deploy']],
    ['배포하기 전에 물어봐', ['deploy']],
    ['배포했어?', ['deploy']],
    ['배포할까, 말까', ['deploy']],
    ['어제 배포는 잘 됐네', ['deploy']],
    // What covers another does not cover what is refused in the same breath.
    ['머지는 하지 말고, 배포만 해', ['merge']],
    ['Do not merge', ['merge']],
    ['Ask me before you merge.', ['merge']],
    ['진행해', ['merge']],
    ['계속해', ['other']],
    ['배포해', []],
    ['A 작업 멈추지 마', ['stop']],
    ['그 작업은 빼지 마', ['take-out']],
    ['롤백하면 어떻게 돼?', ['rewind']],
  ] as const)('not: %s → %j', (words, deeds) => {
    expect(wants(words, deeds)).toBe(false);
  });

  it('a yes is one only as a short answer', () => {
    for (const yes of ['응', '진행해', '네 해주세요', 'go ahead', 'Yes, do it']) expect(saysYes(yes)).toBe(true);
    for (const no of [
      '안 돼',
      '진행하지 마',
      '진행해?',
      'golang으로 다시 써줘',
      `응 ${'그리고 다른 것도 '.repeat(8)}`,
    ]) {
      expect(saysYes(no)).toBe(false);
    }
  });

  it('what is said of everything', () => {
    for (const all of ['다 니가 판단해서 진행해서 배포해', '앞으로 머지는 묻지 말고 해', 'merge everything'])
      expect(saysAll(all)).toBe(true);
    for (const one of ['A를 배포해', '다음 것을 배포해', 'merge it']) expect(saysAll(one)).toBe(false);
  });

  it('a later no takes it back', () => {
    expect(takesBack('배포는 하지 마', ['deploy'])).toBe(true);
    expect(takesBack('배포 잘 됐네', ['deploy'])).toBe(false);
    expect(takesBack('일단 멈춰', ['deploy'])).toBe(true);
    expect(takesBack('이름은 바꾸지 마', ['deploy'])).toBe(false);
  });
});

describe('leaveIn', () => {
  const said = (words: string, over = {}) => ({ words, toThis: false, since: [], ...over });

  it('is the person’s sentence as it stands, and names the deed', () => {
    expect(leaveIn(said('테스트해. 그리고 머지해.'), '그리고 머지해.', ['merge'])).toEqual({ text: '그리고 머지해.' });
    expect(leaveIn(said('머지하지 마'), '머지', ['merge'])).toHaveProperty('why');
    expect(leaveIn(said('테스트해'), '머지해', ['merge'])).toHaveProperty('why');
  });

  it('a plain yes counts only for what was asked just before', () => {
    expect(leaveIn(said('진행해'), '진행해', ['merge'])).toHaveProperty('why');
    expect(leaveIn(said('진행해', { toThis: true }), '진행해', ['merge'])).toEqual({ text: '진행해' });
    expect(leaveIn(said('진행해', { toThis: true }), '진행해', ['other'])).toEqual({ text: '진행해' });
  });

  it('not when they said no since', () => {
    expect(leaveIn(said('머지해', { since: ['아니다 머지하지 마'] }), '머지해', ['merge'])).toHaveProperty('why');
  });
});
