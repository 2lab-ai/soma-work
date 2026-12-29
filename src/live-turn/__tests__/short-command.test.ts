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

  it('never shows the body of a here-document, wherever it stands', () => {
    const hidden = [
      "bash -c 'cat <<EOF\nprivate-note\nEOF\n'",
      "su app -c 'cat <<EOF\nprivate-note\nEOF\n'",
      'echo `cat <<EOF\nprivate-note\nEOF\n`',
      'bash -c "bash -c \'bash -c \\"cat <<X\nprivate-note\nX\\"\'"',
      "cat <<''\nprivate-note\n\npwd",
      'cat <<"" private-note',
    ];
    for (const command of hidden) {
      const steps = stepsOf(command);
      const named = shortSteps(steps, command.replace(/\s+/g, ' ').trim());
      expect(named && spokenSteps(named), command).toBeDefined();
      expect(named && spokenSteps(named), command).not.toContain('private-note');
    }
    expect(short("cat <<''\nprivate-note\n\npwd")).toBe('cat, pwd');
  });

  it('names what a command runs, whatever stands before it', () => {
    const cases: Array<[string, string]> = [
      ["bash -e -c 'cd desktop && npm ci --no-audit && npm run build -- --mode production'", 'npm ci, npm run build'],
      ["bash -euo pipefail -c 'npm ci --no-audit --prefer-offline && npm test -- --run'", 'npm ci, npm test'],
      ['git log |\n  head -n 1 |\n  cut -c1-8; npm test', 'git log, npm test'],
      ['if [[ -d dist && -f package.json ]]; then npm test; fi; pwd', 'npm test, pwd'],
      ['x=$(case "$MODE" in dev) printf dev;; *) printf prod;; esac); git status', 'printf, git status'],
      ["printf '%s' <<EOF \"$(printf '%s' x\n)\"\nbody\nEOF\ngit status", 'printf, git status'],
      ['timeout -s KILL 30 git status; pwd', 'git status, pwd'],
      ['timeout --signal KILL -k 5 30 git status; pwd', 'git status, pwd'],
      ['sudo -u app -H nice -n 10 git status; pwd', 'git status, pwd'],
    ];
    for (const [command, expected] of cases) expect(short(command), command).toBe(expected);
  });

  it('counts a step once, however many a command has', () => {
    const many = Array.from({ length: 33 }, (_, i) => `npm run task-${i}`).join('; ');
    expect(spokenSteps(togetherSteps([many, 'npm run task-0'].map(stepsOf)))).toBe(
      '+30, npm run task-31, npm run task-32, npm run task-0',
    );
  });
});
