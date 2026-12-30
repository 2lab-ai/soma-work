// @vitest-environment happy-dom
/**
 * A one-question form's own answer is the words in its box: they stay on screen until they are sent, a refused send
 * keeps them, and 제출 sends what the box shows (trimmed, as the element trims every own answer).
 *
 * The bug (2026-12-21): with one question, <ui-choice-form> shows a confirmed own answer nowhere (no answer chip) and
 * empties its box on Confirm. A refused 제출 left an error over an empty box: the typed words were gone. The page now
 * keeps the box's words (mcOnInput · mcKeepOwnWords) and sends them (mcOnSubmit); 제출 is still required, one question
 * too (#1073 — an irreversible question is never answered by one press).
 *
 * Runs the page code as served (renderDashboardPage(), and that page as an English viewer gets it) — the form's
 * draw, its input / change / submit listeners and the send with its refusal handling — against the installed
 * library's own element; only fetch is stubbed. The English run is the reported case end to end: a typed answer
 * from an English page POSTs the 직접입력 id (it went out as 'Custom input' and the server refused it).
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { registerPageCatalog, translatePage } from '@soma/common/i18n-page';
import { beforeAll, describe, expect, it } from 'vitest';
import { renderDashboardPage } from '../dashboard';

const CATALOG_FILE = join(__dirname, '..', '..', '..', 'packages', 'common', 'src', 'i18n-catalog', 'en-page.json');
registerPageCatalog(JSON.parse(readFileSync(CATALOG_FILE, 'utf8')));
const KO_PAGE = renderDashboardPage();
const EN_PAGE = translatePage(KO_PAGE, 'en');

function pageFn(page: string, name: string): string {
  for (const head of [`\nfunction ${name}(`, `\nasync function ${name}(`]) {
    const at = page.indexOf(head);
    if (at >= 0) return page.slice(at + 1, page.indexOf('\n}\n', at) + 2);
  }
  throw new Error(`client function ${name} not found`);
}
function pageVar(page: string, name: string): string {
  const m = new RegExp(`^var ${name} = .*?;`, 'm').exec(page);
  if (!m) throw new Error(`client var ${name} not found`);
  return m[0];
}

type Question = {
  id: string;
  question: string;
  choices: Array<{ id: string; label: string }>;
  recommendedChoiceId?: string;
  reversible?: boolean;
};
type Session = {
  key: string;
  pendingQuestion: { type: 'user_choices'; title: string; questions: Question[]; askRef?: string };
};
type Post = { url: string; body: unknown };

const sessions: Record<string, Session> = {};
const posts: Post[] = [];
/** The status of each next POST (an answer route's reply); 200 once the list is empty. */
const replies: number[] = [];
/** The reply to a POST waits for this. */
let answered = Promise.resolve();

const FNS = [
  'renderMultiChoicePanel',
  'mcKeepOwnWords',
  'mcOnInput',
  'mcOnChange',
  'mcOnSubmit',
  'mcAnswersIn',
  'mcSelectionsOf',
  'mcFormId',
  'mcStateOf',
  'mcEvict',
  'mcFormData',
  'mcFormEl',
  'mcSettle',
  'mcSend',
  'mcPost',
  'submitMultiChoice',
  'submitAllRecommended',
  'decisionLines',
  'stripRecommendedMarker',
  'resolveRecommendedId',
];
type PageCode = {
  renderMultiChoicePanel(s: Session): void;
  mcOnInput(e: unknown): void;
  mcEvict(): void;
  mcOnChange(e: unknown): void;
  mcOnSubmit(e: unknown): void;
  mcStateOf(s: Session, q: Session['pendingQuestion']): { answers: Record<string, unknown>; box?: string };
};
/** The form's page code cut out of one served page, wired to the test's sessions and stubbed fetch. */
const pageCode = (served: string): PageCode =>
  new Function(
    'STRINGS',
    'acQuestionLock',
    'refreshCard',
    '_sessionCache',
    'dashToast',
    '_csrfToken',
    'refreshCsrfToken',
    'fetch',
    `${['_mcState', 'MC_CUSTOM_ID', 'MC_OWN_EMPTY'].map((v) => pageVar(served, v)).join('\n')}\n${FNS.map((f) => pageFn(served, f)).join('\n')}\nreturn { ${FNS.join(', ')} };`,
  )(
    { mcCustomPlaceholder: '직접 입력…', mcLoadFailed: 'x' },
    () => '',
    () => {},
    sessions,
    () => {},
    'csrf',
    async () => {},
    async (url: string, init: { body?: string }) => {
      posts.push({ url, body: init.body === undefined ? undefined : JSON.parse(init.body) });
      const status = replies.shift() ?? 200;
      await answered;
      return {
        ok: status < 400,
        status,
        json: async () => (status < 400 ? { ok: true } : { error: 'Invalid choice ID' }),
      };
    },
  ) as PageCode;
