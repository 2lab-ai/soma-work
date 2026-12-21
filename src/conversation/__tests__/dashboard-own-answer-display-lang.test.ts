/**
 * A typed answer from an English viewer's dashboard reaches the server as a typed answer.
 *
 * The bug (2026-12-21): a viewer whose display language is English typed their own answer to a question (the goal
 * stall form's "Type your own…"), pressed Confirm and got "Invalid choice ID". The page sends an own answer as the
 * 직접입력 choice (MC_CUSTOM_ID) — the id the server's answer routes take for "the label is the person's words". The
 * English page is the Korean page run through the page catalog (`translatePage`), and the catalog has an entry for
 * 직접입력 ("Custom input"), so the English page shipped `var MC_CUSTOM_ID = 'Custom input'`: every typed answer went
 * out under an id no question has, and the route refused it (422). The single-choice card (answerChoice) sends the same
 * constant.
 *
 * Two more constants the page matches against what the host writes had the same fate: SYS_RETRY_MARK (the retry
 * resume's error line) and SYS_RESTART_HEADS (a restart resume's head). On the English page they no longer matched
 * the host's Korean words, so those turns lost their facts.
 *
 *   W1  the own-answer id is 직접입력 on the English page as on the Korean one
 *   W2  an English page's form and single-choice card send a typed answer under that id
 *   W3  the host-written heads the page matches are byte for byte the Korean page's
 *
 * Runs the page as each viewer's browser gets it: renderDashboardPage(), translated for `en` as the server does.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { registerPageCatalog, translatePage } from '@soma/common/i18n-page';
import { describe, expect, it } from 'vitest';
import { renderDashboardPage } from '../dashboard';

const CATALOG_FILE = join(__dirname, '..', '..', '..', 'packages', 'common', 'src', 'i18n-catalog', 'en-page.json');
registerPageCatalog(JSON.parse(readFileSync(CATALOG_FILE, 'utf8')));

const KO = renderDashboardPage();
const EN = translatePage(KO, 'en');

/** The own-answer id the server's answer routes take (choice-action-handler CUSTOM_INPUT_CHOICE_ID). */
const OWN_ANSWER_ID = '직접입력';

/** A top-level `var NAME = …;` of the page, evaluated as the browser would. */
function pageVar(page: string, name: string): unknown {
  const m = new RegExp(`^var ${name} = (.*?);(?:\\s*//.*)?$`, 'm').exec(page);
  if (!m) throw new Error(`client var ${name} not found`);
  return new Function(`return (${m[1]});`)();
}

/** Client functions cut out of the page as served, run with `inject` for what they reach outside. */
function client<T>(page: string, names: string[], vars: string[], inject: Record<string, unknown>): T {
  const fn = (name: string) => {
    const at = page.indexOf(`\nfunction ${name}(`);
    if (at >= 0) return page.slice(at + 1, page.indexOf('\n}\n', at) + 2);
    const asy = page.indexOf(`\nasync function ${name}(`);
    if (asy < 0) throw new Error(`client function ${name} not found`);
    return page.slice(asy + 1, page.indexOf('\n}\n', asy) + 2);
  };
  const v = (name: string) => {
    const m = new RegExp(`^var ${name} = .*?;`, 'm').exec(page);
    if (!m) throw new Error(`client var ${name} not found`);
    return m[0];
  };
  const body = `${vars.map(v).join('\n')}\n${names.map(fn).join('\n')}\nreturn { ${names.join(', ')} };`;
  return new Function(...Object.keys(inject), body)(...Object.values(inject)) as T;
}

describe('a typed answer keeps its id on an English page', () => {
  it('W1 — MC_CUSTOM_ID is 직접입력 on the Korean page and on the English page', () => {
    expect(pageVar(KO, 'MC_CUSTOM_ID')).toBe(OWN_ANSWER_ID);
    expect(pageVar(EN, 'MC_CUSTOM_ID')).toBe(OWN_ANSWER_ID);
  });

  it('W2 — the English page’s form sends an own answer as 직접입력 + the words', () => {
    const page = client<{ mcSelectionsOf(s: unknown, list: unknown[]): Record<string, unknown> }>(
      EN,
      ['mcSelectionsOf', 'stripRecommendedMarker'],
      ['MC_CUSTOM_ID'],
      {},
    );
    const s = {
      key: 'k',
      pendingQuestion: {
        type: 'user_choices',
        questions: [
          { id: 'goal-stall-next', question: 'Goal을 끝내기 위한 다음 지시', choices: [{ id: '1', label: 'a' }] },
        ],
      },
    };
    expect(
      page.mcSelectionsOf(s, [{ questionId: 'goal-stall-next', custom: '내가 친 답', label: '내가 친 답' }]),
    ).toEqual({
      'goal-stall-next': { choiceId: OWN_ANSWER_ID, label: '내가 친 답' },
    });
  });

  it('W2 — the English page’s single-choice card posts an own answer as 직접입력 + the words', async () => {
    const posted: unknown[] = [];
    const q = { type: 'user_choice', question: 'Q?', choices: [{ id: '1', label: 'a' }] };
    const page = client<{
      answerChoice(key: string, qid: string, choiceId: string, text?: string): Promise<unknown>;
      acQuestionId(q: unknown): string;
    }>(EN, ['answerChoice', 'acQuestionId', 'acDrop'], ['MC_CUSTOM_ID'], {
      _sessionCache: { k: { key: 'k', pendingQuestion: q } },
      _acState: Object.create(null),
      acRepaint: () => {},
      decisionLines: () => [],
      stripRecommendedMarker: (s: string) => s,
      dashToast: () => {},
      acRefusal: async () => ({ status: 'error' }),
      acPost: async (_url: string, body: string) => {
        posted.push(JSON.parse(body));
        return { ok: true };
      },
      console,
    });
    await page.answerChoice('k', page.acQuestionId(q), '', '내가 친 답');
    expect(posted).toEqual([{ choiceId: OWN_ANSWER_ID, label: '내가 친 답', question: 'Q?' }]);
  });

  it('W3 — the heads the page matches against host-written turns are the Korean page’s, byte for byte', () => {
    for (const name of ['SYS_RETRY_MARK', 'SYS_RESTART_HEADS', 'SYS_RESUME_CONTEXT']) {
      expect(pageVar(EN, name)).toEqual(pageVar(KO, name));
    }
    // What the host writes (slack-handler autoResumeSession's error line) is what the page looks for.
    expect(pageVar(EN, 'SYS_RETRY_MARK')).toBe('⚠️ 이전 시도 중 오류 발생:');
    expect(pageVar(EN, 'SYS_RESTART_HEADS')).toContain('서비스가 재시작되어 이전 작업이 중단되었다.');
  });
});
