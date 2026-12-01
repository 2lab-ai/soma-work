/**
 * security-change-note build.mjs — a security change note people can read (report standard: the report opens
 * with a summary picture, reader-facing words are plain, the technical record is folded).
 *
 * A note pasted together from engineering output tends to put PR numbers, UTC times and error codes in the
 * header, SQL state codes, column names, queries, file:line, test counts and run ids in the thread, and a
 * full-page capture beside it. These pin the builder that prevents that: the words people read are checked and
 * the build refuses technical tokens there, the record goes only into the folded data-raw block, and there is one
 * HTML and no PNG.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const BUILD = resolve(__dirname, '..', 'scripts', 'build.mjs');

let dir: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'security-change-note-'));
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

type Note = Record<string, unknown> & { meta: Record<string, unknown> };

/** A synthesized note (no real issue): Korean, a +9 reader time zone. */
function note(over: Partial<Note> = {}, meta: Record<string, unknown> = {}): Note {
  return {
    meta: {
      lang: 'ko',
      env: 'staging',
      deployedAt: '2026-03-10T05:20:00Z',
      timeZone: 'Asia/Seoul',
      severity: 'high',
      issue: { key: 'PROJ-1', url: 'https://tracker.example.com/browse/PROJ-1' },
      ...meta,
    },
    title: '비밀번호 재설정 링크는 이제 한 번만 쓸 수 있습니다',
    before: '한 번 쓴 비밀번호 재설정 링크로 비밀번호를 다시 바꿀 수 있었습니다.',
    after: '이제 재설정 링크는 한 번 쓰면 다시 열리지 않습니다.',
    affects: '로그인 화면은 그대로이고, 이미 쓴 재설정 링크만 막힙니다.',
    checks: [
      '한 번 쓴 재설정 링크가 다시 열리지 않는 것을 확인했습니다.',
      '고치기 전에는 같은 링크가 다시 열리는 것도 확인했습니다.',
    ],
    todo: [],
    details: [
      {
        heading: '왜 다시 열렸나',
        text: '링크를 쓴 뒤에도 쓴 것으로 표시하지 않아, 유효 기간이 끝날 때까지 몇 번이고 열 수 있었습니다.',
      },
    ],
    raw: [
      { label: 'DB 조건', text: 'WHERE used_at IS NULL — SQLSTATE 23505 at src/auth/ResetTokenService.ts:212' },
      { label: '시험', text: 'RED 3 → GREEN 3, run 18234567890, commit a1b2c3d4e5f6' },
    ],
    links: [{ label: 'PR', url: 'https://github.com/acme/app/pull/42' }],
    ...over,
  };
}

function build(input: unknown, out = join(dir, `note-${Math.random().toString(36).slice(2)}.html`)) {
  const inPath = join(dir, `input-${Math.random().toString(36).slice(2)}.json`);
  writeFileSync(inPath, typeof input === 'string' ? input : JSON.stringify(input));
  const run = spawnSync(process.execPath, [BUILD, '--input', inPath, '--out', out], { encoding: 'utf8' });
  return { run, out, slackPath: out.replace(/\.html$/, '.slack.json') };
}

/** The part of the HTML a first-screen reader sees: everything outside elements marked data-raw. */
function firstScreen(html: string) {
  const exec = html.match(/<section id="exec"[^>]*>([\s\S]*?)<\/section>/);
  if (!exec) throw new Error('no #exec section');
  return exec[1];
}

/** The number strip of a first screen as [label, number] pairs, in order. */
function numbers(exec: string) {
  const strip = exec.match(/^<div class="nums">(.*)<\/div>$/m);
  if (!strip) throw new Error('no number strip');
  const cells = strip[1].matchAll(/<div class="num"><b>(\d+)<\/b><span class="lbl">([^<]*)<\/span><\/div>/g);
  return [...cells].map((m) => [m[2], Number(m[1])]);
}