const KO = pageCode(KO_PAGE);
const EN = pageCode(EN_PAGE);
/** The page the panel runs now: the document's listeners go to its code. */
let page: PageCode = KO;

const NEXT: Question = {
  id: 'goal-stall-next',
  question: 'Goal을 끝내기 위한 다음 지시',
  choices: [
    { id: '1', label: 'v1→v2 마이그레이션 구현' },
    { id: '2', label: '수락 로그 90일 보관' },
  ],
  recommendedChoiceId: '1',
};
const ROLLBACK: Question = {
  id: 'goal-stall-rollback',
  question: '처음 실패한 지점으로 문맥 되돌리기',
  choices: [
    { id: 'yes', label: '예' },
    { id: 'no', label: '아니오' },
  ],
  recommendedChoiceId: 'yes',
};
const DROP: Question = {
  id: 'drop',
  question: 'prod 테이블을 지울까요?',
  choices: [
    { id: 'drop', label: '지운다' },
    { id: 'keep', label: '둔다' },
  ],
  reversible: false,
};
const session = (key: string, questions: Question[]): Session => {
  const s: Session = { key, pendingQuestion: { type: 'user_choices', title: 'Goal 멈춤', questions } };
  sessions[key] = s;
  return s;
};

// The element renders in a microtask after its data is set; the stubbed send settles in a few more.
const settle = () => new Promise((r) => setTimeout(r, 30));

// The DOM happy-dom provides, typed only as far as this test reads it (the project's tsconfig has no DOM lib).
interface El {
  id: string;
  value: string;
  textContent: string | null;
  firstElementChild: El | null;
  shadowRoot: { querySelector(sel: string): El | null } | null;
  getAttribute(name: string): string | null;
  querySelector(sel: string): El | null;
  appendChild(node: El): El;
  dispatchEvent(e: unknown): boolean;
  click(): void;
}
const dom = globalThis as unknown as {
  document: {
    createElement(tag: string): El;
    body: El;
    activeElement: unknown;
    addEventListener(type: string, fn: (e: unknown) => void): void;
  };
  customElements: { whenDefined(name: string): Promise<unknown> };
  Event: new (type: string, init?: { bubbles?: boolean; composed?: boolean }) => unknown;
};

let container: El;
beforeAll(async () => {
  // @ts-expect-error TS2307 — the package's "exports" subpath resolves under node16 / bundler resolution; this
  // tsconfig is "node" (vitest resolves it).
  await import('@2lab.ai/ui/choice-form');
  await dom.customElements.whenDefined('ui-choice-form');
  // The panel's 입력 필요 box the form is drawn in, and the page's document-level listeners.
  container = dom.document.createElement('div');
  container.id = 'panel-question';
  dom.document.body.appendChild(container);
  dom.document.addEventListener('input', (e) => page.mcOnInput(e));
  dom.document.addEventListener('ui-change', (e) => page.mcOnChange(e));
  dom.document.addEventListener('ui-submit', (e) => page.mcOnSubmit(e));
});

/** The panel shows session s's form, as renderPanelQuestion draws it. */
async function open(s: Session) {
  posts.length = 0;
  page.renderMultiChoicePanel(s);
  await settle();
  const $ = (sel: string) => (container.firstElementChild as El).shadowRoot?.querySelector(sel) ?? null;
  const box = (qid: string) => $(`.cf-input[data-q="${qid}"]`);
  const type = async (qid: string, text: string) => {
    const input = box(qid);
    if (!input) throw new Error(`no own-answer box for ${qid}`);
    input.value = text;
    // A keystroke's input event is composed: it reaches the page's document listener.
    input.dispatchEvent(new dom.Event('input', { bubbles: true, composed: true }));
    await settle();
  };
  const press = async (sel: string) => {
    const b = $(sel);
    if (!b) throw new Error(`no ${sel}`);
    b.click();
    await settle();
  };
  return { $, box, type, press };
}

