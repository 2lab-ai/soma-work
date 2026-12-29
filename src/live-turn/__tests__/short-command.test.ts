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
    const calls = ['echo a', 'cat notes.md', 'git status', 'sed -n 1p notes.md', 'echo b'].map((command) =>
      stepsOf(command),
    );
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
    // Deep, and short enough to be read: what stands before it is named, and nothing after it.
    for (const open of ['$( ', '"$( ', '<( ']) {
      expect(stepsOf(`git status; echo ${open.repeat(1_500)}x; ls -la`).last, open).toEqual(['git status', 'echo']);
    }
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it('takes no line of a here-document for a command, wherever the document stands and however it ends', () => {
    const cases: Array<[string, string]> = [
      ["cat <<''\nprivate-note\n\npwd; ls", 'cat, pwd, ls'],
      ["bash -c 'cat <<1\nprivate-note\n1\n'; ls", 'cat, ls'],
      // Unquoted, a line that ends in a backslash goes on, so this `EOF` is not the end; quoted, it is.
      ['cat <<EOF\nnotes\\\nEOF\nprivate-note\nEOF\npwd', 'cat, pwd'],
      ["cat <<'EOF'\nnotes\\\nEOF\npwd\nls", 'cat, pwd, ls'],
      // A line's end in the delimiter is no quote of it.
      ['cat <<EO\\\nF\nprefix\\\nEOF\nprivate-note\nEOF\npwd', 'cat, pwd'],
      // One it cannot spell: nothing after it is named.
      ["ls; cat <<$'EO\\x46'\nEO\\x46\nprivate-note\nEOF\npwd", 'ls, cat'],
      ['cat <<$(date)\n$\nprivate-note\n$(date)\npwd', 'cat'],
      // One of two lines is not looked for either.
      ["cat <<'END\nmarker'\nEND\nprivate-note\n", 'cat'],
      ['cat <<EOF >\nprivate-note\nEOF\npwd; ls', 'cat, pwd, ls'],
      ["cat <<$'END'\n$END\nprivate-note\nEND\npwd", 'cat, pwd'],
      ['printf \'%s\' <<EOF "$((1 +\n2))"\nbody\nEOF\npwd', 'printf, pwd'],
    ];
    for (const [command, expected] of cases) expect(short(command), command).toBe(expected);
    expect(stepsOf("bash -c 'cat <<1\nprivate-note\n1\n'").hereDocument).toBe(true);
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
      // It asks where docker is, and runs nothing of it.
      ['if command -v docker >/dev/null; then npm test; fi; pwd', 'npm test, pwd'],
      ["bash -n -c 'npm run build'; pwd", 'bash, pwd'],
      ["/usr/bin/env bash -c 'npm ci; npm test'", 'npm ci, npm test'],
      // Set for one command, a variable is not set after it.
      ['RUN=git; RUN=npm true; "$RUN" status; pwd', 'git status, pwd'],
      ['RUN=git; (RUN=npm); "$RUN" status; pwd', 'git status, pwd'],
      ['timeout 30 7z x backup.7z; pwd', '7z x, pwd'],
      ['echo foo}bar; git status', 'echo, git status'],
      // A brace is the shell's own word only where a command can start.
      ["printf '%s' { hello }; git status", 'printf, git status'],
      ['echo }; git status', 'echo, git status'],
      ['redis-cli -a }private ping; pwd', 'redis-cli, pwd'],
      ['{ npm test; } && pwd', 'npm test, pwd'],
      ['if true; then { npm test; }; fi; time { pwd; }', 'npm test, pwd'],
      ['f() { npm test; }; f; pwd', 'npm test, pwd'],
      ['function f { npm test; }; f; pwd', 'npm test, pwd'],
      ['(npm test; { pwd; })', 'npm test, pwd'],
      ["printf '%s' draft={name; git status --short", 'printf, git status'],
      ['cp a.{ts,js} b; git status', 'cp, git status'],
      ['sudo -iu deploy npm test; pwd', 'npm test, pwd'],
      ['if [[ "$mode" == \\]] || -f package.json ]]; then npm test; fi; pwd', 'npm test, pwd'],
      ['git --git-dir .git --work-tree . status --short; pwd', 'git status, pwd'],
      ['gh -R owner/name pr view 7; gh --repo owner/name issue list', 'gh pr view, gh issue list'],
      ["bash -o noexec -c 'npm run build'; pwd", 'bash, pwd'],
      ['for ((i=0; i<2; i++)); do npm test; done; ((n++)); pwd', 'npm test, pwd'],
      ["bash -c $'npm ci\\nnpm test'", 'npm ci, npm test'],
    ];
    for (const [command, expected] of cases) expect(short(command), command).toBe(expected);
  });

  it('of a command too long to read, takes no word that is cut', () => {
    const padded = (end: string, at: number) => `pwd;${' '.repeat(8192 - 4 - at)}${end}`;
    expect(stepsOf(padded('npm run deploy-prod', 14)).last).toEqual(['pwd', 'npm run']);
    expect(stepsOf(padded('node private.js', 9)).last).toEqual(['pwd', 'node']);
    // Its first line alone could be read as a document on one line.
    expect(stepsOf(`cat <<END ${'x END private '.repeat(2_000)}`).last).toEqual(['cat']);
  });

  it('counts a step once, however many a command has', () => {
    const many = Array.from({ length: 33 }, (_, i) => `npm run task-${i}`).join('; ');
    expect(spokenSteps(togetherSteps([many, 'npm run task-0'].map((command) => stepsOf(command))))).toBe(
      '+30, npm run task-31, npm run task-32, npm run task-0',
    );
  });
});
