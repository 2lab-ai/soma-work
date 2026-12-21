// @vitest-environment happy-dom
/**
 * A typed answer survives a refused send, against the real <ui-choice-form> (@2lab.ai/ui).
 *
 * The bug (2026-12-21): the goal stall form is one question. The page handed every form `submitOnPick: false`, so in a
 * one-question form Confirm did not send: it took the words as the answer, emptied the box, and showed nothing of
 * them (a one-question form has no answer chip). Submit then sent them; when the server refused, the form showed the
 * error over an empty box — the typed words were gone from the screen.
 *
 * With one question the form now uses the element's own one-question behaviour: Confirm (and a pick) sends at once,
 * and the words stay in the box while they are on their way and after a refusal, so Confirm sends them again.
 *
 *   K1  one question: Confirm sends the typed words (ui-submit, an own answer); no separate Submit step
 *   K2  one question: after the host's refusal the words are still in the box and Confirm is pressable
 *   K3  several questions: a refused Submit keeps the typed words as that question's answer (its chip)
 *
 * The form's data is the shipped `mcFormData` (cut out of renderDashboardPage()'s template literal); the element is
 * the installed library's own build.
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
};
type Session = { key: string; pendingQuestion: { type: 'user_choices'; title: string; questions: Question[] } };
type FormState = { error?: string; sending?: boolean; sent?: boolean };
const page = load<{
  mcFormData(s: Session, q: Session['pendingQuestion']): Record<string, unknown>;
  mcStateOf(s: Session, q: Session['pendingQuestion']): FormState;
}>(
  ['mcFormId', 'mcStateOf', 'mcFormData', 'decisionLines', 'stripRecommendedMarker', 'resolveRecommendedId'],
  ['_mcState', 'MC_CUSTOM_ID'],
  { STRINGS: { mcCustomPlaceholder: '직접 입력…' }, acQuestionLock: () => '' },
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
const session = (key: string, questions: Question[]): Session => ({
  key,
  pendingQuestion: { type: 'user_choices', title: '🛑 Goal 멈춤 — 다음에 할 일을 골라 주세요', questions },
});

// The element renders in a microtask after its data is set; give it a turn of the event loop.
const settle = () => new Promise((r) => setTimeout(r, 30));

// The DOM happy-dom provides, typed only as far as this test reads it (the project's tsconfig has no DOM lib).
interface El {
  value: string;
  textContent: string | null;
  data?: unknown;
  shadowRoot: { querySelector(sel: string): El | null; querySelectorAll(sel: string): ArrayLike<El> } | null;
  getAttribute(name: string): string | null;
  setAttribute(name: string, value: string): void;
  appendChild(node: El): El;
  addEventListener(type: string, fn: (e: { detail: unknown }) => void): void;
  dispatchEvent(e: unknown): boolean;
  click(): void;
}
const dom = globalThis as unknown as {
  document: { createElement(tag: string): El; body: El };
  customElements: { whenDefined(name: string): Promise<unknown> };
  Event: new (type: string, init?: { bubbles?: boolean; composed?: boolean }) => unknown;
};
// The library's own build, by its package export (a string the type checker does not resolve: node module resolution).
const CHOICE_FORM = '@2lab.ai/ui/choice-form';

beforeAll(async () => {
  await import(CHOICE_FORM);
  await dom.customElements.whenDefined('ui-choice-form');
});

/** A form on the page for session s, as renderMultiChoicePanel puts it there; records what it sends. */
async function mount(s: Session) {
  const el = dom.document.createElement('ui-choice-form');
  el.setAttribute('lang', 'en');
  dom.document.body.appendChild(el);
  const sent: Array<{ answers: Array<Record<string, unknown>> }> = [];
  el.addEventListener('ui-submit', (e) => sent.push(e.detail as (typeof sent)[number]));
  el.data = page.mcFormData(s, s.pendingQuestion);
  await settle();
  const $ = (sel: string) => el.shadowRoot?.querySelector(sel) ?? null;
  const type = async (qid: string, text: string) => {
    const input = Array.from(el.shadowRoot?.querySelectorAll('.cf-input') ?? []).find(
      (x) => x.getAttribute('data-q') === qid,
    );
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
  const settleSend = async (outcome: FormState) => {
    Object.assign(page.mcStateOf(s, s.pendingQuestion), { sending: false }, outcome);
    el.data = page.mcFormData(s, s.pendingQuestion);
    await settle();
  };
  return { el, sent, $, type, press, settleSend };
}

describe('a typed answer survives a refused send (real <ui-choice-form>, shipped mcFormData)', () => {
  it('K1 — one question: Confirm sends the typed words at once', async () => {
    const f = await mount(session('k1', [NEXT]));
    await f.type('goal-stall-next', '마이그레이션부터 하고 결과 남겨');
    await f.press('.cf-confirm');
    expect(f.sent).toHaveLength(1);
    expect(f.sent[0].answers).toEqual([
      {
        questionId: 'goal-stall-next',
        label: '마이그레이션부터 하고 결과 남겨',
        custom: '마이그레이션부터 하고 결과 남겨',
      },
    ]);
    // No second step: the form has no Submit button to press after Confirm.
    expect(f.$('.cf-submit')).toBeNull();
  });

  it('K2 — one question: after the host refuses, the words are still in the box and Confirm sends them again', async () => {
    const f = await mount(session('k2', [NEXT]));
    await f.type('goal-stall-next', '마이그레이션부터 하고 결과 남겨');
    await f.press('.cf-confirm');
    await f.settleSend({ error: 'Invalid choice ID' });
    expect(f.$('.cf-error')?.textContent).toContain('Invalid choice ID');
    expect(f.$('.cf-input')?.value).toBe('마이그레이션부터 하고 결과 남겨');
    expect(f.$('.cf-confirm')?.getAttribute('aria-disabled')).not.toBe('true');
    await f.press('.cf-confirm');
    expect(f.sent).toHaveLength(2);
    expect(f.sent[1].answers[0]).toMatchObject({ custom: '마이그레이션부터 하고 결과 남겨' });
  });

  it('K3 — several questions: a refused Submit keeps the typed words as that question’s answer', async () => {
    const f = await mount(session('k3', [NEXT, ROLLBACK]));
    await f.type('goal-stall-next', '내가 직접 친 지시');
    await f.press('.cf-confirm');
    // Confirm only records it here (several questions: Submit sends).
    expect(f.sent).toHaveLength(0);
    await f.press('.cf-choice[data-choice="yes"]');
    await f.press('.cf-submit');
    expect(f.sent).toHaveLength(1);
    await f.settleSend({ error: 'Invalid choice ID' });
    expect(f.$('.cf-error')?.textContent).toContain('Invalid choice ID');
    expect(f.$('.cf-chip-label')?.textContent).toContain('내가 직접 친 지시');
    await f.press('.cf-submit');
    expect(f.sent).toHaveLength(2);
    expect(f.sent[1].answers[0]).toMatchObject({ questionId: 'goal-stall-next', custom: '내가 직접 친 지시' });
  });
});