const WORDS = '마이그레이션부터 하고 결과 남겨';
const own = (qid: string, words: string) => ({ selections: { [qid]: { choiceId: '직접입력', label: words } } });

describe('a one-question form’s own answer is the words in its box (real <ui-choice-form>, page code as served)', () => {
  it('Confirm keeps the words in the box and sends nothing; 제출 sends them', async () => {
    const f = await open(session('k1', [NEXT]));
    await f.type('goal-stall-next', WORDS);
    await f.press('.cf-confirm');
    expect(posts).toEqual([]);
    expect(f.box('goal-stall-next')?.value).toBe(WORDS);
    await f.press('.cf-submit');
    expect(posts.map((p) => p.body)).toEqual([own('goal-stall-next', WORDS)]);
  });

  it('a refused 제출 (422) shows the error over the words still in the box; 제출 again sends the same words', async () => {
    const f = await open(session('k2', [NEXT]));
    await f.type('goal-stall-next', WORDS);
    await f.press('.cf-confirm');
    replies.push(422);
    await f.press('.cf-submit');
    expect(f.$('.cf-error')?.textContent).toContain('Invalid choice ID');
    expect(f.box('goal-stall-next')?.value).toBe(WORDS);
    await f.press('.cf-submit');
    expect(posts.map((p) => p.body)).toEqual([own('goal-stall-next', WORDS), own('goal-stall-next', WORDS)]);
    expect(posts.every((p) => p.url.endsWith('/answer-multi-choice'))).toBe(true);
  });

  it('drawn again after another session was shown, the form shows the words in the box', async () => {
    const s = session('k3', [NEXT]);
    let f = await open(s);
    await f.type('goal-stall-next', WORDS);
    await f.press('.cf-confirm');
    f = await open(session('k3-other', [NEXT]));
    expect(f.box('goal-stall-next')?.value).toBe('');
    f = await open(s);
    expect(f.box('goal-stall-next')?.value).toBe(WORDS);
    await f.press('.cf-submit');
    expect(posts.map((p) => p.body)).toEqual([own('goal-stall-next', WORDS)]);
  });

  it('words edited after Confirm are what 제출 sends — never the earlier confirmed ones', async () => {
    const f = await open(session('k4', [NEXT]));
    await f.type('goal-stall-next', WORDS);
    await f.press('.cf-confirm');
    replies.push(422);
    await f.press('.cf-submit');
    await f.type('goal-stall-next', '고친 지시');
    await f.press('.cf-submit');
    expect(posts.map((p) => p.body)).toEqual([own('goal-stall-next', WORDS), own('goal-stall-next', '고친 지시')]);
  });

  it('a box the person emptied sends nothing, says why, and stays empty when the form is drawn again', async () => {
    const s = session('k5', [NEXT]);
    let f = await open(s);
    await f.type('goal-stall-next', WORDS);
    await f.press('.cf-confirm');
    await f.type('goal-stall-next', '');
    await f.press('.cf-submit');
    expect(posts).toEqual([]);
    expect(f.$('.cf-error')?.textContent).toContain('직접 입력이 비어 있어요');
    f = await open(session('k5-other', [NEXT]));
    f = await open(s);
    expect(f.box('goal-stall-next')?.value).toBe('');
  });

  it('a pick does not send; 제출 does (never one press, #1073)', async () => {
    const f = await open(session('k6', [DROP]));
    await f.press('.cf-choice[data-choice="drop"]');
    expect(posts).toEqual([]);
    await f.press('.cf-submit');
    expect(posts.map((p) => p.body)).toEqual([{ selections: { drop: { choiceId: 'drop', label: '지운다' } } }]);
  });

  it('several questions: a refused 제출 keeps the typed words as that question’s answer (its chip)', async () => {
    const f = await open(session('k7', [NEXT, ROLLBACK]));
    await f.type('goal-stall-next', '내가 직접 친 지시');
    await f.press('.cf-confirm');
    await f.press('.cf-choice[data-choice="yes"]');
    replies.push(422);
    await f.press('.cf-submit');
    expect(f.$('.cf-error')?.textContent).toContain('Invalid choice ID');
    expect(f.$('.cf-chip-label')?.textContent).toContain('내가 직접 친 지시');
    await f.press('.cf-submit');
    expect(posts).toHaveLength(2);
    expect(posts[1].body).toEqual({
      selections: {
        'goal-stall-next': { choiceId: '직접입력', label: '내가 직접 친 지시' },
        'goal-stall-rollback': { choiceId: 'yes', label: '예' },
      },
    });
  });

  describe('asked again in the same words, on a page that had no board in between', () => {
    const TWO = [NEXT, ROLLBACK];
    /** A form on the page, and what the socket brings next: `closed` while the panel shows no question. */
    async function asked(key: string, questions: Question[]) {
      const s = session(key, questions);
      s.pendingQuestion.askRef = 'ask-1';
      const f = await open(s);
      const element = () => container.firstElementChild;
      const next = async (askRef: string, closed = false) => {
        s.pendingQuestion = { ...s.pendingQuestion, askRef };
        if (!closed) page.renderMultiChoicePanel(s);
        page.mcEvict();
        await settle();
      };
      const write = async (words: string, choice: string) => {
        await f.type('goal-stall-next', words);
        await f.press('.cf-confirm');
        if (questions.length > 1) await f.press(`.cf-choice[data-choice="${choice}"]`);
      };
      /** Nothing of an earlier answer is on it, and it can be answered. */
      const isNew = async () => {
        expect(f.$('.cf-error')?.textContent ?? '').toBe('');
        expect(f.box('goal-stall-next')?.value).toBe('');
        expect(f.$('.cf-chip-label')).toBeNull();
        const sent = posts.length;
        await write('to the new one', 'no');
        await f.press('.cf-submit');
        expect(posts).toHaveLength(sent + 1);
        expect(posts[sent].body).toMatchObject(own('goal-stall-next', 'to the new one'));
      };
      return { ...f, element, next, write, isNew };
    }

    it.each([
      ['one question', [NEXT], false],
      ['several', TWO, false],
      ['several, while the panel was closed', TWO, true],
    ])('%s: once answered, the next is an empty form', async (_name, questions, closed) => {
      const f = await asked(`taken-${questions.length}-${closed}`, questions);
      await f.write('to the first', 'yes');
      await f.press('.cf-submit');
      const first = f.element();
      await f.next('ask-1');
      expect(f.$('.cf-submit')).toBeNull();
      expect(f.element()).toBe(first);
      await f.next('ask-2', closed);
      if (closed) await f.next('ask-2');
      // Another element: a control that has the focus in the first is not one of the second.
      expect(f.element()).not.toBe(first);
      await f.isNew();
    });

    it.each([
      ['on its way still', undefined],
      ['refused', 409],
    ])('the answer to the one before is %s: the next can be answered', async (_name, status) => {
      const f = await asked(`pending-${status}`, TWO);
      await f.write('to the first', 'yes');
      let release = () => {};
      if (status) replies.push(status);
      else answered = new Promise<void>((resolve) => (release = resolve));
      await f.press('.cf-submit');
      answered = Promise.resolve();
      await f.next('ask-2');
      release();
      await settle();
      await f.isNew();
    });

    it('a pick does not become the choice that has its number now', async () => {
      const f = await asked('renumbered', TWO);
      await f.press('.cf-choice[data-choice="2"]');
      await f.next('ask-2');
      expect(f.$('.cf-chip-label')).toBeNull();
      await f.press('.cf-submit');
      expect(posts).toEqual([]);
    });
  });

  it('words being typed are never overwritten by a redraw', async () => {
    const s = session('k8', [NEXT]);
    const f = await open(s);
    await f.type('goal-stall-next', WORDS);
    await f.press('.cf-confirm');
    await f.type('goal-stall-next', '고쳐 쓰는 중');
    // A real redraw of the same form: new data (a description) — the element draws again with it.
    (s.pendingQuestion as Session['pendingQuestion'] & { description?: string }).description = '새로 그린 설명';
    page.renderMultiChoicePanel(s);
    await settle();
    expect(f.$('.cf-desc')?.textContent).toContain('새로 그린 설명');
    expect(f.box('goal-stall-next')?.value).toBe('고쳐 쓰는 중');
    await f.press('.cf-submit');
    expect(posts.map((p) => p.body)).toEqual([own('goal-stall-next', '고쳐 쓰는 중')]);
  });

  it('an own answer the form was seeded with (no typing seen on this page) is put in the box and is what 제출 sends', async () => {
    const s = session('k9', [NEXT]);
    page.mcStateOf(s, s.pendingQuestion).answers = { 'goal-stall-next': { custom: WORDS } };
    const f = await open(s);
    expect(f.box('goal-stall-next')?.value).toBe(WORDS);
    expect(page.mcStateOf(s, s.pendingQuestion).box).toBe(WORDS);
    await f.press('.cf-submit');
    expect(posts.map((p) => p.body)).toEqual([own('goal-stall-next', WORDS)]);
  });
});

