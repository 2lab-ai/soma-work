/**
 * The project pages as they are sent (.prd/49): a static shell whose script reads everything about the person, the app
 * bar and the head as on the other pages, and the rules of the client source.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { PROJECT_CHAT_JS } from '../projects-chat-client';
import { PROJECTS_COMMON_JS, PROJECTS_LIST_JS } from '../projects-client';
import { PROJECT_CRONS_JS } from '../projects-crons-client';
import { PROJECT_MEMORY_JS } from '../projects-memory-client';
import { renderNoProjectPage, renderProjectPage, renderProjectsPage } from '../projects-page';
import { PROJECT_PEOPLE_JS } from '../projects-people-client';
import { PROJECT_SHEET_JS } from '../projects-sheet-client';
import { PROJECT_TASKS_JS } from '../projects-tasks-client';
import { PROJECT_USAGE_JS } from '../projects-usage-client';
import { UI_LIB_VERSION, uiLibDistDir } from '../ui-lib';

const PAGES = { list: renderProjectsPage, project: renderProjectPage, none: renderNoProjectPage };
const CLIENTS = {
  PROJECTS_COMMON_JS,
  PROJECTS_LIST_JS,
  PROJECT_MEMORY_JS,
  PROJECT_PEOPLE_JS,
  PROJECT_CRONS_JS,
  PROJECT_USAGE_JS,
  PROJECT_SHEET_JS,
  PROJECT_CHAT_JS,
  PROJECT_TASKS_JS,
};
const FILES = [
  'projects-page.ts',
  'projects-client.ts',
  'projects-tasks-client.ts',
  'projects-memory-client.ts',
  'projects-people-client.ts',
  'projects-crons-client.ts',
  'projects-usage-client.ts',
  'projects-sheet-client.ts',
  'projects-chat-client.ts',
];
const src = (file: string) => readFileSync(join(__dirname, '..', file), 'utf8');
const scriptOf = (html: string) => /<script>([\s\S]*?)<\/script>/.exec(html)?.[1] ?? '';
const bodyOf = (html: string) => html.slice(html.indexOf('\n<body>\n'), html.indexOf('\n<script>'));

describe('the shell', () => {
  it.each(
    Object.entries(PAGES),
  )('%s: takes nothing and says nothing about the person or the project', (_name, render) => {
    expect(render.length).toBe(0);
    expect(render()).toBe(render());
    // What is per project is empty until the script has read it.
    for (const id of [
      'pp-name',
      'pp-goal',
      'ch-posts',
      'pl-live',
      'pp-rail-live',
      'mm-decision',
      'mm-fact',
      'in-text',
    ]) {
      const at = bodyOf(render()).match(new RegExp(`id="${id}"[^>]*>([^<]*)<`));
      if (at) expect(at[1], id).toBe('');
    }
  });

  it.each(Object.entries(PAGES))('%s: the script parses, and every element it loads is there', (_name, render) => {
    const html = render();
    expect(() => new Function(scriptOf(html))).not.toThrow();
    const modules = [...html.matchAll(/<script type="module" src="\/dashboard\/ui\/([\w-]+\.js)\?v=([^"]+)"/g)];
    expect(modules.length).toBeGreaterThan(0);
    for (const [, file, version] of modules) {
      expect(version).toBe(UI_LIB_VERSION);
      expect(existsSync(join(uiLibDistDir() as string, file)), file).toBe(true);
    }
    expect(html).toContain('<ui-app-bar id="app-bar" lang="ko"></ui-app-bar>');
    expect(html).toContain('<script data-fouc>');
    expect(html).toContain('<script data-sound>');
    // Every icon was drawn.
    expect(bodyOf(html)).not.toMatch(/data-ui-icon|data-pj-pin/);
  });

  it('every id is there once, and every label and aria reference points at one', () => {
    for (const render of Object.values(PAGES)) {
      const body = bodyOf(render());
      const ids = [...body.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);
      expect(ids.filter((id, i) => ids.indexOf(id) !== i)).toEqual([]);
      const refs = [...body.matchAll(/\s(?:for|aria-labelledby|aria-describedby|aria-controls)="([^"]+)"/g)];
      for (const [, id] of refs) expect(ids, id).toContain(id);
    }
  });

  it('the bar marks 프로젝트 as the current link, after the links every page has', () => {
    const bar: { data?: { nav: Array<{ id: string; href: string; current?: boolean }> } } = {};
    const js = scriptOf(renderProjectsPage());
    const paint = new Function(
      'document',
      'somaThemeNow',
      'SOMA_DESIGNS',
      `${js.slice(0, js.indexOf('\nvar _csrfToken'))}\nreturn paintAppBar;`,
    )({ getElementById: () => bar }, () => ({}), []) as () => void;
    paint();
    expect(bar.data?.nav.map((link) => link.id)).toEqual([
      'dashboard',
      'conversations',
      'settings',
      'memory',
      'projects',
    ]);
    expect(bar.data?.nav.filter((link) => link.current)).toEqual([
      expect.objectContaining({ id: 'projects', href: '/dashboard/projects' }),
    ]);
  });

  it('the project page: the chat, then beside it the tabs, the five groups in order and what the tasks always read', () => {
    const body = bodyOf(renderProjectPage());
    const at = (text: string) => {
      const i = body.indexOf(text);
      expect(i, text).toBeGreaterThan(-1);
      return i;
    };
    const inOrder = (...texts: string[]) => {
      const all = texts.map(at);
      expect(all).toEqual([...all].sort((a, b) => a - b));
    };
    inOrder(
      'id="ch-posts"',
      'id="ch-composer"',
      'id="pp-tabs"',
      '>채팅</button>',
      '>작업 <',
      '>컨텍스트 <',
      '>크론잡 <',
      '>사용량</button>',
      '>공개와 허락</button>',
      'id="pp-side"',
      '내 답이 필요함',
      '검토할 것',
      '진행 중',
      '쉬는 중',
      '끝난 작업',
      'id="pp-context"',
    );
    // Nothing on the page chooses the task that hears what is written (.prd/50 O1).
    expect(body).not.toContain('보낼 곳');
    inOrder('확인할 제안', '>지침</h2>', '>메모리</h2>', 'id="mm-decision"', 'id="mm-fact"', '지운 항목');
    at('결정은 모든 작업이 전문을 읽고, 사실은 제목만 읽고 필요할 때 엽니다.');
  });

  it('no project: says why, how to switch projects on, and where to go', () => {
    const body = bodyOf(renderNoProjectPage());
    // The name of the row on the settings page.
    const label = /case 'projects': \{[\s\S]*?\blabel: '([^']+)'/.exec(src('../user-settings-registry.ts'))?.[1];
    expect(label).toMatch(/^프로젝트/);
    expect(body).toContain('프로젝트를 찾을 수 없습니다');
    expect(body).toContain('<code>projects on</code>');
    expect(body).toContain(label);
    expect(bodyOf(renderProjectsPage())).toContain(label);
    // The other reason there is none: the viewer token is no one's sign-in, and its owner may keep it.
    expect(body).toContain(
      'Slack으로 대시보드에 로그인해야 프로젝트를 볼 수 있고, 만든 사람이 공개하지 않은 프로젝트는 보이지 않습니다.',
    );
    expect(body).toContain('href="/dashboard"');
  });
});

describe('the client source', () => {
  it('what the page scrolls to stops under the top bar, not behind it', () => {
    expect(renderProjectPage()).toContain('html { scroll-padding-top: calc(var(--topbar-h) + 12px); }');
  });

  it.each(Object.entries(CLIENTS))('%s ships byte for byte: no backtick, no template hole', (_name, js) => {
    expect(js).not.toContain('`');
    expect(js).not.toContain('${');
  });

  it('writes go through apiWrite, which carries the CSRF token', () => {
    const all = Object.values(CLIENTS).join('\n');
    expect(all.match(/\bfetch\(/g)?.length).toBe(2); // /auth/me and pjFetch
    expect(all.match(/pjFetch\(url, init\(\), waitMs\)/g)?.length).toBe(2);
    expect(PROJECTS_COMMON_JS).toContain("h['X-CSRF-Token'] = _csrfToken");
  });

  it('colours come from the tokens, but for the four of the usage chart, which are tokens of the page’s own', () => {
    for (const file of FILES) {
      const lines = src(file).split('\n');
      const hard = lines.filter(
        (line) => /[:\s]#[0-9a-f]{3,8}\b|rgba?\(/i.test(line) && !/--(scrim|us-input):/.test(line),
      );
      expect(hard, file).toEqual([]);
    }
  });
});