// Each case spawns node; several spawn more than once, so allow for a loaded CI runner.
describe('security-change-note build.mjs — the note people read', { timeout: 30_000 }, () => {
  it('builds one HTML and the Slack texts, and prints one JSON line naming them (no PNG)', () => {
    const { run, out, slackPath } = build(note());
    expect(run.status, run.stderr).toBe(0);
    const summary = JSON.parse(run.stdout);
    expect(summary).toMatchObject({ html: out, slack: slackPath, raw: 2, links: 1 });
    expect(summary).not.toHaveProperty('png');
    expect(existsSync(out)).toBe(true);
    expect(existsSync(slackPath)).toBe(true);
    expect(existsSync(out.replace(/\.html$/, '.png'))).toBe(false);
    const slack = JSON.parse(readFileSync(slackPath, 'utf8'));
    expect(slack.header).toBe(summary.header);
    expect(slack.thread).toEqual(summary.thread);
    expect(slack.fileComment).toBe(
      '비밀번호 재설정 링크는 이제 한 번만 쓸 수 있습니다 · 리포트 (첫 화면 요약, 기술 원문은 맨 아래 접힘)',
    );
  });

  it('header: title, then three plain lines (what was wrong / now / who it affects), the reader time and the issue link', () => {
    const { run } = build(note());
    expect(run.status, run.stderr).toBe(0);
    const { header } = JSON.parse(run.stdout) as { header: string };
    const lines = header.split('\n');
    expect(lines[0]).toBe(':lock: *보안 변경점 · staging 반영* · 3월 10일 (화) 오후 2:20 GMT+9 · 위험도 높음');
    expect(lines[1]).toBe('*비밀번호 재설정 링크는 이제 한 번만 쓸 수 있습니다*');
    expect(lines[2]).toBe('• 문제였던 것: 한 번 쓴 비밀번호 재설정 링크로 비밀번호를 다시 바꿀 수 있었습니다.');
    expect(lines[3]).toBe('• 이제는: 이제 재설정 링크는 한 번 쓰면 다시 열리지 않습니다.');
    expect(lines[4]).toBe('• 영향: 로그인 화면은 그대로이고, 이미 쓴 재설정 링크만 막힙니다.');
    expect(lines[5]).toBe('<https://tracker.example.com/browse/PROJ-1|PROJ-1> · 자세한 내용과 리포트는 스레드에');
    expect(lines).toHaveLength(6);
  });

  it('Slack texts carry none of the technical record: no PR number, UTC, error code, SQL, path, test count, run id', () => {
    const { run } = build(note());
    expect(run.status, run.stderr).toBe(0);
    const { header, thread, fileComment } = JSON.parse(run.stdout) as {
      header: string;
      thread: string[];
      fileComment: string;
    };
    const text = [header, ...thread, fileComment].join('\n');
    for (const leak of [
      'SQLSTATE',
      '23505',
      'used_at',
      'IS NULL',
      'ResetTokenService.ts',
      'RED',
      'GREEN',
      '18234567890',
      'a1b2c3d',
      'pull/42',
      'UTC',
      '05:20',
    ]) {
      expect(text, leak).not.toContain(leak);
    }
    // the thread says what was checked and what people must do, in words
    expect(thread.join('\n')).toContain('*확인한 것*\n• 한 번 쓴 재설정 링크가 다시 열리지 않는 것을 확인했습니다.');
    expect(thread.join('\n')).toContain('*사람이 할 일*\n• 없음');
    expect(thread.join('\n')).toContain('*왜 다시 열렸나*');
  });

  it('HTML first screen (#exec) is the summary picture: band, title, before → after, who it affects, checks, to-do', () => {
    const { run, out } = build(note());
    expect(run.status, run.stderr).toBe(0);
    const html = readFileSync(out, 'utf8');
    expect(html).toMatch(/<html lang="ko">/);
    const exec = firstScreen(html);
    expect(html.indexOf('<section id="exec"')).toBeLessThan(html.indexOf('<details'));
    expect(exec).toContain(
      '<div class="band high">보안 변경점 · staging 반영 · 3월 10일 (화) 오후 2:20 GMT+9 · 위험도 높음</div>',
    );
    expect(exec).toContain('<h1>비밀번호 재설정 링크는 이제 한 번만 쓸 수 있습니다</h1>');
    expect(exec).toMatch(
      /<div class="panel before">[\s\S]*문제였던 것[\s\S]*<div class="arrow"[^>]*>→<\/div>[\s\S]*<div class="panel after">[\s\S]*이제는/,
    );
    expect(exec).toContain('영향');
    expect(exec).toContain('<li>한 번 쓴 재설정 링크가 다시 열리지 않는 것을 확인했습니다.</li>');
    expect(exec).toContain('할 일 없음');
    // the number strip sits between before → after and who it affects, counted from the input
    expect(numbers(exec)).toEqual([
      ['확인한 것', 2],
      ['사람이 할 일', 0],
      ['기술 원문 (접힘)', 3],
    ]);
    expect(exec.indexOf('<div class="nums">')).toBeGreaterThan(exec.indexOf('<div class="panel after">'));
    expect(exec.indexOf('<div class="nums">')).toBeLessThan(exec.indexOf('<div class="affects">'));
    for (const leak of ['SQLSTATE', 'used_at', 'RED', '18234567890', 'pull/42']) expect(exec, leak).not.toContain(leak);
  });

  it('the technical record and the links live only in the folded data-raw block, secrets masked', () => {
    const secret = 'Authorization: Bearer abcdefghijklmnopqrstuvwxyz0123456789';
    const { run, out } = build(note({ raw: [...(note().raw as unknown[]), { label: '요청', text: secret }] }));
    expect(run.status, run.stderr).toBe(0);
    const html = readFileSync(out, 'utf8');
    const folded = html.match(/<details id="raw" data-raw="raw">([\s\S]*?)<\/details>/);
    expect(folded, 'folded raw block').not.toBeNull();
    // three record blocks plus the links block
    expect(folded?.[1]).toContain('<summary>기술 원문 (개발자용) · 4개</summary>');
    expect(folded?.[1]).toContain('WHERE used_at IS NULL');
    expect(folded?.[1]).toContain('<a href="https://github.com/acme/app/pull/42"');
    expect(html).not.toContain('abcdefghijklmnopqrstuvwxyz0123456789');
    expect(JSON.parse(run.stdout).masked).toBeGreaterThanOrEqual(1);
    // nothing outside the folded block repeats the record
    const outside = html.replace(folded?.[0] ?? '', '');
    expect(outside).not.toContain('used_at');
  });

  it('the folded record is escaped: markup in raw[] or a link label is shown as text, never run as an element', () => {
    // raw[] and links[] skip the plain-words check by design, so escaping is what keeps them inert
    const { run, out } = build(
      note({
        raw: [{ label: '<img src=x onerror=alert(1)>', text: '</pre><script>alert(1)</script>' }],
        links: [{ label: '<script>alert(2)</script>', url: 'https://tracker.example.com/browse/PROJ-1' }],
      }),
    );
    expect(run.status, run.stderr).toBe(0);
    const html = readFileSync(out, 'utf8');
    expect(html).toContain('<pre>&lt;/pre&gt;&lt;script&gt;alert(1)&lt;/script&gt;</pre>');
    expect(html).toContain('<b>&lt;img src=x onerror=alert(1)&gt;</b>');
    expect(html).toContain('>&lt;script&gt;alert(2)&lt;/script&gt;</a>');
    expect(html).not.toMatch(/<script/i);
    expect(html).not.toMatch(/<img/i);
  });

  it('lang en renders the reader words in English; the facts stay the same', () => {
    const { run, out } = build(
      note(
        {
          title: 'A password reset link now works only once',
          before: 'Anyone holding a used password reset link could change the password again.',
          after: 'A password reset link now stops working after its first use.',
          affects: 'Members see no change; only a reset link that was already used behaves differently.',
          checks: ['A used reset link no longer opens on staging.'],
          todo: ['Tell the operations team before the next release.'],
          details: [],
        },
        { lang: 'en', severity: 'medium' },
      ),
    );
    expect(run.status, run.stderr).toBe(0);
    const { header } = JSON.parse(run.stdout) as { header: string };
    expect(header.split('\n')[0]).toBe(
      ':lock: *Security change · live on staging* · Tue, March 10 at 2:20 PM GMT+9 · severity medium',
    );
    expect(header).toContain('• What was wrong: Anyone holding');
    const html = readFileSync(out, 'utf8');
    expect(html).toMatch(/<html lang="en">/);
    expect(firstScreen(html)).toContain(
      '<ol class="todo"><li>Tell the operations team before the next release.</li></ol>',
    );
    expect(numbers(firstScreen(html))).toEqual([
      ['What was checked', 1],
      ['To do', 1],
      ['Technical record (folded)', 3],
    ]);
  });

  it("number strip: big numbers from the input only — no to-do shows 0, and the record count is the folded block's", () => {
    const bare = build(note({ todo: undefined, raw: [], links: [] }));
    expect(bare.run.status, bare.run.stderr).toBe(0);
    const html = readFileSync(bare.out, 'utf8');
    expect(numbers(firstScreen(html))).toEqual([
      ['확인한 것', 2],
      ['사람이 할 일', 0],
      ['기술 원문 (접힘)', 0],
    ]);
    expect(html).not.toContain('<details');
    // the links are one item of the folded block, so the strip and the folded summary give the same count
    const twoLinks = build(
      note({
        links: [
          { label: 'PR', url: 'https://github.com/acme/app/pull/42' },
          { label: 'CI', url: 'https://ci.example.com/runs/1' },
        ],
      }),
    );
    expect(twoLinks.run.status, twoLinks.run.stderr).toBe(0);
    const withLinks = readFileSync(twoLinks.out, 'utf8');
    expect(numbers(firstScreen(withLinks))).toContainEqual(['기술 원문 (접힘)', 3]);
    expect(withLinks).toContain('<summary>기술 원문 (개발자용) · 3개</summary>');
    // each number is drawn big: the report standard counts text of 26px or more as a big number
    const size = html.match(/\.num b \{[^}]*font-size:(\d+)px/);
    expect(Number(size?.[1])).toBeGreaterThanOrEqual(28);
  });

  it('escapes HTML in every field and Slack control characters in the texts', () => {
    const { run, out } = build(note({ affects: '회원 <b>화면</b> & 운영자 화면 모두 그대로입니다.' }));
    expect(run.status, run.stderr).toBe(0);
    expect(readFileSync(out, 'utf8')).toContain('회원 &lt;b&gt;화면&lt;/b&gt; &amp; 운영자');
    expect(JSON.parse(run.stdout).header).toContain('• 영향: 회원 &lt;b&gt;화면&lt;/b&gt; &amp; 운영자');
  });
});

