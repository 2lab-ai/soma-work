/** human-readable-listen: a special case of using-human-readable. Its rules are asserted here and nowhere else. */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const md = readFileSync(resolve(__dirname, '..', 'SKILL.md'), 'utf-8');

describe('human-readable-listen SKILL.md', () => {
  it('is a special case of the page contract and carries its own check', () => {
    expect(md).toMatch(/^name: human-readable-listen$/m);
    expect(md).toContain('One special case of `zworkflow:using-human-readable`');
    expect(md).toContain('\n## Check\n');
  });

  it('speaks only when pressed, briefly, and shows the words too', () => {
    for (const rule of ['Never play by itself', 'About 40 seconds at most', 'The words show as a caption'])
      expect(md).toContain(rule);
  });

  describe('the voice code it tells the page to copy', () => {
    type Voice = { name: string; lang: string; localService: boolean; default: boolean };
    const code = md.match(/```js\n([\s\S]*?)```/)?.[1] ?? '';
    const pick = new Function(`${code}; return pickVoice;`)() as (voices: Voice[], lang: string) => Voice | undefined;
    const voice = (name: string, lang = 'ko-KR', localService = true): Voice => ({
      name,
      lang,
      localService,
      default: false,
    });
    const robotic = ['Eddy', 'Flo', 'Grandma', 'Grandpa', 'Reed', 'Rocko', 'Sandy', 'Shelley'].map((name) =>
      voice(`${name} (Korean (South Korea))`),
    );

    it('takes Yuna on a Mac, where eight robotic voices stand before her', () => {
      expect(pick([...robotic, voice('Yuna')], 'ko')?.name).toBe('Yuna');
    });

    it('follows the system voice the reader set', () => {
      const set = { ...voice('Suhyun (Enhanced)'), default: true };
      expect(pick([voice('Yuna (Premium)'), voice('Yuna'), set], 'ko')?.name).toBe('Suhyun (Enhanced)');
      expect(pick([{ ...robotic[0], default: true }, voice('Yuna')], 'ko')?.name).toBe('Yuna');
    });

    it('otherwise prefers premium, then enhanced, whatever the order of the list', () => {
      expect(pick([voice('Yuna'), voice('Suhyun (Enhanced)'), voice('Yuna (Premium)')], 'ko')?.name).toBe(
        'Yuna (Premium)',
      );
      expect(pick([voice('Yuna'), voice('Yuna (Premium)')], 'ko')?.name).toBe('Yuna (Premium)');
      expect(pick([voice('Yuna'), voice('유나(고품질)')], 'ko')?.name).toBe('유나(고품질)');
    });

    it('keeps the text on the device and in the language, and would rather be silent than robotic', () => {
      expect(pick([voice('Google 한국의', 'ko-KR', false), voice('Kyoko', 'ja-JP'), ...robotic], 'ko')).toBeUndefined();
    });
  });
});
