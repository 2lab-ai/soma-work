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
        '├ Exited 3 echo · two',
        '├ Edited a.txt +1/-1',
        '├ Wrote c.txt +2',
        "└ Couldn't edit b.txt · text not found",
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
    expect(calls().ran('printf one').text()).toBe('● Running printf one');
    expect(calls().ran('printf one').closed().text()).toBe('● Ran printf one ✓');
    expect(calls().exited('printf one', 1).text()).toBe('● Exited 1 printf one');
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
      [
        '● Edited files',
        '├ Edited main.rs +5/-3 · 2 edits',
        '├ Wrote notes.md +7',
        "└ Couldn't edit app.rs · text not found",
      ].join('\n'),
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
    for (const row of shown) expect([...row].length).toBeLessThanOrEqual(40);
    // Hangul takes two cells.
    expect(
      calls()
        .running(...grep('가'.repeat(60)))
        .text(40),
    ).toBe(`● Searching ${'가'.repeat(13)}…`);
  });

  it('a call whose message never came whole leaves; one without a start is taken at its result', () => {
    const c = calls()
      .did(...read('a'))
      .writing('Bash', { command: 'ls' });
    c.group.dropUnfinished();
    expect(c.text()).toBe('● Read a');
    c.group.finish('unknown', { ok: true });
    expect(c.text()).toBe('● Read a');
  });
});
