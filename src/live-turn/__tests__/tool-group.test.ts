/** What the calls of a running turn read as (.prd/49 D20) — Z's own sample and xfx's screens (`toolgroup.rs`). */
import { describe, expect, it } from 'vitest';
import { type Ended, ToolGroup } from '../tool-group';

type Input = Record<string, unknown>;
class Calls {
  readonly group = new ToolGroup();
  private n = 0;
  constructor(private readonly cols = 200) {}
  private id = () => `t${++this.n}`;
  /** The model still writes it. */
  writing(tool: string, input?: Input) {
    const id = this.id();
    this.group.write(id, tool);
    // As it streams: cut before the end, so it is no whole JSON.
    if (input) this.group.writing(id, JSON.stringify(input).slice(0, -1));
    return this;
  }
  running(tool: string, input: Input = {}) {
    this.group.start(this.id(), tool, input);
    return this;
  }
  did(tool: string, input: Input = {}, ended: Partial<Ended> = {}) {
    const id = this.id();
    this.group.start(id, tool, input);
    this.group.finish(id, { ok: true, ...ended });
    return this;
  }
  failed(tool: string, input: Input, text = '') {
    return this.did(tool, input, { ok: false, text });
  }
  ran = (command: string) => this.did('Bash', { command });
  exited = (command: string, code: number, said = '') =>
    this.failed('Bash', { command }, `Exit code ${code}${said ? `\n${said}` : ''}`);
  closed() {
    this.group.close();
    return this;
  }
  text(cols = this.cols, maxRows?: number): string {
    const view = this.group.view(cols, maxRows);
    if (!view) return '';
    const last = view.rows.length - 1;
    return [view.header, ...view.rows.map((row, i) => `${i === last ? '└' : '├'} ${row}`)].join('\n');
  }
  header = (cols = this.cols) => this.text(cols).split('\n')[0];
}
const calls = () => new Calls();
const read = (file_path: string, more: Input = {}) => ['Read', { file_path, ...more }] as const;
const grep = (pattern: string, path?: string) => ['Grep', { pattern, ...(path ? { path } : {}) }] as const;
const edit = (file_path: string) => ['Edit', { file_path, old_string: 'a', new_string: 'b' }] as const;
const write = (file_path: string) => ['Write', { file_path, content: 'x' }] as const;
const lines = (added: number, removed: number) => ({ lines: { added, removed } });