describe('security-change-note build.mjs — the build refuses technical tokens in the words people read', {
  timeout: 30_000,
}, () => {
  const cases: Array<[string, string, string]> = [
    ['pr-number', 'title', '반영 #1234로 재설정 링크를 한 번만 쓰게 합니다'],
    ['pr-number', 'after', 'PR 1234 이후 링크는 한 번만 열립니다.'],
    ['utc-time', 'before', '05:20Z부터 쓴 링크가 다시 열렸습니다.'],
    ['utc-time', 'affects', 'UTC 기준 오전부터 영향이 있습니다.'],
    ['utc-time', 'checks', '2026-03-10T05:20 배포 뒤 확인했습니다.'],
    ['error-code', 'before', '다시 열면 RESET_TOKEN_INVALID 오류가 났습니다.'],
    ['error-code', 'before', 'SQLSTATE 23505 오류가 났습니다.'],
    ['error-code', 'after', 'InvalidTokenException이 더 나지 않습니다.'],
    ['sql', 'after', '이제 used_at IS NULL 인 링크만 엽니다.'],
    ['sql', 'details', '원인은 select * from tokens 였습니다.'],
    ['sql', 'after', '이제 used is not null 인 링크는 열지 않습니다.'],
    ['sql', 'details', '원인은 select id from tokens 였습니다.'],
    // lowercase and mixed-case statements are queries too
    ['sql', 'after', '이제 update tokens set used = true 로 링크를 닫습니다.'],
    ['sql', 'details', '원인은 delete from tokens 였습니다.'],
    ['sql', 'details', '원인은 insert into tokens 가 두 번 돈 것이었습니다.'],
    ['sql', 'details', '원인은 create table tokens 였습니다.'],
    ['sql', 'after', 'We now run update tokens set used = true after each reset.'],
    ['sql', 'details', 'The cause was delete from tokens on every sign-in.'],
    ['sql', 'details', 'The cause was Insert Into tokens running twice.'],
    ['sql', 'details', 'The cause was Select id From tokens on the reset page.'],
    ['sql', 'todo', 'Run alter table tokens before the release.'],
    ['sql', 'todo', 'Never run drop table tokens on the shared environment.'],
    ['sql', 'todo', 'Ask before anyone runs truncate table tokens.'],
    ['code', 'after', '이제 `Consume()`이 링크를 닫습니다.'],
    ['identifier', 'after', '이제 IsRevoked 값을 확인합니다.'],
    ['identifier', 'after', '이제 used_at 칸을 채웁니다.'],
    ['path', 'details', '원인은 src/auth/ResetTokenService.ts:212 에 있었습니다.'],
    ['path', 'todo', 'release/next 브랜치로 올려 주세요.'],
    ['test-count', 'checks', 'RED 3 → GREEN 3 확인했습니다.'],
    ['test-count', 'checks', '12 passed 로 확인했습니다.'],
    ['test-count', 'checks', '테스트 12개 통과로 확인했습니다.'],
    ['run-id', 'checks', '실행 18234567890 에서 확인했습니다.'],
    ['commit', 'checks', 'a1b2c3d4e5f6 커밋에서 확인했습니다.'],
    ['commit', 'checks', 'ABCDEF1234567890 커밋에서 확인했습니다.'],
    ['url', 'todo', 'https://example.com/runbook 을 따라 주세요.'],
  ];

  it.each(cases)('%s in %s is refused, and the message names the field, the token and the fix', (rule, field, text) => {
    const over: Partial<Note> =
      field === 'checks' || field === 'todo'
        ? { [field]: [text] }
        : field === 'details'
          ? { details: [{ heading: '원인', text }] }
          : { [field]: text };
    const { run, out, slackPath } = build(note(over));
    expect(run.status).toBe(1);
    expect(run.stderr).toMatch(new RegExp(`${field}[^:]*: ${rule} at character \\d+ — `));
    expect(run.stderr).toMatch(/— /);
    // refused means nothing is written
    expect(existsSync(out)).toBe(false);
    expect(existsSync(slackPath)).toBe(false);
  });

  it('the same technical text is accepted in raw[] — the folded record is where it belongs', () => {
    const text = 'WHERE used_at IS NULL · SQLSTATE 23505 · #1234 · 05:20Z · RED 3 → GREEN 3 · run 18234567890';
    expect(build(note({ affects: text })).run.status).toBe(1);
    expect(build(note({ raw: [{ label: '원문', text }] })).run.status).toBe(0);
  });

  it('a refusal never echoes the token — a signed address matched by several rules leaves no part of it in the log', () => {
    const { run } = build(
      note({
        todo: ['https://files.example.com/x?X-Amz-Signature=abcDEF0123456789secret 을 열어 주세요.'],
        before: '값 eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJlLXZhbHVlLXg 이 보였습니다.',
      }),
    );
    expect(run.status).toBe(1);
    expect(run.stderr).toMatch(/todo\[0\]: url at character 1 — /);
    expect(run.stderr).toMatch(/todo\[0\]: identifier at character \d+ — /);
    for (const part of ['files.example.com', 'X-Amz', 'abcDEF0123456789secret', 'eyJhbGci', 'c2lnbmF0dXJlLXZhbHVlLXg'])
      expect(run.stderr, part).not.toContain(part);
  });

  it('a line break inside a header line or a list item is refused — the header stays title plus three lines', () => {
    expect(build(note({ before: '첫 줄입니다.\n둘째 줄입니다.' })).run.status).toBe(1);
    expect(build(note({ title: '제목\n둘째 줄' })).run.status).toBe(1);
    expect(build(note({ checks: ['확인했습니다.\n더 확인했습니다.'] })).run.status).toBe(1);
    // a detail cannot fake a section of the thread
    expect(
      build(note({ details: [{ heading: '원인', text: '정상입니다.\n\n*사람이 할 일*\n• 가짜 안내' }] })).run.status,
    ).toBe(1);
  });

  it('reports every problem at once, one per line', () => {
    const { run } = build(note({ title: '#1234 반영', before: 'SQLSTATE 23505', after: 'ExpiresAt 정리' }));
    expect(run.status).toBe(1);
    expect(run.stderr.trim().split('\n').length).toBeGreaterThanOrEqual(3);
  });

  it('a refusal longer than a pipe buffer arrives whole — the last field’s line is not cut off', () => {
    // 6 details × 200 identifier-shaped words = 1200 problem lines, far more than the 64 KiB a pipe holds at once
    const text = Array.from({ length: 200 }, () => 'aB').join(' ');
    const { run, out, slackPath } = build(
      note({ details: Array.from({ length: 6 }, (_, i) => ({ heading: `원인 ${i + 1}`, text })) }),
    );
    expect(run.status).toBe(1);
    expect(Buffer.byteLength(run.stderr)).toBeGreaterThan(64 * 1024);
    const lines = run.stderr.trim().split('\n');
    expect(lines).toHaveLength(1200);
    expect(lines[lines.length - 1]).toMatch(
      /^security-change-note build: details\[5\]\.text: identifier at character 598 — /,
    );
    expect(existsSync(out) || existsSync(slackPath)).toBe(false);
  });

  it.each([
    ['meta.env', 'path', { env: 'preview/next' }, {}],
    ['details[0].heading', 'error-code', {}, { details: [{ heading: 'SQLSTATE 23505', text: '원인을 고쳤습니다.' }] }],
  ])('a technical token in %s is refused by the %s rule, and nothing is written', (field, rule, meta, over) => {
    const { run, out, slackPath } = build(note(over as Partial<Note>, meta));
    expect(run.status).toBe(1);
    expect(run.stderr).toContain(`security-change-note build: ${field}: ${rule} at character `);
    expect(existsSync(out)).toBe(false);
    expect(existsSync(slackPath)).toBe(false);
  });

  it('allowWords exempts a product name from the identifier rule only — never a PR number, time or code', () => {
    expect(build(note({ affects: 'GitHub 화면은 그대로입니다.' })).run.status).toBe(1);
    expect(build(note({ affects: 'GitHub 화면은 그대로입니다.', allowWords: ['GitHub'] })).run.status).toBe(0);
    expect(build(note({ affects: 'iPhone 앱은 그대로입니다.' })).run.status).toBe(1);
    expect(build(note({ affects: 'iPhone 앱은 그대로입니다.', allowWords: ['iPhone'] })).run.status).toBe(0);
    // a listed word that another rule refuses is still refused by that rule
    const utc = build(note({ affects: 'UTC 기준 오전부터 영향이 있습니다.', allowWords: ['UTC'] }));
    expect(utc.run.status).toBe(1);
    expect(utc.run.stderr).toMatch(/affects: utc-time at character 1 — /);
    const code = build(
      note({ after: 'InvalidTokenException이 더 나지 않습니다.', allowWords: ['InvalidTokenException'] }),
    );
    expect(code.run.status).toBe(1);
    expect(code.run.stderr).toMatch(/after: error-code at character 1 — /);
    expect(code.run.stderr).not.toMatch(/after: identifier/);
    // an entry that is not a word never reaches the token check: the allowWords schema refuses it first
    const notWord = build(note({ affects: 'GitHub #12 화면은 그대로입니다.', allowWords: ['GitHub', '#12'] }));
    expect(notWord.run.status).toBe(1);
    expect(notWord.run.stderr).toContain('allowWords: ');
  });

  it('plain English that only looks like SQL passes', () => {
    const { run } = build(
      note(
        {
          title: 'A password reset link now works only once',
          before:
            'Anyone could select a link from an old email and use it again on the page where members in Korea sign in.',
          after: 'The used link now stays closed where it is.',
          affects: 'Only people who open a used link see a difference.',
          checks: ['We checked a used link after a reset.'],
          details: [],
        },
        { lang: 'en' },
      ),
    );
    expect(run.status, run.stderr).toBe(0);
  });

  it('ordinary English with update, insert, delete, select, create or drop passes', () => {
    const { run } = build(
      note(
        {
          title: 'A used reset link now shows an expired page',
          before: 'We will update the page so a used link cannot change the password again.',
          after: 'Members can delete the link or insert a card with a new one.',
          affects: 'Anyone who tries to delete from the list or insert into the form sees no change.',
          checks: [
            'We update the set of rules and create a table of old links for the team.',
            'We drop the table of old links next week, and Select a link from the list still opens once.',
            '목록의 update 버튼과 delete 버튼은 그대로입니다.',
          ],
          details: [],
        },
        { lang: 'en' },
      ),
    );
    expect(run.status, run.stderr).toBe(0);
  });

  it('escapes & in the issue address inside the Slack link', () => {
    const { run } = build(note({}, { issue: { key: 'PROJ-1', url: 'https://tracker.example.com/browse?a=1&b=2' } }));
    expect(run.status, run.stderr).toBe(0);
    expect(JSON.parse(run.stdout).header).toContain('<https://tracker.example.com/browse?a=1&amp;b=2|PROJ-1>');
  });

  it('refuses a link whose address carries | (it would cut the Slack link label)', () => {
    expect(build(note({}, { issue: { key: 'PROJ-1', url: 'https://tracker.example.com/x|y' } })).run.status).toBe(1);
  });

  it('a note that cannot be written leaves nothing behind', () => {
    const { run, out, slackPath } = build(note(), join(dir, 'missing-dir', 'note.html'));
    expect(run.status).toBe(1);
    expect(run.stderr).toContain('nothing written');
    expect(existsSync(out) || existsSync(slackPath)).toBe(false);
  });

  it('a failed write keeps an earlier note at the same path and removes only its own temporary files', () => {
    const where = join(dir, 'kept');
    mkdirSync(where);
    const out = join(where, 'note.html');
    mkdirSync(out); // the report cannot be moved over a directory
    writeFileSync(join(where, 'note.slack.json'), 'earlier note');
    const { run } = build(note(), out);
    expect(run.status).toBe(1);
    expect(readFileSync(join(where, 'note.slack.json'), 'utf8')).toBe('earlier note');
    expect(readdirSync(where).sort()).toEqual(['note.html', 'note.slack.json']);
  });

  it('when the texts cannot be placed, the earlier report stays as it was — no new report beside old texts', () => {
    const where = join(dir, 'kept-report');
    mkdirSync(where);
    const out = join(where, 'note.html');
    writeFileSync(out, 'earlier report');
    mkdirSync(join(where, 'note.slack.json')); // the texts cannot be placed
    const { run } = build(note(), out);
    expect(run.status).toBe(1);
    expect(run.stderr).toContain('nothing written');
    expect(readFileSync(out, 'utf8')).toBe('earlier report');
    expect(readdirSync(where).sort()).toEqual(['note.html', 'note.slack.json']);
  });

  it('rebuilding over an earlier note replaces both files and leaves no temporary or backup file', () => {
    const where = join(dir, 'rebuilt');
    mkdirSync(where);
    const out = join(where, 'note.html');
    expect(build(note(), out).run.status).toBe(0);
    expect(build(note({ title: '두 번째 빌드의 제목입니다' }), out).run.status).toBe(0);
    expect(readFileSync(out, 'utf8')).toContain('<h1>두 번째 빌드의 제목입니다</h1>');
    // the Slack texts beside it are the second build's too
    const slack = JSON.parse(readFileSync(join(where, 'note.slack.json'), 'utf8'));
    expect(slack.header.split('\n')[1]).toBe('*두 번째 빌드의 제목입니다*');
    expect(slack.fileComment.startsWith('두 번째 빌드의 제목입니다 · ')).toBe(true);
    expect(JSON.stringify(slack)).not.toContain(note().title as string);
    expect(readdirSync(where).sort()).toEqual(['note.html', 'note.slack.json']);
  });

  it('plain Korean with numbers, money, dates and acronyms passes', () => {
    const { run } = build(
      note({
        affects: '회원 3명, 10만원 이하 주문, 3월 10일 오후 1시 이후 API·QA 화면에만 영향이 있습니다.',
        checks: ['staging에서 재설정 요청 2건을 직접 보내 보고 쓴 링크가 다시 열리지 않는 것을 확인했습니다.'],
      }),
    );
    expect(run.status, run.stderr).toBe(0);
  });
});

