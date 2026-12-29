/** The shell steps a row of the live turn names — xfx's own cases (`__fixtures__/xfx-short-commands.json`). */
import { describe, expect, it } from 'vitest';
import golden from '../__fixtures__/xfx-short-commands.json';
import { previewSteps, shortSteps, spokenSteps, stepsOf, togetherSteps } from '../short-command';

const short = (command: string): string => {
  const named = shortSteps(stepsOf(command), command);
  return named ? spokenSteps(named) : '(own text)';
};

describe('stepsOf reads a command as xfx does', () => {
  for (const [name, cases] of Object.entries(golden as Record<string, string[][]>)) {
    it(name, () => {
      for (const [command, expected] of cases) expect(short(command), command).toBe(expected);
    });
  }

  it('commands that share a row are named by their newest steps, each once where it last ran', () => {
    const calls = ['echo a', 'cat notes.md', 'git status', 'sed -n 1p notes.md', 'echo b'].map(stepsOf);
    expect(spokenSteps(togetherSteps(calls))).toBe('+1, git status, sed, echo');
    expect(spokenSteps(togetherSteps([stepsOf('cd a && cd b'), stepsOf('ls')]))).toBe('cd, ls');
  });

  it('a command still being written shows programs and never its arguments', () => {
    const preview = (command: string) => {
      const named = previewSteps(stepsOf(command));
      return named && spokenSteps(named);
    };
    expect(preview('sleep 5; grep token secret.txt')).toBe('sleep, grep');
    expect(preview("curl -H 'Authorization: Bearer x' host")).toBe('curl');
    expect(preview('N=1; M=2')).toBeUndefined();
    expect(preview('')).toBeUndefined();
  });

  it('a command nested or repeated without end is read in bounded time and stack', () => {
    const started = Date.now();
    for (const open of ['$(', '"$(', '<(', '${a:-', '$((', '(', '{', '`', "'", '<<']) {
      for (const n of [10, 50_000]) expect(() => stepsOf(`echo ${open.repeat(n)}x; ls -la`)).not.toThrow();
    }
    expect(stepsOf('echo "$(date)"; '.repeat(20_000)).last).toEqual(['echo']);
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});