describe('the reported case on the English page as served (real <ui-choice-form>)', () => {
  it('a typed answer POSTs the 직접입력 id with the words — not the translated "Custom input"', async () => {
    page = EN;
    try {
      const f = await open(session('en1', [NEXT]));
      await f.type('goal-stall-next', WORDS);
      await f.press('.cf-confirm');
      expect(f.box('goal-stall-next')?.value).toBe(WORDS);
      replies.push(422);
      await f.press('.cf-submit');
      expect(f.$('.cf-error')?.textContent).toContain('Invalid choice ID');
      expect(f.box('goal-stall-next')?.value).toBe(WORDS);
      await f.press('.cf-submit');
      expect(posts.map((p) => p.body)).toEqual([own('goal-stall-next', WORDS), own('goal-stall-next', WORDS)]);
    } finally {
      page = KO;
    }
  });

  it('an emptied box sends nothing and says why in English', async () => {
    page = EN;
    try {
      const f = await open(session('en2', [NEXT]));
      await f.type('goal-stall-next', WORDS);
      await f.press('.cf-confirm');
      await f.type('goal-stall-next', '');
      await f.press('.cf-submit');
      expect(posts).toEqual([]);
      expect(f.$('.cf-error')?.textContent).toContain('Your own answer is empty');
    } finally {
      page = KO;
    }
  });
});