describe('security-change-note build.mjs — input contract', { timeout: 30_000 }, () => {
  it.each([
    ['meta.timeZone', { timeZone: undefined }],
    ['meta.timeZone', { timeZone: 'Mars/Olympus' }],
    ['meta.deployedAt', { deployedAt: '2026-03-10 14:20' }],
    ['meta.severity', { severity: 'urgent' }],
    ['meta.env', { env: '' }],
    ['meta.lang', { lang: 'fr' }],
    ['meta.issue.url', { issue: { key: 'PROJ-1', url: 'javascript:alert(1)' } }],
  ])('refuses a bad %s', (field, meta) => {
    const { run } = build(note({}, meta as Record<string, unknown>));
    expect(run.status).toBe(1);
    expect(run.stderr).toContain(field);
  });

  it.each([
    ['meta.lang', 'lang'],
    ['meta.timeZone', 'timeZone'],
  ])('a bad %s is refused by field name only — a value pasted there never reaches the log', (field, key) => {
    // validation runs before masking, so the message must not carry the value
    const pasted = 'paste-7c1e9a0b3d5f-private-value';
    const { run } = build(note({}, { [key]: pasted }));
    expect(run.status).toBe(1);
    expect(run.stderr).toContain(`security-change-note build: ${field}: `);
    expect(run.stderr).not.toContain('7c1e9a0b3d5f');
  });

  it('refuses a missing title / before / after / affects, no checks, too many checks, and a non-http link', () => {
    for (const over of [
      { title: '' },
      { before: undefined },
      { after: '  ' },
      { affects: undefined },
      { checks: [] },
      { checks: ['a', 'b', 'c', 'd', 'e', 'f'] },
      { links: [{ label: 'x', url: 'file:///etc/passwd' }] },
    ]) {
      expect(build(note(over as Partial<Note>)).run.status, JSON.stringify(over)).toBe(1);
    }
  });

  it('refuses a deploy time that is not a real date and time — Date.parse would roll it over to another day', () => {
    for (const deployedAt of [
      '2026-02-30T05:20:00Z',
      '2026-02-29T05:20:00Z',
      '2026-04-31T05:20:00Z',
      '2026-13-01T05:20:00Z',
      '2026-03-10T24:00:00Z',
      '2026-03-10T05:60:00Z',
      '2026-03-10T05:20:60Z',
    ]) {
      const { run } = build(note({}, { deployedAt }));
      expect(run.status, deployedAt).toBe(1);
      expect(run.stderr, deployedAt).toContain('meta.deployedAt: not a real date and time');
    }
    // a leap day is real
    const leap = build(note({}, { deployedAt: '2028-02-29T05:20:00Z' }));
    expect(leap.run.status, leap.run.stderr).toBe(0);
    expect(JSON.parse(leap.run.stdout).header).toContain(' · 2월 29일 (화) 오후 2:20 GMT+9 · ');
  });

  it('refuses a title longer than a first screen can hold', () => {
    expect(build(note({ title: '가'.repeat(81) })).run.status).toBe(1);
  });

  it('refuses unreadable input and a bad --out', () => {
    expect(build('{not json').run.status).toBe(1);
    expect(build(note(), join(dir, 'note.txt')).run.status).toBe(1);
  });
});

