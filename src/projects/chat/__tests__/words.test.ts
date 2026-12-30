/** The words between a project's chat and its tasks: what the host puts together is what it takes apart again. */
import { describe, expect, it } from 'vitest';
import { answerText, orderParts, orderText, saidIn } from '../words';

describe('orderParts', () => {
  it('gives back the person’s words and what the project added, whatever is in them', () => {
    for (const words of ['Fix it', 'One\n\n---\ntwo', 'a\n\n---\n프로젝트가 덧붙인 맥락:\nb']) {
      for (const added of ['', 'Only the page.']) {
        // The words as they were, up to the last heading the host wrote.
        expect(orderParts(orderText(words, added))).toEqual(
          added || !words.includes('맥락') ? { words, added } : { words: 'a', added: 'b' },
        );
      }
      expect(saidIn(orderText(words, 'Only the page.'))).toBe(words);
    }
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
