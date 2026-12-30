/** The words between a project's chat and its tasks: what the host puts together is what it takes apart again. */
import { describe, expect, it } from 'vitest';
import { answerText, earlierTaskText, orderParts, orderText, saidIn } from '../words';

const TASK = { title: 'Pay', request: 'Fix it', result: '', links: [{ url: 'https://example.com/1' }] };

describe('orderParts', () => {
  it('gives back the person’s words and what the project added, whatever is in them', () => {
    for (const words of ['Fix it', 'One\n\n---\ntwo', 'a\n\n---\n프로젝트가 덧붙인 맥락:\nb']) {
      for (const added of ['', 'Only the page.']) {
        // The words as they were, up to the last heading the host wrote.
        expect(orderParts(orderText(words, added, 'ko'))).toEqual(
          added || !words.includes('맥락') ? { words, added } : { words: 'a', added: 'b' },
        );
      }
      expect(saidIn(orderText(words, 'Only the page.', 'ko'))).toBe(words);
    }
  });

  it('a context that quotes an earlier order stays the project’s, not the person’s', () => {
    const quoted = `Example:\n\n${orderText('Older words', 'older context', 'ko')}`;
    const { words, added } = orderParts(orderText('Fix it', quoted, 'ko')) ?? {};
    expect(words).toBe('Fix it');
    expect(added).toContain('Older words');
    expect(added).toContain('> 프로젝트가 덧붙인 맥락:');
  });

  it('an answer is the person’s words, apart from the line that it is no leave', () => {
    expect(orderParts(answerText('Both, please', 'ko'))).toEqual({
      words: 'Both, please',
      added: expect.stringContaining('되돌릴 수 없는 일의 허락으로 보지 않습니다'),
    });
  });

  it('is in the language of whoever wrote it, and is taken apart in either', () => {
    const order = orderText('Fix it', 'Only the page.', 'en');
    expect(order).toBe(
      '[From the project chat]\n\nWhat the person wrote in the chat (word for word):\nFix it\n\n---\nContext the project added:\nOnly the page.',
    );
    expect(orderParts(order)).toEqual({ words: 'Fix it', added: 'Only the page.' });
    for (const text of [order, answerText('Both', 'en'), orderText('', undefined, 'en'), earlierTaskText(TASK, 'en')]) {
      expect(text).not.toMatch(/[가-힣]/);
    }
    // An order of the other language that is quoted in the context stays there.
    const quoted = orderParts(orderText('고쳐 줘', `앞의 지시:\n\n${order}`, 'ko'));
    expect([quoted?.words, quoted?.added]).toEqual(['고쳐 줘', expect.stringContaining('Only the page.')]);
  });

  it('any other text is no order, and all of it was said', () => {
    expect(orderParts('Fix it\n\n---\nnow')).toBeUndefined();
    expect(saidIn('Fix it\n\n---\nnow')).toBe('Fix it\n\n---\nnow');
  });
});
