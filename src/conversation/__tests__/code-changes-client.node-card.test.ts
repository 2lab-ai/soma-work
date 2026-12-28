/**
 * RN-7 (#1538, V7.1) — the 변경점 tab of a node card is the same tab a main card has: the node's checkouts read into the
 * same document. What it adds: an offline node is said ("노드 오프라인" — the last read shown under it, never "no changes
 * yet"), and for the card's owner and admins (`node.files`) a checkout file's layer offers its content as it is on the
 * node (`changes/node-file`), shown escaped. Executed from the shipped client code.
 */
import { describe, expect, it } from 'vitest';
import { CODE_CHANGES_JS } from '../code-changes-client';

type Api = {
  chgLoad: (cid: string, ask: '' | 'start' | 'force') => Promise<void>;
  chgPaint: () => void;
  chgSourceHtml: (s: Record<string, unknown>) => string;
  chgNodeFile: (p: string) => Promise<void>;
  state: () => Record<string, any>;
  setState: (s: Record<string, any>) => void;
};

type El = { innerHTML: string; _chgHtml?: string };

function load(els: Record<string, El>, fetch: (url: string) => Promise<unknown>): Api {
  const document = { getElementById: (id: string) => els[id] ?? null };
  const fn = new Function(
    'document',
    'fetch',
    `${CODE_CHANGES_JS}
    return { chgLoad, chgPaint, chgSourceHtml, chgNodeFile, state: function() { return _chg; }, setState: function(s) { _chg = s; } };`,
  );
  return fn(document, fetch) as Api;
}

const answer = (status: number, body: unknown) =>
  Promise.resolve({ status, ok: status >= 200 && status < 300, json: async () => body });

const DOC = {
  version: 1,
  conversationId: 'c1',
  owner: { id: 'U1', name: 'o' },
  updatedAt: 9,
  checkouts: [
    {
      id: '0123456789',
      repo: 'acme/web',
      dir: 'repo',
      uncommitted: {
        files: [{ path: 'src/a.ts', status: 'modified', additions: 1, deletions: 1 }],
        additions: 1,
        deletions: 1,
      },
      committed: { files: [], additions: 0, deletions: 0, commits: [] },
    },
  ],
  prs: [],
  counted: { commits: [] },
};

describe('변경점 tab — a node card (RN-7)', () => {
  it('paints the node card’s document as any card’s', async () => {
    const tab: El = { innerHTML: '' };
    const api = load({ 'panel-changes': tab }, () => answer(200, { doc: DOC, live: true, node: { files: true } }));
    api.setState({ ...api.state(), cid: 'c1', doc: null, state: 'loading' });
    await api.chgLoad('c1', 'start');
    expect(tab.innerHTML).toContain('src');
    expect(tab.innerHTML).not.toContain('노드 카드에서는 아직 지원 안 함');
    expect(tab.innerHTML).not.toContain('노드 오프라인');
  });

  it('an offline node: "노드 오프라인" over the last read; with no read yet, said instead of "no changes yet"', async () => {
    const tab: El = { innerHTML: '' };
    const offline = { files: true, offline: true, note: '노드 오프라인' };
    const api = load({ 'panel-changes': tab }, () => answer(200, { doc: DOC, live: false, node: offline }));
    api.setState({ ...api.state(), cid: 'c1', doc: null, state: 'loading' });
    await api.chgLoad('c1', 'start');
    expect(tab.innerHTML).toContain('노드 오프라인');
    expect(tab.innerHTML).toContain('src');
    const empty: El = { innerHTML: '' };
    const none = load({ 'panel-changes': empty }, () => answer(200, { doc: null, live: false, node: offline }));
    none.setState({ ...none.state(), cid: 'c1', doc: null, state: 'loading' });
    await none.chgLoad('c1', 'start');
    expect(empty.innerHTML).toContain('노드 오프라인');
    expect(empty.innerHTML).not.toContain('아직 변경 기록이 없습니다');
  });

  it('a checkout layer offers the node file to the owner and admins only; a PR layer never', () => {
    const api = load({}, () => answer(200, {}));
    const file = { path: 'src/a.ts', status: 'modified', additions: 1, deletions: 1, patch: '@@ -1 +1 @@\n-a\n+b\n' };
    api.setState({ ...api.state(), node: { files: true } });
    expect(api.chgSourceHtml({ layer: 'uncommitted', label: 'repo', file })).toContain(
      'data-chg-nodefile="repo/src/a.ts"',
    );
    expect(api.chgSourceHtml({ layer: 'committed', label: '.', file })).toContain('data-chg-nodefile="src/a.ts"');
    expect(api.chgSourceHtml({ layer: 'pr', label: '#7', prNumber: 7, file })).not.toContain('data-chg-nodefile');
    api.setState({ ...api.state(), node: { files: false } });
    expect(api.chgSourceHtml({ layer: 'uncommitted', label: 'repo', file })).not.toContain('data-chg-nodefile');
    api.setState({ ...api.state(), node: null });
    expect(api.chgSourceHtml({ layer: 'uncommitted', label: 'repo', file })).not.toContain('data-chg-nodefile');
  });

  it('the node file is fetched for that path and shown escaped; offline and refusals are said', async () => {
    const main: El = { innerHTML: '<div>diff</div>' };
    const urls: string[] = [];
    let reply = answer(200, { path: 'repo/src/a.ts', size: 9, text: '<b>x</b>\n' });
    const api = load({ 'chg-v-node': main }, (url) => {
      urls.push(url);
      return reply;
    });
    api.setState({ ...api.state(), cid: 'c1', node: { files: true } });
    await api.chgNodeFile('repo/src/a.ts');
    expect(urls).toEqual(['/api/dashboard/session/c1/changes/node-file?path=repo%2Fsrc%2Fa.ts']);
    expect(main.innerHTML).toContain('&lt;b&gt;x&lt;/b&gt;');
    reply = answer(503, { error: '노드 오프라인', code: 'node_offline' });
    await api.chgNodeFile('repo/src/a.ts');
    expect(main.innerHTML).toContain('노드 오프라인');
    reply = answer(422, { error: 'not a regular file', code: 'node_read_refused' });
    await api.chgNodeFile('repo');
    expect(main.innerHTML).toContain('not a regular file');
  });
  it('review R1 of #1611 (F6): an answer for a file the reader has left never paints over the file now chosen', async () => {
    const main: El = { innerHTML: '' };
    const pending: Record<string, (v: unknown) => void> = {};
    const api = load({ 'chg-v-node': main }, (url) => new Promise((resolve) => (pending[url] = resolve)));
    api.setState({ ...api.state(), cid: 'c1', node: { files: true } });
    const urlOf = (p: string) => `/api/dashboard/session/c1/changes/node-file?path=${encodeURIComponent(p)}`;
    const first = api.chgNodeFile('repo/a.txt');
    const second = api.chgNodeFile('repo/b.txt');
    pending[urlOf('repo/b.txt')]({
      status: 200,
      ok: true,
      json: async () => ({ path: 'repo/b.txt', size: 2, text: 'BBB' }),
    });
    await second;
    expect(main.innerHTML).toContain('BBB');
    pending[urlOf('repo/a.txt')]({
      status: 200,
      ok: true,
      json: async () => ({ path: 'repo/a.txt', size: 2, text: 'AAA' }),
    });
    await first;
    expect(main.innerHTML).toContain('BBB');
    expect(main.innerHTML).not.toContain('AAA');
  });
});
