/** The words between a project's chat and its tasks: what the host puts together is what it takes apart again. */
import { describe, expect, it } from 'vitest';
import { answerText, DELIVERED, orderParts, orderText, saidIn } from '../words';

describe('orderParts', () => {
  it('gives back the person’s words and what the project added, whatever is in them', () => {
    const quoted = orderText('Older words', 'older context');
    for (const words of [
      'Fix it',
      'One\n\n---\ntwo',
      'a\n\n---\n프로젝트가 덧붙인 맥락:\nb',
      `Like this:\n\n${quoted}\n\nUse it.`,
    ]) {
      for (const added of ['', 'Only the page.']) {
        expect(orderParts(orderText(words, added))).toEqual({ words, added });
        expect(saidIn(orderText(words, added))).toBe(words);
      }
      expect(orderParts(answerText(words))?.words).toBe(words);
    }
  });

  it('a message that only begins with the first line of one is no order', () => {
    expect(orderParts(`${DELIVERED}\n\nPlease summarize this thread.`)).toBeUndefined();
  });

  it('a context that quotes an earlier order stays the project’s, not the person’s', () => {
    const quoted = `Example:\n\n${orderText('Older words', 'older context')}`;
    const { words, added } = orderParts(orderText('Fix it', quoted)) ?? {};
    expect(words).toBe('Fix it');
    expect(added).toContain('Older words');
    expect(added).toContain('> 프로젝트가 덧붙인 맥락:');
  });

  it('an answer is the person’s words, apart from the line that it is no leave', () => {
    expect(orderParts(answerText('Both, please'))).toEqual({
      words: 'Both, please',
      added: expect.stringContaining('되돌릴 수 없는 일의 허락으로 보지 않습니다'),
    });
  });

  it('any other text is no order, and all of it was said', () => {
    expect(orderParts('Fix it\n\n---\nnow')).toBeUndefined();
    expect(saidIn('Fix it\n\n---\nnow')).toBe('Fix it\n\n---\nnow');
  });
});