describe('security-change-note build.mjs — the reader time is the same on every runtime', { timeout: 30_000 }, () => {
  // Literal expectations, not Intl output: a runtime whose ICU data words the day period or the zone differently
  // (for example "PM" in Korean) must still produce these exact strings.
  it.each([
    ['ko', 'Asia/Seoul', '2026-03-09T15:05:00Z', '3월 10일 (화) 오전 12:05 GMT+9'],
    ['ko', 'Asia/Seoul', '2026-03-10T03:05:00Z', '3월 10일 (화) 오후 12:05 GMT+9'],
    ['en', 'Asia/Seoul', '2026-03-09T15:05:00Z', 'Tue, March 10 at 12:05 AM GMT+9'],
    ['en', 'Asia/Seoul', '2026-03-10T03:05:00Z', 'Tue, March 10 at 12:05 PM GMT+9'],
    ['en', 'Asia/Seoul', '2026-03-10T14:20:00+09:00', 'Tue, March 10 at 2:20 PM GMT+9'],
    ['ko', 'Asia/Kolkata', '2026-03-10T05:20:00Z', '3월 10일 (화) 오전 10:50 GMT+5:30'],
    ['en', 'Asia/Kolkata', '2026-03-10T05:20:00Z', 'Tue, March 10 at 10:50 AM GMT+5:30'],
    ['ko', 'America/New_York', '2026-03-10T03:20:00Z', '3월 9일 (월) 오후 11:20 GMT-4'],
    ['en', 'America/New_York', '2026-03-10T03:20:00Z', 'Mon, March 9 at 11:20 PM GMT-4'],
    ['en', 'UTC', '2026-03-10T05:20:00Z', 'Tue, March 10 at 5:20 AM GMT'],
  ])('%s · %s · %s → %s', (lang, timeZone, deployedAt, time) => {
    const { run, out } = build(note({}, { lang, timeZone, deployedAt }));
    expect(run.status, run.stderr).toBe(0);
    expect((JSON.parse(run.stdout).header as string).split('\n')[0]).toContain(`* · ${time} · `);
    expect(firstScreen(readFileSync(out, 'utf8'))).toContain(` · ${time} · `);
  });
});
