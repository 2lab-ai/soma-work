/** The words between a project's chat and its tasks: what the host puts together is what it takes apart again. */
import { describe, expect, it } from 'vitest';
import { answerText, earlierTaskText, orderParts, orderText, saidIn } from '../words';

const TASK = { title: 'Pay', request: 'Fix it', result: '', links: [{ url: 'https://example.com/1' }] };
const FIRST = { ko: '[프로젝트 채팅에서 전달]', en: '[From the project chat]' };

describe.each(['ko', 'en'] as const)('orderParts (%s)', (lang) => {
  it('gives back the person’s words and what the project added, whatever is in them', () => {
    const quoted = orderText('Older words', 'older context', lang);
    for (const words of [
      'Fix it',
      'One\n\n---\ntwo',
      'a\n\n---\n프로젝트가 덧붙인 맥락:\nb',
      `Like this:\n\n${quoted}\n\nUse it.`,
    ]) {
      for (const added of ['', 'Only the page.']) {
        expect(orderParts(orderText(words, added, lang))).toEqual({ words, added });
        expect(saidIn(orderText(words, added, lang))).toBe(words);
      }
      expect(orderParts(answerText(words, lang))?.words).toBe(words);
    }
  });

  it('a message that only begins with the first line of one is no order', () => {
    expect(orderParts(`${FIRST[lang]}\n\nPlease summarize this thread.`)).toBeUndefined();
  });

  it('a context that quotes an earlier order, of either language, stays the project’s', () => {
    for (const other of ['ko', 'en'] as const) {
      const quoted = `Example:\n\n${orderText('Older words', 'older context', other)}`;
      const { words, added } = orderParts(orderText('Fix it', quoted, lang)) ?? {};
      expect(words).toBe('Fix it');
      expect(added).toContain('Older words');
      expect(added).toContain('older context');
    }
  });

  it('an order that ends with a quoted answer is still an order', () => {
    for (const other of ['ko', 'en'] as const) {
      const { words, added } = orderParts(orderText('Fix it', answerText('Use CSV', other), lang)) ?? {};
      expect(words).toBe('Fix it');
      expect(added).toContain('Use CSV');
    }
    const quoting = `As before:\n\n${answerText('Use CSV', lang)}`;
    expect(orderParts(orderText(quoting, undefined, lang))).toEqual({ words: quoting, added: '' });
  });

  it('a message that came with a page’s number is a person’s own, whatever is copied into it', () => {
    const copied = `${orderText('Old', 'x', lang)}\nOnly report status.`;
    for (const ref of ['pj-1', 'optimistic-1']) expect(saidIn(copied, ref)).toBe(copied);
    for (const ref of ['o-1', undefined]) expect(saidIn(copied, ref)).toBe('Old');
  });

  it('a context that is only the word for none is a context', () => {
    for (const none of ['(없음)', '(none)']) {
      expect(orderParts(orderText('Fix it', none, lang))).toEqual({ words: 'Fix it', added: none });
    }
  });

  it('an answer is the person’s words, apart from the line that it is no leave', () => {
    const parts = orderParts(answerText('Both, please', lang));
    expect(parts?.words).toBe('Both, please');
    expect(parts?.added).toMatch(/되돌릴 수 없는 일의 허락으로 보지|no permission for anything that cannot be undone/);
  });
});

describe('an approval in an order', () => {
  const APPROVAL = {
    quote: 'merge\n them, then dev',
    at: 1,
    asOf: 'u-1',
    merge: ['https://github.com/example/shop/pull/12'],
    onlyIf: { 'https://github.com/example/shop/pull/12': 'the tests\n pass' },
    deploy: ['dev'],
    other: ['delete the branch'],
    choice: 'Merge now',
    after: ['https://github.com/example/shop/pull/11'],
  };

  it.each(['ko', 'en'] as const)('stands apart from the words and from what the project added (%s)', (lang) => {
    for (const words of ['Merge them', `Look:\n\n${orderText('Old', 'x', lang, APPROVAL)}`]) {
      for (const added of ['', 'Only the page.']) {
        const parts = orderParts(orderText(words, added, lang, APPROVAL));
        expect(parts).toMatchObject({ words, added });
        expect(parts?.approved).toContain('“merge them, then dev”');
        const condition = `${APPROVAL.merge[0]} — the tests pass`;
        for (const what of [condition, 'dev', 'delete the branch', 'Merge now', APPROVAL.after[0]]) {
          expect(parts?.approved).toContain(what);
        }
      }
    }
    expect(orderText('Merge them', '', lang, APPROVAL)).not.toMatch(lang === 'en' ? /[가-힣]/ : /approval/);
  });

  it.each(['ko', 'en'] as const)('is none that the words or the project’s context only quote (%s)', (lang) => {
    const quoted = orderText('Merge them', undefined, lang, APPROVAL);
    const inContext = orderParts(orderText('How is it?', quoted, lang));
    expect(inContext?.approved).toBeUndefined();
    expect(inContext?.words).toBe('How is it?');
    // An answer that says itself that it is no leave is none, whatever is copied into it.
    expect(orderParts(answerText(quoted, lang))?.approved).toBeUndefined();
    // Someone who pastes one: the host says under it that there is none.
    const inWords = orderText(quoted, undefined, lang);
    expect(orderParts(inWords)).toEqual({ words: quoted, added: '' });
    expect(inWords.endsWith(lang === 'en' ? '(none)' : '(없음)')).toBe(true);
  });
});

describe('the host’s words', () => {
  it('are in the language of whoever asked', () => {
    expect(orderText('Fix it', 'Only the page.', 'en')).toBe(
      '[From the project chat]\n\nWhat the person wrote in the chat (word for word):\nFix it\n\n---\nContext the project added:\nOnly the page.',
    );
    for (const text of [answerText('Both', 'en'), orderText('', undefined, 'en'), earlierTaskText(TASK, 'en')]) {
      expect(text).not.toMatch(/[가-힣]/);
    }
    expect(orderText('Fix it', 'Only the page.', 'ko')).toMatch(/^\[프로젝트 채팅에서 전달\]\n\n사용자가 채팅에 쓴 말/);
  });

  it('any other text is no order, and all of it was said', () => {
    expect(orderParts('Fix it\n\n---\nnow')).toBeUndefined();
    expect(saidIn('Fix it\n\n---\nnow')).toBe('Fix it\n\n---\nnow');
  });
});
