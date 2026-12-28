/**
 * V4c.3 (#1533, RN-4c, R21 — review R1 of #1553), kept by RN-7 (#1538) for a host with a remote-node switch off (no
 * node reads): the 변경점 tab of a node card says the feature is not there — the server's 409 `node_card_unsupported`
 * sentence (put in the reader's language on the way out), never "아직 변경 기록이 없습니다" (as if nothing changed) or a
 * failed read — exactly as before RN-7. Executed from the shipped client code.
 */
import { describe, expect, it } from 'vitest';
import { CODE_CHANGES_JS } from '../code-changes-client';

type Api = {
  chgLoad: (cid: string, ask: '' | 'start' | 'force') => Promise<void>;
  chgNoteCard: (cid: string, at: number) => void;
  chgPaint: () => void;
  state: () => Record<string, any>;
  setState: (s: Record<string, any>) => void;
};

const NODE_TEXT = '노드 카드에서는 아직 지원 안 함 — 코드 변경 · PR 연결 · 파일 보기 (RN-7)';

function load(el: { innerHTML: string; _chgHtml?: string }, fetch: (url: string) => Promise<unknown>): Api {
  const document = { getElementById: (id: string) => (id === 'panel-changes' ? el : null) };
  const fn = new Function(
    'document',
    'fetch',
    `${CODE_CHANGES_JS}
    return { chgLoad, chgNoteCard, chgPaint, state: function() { return _chg; }, setState: function(s) { _chg = s; } };`,
  );
  return fn(document, fetch) as Api;
}

const answer = (status: number, body: unknown) =>
  Promise.resolve({ status, ok: status >= 200 && status < 300, json: async () => body });

describe('변경점 tab — a node card on a host without node reads (R21, as before RN-7)', () => {
  it('a 409 node_card_unsupported paints the server’s sentence, not "no changes yet" nor a failed read', async () => {
    const el: { innerHTML: string; _chgHtml?: string } = { innerHTML: '' };
    const calls: string[] = [];
    const api = load(el, (url) => {
      calls.push(url);
      return answer(409, { error: NODE_TEXT, code: 'node_card_unsupported' });
    });
    api.setState({ ...api.state(), cid: 'c1', doc: null, state: 'loading' });
    await api.chgLoad('c1', '');
    expect(el.innerHTML).toContain('노드 카드에서는 아직 지원 안 함');
    expect(el.innerHTML).toContain('RN-7');
    expect(el.innerHTML).not.toContain('아직 변경 기록이 없습니다');
    expect(el.innerHTML).not.toContain('변경점을 불러오지 못했어요');
    // A card push does not read again: the answer stays what it is.
    api.chgNoteCard('c1', Date.now());
    expect(calls).toHaveLength(1);
  });

  it('the sentence is escaped, and without one the tab still says the feature is not on node cards yet', () => {
    const el: { innerHTML: string; _chgHtml?: string } = { innerHTML: '' };
    const api = load(el, () => answer(200, {}));
    api.setState({ ...api.state(), cid: 'c1', doc: null, state: 'node', note: '<b>x</b>' });
    api.chgPaint();
    expect(el.innerHTML).toContain('&lt;b&gt;x&lt;/b&gt;');
    api.setState({ ...api.state(), note: '' });
    el._chgHtml = '';
    api.chgPaint();
    expect(el.innerHTML).toContain('노드 카드에서는 아직 지원 안 함');
  });
});
