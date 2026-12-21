// @vitest-environment happy-dom
/**
 * Typed words stay on screen until they are sent, and after a refused send — against the real <ui-choice-form>
 * (@2lab.ai/ui).
 *
 * The bug (2026-12-21): the goal stall form is one question. With one question the element shows a confirmed own
 * answer nowhere (no answer chip) and empties its box on Confirm. Confirm took the words and showed them nowhere;
 * the following 제출 was refused (the English page's wrong own-answer id), and the form showed the error over an empty
 * box. The typed words were gone from the screen.
 *
 * The page now puts the words back in the box (mcKeepOwnWords), as the element's own draft, on Confirm and every time
 * it draws the form. The answer still waits for 제출 — one question too: a question may be irreversible (#1073, never
 * one press).
 *
 *   K1  one question: Confirm keeps the words in the box and sends nothing; 제출 sends them
 *   K2  one question: after the host refuses, the words are still in the box and 제출 sends them again
 *   K3  one question: the form drawn again (another session in the panel, then this one) shows the words in the box
 *   K4  one question: a pick does not send — 제출 does (an irreversible question is never answered by one press)
 *   K5  several questions: a refused 제출 keeps the typed words as that question's answer (its chip)
 *   K6  words being typed are never overwritten by a redraw
 *
 * The page code is the shipped renderMultiChoicePanel / mcOnChange / mcFormData / mcKeepOwnWords (cut out of
 * renderDashboardPage()'s template literal); the element is the installed library's own build.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';

const DASHBOARD_TS = readFileSync(join(__dirname, '..', 'dashboard.ts'), 'utf-8');
const TEMPLATE = DASHBOARD_TS.slice(DASHBOARD_TS.indexOf('function renderDashboardPage('));

function cook(fragment: string): string {
  if (fragment.includes('`') || fragment.includes('${')) throw new Error('fragment is not a plain template slice');
  return new Function(`return \`${fragment}\`;`)() as string;
}
function clientFn(name: string): string {
  const start = TEMPLATE.indexOf(`\nfunction ${name}(`);
  if (start < 0) throw new Error(`client function ${name} not found`);
  return cook(TEMPLATE.slice(start + 1, TEMPLATE.indexOf('\n}\n', start) + 2));
}
function clientVar(name: string): string {
  const m = TEMPLATE.match(new RegExp(`^(var ${name} = .*?;)(?:\\s*//.*)?$`, 'm'));
  if (!m) throw new Error(`client var ${name} not found`);
  return cook(m[1]);
}
function load<T>(fns: string[], vars: string[], inject: Record<string, unknown> = {}): T {
  const names = Object.keys(inject);
  const body = `${vars.map(clientVar).join('\n')}\n${fns.map(clientFn).join('\n')}\nreturn { ${fns.join(', ')} };`;
  return new Function(...names, body)(...names.map((n) => inject[n])) as T;
}

type Question = {
  id: string;
  question: string;
  choices: Array<{ id: string; label: string }>;
  recommendedChoiceId?: string;
  reversible?: boolean;
};
type Session = { key: string; pendingQuestion: { type: 'user_choices'; title: string; questions: Question[] } };
type FormState = { error?: string; sending?: boolean; sent?: boolean };

const sessions: Record<string, Session> = {};
const page = load<{
  renderMultiChoicePanel(s: Session): void;
  mcOnChange(e: unknown): void;
  mcStateOf(s: Session, q: Session['pendingQuestion']): FormState;
}>(
  [
    'renderMultiChoicePanel',
    'mcKeepOwnWords',
    'mcOnChange',
    'mcAnswersIn',
    'mcFormId',
    'mcStateOf',
    'mcFormData',
    'decisionLines',
    'stripRecommendedMarker',
    'resolveRecommendedId',
  ],
  ['_mcState', 'MC_CUSTOM_ID'],
  {
    STRINGS: { mcCustomPlaceholder: '직접 입력…', mcLoadFailed: 'x' },
    acQuestionLock: () => '',
    refreshCard: () => {},
    _sessionCache: sessions,
  },
);

const NEXT: Question = {
  id: 'goal-stall-next',
  question: 'Goal을 끝내기 위한 다음 지시',
  choices: [
    { id: '1', label: 'v1→v2 마이그레이션 구현' },
    { id: '2', label: '수락 로그 90일 보관' },
    { id: '3', label: '대시보드 리소스 트리 연결' },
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
  const s: Session = {
    key,
    pendingQuestion: { type: 'user_choices', title: '🛑 Goal 멈춤 — 다음에 할 일을 골라 주세요', questions },
  };
  sessions[key] = s;
  return s;
};

// The element renders in a microtask after its data is set; give it a turn of the event loop.
const settle = () => new Promise((r) => setTimeout(r, 30));

// The DOM happy-dom provides, typed only as far as this test reads it (the project's tsconfig has no DOM lib).
interface El {
  id: string;
  value: string;
  textContent: string | null;
  innerHTML: string;
  firstElementChild: El | null;
  shadowRoot: { querySelector(sel: string): El | null; querySelectorAll(sel: string): ArrayLike<El> } | null;
  getAttribute(name: string): string | null;
  appendChild(node: El): El;
  addEventListener(type: string, fn: (e: { detail: unknown }) => void): void;
  removeEventListener(type: string, fn: (e: { detail: unknown }) => void): void;
  dispatchEvent(e: unknown): boolean;
  click(): void;
}
const dom = globalThis as unknown as {
  document: {
    createElement(tag: string): El;
    body: El;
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
  // The panel's 입력 필요 box the form is drawn in, and the page's document-level ui-change listener.
  container = dom.document.createElement('div');
  container.id = 'panel-question';
  dom.document.body.appendChild(container);
  dom.document.addEventListener('ui-change', page.mcOnChange);
});

/** The panel shows session s's form (renderMultiChoicePanel); records what the form sends. */
async function open(s: Session) {
  page.renderMultiChoicePanel(s);
  await settle();
  const form = () => container.firstElementChild as El;
  const sent: Array<{ answers: Array<Record<string, unknown>> }> = [];
  const onSubmit = (e: { detail: unknown }) => sent.push(e.detail as (typeof sent)[number]);
  form().addEventListener('ui-submit', onSubmit);
  const $ = (sel: string) => form().shadowRoot?.querySelector(sel) ?? null;
  const box = (qid: string) =>
    Array.from(form().shadowRoot?.querySelectorAll('.cf-input') ?? []).find((x) => x.getAttribute('data-q') === qid) ??
    null;
  const type = async (qid: string, text: string) => {
    const input = box(qid);
    if (!input) throw new Error(`no own-answer box for ${qid}`);
    input.value = text;
    input.dispatchEvent(new dom.Event('input', { bubbles: true, composed: true }));
    await settle();
  };
  const press = async (sel: string) => {
    const b = $(sel);
    if (!b) throw new Error(`no ${sel}`);
    b.click();
    await settle();
  };
  // The page's answer state after a send, handed back to the form (mcSend → mcSettle → renderMultiChoicePanel).
  const refused = async (error: string) => {
    Object.assign(page.mcStateOf(s, s.pendingQuestion), { sending: false, error });
    page.renderMultiChoicePanel(s);
    await settle();
  };
  return { sent, $, box, type, press, refused, stop: () => form().removeEventListener('ui-submit', onSubmit) };
}

const WORDS = '마이그레이션부터 하고 결과 남겨';

describe('typed words stay on screen until sent (real <ui-choice-form>, shipped page code)', () => {
  it('K1 — one question: Confirm keeps the words in the box and sends nothing; 제출 sends them', async () => {
    const f = await open(session('k1', [NEXT]));
    await f.type('goal-stall-next', WORDS);
    await f.press('.cf-confirm');
    expect(f.sent).toHaveLength(0);
    expect(f.box('goal-stall-next')?.value).toBe(WORDS);
    expect(f.$('.cf-submit')?.getAttribute('aria-disabled')).not.toBe('true');
    await f.press('.cf-submit');
    expect(f.sent).toHaveLength(1);
    expect(f.sent[0].answers).toEqual([{ questionId: 'goal-stall-next', label: WORDS, custom: WORDS }]);
    f.stop();
  });

  it('K2 — one question: after the host refuses, the words are still in the box and 제출 sends them again', async () => {
    const f = await open(session('k2', [NEXT]));
    await f.type('goal-stall-next', WORDS);
    await f.press('.cf-confirm');
    await f.press('.cf-submit');
    await f.refused('Invalid choice ID');
    expect(f.$('.cf-error')?.textContent).toContain('Invalid choice ID');
    expect(f.box('goal-stall-next')?.value).toBe(WORDS);
    await f.press('.cf-submit');
    expect(f.sent).toHaveLength(2);
    expect(f.sent[1].answers[0]).toMatchObject({ custom: WORDS });
    f.stop();
  });

  it('K3 — one question: drawn again after another session was shown, the form shows the words in the box', async () => {
    const s = session('k3', [NEXT]);
    const f = await open(s);
    await f.type('goal-stall-next', WORDS);
    await f.press('.cf-confirm');
    f.stop();
    const other = await open(session('k3-other', [NEXT]));
    expect(other.box('goal-stall-next')?.value).toBe('');
    other.stop();
    const back = await open(s);
    expect(back.box('goal-stall-next')?.value).toBe(WORDS);
    await back.press('.cf-submit');
    expect(back.sent[0]?.answers[0]).toMatchObject({ custom: WORDS });
    back.stop();
  });

  it('K4 — one question: a pick does not send; 제출 does (never one press, #1073)', async () => {
    const f = await open(session('k4', [DROP]));
    await f.press('.cf-choice[data-choice="drop"]');
    expect(f.sent).toHaveLength(0);
    await f.press('.cf-submit');
    expect(f.sent).toHaveLength(1);
    expect(f.sent[0].answers[0]).toMatchObject({ questionId: 'drop', choiceId: 'drop' });
    f.stop();
  });

  it('K5 — several questions: a refused 제출 keeps the typed words as that question’s answer', async () => {
    const f = await open(session('k5', [NEXT, ROLLBACK]));
    await f.type('goal-stall-next', '내가 직접 친 지시');
    await f.press('.cf-confirm');
    expect(f.sent).toHaveLength(0);
    await f.press('.cf-choice[data-choice="yes"]');
    await f.press('.cf-submit');
    expect(f.sent).toHaveLength(1);
    await f.refused('Invalid choice ID');
    expect(f.$('.cf-error')?.textContent).toContain('Invalid choice ID');
    expect(f.$('.cf-chip-label')?.textContent).toContain('내가 직접 친 지시');
    await f.press('.cf-submit');
    expect(f.sent).toHaveLength(2);
    expect(f.sent[1].answers[0]).toMatchObject({ questionId: 'goal-stall-next', custom: '내가 직접 친 지시' });
    f.stop();
  });

  it('K6 — words being typed are never overwritten by a redraw', async () => {
    const s = session('k6', [NEXT]);
    const f = await open(s);
    await f.type('goal-stall-next', WORDS);
    await f.press('.cf-confirm');
    await f.type('goal-stall-next', '고쳐 쓰는 중');
    await f.refused('잠시 후 다시');
    expect(f.box('goal-stall-next')?.value).toBe('고쳐 쓰는 중');
    f.stop();
  });
});