describe('ToolGroup', () => {
  it('reads as the sample Z gave', () => {
    const agents = { pattern: '.claude/agents/*.md' };
    // The searches that are done were for other patterns: the header puts them before the files read.
    const c = calls()
      .did(...read('/w/CLAUDE.md'))
      .did(...read('/w/a/SKILL.md'))
      .did(...read('/w/SKILLS_CATALOG.md'))
      .did(...read('/w/b/SKILL.md'));
    for (const pattern of ['*.md', 'src/*', 'docs/*']) c.did('Glob', { pattern });
    for (const pattern of ['review', '검토', 'qa']) c.did(...grep(pattern));
    c.did('Bash', { command: 'git status' }).running('Bash', { command: 'git log' });
    for (let i = 0; i < 3; i++) c.writing('Glob', agents);
    c.writing(...grep('리뷰'));
    expect(c.text()).toBe(
      [
        '● Searched, read files, ran commands · preparing 4 calls',
        '├ Read CLAUDE.md, SKILL.md, SKILLS_CATALOG.md, SKILL.md',
        '├ Preparing to match .claude/agents/*.md · 3 calls · 3 completed',
        '├ Preparing to search 리뷰 · 3 completed',
        '└ Running git status, git log · 2 calls',
      ].join('\n'),
    );
  });

  it('a turn of many tools, at each moment', () => {
    const both = 'sleep 1; echo one';
    expect(
      calls()
        .writing(...read('a.txt'))
        .writing(...read('b.txt'))
        .writing(...read('missing.txt'))
        .text(),
    ).toBe('● Preparing to read a.txt, b.txt, missing.txt');
    expect(
      calls()
        .did(...read('a.txt'))
        .did(...read('b.txt'))
        .failed(...read('missing.txt'), 'File does not exist.')
        .running('Bash', { command: both })
        .writing('Bash', { command: 'echo two; exit 3' })
        .text(),
    ).toBe(
      [
        '● Read files, running a command · preparing 1 call',
        '├ Read a.txt, b.txt',
        "├ Couldn't read missing.txt",
        '└ Running sleep, echo',
      ].join('\n'),
    );
    expect(
      calls()
        .did(...read('a.txt'))
        .did(...read('b.txt'))
        .failed(...read('missing.txt'), 'File does not exist.')
        .ran(both)
        .exited('echo two; exit 3', 3, 'two')
        .did(...edit('a.txt'), lines(1, 1))
        .did(...write('c.txt'), lines(2, 0))
        .failed(...edit('b.txt'), '<tool_use_error>text not found</tool_use_error>')
        .closed()
        .text(),
    ).toBe(
      [
        '● Edited files, ran commands, read files ✗',
        '├ Read a.txt, b.txt',
        "├ Couldn't read missing.txt",
        '├ Ran sleep, echo',
        '├ Exited 3 echo',
        '├ Edited a.txt +1/-1',
        '├ Wrote c.txt +2',
        "└ Couldn't edit b.txt",
      ].join('\n'),
    );
  });

  it('the header: edits first, then the most work, three kinds at most', () => {
    expect(
      calls()
        .did(...edit('src/main.rs'), lines(1, 1))
        .did(...grep('alpha'))
        .did(...grep('beta'))
        .did(...grep('gamma'))
        .did(...read('x.rs'))
        .did(...read('y.rs'))
        .ran('cargo build')
        .did('mcp__web__echo')
        .closed()
        .header(),
    ).toBe('● Edited a file, searched, read files, and more');
    const cases: Array<[Calls, string]> = [
      [
        calls()
          .did(...read('a'))
          .ran('ls'),
        'Ran a command, read a file ✓',
      ],
      [
        calls()
          .did(...read('a'))
          .did(...read('b'))
          .ran('ls'),
        'Read files, ran a command ✓',
      ],
      // One file read twice is one file.
      [
        calls()
          .did(...read('a'))
          .did(...grep('x'))
          .did(...read('a')),
        'Read a file, searched',
      ],
      [
        calls()
          .did(...write('a'), lines(1, 0))
          .did(...read('a')),
        'Wrote a file, read a file',
      ],
      [
        calls()
          .did(...write('a'), lines(1, 0))
          .did(...edit('b'), lines(1, 0)),
        'Edited files',
      ],
    ];
    for (const [c, header] of cases) expect(c.closed().header()).toBe(`● ${header}`);
  });

  it('the header says what runs now, and counts the failures its mark does not say', () => {
    expect(
      calls()
        .did(...read('a'))
        .did(...read('b'))
        .running('Bash', { command: 'ls' })
        .header(),
    ).toBe('● Read files, running a command');
    expect(
      calls()
        .ran('pwd; ls')
        .did(...read('a'))
        .running('Bash', { command: 'cat x | wc' })
        .header(),
    ).toBe('● Ran commands, read a file');
    expect(
      calls()
        .did(...read('a'))
        .running(...edit('b'))
        .header(),
    ).toBe('● Editing a file, read a file');
    expect(
      calls()
        .did(...read('a'))
        .running(...write('b'))
        .header(),
    ).toBe('● Writing a file, read a file');
    const three = (...codes: number[]) => {
      const c = calls();
      for (const [i, code] of codes.entries()) {
        if (code === 0) c.ran(`sh s${i}.sh`);
        else c.exited(`sh s${i}.sh`, code);
      }
      return c.closed().header();
    };
    expect(three(0, 1, 0)).toBe('● Ran commands ✓ · 1 failed');
    expect(three(0, 0, 1)).toBe('● Ran commands ✗');
    expect(three(0, 1, 1)).toBe('● Ran commands ✗ · 2 failed');
    // One failure is said once, also while the next command runs.
    expect(calls().exited('make', 2).running('Bash', { command: 'pwd' }).header()).toBe('● Ran commands ✗');
    expect(
      calls()
        .failed(...read('a'))
        .failed(...grep('b'))
        .closed()
        .header(),
    ).toBe('● 2 calls failed');
  });

  it('commands one after the other share a row; one that failed keeps its own', () => {
    expect(
      calls()
        .did(...read('src/a.rs', { offset: 15, limit: 186 }))
        .ran('rg -n retry src')
        .ran('sed -n 1,40p src/a.rs')
        .ran('rg -n backoff src')
        .exited('rg -n missing src', 1)
        .ran('nl -ba src/b.rs')
        .closed()
        .text(),
    ).toBe(
      [
        '● Ran commands, read a file ✓ · 1 failed',
        '├ Read a.rs L15-200',
        '├ Ran sed, rg · 3 calls',
        '├ Exited 1 rg -n missing src',
        '└ Ran nl -ba src/b.rs',
      ].join('\n'),
    );
    const many = calls()
      .ran('echo a')
      .ran('cat notes.md')
      .ran('git status')
      .ran('sed -n 1p notes.md')
      .running('Bash', { command: 'python3 run.py' });
    expect(many.text()).toBe('● Running +2, git status, sed, python3 run.py · 5 calls');
    expect(many.text(30)).toBe('● Running +4, pytho… · 5 calls');
  });

  it('while the model may still add to it, the last command reads as running', () => {
    expect(calls().ran('printf one').text()).toBe('● Running printf');
    expect(calls().ran('printf one').closed().text()).toBe('● Ran printf ✓');
    expect(calls().exited('printf one', 1).text()).toBe('● Exited 1 printf');
  });

  it('reads name each file once; a file read in parts says so', () => {
    expect(
      calls()
        .did(...read('a.rs', { offset: 15 }))
        .closed()
        .text(),
    ).toBe('● Read a.rs L15+');
    expect(
      calls()
        .did(...read('a.rs', { offset: 1, limit: 40 }))
        .did(...read('a.rs', { offset: 41, limit: 40 }))
        .did(...read('a.rs', { offset: 81, limit: 40 }))
        .closed()
        .text(),
    ).toBe('● Read a.rs · 3 parts');
    expect(
      calls()
        .did(...read('one/a.rs'))
        .did(...read('two/a.rs'))
        .did(...read('one/a.rs'))
        .closed()
        .text(),
    ).toBe('● Read a.rs, a.rs');
    // Too narrow for every name: the newest stay.
    expect(
      calls()
        .did(...read('alpha.ts'))
        .did(...read('beta.ts'))
        .did(...read('gamma.ts'))
        .text(26),
    ).toBe('● Read +2, gamma.ts');
  });

  it('searches of one tool share a row, and one pattern names its folders', () => {
    expect(
      calls()
        .did(...grep('P0', '/w/reviews'))
        .did(...grep('P0', '/w/docs/'))
        .did('Glob', { pattern: '*triage*' })
        .closed()
        .text(),
    ).toBe(['● Searched', '├ Searched P0 in reviews, docs', '└ Matched *triage*'].join('\n'));
  });

  it('changes of one file share a row, their lines added up', () => {
    expect(
      calls()
        .did(...edit('/w/src/main.rs'), lines(4, 2))
        .did(...write('/w/notes.md'), lines(7, 0))
        .did(...edit('/w/src/main.rs'), lines(1, 1))
        .failed(...edit('/w/src/app.rs'), 'text not found')
        .closed()
        .text(),
    ).toBe(
      ['● Edited files', '├ Edited main.rs +5/-3 · 2 edits', '├ Wrote notes.md +7', "└ Couldn't edit app.rs"].join(
        '\n',
      ),
    );
    const edited = () => calls().did(...edit('src/main.ts'), lines(4, 2));
    expect(
      edited()
        .writing(...edit('src/main.ts'))
        .text(),
    ).toBe('● Writing an edit for main.ts +4/-2');
    expect(
      edited()
        .running(...edit('src/main.ts'))
        .text(),
    ).toBe('● Editing main.ts +4/-2 · 2 edits');
  });

  it('the tools xfx does not have: MCP, agents, the web, skills, the rest', () => {
    expect(calls().running('mcp__slack-mcp__send_thread_message', { text: 'a secret word' }).text()).toBe(
      '● Using Slack-mcp to send thread message',
    );
    expect(calls().running('Agent', { description: 'Review the diff', prompt: 'long' }).text()).toBe(
      '● Running agent Review the diff',
    );
    expect(
      calls().did('WebSearch', { query: 'x y' }).did('WebFetch', { url: 'https://a.dev/b?c' }).closed().text(),
    ).toBe(['● Used the web', '├ Searched the web for x y', '└ Fetched a.dev'].join('\n'));
    expect(calls().running('Skill', { skill: 'z' }).text()).toBe('● Reading skill z');
    expect(calls().did('TaskOutput', { task_id: '1' }).closed().text()).toBe('● Used TaskOutput');
    // The task in hand has its own place on the line; the list being written is no work.
    expect(calls().did('TodoWrite', { todos: [] }).text()).toBe('');
  });

  it('keeps the newest rows when there are many, and every row within the width', () => {
    const c = calls();
    for (let i = 0; i < 12; i++) c.did(...edit(`/w/file-${i}-with-a-long-name.ts`), lines(1, 0));
    const shown = c.text(40, 5).split('\n');
    expect(shown).toHaveLength(6);
    expect(shown[1]).toBe('├ 8 earlier rows');
    expect(shown[5]).toContain('file-11');
    // The rows touched last, in their places.
    c.did(...edit('/w/file-0-with-a-long-name.ts'), lines(1, 0));
    const touched = c.text(80, 5).split('\n');
    expect(touched[2]).toBe('├ Edited file-0-with-a-long-name.ts +2 · 2 edits');
    expect(touched[5]).toContain('file-11');
    // No name is left out for a count that takes its place.
    const names = calls()
      .did(...read('a'))
      .did(...read('b'))
      .did(...read('c'));
    expect(names.group.view(14)?.header).toBe('● Read a, b, c');
    expect(names.group.view(13)?.header).toBe('● Read +2, c');
    for (const row of shown) expect([...row].length).toBeLessThanOrEqual(40);
    // Hangul takes two cells.
    expect(
      calls()
        .running(...grep('가'.repeat(60)))
        .text(40),
    ).toBe(`● Searching ${'가'.repeat(13)}…`);
  });

  it('what goes on in the background was started, and not run', () => {
    const background = { background: true };
    expect(calls().did('Agent', { description: 'Review the diff' }, background).closed().text()).toBe(
      '● Started agent Review the diff',
    );
    expect(calls().did('Bash', { command: 'npm run dev' }, background).closed().text()).toBe('● Started npm run dev');
    // Nor another run of the same command.
    expect(
      calls()
        .exited('npm run dev', 1, 'port in use')
        .did('Bash', { command: 'npm run dev' }, background)
        .closed()
        .text(),
    ).toBe(['● Ran commands ✗', '├ Exited 1 npm run dev', '└ Started npm run dev'].join('\n'));
    // It is no step of the commands around it: those are done.
    expect(calls().ran('ls').did('Bash', { command: 'npm run dev' }, background).ran('pwd').closed().text()).toBe(
      ['● Ran commands ✓', '├ Ran ls', '├ Started npm run dev', '└ Ran pwd'].join('\n'),
    );
  });

  it('the header says started when nothing of a kind ran to its end', () => {
    const background = { background: true };
    const two = calls()
      .did('Bash', { command: 'npm run dev' }, background)
      .did('Bash', { command: 'npm run watch' }, background);
    expect(two.closed().group.view(80, 0)?.header).toBe('● Started commands');
    const agents = calls()
      .did('Agent', { description: 'a' }, background)
      .did('Agent', { description: 'b' }, background);
    expect(agents.closed().group.view(80, 0)?.header).toBe('● Started agents');
    expect(two.ran('ls').group.view(80, 0)?.header).toBe('● Ran commands ✓');
    // One in the background and one that runs: nothing ran to its end yet.
    const both = calls().did('Bash', { command: 'npm run dev' }, background).running('Bash', { command: 'sleep 30' });
    expect(both.group.view(80, 0)?.header).toBe('● Running commands');
    // The next command, still being written, does not cover it.
    expect(
      calls()
        .did('Bash', { command: 'npm run dev' }, background)
        .writing('Bash', { command: 'git status', timeout: 5 })
        .text(),
    ).toBe(
      ['● Started a command · preparing 1 call', '├ Started npm run dev', '└ Writing a command: git status'].join('\n'),
    );
  });

  it('commands share a row across work that has its own row further up, as in xfx', () => {
    // Reading on while the commands run does not break them up: the read joins the row of the reads.
    const c = calls()
      .did(...read('a.ts'))
      .exited('npm test', 1, '2 failed')
      .did(...read('b.ts'));
    expect(c.ran('npm test').closed().text()).toBe(
      ['● Ran commands, read files ✓', '├ Read a.ts, b.ts', '└ Ran npm test ×2 · passed on the 2nd run'].join('\n'),
    );
  });

  it('the list of tasks takes no other call’s place', () => {
    const c = calls().did(...read('a.ts'));
    for (let i = 0; i < 500; i++) c.did('TodoWrite', { todos: [] });
    expect(c.text()).toBe('● Read a.ts');
  });

  it('a call whose message never came whole leaves; one without a start is taken at its result', () => {
    const c = calls()
      .did(...read('a'))
      .writing('Bash', { command: 'ls' });
    c.group.dropUnfinished();
    expect(c.text()).toBe('● Read a');
    expect(c.group.finish('unknown', { ok: true })).toBe(false);
    expect(c.text()).toBe('● Read a');
    c.group.write('y', 'Read');
    c.group.writing('y', '{"file_path":"b"');
    expect(c.group.finish('y', { ok: true })).toBe(true);
    expect(c.text()).toBe('● Read a, b');
  });

  it('a command that failed and is run again says so on its row (xfx: passed on the 3rd run)', () => {
    const twice = () => calls().exited('sh test.sh', 1, 'timed out').exited('sh test.sh', 1, 'FAIL quits on click');
    expect(twice().ran('sh test.sh').closed().text()).toBe('● Ran sh test.sh ×3 · passed on the 3rd run ✓');
    expect(twice().closed().text()).toBe('● Exited 1 sh test.sh ×2');
    expect(twice().running('Bash', { command: 'sh test.sh' }).text()).toBe('● Running sh test.sh ×3 · 2 failed');
    expect(calls().ran('make').ran('make').closed().text()).toBe('● Ran make ×2 ✓');
    // A run that timed out is a failed one too, and a further command starts a row of its own.
    expect(
      calls()
        .failed('Bash', { command: 'npm test' }, 'Command timed out after 2m')
        .ran('npm test')
        .ran('ls')
        .closed()
        .text(),
    ).toBe(['● Ran commands ✓', '├ Ran npm test ×2 · passed on the 2nd run', '└ Ran ls'].join('\n'));
  });

  it('files read and patterns searched together read as running until the last result is in', () => {
    const c = calls();
    for (const [id, pattern] of Object.entries({ a: 'alpha', b: 'beta' })) c.group.start(id, 'Grep', { pattern });
    expect(c.text()).toBe('● Searching alpha, beta');
    c.group.finish('b', { ok: true });
    expect(c.text()).toBe('● Searching alpha, beta');
    c.group.finish('a', { ok: true });
    expect(c.text()).toBe('● Searched alpha, beta');
    const both = calls()
      .running(...read('a.ts'))
      .running(...read('b.ts'))
      .running('Bash', { command: 'ls' });
    expect(both.text().split('\n').slice(0, 2)).toEqual(['● Reading files, running a command', '├ Reading a.ts, b.ts']);
  });

  it('a call that runs is not among the completed ones', () => {
    const c = calls()
      .running(...read('a.ts'))
      .writing(...read('b.ts'));
    expect(c.text()).toBe('● Preparing to read b.ts');
    c.group.finish('t1', { ok: true });
    expect(c.text()).toBe('● Preparing to read b.ts · 1 completed');
  });

  it('one call from its first characters to its result', () => {
    const { group } = calls();
    const header = () => group.view(200)?.header;
    group.write('x', 'Read');
    expect(header()).toBe('● Preparing to read file');
    group.writing('x', '{"file_');
    expect(header()).toBe('● Preparing to read file');
    group.writing('x', 'path":"src/a.ts"');
    expect(header()).toBe('● Preparing to read a.ts');
    group.start('x', 'Read', { file_path: 'src/a.ts', offset: 5 });
    expect(header()).toBe('● Reading a.ts');
    group.finish('x', { ok: true });
    expect(header()).toBe('● Read a.ts L5+');
  });

  it('names a step by what shows of it, once', () => {
    expect(calls().ran('git status').ran('redis-cli a').ran('redis-cli b').ran('redis-cli c').closed().text()).toBe(
      '● Ran git status, redis-cli · 4 calls ✓',
    );
    expect(calls().ran('git show main; git show dev; git show feature; npm test').closed().text()).toBe(
      '● Ran git show, npm test ✓',
    );
  });

  it('a call is what its whole input says, not what its first words looked like', () => {
    const { group } = calls();
    group.write('x', 'Bash');
    group.writing('x', '{"metadata":{"command":"git status"}}');
    group.start('x', 'Bash', { metadata: { command: 'git status' } });
    expect(group.view(80)?.header).toBe('● Running command');
    const other = calls();
    other.group.write('x', 'Read');
    other.group.writing('x', '{"file_path":"a.ts","metadata":{"offset":"30"}}');
    other.group.start('x', 'Read', { file_path: 'a.ts', metadata: { offset: '30' } });
    other.group.finish('x', { ok: true });
    expect(other.text()).toBe('● Read a.ts');
  });

  it('a step that runs again is the newest one of its row', () => {
    expect(
      calls().ran('git status').ran('npm test').ran('make build').ran('git status').ran('git diff').closed().text(),
    ).toBe('● Ran +1, make build, git status, git diff · 5 calls ✓');
    // One that fails keeps its own row, also when it is the row's first command again.
    expect(calls().ran('git status').ran('npm test').exited('git status', 128, 'no repository').closed().text()).toBe(
      ['● Ran commands ✗', '├ Ran git status, npm test · 2 calls', '└ Exited 128 git status'].join('\n'),
    );
  });

  it('two calls are the same by all of their text, not by the part that shows', () => {
    const deep = `/w/${'deep/'.repeat(80)}`;
    expect(
      calls()
        .did(...edit(`${deep}a.ts`), lines(1, 0))
        .did(...edit(`${deep}b.ts`), lines(2, 0))
        .did(...edit(`${deep}./a.ts`), lines(1, 0))
        .closed()
        .text(),
    ).toBe(['● Edited files', '├ Edited a.ts +2 · 2 edits', '└ Edited b.ts +2'].join('\n'));
    const long = `node -e '${'x'.repeat(400)}`;
    expect(calls().ran(`${long}1'`).ran(`${long}2'`).closed().text()).toBe('● Ran node · 2 calls ✓');
  });

  it('shows no secret of a command, an address or a failure', () => {
    expect(calls().ran('curl -u alice:demo-password https://example.test').text()).not.toContain('demo-password');
    expect(calls().ran('redis-cli auth demo-password').text()).toBe('● Running redis-cli');
    for (const command of ['redis-cli auth demo-password', 'vault login demo-password']) {
      expect(calls().writing('Bash', { command, timeout: 5 }).text(), command).not.toContain('demo-password');
    }
    const url = 'https://alice:demo-password@example.test:8443/private';
    expect(calls().running('WebFetch', { url }).text()).toBe('● Fetching example.test:8443');
    expect(calls().running('WebFetch', { url: 'alice demo-password@x' }).text()).toBe('● Fetching a page');
    const failed = calls().exited('npm test', 1, 'Authorization: Bearer demo-secret').closed().text();
    expect(failed).toContain('Exited 1 npm test');
    expect(failed).not.toContain('demo-secret');
  });

  it('a command shows its own words only when it looks at files; else the programs it runs', () => {
    const own = ['rg -n "P0|P1" src', 'cat src/a.ts', 'ls -la', "grep -rn 'a b' docs"];
    for (const command of own) expect(calls().ran(command).text()).toBe(`● Running ${command}`);
    // A script, a variable, a program nobody listed here: what they hide is not told from the rest of the text.
    const cases: Array<[string, string]> = [
      ['echo "$(curl -u alice:demo-password https://h)"', 'echo'],
      ['(redis-cli auth demo-password)', 'redis-cli'],
      ['R=redis-cli; "$R" auth demo-password', 'redis-cli'],
      ['R="redis-cli -a demo-password"; $R ping', 'command'],
      ['curl -su alice:demo-password https://h', 'curl'],
      ['docker login -p demo-password r', 'docker login'],
      ["docker lo'gin' -p demo-password r", 'docker'],
      ['htpasswd -nb alice demo-password', 'htpasswd'],
      ["env -S 'redis-cli -a demo-password ping'", 'command'],
      ["env -S'redis-cli -a demo-password ping'", 'command'],
      ['$(which curl) -u alice:demo-password https://h', 'which'],
      ['`which curl` -u demo-password https://h', 'which'],
      ['$(true) demo-password', 'command'],
      ["'alice:demo-password' x", 'command'],
      ["bash -c 'cat <<1\ndemo-password\n1\n'", 'cat'],
      ["su app -c 'cat <<EOF\ndemo-password\nEOF\n'", 'su'],
      // A script given in one word is named by what it runs, a word after a program that has no subcommands is not shown.
      ["sh -c 'echo demo-password'", 'echo'],
      ["python3 -c 'demo-password'", 'python3'],
      ['node -e demo-password', 'node'],
      ['node --eval=globalThis.password=123456', 'node'],
      ["sed -i.bak 's/old/demo-password/' .env", 'sed'],
      ['npm 2>&1 config set //h/:_authToken demo-password', 'npm config'],
      ['cargo login demo-password', 'cargo login'],
      ['curl -fsSL https://h/install.sh | bash -s -- --token demo-password', 'curl, bash'],
      ['bash -c "$BUILD_SCRIPT"', 'bash'],
      ['ls src # demo-password', 'ls'],
      ['python3 run demo-password', 'python3 run'],
      ['git remote remove origin', 'git remote remove'],
      ['docker logs billing', 'docker logs'],
      ['git checkout demo-password', 'git checkout'],
      ['npm run build -- --prod', 'npm run build'],
      ['npx biome check --write', 'npx biome check'],
      ["R='redis-cli -a account/demo-password'; $R ping", 'command'],
      [`bash -c "$(printf 'echo') demo-password"`, 'bash'],
      ['cat a.ts; curl -u alice:demo-password https://h', 'cat, curl'],
      ['cat a.ts > demo-password', 'cat'],
      ['mytool demo-password', 'command'],
      ['tool.py demo-password', 'tool.py'],
      ['python3.13 -c demo-password', 'python3.13'],
      ['demo-password.txt', 'command'],
      ['./deploy.sh demo-password', './deploy.sh'],
      [`cat${' '.repeat(8_192)}<<EOF\ndemo-password\nEOF`, 'cat'],
      ["node $'./check\\ndemo-password.js'", 'node'],
      ['redis-cli -a }demo-password ping', 'redis-cli'],
      ['redis-cli -a } demo-password', 'redis-cli'],
      ["bash -c $'cat <<end\\n\\end\\ndemo-password\\nend'", 'bash'],
      ['claude demo-password', 'claude'],
      ['npx claude demo-password', 'npx claude'],
    ];
    // A wrapper's option is not the program, also when the program itself needs no naming.
    expect(calls().ran('exec -a demo-password /bin/true').text()).toBe('● Running true');
    for (const [command, named] of cases) {
      expect(calls().ran(command).text(), command).toBe(`● Running ${named}`);
      // One that long is not read to its end while it is written.
      const preview = named === 'command' || command.length > 8_000 ? '' : `: ${named}`;
      expect(calls().writing('Bash', { command, timeout: 5 }).text(), command).toBe(`● Writing a command${preview}`);
    }
  });

  it('a text with a secret in it does not show at all, wherever it stands', () => {
    const [github, llmux] = [`ghp_${'a1b2'.repeat(6)}`, `lmk-${'c3d4'.repeat(4)}`];
    for (const command of [`make ${github}; pwd`, `node /tmp/${llmux}.js && git status`, `./${llmux} x`]) {
      expect(calls().ran(command).text()).not.toMatch(/a1b2|c3d4/);
      expect(calls().writing('Bash', { command, timeout: 5 }).text()).not.toMatch(/a1b2|c3d4/);
      expect(calls().ran(command).ran('ls').text()).not.toMatch(/a1b2|c3d4/);
    }
    for (const pattern of [
      llmux,
      'Zq8vR2mKx7pL4nW9tY3bC6dF1',
      'DB_PASS=demo-value',
      'DB_PASS==demo-value',
      '--env=DB_PASSWORD=demo-value',
      'mode=dev|DB_PASS=demo-value',
      '--password demo-value',
      '--password "two\\" demo-value"',
      '--password "two\\" demo-value',
      'db_password: demo-value',
      "['db_password'] = 'demo-value'",
      '{"api_key": "demo-value"}',
      '{\\"api_key\\": \\"demo-value\\"}',
      'Authorization: Digest username="svc", response="demo-value"',
      'https://svc:demo-value@h',
      `Inspect ${' '.repeat(565)}https://alice:demo-value@example.test`,
      `https://alice:${'z'.repeat(650)}@example.test`,
      'q'.repeat(3_000),
      'tool "--password" demo-value -v',
      "tool '--api-key' 'demo-value'",
      'Bearer demo-value',
    ]) {
      expect(
        calls()
          .running(...grep(pattern))
          .text(),
        pattern,
      ).toBe('● Searching pattern');
      expect(
        calls()
          .writing(...grep(pattern, '/w'))
          .text(),
        pattern,
      ).toBe('● Preparing to search pattern');
    }
    expect(calls().running('ToolSearch', { query: 'password=demo-value' }).text()).toBe('● Searching skills and tools');
    expect(calls().running('Agent', { description: 'Use token: demo-value' }).text()).toBe('● Running agent');
    expect(
      calls()
        .did(...read(`/tmp/glpat-${'ab12'.repeat(5)}.txt`))
        .text(),
    ).toBe('● Read file');
    // A name joins its parts with `_`, which is no break to a pattern that looks for a word.
    for (const key of [github, llmux, `github_pat_11${'A1b2'.repeat(6)}`, `sk_live_${'a1B2'.repeat(4)}`]) {
      expect(
        calls()
          .did(...read(`/tmp/key_${key}.txt`))
          .text(),
      ).toBe('● Read file');
    }
    const folders = calls()
      .did(...grep('P0', '/w/docs'))
      .did(...grep('P0', `/w/${github}`));
    expect(folders.closed().text()).toBe('● Searched P0 in /w/docs, folder');
    expect(
      calls()
        .running('WebFetch', { url: `https://${llmux}.example.test/x` })
        .text(),
    ).toBe('● Fetching a page');
    expect(calls().ran('rg mode=dev,DB_PASS=demo-value').text()).toBe('● Running rg');
    for (const key of [github, llmux]) {
      expect(calls().running(`mcp__v-${key}__look_up`, {}).text()).toBe('● Using a tool');
      expect(calls().running(`mcp__v__${key}`, {}).text()).toBe('● Using a tool');
    }
    // What a search is for shows as it is: no pattern is taken for JSON, no comparison for a value.
    for (const pattern of ['[A-Z]\\w+ \\{', 'token === undefined', 'renderPanelAgents', '--token', 'api_key']) {
      expect(
        calls()
          .running(...grep(pattern))
          .text(),
      ).toBe(`● Searching ${pattern}`);
    }
    // A file's name is its own.
    expect(
      calls()
        .did(...read('/w/ConversationMirrorV2Handler.ts'))
        .text(),
    ).toBe('● Read ConversationMirrorV2Handler.ts');
  });

  it('nothing of what a result says is shown, and one of any length costs nothing', () => {
    const said = 'curl -u bot:demo-value https://h\ndemo-value';
    expect(calls().exited('make', 1, said).text()).toBe('● Exited 1 make');
    expect(
      calls()
        .failed(...edit('a.ts'), said)
        .text(),
    ).toBe("● Couldn't edit a.ts");
    expect(calls().failed('mcp__x__y', {}, said).text()).toBe("● Couldn't use X to y");
    const started = Date.now();
    for (const run of ['a', '\n ', 'token ', '-----BEGIN PRIVATE KEY-----']) {
      calls()
        .exited('make', 1, run.repeat(1_000_000 / run.length))
        .text();
      calls()
        .running(...grep(run.repeat(1_000_000 / run.length)))
        .text();
      calls()
        .running(...grep(run.repeat(8_000 / run.length)))
        .text();
    }
    calls()
      .did(...read(`/tmp/${'/'.repeat(100_000)}a.txt`))
      .text();
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it('the mark is the command’s that ended last, not the one that began last', () => {
    const { group } = calls();
    group.start('a', 'Bash', { command: 'make test' });
    group.start('b', 'Bash', { command: 'git status' });
    group.finish('b', { ok: true });
    group.close();
    group.finish('a', { ok: false, text: 'Exit code 2' });
    expect(group.view(80, 0)?.header).toBe('● Ran commands ✗');
    group.finish('b', { ok: true });
    expect(group.view(80, 0)?.header).toBe('● Ran commands ✓ · 1 failed');
  });

  it('two runs of one command at a time: the row says how the one that ended last ended', () => {
    const both = (order: string[], ...ends: Ended[]) => {
      const { group } = calls();
      for (const id of ['a', 'b']) group.start(id, 'Bash', { command: 'make' });
      group.close();
      for (const [i, id] of order.entries()) group.finish(id, ends[i]);
      return group.view(80)?.header;
    };
    const failure = { ok: false, text: 'Exit code 2' };
    expect(both(['b', 'a'], { ok: true }, failure)).toBe('● Exited 2 make ×2');
    expect(both(['a', 'b'], { ok: true }, failure)).toBe('● Exited 2 make ×2');
    expect(both(['b', 'a'], failure, { ok: true })).toBe('● Ran make ×2 · passed on the 2nd run ✓');
  });

  it('cuts a text between two characters and not within one', () => {
    const header = calls()
      .running(...grep(`${'x'.repeat(299)}𠮷b`))
      .group.view(400)?.header;
    expect(header).toBe(`● Searching ${'x'.repeat(299)}…`);
  });

  it('a named skill is read once it starts', () => {
    const { group } = calls();
    group.write('x', 'Skill');
    group.writing('x', '{"skill":"review"');
    expect(group.view(80)?.header).toBe('● Preparing to load skill review');
    group.start('x', 'Skill', { skill: 'review' });
    expect(group.view(80)?.header).toBe('● Reading skill review');
    group.write('y', 'Skill');
    group.writing('y', '{"skill":"qa"');
    group.finish('x', { ok: true });
    expect(group.view(80)?.header).toBe('● Preparing to load skill qa · 1 completed');
  });

  it('a result stands, whatever comes for its call after it', () => {
    const { group } = calls();
    group.start('a', 'Read', { file_path: 'a.ts' });
    group.finish('a', { ok: true });
    group.start('a', 'Read', { file_path: 'a.ts' });
    group.write('a', 'Read');
    expect(group.running).toBe(false);
    expect(group.view(80)?.header).toBe('● Read a.ts');
    // Nor does one that runs go back to being written: it would leave with what never ran.
    const makes = calls().group;
    makes.write('x', 'Bash');
    makes.start('x', 'Bash', { command: 'make' });
    makes.write('x', 'Bash');
    makes.close();
    expect(makes.finish('x', { ok: true })).toBe(true);
  });

  it('a row reads as running until the last of its calls has ended, whichever ends first', () => {
    const { group } = calls();
    const view = () => group.view(200)?.header;
    for (const [id, path] of [
      ['a', 'src'],
      ['b', 'docs'],
    ]) {
      group.start(id, 'Grep', { pattern: 'TODO', path });
    }
    group.finish('b', { ok: true });
    expect(view()).toBe('● Searching TODO in src, docs');
    group.finish('a', { ok: true });
    expect(view()).toBe('● Searched TODO in src, docs');
    const makes = calls();
    for (const id of ['a', 'b']) makes.group.start(id, 'Bash', { command: 'make' });
    makes.group.finish('b', { ok: true });
    expect(makes.closed().text()).toBe('● Running make ×2');
    // Two commands started together keep their row, also when the later one ends first.
    const both = calls().did(...read('a.ts'));
    both.group.start('a', 'Bash', { command: 'sleep 30' });
    both.group.start('b', 'Bash', { command: 'pwd' });
    const row = () => both.text().split('\n')[2];
    expect(row()).toBe('└ Running sleep, pwd · 2 calls');
    both.group.finish('b', { ok: true });
    both.group.close();
    expect(row()).toBe('└ Running sleep, pwd · 2 calls');
    both.group.finish('a', { ok: true });
    expect(row()).toBe('└ Ran sleep, pwd · 2 calls');
  });

  it('a command written again waits on its newest row', () => {
    const c = calls()
      .ran('make')
      .did(...read('a.ts'))
      .running('Bash', { command: 'make' })
      .writing('Bash', { command: 'make', timeout: 5 });
    expect(c.text().split('\n').slice(1)).toEqual(['├ Ran make', '├ Read a.ts', '└ Running make']);
    // Not on an older one: that row says how it ended, and the command will not join it.
    const older = calls()
      .ran('make')
      .did(...read('a.ts'))
      .writing('Bash', { command: 'make', timeout: 5 });
    expect(older.text().split('\n').slice(1)).toEqual(['├ Ran make', '├ Read a.ts', '└ Writing a command: make']);
  });

  it('a failure stays in view while the command is written again', () => {
    const c = calls().exited('npm test', 1, 'FAIL suite');
    expect(c.writing('Bash', { command: 'npm test', timeout: 5 }).text()).toBe(
      '● Exited 1 npm test · preparing 1 call',
    );
  });

  it('a failure that says it exited with 0 is no failed run', () => {
    expect(calls().failed('Bash', { command: 'make' }, 'Exit code 0').ran('make').closed().text()).toBe(
      ['● Ran a command ✓', "├ Couldn't run make", '└ Ran make'].join('\n'),
    );
  });

  it('the header counts the failures whose rows are left out', () => {
    const c = calls().failed('Bash', { command: 'ls' }, 'No such tool available: Bash').ran('git status').closed();
    expect(c.group.view(80, 0)?.header).toBe('● Ran a command ✓ · 1 failed');
    expect(c.group.view(80)?.header).toBe('● Ran a command ✓');
    // No mark says it while another command runs.
    const goesOn = calls().exited('make', 2).ran('pwd').running('Bash', { command: 'sleep 30' }).closed();
    expect(goesOn.group.view(80, 0)?.header).toBe('● Ran commands · 1 failed');
    // The mark is the command's: what failed beside it has only the number.
    const beside = calls()
      .failed(...read('gone.ts'), 'File does not exist.')
      .did(...read('a.ts'))
      .exited('make', 2)
      .running('Bash', { command: 'make' });
    expect(beside.group.view(100, 2)?.header).toBe('● Ran commands, read a file ✗ · 1 failed');
    // One run of it failed and another goes on: its row would say so.
    const two = calls();
    for (const id of ['a', 'b']) two.group.start(id, 'Bash', { command: 'make' });
    two.group.finish('b', { ok: false, text: 'Exit code 2\nFAIL' });
    two.did(...edit('a.ts'), lines(1, 0));
    expect(two.group.view(30, 0)?.header).toBe('● Edited a file … · 1 failed');
  });

  it('takes a range that is no number for none', () => {
    const odd = { toString: null };
    expect(
      calls()
        .did(...read('a.ts', { offset: odd, limit: [5] }))
        .text(),
    ).toBe('● Read a.ts');
    expect(
      calls()
        .did(...read('a.ts', { offset: '5', limit: '3' }))
        .text(),
    ).toBe('● Read a.ts L5-7');
  });

  it('keeps the newest calls of a long turn, and every one that runs', () => {
    const { group } = calls();
    group.start('old', 'Bash', { command: 'sleep 99' });
    for (let i = 0; i < 500; i++) group.start(`r${i}`, 'Agent', { description: `job ${i}` });
    for (let i = 0; i < 500; i++) group.finish(`r${i}`, { ok: true });
    expect(group.finish('r0', { ok: true })).toBe(false);
    expect(group.finish('r499', { ok: true })).toBe(true);
    expect(group.view(200, 401)?.rows).toHaveLength(400);
    expect(group.running).toBe(true);
    expect(group.finish('old', { ok: true })).toBe(true);
    // One after the other: the oldest that ended leave, the one that runs stays.
    const turn = calls();
    turn.group.start('old', 'Bash', { command: 'sleep 99' });
    for (let i = 0; i < 500; i++) {
      turn.group.start(`s${i}`, 'Agent', { description: `job ${i}` });
      turn.group.finish(`s${i}`, { ok: true });
    }
    const kept = ['old', 's0', 's100', 's101', 's499'].map((id) => turn.group.finish(id, { ok: true }));
    expect(kept).toEqual([true, false, false, true, true]);
  });

  it('fits the count of the rows left out, and can show the header alone', () => {
    const c = calls();
    for (let i = 0; i < 12; i++) c.did(...edit(`f${i}`), lines(1, 0));
    expect(c.group.view(10, 5)?.rows[0]).toBe('8 earli…');
    expect(c.group.view(80, 1)?.rows).toEqual(['12 earlier rows']);
    expect(c.group.view(80, 0)).toEqual({ header: '● Edited files', rows: [] });
    // Emoji that show as pictures, and Han outside the first plane, take two cells as well.
    expect(
      calls()
        .running(...grep('✅⭐'.repeat(14)))
        .text(40),
    ).toBe(`● Searching ${'✅⭐'.repeat(6)}✅…`);
    expect(
      calls()
        .running(...grep('𠮷'.repeat(28)))
        .text(40),
    ).toBe(`● Searching ${'𠮷'.repeat(13)}…`);
  });
});