describe('the quick answers on a card', () => {
  const board = new Function(
    '_acState',
    'acQuestionLock',
    `${['esc', 'escAttr', 'acQuestionId', 'decisionLines', 'stripRecommendedMarker', 'resolveRecommendedId', 'quickChoiceHtml', 'domKeyOf', 'domMorph', 'domKeyLater', 'domMorphChildren', 'morphInnerHtml'].map((f) => pageFn(KO_PAGE, f)).join('\n')}\nreturn { quickChoiceHtml, morphInnerHtml };`,
  )({}, () => '') as { quickChoiceHtml(s: object, q: object): string; morphInnerHtml(el: El, html: string): void };

  it('a button that has the focus does not become the button of the next question', () => {
    const face = dom.document.createElement('div');
    dom.document.body.appendChild(face);
    const draw = (askRef: string, yes: string) => {
      const choices = [
        { id: '1', label: yes },
        { id: '2', label: 'No' },
      ];
      const html = board.quickChoiceHtml({ key: 'k' }, { type: 'user_choice', question: 'Go on?', choices, askRef });
      board.morphInnerHtml(face, `<p>Title</p>${html}`);
      return face.querySelector('[data-quick-choice="1"]') as El & { focus(): void; isConnected: boolean };
    };
    const first = draw('ask-1', 'Yes');
    first.focus();
    // Drawn again, it stays the same button, with the focus.
    expect(draw('ask-1', 'Yes')).toBe(first);
    expect(dom.document.activeElement).toBe(first);
    const second = draw('ask-2', 'Deploy');
    expect(second).not.toBe(first);
    expect(first.isConnected).toBe(false);
    expect(dom.document.activeElement).not.toBe(second);
  });
});
